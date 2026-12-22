// api.js - Neutralino 文件系统/系统 API 封装

import { normalizePath, getDirname, appRoot, sleep } from "./utils.js";

// 支持的图片扩展名（小写，含点）
const IMAGE_EXTS = new Set([
    ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tif", ".tiff", ".avif", ".ico"
]);

export function isImagePath(p) {
    const n = normalizePath(p);
    const idx = n.lastIndexOf(".");
    if (idx < 0) return false;
    const ext = n.slice(idx).toLowerCase();
    return IMAGE_EXTS.has(ext);
}

// 检查路径是否存在
export async function pathExists(p) {
    try {
        await Neutralino.filesystem.getStats(p);
        return true;
    } catch (e) {
        return false;
    }
}

// 获取文件状态
export async function getStats(p) {
    try {
        return await Neutralino.filesystem.getStats(p);
    } catch (e) {
        return null;
    }
}

// 创建目录（递归）
export async function createDirectory(p) {
    try {
        await Neutralino.filesystem.createDirectory(p);
    } catch (e) {
        // 目录已存在则忽略
        if (!String(e.code || e.message || e).includes("DIRCRER")) {
            throw e;
        }
    }
}

// 递归读取目录，返回所有文件绝对路径（统一正斜杠）
export async function listFilesRecursive(dir) {
    const results = [];
    const root = normalizePath(dir);
    async function walk(current, rel) {
        let entries;
        try {
            entries = await Neutralino.filesystem.readDirectory(current);
        } catch (e) {
            return;
        }
        for (const entry of entries) {
            const absPath = normalizePath(`${current}/${entry.entry}`);
            if (entry.type === "DIRECTORY") {
                await walk(absPath, rel ? `${rel}/${entry.entry}` : entry.entry);
            } else if (entry.type === "FILE") {
                results.push(absPath);
            }
        }
    }
    await walk(root, "");
    return results;
}

// 并发遍历目录（限流），返回所有文件绝对路径（统一正斜杠）。
// 逐个目录串行 readDirectory 时，每次都是一轮 IPC 往返，几万张图的大目录树会卡几十秒；
// 这里让多个目录同时读，代价只是结果顺序不确定（调用方需要按清单顺序时自己排）。
export async function listFilesRecursiveParallel(dir, concurrency = 8) {
    const results = [];
    const root = normalizePath(dir);
    const queue = [root];
    let outstanding = 1;      // 排队中 + 正在读的目录数
    let active = 0;           // 正在读的目录数
    return new Promise((resolve) => {
        const pump = () => {
            while (active < concurrency && queue.length) {
                const current = queue.shift();
                active++;
                Neutralino.filesystem.readDirectory(current).then((entries) => {
                    for (const entry of entries) {
                        const absPath = normalizePath(`${current}/${entry.entry}`);
                        if (entry.type === "DIRECTORY") { queue.push(absPath); outstanding++; }
                        else if (entry.type === "FILE") results.push(absPath);
                    }
                }).catch(() => {
                    // 无权限/已删除的子目录：跳过即可
                }).then(() => {
                    active--;
                    outstanding--;
                    if (outstanding === 0) resolve(results);
                    else pump();
                });
            }
        };
        pump();
    });
}

// 追加二进制文件（存在就接在末尾，不存在则创建）
export async function appendBinaryFile(p, data) {
    try {
        await Neutralino.filesystem.appendBinaryFile(p, data);
        return true;
    } catch (e) {
        return false;
    }
}

// 列目录条目（含 type，目录/文件都在内）；读不到就当空目录
export async function readDirSafe(dir) {
    try {
        return await Neutralino.filesystem.readDirectory(normalizePath(dir));
    } catch (e) {
        return [];
    }
}

