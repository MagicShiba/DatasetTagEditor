// popup.js - 通用浮窗模板与行为（骨架创建 / 拖动 / 缩放 / 最小化 / 外部关闭 / 固定 / 焦点层级）
// 页面中仅需一份 <template id="popup_template">，所有浮窗都由此模板动态创建，
// 调用方只需提供标题、按钮与内容，无需在 HTML 中重复写骨架。

import { t } from "./i18n.js";

// 已创建浮窗注册表（id -> 元素，仅模块内部用于幂等创建）
const popupRegistry = new Map();
function getPopup(id) {
    return popupRegistry.get(id) || document.getElementById(id);
}

// 浮窗尺寸预设：list（反推/检查类，稍宽）/ text（翻译/信息/规则类）/ history（调用历史，较宽）
const POPUP_SIZE_CLASS = { list: "llm-progress-panel", text: "translate-popup", history: "llm-history-panel" };
const POPUP_BODY_CLASS = { list: "llm-progress-body", text: "translate-popup-body", history: "llm-history-body" };

const ICON = {
    min: '−',
    restore: '☐',
    close: '✕',
};

// 标题栏按钮的提示文案：既写当前值，也写 data-i18n-*，切换语言时由 applyI18n 重刷
function setBtnLabel(btn, key) {
    const text = t(key);
    btn.title = text;
    btn.setAttribute("aria-label", text);
    btn.setAttribute("data-i18n-title", key);
    btn.setAttribute("data-i18n-aria-label", key);
}

// 标题栏按钮预设：统一符号与样式，调用方按需选用
const POPUP_BTN = {
    pin: { cls: "translate-pin-btn", text: "📌" },
    refresh: { cls: "translate-refresh-btn", text: "↻" },
    min: { cls: "translate-min-btn", html: ICON.min },
    close: { cls: "translate-close-btn", html: ICON.close },
};

// 从模板创建浮窗骨架并填充内容，挂到 body 后返回元素。
// def: { id, size, titleKey/titleText/titleId, buttons:[{type,id,titleKey,title}],
//        bodyClass, bodyHTML, footerClass, footerHTML }
// 行为绑定（拖动/缩放/关闭/固定）仍由各业务 init 通过 setupPopup 接入，此处只负责建 DOM。
export function createPopup(def) {
    const { id } = def;
    if (popupRegistry.has(id) || document.getElementById(id)) return getPopup(id);
    const tpl = document.getElementById("popup_template");
    let el = null;
    if (tpl && tpl.content && tpl.content.firstElementChild) {
        el = tpl.content.firstElementChild.cloneNode(true);
    } else {
        // 模板缺失时回退为代码建骨架，保证功能可用
        el = document.createElement("div");
        el.className = "popup-window hidden";
        el.innerHTML = `<div class="translate-popup-header"><span class="translate-popup-title"></span></div><div class="popup-body"></div><div class="translate-resize"><svg viewBox="0 0 10 10" width="10" height="10"><path d="M3 9 L9 3 L9 9 Z" fill="currentColor"/></svg></div>`;
    }
    el.id = id;
    el.classList.add(POPUP_SIZE_CLASS[def.size] || POPUP_SIZE_CLASS.text);
    el.classList.add("hidden");

    // 标题
    const titleEl = el.querySelector(".translate-popup-title");
    if (def.titleId) titleEl.id = def.titleId;
    if (def.titleKey) titleEl.setAttribute("data-i18n", def.titleKey);
    titleEl.textContent = def.titleText || "";

    // 标题栏按钮（按传入顺序添加：一般为 refresh / pin / close）
    const header = el.querySelector(".translate-popup-header");
    for (const b of def.buttons || []) {
        const preset = POPUP_BTN[b.type] || POPUP_BTN.close;
        const btn = document.createElement("button");
        if (b.id) btn.id = b.id;
        btn.className = preset.cls;
        // 文案优先级：调用方自定义 text > 预设图标 > 预设文字（📌 / ↻）
        if (b.text) btn.textContent = b.text;
        else if (preset.html) btn.innerHTML = preset.html;
        else if (preset.text) btn.textContent = preset.text;
        if (b.titleKey) btn.setAttribute("data-i18n-title", b.titleKey);
        if (b.title) btn.title = b.title;
        header.appendChild(btn);
    }

    // 最小化按钮：所有浮窗默认都有，调用方不用逐个声明。
    // 放在 ✕ 左边；调用方传参顺序再怎么变，关闭也始终钉在最右
    if (def.minimizable !== false) {
        const minBtn = document.createElement("button");
        minBtn.className = POPUP_BTN.min.cls;
        minBtn.innerHTML = POPUP_BTN.min.html;
        setBtnLabel(minBtn, "window.minimize");
        const closeBtn = header.querySelector("." + POPUP_BTN.close.cls);
        // 先把 ✕ 挪到最右，再把最小化插在它左边，得到 [.. refresh][min][close]
        if (closeBtn && header.lastElementChild !== closeBtn) header.appendChild(closeBtn);
        header.insertBefore(minBtn, closeBtn || null);
    }

    // 内容区
    const body = el.querySelector(".popup-body");
    body.className = def.bodyClass || POPUP_BODY_CLASS[def.size] || POPUP_BODY_CLASS.text;
    body.innerHTML = def.bodyHTML || "";

    // 可选底部按钮区（如高亮规则编辑的保存/取消）
    if (def.footerHTML) {
        const footer = document.createElement("div");
        footer.className = def.footerClass || "modal-actions";
        footer.innerHTML = def.footerHTML;
        // 插到缩放把手之前，保证把手始终在最后
        el.insertBefore(footer, el.querySelector(".translate-resize"));
    }

    document.body.appendChild(el);
    popupRegistry.set(id, el);
    return el;
}

