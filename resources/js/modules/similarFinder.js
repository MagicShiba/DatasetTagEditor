// similarFinder.js - 相似图查找窗口的主逻辑
//
// 职责：目录清单（含保护/排除）→ 提交扫描任务 → 拉进度 → 分页拉分组 → 渲染网格 →
//       勾选 → 删除到回收站。算法与判定全部在后端（simindex.exe），前端只做交互。

import { ensureBackend, api, getBackendLogs, clearScanCache, getCacheDir, persistIndex, trashSelectedFiles } from "./simBackend.js";
import { readBinaryFile, showFolderDialog, showMessageBox, revealInExplorer, openWithDefaultApp, createDirectory } from "./api.js";
import { createFolderDrag } from "./folderDrag.js";
import { formatBytes as fmtBytes, getBasename as baseName } from "./utils.js";
import { t as tr } from "./i18n.js";

/** 本窗口的界面文案：键都在语言包的 [similar] 分区下 */
const F = (key) => tr(`similar.${key}`);

let saveQueue = Promise.resolve();
// 目录与阈值配置跟着哈希索引一起放在 cache/simindex 里（清除缓存只删 index.bin，不动它）
const stateFile = () => `${getCacheDir()}/similar_finder_state.json`;

// 保留盘符根和 UNC 根，避免把 D:\\ 改成依赖工作目录的 D:。
function normalizeDirectory(value) {
    let path = String(value || "").trim().replace(/^"(.*)"$/, "$1").replace(/\//g, "\\");
    if (/^[a-z]:\\*$/i.test(path)) return path.slice(0, 2) + "\\";
    return path.replace(/\\+$/, "");
}
function isChildDirectory(path, parent) {
    const prefix = parent.endsWith("\\") ? parent : parent + "\\";
    return path.toLowerCase().startsWith(prefix.toLowerCase());
}
const RENDER_BATCH = 24;        // 每次追加渲染的组数
const FETCH_PAGE = 400;         // 每次从后端取多少组
const THUMB_CONCURRENCY = 4;    // 缩略图并发（内存带宽型，太多反而慢）
const THUMB_CACHE_MAX = 600;    // 缩略图缓存条数

const $ = (id) => document.getElementById(id);

// 四项判定条件：on=是否参与，val=允许的最大差异；预设档位只改 val
const TH_KEYS = ["phash", "dhash", "whash", "color"];
const TH_MAX = { phash: 64, dhash: 64, whash: 64, color: 100 };
// 档位版本：配置里带 v 说明档位表已是新版。旧配置的 mode 要整体 +1，
// 因为 0 档已经改成"逐字节比对"，多出来一档"几乎完全一致"。
const MODE_VERSION = 2;
const EXACT_MODE = 0;        // 完全一致：只比对文件内容，四项哈希条件不参与
const DEFAULT_MODE = 3;      // 标准
// 内置档位的数值（1=几乎完全一致 … 5=构图相似）；0 档没有数值
// 颜色口径：0.15 ≈ 容忍 30° 以内整体偏色，0.22 ≈ 50°，0.40 ≈ 90°，100 等于不设限
const PRESET_VALUES = {
    1: { phash: 0, dhash: 0, whash: 0, color: 100 },
    2: { phash: 4, dhash: 6, whash: 8, color: 15 },
    3: { phash: 8, dhash: 10, whash: 12, color: 22 },
    4: { phash: 12, dhash: 12, whash: 16, color: 40 },
    5: { phash: 16, dhash: 16, whash: 20, color: 100 },
};

const state = {
    roots: [],              // [{ path, st, protected, excludes: [] }]
    mode: DEFAULT_MODE,     // 最近一次选用的预设档位（手改数值后仅作说明用）
    keepSecondary: false,
    skipProtectedOnly: false,   // 忽略整组都是受保护图像的组（无可删副本）
    scanning: false,
    deleting: false,
    groups: [],             // 后端返回的全部组
    rendered: 0,
    selected: new Set(),    // 选中的文件 id
    deleted: new Set(),     // 本次会话已删除的 id
    itemById: new Map(),
    th: {                   // 四项阈值，可单独启用
        phash: { on: true, val: 8 },
        dhash: { on: true, val: 10 },
        whash: { on: true, val: 12 },
        color: { on: true, val: 22 },
    },
    scanMode: null,         // 本次结果用的档位（完全一致档只显示逐字节相同的组）
    cached: 0,              // 上次扫描命中的缓存张数（只用于摘要显示）
    view: "grid",           // 结果显示方式：grid 缩略图 / list 列表
};

// ---------------------------------------------------------------- 小工具

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
}

// 进度行只要够辨识：保留末尾两级目录 + 文件名
function shortPath(p) {
    if (!p) return "";
    const parts = String(p).split(/[\\/]/).filter(Boolean);
    if (parts.length <= 2) return parts.join("/");
    return "…/" + parts.slice(-2).join("/");
}

function roleText(role) {
    if (role === "protected") return F("role_protected");
    if (role === "keep") return F("role_keep");
    return F("role_dup");
}

let toastTimer = 0;
function toast(msg, kind = "info") {
    const box = $("sf_toast");
    box.textContent = msg;
    box.className = "sf-toast show " + kind;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.className = "sf-toast"; }, 4000);
}

// ---------------------------------------------------------------- 目录配置

// 目录编辑态：左栏加宽、显示状态列与排序按钮；浏览结果时收起，把空间让给图片
let dirEditing = false;

// 目录行状态：on=参与扫描 / off=排除（路径画删除线，整棵目录交给后端的排除列表）
// skip=不参与（整行灰掉，这一行完全不提交，目录留在索引里不动）
const ROOT_STATES = ["on", "off", "skip"];
const nextRootState = (st) => ROOT_STATES[(ROOT_STATES.indexOf(st) + 1) % ROOT_STATES.length];
function rootStateText(st) {
    if (st === "off") return F("state_off");
    if (st === "skip") return F("state_skip");
    return F("state_on");
}

function setDirEditing(on) {
    const next = !!on;
    if (next === dirEditing) return;
    dirEditing = next;
    document.querySelector(".sf-app").classList.toggle("sf-edit-dir", dirEditing);
    const btn = $("sf_toggle_edit");
    btn.textContent = dirEditing ? F("edit_done") : F("edit_start");
    btn.title = dirEditing
        ? F("edit_done_title")
        : F("edit_start_title");
    // 从窄变宽后把表格滚回左边缘，否则会停在半截的横向滚动位置
    if (dirEditing) document.querySelector(".sf-table-wrap").scrollLeft = 0;
}

