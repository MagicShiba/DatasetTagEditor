// similar_finder_main.js - 相似图查找独立窗口的入口
//
// 顺序很关键：先 init + 套主题，然后**立刻显示窗口**，最后才去拉后端。
// 以前是把 initSimilarFinder() 整个 await 完才 window.show()，而它会等后端
// 就绪（几秒，失败时还要等超时），表现就是"点了按钮半天没反应"。

import { initSimilarFinder } from "./modules/similarFinder.js";
import { settings } from "./modules/config.js";
import { applyThemeFromSettings } from "./modules/theme.js";
import { shutdownBackend } from "./modules/simBackend.js";

let exiting = false;
async function closeFinder() {
    if (exiting) return;
    exiting = true;
    await shutdownBackend();
    try { await Neutralino.app.exit(); } catch (e) { window.close(); }
}

// 原生窗口关闭事件必须显式等待清理，beforeunload 不会等待异步请求。
Neutralino.events.on("windowClose", closeFinder);
Neutralino.events.on("similarFinderParentExit", (event) => {
    const parentPid = Number(new URLSearchParams(window.location.search).get("parentPid"));
    if (parentPid && Number(event.detail?.parentPid) === parentPid) closeFinder();
});
Neutralino.events.on("serverOffline", () => { shutdownBackend(); });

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

        // 主题跟随主程序（settings.json 里的 theme / accent_color）
        try {
            await settings.load();
            applyThemeFromSettings();
        } catch (e) { console.warn("settings load failed", e); }
    } finally {
        // 窗口创建时是 hidden 的：先显示出来，后端慢慢在后台起
        await showWindow();
    }

    try {
        await initSimilarFinder();      // 内部拉起后端并刷新状态栏
    } catch (e) {
        console.error("similar finder start failed", e);
        const box = document.getElementById("sf_groups");
        if (box) {
            box.innerHTML = "";
            const div = document.createElement("div");
            div.className = "sf-empty";
            div.textContent = "窗口启动失败：" + String((e && e.message) || e);
            box.appendChild(div);
        }
    }
}

start();