// 焦点层级：每次点按浮窗时递增，保证后点击的浮窗盖住先前的
let popupZTop = 1200000;

// 已注册焦点管理的浮窗（用于切换 .focused 高亮）
const trackedPopups = new Set();

// 将指定浮窗置顶并高亮，其余浮窗取消高亮
// 点击/拖动/缩放浮窗内部时调用，保证视觉焦点与层级一致
export function focusPopup(el) {
    if (!el) return;
    popupZTop += 1;
    el.style.zIndex = String(popupZTop);
    for (const p of trackedPopups) {
        p.classList.toggle("focused", p === el);
    }
}

/** 取消全部浮窗的高亮（焦点回到主界面时用） */
export function blurPopups() {
    for (const p of trackedPopups) p.classList.remove("focused");
}

// 点在浮窗之外的东西（主界面、工具栏、另一个浮窗的空白处）说明焦点已经离开，
// 这里统一摘掉高亮。整页只挂一个监听，而不是每个浮窗各挂一个。
let focusWatcherBound = false;
function bindFocusWatcher() {
    if (focusWatcherBound) return;
    focusWatcherBound = true;
    document.addEventListener("pointerdown", (e) => {
        for (const p of trackedPopups) {
            if (!p.contains(e.target)) p.classList.remove("focused");
        }
    }, true);
    // 整个应用都切到后台了，浮窗当然也谈不上有焦点
    window.addEventListener("blur", () => blurPopups());
}

// ------------------------------------------------ 最小化（收进页面底部）

const DOCK_ID = "popup_dock";

// 拖动 / 还原时，标题栏至少要留在视野里这么多，否则窗口再也抓不回来。
// 内容区允许露到主窗口外面 —— 想看清楚时把浮窗往边缘一推就行。
const KEEP_W = 96;   // 水平方向留在视野内的标题宽度
const KEEP_H = 22;   // 垂直方向留在视野内的标题高度

/** 底部吸附条：最小化的浮窗按创建顺序排成一行；没有内容时整条隐藏 */
function dock() {
    let d = document.getElementById(DOCK_ID);
    if (d) return d;
    d = document.createElement("div");
    d.id = DOCK_ID;
    d.className = "popup-dock";
    document.body.appendChild(d);
    return d;
}

