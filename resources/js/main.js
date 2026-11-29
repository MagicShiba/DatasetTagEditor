// main.js - 应用入口
import { initApp } from "./modules/app.js";
import { setupUI, checkBeforeExit } from "./modules/ui.js";
import { applyI18n } from "./modules/i18n.js";
import { killRecordedServer } from "./modules/semServerRecord.js";
import { closeChildWindows, sweepOrphanWindows } from "./modules/childWindows.js";

// 退出前收尾：先关子窗口，再按记录收掉 llama-server。
// 子窗口是独立进程（各自有自己的 server，见 childWindows.js），主窗口退出带不走它们，
// 事件广播也传不过去，所以按它们在 storage 里登记的 pid 精确结束。
async function shutdownChildren() {
    try {
        const n = await closeChildWindows();
        if (n) console.log(`已关闭 ${n} 个子窗口`);
    } catch (e) { console.warn("关闭子窗口失败", e); }
    // 兜底：子窗口没来得及关掉自己拉起的后端时，按记录结束（只认记录里的 PID/端口并核对映像名）
    try {
        if (await killRecordedServer()) console.log("已结束后台 llama-server");
    } catch (e) { console.warn("结束后台后端失败", e); }
}

// 始终注册 windowClose 处理，否则刷新/自动重载后无法关闭窗口。
// 刷新后 window.NL_TOKEN 可能为空（tokenSecurity 为 one-time 时服务端仅首次注入 token），
// 但 Neutralino.init() 会从 sessionStorage 取回 token，所以初始化与事件注册都不能以 window.NL_TOKEN 为条件。
// 关闭窗口前检测是否有未保存的提示词修改
let exiting = false;
Neutralino.events.on("windowClose", async () => {
    if (exiting) return;              // 连点两下关闭时别重复跑收尾
    let ok = false;
    try { ok = await checkBeforeExit(); }
    catch (e) { ok = true; }          // 检测本身出错时不要卡住退出
    if (!ok) return;                  // 用户取消了退出
    exiting = true;
    // 必须等收尾做完再退出进程：子窗口和后台进程都还等着被结束
    await shutdownChildren();
    Neutralino.app.exit();
});

async function start() {
    try {
        // 必须先初始化（建立 WebSocket 连接），否则后续所有原生 API 调用都会挂起
        await Neutralino.init();
        await initApp();
        await setupUI();
        // setupUI 会动态创建带 data-i18n 的元素，界面构建完成后统一应用翻译
        await applyI18n();
        // 上次会话被强杀时可能留下孤儿窗口（父进程已死、窗口还开着），启动时顺手收掉；
        // 不 await，别让几次 tasklist 拖慢启动
        sweepOrphanWindows().catch(() => {});
        // 加载完成后再显示，避免启动白闪（配合 neutralino.config.json hidden:true）
        try {
            // 等待下一帧确保首帧已绘制
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            if (Neutralino.window) {
                try { await Neutralino.window.show(); } catch(e) {}
                // 兼容旧版本 hidden 未生效时，再次尝试
                try { const v = await Neutralino.window.isVisible(); if (!v) await Neutralino.window.show(); } catch(e){}
            }
        } catch(e) {}
        console.log("Dataset Tag Editor ready");
    } catch (e) {
        console.error("startup error", e);
        document.body.insertAdjacentHTML("beforeend",
            `<div style="color:#f00;padding:20px">启动失败: ${String(e.message || e)}</div>`);
    }
}

start();
