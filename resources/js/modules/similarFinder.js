// similarFinder.js - 相似图查找窗口的主逻辑
//
// 职责：目录清单（含保护/排除）→ 提交扫描任务 → 拉进度 → 分页拉分组 → 渲染网格 →
//       勾选 → 删除到回收站。算法与判定全部在后端（simindex.exe），前端只做交互。

import { ensureBackend, api, getBackendLogs, clearScanCache, getCacheDir, persistIndex, trashSelectedFiles } from "./simBackend.js";
import { readBinaryFile, showFolderDialog, showMessageBox, revealInExplorer, openWithDefaultApp, createDirectory } from "./api.js";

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
// 内置档位的数值（0=完全一致 … 4=构图相似）；颜色 100% 等于不设限
// 颜色口径：0.15 ≈ 容忍 30° 以内整体偏色，0.22 ≈ 50°，0.40 ≈ 90°
const PRESET_VALUES = {
    0: { phash: 0, dhash: 0, whash: 0, color: 100 },
    1: { phash: 4, dhash: 6, whash: 8, color: 15 },
    2: { phash: 8, dhash: 10, whash: 12, color: 22 },
    3: { phash: 12, dhash: 12, whash: 16, color: 40 },
    4: { phash: 16, dhash: 16, whash: 20, color: 100 },
};

const state = {
    roots: [],              // [{ path, protected, excludes: [] }]
    mode: 2,                // 最近一次选用的预设档位（手改数值后仅作说明用）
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

function baseName(p) {
    const s = String(p || "");
    const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
    return i >= 0 ? s.slice(i + 1) : s;
}

function fmtBytes(n) {
    const b = Number(n) || 0;
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + " GB";
    if (b >= 1048576) return (b / 1048576).toFixed(1) + " MB";
    if (b >= 1024) return Math.round(b / 1024) + " KB";
    return b + " B";
}

function roleText(role) {
    if (role === "protected") return "保护";
    if (role === "keep") return "保留";
    return "重复";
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

function setDirEditing(on) {
    const next = !!on;
    if (next === dirEditing) return;
    dirEditing = next;
    document.querySelector(".sf-app").classList.toggle("sf-edit-dir", dirEditing);
    const btn = $("sf_toggle_edit");
    btn.textContent = dirEditing ? "完成" : "编辑";
    btn.title = dirEditing
        ? "收起目录编辑区，把横向空间让给结果"
        : "展开目录编辑区（显示状态列与排序按钮）";
    // 从窄变宽后把表格滚回左边缘，否则会停在半截的横向滚动位置
    if (dirEditing) document.querySelector(".sf-table-wrap").scrollLeft = 0;
}

function applySavedState(o) {
    if (!o || !Array.isArray(o.roots)) return;
    state.roots = o.roots.filter((r) => r && r.path).map((r) => ({
        path: String(r.path), protected: !!r.protected, main: !!r.main,
        scan: r.scan !== false, scanLevel: r.scanLevel !== false,
        scanChildren: r.scanChildren !== false, uniqueOnly: !!r.uniqueOnly,
        excludes: Array.isArray(r.excludes) ? r.excludes.map(String) : [],
    }));
    if (typeof o.mode === "number") state.mode = o.mode;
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
        roots: state.roots, mode: state.mode, keepSecondary: state.keepSecondary,
        skipProtectedOnly: state.skipProtectedOnly,
        view: state.view, th: state.th,
    });
    saveQueue = saveQueue.then(async () => {
        try { await Neutralino.filesystem.writeFile(stateFile(), snapshot); }
        catch (e) { toast("目录配置保存失败：" + ((e && e.message) || e), "warn"); }
    });
    return saveQueue;
}