function syncDock() {
    const d = document.getElementById(DOCK_ID);
    if (!d) return;
    d.style.display = d.children.length ? "" : "none";
}

/** 把浮窗夹回"标题还看得见"的范围；拖动每一帧和还原时都会走一遍 */
function clampToViewport(el) {
    const w = el.offsetWidth, h = el.offsetHeight;
    const header = el.querySelector(".translate-popup-header");
    const keepX = Math.min(KEEP_W, w);
    const keepY = Math.min(KEEP_H, header ? header.offsetHeight : KEEP_H, h);
    const left = parseFloat(el.style.left);
    const top = parseFloat(el.style.top);
    const cx = Number.isFinite(left) ? left : el.offsetLeft;
    const cy = Number.isFinite(top) ? top : el.offsetTop;
    el.style.left = Math.max(keepX - w, Math.min(cx, window.innerWidth - keepX)) + "px";
    el.style.top = Math.max(0, Math.min(cy, window.innerHeight - keepY)) + "px";
}

export function isMinimized(el) {
    return !!el && el.classList.contains("minimized");
}

// 底条里的胶囊可以左右拖着换位置：指针越过某个兄弟的中线就换位。
// 整排总宽不随顺序变化，所以换位时左边起点不动，不会整排跳。
// 位移小于 4px 仍按"点击"处理 —— 点标题就是还原。
const DOCK_DRAG_THRESHOLD = 4;

function bindDockDrag(el, downEvent) {
    const dockEl = el.parentElement;
    if (!dockEl) return;
    const startX = downEvent.clientX;
    let moved = false;

    const onMove = (ev) => {
        if (!moved) {
            // 判定用总位移：竖着拉一下也不算"点了一下"，别一松手就还原
            const dist = Math.hypot(ev.clientX - startX, ev.clientY - downEvent.clientY);
            if (dist < DOCK_DRAG_THRESHOLD) return;
            moved = true;
            el.classList.add("dock-dragging");
            document.body.style.userSelect = "none";
        }
        const others = [...dockEl.children].filter((c) => c !== el);
        let idx = others.findIndex((s) => {
            const r = s.getBoundingClientRect();
            return ev.clientX < r.left + r.width / 2;
        });
        if (idx < 0) idx = others.length;
        if ([...dockEl.children].indexOf(el) !== idx) {
            dockEl.insertBefore(el, others[idx] || null);
        }
    };

    const onUp = () => {
        window.removeEventListener("mousemove", onMove, true);
        window.removeEventListener("mouseup", onUp, true);
        document.body.style.userSelect = "";
        if (!moved) return;
        el.classList.remove("dock-dragging");
        // 拖完浏览器还会补一个 click，别让它被当成"点标题还原"
        el._dockDragEndAt = Date.now();
    };

    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onUp, true);
}

/**
 * 最小化 / 还原。
 * 最小化时把浮窗挪进底部吸附条，只留标题（自动省略）和一个还原按钮；
 * 还原时按最小化前记下的内联样式回填，位置和尺寸都跟原来一样。
 * focus=false 用于"马上要隐藏它"的场景，别给一个即将消失的窗口打高亮。
 */
export function setMinimized(el, on, focus = true) {
    if (!el) return;
    const btn = el.querySelector(".translate-min-btn");
    if (on) {
        if (isMinimized(el)) return;
        // 记内联值而不是 offsetWidth：内联为空说明尺寸由 CSS 类决定，
        // 还原时也该继续由 CSS 决定（窗口变窄时还能自适应）
        el._preMin = {
            left: el.style.left, top: el.style.top,
            width: el.style.width, height: el.style.height,
        };
        el.classList.add("minimized");
        el.classList.remove("focused");
        el.style.left = ""; el.style.top = "";
        el.style.width = ""; el.style.height = "";
        dock().appendChild(el);
        if (btn) {
            // 还原图标用方框（与最小化按钮同一套符号，大小与字重一致）
            btn.innerHTML = ICON.restore;
            setBtnLabel(btn, "window.restore");
        }
    } else {
        if (!isMinimized(el)) return;
        const p = el._preMin || {};
        document.body.appendChild(el);
        el.classList.remove("minimized");
        el.style.left = p.left || "";
        el.style.top = p.top || "";
        el.style.width = p.width || "";
        el.style.height = p.height || "";
        clampToViewport(el);
        if (btn) {
            btn.innerHTML = ICON.min;
            setBtnLabel(btn, "window.minimize");
        }
        if (focus) focusPopup(el);
    }
    syncDock();
}