// 非递归读取目录文件
export async function listFiles(dir) {
    const results = [];
    const root = normalizePath(dir);
    try {
        const entries = await Neutralino.filesystem.readDirectory(root);
        for (const entry of entries) {
            if (entry.type === "FILE") {
                results.push(normalizePath(`${root}/${entry.entry}`));
            }
        }
    } catch (e) {
        return results;
    }
    return results;
}

// 读取文本文件（UTF-8）
export async function readTextFile(p) {
    try {
        return await Neutralino.filesystem.readFile(p);
    } catch (e) {
        return null;
    }
}

// 把字节流解码成字符串。
// 老数据集里的 .txt 有大量 GBK/GB2312 文件，按 UTF-8 读会整篇变成 U+FFFD（"锟斤拷"式乱码），
// 语义检索拿这种文本编码等于白做，所以这里按 BOM → 严格 UTF-8 → GB18030 的顺序嗅探。
// 严格模式很关键：TextDecoder 默认会把非法字节静默替换成 U+FFFD，不 fatal 就永远发现不了不是 UTF-8。
export function decodeTextBuffer(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (!bytes.length) return "";
    // 1) BOM：UTF-8 / UTF-16LE / UTF-16BE，有 BOM 就不必猜
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return new TextDecoder("utf-8").decode(bytes.subarray(3));
    }
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder("utf-16le").decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder("utf-16be").decode(bytes.subarray(2));
    }
    // 1b) 无 BOM 的 UTF-16：ASCII/中文的 UTF-16 文本会每隔一个字节出现 0x00。
    //     不先判断的话会落到 GB18030，整篇变成看不懂的汉字串。
    if (bytes.length >= 8) {
        const lim = Math.min(bytes.length, 4096);
        let zeroOdd = 0;
        let zeroEven = 0;
        for (let i = 0; i < lim; i++) if (bytes[i] === 0) { if (i % 2) zeroOdd++; else zeroEven++; }
        if (zeroOdd > lim * 0.2 && zeroEven < lim * 0.05) return new TextDecoder("utf-16le").decode(bytes);
        if (zeroEven > lim * 0.2 && zeroOdd < lim * 0.05) return new TextDecoder("utf-16be").decode(bytes);
    }
    // 2) 严格 UTF-8：只要有一个非法字节就抛，不会把乱码当成正常文本
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (e) { /* 不是 UTF-8，继续猜 */ }
    // 3) GB18030：GBK / GB2312 / GB18030 的超集，覆盖绝大多数中文老文件
    try {
        const s = new TextDecoder("gb18030").decode(bytes);
        const bad = (s.match(/\uFFFD/g) || []).length;
        // GB18030 几乎不产生替换字符，出现成片替换说明字节根本不属于这套编码
        if (bad <= Math.max(2, s.length * 0.01)) return s;
    } catch (e) { /* 运行时不支持 gb18030 */ }
    // 4) 兜底：宽松 UTF-8，至少能显示 ASCII 部分
    return new TextDecoder("utf-8").decode(bytes);
}

// 读取文本文件并按 BOM / 字节特征自动识别编码（UTF-8 / UTF-16 / GBK / GB18030）
export async function readTextFileSmart(p) {
    const buf = await readBinaryFile(p);
    if (!buf) return null;
    try {
        return decodeTextBuffer(buf);
    } catch (e) {
        return null;
    }
}