function applySavedState(o) {
    if (!o || !Array.isArray(o.roots)) return;
    state.roots = o.roots.filter((r) => r && r.path).map((r) => ({
        path: String(r.path),
        // 新版存 st（on/off/skip）；旧版只有 scan 布尔，false 视为“排除”
        st: ROOT_STATES.includes(r.st) ? r.st : (r.scan === false ? "off" : "on"),
        protected: !!r.protected, main: !!r.main,
        scanLevel: r.scanLevel !== false,
        scanChildren: r.scanChildren !== false, uniqueOnly: !!r.uniqueOnly,
        excludes: Array.isArray(r.excludes) ? r.excludes.map(String) : [],
    }));
    if (typeof o.mode === "number") {
        // 旧配置的档位整体后移一位（0 档改成了逐字节比对）
        const m = o.v === MODE_VERSION ? o.mode : o.mode + 1;
        state.mode = Math.max(0, Math.min(5, m));
    }
    state.keepSecondary = !!o.keepSecondary;
    state.skipProtectedOnly = !!o.skipProtectedOnly;
    if (o.view === "list" || o.view === "grid") state.view = o.view;
    if (o.th && typeof o.th === "object") {
        for (const k of TH_KEYS) {
            const v = o.th[k];
            if (!v || v.val == null) continue;
            state.th[k] = { on: v.on !== false, val: clampTh(k, v.val) };
        }
    } else {
        // 旧版配置只存了档位，按档位数值补齐阈值
        applyPreset(state.mode);
    }
}

async function loadState() {
    try {
        applySavedState(JSON.parse(await Neutralino.filesystem.readFile(stateFile())));
    } catch (e) { /* 首次运行：还没有配置文件，用默认值 */ }
}

// 串行落盘，防止快速连续点击让旧快照覆盖新设置
function saveState() {
    const snapshot = JSON.stringify({
        v: MODE_VERSION,
        roots: state.roots, mode: state.mode, keepSecondary: state.keepSecondary,
        skipProtectedOnly: state.skipProtectedOnly,
        view: state.view, th: state.th,
    });
    saveQueue = saveQueue.then(async () => {
        try { await Neutralino.filesystem.writeFile(stateFile(), snapshot); }
        catch (e) { toast(F("save_failed") + ((e && e.message) || e), "warn"); }
    });
    return saveQueue;
}

function renderRoots() {
    const table = $("sf_roots");
    table.textContent = "";
    if (!state.roots.length) {
        table.appendChild(el("div", "sf-root-empty", F("empty_hint")));
        return;
    }
    state.roots.forEach((r, i) => {
        const row = el("div", "sf-root-row");

        // 第 1 列：📁 走系统目录选择
        const pick = el("button", "btn compact sf-dir-pick", "📁");
        pick.type = "button";
        pick.title = r.path ? F("pick_change") : F("pick_dir");
        pick.setAttribute("aria-label", F("pick_dir_label"));
        pick.addEventListener("click", () => pickRootPath(i));
        row.appendChild(pick);

        const path = el("input", "sf-root-path-input");
        path.type = "text";
        path.value = r.path;
        path.placeholder = F("path_placeholder");
        path.title = F("path_title");
        path.addEventListener("change", () => {
            if (!applyRootPath(i, path.value)) { path.value = r.path; return; }
            renderRoots();
        });
        path.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); path.blur(); } });
        row.appendChild(path);

        row.classList.toggle("sf-root-off", r.st === "off");
        row.classList.toggle("sf-root-skip", r.st === "skip");
        const status = el("button", "btn compact sf-state-toggle sf-state-" + r.st, rootStateText(r.st));
        status.title = F("state_toggle_title");
        status.setAttribute("aria-pressed", String(r.st === "on"));
        status.addEventListener("click", () => {
            r.st = nextRootState(r.st);
            saveState();
            renderRoots();
        });
        row.appendChild(status);

        // 后面几列只在编辑态显示（CSS 里按 sf-col-opt 隐藏）
        const toggle = (label, active, title, fn) => {
            const b = el("button", "btn compact sf-state-toggle sf-col-opt" + (active ? " active" : ""), active ? F("yes") : F("no"));
            b.type = "button";
            b.title = F("opt_title").replace("{label}", label).replace("{desc}", title);
            b.setAttribute("aria-label", F("opt_aria").replace("{label}", label).replace("{state}", active ? F("yes") : F("no")));
            b.setAttribute("aria-pressed", String(active));
            b.addEventListener("click", () => { fn(); saveState(); renderRoots(); });
            row.appendChild(b);
        };
        toggle(F("opt_protected"), r.protected, F("opt_protected_title"), () => { r.protected = !r.protected; });
        toggle(F("opt_main"), r.main, F("opt_main_title"), () => { r.main = !r.main; });
        toggle(F("opt_scan_level"), r.scanLevel !== false, F("opt_scan_level_title"), () => { r.scanLevel = r.scanLevel === false; });
        toggle(F("opt_unique"), r.uniqueOnly, F("opt_unique_title"), () => { r.uniqueOnly = !r.uniqueOnly; });
        toggle(F("opt_children"), r.scanChildren !== false, F("opt_children_title"), () => { r.scanChildren = r.scanChildren === false; });

        const rm = el("button", "btn compact sf-icon-btn sf-col-opt", "✕");
        rm.title = F("remove_dir"); rm.setAttribute("aria-label", F("remove_dir"));
        rm.addEventListener("click", () => { state.roots.splice(i, 1); renderRoots(); saveState(); });
        row.appendChild(rm);

        // 末列：⋮⋮ 拖动把手（只在目录展开时显示，位置在 ✕ 左侧）
        const grip = el("span", "sf-drag-handle", "⋮⋮");
        grip.title = F("grip_title");
        grip.setAttribute("aria-hidden", "true");
        row.appendChild(grip);

        folderDrag.bindRow(row, i);
        table.appendChild(row);

        r.excludes.forEach((ex, k) => {
            const exRow = el("div", "sf-exclude-row");

            const exPick = el("button", "btn compact sf-dir-pick", "📁");
            exPick.type = "button";
            exPick.title = F("ex_pick_change");
            exPick.setAttribute("aria-label", F("ex_pick_label"));
            exPick.addEventListener("click", () => pickExcludePath(i, k));
            exRow.appendChild(exPick);

            const input = el("input", "sf-exclude-input");
            input.value = ex; input.title = F("ex_path_title");
            input.addEventListener("change", () => {
                const value = normalizeDirectory(input.value);
                if (!value || !isChildDirectory(value, r.path)) {
                    toast(F("ex_outside"), "warn"); input.value = ex; return;
                }
                r.excludes[k] = value; saveState();
            });
            input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } });
            exRow.appendChild(input);
            exRow.appendChild(el("span", "sf-exclude-status", F("ex_excluded")));

            const remove = el("button", "btn compact sf-icon-btn", "✕");
            remove.title = F("ex_remove"); remove.setAttribute("aria-label", F("ex_remove"));
            remove.addEventListener("click", () => { r.excludes.splice(k, 1); renderRoots(); saveState(); });
            exRow.appendChild(remove); table.appendChild(exRow);
        });
    });
}