// 首次显示时居中并设置默认尺寸（之后拖动/缩放会记住位置，不再重置，仅 showPopup 内部使用）
function centerPopup(el, w = 480, h = 360) {
    const vw = window.innerWidth - 16;
    const vh = window.innerHeight - 16;
    const pw = Math.min(w, Math.max(0, vw));
    const ph = Math.min(h, Math.max(0, vh));
    el.style.width = pw + "px";
    el.style.height = ph + "px";
    el.style.left = Math.max(0, Math.round((window.innerWidth - pw) / 2)) + "px";
    el.style.top = Math.max(0, Math.round((window.innerHeight - ph) / 2)) + "px";
}

// 显示浮窗：先还原（万一还收在底条里）、去 hidden、首次自动居中、置顶聚焦
export function showPopup(el, w, h) {
    if (!el) return;
    // 顺序要紧：先还原几何，下面 centerPopup 才会因为 left 已存在而跳过
    setMinimized(el, false, false);
    el.classList.remove("hidden");
    if (!el.style.width || !el.style.left) centerPopup(el, w, h);
    focusPopup(el);
}

// 隐藏浮窗：收在底条里的先放回去，再隐藏并取消焦点高亮
export function hidePopup(el) {
    if (!el) return;
    setMinimized(el, false, false);
    el.classList.add("hidden");
    el.classList.remove("focused");
}