// 异步执行命令并取回输出，返回 stdout 字符串；失败/超时返回 null。
//
// Neutralino 的 WebSocket 服务端是单线程的：同步 execCommand 在等待命令退出期间会堵住
// 所有后续原生请求（包括顶栏拖动用的 window.beginDrag），加载模型时 tasklist / netstat
// 变慢，拖动就会延迟到鼠标松开后才执行。这里改用 spawnProcess（立即返回、退出后由运行时
// 回收进程句柄），命令输出重定向到临时文件，轮询文件只产生很短的文件系统请求。
// 用 done 标记文件确认输出文件已写完，避免读到半截；cwd 保持调用方指定的目录。
let cmdCaptureSeq = 0;
export async function execCommandCapture(command, { cwd = ".", timeoutMs = 12000 } = {}) {
    if (typeof Neutralino === "undefined" || !Neutralino.os || !Neutralino.os.spawnProcess) return null;
    const dir = `${appRoot()}/cache/semantic`;
    const id = `cmd_${Date.now()}_${++cmdCaptureSeq}_${Math.random().toString(36).slice(2, 8)}`;
    const out = `${dir}/${id}.out`;
    const done = `${dir}/${id}.done`;
    const winOut = out.replace(/\//g, "\\");
    const winDone = done.replace(/\//g, "\\");
    let procId = 0;
    try {
        await createDirectory(dir);
        const line = `${command} > "${winOut}" 2>&1 & echo 1 > "${winDone}"`;
        const proc = await Neutralino.os.spawnProcess(line, { cwd });
        procId = Number(proc && proc.id) || 0;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (await pathExists(done)) {
                return (await readTextFile(out)) || "";
            }
            await sleep(30);
        }
        // 超时后收掉挂着的命令，免得后台一直占着
        if (procId) Neutralino.os.updateSpawnedProcess(procId, "exit").catch(() => {});
        return null;
    } catch (e) {
        return null;
    } finally {
        await removeFile(out);
        await removeFile(done);
    }
}

// 写入文本文件（UTF-8）
export async function writeTextFile(p, data) {
    try {
        await Neutralino.filesystem.writeFile(p, data);
        return true;
    } catch (e) {
        return false;
    }
}

// 读取二进制文件为 ArrayBuffer
export async function readBinaryFile(p) {
    try {
        return await Neutralino.filesystem.readBinaryFile(p);
    } catch (e) {
        return null;
    }
}

// 写入二进制文件
export async function writeBinaryFile(p, data) {
    try {
        await Neutralino.filesystem.writeBinaryFile(p, data);
        return true;
    } catch (e) {
        return false;
    }
}

// 读取图片头部解析宽高（PNG/JPEG/GIF/BMP/WebP），返回 { w, h } 或 null
export async function getImageSize(p) {
    const buffer = await readBinaryFile(p);
    if (!buffer) return null;
    const b = new Uint8Array(buffer);
    if (b.length < 8) return null;

    // PNG：8 字节签名后为 IHDR，宽高为大端 4 字节
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
        if (b.length < 24) return null;
        return {
            w: (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19],
            h: (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23],
        };
    }

    // GIF：第 6/7 字节宽，第 8/9 字节高（小端）
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
        return { w: b[6] | (b[7] << 8), h: b[8] | (b[9] << 8) };
    }

    // BMP：第 18 字节起为宽高（小端 4 字节）
    if (b[0] === 0x42 && b[1] === 0x4d) {
        if (b.length < 26) return null;
        return {
            w: ((b[18] | (b[19] << 8) | (b[20] << 16) | (b[21] << 24)) >>> 0),
            h: ((b[22] | (b[23] << 8) | (b[24] << 16) | (b[25] << 24)) >>> 0),
        };
    }

    // JPEG：扫描 SOF 标记读取宽高（大端）
    if (b[0] === 0xff && b[1] === 0xd8) {
        let i = 2;
        while (i < b.length - 8) {
            if (b[i] !== 0xff) { i++; continue; }
            const marker = b[i + 1];
            // 跳过无长度段的标记
            if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
            const len = (b[i + 2] << 8) | b[i + 3];
            // SOF0-15（排除 DHT C4 / JPG C8 / DAC CC）
            if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                return {
                    h: (b[i + 5] << 8) | b[i + 6],
                    w: (b[i + 7] << 8) | b[i + 8],
                };
            }
            i += 2 + len;
        }
        return null;
    }

    // WebP：RIFF....WEBP，支持 VP8 / VP8L / VP8X
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
        if (b.length >= 30 && b[12] === 0x56 && b[13] === 0x50 && b[14] === 0x38 && b[15] === 0x20) {
            // VP8：宽高在 26-29 字节（各 14 位小端）
            return {
                w: b[26] | ((b[27] & 0x3f) << 8),
                h: b[28] | ((b[29] & 0x3f) << 8),
            };
        }
        if (b.length >= 30 && b[12] === 0x56 && b[13] === 0x50 && b[14] === 0x38 && b[15] === 0x4c) {
            // VP8L：宽高在 21-24 字节，各 14 位交错
            const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
            return {
                w: (bits & 0x3fff) + 1,
                h: ((bits >> 14) & 0x3fff) + 1,
            };
        }
        if (b.length >= 30 && b[12] === 0x56 && b[13] === 0x50 && b[14] === 0x38 && b[15] === 0x58) {
            // VP8X：宽高在 24-29 字节（各 24 位）
            return {
                w: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1,
                h: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1,
            };
        }
        return null;
    }

    return null;
}

