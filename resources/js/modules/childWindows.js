// childWindows.js - 子窗口的生命周期：启动、登记、守夜、随主窗口退出
//
// 为什么不能靠事件广播：
//   Neutralino 的 window.create 会为每个窗口新起一个进程，而 main.cpp 里
//   __startServerAsync() 是无条件执行的 —— 新进程有自己的一套 server 和自己的端口。
//   events.broadcast 只发给"同一个 server 上的客户端"，所以主窗口广播的
//   similarFinderParentExit / semanticSearchParentExit 子窗口根本收不到。
//   跨窗口唯一共享的东西是 storage（每个 key 一个 .neustorage 文件，落在应用目录），
//   所以登记信息走 storage。
//
// 分工：
//   · 子窗口启动走 bootChildWindow()：init → 登记 → 守夜 → 业务初始化 → 显示窗口；
//     登记内容 {pid, url, parentPid} 写在 storage，正常退出时注销；
//   · 主窗口退出时 closeChildWindows() 读清单，把 parentPid 指向自己的条目逐个结束；
//   · 主窗口被强杀（来不及跑退出流程）时，子窗口的守夜发现父进程没了，自己收尾退出；
//   · 下次启动 sweepOrphanWindows() 再兜一层：清掉上次会话遗留的孤儿窗口登记。
//
// 结束进程前一律核对映像名是本程序（PID 会被系统复用），不做按名批量杀。

import { pidName } from "./semServerRecord.js";

const KEY_PREFIX = "app_child_window_";
const GUARD_INTERVAL = 3000;      // 子窗口查父进程的间隔，只在异常路径上起作用

const ownPid = () => Neutralino.app.getProcessId().catch(() => 0);

/** 本进程的映像名（用于核对 PID 没被复用），取不到返回空串 */
let exeNameCache = "";
async function ownExeName() {
    if (exeNameCache) return exeNameCache;
    const me = await ownPid();
    if (!me) return "";
    exeNameCache = await pidName(me);
    return exeNameCache;
}

/** 子窗口启动时登记自己；返回自己的 pid（拿不到返回 0） */
async function registerChildWindow() {
    try {
        const pid = await ownPid();
        if (!pid) return 0;
        const rec = {
            pid,
            url: location.pathname + location.search,
            parentPid: Number(new URLSearchParams(location.search).get("parentPid")) || 0,
            ts: Date.now(),
        };
        await Neutralino.storage.setData(KEY_PREFIX + pid, JSON.stringify(rec));
        return pid;
    } catch (e) {
        console.warn("登记子窗口失败，主窗口退出时可能收不掉本窗口", e);
        return 0;
    }
}

/** 子窗口正常退出时注销自己 */
export async function unregisterChildWindow() {
    try {
        const pid = await ownPid();
        if (pid) await Neutralino.storage.removeData(KEY_PREFIX + pid);
    } catch (e) { /* 没有这条记录也无所谓 */ }
}

/** 读出所有登记过的子窗口；坏数据直接忽略 */
async function listChildWindows() {
    const out = [];
    let keys = [];
    try { keys = await Neutralino.storage.getKeys(); } catch (e) { return out; }
    for (const raw of keys || []) {
        // storage 的键在磁盘上是 <key>.neustorage，getKeys 有的版本带后缀，统一去掉
        const key = String(raw).replace(/\.neustorage$/i, "");
        if (!key.startsWith(KEY_PREFIX)) continue;
        try {
            const rec = JSON.parse(await Neutralino.storage.getData(key));
            if (rec && Number(rec.pid) > 0) out.push({ ...rec, key });
        } catch (e) { /* 这条坏了，跳过 */ }
    }
    return out;
}

async function dropKey(key) {
    try { await Neutralino.storage.removeData(key); } catch (e) { /* 已经没了 */ }
}

/**
 * 结束一个子窗口进程（含它的子进程）。
 * 只有映像名对得上本程序、而且不是当前进程时才动手，避免 PID 被复用后误杀。
 */
