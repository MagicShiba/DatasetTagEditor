// bbox_studio_main.js - 边界框画板独立窗口的入口

import { initStudio, loadImageByPath } from "./modules/bboxStudio.js";
import { initApp } from "./modules/app.js";
import { applyI18n } from "./modules/i18n.js";
import { loadAutocompleteData } from "./modules/autocomplete.js";
import { bootChildWindow, unregisterChildWindow } from "./modules/childWindows.js";

let exiting = false;
/** 关窗：注销登记 → 退出自己这个进程（画板是独立进程，不会牵连主窗口） */
async function exitStudio() {
    if (exiting) return;
    exiting = true;
    await unregisterChildWindow();
    try { await Neutralino.app.exit(); } catch (e) { window.close(); }
}

// 无边框窗口没有系统标题栏，这条主要接 Alt+F4 / 系统关闭
if (typeof Neutralino !== "undefined" && Neutralino.events) {
    Neutralino.events.on("windowClose", exitStudio);
}

/** 无边框窗口的窗口装饰：顶栏可拖动、双击最大化、右下角拖拽改尺寸。纯增强，接口缺失就算了 */
async function setupWindowChrome() {
    if (typeof Neutralino === "undefined" || !Neutralino.window) return;
    try {
        const region = await Neutralino.window.setDraggableRegion("bbox-studio-header");
        try { region.exclusions.add(["bbox_studio_close"]); } catch (e) { /* 旧版本没有 exclusions */ }

        const header = document.getElementById("bbox-studio-header");
        if (header) {
            header.addEventListener("dblclick", async () => {
                try {
                    if (await Neutralino.window.isMaximized()) await Neutralino.window.unmaximize();
                    else await Neutralino.window.maximize();
                } catch (e) { /* 窗口接口不可用就当没双击 */ }
            });
        }

        // 调整大小：右/下/右下角（同时监听 document/window，避免松开后黏连）
        const setupResize = (el, dir) => {
            if (!el) return;
            let state = null;
            let onMove = null, onUp = null;
            const cleanup = () => {
                if (onMove) {
                    document.removeEventListener("mousemove", onMove);
                    window.removeEventListener("mousemove", onMove);
                }
                if (onUp) {
                    document.removeEventListener("mouseup", onUp);
                    window.removeEventListener("mouseup", onUp);
                    document.removeEventListener("mouseleave", onUp);
                }
                state = null; onMove = null; onUp = null;
                document.body.style.userSelect = "";
            };
            el.addEventListener("mousedown", async (e) => {
                if (e.button !== 0) return;
                e.preventDefault(); e.stopPropagation();
                try {
                    const sz = await Neutralino.window.getSize();
                    state = { sx: e.screenX, sy: e.screenY, w: sz.width, h: sz.height };
                    document.body.style.userSelect = "none";
                    onMove = (ev) => {
                        if (!state) return;
                        const dx = ev.screenX - state.sx;
                        const dy = ev.screenY - state.sy;
                        let nw = state.w, nh = state.h;
                        if (dir.includes("e")) nw = Math.max(560, state.w + dx);
                        if (dir.includes("s")) nh = Math.max(360, state.h + dy);
                        Neutralino.window.setSize({ width: Math.round(nw), height: Math.round(nh) }).catch(() => {});
                    };
                    onUp = () => cleanup();
                    document.addEventListener("mousemove", onMove);
                    window.addEventListener("mousemove", onMove);
                    document.addEventListener("mouseup", onUp);
                    window.addEventListener("mouseup", onUp);
                    document.addEventListener("mouseleave", onUp);
                } catch (err) { /* 拿不到窗口尺寸就放弃这次缩放 */ }
            });
        };
        setupResize(document.getElementById("bbox-studio-resize-e"), "e");
        setupResize(document.getElementById("bbox-studio-resize-s"), "s");
        setupResize(document.getElementById("bbox-studio-resize-se"), "se");
    } catch (e) {
        console.warn("窗口装饰初始化失败（拖动/缩放手感会差一些）", e);
    }
}

/** 接收主窗口传进来的初始数据（storage，只在打开画板时写一次） */
async function loadInitialData() {
    try {
        const rawData = await Neutralino.storage.getData("bbox_studio_init_data");
        if (!rawData) return;
        let initText = "", initImage = "";
        try {
            const parsed = JSON.parse(rawData);
            initText = parsed.text || "";
            initImage = parsed.image || "";
        } catch (e) {
            initText = rawData;           // 早期版本只存了纯文本
        }
        if (initText) {
            const ta = document.getElementById("bbox_studio_text");
            if (ta) {
                ta.value = initText;
                ta.dispatchEvent(new Event("input", { bubbles: true }));
            }
        }
        if (initImage) await loadImageByPath(initImage);
    } catch (e) { /* 没有初始数据很正常 */ }

    // 备用通道：查询参数里的 text
    const q = new URLSearchParams(window.location.search).get("text");
    if (q) {
        const ta = document.getElementById("bbox_studio_text");
        if (ta) {
            ta.value = decodeURIComponent(q);
            ta.dispatchEvent(new Event("input", { bubbles: true }));
        }
    }
}

async function start() {
    try {
        await bootChildWindow({
            onExit: exitStudio,
            onReady: async () => {
                // 复用主应用的初始化（设置、配置、缩略图等），但不依赖画廊
                try { await initApp(); } catch (e) { console.warn("initApp failed", e); }
                try { await applyI18n(); } catch (e) { /* 翻译失败不影响画板 */ }
                try { await loadAutocompleteData("/data/autocomplete.txt"); } catch (e) { /* 没有词表也能用 */ }
                await setupWindowChrome();
                // 初始化画板（画布、比例、背景、文本等）
                initStudio();
            },
        });
    } catch (e) {
        console.error("bbox studio start failed", e);
        document.body.insertAdjacentHTML("beforeend", `<div style="color:#f55;padding:12px">启动失败: ${String(e.message || e)}</div>`);
        return;
    }

    // 窗口关闭按钮
    const closeBtn = document.getElementById("bbox_studio_close");
    if (closeBtn) closeBtn.addEventListener("click", () => { exitStudio(); });

    await loadInitialData();
    console.log("BBox Studio window ready");
}

start();