// 将 ArrayBuffer 转换为 Blob
export function bufferToBlob(buffer, type) {
    return new Blob([buffer], { type: type || "application/octet-stream" });
}

// 移动文件或目录
export async function moveFile(src, dest) {
    try {
        await Neutralino.filesystem.move(src, dest);
        return true;
    } catch (e) {
        return false;
    }
}

// 删除文件或目录
export async function removeFile(p) {
    try {
        await Neutralino.filesystem.remove(p);
        return true;
    } catch (e) {
        return false;
    }
}

// 移动到系统回收站
export async function trashItem(p) {
    try {
        await Neutralino.os.trashItem(p);
        return true;
    } catch (e) {
        return false;
    }
}

// 自动识别 Neutralinojs（WebView2）在用户目录下产生的缓存目录
// Windows 下为 %APPDATA%\<当前程序文件名>\（内含 EBWebView），路径由运行时动态拼接
export async function getNeutralinoCacheDir() {
    const os = window.NL_OS || "";
    if (os !== "Windows") return "";
    let appData = "";
    try { appData = await Neutralino.os.getEnv("APPDATA"); } catch (e) { }
    if (!appData) {
        try { appData = await Neutralino.os.getPath("config"); } catch (e) { }
    }
    if (!appData) return "";

    // 程序文件名：NL_ARGS[0] 通常为可执行文件路径，取其文件名
    let exeName = "";
    const args = Array.isArray(window.NL_ARGS) ? window.NL_ARGS : [];
    const arg0 = String(args[0] || "").replace(/^"|"$/g, "").replace(/\\/g, "/");
    if (arg0 && !arg0.startsWith("--")) exeName = arg0.split("/").pop() || "";

    const exact = exeName ? normalizePath(`${appData}/${exeName}`) : "";
    if (exact && await pathExists(exact)) return exact;

    // 兜底：在 %APPDATA% 中查找包含 EBWebView 的本程序缓存目录
    const entries = await readDirSafe(appData);
    let fallback = "";
    for (const entry of entries) {
        if (entry.type !== "DIRECTORY") continue;
        const name = entry.entry;
        const full = normalizePath(`${appData}/${name}`);
        if (exeName && name.toLowerCase() === exeName.toLowerCase()) return full;
        if (!fallback && /dataset-tag-editor/i.test(name) && await pathExists(`${full}/EBWebView`)) {
            fallback = full;
        }
    }
    if (fallback) return fallback;
    // 目录尚未创建时也返回按程序名推导出的预期路径，便于界面显示
    return exact;
}