// ---------------------------------------------------------------- 拖动排序

// 交互（把手起拖、插入线、落点重排）见 folderDrag.js，两个窗口共用同一套
const folderDrag = createFolderDrag({
    rowSelector: ".sf-root-row",
    handleSelector: ".sf-drag-handle",
    draggingClass: "sf-dragging",
    dropClasses: ["sf-drop-before", "sf-drop-after"],
    onDrop: (from, to) => moveRootTo(from, to),
});

// 把 from 位置的目录插到 to 位置（to 为移除自身后的下标）
function moveRootTo(from, to) {
    if (from < 0 || from >= state.roots.length) return;
    const clamped = Math.max(0, Math.min(to, state.roots.length - 1));
    if (clamped === from) return;
    const [item] = state.roots.splice(from, 1);
    state.roots.splice(clamped, 0, item);
    renderRoots();
    saveState();
}

// 设置某行的根目录：去重校验 + 排除子目录跟随迁移，返回是否生效
function applyRootPath(i, value) {
    const r = state.roots[i];
    if (!r) return false;
    const norm = normalizeDirectory(value);
    if (!norm) return false;
    if (state.roots.some((x, n) => n !== i && x.path && x.path.toLowerCase() === norm.toLowerCase())) {
        toast(F("dir_exists"), "warn");
        return false;
    }
    // 跟随根路径迁移已配置的排除子目录，避免旧路径失效。
    if (r.path) {
        const oldPrefix = r.path.endsWith("\\") ? r.path : r.path + "\\";
        const newPrefix = norm.endsWith("\\") ? norm : norm + "\\";
        r.excludes = r.excludes.map((ex) => isChildDirectory(ex, r.path)
            ? newPrefix + ex.slice(oldPrefix.length) : ex);
    }
    r.path = norm;
    saveState();
    return true;
}

// 行首文件夹图标：直接打开系统目录对话框，选完就填进这一行
async function pickRootPath(i) {
    const r = state.roots[i];
    if (!r) return;
    setDirEditing(true);
    const p = await showFolderDialog(F("pick_scan_dir"));
    if (!p) return;
    if (applyRootPath(i, p)) renderRoots();
}

// 目录表下方的“+ 添加目录”：只插一个空行，不走系统对话框
function addEmptyRoot() {
    setDirEditing(true);
    state.roots.push({
        path: "", st: "on", protected: false, main: false,
        scanLevel: true, uniqueOnly: false, scanChildren: true, excludes: [],
    });
    renderRoots();
    // 空路径先不落盘：读取时会被过滤掉，避免重启后凭空多出一行
    const inputs = document.querySelectorAll(".sf-root-path-input");
    const last = inputs[inputs.length - 1];
    if (last) { last.focus(); last.select(); }
}

// 排除行行首的文件夹图标：用系统对话框更换排除目录
async function pickExcludePath(i, k) {
    const r = state.roots[i];
    if (!r || k >= r.excludes.length) return;
    setDirEditing(true);
    const p = await showFolderDialog(F("pick_ex_dir"));
    if (!p) return;
    const norm = normalizeDirectory(p);
    if (!isChildDirectory(norm, r.path)) { toast(F("ex_outside"), "warn"); return; }
    r.excludes[k] = norm;
    renderRoots();
    saveState();
}

// ---------------------------------------------------------------- 扫描与进度

// 说明文案在取用时才翻译：模块加载时语言包还没读进来，写死在对象里会冻成键名
const modeDesc = (mode) => {
    const key = ["preset_desc_0", "preset_desc_1", "preset_desc_2",
                 "preset_desc_3", "preset_desc_4", "preset_desc_5"][mode];
    return key ? F(key) : "";
};

// 完全一致档：只比对文件内容，四项哈希条件不参与
const isExactMode = () => state.mode === EXACT_MODE;

// 阈值数值限制在各项的合理范围内
function clampTh(key, v) {
    const max = TH_MAX[key] || 64;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(max, n));
}

// 预设档位：只改四项数值，不改变“启用/禁用”；完全一致档没有数值，保留原值方便切回
function applyPreset(mode) {
    const p = PRESET_VALUES[mode];
    if (!p) return;
    for (const k of TH_KEYS) state.th[k].val = clampTh(k, p[k]);
}

// 当前数值是否与所选预设一致（手改过就提示“自定义”）；完全一致档不使用数值
function presetMatches(mode) {
    if (mode === EXACT_MODE) return true;
    const p = PRESET_VALUES[mode];
    return !!p && TH_KEYS.every((k) => state.th[k].val === p[k]);
}

// 比“标准”还松就用宽松口径：不自动勾选，逼着人工确认（完全一致档最严，不算松）
function isLooseThresholds() {
    if (isExactMode()) return false;
    const lim = PRESET_VALUES[DEFAULT_MODE];
    return TH_KEYS.some((k) => state.th[k].on && state.th[k].val > lim[k]);
}

// 把 state 里的阈值写回四个控件
function syncThUI() {
    const exact = isExactMode();
    document.querySelectorAll(".sf-th-row").forEach((row) => {
        const cfg = state.th[row.dataset.key];
        if (!cfg) return;
        const onBox = row.querySelector(".sf-th-on");
        const range = row.querySelector(".sf-th-range");
        const num = row.querySelector(".sf-th-num");
        // 完全一致档按文件内容比对，四项条件整体不参与（值留着，切回别的档还能用）
        const off = !cfg.on || exact;
        onBox.checked = cfg.on && !exact;
        onBox.disabled = exact;
        range.value = String(cfg.val);
        num.value = String(cfg.val);
        // 关掉的项把滑块和数字框一起禁用，避免误以为还在生效
        range.disabled = num.disabled = off;
        row.classList.toggle("sf-th-off", off);
    });
    // 整块变淡并加一句说明，说明“这一档不看这些条件”
    document.querySelector(".sf-th-list").classList.toggle("sf-th-exact", exact);
}

