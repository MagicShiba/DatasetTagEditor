// similar_finder_main.js - 相似图查找独立窗口的入口
//
// 顺序很关键：先 init + 套主题，然后**立刻显示窗口**，最后才去拉后端。
// 以前是把 initSimilarFinder() 整个 await 完才 window.show()，而它会等后端
// 就绪（几秒，失败时还要等超时），表现就是"点了按钮半天没反应"。

import { initSimilarFinder } from "./modules/similarFinder.js";
import { settings } from "./modules/config.js";
import { applyThemeFromSettings } from "./modules/theme.js";
import { applyI18n } from "./modules/i18n.js";
import { shutdownBackend } from "./modules/simBackend.js";
import { shutdownServer } from "./modules/semBackend.js";
import { bootChildWindow, unregisterChildWindow } from "./modules/childWindows.js";
import { setupWindowChrome } from "./modules/windowChrome.js";

let exiting = false;
/** 关窗：停后端 → 注销登记 → 退出自己这个进程（本窗口是独立进程，不会牵连主窗口） */
async function closeFinder() {
    if (exiting) return;
    exiting = true;
    await shutdownBackend();
    // 语义模式会拉起 llama-server（占用显存）；自己拉起的收掉，接管别人的保留
    try { await shutdownServer(); } catch (e) { console.warn("semantic backend shutdown failed", e); }
    await unregisterChildWindow();
    try { await Neutralino.app.exit(); } catch (e) { window.close(); }
}

// 原生窗口关闭事件必须显式等待清理，beforeunload 不会等待异步请求。
Neutralino.events.on("windowClose", closeFinder);
Neutralino.events.on("serverOffline", () => { shutdownBackend(); });

async function start() {
    try {
        await bootChildWindow({
            onExit: closeFinder,
            onReady: async () => {
                // 主题跟随主程序（settings.json 里的 theme / accent_color）
                try {
                    await settings.load();
                    applyThemeFromSettings();
                } catch (e) { console.warn("settings load failed", e); }
                try { await applyI18n(); } catch (e) { console.warn("i18n failed", e); }
                // 无边框窗口的外框：拖动、双击最大化、拖边改尺寸、关闭按钮
                await setupWindowChrome({
                    minWidth: 900,
                    minHeight: 560,
                    onClose: closeFinder,
                });
            },
        });
    } catch (e) {
        console.error("similar finder window init failed", e);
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
