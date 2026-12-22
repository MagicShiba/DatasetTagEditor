// similarFinder.js - 相似图查找窗口的主逻辑
//
// 职责：目录清单（含保护/排除）→ 提交扫描任务 → 拉进度 → 分页拉分组 → 渲染网格 →
//       勾选 → 删除到回收站。
//
// 两种查找方式：
//   hash（默认）—— 哈希判定全在后端 simindex.exe，前端只做交互；
//   sem  —— 语义判定（Embedding）。编码/取缓存在前端（semSimilar），
//           全对相似度与分组交给后端 simindex 的 /semgroup，前端仍只做交互。

import { ensureBackend, api, getBackendLogs, clearScanCache, getCacheDir, persistIndex, trashSelectedFiles } from "./simBackend.js";
import { findSemanticGroups, trashSemanticFiles, SEM_TH_MIN, SEM_TH_MAX, SEM_TH_DEFAULT } from "./semSimilar.js";
import { cacheDir } from "./semCache.js";
import { readBinaryFile, showFolderDialog, showMessageBox, revealInExplorer, openWithDefaultApp, createDirectory } from "./api.js";
import { createFolderDrag } from "./folderDrag.js";
import { formatBytes as fmtBytes, getBasename as baseName, dirKey, isUnderKey } from "./utils.js";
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
    engine: "hash",         // 查找方式：hash=哈希结构 / sem=语义向量
    semTh: SEM_TH_DEFAULT,  // 语义模式的余弦阈值（0.92 = 认为几乎同一张图）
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
    th: {                   // 四项阈值，可单独启用（仅哈希模式）
        phash: { on: true, val: 8 },
        dhash: { on: true, val: 10 },
        whash: { on: true, val: 12 },
        color: { on: true, val: 22 },
    },
    scanMode: null,         // 本次结果用的档位（完全一致档只显示逐字节相同的组）
    resultEngine: "hash",   // 本次结果由哪种方式产生（决定分组口径与删除通道）
    semCancel: false,       // 语义扫描的取消标记（编码批次之间检查）
    semId: 0,               // 语义结果的 id 序列（后端 id 只对哈希结果有效）
    cached: 0,              // 上次扫描命中的缓存张数（只用于摘要显示）
    encoded: 0,             // 语义模式下本次新编的向量张数
    view: "grid",           // 结果显示方式：grid 缩略图 / list 列表
    autoPickRule: "all",    // 合并按钮当前规则：all=全选重复项 / newest / oldest / largest / smallest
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
    if (o.engine === "sem" || o.engine === "hash") state.engine = o.engine;
    if (Number.isFinite(o.semTh)) state.semTh = clampSemTh(o.semTh);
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
        engine: state.engine, semTh: state.semTh,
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

// ---------------------------------------------------------------- 查找方式

const clampSemTh = (v) => {
    const n = Math.round(Number(v) * 100) / 100;
    if (!Number.isFinite(n)) return SEM_TH_DEFAULT;
    return Math.min(SEM_TH_MAX, Math.max(SEM_TH_MIN, n));
};

// 语义阈值控件：滑块与数字框同步，两位小数
function syncSemUI() {
    const v = state.semTh;
    $("sf_sem_th").value = String(v);
    $("sf_sem_th_num").value = v.toFixed(2);
    $("sf_sem_desc").textContent = F("sem_th_desc").replace("{v}", v.toFixed(2));
}

// 切换查找方式：哈希设置与语义设置分别整块显示，不互相干扰
function updateEngineUI() {
    const sem = state.engine === "sem";
    $("sf_hash_block").hidden = sem;
    $("sf_sem_block").hidden = !sem;
    // 禁用态统一由 setScanning 管，这里只切换高亮
    document.querySelectorAll("#sf_engine button").forEach((b) => {
        b.classList.toggle("active", b.dataset.engine === state.engine);
    });

    if (sem) syncSemUI();
    else updateModeUI();

    // 缓存目录跟着切换：哈希索引在 cache/simindex，语义向量在 cache/semantic
    renderCachePath(sem ? cacheDir() : getCacheDir());
    const clr = $("sf_clear_cache");
    // 语义缓存与「语义搜索」共用，清掉会连带影响那边的检索，所以这里只读不删
    clr.disabled = state.scanning || sem;
    clr.title = sem ? F("clear_cache_sem_title") : F("clear_cache_title");
}