// 把 state.th 写回控件，并刷新档位说明（数值手改过就显示“自定义”）
function updateModeUI() {
    syncThUI();

    const desc = $("sf_mode_desc");
    if (presetMatches(state.mode)) {
        desc.textContent = modeDesc(state.mode);
    } else {
        const name = $("sf_mode").selectedOptions[0].textContent;
        desc.textContent = F("preset_custom").replace("{name}", name);
    }
}

function setScanning(on) {
    state.scanning = on;
    // 扫描任务使用提交时的目录规则，期间锁定配置，防止显示状态与结果保护状态不一致。
    const lockSel = ".sf-directory input, .sf-directory button, .sf-th-list input,"
        + " #sf_mode, #sf_th_reset, #sf_keep_secondary";
    document.querySelectorAll(lockSel).forEach((control) => { control.disabled = on; });

    const btn = $("sf_scan");
    btn.textContent = on ? F("scan_cancel") : F("scan_start");
    btn.classList.toggle("danger", on);
    btn.classList.toggle("primary", !on);
    $("sf_clear_cache").disabled = on;   // 扫描中不允许清缓存（后端也会拒绝）

    // 解锁后要按档位重新算一遍禁用态：完全一致档的四项条件本来就该是灰的
    if (!on) updateModeUI();

    refreshSummary();              // 扫描中禁用“全选/自动选择/删除”，顺手刷新按钮状态
}

async function startScan() {
    if (state.deleting) { toast(F("busy_deleting"), "warn"); return; }
    if (state.scanning) {
        try { await api("/job/cancel", { method: "POST" }); toast(F("cancelling"), "warn"); } catch (e) { toast(e.message, "error"); }
        return;
    }
    // 只有“参与”状态的行才会被提交；空行（新加但没填路径）同样跳过
    const usable = state.roots.filter((r) => r.st === "on" && r.path);
    if (!usable.length) {
        toast(F("need_dir"), "warn");
        return;
    }
    // 阈值：-1 表示该项不参与判定；四项全关等于“完全一致”（只找逐字节相同的文件）
    const exact = isExactMode();
    const th = {};
    for (const k of TH_KEYS) th[k] = state.th[k].on ? clampTh(k, state.th[k].val) : -1;
    // 手改到四项全关时后端也只会做逐字节比对，提前告诉用户一声
    const allOff = TH_KEYS.every((k) => th[k] < 0);
    if (allOff && !exact) toast(F("exact_fallback"), "warn");
    // 提交前清空上一次的结果
    state.groups = [];
    state.itemById.clear();
    state.selected.clear();
    state.deleted.clear();
    state.rendered = 0;
    state.cached = 0;
    state.scanMode = state.mode;
    $("sf_groups").textContent = "";
    $("sf_more").hidden = true;

    // 排除：把整棵目录交给后端的排除列表；“不参与”的行什么都不提交，
    // 目录留在索引里不动，下次改回“参与”仍能命中缓存
    const excludes = [];
    state.roots.forEach((r) => {
        if (!r.path) return;
        if (r.st === "off") excludes.push(r.path);
        else if (r.st === "on") r.excludes.forEach((e) => excludes.push(e));
    });

    // 要开始看结果了，把左栏收回到紧凑宽度
    setDirEditing(false);
    setScanning(true);
    lastSample = { t: 0, done: 0 };
    pollFails = 0;
    showProgress(true, 0, F("submitting"));

    try {
        await api("/job", {
            method: "POST",
            body: {
                roots: usable.map((r) => ({
                    path: r.path, protected: !!r.protected, main: !!r.main,
                    scanLevel: r.scanLevel !== false, uniqueOnly: !!r.uniqueOnly,
                    scanChildren: r.scanChildren !== false,
                })),
                excludes,
                mode: state.mode,
                // 完全一致档由后端做逐字节比对，不再传哈希阈值
                exactOnly: exact,
                thresholds: exact ? undefined : th,
                keepSecondary: state.keepSecondary,
            },
        });
        pollJob();
    } catch (e) {
        setScanning(false);
        showProgress(false);
        toast(e.message, "error");
    }
}

function showProgress(visible, pct = 0, text = "", cur = "") {
    const box = $("sf_progress");
    box.hidden = !visible;
    if (!visible) return;
    $("sf_progress_fill").style.width = Math.max(0, Math.min(100, pct * 100)).toFixed(1) + "%";
    $("sf_progress_text").textContent = text;
    const curEl = $("sf_progress_cur");
    curEl.hidden = !cur;
    curEl.textContent = cur;
    curEl.title = cur;
}

let lastSample = { t: 0, done: 0 };
let pollFails = 0;