// 递归清空目录内容（当前被占用的文件跳过），返回 { removed, remaining, bytes }
export async function clearDirectoryContents(dir) {
    const root = normalizePath(dir);
    const stats = { removed: 0, remaining: 0, bytes: 0 };

    async function walk(current) {
        let entries;
        try {
            entries = await Neutralino.filesystem.readDirectory(current);
        } catch (e) {
            return 1;
        }
        let remaining = 0;
        for (const entry of entries) {
            const abs = normalizePath(`${current}/${entry.entry}`);
            if (entry.type === "DIRECTORY") {
                const subRemaining = await walk(abs);
                if (subRemaining === 0) {
                    try { await Neutralino.filesystem.remove(abs); }
                    catch (e) { remaining++; }
                } else {
                    remaining += subRemaining;
                }
            } else {
                let size = 0;
                try {
                    const st = await Neutralino.filesystem.getStats(abs);
                    size = Number(st && st.size) || 0;
                } catch (e) { }
                try {
                    await Neutralino.filesystem.remove(abs);
                    stats.removed++;
                    stats.bytes += size;
                } catch (e) {
                    remaining++;
                }
            }
        }
        return remaining;
    }

    stats.remaining = await walk(root);
    // 不删除正在运行中的根目录本身，避免 WebView 运行期异常；退出后如需彻底移除由调用方另行安排
    return stats;
}

// 将 PowerShell 脚本编码为 UTF-16LE Base64，避免命令行中的路径/引号转义问题
function encodePowerShell(script) {
    const bytes = [];
    for (let i = 0; i < script.length; i++) {
        const code = script.charCodeAt(i);
        bytes.push(code & 0xff, (code >> 8) & 0xff);
    }
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
}

