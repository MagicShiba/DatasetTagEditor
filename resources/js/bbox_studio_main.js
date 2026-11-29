// bbox_studio_main.js - 边界框画板独立窗口的入口

import { initStudio, loadImageByPath } from "./modules/bboxStudio.js";
import { initApp } from "./modules/app.js";
import { applyI18n } from "./modules/i18n.js";
import { loadAutocompleteData } from "./modules/autocomplete.js";
import { bootChildWindow, unregisterChildWindow } from "./modules/childWindows.js";
import { setupWindowChrome } from "./modules/windowChrome.js";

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
                // 外框：拖动、双击最大化、拖边改尺寸、关闭按钮
                await setupWindowChrome({ minWidth: 560, minHeight: 360, onClose: exitStudio });
                // 初始化画板（画布、比例、背景、文本等）
                initStudio();
            },
        });
    } catch (e) {
        console.error("bbox studio start failed", e);
        document.body.insertAdjacentHTML("beforeend", `<div style="color:#f55;padding:12px">启动失败: ${String(e.message || e)}</div>`);
        return;
    }

    await loadInitialData();
    console.log("BBox Studio window ready");
}

start();