async function pollJob() {
    let job;
    try {
        // 加超时：后端在满负荷解码时偶尔响应慢，不能让轮询无限挂住，否则界面
        // 会一直停在最后那一次的数字上，看起来就是"卡死"
        job = await api("/job", { timeoutMs: 8000 });
        pollFails = 0;
    } catch (e) {
        pollFails++;
        if (pollFails <= 3) {
            setTimeout(pollJob, 700);
            return;
        }
        setScanning(false);
        showProgress(false);
        toast(F("progress_failed") + e.message, "error");
        return;
    }

    if (job.state === "running") {
        // 进度条只增不减：hash 阶段最多推到 0.90，分组阶段 0.93，
        // 否则从 100% 跳回 95% 看着像倒退了。
        let pct = 0;
        let text = "";
        let cur = "";
        const elapsedSec = Math.round((job.elapsedMs || 0) / 1000);
        if (job.phase === "walk") {
            text = F("walking");
            pct = 0.02;
        } else if (job.phase === "hash") {
            const frac = job.total ? job.done / job.total : 0;
            pct = 0.02 + 0.88 * frac;
            const now = Date.now();
            let speed = 0;
            if (lastSample.t && now > lastSample.t) {
                speed = ((job.done - lastSample.done) * 1000) / (now - lastSample.t);
            }
            if (!lastSample.t || now - lastSample.t > 800) lastSample = { t: now, done: job.done };
            const eta = speed > 0.5 ? Math.max(0, (job.total - job.done) / speed) : 0;
            text = F("decoding").replace("{done}", String(job.done)).replace("{total}", String(job.total)) +
                   (speed > 0.5 ? F("speed_eta").replace("{n}", speed.toFixed(0)).replace("{s}", String(Math.ceil(eta))) : "");
            if (job.cur) {
                const slowMs = job.curMs || 0;
                cur = F("current") + shortPath(job.cur) +
                      (slowMs >= 2000 ? F("slow_item").replace("{s}", (slowMs / 1000).toFixed(1)) : "");
            }
        } else if (job.phase === "cluster") {
            text = F("grouping").replace("{s}", String(elapsedSec));
            pct = 0.93;
        }
        showProgress(true, pct, text, cur);
        setTimeout(pollJob, 400);
        return;
    }

    lastSample = { t: 0, done: 0 };

    if (job.state === "error") {
        setScanning(false);
        showProgress(false);
        toast(F("scan_failed") + (job.error || F("unknown_error")), "error");
        return;
    }
    try { await persistIndex(); }
    catch (e) { toast(String((e && e.message) || e), "warn"); }
    setScanning(false);
    if (job.state === "cancelled") {
        showProgress(false);
        toast(F("cancelled_toast"), "warn");
        renderEmpty(F("cancelled_empty"));
        return;
    }

    showProgress(true, 1, F("reading"));
    state.cached = job.cached || 0;
    await fetchAllGroups();
    showProgress(false);

    if (!state.groups.length) {
        renderEmpty(state.scanMode === EXACT_MODE ? F("no_groups_exact") : F("no_groups"));
    } else {
        renderGroups(true);
        // 阈值收紧时自动勾选次要副本；比“标准”还松容易误判，改为纯手动
        if (!isLooseThresholds()) {
            const n = selectDuplicates();
            if (n > 0) toast(F("auto_selected").replace("{n}", String(n)), "info");
        } else {
            toast(F("loose_threshold"), "warn");
        }
    }
    refreshSummary();
}

async function fetchAllGroups() {
    for (let offset = 0; ;) {
        const page = await api(`/result?offset=${offset}&limit=${FETCH_PAGE}`);
        if (!page.groups || !page.groups.length) break;
        for (const g of page.groups) {
            state.groups.push(g);
            for (const it of g.items) state.itemById.set(it.id, it);
        }
        offset += page.groups.length;
        if (offset >= (page.total || 0)) break;
        // 大结果集时让出一次，避免长任务卡住界面
        await new Promise((r) => setTimeout(r, 0));
    }
}

// 结果区空白时的说明：完全一致档单独说一句，避免用户以为筛选坏了
function emptyGroupsText() {
    if (state.scanMode === EXACT_MODE) return F("empty_exact");
    return state.skipProtectedOnly ? F("empty_protected_only") : F("empty_groups");
}

function renderEmpty(text) {
    const box = $("sf_groups");
    box.textContent = "";
    const empty = el("div", "sf-empty", text);
    box.appendChild(empty);
}

// ---------------------------------------------------------------- 结果渲染

let observer = null;

function visibleItems(g) {
    const out = [];
    for (const it of g.items) {
        if (state.deleted.has(it.id)) continue;
        out.push(it);
    }
    return out;
}

function canAutoDelete(it) {
    return it.role === "dup";
}

// 整组都是受保护图像：没有可删副本，勾了“忽略”就不列出
function isSkippedGroup(items) {
    return state.skipProtectedOnly && items.every((it) => it.role === "protected");
}

// 组是否要显示（渲染、统计、批量勾选共用这一口径）。
// state.scanMode 是本次结果用的档位：完全一致档只认逐字节相同的组，
// 万一后端还是旧版本（会按哈希返回近似组），这里再兜一层。
function groupShown(g) {
    const items = visibleItems(g);
    if (items.length < 2) return false;
    if (isSkippedGroup(items)) return false;
    if (state.scanMode === EXACT_MODE && !g.exact) return false;
    return true;
}

function renderGroups(reset) {
    const box = $("sf_groups");
    if (reset) {
        if (observer) observer.disconnect();
        box.textContent = "";
        state.rendered = 0;
        observer = new IntersectionObserver(onThumbVisible, {
            root: box,
            rootMargin: "400px 0px",
        });
    }
    let appended = 0;
    // 被过滤掉的组不占渲染批次，否则一整批都是纯保护组时结果区会空白且无法滚动
    while (state.rendered < state.groups.length && appended < RENDER_BATCH) {
        const g = state.groups[state.rendered];
        state.rendered++;
        const card = buildGroupCard(g);
        if (!card) continue;      // 已删光 / 被过滤的组不显示
        box.appendChild(card);
        appended++;
    }
    updateMoreTip();

    // 全部处理完却一张卡片都没有（都被过滤或已删光）时补一句说明，避免只看到空白
    if (state.rendered >= state.groups.length && !box.childElementCount) {
        renderEmpty(emptyGroupsText());
    }
}

function updateMoreTip() {
    const tip = $("sf_more");
    const left = state.groups.length - state.rendered;
    if (left > 0) {
        tip.hidden = false;
        tip.textContent = F("more_left").replace("{n}", String(left));
        return;
    }
    // 没有可显示的组时，结果区已有空白说明，底部提示不再重复
    const empty = !$("sf_groups").childElementCount;
    tip.hidden = empty;
    tip.textContent = empty ? "" : F("all_shown").replace("{n}", String(state.groups.length));
}

