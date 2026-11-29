// semantic_search_main.js - 语义搜索独立窗口的入口
//
// 顺序：init + 套主题 → 立刻显示窗口 → 再初始化业务（环境探测要读目录，会慢一点）。
// 窗口创建时是 hidden 的，先 show 再干活，避免"点了按钮半天没反应"。

import { initSemanticSearch } from "./modules/semanticSearch.js";
import { shutdownServer } from "./modules/semBackend.js";
import { settings } from "./modules/config.js";
import { applyThemeFromSettings } from "./modules/theme.js";

let exiting = false;

async function closeWindow() {
    if (exiting) return;
    exiting = true;
    // 后端是独立进程，不结束会一直占显存
    await shutdownServer();
    try { await Neutralino.app.exit(); } catch (e) { window.close(); }
}

Neutralino.events.on("windowClose", closeWindow);
Neutralino.events.on("serverOffline", () => { shutdownServer(); });
// 主窗口退出时一并关闭（主程序广播的 parentPid 与自己的一致才关）
Neutralino.events.on("semanticSearchParentExit", (event) => {
    const parentPid = Number(new URLSearchParams(window.location.search).get("parentPid"));
    if (parentPid && Number(event.detail && event.detail.parentPid) === parentPid) closeWindow();
});

async function showWindow() {
    try {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        if (typeof Neutralino !== "undefined" && Neutralino.window) {
            await Neutralino.window.show();
        }
    } catch (e) { /* 浏览器模式下没有该接口 */ }
}

async function start() {
    try {
        if (typeof Neutralino !== "undefined" && Neutralino.init) {
            try { await Neutralino.init(); } catch (e) { console.warn("Neutralino init failed", e); }
        }
        try {
            await settings.load();
            applyThemeFromSettings();
        } catch (e) { console.warn("settings load failed", e); }
    } finally {
        await showWindow();
    }

    try {
        await initSemanticSearch();
    } catch (e) {
        console.error("semantic search start failed", e);
        const box = document.getElementById("ss_results");
        if (box) {
            box.innerHTML = "";
            const d = document.createElement("div");
            d.className = "ss-empty";
            d.textContent = "窗口启动失败：" + String((e && e.message) || e);
            box.appendChild(d);
        }
    }
}

start();
