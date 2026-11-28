// simBackend.js - 相似图后端（simindex.exe）的进程管理与 HTTP 客户端
//
// 设计要点：
//   1. 后端只做扫描与判定：索引缓存和回收站删除都由主程序完成，它自己不写磁盘。
//   2. 端口和令牌由前端决定：在 PORT_BASE 附近挑一个没人应答的端口，直接
//      `serve --port N --token T`，然后轮询 /ping 确认就绪。
//   3. 命令串保持纯 ASCII，目录通过 spawnProcess 的 cwd 传入 ——
//      Neutralino 在 Windows 上会先包一层 cmd.exe，中文路径会被 GBK 破坏。

import { pathExists, createDirectory, moveFile, removeFile } from "./api.js";

const HEARTBEAT_MS = 15000;      // 心跳间隔，需远小于后端 --idle-exit（45 秒）
const SPAWN_WAIT_MS = 8000;      // 等待后端就绪的上限
const PORT_BASE = 47600;         // 端口从这个值开始试

let ctx = null;                  // { port, token }
let hbTimer = 0;
let pingFailures = 0;
let closing = false;
let ensurePromise = null;        // 防止并发拉起多个后端
const logs = [];

function pushLog(msg) {
    logs.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
    if (logs.length > 200) logs.shift();
    console.log("[simindex]", msg);
}

