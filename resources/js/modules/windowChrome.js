// windowChrome.js - 子窗口的窗口装饰（三个子窗口共用同一套外框）
//
// 三个子窗口都是 borderless：没有系统标题栏，所以拖动、双击最大化、拖边改尺寸
// 都得自己实现。结构固定在 HTML 里（见 style.css 的 .app-frame 一组）：
//   #app_window_header  标题栏（拖动区，有焦点时高亮）
//   #app_window_min     最小化按钮（不参与拖动）
//   #app_window_close   关闭按钮（不参与拖动）
//   #app_window_resize_w / _e / _s / _se  左 / 右 / 下 / 右下角
// 这里只接行为，各页传自己的最小尺寸和关闭回调。
//
// 四根手柄里只有西侧是"边移动边改宽"：右边框得钉在原地，所以除了 setSize
// 还要一起 move。上下两边不设手柄 —— 标题栏就贴着上边缘，再放 6px 会抢拖动。
//
// 全部是增强：接口缺失（浏览器里预览）就安静跳过，不影响业务。

/**
 * @param {{minWidth?:number, minHeight?:number, onClose?:()=>void}} opts
 */
export async function setupWindowChrome({ minWidth = 480, minHeight = 320, onClose } = {}) {
    // 浏览器预览里没有 Neutralino.window：只接关闭按钮，其余增强项静默跳过
    const native = typeof Neutralino !== "undefined" ? Neutralino.window : null;

    const closeBtn = document.getElementById("app_window_close");
    if (closeBtn && onClose) closeBtn.addEventListener("click", () => onClose());

    // 最小化：交给系统，任务栏/Alt+Tab 能再点回来
    const minBtn = document.getElementById("app_window_min");
    if (minBtn && native) {
        minBtn.addEventListener("click", () => { native.minimize().catch(() => {}); });
    }

    setupFocusHighlight();

    if (!native) return;
    try {
        await setupDrag();
        setupResize(minWidth, minHeight);
    } catch (e) {
        console.warn("窗口装饰初始化失败（拖动/缩放手感会差一些）", e);
    }
}

/**
 * 标题栏焦点高亮。
 * 用 DOM 的 focus/blur 而不是 Neutralino 的 windowFocus 事件：无边框窗口、浏览器预览、
 * 旧版本运行时都能用；hasFocus() 还顺手解决了"打开就已聚焦但不触发事件"的情况。
 */
function setupFocusHighlight() {
    const sync = () => document.body.classList.toggle("win-focused", document.hasFocus());
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    sync();
}

/** 标题栏拖动 + 双击最大化/还原 */
async function setupDrag() {
    const header = document.getElementById("app_window_header");
    if (!header) return;
    const region = await Neutralino.window.setDraggableRegion("app_window_header");
    // 标题栏上的按钮不参与拖动，否则点最小化会变成拖窗口
    try { region.exclusions.add(["app_window_min", "app_window_close"]); } catch (e) { /* 旧版本没有 exclusions */ }
    header.addEventListener("dblclick", async () => {
        try {
            if (await Neutralino.window.isMaximized()) await Neutralino.window.unmaximize();
            else await Neutralino.window.maximize();
        } catch (e) { /* 窗口接口不可用就当没双击 */ }
    });
}

/**
 * 左 / 右 / 下 / 右下角拖拽改尺寸。
 * dir 里带 w 的要多做一步 move：窗口宽度变大时右边框会跟着往右跑，
 * 只有把 x 反向补偿同样的距离，右边框才会钉在原地（否则看起来像是整窗在平移）。
 * 拖动期间只在 document 上监听一次，事件冒泡到 window 时不重复处理。
 */
function setupResize(minWidth, minHeight) {
    const bind = (el, dir) => {
        if (!el) return;
        let state = null;
        let onMove = null, onUp = null;
        let frame = 0;          // rAF 句柄：一帧只提交一次窗口操作
        let pending = null;     // 待提交的 { nx, ny, nw, nh, moving }
        const cleanup = () => {
            if (onMove) document.removeEventListener("mousemove", onMove);
            if (onUp) {
                document.removeEventListener("mouseup", onUp);
                document.removeEventListener("mouseleave", onUp);
            }
            if (frame) { cancelAnimationFrame(frame); frame = 0; }
            state = null; onMove = null; onUp = null; pending = null;
            document.body.style.userSelect = "";
        };
        // mousemove 每秒几十条，直接转发会把 WebSocket 塞满、窗口反而跟手变差：
        // 攒到下一帧只发最后一次。
        const flush = () => {
            frame = 0;
            if (!pending) return;
            const { nx, ny, nw, nh, moving } = pending;
            pending = null;
            // 先 move 再 setSize：setSize 内部要先 getSize 拿当前尺寸，天然慢一个来回，
            // 所以两个请求虽然同时发出去，落地的顺序正好是先挪后撑。
            if (moving) Neutralino.window.move(Math.round(nx), Math.round(ny)).catch(() => {});
            Neutralino.window.setSize({ width: Math.round(nw), height: Math.round(nh) }).catch(() => {});
        };
        el.addEventListener("mousedown", async (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            let sz, pos = null;
            try {
                // 最大化状态下系统不认 setSize，先还原；这一步之后就撒手，让用户重新拖，
                // 免得拿还原前的尺寸算出错误结果。
                if (await Neutralino.window.isMaximized()) {
                    await Neutralino.window.unmaximize();
                    return;
                }
                sz = await Neutralino.window.getSize();
                if (dir.includes("w")) pos = await Neutralino.window.getPosition();
            } catch (err) { return; }   // 拿不到窗口尺寸就放弃这次缩放
            state = {
                sx: e.screenX, sy: e.screenY,
                w: sz.width, h: sz.height,
                // 位置只在左边缘用得到；接口万一返回空值，退回 0，别让 NaN 传进 move
                x: Number.isFinite(pos?.x) ? pos.x : 0,
                y: Number.isFinite(pos?.y) ? pos.y : 0,
            };
            document.body.style.userSelect = "none";
            onMove = (ev) => {
                if (!state) return;
                const dx = ev.screenX - state.sx;
                const dy = ev.screenY - state.sy;
                let nw = state.w, nh = state.h, nx = state.x, ny = state.y;
                if (dir.includes("e")) nw = Math.max(minWidth, state.w + dx);
                if (dir.includes("s")) nh = Math.max(minHeight, state.h + dy);
                if (dir.includes("w")) {
                    nw = Math.max(minWidth, state.w - dx);
                    // 宽度被最小宽度卡住时，位置也要跟着停在原地，否则窗口会整体右移
                    nx = state.x + (state.w - nw);
                }
                pending = { nx, ny, nw, nh, moving: dir.includes("w") };
                if (!frame) frame = requestAnimationFrame(flush);
            };
            onUp = () => cleanup();
            document.addEventListener("mousemove", onMove);
            document.addEventListener("mouseup", onUp);
            document.addEventListener("mouseleave", onUp);
        });
    };
    bind(document.getElementById("app_window_resize_w"), "w");
    bind(document.getElementById("app_window_resize_e"), "e");
    bind(document.getElementById("app_window_resize_s"), "s");
    bind(document.getElementById("app_window_resize_se"), "se");
}