function renderRoots() {
    const table = $("sf_roots");
    table.textContent = "";
    if (!state.roots.length) {
        table.appendChild(el("div", "sf-root-empty", "还没有目录：点下面的“+ 添加目录”，或新增一行后点行首 📁 选择"));
        return;
    }
    state.roots.forEach((r, i) => {
        const row = el("div", "sf-root-row");

        // 第 1 列：📁 走系统目录选择
        const pick = el("button", "btn compact sf-dir-pick", "📁");
        pick.type = "button";
        pick.title = r.path ? "更换目录（系统选择框）" : "选择目录（系统选择框）";
        pick.setAttribute("aria-label", "选择目录");
        pick.addEventListener("click", () => pickRootPath(i));
        row.appendChild(pick);

        const path = el("input", "sf-root-path-input");
        path.type = "text";
        path.value = r.path;
        path.placeholder = "选择或输入目录路径";
        path.title = "目录路径（可直接编辑）";
        path.addEventListener("change", () => {
            if (!applyRootPath(i, path.value)) { path.value = r.path; return; }
            renderRoots();
        });
        path.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); path.blur(); } });
        row.appendChild(path);

        row.classList.toggle("sf-excluded", r.scan === false);
        const status = el("button", "btn compact sf-state-toggle", r.scan === false ? "已排除" : "已包含");
        status.title = "点击切换包含 / 排除整个目录";
        status.setAttribute("aria-pressed", String(r.scan !== false));
        status.addEventListener("click", () => { r.scan = r.scan === false; saveState(); renderRoots(); });
        row.appendChild(status);

        // 后面几列只在编辑态显示（CSS 里按 sf-col-opt 隐藏）
        const toggle = (label, active, title, fn) => {
            const b = el("button", "btn compact sf-state-toggle sf-col-opt" + (active ? " active" : ""), active ? "是" : "否");
            b.type = "button"; b.title = `${label}：${title}`; b.setAttribute("aria-label", `${label}：${active ? "是" : "否"}`);
            b.setAttribute("aria-pressed", String(active));
            b.addEventListener("click", () => { fn(); saveState(); renderRoots(); });
            row.appendChild(b);
        };
        toggle("已保护", r.protected, "保护目录中的文件不会自动选中删除", () => { r.protected = !r.protected; });
        toggle("主目录", r.main, "仅显示涉及主目录的重复组", () => { r.main = !r.main; });
        toggle("扫描本级", r.scanLevel !== false, "切换是否扫描该目录本级文件", () => { r.scanLevel = r.scanLevel === false; });
        toggle("搜索唯一项目", r.uniqueOnly, "仅保留该目录中没有相似副本的项目", () => { r.uniqueOnly = !r.uniqueOnly; });
        toggle("扫描子目录", r.scanChildren !== false, "切换是否递归扫描子目录", () => { r.scanChildren = r.scanChildren === false; });

        const rm = el("button", "btn compact sf-icon-btn sf-col-opt", "✕");
        rm.title = "移除该目录"; rm.setAttribute("aria-label", "移除该目录");
        rm.addEventListener("click", () => { state.roots.splice(i, 1); renderRoots(); saveState(); });
        row.appendChild(rm);

        // 末列：⋮⋮ 拖动把手（只在目录展开时显示，位置在 ✕ 左侧）
        const grip = el("span", "sf-drag-handle", "⋮⋮");
        grip.title = "按住拖动可调整目录顺序（靠前的目录优先保留）";
        grip.setAttribute("aria-hidden", "true");
        row.appendChild(grip);

        bindRowDrag(row, i);
        table.appendChild(row);

        r.excludes.forEach((ex, k) => {
            const exRow = el("div", "sf-exclude-row");

            const exPick = el("button", "btn compact sf-dir-pick", "📁");
            exPick.type = "button";
            exPick.title = "更换排除目录（系统选择框）";
            exPick.setAttribute("aria-label", "更换排除目录");
            exPick.addEventListener("click", () => pickExcludePath(i, k));
            exRow.appendChild(exPick);

            const input = el("input", "sf-exclude-input");
            input.value = ex; input.title = "排除目录路径";
            input.addEventListener("change", () => {
                const value = normalizeDirectory(input.value);
                if (!value || !isChildDirectory(value, r.path)) {
                    toast("排除目录必须在所选根目录之内", "warn"); input.value = ex; return;
                }
                r.excludes[k] = value; saveState();
            });
            input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } });
            exRow.appendChild(input);
            exRow.appendChild(el("span", "sf-exclude-status", "已排除"));

            const remove = el("button", "btn compact sf-icon-btn", "✕");
            remove.title = "取消排除"; remove.setAttribute("aria-label", "取消排除");
            remove.addEventListener("click", () => { r.excludes.splice(k, 1); renderRoots(); saveState(); });
            exRow.appendChild(remove); table.appendChild(exRow);
        });
    });
}

// ---------------------------------------------------------------- 拖动排序

let dragFrom = -1;              // 正在拖的目录下标
let dragArmed = -1;             // 已按住把手、允许起拖的行下标
let dropAt = null;              // { index, after } 落点

function clearDropMarks() {
    dropAt = null;
    document.querySelectorAll(".sf-root-row").forEach((r) => {
        r.classList.remove("sf-drop-before", "sf-drop-after");
    });
}