function buildGroupCard(g) {
    if (!groupShown(g)) return null;
    const items = visibleItems(g);

    const card = el("div", "sf-group");
    const head = el("div", "sf-group-head");

    const kind = g.exact ? F("kind_exact") : (g.maxDist === 0 ? F("kind_hash") : F("kind_similar"));
    const badge = el("span", "sf-badge " + (g.exact ? "exact" : "similar"), kind);
    head.appendChild(badge);

    const deletable = items.filter(canAutoDelete).length;
    const bytes = items.reduce((s, it) => s + (it.size || 0), 0);
    head.appendChild(el("span", "sf-group-meta", F("group_meta")
            .replace("{n}", String(items.length)).replace("{d}", String(deletable)).replace("{size}", fmtBytes(bytes))));
    if (!g.exact) {
        // 组头单行显示，窄窗口下会被截断，所以这里用短文案，完整说法放 title
        const dist = el("span", "sf-group-dist", F("group_dist").replace("{d}", String(g.maxDist)));
        dist.title = F("group_dist_title").replace("{d}", String(g.maxDist));
        head.appendChild(dist);
    }

    head.appendChild(el("span", "sf-spacer"));

    const pickBtn = el("button", "btn compact", F("pick_group"));
    pickBtn.disabled = deletable === 0;
    pickBtn.addEventListener("click", () => {
        items.forEach((it) => { if (canAutoDelete(it)) state.selected.add(it.id); });
        syncSelectionUI();
    });
    head.appendChild(pickBtn);
    card.appendChild(head);

    // 列表模式给容器加 sf-list，具体排版由 CSS 决定
    const wrap = el("div", "sf-items" + (state.view === "list" ? " sf-list" : ""));
    for (const it of items) wrap.appendChild(buildItem(it));
    card.appendChild(wrap);
    return card;
}

function buildItem(it) {
    const box = el("div", "sf-item" + (it.role === "protected" ? " sf-protected" : it.role === "keep" ? " sf-keep" : ""));
    box.dataset.id = String(it.id);
    if (state.selected.has(it.id)) box.classList.add("selected");

    const img = el("img", "sf-thumb");
    img.dataset.path = it.path;
    img.alt = "";
    box.appendChild(img);

    box.appendChild(el("span", "sf-role sf-role-" + it.role, roleText(it.role)));

    const cb = el("input", "sf-check");
    cb.type = "checkbox";
    cb.dataset.id = String(it.id);
    cb.checked = state.selected.has(it.id);
    cb.disabled = it.role === "protected";
    cb.title = it.role === "protected" ? F("protected_no_delete") : "";
    box.appendChild(cb);

    const name = el("div", "sf-item-name", baseName(it.path));
    name.title = it.path + F("item_title_suffix");
    box.appendChild(name);

    // 列表模式显示完整路径（网格模式由 CSS 隐藏）
    const pathLine = el("div", "sf-item-path", it.path);
    pathLine.title = it.path;
    box.appendChild(pathLine);

    box.appendChild(el("div", "sf-item-meta", `${it.w}×${it.h} · ${fmtBytes(it.size)}`));

    // 整块可点：切换选中；复选框自身的点击交给原生处理
    box.addEventListener("click", (e) => {
        if (e.target === cb) return;   // 复选框自己走 change
        if (e.detail > 1) return;      // 双击的第二下不重复切换
        setSelected(it, !state.selected.has(it.id));
    });
    // 双击用系统默认程序（看图工具）打开原图
    box.addEventListener("dblclick", (e) => {
        e.preventDefault();
        openWithDefaultApp(it.path);
    });
    // 右键仍在资源管理器中定位，保留找文件位置的习惯
    box.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        revealInExplorer(it.path);
    });

    requestAnimationFrame(() => observer.observe(img));
    return box;
}

// ---------------------------------------------------------------- 缩略图

const thumbCache = new Map();     // path -> objectURL
const thumbQueue = [];
let thumbActive = 0;

function onThumbVisible(entries) {
    for (const en of entries) {
        if (!en.isIntersecting) continue;
        observer.unobserve(en.target);
        enqueueThumb(en.target);
    }
}

function enqueueThumb(img) {
    if (img.dataset.loaded) return;
    img.dataset.loaded = "1";
    thumbQueue.push(img);
    pumpThumbs();
}

function pumpThumbs() {
    while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length) {
        const img = thumbQueue.shift();
        if (!img.isConnected) continue;
        thumbActive++;
        loadThumb(img).finally(() => {
            thumbActive--;
            pumpThumbs();
        });
    }
}

async function loadThumb(img) {
    const p = img.dataset.path;
    if (!p) return;
    const cached = thumbCache.get(p);
    if (cached) {
        img.src = cached;
        return;
    }
    try {
        const buf = await readBinaryFile(p);
        if (!buf || !buf.byteLength) throw new Error("empty");
        const url = URL.createObjectURL(new Blob([buf]));
        thumbCache.set(p, url);
        if (thumbCache.size > THUMB_CACHE_MAX) {
            // 超量就丢最早的一张（Map 保持插入顺序）
            const [oldKey, oldUrl] = thumbCache.entries().next().value;
            thumbCache.delete(oldKey);
            URL.revokeObjectURL(oldUrl);
        }
        img.src = url;
    } catch (e) {
        img.classList.add("sf-thumb-fail");
        img.alt = F("no_preview");
    }
}

// ---------------------------------------------------------------- 选择与统计

function syncSelectionUI() {
    const groupsBox = $("sf_groups");
    groupsBox.querySelectorAll("input.sf-check").forEach((cb) => {
        const id = Number(cb.dataset.id);
        cb.checked = state.selected.has(id);
        const box = cb.closest(".sf-item");
        if (box) box.classList.toggle("selected", cb.checked);
    });
    refreshSummary();
}

function refreshSummary() {
    let delCount = 0;
    let bytes = 0;
    let groupCount = 0;
    for (const g of state.groups) {
        if (!groupShown(g)) continue;   // 与结果区保持一致
        const items = visibleItems(g);
        groupCount++;
        for (const it of items) {
            if (canAutoDelete(it)) { delCount++; bytes += it.size || 0; }
        }
    }

    let selCount = 0;
    let selBytes = 0;
    for (const id of state.selected) {
        const it = state.itemById.get(id);
        if (it) { selCount++; selBytes += it.size || 0; }
    }

    // 缓存命中数放在摘要里，方便确认"第二次扫描确实走了缓存"
    $("sf_summary").textContent = state.groups.length
        ? F("summary_main")
            .replace("{g}", String(groupCount)).replace("{d}", String(delCount)).replace("{size}", fmtBytes(bytes))
            + (state.cached ? F("summary_cached").replace("{n}", String(state.cached)) : "")
            + (selCount ? F("summary_selected").replace("{n}", String(selCount)).replace("{size}", fmtBytes(selBytes)) : "")
        : F("not_scanned");

    const hasSel = selCount > 0;
    const del = $("sf_delete");
    del.disabled = !hasSel || state.scanning || state.deleting;
    del.textContent = hasSel
        ? F("delete_selected_n").replace("{n}", String(selCount)).replace("{size}", fmtBytes(selBytes))
        : F("delete_selected");
    $("sf_clear_sel").disabled = !hasSel;
    $("sf_select_all").disabled = state.scanning || !state.groups.length;
    $("sf_auto_pick").disabled = state.scanning || !state.groups.length;
}