// 程序退出后自动删除缓存目录（用于清理当前被 WebView 占用的剩余文件）
export async function scheduleDeleteOnExit(dir, pid) {
    const os = window.NL_OS || "";
    if (os !== "Windows" || !dir || !pid) return false;
    const winPath = String(dir).replace(/\//g, "\\").replace(/'/g, "''");
    const script = `$target = '${winPath}'; ` +
        `while (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 500 }; ` +
        `for ($i = 0; $i -lt 20; $i++) { ` +
        `Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue; ` +
        `if (-not (Test-Path -LiteralPath $target)) { break }; ` +
        `Start-Sleep -Milliseconds 500 }`;
    try {
        await Neutralino.os.spawnProcess(`powershell -NoProfile -WindowStyle Hidden -EncodedCommand ${encodePowerShell(script)}`);
        return true;
    } catch (e) {
        return false;
    }
}

// 显示文件夹选择对话框
export async function showFolderDialog(title, defaultPath) {
    try {
        const opts = {};
        if (defaultPath) opts.defaultPath = defaultPath;
        return await Neutralino.os.showFolderDialog(title, opts);
    } catch (e) {
        return null;
    }
}

// 显示消息框
export async function showMessageBox(title, content, choice, icon) {
    try {
        return await Neutralino.os.showMessageBox(title, content, choice, icon);
    } catch (e) {
        return null;
    }
}

// 显示通知
export async function showNotification(title, content, icon) {
    try {
        await Neutralino.os.showNotification(title, content, icon);
    } catch (e) { }
}

// 在系统资源管理器中定位文件（打开所在文件夹并选中该文件）
export async function revealInExplorer(p) {
    try {
        const clean = String(p || "").replace(/"/g, "");
        if (!clean) return false;
        const os = window.NL_OS || "";
        if (os === "Windows") {
            // 路径转反斜杠，避免正斜杠被 explorer 误解析
            await Neutralino.os.execCommand(`explorer /select,"${clean.replace(/\//g, "\\")}"`);
        } else if (os === "Darwin") {
            await Neutralino.os.execCommand(`open -R "${clean}"`);
        } else {
            // Linux 无统一选中语义，打开所在文件夹
            await Neutralino.os.open(getDirname(clean));
        }
        return true;
    } catch (e) {
        return false;
    }
}

// 用系统默认关联程序打开文件（图片即默认看图工具）
export async function openWithDefaultApp(p) {
    try {
        const clean = String(p || "").replace(/"/g, "");
        if (!clean) return false;
        await Neutralino.os.open(clean);
        return true;
    } catch (e) {
        return false;
    }
}

// ---------------- 目录挂载（静态服务器路由） ----------------
// 注意 Neutralino 的三条实现细节（均会导致图片 404，且「有时才出现」）：
// 1) 路由是前缀匹配：pathname.find(mountedPath) == 0，所以前缀不能互为前缀。
//    若用 /dte-mount-1 这类变长名字，遗留的 /dte-mount-1 会截走 /dte-mount-10/xxx.jpg
//    的请求，映射到别的目录 → 404。这里统一用等长编号，任意两个前缀互不为前缀。
// 2) server.mount 在「目录不存在 / 前缀已被占用」时会失败（SDK reject），
//    旧实现把错误吞掉并照常返回前缀，之后所有图片请求全部 404（缩略图走缓存挂载，
//    仍然正常显示）——表现为「有缩略图、预览空白」。
// 3) 页面刷新（如 F5、恢复默认设置）后 JS 里的计数器归零，但服务器上的挂载仍然存在，
//    新会话再次申请同样的前缀会失败。必须先用 getMounts 校验/清理。
const MOUNT_PREFIX_BASE = "/dte-mnt-";
let mountSeq = 0;

// 读取服务器当前挂载表 { url前缀: 本地目录 }
export async function getMounts() {
    try {
        const res = await Neutralino.server.getMounts();
        return res && typeof res === "object" ? res : {};
    } catch (e) {
        return {};
    }
}

// 卸载目录，成功返回 true（未挂载时静默失败）
export async function unmountDir(target) {
    try {
        await Neutralino.server.unmount(target);
        return true;
    } catch (e) {
        return false;
    }
}

// 清理本应用遗留的挂载点（页面刷新后旧挂载仍指向旧数据集，会占用前缀）
export async function clearStaleMounts() {
    const mounts = await getMounts();
    let count = 0;
    for (const p of Object.keys(mounts)) {
        if (p.startsWith(MOUNT_PREFIX_BASE) && await unmountDir(p)) count++;
    }
    mountSeq = 0;
    return count;
}

// 挂载本地目录，成功返回 URL 前缀（不带结尾斜杠），失败抛出异常。
// 调用方必须处理异常，不能继续使用未真正生效的前缀。
export async function mountDir(path) {
    const n = normalizePath(path);
    const expect = n.replace(/\/+$/, "");
    let lastErr = null;
    for (let attempt = 0; attempt < 20; attempt++) {
        // 等长编号（000~999）保证前缀之间不会互相截获请求
        const target = MOUNT_PREFIX_BASE + String(mountSeq++ % 1000).padStart(3, "0");
        for (let retry = 0; retry < 2; retry++) {
            lastErr = null;
            let mounted = false;
            try {
                await Neutralino.server.mount(target, n);
                mounted = true;
            } catch (e) {
                lastErr = e;
            }
            if (mounted) {
                // 校验本次挂载确实指向目标目录：服务器上可能残留同前缀的旧挂载，
                // 只看「前缀存在」会误把旧目录当成新目录（图片 404 的根源之一）
                const mounts = await getMounts();
                const hasTable = Object.keys(mounts).length > 0;
                if (!hasTable) return target;   // 老版本 core 查不到挂载表，信任成功返回
                const got = mounts[target];
                if (got && normalizePath(got).replace(/\/+$/, "") === expect) return target;
            }
            const code = lastErr && lastErr.code;
            // 前缀被遗留挂载占用：清掉后重试同一前缀；其它错误（目录不存在等）换前缀也没用
            if (code !== "NE_SR_MPINUSE") break;
            await unmountDir(target);
        }
        if (lastErr && lastErr.code !== "NE_SR_MPINUSE") throw lastErr;
    }
    throw lastErr || new Error("mount failed: no free mount prefix");
}