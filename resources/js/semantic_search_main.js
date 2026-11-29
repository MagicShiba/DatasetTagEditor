// semantic_search_main.js - 语义搜索独立窗口的入口
//
// 顺序：init + 套主题 → 显示窗口 → 再初始化业务（环境探测要读目录，会慢一点）。
// 窗口创建时是 hidden 的，先 show 再干活，避免"点了按钮半天没反应"。

import { initSemanticSearch, flushSettings } from "./modules/semanticSearch.js";
import { shutdownServer } from "./modules/semBackend.js";
import { killRecordedServer } from "./modules/semServerRecord.js";
import { bootChildWindow, unregisterChildWindow } from "./modules/childWindows.js";
import { setupWindowChrome } from "./modules/windowChrome.js";
import { settings } from "./modules/config.js";
import { applyThemeFromSettings } from "./modules/theme.js";
import { applyI18n } from "./modules/i18n.js";

let exiting = false;

/**
 * 关窗收尾：存设置 → 关后端 → 注销登记 → 退出自己这个进程。
 * 每个窗口都是独立进程，app.exit() 只结束本窗口，不会牵连主窗口。
 * fromParent=true 表示主窗口已经不在了（守夜发现的）：这时记录里的 llama-server
 * 没人收，由本窗口按记录结束掉。
 */
async function closeWindow(fromParent = false) {
    if (exiting) return;
    exiting = true;
    // 先把防抖中的设置落盘（阈值、目录启用等），再关进程
    await flushSettings();
    // 后端是独立进程，不结束会一直占显存
    await shutdownServer();
    // 主窗口已经不在了：记录里的 llama-server 没人收，由本窗口按记录结束（内部自己吞错）
    if (fromParent) await killRecordedServer();
    await unregisterChildWindow();
    try { await Neutralino.app.exit(); } catch (e) { window.close(); }
}

Neutralino.events.on("windowClose", () => closeWindow(false));
Neutralino.events.on("serverOffline", () => { shutdownServer(); });

async function start() {
    try {
        await bootChildWindow({
            onExit: () => closeWindow(true),
            onReady: async () => {
                try {
                    await settings.load();
                    applyThemeFromSettings();
                } catch (e) { console.warn("settings load failed", e); }
                try { await applyI18n(); } catch (e) { console.warn("i18n failed", e); }
                // 无边框窗口的外框：拖动、双击最大化、拖边改尺寸、关闭按钮
                await setupWindowChrome({
                    minWidth: 900,
                    minHeight: 560,
                    onClose: () => closeWindow(false),
                });
            },
        });
    } catch (e) {
        console.error("semantic search window init failed", e);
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