// 保护状态是硬约束；要删除必须先取消目录保护并重新扫描。
function setSelected(it, on) {
    if (on && it.role === "protected") {
        toast(F("delete_protected"), "warn");
        return false;
    }
    if (on) state.selected.add(it.id);
    else state.selected.delete(it.id);

    const box = document.querySelector(`.sf-item[data-id="${it.id}"]`);
    if (box) {
        box.classList.toggle("selected", on);
        const cb = box.querySelector("input.sf-check");
        if (cb) cb.checked = on;
    }
    refreshSummary();
    return true;
}

// 复选框自身的变化（点小方框时走这里）
function onCheckChange(e) {
    const cb = e.target.closest("input.sf-check");
    if (!cb) return;
    const it = state.itemById.get(Number(cb.dataset.id));
    if (it && !setSelected(it, cb.checked)) cb.checked = false;
}

// 勾选所有可自动删除的次要副本（只同步已渲染的复选框，避免遍历大量 DOM）
function selectDuplicates() {
    let n = 0;
    for (const g of state.groups) {
        if (!groupShown(g)) continue;
        for (const it of visibleItems(g)) {
            if (canAutoDelete(it) && !state.selected.has(it.id)) {
                state.selected.add(it.id);
                n++;
            }
        }
    }
    if (n > 0) syncSelectionUI();
    return n;
}

// 自动选择策略：每组只留一张“代表”，其余可删项勾选（dir=1 取最大，-1 取最小）
const AUTO_KEEP_RULE = {
    newest: { key: "mtime", dir: 1 },      // mtime 是后端给的 FILETIME，越大越新
    oldest: { key: "mtime", dir: -1 },
    largest: { key: "size", dir: 1 },
    smallest: { key: "size", dir: -1 },
};

// 按策略在组内挑出要保留的那张；数值相同时优先保留后端默认的保留项
function pickKeepItem(items, rule) {
    let best = items[0];
    for (const it of items) {
        const a = Number(it[rule.key]) || 0;
        const b = Number(best[rule.key]) || 0;
        if (a === b) {
            if (it.role === "keep" && best.role !== "keep") best = it;
            continue;
        }
        if ((a - b) * rule.dir > 0) best = it;
    }
    return best;
}

// 按策略选择：每组留一张，其余勾选。之前“全选重复项”勾上的保留项会被取消，
// 否则保留的那张也会一起被删。返回 { added, removed } 供提示用。
function autoSelectByStrategy(strategy) {
    const rule = AUTO_KEEP_RULE[strategy];
    if (!rule) return { added: 0, removed: 0 };

    let added = 0;
    let removed = 0;
    for (const g of state.groups) {
        if (!groupShown(g)) continue;
        const items = visibleItems(g);
        const dup = items.filter(canAutoDelete);
        if (!dup.length) continue;

        // 组内有受保护文件时它本身就是保留项，不必再按策略挑（其余 dup 都该删）
        const keep = items.some((it) => it.role === "protected") ? null : pickKeepItem(items, rule);
        for (const it of dup) {
            if (it === keep) {
                if (state.selected.delete(it.id)) removed++;
                continue;
            }
            if (!state.selected.has(it.id)) { state.selected.add(it.id); added++; }
        }
    }
    if (added || removed) syncSelectionUI();
    return { added, removed };
}

// ---------------------------------------------------------------- 删除

async function deleteSelected() {
    if (state.deleting || state.scanning) return;
    const ids = [...state.selected];
    if (!ids.length) return;

    let bytes = 0;
    for (const id of ids) {
        const it = state.itemById.get(id);
        if (it) bytes += it.size || 0;
    }

    const msg = F("confirm_delete_msg").replace("{n}", String(ids.length)).replace("{size}", fmtBytes(bytes));
    const ans = await showMessageBox(F("confirm_delete_title"), msg, "YES_NO", "WARNING");
    if (ans !== "YES") return;

    state.deleting = true;
    $("sf_scan").disabled = true;      // 删除期间不允许再起扫描任务
    try {
        const res = await trashSelectedFiles(ids);

        const failed = [];
        for (const it of (res.items || [])) {
            if (it.ok) {
                state.deleted.add(it.id);
                state.selected.delete(it.id);
            } else {
                failed.push(it);
            }
        }

        renderGroups(true);

        if (res.deleted) {
            toast(F("deleted").replace("{n}", String(res.deleted)).replace("{size}", fmtBytes(res.freedBytes)), "success");
        }
        if (failed.length) {
            const lines = failed.slice(0, 8).map((f) => F("fail_line")
                .replace("{name}", baseName(f.path) || "?")
                .replace("{error}", f.error || F("fail_unknown")));
            const more = failed.length > 8 ? F("more_fail").replace("{n}", String(failed.length - 8)) : "";
            await showMessageBox(
                F("partial_title"),
                F("partial_msg")
                    .replace("{ok}", String(res.deleted || 0))
                    .replace("{n}", String(failed.length))
                    .replace("{lines}", lines.join("\n"))
                    .replace("{more}", more),
                "OK",
                "WARNING"
            );
        }
    } catch (e) {
        toast(F("delete_failed") + e.message, "error");
    } finally {
        state.deleting = false;
        $("sf_scan").disabled = false;
        refreshSummary();
    }
}

// ---------------------------------------------------------------- 缓存

// 缓存目录显示在左栏底部：路径本身可点，直接在资源管理器里打开
function renderCachePath(p) {
    const box = $("sf_cache_path");
    box.textContent = p;
    box.dataset.path = p;
    box.title = p + F("open_in_explorer");
}

async function clearCache() {
    if (state.scanning || state.deleting) {
        toast(F("busy_clear_cache"), "warn");
        return;
    }
    const ans = await showMessageBox(
        F("clear_cache_title"),
        F("clear_cache_msg"),
        "YES_NO",
        "QUESTION"
    );
    if (ans !== "YES") return;

    try {
        const res = await clearScanCache();
        const removed = (res.removed && res.removed.length) ? res.removed.join(", ") : F("cache_none");
        toast(F("cache_cleared").replace("{removed}", removed).replace("{size}", fmtBytes(res.freedBytes)), "success");
        renderCachePath(res.cacheDir);
    } catch (e) {
        toast(F("clear_cache_failed") + e.message, "error");
    }
}