function setScanning(on) {
    state.scanning = on;
    // 扫描任务使用提交时的目录规则，期间锁定配置，防止显示状态与结果保护状态不一致。
    // 查找方式也锁：两种方式的结果口径完全不同，扫描中切换会让显示与数据错位
    const lockSel = ".sf-directory input, .sf-directory button, .sf-th-list input,"
        + " #sf_sem_block input, #sf_mode, #sf_th_reset, #sf_sem_reset,"
        + " #sf_keep_secondary, #sf_engine button";
    document.querySelectorAll(lockSel).forEach((control) => { control.disabled = on; });

    const btn = $("sf_scan");
    btn.textContent = on ? F("scan_cancel") : F("scan_start");
    btn.classList.toggle("danger", on);
    btn.classList.toggle("primary", !on);
    $("sf_clear_cache").disabled = on;   // 扫描中不允许清缓存（后端也会拒绝）

    // 解锁后要按当前方式重新算一遍禁用态：完全一致档的四项条件本来就该是灰的
    if (!on) updateEngineUI();

    refreshSummary();              // 扫描中禁用“全选/自动选择/删除”，顺手刷新按钮状态
}

async function startScan() {
    if (state.deleting) { toast(F("busy_deleting"), "warn"); return; }
    if (state.scanning) {
        // 语义模式的取消是前端自己管的：置个标记，编码批次之间会检查
        if (state.engine === "sem") {
            state.semCancel = true;
            toast(F("cancelling"), "warn");
            return;
        }
        try { await api("/job/cancel", { method: "POST" }); toast(F("cancelling"), "warn"); } catch (e) { toast(e.message, "error"); }
        return;
    }
    // 只有“参与”状态的行才会被提交；空行（新加但没填路径）同样跳过
    const usable = state.roots.filter((r) => r.st === "on" && r.path);
    if (!usable.length) {
        toast(F("need_dir"), "warn");
        return;
    }
    if (state.engine === "sem") {
        await startSemanticScan(usable);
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
    clearResults();
    state.scanMode = state.mode;
    state.resultEngine = "hash";

    // 排除：把整棵目录交给后端的排除列表；“不参与”的行什么都不提交，
    // 目录留在索引里不动，下次改回“参与”仍能命中缓存
    const excludes = [];
    state.roots.forEach((r) => {
        if (!r.path) return;
        if (r.st === "off") excludes.push(r.path);
        else if (r.st === "on") r.excludes.forEach((e) => excludes.push(e));
    });

    beginScan();
    lastSample = { t: 0, done: 0 };
    pollFails = 0;

    try {
        // 哈希后端可能因为上次只用语义模式而没启动，提交任务前补一次
        await ensureBackend();
        await api("/job", {
            method: "POST",
            body: {
                roots: rootPayload(usable),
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
        endScan();
        toast(e.message, "error");
    }
}

// 清空上一次结果（两种方式共用）。语义结果的 id 是前端自己发的，一并归零
function clearResults() {
    state.groups = [];
    state.itemById.clear();
    state.selected.clear();
    state.deleted.clear();
    state.rendered = 0;
    state.cached = 0;
    state.encoded = 0;
    state.semId = 0;
    $("sf_groups").textContent = "";
    $("sf_more").hidden = true;
}

/**
 * 提交给算法的根目录信息。语义模式要额外带每一行自己的排除列表，
 * 哈希模式交给后端的 excludes 汇总（多出的字段后端会忽略）。
 */
function rootPayload(roots, withExcludes = false) {
    return roots.map((r) => {
        const o = {
            path: r.path, protected: !!r.protected, main: !!r.main,
            scanLevel: r.scanLevel !== false, scanChildren: r.scanChildren !== false,
            uniqueOnly: !!r.uniqueOnly,
        };
        if (withExcludes) o.excludes = r.excludes || [];
        return o;
    });
}

// ---------------------------------------------------------------- 语义扫描

/**
 * 语义模式：前端编码/取缓存 → 按余弦阈值分组 → 转成与哈希结果同构的结构。
 * 缓存复用规则见 semSimilar 顶部注释：已编过的目录直接读，缺的只补进最近的已有缓存。
 */
async function startSemanticScan(usable) {
    // 「排除」状态的行整棵提交为排除；「不参与」的行什么都不提交
    const excludes = state.roots.filter((r) => r.path && r.st === "off").map((r) => r.path);

    clearResults();
    state.resultEngine = "sem";
    state.semCancel = false;
    beginScan();

    try {
        const res = await findSemanticGroups(
            rootPayload(usable, true),
            {
                threshold: state.semTh,
                excludes,
                cancelled: () => state.semCancel,
                onProgress: (p) => showProgress(true, p.pct, p.text, p.cur),
            },
        );

        if (res.cancelled) {
            endScan();
            toast(F("cancelled_toast"), "warn");
            renderEmpty(F("cancelled_empty"));
            return;
        }

        state.cached = res.stats.cached || 0;
        state.encoded = res.stats.encoded || 0;
        state.groups = toSemanticGroups(res.groups, usable);
        endScan();

        if (!state.groups.length) {
            renderEmpty(emptyGroupsText());
        } else {
            renderGroups(true);
            // 语义相似不是"一模一样"，自动勾选风险偏高：只提示组数，让用户逐组确认
            toast(F("sem_found").replace("{n}", String(state.groups.length)), "info");
        }
        if (res.truncated) toast(F("sem_truncated"), "warn");
        refreshSummary();
    } catch (e) {
        endScan();
        const msg = String((e && e.message) || e);
        toast(F("scan_failed") + msg, "error");
        renderEmpty(msg);
    }
}

/**
 * 把语义分组转成结果区通用的结构（items 带 role，可直接复用渲染与勾选逻辑）。
 * 角色规则与后端 keeperLess 保持一致：受保护优先 → 根目录靠前 → 文件更大 → 路径靠前；
 * 有受保护副本且没勾"仍额外保留一份"时，不再从中挑保留项。
 */
function toSemanticGroups(raw, roots) {
    const hasMain = roots.some((r) => r.main);
    const out = [];
    for (const g of raw) {
        const members = g.members.map((m) => ({ ...m, protected: !!roots[m.root].protected }))
            .sort((a, b) => {
                const ua = !!roots[a.root].uniqueOnly;
                const ub = !!roots[b.root].uniqueOnly;
                if (ua !== ub) return ua ? 1 : -1;
                if (a.protected !== b.protected) return a.protected ? -1 : 1;
                if (a.root !== b.root) return a.root - b.root;
                if (a.size !== b.size) return b.size - a.size;
                return String(a.path).localeCompare(String(b.path));
            });
        if (members.length < 2) continue;
        // 与后端一致：勾了"主目录"的根，只保留涉及主目录的组
        if (hasMain && !members.some((m) => roots[m.root].main)) continue;

        const hasProtected = members.some((m) => m.protected);
        const firstDup = members.find((m) => !m.protected) || null;
        // 与后端一致：有受保护副本时不额外保留；要保留的那张若来自"搜索唯一项目"目录，同样不保留
        const keepRoot = firstDup ? roots[firstDup.root] : null;
        const keepPath = (hasProtected && (!state.keepSecondary || (keepRoot && keepRoot.uniqueOnly)))
            ? null
            : (firstDup && firstDup.path);

        const items = members.map((m) => {
            const id = ++state.semId;
            const it = {
                id, path: m.path, size: m.size || 0,
                w: 0, h: 0,                       // 语义缓存不存尺寸，界面按"未知"处理
                mtime: m.mtime || 0, root: m.root,
                role: m.protected ? "protected" : (keepPath && m.path === keepPath ? "keep" : "dup"),
            };
            state.itemById.set(id, it);
            return it;
        });
        out.push({
            sem: true, exact: false, maxDist: 0,
            sim: g.sim, minSim: g.minSim, maxSim: g.maxSim, items,
        });
    }
    return out;
}

// 开始扫描：收起左栏、锁住配置、亮出进度条（两种查找方式共用）
function beginScan() {
    setDirEditing(false);
    setScanning(true);
    showProgress(true, 0, F("submitting"));
}

// 扫描收尾：解锁控件并收起进度条（成功 / 取消 / 失败三条路共用）
function endScan() {
    setScanning(false);
    showProgress(false);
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
        endScan();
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
        endScan();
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

// 结果区空白时的说明：语义模式与完全一致档各说各的，避免用户以为筛选坏了
function emptyGroupsText() {
    if (state.resultEngine === "sem") return F("empty_sem").replace("{v}", state.semTh.toFixed(2));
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
//   语义模式：只显示前端算出来的语义分组（后端哈希结果不可能出现在这里）；
//   哈希模式：state.scanMode 是本次结果用的档位，完全一致档只认逐字节相同的组，
//             万一后端还是旧版本（会按哈希返回近似组），这里再兜一层。
function groupShown(g) {
    const items = visibleItems(g);
    if (items.length < 2) return false;
    if (isSkippedGroup(items)) return false;
    if (state.resultEngine === "sem") return !!g.sem;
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

    // 组类型：完全重复 / 哈希一致 / 相似 / 语义相似
    const kind = g.sem
        ? F("kind_semantic")
        : (g.exact ? F("kind_exact") : (g.maxDist === 0 ? F("kind_hash") : F("kind_similar")));
    const tone = g.sem ? "semantic" : (g.exact ? "exact" : "similar");
    const badge = el("span", `sf-badge ${tone}`, kind);
    head.appendChild(badge);

    const deletable = items.filter(canAutoDelete).length;
    const bytes = items.reduce((s, it) => s + (it.size || 0), 0);
    head.appendChild(el("span", "sf-group-meta", F("group_meta")
            .replace("{n}", String(items.length)).replace("{d}", String(deletable)).replace("{size}", fmtBytes(bytes))));
    if (g.sem) {
        // 语义模式给出组内平均余弦；完整区间（最低~最高）放在 title 里
        const sim = el("span", "sf-group-dist", F("group_sim").replace("{v}", Number(g.sim).toFixed(3)));
        sim.title = F("group_sim_title")
            .replace("{min}", Number(g.minSim).toFixed(3))
            .replace("{max}", Number(g.maxSim).toFixed(3));
        head.appendChild(sim);
    } else if (!g.exact) {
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

    // 语义结果没有宽高（缓存里只存路径/大小/时间），只显示大小并给出"未知尺寸"提示
    const dims = it.w && it.h ? `${it.w}×${it.h} · ` : "";
    const meta = el("div", "sf-item-meta", `${dims}${fmtBytes(it.size)}`);
    if (!(it.w && it.h)) meta.title = F("size_unknown");
    box.appendChild(meta);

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

    // 缓存命中数放在摘要里，方便确认"第二次扫描确实走了缓存"；
    // 语义模式再加一项"本次新编码"，一眼能看出有没有复用语义搜索的缓存
    $("sf_summary").textContent = state.groups.length
        ? F("summary_main")
            .replace("{g}", String(groupCount)).replace("{d}", String(delCount)).replace("{size}", fmtBytes(bytes))
            + (state.cached ? F("summary_cached").replace("{n}", String(state.cached)) : "")
            + (state.resultEngine === "sem" && state.encoded ? F("summary_encoded").replace("{n}", String(state.encoded)) : "")
            + (selCount ? F("summary_selected").replace("{n}", String(selCount)).replace("{size}", fmtBytes(selBytes)) : "")
        : F("not_scanned");

    const hasSel = selCount > 0;
    const del = $("sf_delete");
    del.disabled = !hasSel || state.scanning || state.deleting;
    // 选中数量与大小已在摘要里显示，按钮只留动作名，避免重复
    del.textContent = F("delete_selected");
    $("sf_clear_sel").disabled = !hasSel;
    const pickDisabled = state.scanning || state.deleting || !state.groups.length;
    $("sf_pick_main").disabled = pickDisabled;
    $("sf_pick_arrow").disabled = pickDisabled;
    if (pickDisabled) closePickMenu();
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

// 按规则选择：每组保留一张（受保护项不参与），其余可删项全部勾选。
// 候选包括后端默认标成 keep 的项，否则切换规则时旧保留项会残留未勾选，导致一组留下两张。
function autoSelectByStrategy(strategy) {
    const rule = AUTO_KEEP_RULE[strategy];
    if (!rule) return { added: 0, removed: 0 };

    let added = 0;
    let removed = 0;
    for (const g of state.groups) {
        if (!groupShown(g)) continue;
        const items = visibleItems(g);
        const candidates = items.filter((it) => it.role !== "protected");
        if (!candidates.length) continue;

        // 组内有受保护文件时它本身就是保留项，不必再按策略挑（其余非保护项都该删）
        const keep = items.some((it) => it.role === "protected") ? null : pickKeepItem(candidates, rule);
        for (const it of candidates) {
            const shouldSelect = it !== keep;
            if (shouldSelect) {
                if (!state.selected.has(it.id)) { state.selected.add(it.id); added++; }
            } else if (state.selected.delete(it.id)) {
                removed++;
            }
        }
    }
    if (added || removed) syncSelectionUI();
    return { added, removed };
}

// ---------------------------------------------------------------- 删除

// 删除前确认：两种查找方式的文案相同，只有实际删除通道不同
async function confirmDelete(items) {
    const bytes = items.reduce((s, it) => s + (it.size || 0), 0);
    const msg = F("confirm_delete_msg").replace("{n}", String(items.length)).replace("{size}", fmtBytes(bytes));
    return (await showMessageBox(F("confirm_delete_title"), msg, "YES_NO", "WARNING")) === "YES";
}

/**
 * 删除结果的统一记账：成功的从选中里去掉并标记已删，失败的最多列 8 条弹窗。
 * @param {{deleted:number, freedBytes:number, items:Array}} res
 * @param {Map<string, number>} idByPath 回收站只认路径，用它把 id 认回来
 */
async function finishDelete(res, idByPath) {
    const failed = [];
    for (const r of res.items || []) {
        const id = r.id != null ? r.id : idByPath.get(r.path);
        if (r.ok) {
            if (id != null) { state.deleted.add(id); state.selected.delete(id); }
        } else {
            failed.push({ ...r, id });
        }
    }
    renderGroups(true);
    if (res.deleted) {
        toast(F("deleted").replace("{n}", String(res.deleted)).replace("{size}", fmtBytes(res.freedBytes)), "success");
    }
    if (!failed.length) return;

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

/**
 * 删除外壳：确认 → 执行 → 记账 → 收尾。
 * 哈希结果走后端 /delete（它还要维护索引），语义结果走系统回收站。
 * @param {Array} items 待删项，需要 id / path / size
 * @param {(items) => Promise<object>} run 实际删除，返回 {deleted, freedBytes, items}
 */
async function runDelete(items, run) {
    if (!items.length || !(await confirmDelete(items))) return;
    const idByPath = new Map(items.map((it) => [it.path, it.id]));
    state.deleting = true;
    $("sf_scan").disabled = true;      // 删除期间不允许再起扫描任务
    try {
        await finishDelete(await run(items), idByPath);
    } catch (e) {
        toast(F("delete_failed") + ((e && e.message) || e), "error");
    } finally {
        state.deleting = false;
        $("sf_scan").disabled = false;
        refreshSummary();
    }
}

async function deleteSelected() {
    if (state.deleting || state.scanning) return;
    const ids = [...state.selected];
    if (!ids.length) return;
    const items = ids.map((id) => state.itemById.get(id)).filter(Boolean);

    if (state.resultEngine === "sem") {
        // 分组是前端算的，simindex 的 /delete 不认识这些 id；
        // 勾选阶段已排除受保护项，这里再按根目录复核一次路径，防止结果过期后删到范围外
        const rootKeys = state.roots.filter((r) => r.path && r.st === "on").map((r) => dirKey(r.path));
        const safe = items.filter((it) => it.role !== "protected"
            && rootKeys.some((k) => isUnderKey(dirKey(it.path), k)));
        return runDelete(safe, (list) => trashSemanticFiles(list.map((it) => it.path)));
    }
    return runDelete(items, () => trashSelectedFiles(ids));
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

// ---------------------------------------------------------------- 按规则选中

const PICK_RULE_KEYS = {
    all: "select_all",
    newest: "auto_newest",
    oldest: "auto_oldest",
    largest: "auto_largest",
    smallest: "auto_smallest",
};

// 把当前规则同步到主按钮文案和菜单高亮
function syncPickUI() {
    const rule = PICK_RULE_KEYS[state.autoPickRule] ? state.autoPickRule : "all";
    state.autoPickRule = rule;
    const key = PICK_RULE_KEYS[rule];
    const label = $("sf_pick_label");
    label.dataset.i18n = "similar." + key;
    label.textContent = F(key);
    $("sf_pick_list").querySelectorAll(".sf-pick-option").forEach((btn) => {
        const active = btn.dataset.rule === rule;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-checked", String(active));
    });
}

function closePickMenu() {
    const menu = $("sf_pick_list");
    const arrow = $("sf_pick_arrow");
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    if (arrow) arrow.setAttribute("aria-expanded", "false");
}

// 点击主按钮/菜单项时执行当前规则
function applyPickRule() {
    if (state.scanning || state.deleting || !state.groups.length) return;
    const rule = state.autoPickRule;
    if (rule === "all") {
        const n = selectDuplicates();
        toast(n ? F("auto_selected_n").replace("{n}", String(n)) : F("auto_none"), "info");
        return;
    }
    const { added, removed } = autoSelectByStrategy(rule);
    const label = F(PICK_RULE_KEYS[rule]);
    if (!added && !removed) {
        toast(F("auto_nothing").replace("{label}", label), "info");
        return;
    }
    const parts = [];
    if (added) parts.push(F("auto_added").replace("{n}", String(added)));
    if (removed) parts.push(F("auto_removed").replace("{n}", String(removed)));
    toast(F("auto_done").replace("{label}", label).replace("{parts}", parts.join(F("auto_join"))), "info");
}

function bindPickMenu() {
    $("sf_pick_main").addEventListener("click", () => {
        closePickMenu();
        applyPickRule();
    });
    $("sf_pick_arrow").addEventListener("click", () => {
        const menu = $("sf_pick_list");
        if (!menu.hidden) { closePickMenu(); return; }
        menu.hidden = false;
        $("sf_pick_arrow").setAttribute("aria-expanded", "true");
    });
    $("sf_pick_list").addEventListener("click", (e) => {
        const btn = e.target.closest(".sf-pick-option");
        if (!btn) return;
        state.autoPickRule = PICK_RULE_KEYS[btn.dataset.rule] ? btn.dataset.rule : "all";
        syncPickUI();
        closePickMenu();
        applyPickRule();
    });
    // 点菜单外或按 Esc 收起
    document.addEventListener("click", (e) => {
        if (!e.target.closest("#sf_pick_menu")) closePickMenu();
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closePickMenu();
    });
    syncPickUI();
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

    // 查找方式：切换只改界面，不清结果（换回原方式还能看上一轮结果，重新扫描才覆盖）
    $("sf_engine").addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-engine]");
        if (!btn || state.scanning) return;
        const next = btn.dataset.engine === "sem" ? "sem" : "hash";
        if (next === state.engine) return;
        state.engine = next;
        updateEngineUI();
        saveState();
    });

    // 语义阈值：滑块拖动时实时显示，松手才落盘；数字框失焦/回车时校正
    const setSemTh = (v, save = true) => {
        state.semTh = clampSemTh(v);
        syncSemUI();
        if (save) saveState();
    };
    $("sf_sem_th").addEventListener("input", () => setSemTh($("sf_sem_th").value, false));
    $("sf_sem_th").addEventListener("change", saveState);
    $("sf_sem_th_num").addEventListener("change", () => setSemTh($("sf_sem_th_num").value));
    $("sf_sem_reset").addEventListener("click", () => setSemTh(SEM_TH_DEFAULT));

    // 换预设只填数值，勾选状态由用户自己决定（下拉框的初始值由 initSimilarFinder 对齐）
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
    // 注意只取哈希区块里的行：语义区块也用了 sf-th-row 样式，但它没有 data-key 和开关
    document.querySelectorAll("#sf_hash_block .sf-th-row").forEach((row) => {
        const k = row.dataset.key;
        const onBox = row.querySelector(".sf-th-on");
        const range = row.querySelector(".sf-th-range");
        const num = row.querySelector(".sf-th-num");
        if (!k || !onBox || !range || !num) return;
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
    bindPickMenu();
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
    updateEngineUI();
    bindUI();

    // 语义模式不用哈希后端；等真正开始扫描哈希时再拉起（见 startScan）
    if (state.engine !== "sem") {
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
    }

    // 有上次的目录配置就直接提示可以扫描
    if (!state.roots.length) {
        renderEmpty(F("add_dir_first"));
    } else {
        renderEmpty(F("roots_remembered").replace("{n}", String(state.roots.length)));
    }
}