// 注册通用浮窗交互，一次调用替代原来的拖动/缩放/关闭重复代码。
// opts:
// - closeBtn: 关闭按钮元素（点击隐藏，可选）
// - pinBtn: 固定按钮元素（可选，与 isPinned/onPinToggle 配合）
// - isPinned: () => bool，返回 true 时点击外部不关闭（可选）
// - onPinToggle: 固定按钮点击回调（可选，不传则只做样式同步）
// - resizeEl: 右下角缩放把手元素（可选，默认查找 .translate-resize）
// - outsideClose: false | "click" | "pointerdown"，点击外部关闭的方式（默认 false）
// - ignoreOutside: 点击外部时忽略的元素数组（例如打开按钮、译按钮，不触发关闭）
// - extraContains: (target) => bool，返回 true 时视为浮窗内部点击（不关闭）
// - onClose: 关闭时回调（可选）
// - dragIgnore: 标题栏中不触发拖动的子元素选择器（默认 "button"）
// - minW/minH/maxW/maxH: 缩放限制（maxW/maxH 可为数字或 () => 数字）
export function setupPopup(el, opts = {}) {
    if (!el) return;
    const {
        closeBtn = null,
        pinBtn = null,
        isPinned = null,
        onPinToggle = null,
        resizeEl = el.querySelector(".translate-resize") || null,
        outsideClose = false,
        ignoreOutside = [],
        extraContains = null,
        onClose = null,
        dragIgnore = "button",
        minW = 260,
        minH = 160,
        maxW = 720,
        maxH = null,
    } = opts;

    trackedPopups.add(el);
    bindFocusWatcher();

    // 点按浮窗内部即置顶聚焦（含标题栏按钮、内容区）；收在底条里的那条不算焦点
    el.addEventListener("pointerdown", () => {
        if (!isMinimized(el)) focusPopup(el);
    }, true);

    // ✕ 关闭
    if (closeBtn) {
        closeBtn.addEventListener("click", () => {
            hidePopup(el);
            if (onClose) onClose();
        });
    }

    // − 最小化 / □ 还原（阻止冒泡：最小化时点标题栏本身也等于还原）
    const minBtn = el.querySelector(".translate-min-btn");
    if (minBtn) {
        minBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            setMinimized(el, !isMinimized(el));
        });
    }

    // 📌 固定切换（阻止冒泡，避免触发外部关闭）
    if (pinBtn) {
        pinBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            if (onPinToggle) onPinToggle();
            else if (isPinned) el.classList.toggle("pinned", !!isPinned());
        });
    }

    // 点击外部关闭（固定时除外；浮窗内部 / 忽略元素 / 额外内部判定不关闭）
    if (outsideClose === "click" || outsideClose === "pointerdown") {
        document.addEventListener(outsideClose, (e) => {
            if (el.classList.contains("hidden")) return;
            if (isPinned && isPinned()) return;
            if (el.contains(e.target)) return;
            // 底部吸附条上的操作不该被当成"点了外面"：点另一个胶囊只是想切过去，
            // 顺手把这个浮窗关掉太粗暴
            if (e.target.closest && e.target.closest("#" + DOCK_ID)) return;
            for (const ig of ignoreOutside) {
                const node = typeof ig === "string" ? document.querySelector(ig) : ig;
                if (node && (node === e.target || node.contains(e.target))) return;
            }
            if (extraContains && extraContains(e.target)) return;
            hidePopup(el);
            if (onClose) onClose();
        });
    }

    // 按住标题栏拖动浮窗
    const header = el.querySelector(".translate-popup-header");
    if (header) {
        let drag = null;
        header.addEventListener("mousedown", (e) => {
            if (dragIgnore && e.target.closest && e.target.closest(dragIgnore)) return;
            // 收在底条里的：按住可以在条内拖着换位置，松手不动就是还原
            if (isMinimized(el)) { bindDockDrag(el, e); return; }
            drag = { dx: e.clientX - el.offsetLeft, dy: e.clientY - el.offsetTop };
            e.preventDefault();
            document.body.style.userSelect = "none";
            focusPopup(el);
        });
        // 单击底条里的标题即还原（刚拖动过的那次不算）
        header.addEventListener("click", () => {
            if (!isMinimized(el)) return;
            if (Date.now() - (el._dockDragEndAt || 0) < 300) return;
            setMinimized(el, false);
        });
        window.addEventListener("mousemove", (e) => {
            if (!drag) return;
            // 不再把整窗钳在视口内：内容可以推到主窗口外面，只要标题还留一截能抓
            el.style.left = (e.clientX - drag.dx) + "px";
            el.style.top = (e.clientY - drag.dy) + "px";
            clampToViewport(el);
        });
        window.addEventListener("mouseup", () => {
            if (drag) document.body.style.userSelect = "";
            drag = null;
        });
    }

    // 右下角把手拖动调整浮窗大小
    if (resizeEl) {
        let rs = null;
        resizeEl.addEventListener("mousedown", (e) => {
            e.preventDefault();
            rs = { w: el.offsetWidth, h: el.offsetHeight, x: e.clientX, y: e.clientY };
            document.body.style.userSelect = "none";
            focusPopup(el);
        });
        window.addEventListener("mousemove", (e) => {
            if (!rs) return;
            const maxWv = typeof maxW === "function" ? maxW() : (maxW ?? Math.min(720, window.innerWidth - 8));
            const maxHv = typeof maxH === "function" ? maxH() : (maxH ?? (window.innerHeight - 8));
            const w = Math.max(minW, Math.min(rs.w + (e.clientX - rs.x), maxWv));
            const h = Math.max(minH, Math.min(rs.h + (e.clientY - rs.y), maxHv));
            el.style.width = w + "px";
            el.style.height = h + "px";
        });
        window.addEventListener("mouseup", () => {
            if (rs) document.body.style.userSelect = "";
            rs = null;
        });
    }
}
