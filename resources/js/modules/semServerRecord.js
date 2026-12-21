// semServerRecord.js - 记录「本程序自己拉起的 llama-server」
//
// 为什么需要这份记录：
//   1. 复用：语义搜索窗口关掉再打开、或者同时开了两个窗口时，先看记录里的实例还能不能服务，
//      能服务就直接接管。否则每开一次窗口就多起一个 llama-server，旧的还留在后台占显存，
//      而且新实例只能换端口（47900 → 47901…），越积越多。
//   2. 收尾：退出程序时按记录精确结束自己起的那个。子窗口的收尾是异步的，
//      主窗口退出时未必来得及跑完，所以主窗口自己也读这份记录兜底。
//
// 只认记录里的 PID / 端口，并且结束前核对映像名是 llama-server.exe（防 PID 被系统复用误杀），
// 不做任何"按进程名批量结束"的模糊操作。
//
// 记录文件：{应用根}/cache/semantic/server.json

import { createDirectory, removeFile, writeTextFile, execCommandCapture } from "./api.js";
import { appRoot } from "./utils.js";

const EXE = "llama-server.exe";

/** 记录所在目录（与向量缓存并列） */
function recordDir() {
    return `${appRoot()}/cache/semantic`;
}

function recordPath() { return `${recordDir()}/server.json`; }

/** 读记录；没有或读坏了一律返回 null */
export async function readRecord() {
    try {
        const raw = await Neutralino.filesystem.readFile(recordPath());
        const rec = raw ? JSON.parse(raw) : null;
        return rec && Number(rec.pid) > 0 && Number(rec.port) > 0 ? rec : null;
    } catch (e) {
        return null;
    }
}

export async function writeRecord(rec) {
    // 建目录失败不挡住写文件，写失败由 writeTextFile 返回并提示
    await createDirectory(recordDir()).catch(() => {});
    const ok = await writeTextFile(recordPath(), JSON.stringify(rec));
    if (!ok) console.warn("[semServer] 后端记录写入失败，退出时可能无法自动结束后端");
    return ok;
}

export async function clearRecord() {
    await removeFile(recordPath());
}

/**
 * 查某个 PID 的映像名（小写）。进程不存在、或 PID 已被复用成别的程序时返回空串。
 * 命令本身失败/超时返回 null（与"确认不存在"区分开）。
 * 用 tasklist 的 CSV 输出，第一列就是映像名，中文系统的提示行不会被误匹配。
 */
async function queryPidName(pid) {
    const n = Number(pid) || 0;
    if (!n) return "";
    try {
        // 异步执行，避免 tasklist 期间堵住 Neutralino 单线程服务端（顶栏拖动会排队）
        const out = await execCommandCapture(`tasklist /FI "PID eq ${n}" /FO CSV /NH`, { cwd: ".", timeoutMs: 10000 });
        if (out === null) return null;
        for (const line of out.split(/\r?\n/)) {
            const m = line.match(/^"([^"]+?\.exe)","(\d+)"/i);
            if (m && Number(m[2]) === n) return m[1].toLowerCase();
        }
        return "";
    } catch (e) {
        return null;
    }
}

/** 查某个 PID 的映像名（小写）；查不到或查询失败都返回空串 */
export async function pidName(pid) {
    return (await queryPidName(pid)) || "";
}

/** 端口上处于 LISTENING 的进程号（netstat 输出全 ASCII，不受系统语言影响） */
export async function listenerPid(port) {
    const p = Number(port) || 0;
    if (!p) return 0;
    const map = await listeners([p]);
    return map[p] || 0;
}

/**
 * 一次 netstat 拿到多个端口各自的监听进程号：{ 端口: pid }。
 * 扫残留实例时要用，逐个查会把 netstat 调十几遍。
 */
export async function listeners(ports = []) {
    const want = new Set(ports.map(Number).filter((n) => n > 0));
    const out = {};
    if (!want.size) return out;
    try {
        const text = await execCommandCapture("netstat -ano -p TCP", { cwd: ".", timeoutMs: 15000 });
        for (const line of String(text || "").split(/\r?\n/)) {
            if (!/LISTENING/i.test(line)) continue;
            const cols = line.trim().split(/\s+/);
            const pid = Number(cols[cols.length - 1]);
            if (!(pid > 0)) continue;
            // 本地地址形如 127.0.0.1:47900 / 0.0.0.0:47900 / [::1]:47900
            const m = /:(\d+)$/.exec(cols[1] || "");
            if (!m) continue;
            const port = Number(m[1]);
            if (want.has(port) && !out[port]) out[port] = pid;
        }
    } catch (e) { /* 忽略 */ }
    return out;
}

/**
 * 精确结束一个 PID（含其子进程），返回"这个进程现在确实不在了"。
 * taskkill 对"进程已不存在"返回 128、拒绝访问返回 5，都不能当成成功；
 * 不管 taskkill 的退出码，一律按映像名复核一次（PID 已被复用成别的程序也算没杀掉）。
 * taskkill 走异步执行，不堵 Neutralino 服务端。
 */
export async function killPid(pid) {
    const n = Number(pid) || 0;
    if (!n) return false;
    await execCommandCapture(`taskkill /PID ${n} /T /F`, { cwd: ".", timeoutMs: 10000 });
    // 只有确认已经查不到（而不是查询超时）才算结束成功
    return (await queryPidName(n)) === "";
}

/**
 * 结束记录里的后端，返回是否真的结束了一个进程。
 * PID 已经不在但端口还有 llama-server 应答时（cmd 包装层退出导致 PID 变了），按端口找回真正的进程。
 * 只有"确实没了"才清记录：杀失败还留着，好让程序退出/下次启动再试一次。
 */
export async function killRecordedServer() {
    const rec = await readRecord();
    if (!rec) return false;
    // 先按记录里的 PID 找，找不到再按端口找回真实监听者
    const recName = await queryPidName(rec.pid);
    let pid = recName === EXE ? rec.pid : 0;
    if (!pid) {
        const byPort = await listenerPid(rec.port);
        if (byPort && (await queryPidName(byPort)) === EXE) pid = byPort;
    }
    if (pid && await killPid(pid)) { await clearRecord(); return true; }
    // 没杀掉说明进程可能还在（拒绝访问/被别的窗口占着），保留记录；
    // 确认 PID 已不存在且端口上也没找到 llama-server 才清记录，免得每次启动都白查一遍
    // （查询失败/超时得到 null，不能当成"已不存在"）
    if (!pid && recName === "") await clearRecord();
    return false;
}