export function getBackendLogs() {
    return logs.slice();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errText = (e) => (e && (e.message || e.code)) || String(e);

function appRoot() {
    const p = (typeof NL_PATH !== "undefined" && NL_PATH) ? String(NL_PATH) : "";
    return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

// 索引缓存目录（主程序负责读写，和缩略图缓存并列）
export function getCacheDir() {
    return `${appRoot()}/cache/simindex`;
}

async function findExe() {
    const p = `${appRoot()}/simindex/simindex.exe`;
    return (await pathExists(p)) ? p : "";
}

// 探测存活；可用时返回 /ping 的数据，否则 null
async function ping(port, timeoutMs = 1200) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(`http://127.0.0.1:${port}/ping`, { signal: ctrl.signal });
        if (!res.ok) return null;
        const data = await res.json();
        return (data && data.ok) ? data : null;
    } catch (e) {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function randomToken() {
    const buf = new Uint8Array(16);
    crypto.getRandomValues(buf);
    return Array.from(buf, (x) => x.toString(16).padStart(2, "0")).join("");
}

// 找一个"没人应答"的端口：能应答 /ping 说明已有后端在跑（另一个窗口拉起的），换下一个
async function pickPort(start) {
    for (let i = 0; i < 10; i++) {
        if (!(await ping(start + i, 300))) return start + i;
    }
    return start;
}

// 后端告警只走 stderr，接出来才能在界面上看到启动失败的原因
let curProcId = null;
let curProcDead = false;
let spawnHooked = false;

function hookSpawnEvents() {
    if (spawnHooked) return;
    spawnHooked = true;
    Neutralino.events.on("spawnedProcess", (evt) => {
        const d = evt.detail || {};
        if (d.id !== curProcId) return;
        if (d.action === "stdErr" && d.data) pushLog("后端: " + String(d.data).trim());
        else if (d.action === "exit") {
            curProcDead = true;
            pushLog("后端进程已退出, code=" + d.data);
        }
    });
}

function startHeartbeat() {
    if (hbTimer || closing) return;
    hbTimer = setInterval(async () => {
        if (!ctx || closing) return;
        try {
            await api("/heartbeat", { method: "POST", timeoutMs: 2000 });
            pingFailures = 0;
        } catch (e) { pingFailures++; }
        if (pingFailures >= 3) {
            // 连续失败说明后端没了，清掉上下文，下次调用会重新拉起
            pushLog("心跳连续失败，重置后端连接");
            ctx = null;
        }
    }, HEARTBEAT_MS);
}

export async function ensureBackend() {
    if (closing) throw new Error("相似图窗口正在关闭");
    if (ctx) return ctx;
    if (ensurePromise) return ensurePromise;

    ensurePromise = (async () => {
        const exe = await findExe();
        if (!exe) throw new Error("未找到 simindex/simindex.exe，请先运行 simindex\\build.bat 编译");
        const dir = exe.slice(0, exe.lastIndexOf("/"));
        hookSpawnEvents();

        const port = await pickPort(PORT_BASE);
        const token = randomToken();
        const ownPid = await Neutralino.app.getProcessId();
        const asked = Number(new URLSearchParams(window.location.search).get("parentPid"));
        const parentPid = Number.isSafeInteger(asked) && asked > 0 ? asked : ownPid;

        pushLog(`启动: ${exe} :${port}`);
        curProcDead = false;
        const proc = await Neutralino.os.spawnProcess(
            `simindex.exe serve --port ${port} --token ${token} --idle-exit 45 --parent-pid ${parentPid} --quiet`,
            { cwd: dir }
        );
        curProcId = proc.id;

        const deadline = Date.now() + SPAWN_WAIT_MS;
        while (Date.now() < deadline) {
            await sleep(200);
            if (curProcDead) throw new Error("后端进程启动后立即退出");
            if (await ping(port, 600)) {
                ctx = { port, token };
                pushLog(`后端就绪 :${port}`);
                if (closing) {
                    await shutdownBackend();
                    throw new Error("相似图窗口已关闭");
                }
                await importIndex();
                startHeartbeat();
                return ctx;
            }
        }
        throw new Error(`后端 ${SPAWN_WAIT_MS / 1000} 秒内没有响应，可手动运行 simindex\\simindex.exe serve 检查`);
    })();

    try {
        return await ensurePromise;
    } finally {
        ensurePromise = null;
    }
}

// 统一请求封装：带令牌、JSON 编解码、错误信息透传
export async function api(path, { method = "GET", body = null, timeoutMs = 0, binary = false } = {}) {
    if (!ctx) await ensureBackend();
    const headers = {};
    if (ctx.token) headers["X-Token"] = ctx.token;
    if (body !== null) headers["Content-Type"] = binary ? "application/octet-stream" : "application/json";

    const ctrl = timeoutMs > 0 ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
    let res;
    try {
        res = await fetch(`http://127.0.0.1:${ctx.port}${path}`, {
            method,
            headers,
            body: body !== null ? (binary ? body : JSON.stringify(body)) : undefined,
            signal: ctrl ? ctrl.signal : undefined,
        });
    } finally {
        if (timer) clearTimeout(timer);
    }

    if (res.ok && binary) return res.arrayBuffer();
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON 响应 */ }
    if (!res.ok) {
        const error = new Error((data && data.error) || `请求失败（HTTP ${res.status}）`);
        error.status = res.status;
        throw error;
    }
    return data;
}

// ---------------------------------------------------------------- 索引缓存

// 上次扫描的索引：交给后端复用，避免重复解码
async function importIndex() {
    const path = `${getCacheDir()}/index.bin`;
    if (!(await pathExists(path))) return;
    try {
        const data = await Neutralino.filesystem.readBinaryFile(path);
        await api("/cache/import", { method: "POST", body: data, binary: true });
        pushLog(`已载入索引缓存（${data.byteLength} 字节）`);
    } catch (e) {
        pushLog("索引缓存载入失败，本次将重新解码: " + errText(e));
    }
}

export async function persistIndex() {
    let data;
    try {
        data = await api("/cache/export", { binary: true });
    } catch (e) {
        if (e.status === 404) return;   // 没有结果就没有索引
        throw e;
    }
    const dir = getCacheDir();
    const file = `${dir}/index.bin`;
    const tmp = `${file}.tmp`;
    try {
        await createDirectory(dir);
        // 先写临时文件再替换：写到一半崩溃/断电只会留下 .tmp，
        // index.bin 仍然是上一次的完整索引，不会因为一次异常就丢掉全部缓存。
        await Neutralino.filesystem.writeBinaryFile(tmp, data);
        if (!(await moveFile(tmp, file))) {
            await removeFile(file);          // 有的实现不覆盖已存在的目标
            if (!(await moveFile(tmp, file))) throw new Error("临时索引重命名失败");
        }
        pushLog(`索引缓存已保存（${data.byteLength} 字节）`);
    } catch (e) {
        throw new Error("索引缓存写入失败: " + errText(e));
    }
}

export async function clearScanCache() {
    await api("/cache/clear", { method: "POST" });
    const dir = getCacheDir();
    const removed = [];
    let freedBytes = 0;
    for (const name of ["index.bin", "index.bin.tmp"]) {
        const path = `${dir}/${name}`;
        try {
            const stats = await Neutralino.filesystem.getStats(path);
            await Neutralino.filesystem.remove(path);
            removed.push(name);
            freedBytes += stats.size || 0;
        } catch (e) { /* 本来就没有这个文件 */ }
    }
    return { removed, freedBytes, cacheDir: dir };
}

// ---------------------------------------------------------------- 删除

// 先由后端核对保护、文件修改时间和最后一份副本，再复用主程序的回收站 API
export async function trashSelectedFiles(ids) {
    const prepared = await api("/delete/prepare", { method: "POST", body: { ids } });
    const failed = (prepared.items || []).filter((item) => !item.ok);
    const trashed = [];
    for (const item of prepared.candidates || []) {
        try {
            await Neutralino.os.trashItem(item.path);
            trashed.push(item.id);
        } catch (e) {
            failed.push({ id: item.id, path: item.path, ok: false, error: "移入回收站失败：" + errText(e) });
        }
    }
    const committed = trashed.length
        ? await api("/delete/commit", { method: "POST", body: { ids: trashed } })
        : { deleted: 0, freedBytes: 0, items: [] };
    const result = { ...committed, items: [...failed, ...(committed.items || [])] };
    result.failed = result.items.filter((item) => !item.ok).length;
    await appendAuditLog(committed.auditLog);
    return result;
}

// 删除审计：后端给出当次 CSV 行，这里只负责追加到当天的日志文件
async function appendAuditLog(csv) {
    if (!csv) return;
    const date = new Date().toISOString().slice(0, 10);
    const file = `${getCacheDir()}/trash_log_${date}.csv`;
    try {
        await createDirectory(getCacheDir());
        const old = (await pathExists(file)) ? await Neutralino.filesystem.readFile(file) : "\uFEFF";
        await Neutralino.filesystem.writeFile(file, old + csv.replace(/^time,result,size,group,path\r?\n/, ""));
    } catch (e) {
        pushLog("删除日志保存失败: " + errText(e));
    }
}

// 主动关闭后端；失败也无所谓，还有 --idle-exit 兜底
export async function shutdownBackend() {
    closing = true;
    if (hbTimer) { clearInterval(hbTimer); hbTimer = 0; }
    const owned = ctx;
    ctx = null;
    if (!owned) return;
    try {
        await fetch(`http://127.0.0.1:${owned.port}/shutdown`, {
            method: "POST", headers: { "X-Token": owned.token }, keepalive: true,
            signal: AbortSignal.timeout(2000),
        });
    } catch (e) { /* 后端还有父进程监测和心跳超时兜底 */ }
}