async function killChild(pid, exe) {
    const n = Number(pid) || 0;
    if (!n || !exe) return false;
    if (n === (await ownPid())) return false;
    if ((await pidName(n)) !== exe) return false;   // 已经退出，或这个 PID 现在是别的程序
    try {
        const res = await Neutralino.os.execCommand(`taskkill /PID ${n} /T /F`, { cwd: "." });
        return Number(res && res.exitCode) === 0;   // 128 = 进程已经不在了
    } catch (e) {
        return false;
    }
}

/**
 * 主窗口退出前调用：结束所有登记在自己名下的子窗口。
 * 返回真正结束掉的个数（只用于日志）。
 */
export async function closeChildWindows() {
    const me = await ownPid();
    if (!me) return 0;
    const exe = await ownExeName();
    const kids = (await listChildWindows()).filter(r => Number(r.parentPid) === Number(me));
    let killed = 0;
    for (const r of kids) {
        if (await killChild(r.pid, exe)) killed++;
        await dropKey(r.key);
    }
    return killed;
}

/**
 * 清理上次会话遗留的孤儿窗口：登记里父进程已经不在了，窗口却还开着
 * （主窗口被任务管理器强杀时就是这个状态）。
 * 父进程还活着的条目一概不碰 —— 那可能是另一个正在运行的副本开的窗口。
 */
export async function sweepOrphanWindows() {
    const me = await ownPid();
    const exe = await ownExeName();
    for (const r of await listChildWindows()) {
        if (Number(r.parentPid) === Number(me)) continue;     // 自己的，退出时统一处理
        if (!Number(r.parentPid)) continue;                  // 没登记父进程，不敢动
        if (await pidName(r.parentPid)) continue;            // 父进程还活着，是别人的窗口
        if (await killChild(r.pid, exe)) console.log(`已清理上次遗留的子窗口 ${r.pid}`);
        await dropKey(r.key);
    }
}

/**
 * 子窗口守夜：父进程消失时自己收尾退出。
 * 正常退出走不到这里（主窗口会主动结束子窗口），只兜主窗口崩溃/被强杀的情况。
 * @param {(reason:string)=>Promise<void>} onExit 收尾函数（存设置、关后端、结束自己）
 */
function startChildGuard(onExit) {
    const parentPid = Number(new URLSearchParams(location.search).get("parentPid")) || 0;
    if (!parentPid) return () => {};
    let stopped = false;
    let misses = 0;          // 连续两次查不到才认定父进程没了：execCommand 偶尔失败不能当成"父进程已退出"
    const timer = setInterval(async () => {
        if (stopped) return;
        if (await pidName(parentPid)) { misses = 0; return; }
        if (++misses < 2) return;
        stopped = true;
        clearInterval(timer);
        try { await onExit("parent-gone"); }
        catch (e) { console.warn("父进程退出后的收尾失败", e); }
    }, GUARD_INTERVAL);
    return () => { stopped = true; clearInterval(timer); };
}

// 窗口创建时是 hidden 的：等两帧确保首帧已绘制再显示，避免点击后先白一下
async function showWindow() {
    try {
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        await Neutralino.window.show();
    } catch (e) { /* 浏览器模式下没有该接口 */ }
}

/**
 * 子窗口的统一启动流程：init → 登记 → 守夜 → 业务初始化 → 显示窗口。
 * 三个子窗口（相似图 / 语义搜索 / 画板）原来各抄一遍，顺序还容易走样。
 * 业务初始化抛错也照样把窗口显示出来，否则用户只会看到"点了按钮没反应"。
 * @param {{onExit?:()=>Promise<void>, onReady?:()=>Promise<void>}} opts
 */
export async function bootChildWindow({ onExit, onReady } = {}) {
    try { await Neutralino.init(); } catch (e) { console.warn("Neutralino init failed", e); }
    await registerChildWindow();
    if (onExit) startChildGuard(onExit);
    try {
        if (onReady) await onReady();
    } finally {
        await showWindow();
    }
}