// 撤销“可拖”状态：行默认不可拖，避免整行抢走鼠标拖动，导致输入框里选不了文字
function releaseDragArm() {
    dragArmed = -1;
    document.querySelectorAll(".sf-root-row").forEach((r) => { r.draggable = false; });
}

// 每行挂上拖动：只有按住 ⋮⋮ 时该行才临时变成可拖，其余位置（路径输入框等）正常选文字
function bindRowDrag(row, i) {
    row.dataset.index = String(i);
    row.draggable = false;
    // 按下把手 = 允许本行起拖（mousedown 之后浏览器才判定拖拽，此处设置来得及）
    row.querySelector(".sf-drag-handle").addEventListener("pointerdown", () => {
        releaseDragArm();
        dragArmed = i;
        row.draggable = true;
    });

    row.addEventListener("dragstart", (e) => {
        // 没按把手就冒出来的拖拽一律拦掉（例如拖选文字、拖图片）
        if (dragArmed !== i) { e.preventDefault(); return; }
        dragFrom = i;
        row.classList.add("sf-dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(i));   // Firefox 必须有数据才会派发 drop
    });
    row.addEventListener("dragend", () => {
        dragFrom = -1;
        clearDropMarks();
        row.classList.remove("sf-dragging");
        releaseDragArm();
    });
}

// 拖动期间在目标行上画一条插入位置线
function bindTableDrop() {
    const table = $("sf_roots");

    table.addEventListener("dragover", (e) => {
        if (dragFrom < 0) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const target = e.target.closest(".sf-root-row");
        if (!target) return;
        const rect = target.getBoundingClientRect();
        const after = e.clientY > rect.top + rect.height / 2;
        dropAt = { index: Number(target.dataset.index), after };
        document.querySelectorAll(".sf-root-row").forEach((r) => r.classList.remove("sf-drop-before", "sf-drop-after"));
        target.classList.add(after ? "sf-drop-after" : "sf-drop-before");
    });

    table.addEventListener("drop", (e) => {
        if (dragFrom < 0 || !dropAt) return;
        e.preventDefault();
        // 先按“插到目标行前/后”算出目标位置，再扣掉自己移走带来的位差
        let to = dropAt.index + (dropAt.after ? 1 : 0);
        if (to > dragFrom) to -= 1;
        moveRootTo(dragFrom, to);
    });

    // 拖到表格外就撤销插入线
    table.addEventListener("dragleave", (e) => {
        if (!table.contains(e.relatedTarget)) clearDropMarks();
    });

    // 按住把手但没真正拖动就松手（或指针被取消）：立刻恢复“不可拖”，
    // 否则这一行会一直保持可拖，紧接着在输入框里选文字又会被当成拖拽
    document.addEventListener("pointerup", () => { if (dragFrom < 0) releaseDragArm(); });
    document.addEventListener("pointercancel", () => { if (dragFrom < 0) releaseDragArm(); });
}

// 把 from 位置的目录插到 to 位置（to 为移除自身后的下标）
function moveRootTo(from, to) {
    if (from < 0 || from >= state.roots.length) return;
    const clamped = Math.max(0, Math.min(to, state.roots.length - 1));
    if (clamped === from) { clearDropMarks(); return; }
    const [item] = state.roots.splice(from, 1);
    state.roots.splice(clamped, 0, item);
    dragFrom = -1;
    clearDropMarks();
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
        toast("这个目录已经在列表里了", "warn");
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
    const p = await showFolderDialog("选择扫描目录");
    if (!p) return;
    if (applyRootPath(i, p)) renderRoots();
}

// 目录表下方的“+ 添加目录”：只插一个空行，不走系统对话框
function addEmptyRoot() {
    setDirEditing(true);
    state.roots.push({
        path: "", protected: false, scan: true, main: false,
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
    const p = await showFolderDialog("选择要排除的子目录");
    if (!p) return;
    const norm = normalizeDirectory(p);
    if (!isChildDirectory(norm, r.path)) { toast("排除目录必须在所选根目录之内", "warn"); return; }
    r.excludes[k] = norm;
    renderRoots();
    saveState();
}

// ---------------------------------------------------------------- 扫描与进度

const MODE_DESC = {
    0: "全部取 0：只有字节完全相同（或几乎无差异）的图才会成组，最可靠也最保守。",
    1: "容许重新压缩、缩放、轻度模糊；调色和裁剪会被挡掉。",
    2: "默认档：容许水印、清晰度差异和轻微裁剪，并用颜色挡住明显不同的图。",
    3: "更宽松：允许明显的调色差异，误报会变多。",
    4: "只比较画面构图，基本不看颜色与细节；适合找同一场景的不同版本。",
};

// 阈值数值限制在各项的合理范围内
function clampTh(key, v) {
    const max = TH_MAX[key] || 64;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(max, n));
}

// 预设档位：只改四项数值，不改变“启用/禁用”
function applyPreset(mode) {
    const p = PRESET_VALUES[mode] || PRESET_VALUES[2];
    for (const k of TH_KEYS) state.th[k].val = clampTh(k, p[k]);
}

// 当前数值是否与所选预设一致（手改过就提示“自定义”）
function presetMatches(mode) {
    const p = PRESET_VALUES[mode];
    return !!p && TH_KEYS.every((k) => state.th[k].val === p[k]);
}

// 比“标准”还松就用宽松口径：不自动勾选，逼着人工确认
function isLooseThresholds() {
    const lim = PRESET_VALUES[2];
    return TH_KEYS.some((k) => state.th[k].on && state.th[k].val > lim[k]);
}

// 把 state 里的阈值写回四个控件
function syncThUI() {
    document.querySelectorAll(".sf-th-row").forEach((row) => {
        const cfg = state.th[row.dataset.key];
        if (!cfg) return;
        const range = row.querySelector(".sf-th-range");
        const num = row.querySelector(".sf-th-num");
        row.querySelector(".sf-th-on").checked = cfg.on;
        range.value = String(cfg.val);
        num.value = String(cfg.val);
        // 关掉的项把滑块和数字框一起禁用，避免误以为还在生效
        range.disabled = num.disabled = !cfg.on;
        row.classList.toggle("sf-th-off", !cfg.on);
    });
}

// 把 state.th 写回控件，并刷新档位说明（数值手改过就显示“自定义”）
function updateModeUI() {
    syncThUI();

    const desc = $("sf_mode_desc");
    if (presetMatches(state.mode)) {
        desc.textContent = MODE_DESC[state.mode] || "";
    } else {
        const name = $("sf_mode").selectedOptions[0].textContent;
        desc.textContent = `自定义数值（在“${name}”档基础上修改）；按下“恢复标准”可回到默认值。`;
    }
}

function setScanning(on) {
    state.scanning = on;
    // 扫描任务使用提交时的目录规则，期间锁定配置，防止显示状态与结果保护状态不一致。
    const lockSel = ".sf-directory input, .sf-directory button, .sf-th-list input,"
        + " #sf_mode, #sf_th_reset, #sf_keep_secondary";
    document.querySelectorAll(lockSel).forEach((control) => { control.disabled = on; });

    const btn = $("sf_scan");
    btn.textContent = on ? "取消扫描" : "开始扫描";
    btn.classList.toggle("danger", on);
    btn.classList.toggle("primary", !on);
    $("sf_clear_cache").disabled = on;   // 扫描中不允许清缓存（后端也会拒绝）

    refreshSummary();              // 扫描中禁用“全选/自动选择/删除”，顺手刷新按钮状态
}

async function startScan() {
    if (state.deleting) { toast("正在删除文件，请稍后再扫描", "warn"); return; }
    if (state.scanning) {
        try { await api("/job/cancel", { method: "POST" }); toast("正在取消…", "warn"); } catch (e) { toast(e.message, "error"); }
        return;
    }
    // 空行（新加但没填路径）不参与扫描
    const usable = state.roots.filter((r) => r.scan !== false && r.path);
    if (!usable.length) {
        toast("请至少启用一个扫描目录", "warn");
        return;
    }
    // 阈值：-1 表示该项不参与判定；四项全关就没法分组了
    const th = {};
    for (const k of TH_KEYS) th[k] = state.th[k].on ? clampTh(k, state.th[k].val) : -1;
    if (TH_KEYS.every((k) => th[k] < 0)) {
        toast("至少要启用一项相似度判定条件（pHash / dHash / wHash / 颜色）", "warn");
        return;
    }
    // 提交前清空上一次的结果
    state.groups = [];
    state.itemById.clear();
    state.selected.clear();
    state.deleted.clear();
    state.rendered = 0;
    state.cached = 0;
    $("sf_groups").textContent = "";
    $("sf_more").hidden = true;

    const excludes = [];
    state.roots.forEach((r) => {
        if (!r.path) return;
        if (r.scan === false) excludes.push(r.path);
        else r.excludes.forEach((e) => excludes.push(e));
    });

    // 要开始看结果了，把左栏收回到紧凑宽度
    setDirEditing(false);
    setScanning(true);
    lastSample = { t: 0, done: 0 };
    pollFails = 0;
    showProgress(true, 0, "提交任务…");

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
                thresholds: th,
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
        toast("查询进度失败：" + e.message, "error");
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
            text = "正在遍历目录…";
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
            text = `解码 ${job.done}/${job.total}` +
                   (speed > 0.5 ? ` · ${speed.toFixed(0)} 张/秒 · 剩余 ${Math.ceil(eta)} 秒` : "");
            if (job.cur) {
                const slowMs = job.curMs || 0;
                cur = "当前：" + shortPath(job.cur) +
                      (slowMs >= 2000 ? `（这张已 ${(slowMs / 1000).toFixed(1)} 秒，较慢）` : "");
            }
        } else if (job.phase === "cluster") {
            text = `正在分组比对…（已 ${elapsedSec} 秒）`;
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
        toast("扫描失败：" + (job.error || "未知错误"), "error");
        return;
    }
    try { await persistIndex(); }
    catch (e) { toast(String((e && e.message) || e), "warn"); }
    setScanning(false);
    if (job.state === "cancelled") {
        showProgress(false);
        toast("已取消（已算完的哈希仍会缓存）", "warn");
        renderEmpty("扫描已取消");
        return;
    }

    showProgress(true, 1, "读取结果…");
    state.cached = job.cached || 0;
    await fetchAllGroups();
    showProgress(false);

    if (!state.groups.length) {
        renderEmpty("没有发现重复或相似的图像");
    } else {
        renderGroups(true);
        // 阈值收紧时自动勾选次要副本；比“标准”还松容易误判，改为纯手动
        if (!isLooseThresholds()) {
            const n = selectDuplicates();
            if (n > 0) toast(`已自动勾选 ${n} 个次要副本，确认无误后再删除`, "info");
        } else {
            toast("当前阈值较松，不会自动勾选；请逐组确认后再删除", "warn");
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
        renderEmpty(state.skipProtectedOnly
            ? "当前设置下没有可显示的组：整组都是受保护图像的分组已被忽略。"
            : "没有可显示的组");
    }
}

function updateMoreTip() {
    const tip = $("sf_more");
    const left = state.groups.length - state.rendered;
    if (left > 0) {
        tip.hidden = false;
        tip.textContent = `继续向下滚动加载更多（还有 ${left} 组）`;
        return;
    }
    // 没有可显示的组时，结果区已有空白说明，底部提示不再重复
    const empty = !$("sf_groups").childElementCount;
    tip.hidden = empty;
    tip.textContent = empty ? "" : `已显示全部 ${state.groups.length} 组`;
}

function buildGroupCard(g) {
    const items = visibleItems(g);
    if (items.length < 2) return null;
    if (isSkippedGroup(items)) return null;

    const card = el("div", "sf-group");
    const head = el("div", "sf-group-head");

    const kind = g.exact ? "完全重复" : (g.maxDist === 0 ? "哈希一致" : "相似");
    const badge = el("span", "sf-badge " + (g.exact ? "exact" : "similar"), kind);
    head.appendChild(badge);

    const deletable = items.filter(canAutoDelete).length;
    const bytes = items.reduce((s, it) => s + (it.size || 0), 0);
    head.appendChild(el("span", "sf-group-meta", `${items.length} 张 · 可删 ${deletable} 张 · ${fmtBytes(bytes)}`));
    if (!g.exact) {
        // 组头单行显示，窄窗口下会被截断，所以这里用短文案，完整说法放 title
        const dist = el("span", "sf-group-dist", `距离 ${g.maxDist}`);
        dist.title = `组内最大 pHash 距离 ${g.maxDist}`;
        head.appendChild(dist);
    }

    head.appendChild(el("span", "sf-spacer"));

    const pickBtn = el("button", "btn compact", "选中本组重复");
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
    cb.title = it.role === "protected" ? "受保护文件，不允许删除" : "";
    box.appendChild(cb);

    const name = el("div", "sf-item-name", baseName(it.path));
    name.title = it.path + "\n双击用系统默认看图工具打开 · 右键在资源管理器中定位";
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
        img.alt = "无法预览";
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
        const items = visibleItems(g);
        if (items.length < 2) continue;
        if (isSkippedGroup(items)) continue;   // 与结果区保持一致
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
        ? `${groupCount} 组 · 可清理 ${delCount} 个 · 可释放 ${fmtBytes(bytes)}`
            + (state.cached ? ` ｜ 缓存命中 ${state.cached}` : "")
            + (selCount ? ` ｜ 已选 ${selCount} 个（${fmtBytes(selBytes)}）` : "")
        : "尚未扫描";

    const hasSel = selCount > 0;
    const del = $("sf_delete");
    del.disabled = !hasSel || state.scanning || state.deleting;
    del.textContent = hasSel ? `删除选中 ${selCount} 个（${fmtBytes(selBytes)}）` : "删除选中";
    $("sf_clear_sel").disabled = !hasSel;
    $("sf_select_all").disabled = state.scanning || !state.groups.length;
    $("sf_auto_pick").disabled = state.scanning || !state.groups.length;
}

// 保护状态是硬约束；要删除必须先取消目录保护并重新扫描。
function setSelected(it, on) {
    if (on && it.role === "protected") {
        toast("受保护目录中的文件不能删除；请先取消目录保护并重新扫描", "warn");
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
        const items = visibleItems(g);
        if (items.length < 2 || isSkippedGroup(items)) continue;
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

    const msg = `将把 ${ids.length} 个文件移到回收站，共 ${fmtBytes(bytes)}。\n\n删除后可以在系统回收站里还原。`;
    const ans = await showMessageBox("确认删除", msg, "YES_NO", "WARNING");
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
            toast(`已删除 ${res.deleted} 个文件，释放 ${fmtBytes(res.freedBytes)}`, "success");
        }
        if (failed.length) {
            const lines = failed.slice(0, 8).map((f) => `· ${baseName(f.path) || "?"}：${f.error || "失败"}`);
            const more = failed.length > 8 ? `\n… 另有 ${failed.length - 8} 个` : "";
            await showMessageBox(
                "部分文件未能删除",
                `成功 ${res.deleted || 0} 个，失败 ${failed.length} 个。\n\n${lines.join("\n")}${more}`,
                "OK",
                "WARNING"
            );
        }
    } catch (e) {
        toast("删除失败：" + e.message, "error");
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
    box.title = p + "\n点击在资源管理器中打开";
}

async function clearCache() {
    if (state.scanning || state.deleting) {
        toast("扫描或删除进行中，请完成后再清除缓存", "warn");
        return;
    }
    const ans = await showMessageBox(
        "清除扫描缓存",
        "将删除哈希索引（index.bin）等缓存文件，下次扫描需要重新解码所有图片。\n\n" +
        "不会删除任何图片，也不会动删除日志。",
        "YES_NO",
        "QUESTION"
    );
    if (ans !== "YES") return;

    try {
        const res = await clearScanCache();
        const removed = (res.removed && res.removed.length) ? res.removed.join("、") : "（本来就没有缓存）";
        toast(`已清除缓存：${removed}，释放 ${fmtBytes(res.freedBytes)}`, "success");
        renderCachePath(res.cacheDir);
    } catch (e) {
        toast("清除缓存失败：" + e.message, "error");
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
    bindTableDrop();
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
        state.mode = 2;
        $("sf_mode").value = "2";
        applyPreset(2);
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
        toast(n ? `已选中 ${n} 个重复文件` : "没有可自动选中的文件", "info");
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
            toast(`没有可勾选的项（${label}）`, "info");
            return;
        }
        const parts = [];
        if (added) parts.push(`勾选 ${added} 个`);
        if (removed) parts.push(`取消 ${removed} 个保留项`);
        toast(`已按“${label}”${parts.join("，")}，确认无误后再删除`, "info");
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
    updateModeUI();
    bindUI();
    renderCachePath(getCacheDir());

    try {
        await ensureBackend();
    } catch (e) {
        // 把后端自己的 stderr 贴出来：这类问题（路径不可写、被杀软拦、端口被占）
        // 在控制台里翻起来太麻烦，直接显示在窗口里更省事
        const tail = getBackendLogs().slice(-6).join("\n");
        renderEmpty("后端未启动：" + e.message + (tail ? "\n\n诊断信息：\n" + tail : ""));
        console.error(e, getBackendLogs());
        return;
    }

    // 有上次的目录配置就直接提示可以扫描
    if (!state.roots.length) {
        renderEmpty("先在左侧添加要扫描的目录，再点“开始扫描”");
    } else {
        renderEmpty(`已记住 ${state.roots.length} 个目录，点“开始扫描”即可`);
    }
}