// ---------------------------------------------------------------- 显示方式

// 切换缩略图 / 列表：只重建结果区，不动扫描数据
function setView(view) {
    const next = view === "list" ? "list" : "grid";
    if (next === state.view) return;
    state.view = next;
    syncViewUI();
    saveState();
    if (state.groups.length) renderGroups(true);
}

function syncViewUI() {
    document.querySelectorAll("#sf_view_toggle .btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.view === state.view);
    });
}

// ---------------------------------------------------------------- 初始化

function bindUI() {
    $("sf_add_row").addEventListener("click", addEmptyRoot);
    folderDrag.bindTable($("sf_roots"));
    $("sf_toggle_edit").addEventListener("click", () => setDirEditing(!dirEditing));

    // 点到目录区（输入框/状态按钮获得焦点）就展开编辑态；点右侧结果区自动收起
    document.querySelector(".sf-directory").addEventListener("focusin", (e) => {
        // “编辑/完成”按钮自身要能切换状态，不能被这里的自动展开顶掉
        if (e.target.id !== "sf_toggle_edit") setDirEditing(true);
    });
    document.querySelector(".sf-content").addEventListener("pointerdown", () => setDirEditing(false));

    $("sf_scan").addEventListener("click", startScan);
    $("sf_clear_cache").addEventListener("click", clearCache);
    $("sf_cache_path").addEventListener("click", () => revealInExplorer($("sf_cache_path").dataset.path));

    $("sf_mode").value = String(state.mode);
    // 换预设只填数值，勾选状态由用户自己决定
    $("sf_mode").addEventListener("change", (e) => {
        state.mode = Number(e.target.value);
        applyPreset(state.mode);
        updateModeUI();
        saveState();
    });
    $("sf_th_reset").addEventListener("click", () => {
        state.mode = DEFAULT_MODE;
        $("sf_mode").value = String(DEFAULT_MODE);
        applyPreset(DEFAULT_MODE);
        updateModeUI();
        saveState();
    });
    // 四项判定条件：勾选=参与，滑块与数字框双向同步
    document.querySelectorAll(".sf-th-row").forEach((row) => {
        const k = row.dataset.key;
        const onBox = row.querySelector(".sf-th-on");
        const range = row.querySelector(".sf-th-range");
        const num = row.querySelector(".sf-th-num");
        onBox.addEventListener("change", () => {
            state.th[k].on = onBox.checked;
            updateModeUI();
            saveState();
        });
        range.addEventListener("input", () => {
            state.th[k].val = clampTh(k, range.value);
            num.value = String(state.th[k].val);
        });
        range.addEventListener("change", saveState);   // 拖完再落盘，避免频繁写文件
        num.addEventListener("change", () => {
            state.th[k].val = clampTh(k, num.value);
            updateModeUI();
            saveState();
        });
    });

    const keep = $("sf_keep_secondary");
    keep.checked = state.keepSecondary;
    keep.addEventListener("change", () => {
        state.keepSecondary = keep.checked;
        saveState();
    });

    // 忽略整组都是保护图像的组：只是不显示，重新扫描也不会带上这个开关
    const skip = $("sf_skip_protected_only");
    skip.checked = state.skipProtectedOnly;
    skip.addEventListener("change", () => {
        state.skipProtectedOnly = skip.checked;
        saveState();
        if (state.groups.length) renderGroups(true);   // 只重画结果区，不动扫描数据
        refreshSummary();
    });

    syncViewUI();
    $("sf_view_toggle").addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-view]");
        if (btn) setView(btn.dataset.view);
    });

    $("sf_groups").addEventListener("change", onCheckChange);
    $("sf_select_all").addEventListener("click", () => {
        const n = selectDuplicates();
        toast(n ? F("auto_selected_n").replace("{n}", String(n)) : F("auto_none"), "info");
    });
    // 自动选择：选完立刻复位成占位项，下次还能再选同一个策略重算
    const autoPick = $("sf_auto_pick");
    autoPick.addEventListener("change", () => {
        const strategy = autoPick.value;
        const label = autoPick.selectedOptions[0].textContent;   // 复位前先取提示文案
        autoPick.value = "";
        if (!strategy) return;
        const { added, removed } = autoSelectByStrategy(strategy);
        if (!added && !removed) {
            toast(F("auto_nothing").replace("{label}", label), "info");
            return;
        }
        const parts = [];
        if (added) parts.push(F("auto_added").replace("{n}", String(added)));
        if (removed) parts.push(F("auto_removed").replace("{n}", String(removed)));
        toast(F("auto_done").replace("{label}", label).replace("{parts}", parts.join(F("auto_join"))), "info");
    });
    $("sf_clear_sel").addEventListener("click", () => {
        state.selected.clear();
        syncSelectionUI();
    });
    $("sf_delete").addEventListener("click", deleteSelected);

    // 滚动到底部时继续渲染
    $("sf_groups").addEventListener("scroll", (e) => {
        const box = e.target;
        if (state.rendered >= state.groups.length) return;
        if (box.scrollTop + box.clientHeight > box.scrollHeight - 400) renderGroups(false);
    });
}

export async function initSimilarFinder() {
    // 配置与索引都放在缓存目录，先建好；不可写时不影响浏览，保存时才提示
    try { await createDirectory(getCacheDir()); } catch (e) { /* 留给保存时提示 */ }
    await loadState();
    renderRoots();
    $("sf_mode").value = String(state.mode);   // 先对齐下拉框，档位说明才取得到正确的名字
    updateModeUI();
    bindUI();
    renderCachePath(getCacheDir());

    try {
        await ensureBackend();
    } catch (e) {
        // 把后端自己的 stderr 贴出来：这类问题（路径不可写、被杀软拦、端口被占）
        // 在控制台里翻起来太麻烦，直接显示在窗口里更省事
        const tail = getBackendLogs().slice(-6).join("\n");
        renderEmpty(F("backend_not_started") + e.message + (tail ? "\n\n" + F("diag") + "\n" + tail : ""));
        console.error(e, getBackendLogs());
        return;
    }

    // 有上次的目录配置就直接提示可以扫描
    if (!state.roots.length) {
        renderEmpty(F("add_dir_first"));
    } else {
        renderEmpty(F("roots_remembered").replace("{n}", String(state.roots.length)));
    }
}
