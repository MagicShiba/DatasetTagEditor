// semCache.js - 语义搜索的向量缓存
//
// 存储布局（都放在 {应用根}/cache/semantic/ 下）：
//   d_<hash>.vec    某个目录的图像向量，紧密排列的 float16，每维 2 字节
//   d_<hash>.json   与 .vec 对应的清单：文件路径、大小、修改时间、在 .vec 里的序号
//   text.tvec       文本（caption）向量，同样是紧密排列的 float16
//   text.json       文本向量的清单；内容变了才重编码，所以单独一份、可单独清空
//
// 为什么按目录拆文件：用户需要"删掉某个目录的缓存"，拆开后删缓存就是删两个文件，
// 不用重排整个索引；目录之间也互不影响。
//
// 为什么图像和文本分开：图像的向量几乎不变（除非换模型/换预处理），而 caption 文本
// 天天改，两者生命周期不同，必须能分别失效。
//
// 为什么文本也用二进制：768 维写成 JSON 数字文本约 15KB/条，一万条 caption 就是
// 150MB，光 JSON.parse 就要几秒；fp16 只要 1.5KB/条。

import {
    getStats, isImagePath, listFilesRecursiveParallel, createDirectory, readDirSafe,
    readBinaryFile, writeBinaryFile, appendBinaryFile, removeFile, readTextFileSmart,
} from "./api.js";
import { canonicalPath as norm, dirKey, mapLimit, appRoot } from "./utils.js";
import {
    preprocVersion, budgetFromVersion, getTokenBudget, taskSignature, docSpaceOf,
    getTaskInfo, taskInfoFromSignature,
    BATCH_MAX, getEncodeStats,
    embedImageBatch, embedPrepared, prepareImageItems, embedTexts,
} from "./semBackend.js";

const CAPTION_EXT = ".txt";         // 与主程序的 caption_ext 保持一致
// 文本缓存版本：6 = 文档片段带行号 + RAG 长度进清单（长度变了切片边界就变，旧向量作废）
const TEXT_VERSION = 6;

// 文档切片的目标字符数，默认 1024；可在界面上调整（见 semanticSearch 的 ss_rag_len）
export const DEFAULT_RAG_LEN = 1024;

/**
 * 某目录实际使用的 token 预算。
 * 每个目录各存一份清单 + 一份 .vec，天然隔离，所以预算可以按目录不同 ——
 * 换某个目录的档位只重建它自己，不影响其它目录。
 * 老清单没有 budget 字段时从版本串反推（gemma2-280t-… → 280），不需要迁移。
 */
function folderBudget(man) {
    if (!man) return getTokenBudget();
    const fromField = Number(man.budget) || 0;
    if (fromField) return fromField;
    const fromVersion = budgetFromVersion(man.version);
    return fromVersion || getTokenBudget();
}

// 清单里记的预算若与版本指纹不自洽（手改过文件、或档位与向量不符），一律判 stale
function manifestFresh(man) {
    return !!man && man.version === preprocVersion(folderBudget(man));
}

const STAT_CONCURRENCY = 32;        // 取文件状态的并发数：逐个 await 每次都要一轮 IPC，大目录会卡几十秒
const CAPTION_MAX_CHARS = 2000;     // 单条 caption 的截断长度
const TEXT_CHUNK_CHARS = 2000;      // 单个请求的文本总字符上限：上下文只有 4096 token，
                                    // 一批 16 条 × 4000 字发过去会直接超限

// 可以被当作文档检索的纯文本类型。.txt 若与同名图片配对，仍按该图的 caption 处理。
const DOC_EXTS = new Set([
    ".txt", ".md", ".markdown", ".log", ".csv", ".tsv", ".json", ".yaml", ".yml",
    ".ini", ".toml", ".xml", ".html", ".htm", ".css", ".js", ".mjs", ".ts", ".py",
    ".java", ".c", ".cpp", ".h", ".hpp", ".go", ".rs", ".sql", ".sh", ".bat", ".ps1",
]);
const DOC_CHUNK_OVER = 120;         // 相邻片重叠，避免句子正好被切断导致语义丢失
const DOC_MAX_CHUNKS = 400;         // 单文件切片上限（约 32 万字符），防止超大日志把缓存撑爆
const DOC_MAX_BYTES = 4 * 1024 * 1024;   // 超过 4MB 的文件跳过：多半是二进制或被误判的巨型日志
const DOC_MAX_FILES = 3000;              // 单目录文档数上限：误把代码仓库加进来时不至于编码几小时

/** 是否是可作为文档检索的纯文本文件 */
function isDocPath(p) {
    const i = String(p || "").lastIndexOf(".");
    return i >= 0 && DOC_EXTS.has(String(p).slice(i).toLowerCase());
}

/**
 * 把长文本切成带重叠的片段。
 * 优先落在句末标点或换行上（窗口后 40% 内找最近的边界），找不到才硬切；
 * 片间保留 DOC_CHUNK_OVER 字符的重叠，跨片提问时不至于"上半句在上一片、下半句在下一片"。
 * @param {string} raw
 * @param {number} chunkChars 单片目标字符数（RAG 长度，默认 DEFAULT_RAG_LEN）
 * @returns {{start:number, len:number, text:string, line:number}[]}
 */
function splitDoc(raw, chunkChars = DEFAULT_RAG_LEN) {
    const s = String(raw || "").replace(/\r\n?/g, "\n");
    if (!s.trim()) return [];
    const size = Math.max(128, Math.floor(chunkChars) || DEFAULT_RAG_LEN);
    const out = [];
    let i = 0;
    while (i < s.length && out.length < DOC_MAX_CHUNKS) {
        let end = Math.min(s.length, i + size);
        if (end < s.length) {
            const from = i + Math.floor(size * 0.6);
            const tail = s.slice(from, end);
            let cut = -1;
            for (let k = tail.length - 1; k >= 0; k--) {
                if ("。！？!?；;\n".includes(tail[k])) { cut = k; break; }
            }
            if (cut >= 0) end = from + cut + 1;
        }
        const piece = s.slice(i, end).trim();
        if (piece) {
            // 行号：片段起点之前有多少个换行 +1。结果卡片第二行只显示这个数字。
            let line = 1;
            for (let k = 0; k < i; k++) if (s[k] === "\n") line++;
            out.push({ start: i, len: piece.length, text: piece, line });
        }
        if (end >= s.length) break;
        i = Math.max(end - DOC_CHUNK_OVER, i + 1);
    }
    return out;
}

export function cacheDir() {
    return `${appRoot()}/cache/semantic`;
}

// 路径 → 稳定短哈希（FNV-1a 32 位），用于缓存文件名
// 内容哈希与路径哈希共用同一个函数，只是进制与补零方式不同
function fnv1a(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
}

const hashPath = (p) => fnv1a(dirKey(p)).toString(16).padStart(8, "0");

// ---------------------------------------------------------------- float16 编解码
// 浏览器没有 Float16Array，手写转换。实测 fp16 量化后检索排序与 fp32 完全一致。
// 解码走 65536 项查表：fp16 只有 2^16 个取值，建一次表就够，比逐元素 Math.pow 快一个量级。

const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);
let HALF_TO_FLOAT = null;

function halfTable() {
    if (HALF_TO_FLOAT) return HALF_TO_FLOAT;
    const t = new Float32Array(65536);
    for (let h = 0; h < 65536; h++) {
        const sign = (h & 0x8000) ? -1 : 1;
        const exp = (h >>> 10) & 0x1f;
        const mant = h & 0x3ff;
        if (exp === 0) t[h] = sign * mant * 5.960464477539063e-8;        // 次正规数，2^-24
        else if (exp === 0x1f) t[h] = mant ? NaN : sign * Infinity;
        else t[h] = sign * (1 + mant / 1024) * Math.pow(2, exp - 15);
    }
    HALF_TO_FLOAT = t;
    return t;
}

function toHalf(v) {
    _f32[0] = v;
    const x = _u32[0];
    const sign = (x >>> 16) & 0x8000;
    const exp = (x >>> 23) & 0xff;
    let mant = x & 0x7fffff;
    if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
    let e = exp - 127 + 15;
    if (e >= 0x1f) return sign | 0x7c00;
    if (e <= 0) {
        if (e < -10) return sign;
        mant = (mant | 0x800000) >>> (1 - e);
        return sign | (mant >>> 13);
    }
    return sign | (e << 10) | (mant >>> 13);
}

// 扁平向量（Float32Array，长度 = 条数 × 维数）→ 打包的 float16 ArrayBuffer
function packVectors(flat) {
    const buf = new ArrayBuffer(flat.length * 2);
    const out = new Uint16Array(buf);        // 支持平台均为小端，与原来 DataView(LE) 等价
    for (let i = 0; i < flat.length; i++) out[i] = toHalf(flat[i]);
    return buf;
}

// 打包缓冲 → 扁平 Float32Array（条数 × 维数）
function unpackFlat(buffer, count, dim) {
    const table = halfTable();
    const total = count * dim;
    // 字节数不足/为奇数（文件被写坏）时按 0 补齐，不让整个检索因为一条坏数据崩掉
    const usable = Math.min(total, Math.floor(buffer.byteLength / 2));
    const src = usable > 0 ? new Uint16Array(buffer, 0, usable) : null;
    const out = new Float32Array(total);
    for (let i = 0; i < usable; i++) out[i] = table[src[i]];
    return out;
}

/**
 * 预先算好每条向量的 1/||v||。
 * 后端输出本身已 L2 归一化，但混入不同来源时不能假设；而且预先算一次，
 * 检索时就只剩点积，不必每查一次都把全部范数重算一遍。
 */
export function normsOf(flat, count, dim) {
    const norms = new Float32Array(count);
    for (let i = 0; i < count; i++) {
        let s = 0;
        const base = i * dim;
        for (let k = 0; k < dim; k++) {
            const x = flat[base + k];
            s += x * x;
        }
        norms[i] = s > 0 ? 1 / Math.sqrt(s) : 0;
    }
    return norms;
}

// ---------------------------------------------------------------- 目录清单

function manifestPath(hash) { return `${cacheDir()}/d_${hash}.json`; }
function vectorPath(hash) { return `${cacheDir()}/d_${hash}.vec`; }

async function readJson(path) {
    try {
        const raw = await Neutralino.filesystem.readFile(path);
        return raw ? JSON.parse(raw) : null;
    } catch (e) {
        return null;
    }
}

async function writeJson(path, obj) {
    await createDirectory(cacheDir());
    await Neutralino.filesystem.writeFile(path, JSON.stringify(obj));
}

// 先写临时文件再替换，避免中途崩溃丢掉整份缓存
async function writeVectorsAtomic(hash, payload) {
    await createDirectory(cacheDir());
    const tmp = `${vectorPath(hash)}.tmp`;
    if (!(await writeBinaryFile(tmp, payload))) throw new Error("向量文件写入失败（磁盘空间或权限）");
    await removeFile(vectorPath(hash));
    try {
        await Neutralino.filesystem.move(tmp, vectorPath(hash));
    } catch (e) {
        // 某些实现不支持覆盖式移动，退化为直接写
        if (!(await writeBinaryFile(vectorPath(hash), payload))) throw new Error("向量文件写入失败（磁盘空间或权限）");
        await removeFile(tmp);
    }
}

/**
 * 列出所有已缓存的目录及其状态。
 * @returns {Promise<Array<{hash:string, dir:string, count:number, dim:number, bytes:number,
 *                          updated:number, stale:boolean, version:string}>>}
 */
export async function listFolders() {
    const out = [];
    for (const e of await readDirSafe(cacheDir())) {
        if (e.type !== "FILE" || !/^d_[0-9a-f]{8}\.json$/.test(e.entry)) continue;
        const hash = e.entry.slice(2, 10);
        const man = await readJson(manifestPath(hash));
        if (!man) continue;
        const vs = await getStats(vectorPath(hash));
        out.push({
            hash,
            dir: man.dir,
            count: (man.items || []).length,
            dim: man.dim || 0,
            bytes: (vs && vs.size) || 0,
            updated: man.updated || 0,
            version: man.version || "",
            budget: folderBudget(man),
            // 预算和指纹不符（含换过档位）才判 stale；不同目录用不同档位是允许的
            stale: !manifestFresh(man),
        });
    }
    out.sort((a, b) => String(a.dir).localeCompare(String(b.dir)));
    return out;
}

/** 注册一个待缓存目录（只写清单，不编码）。budget 缺省用当前默认档位 */
export async function addFolder(dir, budget) {
    const d = norm(dir);
    const hash = hashPath(d);
    const exists = await readJson(manifestPath(hash));
    if (exists) return hash;
    const b = Number(budget) || getTokenBudget();
    await writeJson(manifestPath(hash), {
        version: preprocVersion(b),
        budget: b,
        dim: 0,
        dir: d,
        updated: 0,
        items: [],
    });
    return hash;
}

/** 删除某目录的缓存（清单 + 向量文件） */
export async function removeFolder(hash) {
    await removeFile(manifestPath(hash));
    await removeFile(vectorPath(hash));
}

/**
 * 读取某目录的缓存并载入内存。
 * vectors 是扁平 Float32Array（count × dim），比"一堆小数组"对后续点积更友好。
 * @returns {Promise<{dir, dim, count, items, vectors:Float32Array, stale?:boolean, broken?:boolean}|null>}
 */
export async function loadFolder(hash) {
    const man = await readJson(manifestPath(hash));
    if (!man) return null;
    const budget = folderBudget(man);
    if (!manifestFresh(man)) {
        return { ...man, budget, vectors: new Float32Array(0), count: 0, stale: true };
    }
    const items = man.items || [];
    const dim = man.dim || 0;
    if (!items.length || !dim) return { ...man, budget, vectors: new Float32Array(0), count: 0 };
    const buf = await readBinaryFile(vectorPath(hash));
    if (!buf || buf.byteLength < items.length * dim * 2) {
        return { ...man, budget, vectors: new Float32Array(0), count: 0, broken: true };
    }
    return { ...man, budget, dim, count: items.length, vectors: unpackFlat(buf, items.length, dim) };
}

// 编码过程中的异常只写控制台，不打断整批
const pushLogSafe = (msg) => console.log("[semcache]", msg);

// ---------------------------------------------------------------- 扫描与编码

/**
 * 扫描一个目录，增量编码变化过的图像。
 * @param {string} dir 目录
 * @param {{onProgress?:Function, force?:boolean, budget?:number}} opts
 * @returns {Promise<{added:number, removed:number, total:number, failed:number, ms:object}>}
 */
export async function scanFolder(dir, opts = {}) {
    const { onProgress, force = false } = opts;
    const d = norm(dir);
    const hash = hashPath(d);
    const prevMan = await readJson(manifestPath(hash));
    // 目标预算：显式传入优先（单独给这个目录换档位），否则沿用该目录原有的档位。
    // 每个目录一份 .vec，所以这里改档位只影响本目录。
    const budget = Number(opts.budget) || folderBudget(prevMan);
    const man = prevMan
        || { version: preprocVersion(budget), budget, dim: 0, dir: d, updated: 0, items: [] };
    // 版本不一致（换模型 / 改预处理）或目标档位与清单不符：旧向量不能和新向量混在一份文件里，
    // 当作空清单从头编码。
    const fresh = manifestFresh(man) && folderBudget(man) === budget;
    const oldItems = fresh && Array.isArray(man.items) ? man.items : [];
    const oldDim = (fresh && man.dim) || 0;

    // 1) 枚举磁盘上的图片（目录并发读，避免逐个目录串行 IPC）
    const perf0 = getEncodeStats();
    const tStart = performance.now();
    const all = await listFilesRecursiveParallel(d);
    const files = all.filter(isImagePath);
    const tListed = performance.now();

    // 2) 取文件状态。必须并发：每个 getStats 都是一轮 IPC 往返，
    //    逐个 await 时 1 万张要十几秒，而这段时间 GPU 完全空闲。
    let failed = 0;
    let statDone = 0;
    const stats = await mapLimit(files, STAT_CONCURRENCY, async (path) => {
        const st = await getStats(path);
        if (!st) failed++;
        if (onProgress && (++statDone % 50 === 0)) {
            onProgress({ phase: "scan", done: statDone, total: files.length });
        }
        return st;
    });
    const onDisk = new Map();
    for (let i = 0; i < files.length; i++) {
        const st = stats[i];
        if (st) onDisk.set(files[i].toLowerCase(), { path: files[i], size: st.size, mtime: st.modified, used: false });
    }
    const tScanned = performance.now();

    // 3) 以旧清单为序比对：保留项必须维持原顺序，否则 .vec 里的序号会整体错位。
    const keepIdx = [];      // 旧清单中的下标
    const todo = [];         // 需要（重新）编码的
    let removed = 0;
    for (let i = 0; i < oldItems.length; i++) {
        const old = oldItems[i];
        const cur = onDisk.get(String(old.path).toLowerCase());
        if (!cur) { removed++; continue; }
        cur.used = true;
        if (!force && old.size === cur.size && old.mtime === cur.mtime) keepIdx.push(i);
        else todo.push({ path: cur.path, size: cur.size, mtime: cur.mtime });
    }
    for (const cur of onDisk.values()) {
        if (!cur.used) todo.push({ path: cur.path, size: cur.size, mtime: cur.mtime });
    }

    // 4) 什么都没变就直接收工。原来即使 0 变化也会把整个 .vec unpack 出来再全量打包写回，
    //    一万张图光这两步就是十几秒。
    if (!force && !todo.length && !removed) {
        return {
            added: 0, removed: 0, total: files.length, failed,
            ms: {
                list: Math.round(tListed - tStart), stat: Math.round(tScanned - tListed),
                encode: 0, prepare: 0, infer: 0, read: 0, decode: 0, scale: 0, jpeg: 0, pack: 0, save: 0,
            },
        };
    }

    // 5) 载入旧向量：只在确实需要保留时才 unpack
    let oldFlat = null;
    if (keepIdx.length && oldDim) {
        const buf = await readBinaryFile(vectorPath(hash));
        if (buf && buf.byteLength >= oldItems.length * oldDim * 2) {
            oldFlat = unpackFlat(buf, oldItems.length, oldDim);
        }
    }
    if (keepIdx.length && !oldFlat) {
        // 向量文件缺失/损坏：想保留的也只能重编（keepIdx 清空后追加写自然不成立，会走全量写）
        pushLogSafe("向量文件不可用，改为全量重编：" + d);
        for (const i of keepIdx) {
            const o = oldItems[i];
            todo.unshift({ path: o.path, size: o.size, mtime: o.mtime });
        }
        keepIdx.length = 0;
    }

    // 6) 编码：预处理（CPU/IO）与推理（GPU）流水线化。
    //    先把下一批的预处理排上，再 await 当前批的推理，两边重叠跑。
    const BATCH = BATCH_MAX;
    let done = 0;
    const newItems = [];
    const newVecs = [];
    let pending = todo.length ? prepareImageItems(todo.slice(0, BATCH).map((x) => x.path), budget) : null;

    for (let i = 0; i < todo.length; i += BATCH) {
        const chunk = todo.slice(i, i + BATCH);
        let items = null;
        try {
            items = await pending;
        } catch (e) {
            pushLogSafe("预处理失败：" + (e && e.message));
        }

        // 立刻启动下一批预处理，让它在本次推理期间进行
        const nextChunk = todo.slice(i + BATCH, i + 2 * BATCH);
        pending = nextChunk.length
            ? prepareImageItems(nextChunk.map((x) => x.path), budget).catch(() => null)
            : null;

        let vecs = null;
        if (items) {
            try {
                vecs = await embedPrepared(items);
            } catch (e) {
                pushLogSafe("整批推理失败：" + (e && e.message));
            }
        }

        if (!vecs) {
            // 只有预处理整批失败才会走到这里（推理内部已二分容错），逐张补一次
            vecs = [];
            for (const item of chunk) {
                try {
                    const one = await embedImageBatch([item.path]);
                    vecs.push(one[0]);
                } catch (e2) {
                    vecs.push(null);
                }
            }
        }

        for (let k = 0; k < chunk.length; k++) {
            const v = vecs[k];
            if (!v || !v.length) { failed++; continue; }   // 坏图/被后端拒绝：跳过但记账
            if (oldDim && v.length !== oldDim) continue;   // 维度不符（换过模型但没清缓存），丢弃
            newItems.push({ path: chunk[k].path, size: chunk[k].size, mtime: chunk[k].mtime, idx: 0 });
            newVecs.push(v);
            done++;
            if (onProgress) onProgress({ phase: "encode", done, total: todo.length, path: chunk[k].path });
        }
    }
    const tEncoded = performance.now();

    // 7) 合并：保留项在前、新增项在后（顺序本身没有业务含义，只为写入稳定）
    const dim = oldDim || (newVecs[0] ? newVecs[0].length : 0);
    const count = keepIdx.length + newItems.length;

    // 8) 落盘。保留项顺序与旧文件完全一致时，新向量可以直接追加到 .vec 末尾，
    //    不必把整份文件重写一遍；写完用文件长度校验，不符就退回全量写。
    const tPack0 = performance.now();
    let saved = false;
    if (!force && oldFlat && !removed && count && dim && keepIdx.length === oldItems.length && newVecs.length) {
        const add = new Float32Array(newVecs.length * dim);
        for (let i = 0; i < newVecs.length; i++) add.set(newVecs[i], i * dim);
        if (await appendBinaryFile(vectorPath(hash), packVectors(add))) {
            const st = await getStats(vectorPath(hash));
            saved = !!st && st.size === count * dim * 2;
        }
    }
    if (!saved) {
        if (count && dim) {
            const flat = new Float32Array(count * dim);
            let off = 0;
            if (oldFlat) {
                for (const i of keepIdx) {
                    flat.set(oldFlat.subarray(i * dim, (i + 1) * dim), off);
                    off += dim;
                }
            }
            for (const v of newVecs) {
                flat.set(v, off);
                off += dim;
            }
            await writeVectorsAtomic(hash, packVectors(flat));
        } else {
            await removeFile(vectorPath(hash));
        }
    }
    const tPacked = performance.now();

    const items = [];
    for (const i of keepIdx) {
        const o = oldItems[i];
        items.push({ path: o.path, size: o.size, mtime: o.mtime, idx: items.length });
    }
    for (const it of newItems) items.push({ path: it.path, size: it.size, mtime: it.mtime, idx: items.length });

    await writeJson(manifestPath(hash), {
        version: preprocVersion(budget),
        budget,
        dim: count ? dim : 0,
        dir: d,
        updated: Date.now(),
        items,
    });
    const tSaved = performance.now();

    const perf1 = getEncodeStats();
    const result = {
        added: newItems.length, removed, total: files.length, failed,
        // 分段耗时：哪一段占比高，瓶颈就在哪
        ms: {
            list: Math.round(tListed - tStart),
            stat: Math.round(tScanned - tListed),
            encode: Math.round(tEncoded - tScanned),
            prepare: Math.round(perf1.prepareMs - perf0.prepareMs),
            infer: Math.round(perf1.inferMs - perf0.inferMs),
            read: Math.round(perf1.readMs - perf0.readMs),
            decode: Math.round(perf1.decodeMs - perf0.decodeMs),
            scale: Math.round(perf1.scaleMs - perf0.scaleMs),
            jpeg: Math.round(perf1.jpegMs - perf0.jpegMs),
            pack: Math.round(tPacked - tPack0),
            save: Math.round(tSaved - tPacked),
        },
    };
    if (onProgress) onProgress({ phase: "done", done: files.length, total: files.length, result });
    return result;
}

// ---------------------------------------------------------------- 文本缓存

const textCachePath = () => `${cacheDir()}/text.json`;
const textVectorPath = () => `${cacheDir()}/text.tvec`;

// 内容哈希：条目内容没变就复用旧向量。格式必须与已有清单一致，否则全部重编。
const textHash = (s) => fnv1a(s).toString(16);

/**
 * 读文本清单，并把任务信息补全成 { task, space, taskId, taskName }。
 * 判断能不能复用看的是 `space`（文档侧前缀），不是完整的任务指纹：
 * 检索 / 问答 / 事实核查 / 代码检索的文档端完全一样，属于同一个空间，
 * 换查询写法的时侯文档向量不该被作废。
 * 老清单只有 `task`（query||doc）与 taskId，全部从指纹反查补出来，不需要重建。
 */
async function readTextManifest() {
    const d = await readJson(textCachePath());
    if (!d || d.version !== TEXT_VERSION || !Array.isArray(d.items)) {
        const info = getTaskInfo();
        return {
            version: TEXT_VERSION, dim: 0, items: [],
            task: taskSignature(), space: info.doc, taskId: info.taskId, taskName: info.taskName,
        };
    }
    const info = taskInfoFromSignature(d.task);
    return {
        ...d,
        space: d.space || info.doc,
        taskId: d.taskId || info.taskId,
        taskName: d.taskName || info.taskName,
    };
}

// 文档侧前缀与当前选择不在同一个空间时，旧向量不能复用，也不能拿新前缀去查
const spaceMatches = (man) => (man.space || "") === docSpaceOf();

/** 文本缓存统计：条数、占用字节、索引空间是否与当前选择一致 */
export async function textCacheStats() {
    const d = await readTextManifest();
    const st = await getStats(textVectorPath());
    const docs = d.items.filter((it) => it.kind === "doc");
    const docFiles = new Set(docs.map((it) => it.path.toLowerCase())).size;
    return {
        count: d.items.length,
        caps: d.items.length - docs.length,
        docFiles,
        pieces: docs.length,
        bytes: (st && st.size) || 0,
        space: d.space || "",
        taskId: d.taskId || "",
        taskName: d.taskName || "",
        spaceOk: spaceMatches(d),
    };
}

/** 清空文本缓存（图像缓存不受影响） */
export async function clearTextCache() {
    await removeFile(textCachePath());
    await removeFile(textVectorPath());
}

/**
 * 按目录统计文本索引里的条目：文档文件数、文档片段数、caption 数。
 *
 * 目录归属用"最长前缀"匹配：`E:/a` 与 `E:/a/b` 同时在列表里时，
 * 后者里的文件只能算给 b，否则外层目录的数字会虚高。
 * 只读清单不读向量，几百毫秒内就能返回，刷新目录表时可以随手调。
 * @param {string[]} dirs 目录列表
 * @returns {Promise<Map<string, {docs:Set<string>, pieces:number, caps:number}>>} 键是统一后的目录小写形式
 */
export async function textCountsByDir(dirs) {
    const man = await readTextManifest();
    // 长的目录先匹配，嵌套目录里的文件就算给内层，外层不会虚高
    const keys = [...new Set((dirs || []).map(dirKey))].sort((a, b) => b.length - a.length);
    const out = new Map(keys.map((k) => [k, { docs: new Set(), pieces: 0, caps: 0 }]));
    for (const it of man.items) {
        const p = dirKey(it.path);
        const hit = keys.find((k) => p.startsWith(k + "/"));
        if (!hit) continue;
        const rec = out.get(hit);
        if ((it.kind || "caption") === "doc") { rec.docs.add(p); rec.pieces++; }
        else rec.caps++;
    }
    return out;
}

// 按总字符数切块：一条长文本自己占一块，短的凑满再发。
// 返回下标分组，调用方按下标取原文，不必再复制一份数据。
function chunkIndices(count, lenOf, maxChars) {
    const out = [];
    let cur = [];
    let chars = 0;
    for (let i = 0; i < count; i++) {
        const len = lenOf(i);
        if (cur.length && (chars + len > maxChars || cur.length >= BATCH_MAX)) {
            out.push(cur);
            cur = [];
            chars = 0;
        }
        cur.push(i);
        chars += len;
    }
    if (cur.length) out.push(cur);
    return out;
}

/**
 * 收集文本并编码进文本缓存。两类来源：
 *   1) 图片同名的 .txt —— 作为该图的 caption（kind: "caption"）
 *   2) 目录里的纯文本文件 —— 按长度切片（kind: "doc"），一片一条向量
 * 按内容哈希判断是否重编码；文档以"整个文件"为单位，文件一改整组重编。
 * @param {string[]} dirs
 * @param {{onProgress?:Function, ragLen?:number}} opts
 * @returns {Promise<{encoded:number, caps:number, docFiles:number, pieces:number}>}
 */
export async function buildTextCache(dirs, opts = {}) {
    const { onProgress } = opts;
    const ragLen = Math.max(128, Math.floor(Number(opts.ragLen) || DEFAULT_RAG_LEN));
    // 前缀在这一刻定下来：整轮编码（可能几分钟）都用它，中途改选择也不会混进两份向量
    const info = getTaskInfo();
    const manRaw = await readTextManifest();
    // 索引空间（文档侧前缀）变了：旧向量虽然维度相同、但不在同一子空间，不能搬过来复用。
    // 只在检索系内部换查询写法（检索↔问答↔事实核查↔代码）时空间不变，已有向量原样保留。
    // RAG 长度变了，切片边界就全变，旧向量不能复用
    const man = spaceMatches(manRaw) && manRaw.ragLen === ragLen
        ? manRaw
        : { version: TEXT_VERSION, dim: 0, items: [], task: `${info.query}||${info.doc}`, space: info.doc, ragLen };

    // 1) 枚举：图片（找同名 caption）与纯文本文件
    const images = [];
    const docPaths = [];
    for (const dir of dirs) {
        const files = await listFilesRecursiveParallel(norm(dir));
        let perDir = 0;
        for (const f of files) {
            if (isImagePath(f)) { images.push(f); continue; }
            if (!isDocPath(f)) continue;
            if (++perDir <= DOC_MAX_FILES) docPaths.push(f);
            else if (perDir === DOC_MAX_FILES + 1) {
                pushLogSafe(`文本文件超过 ${DOC_MAX_FILES} 个，只索引前 ${DOC_MAX_FILES} 个：${dir}`);
            }
        }
    }
    // 与图片同名的 .txt 是 caption，不再当作文档重复编码
    const stems = new Set(images.map((p) => p.replace(/\.[^.\/\\]+$/, "").toLowerCase()));
    const realDocs = docPaths.filter(
        (p) => !(/\.txt$/i.test(p) && stems.has(p.slice(0, -4).toLowerCase())),
    );

    // 2) 读 caption（并发 16：每次都是一轮 IPC 往返，逐个 await 会把延迟叠起来）
    let checked = 0;
    const caps = await mapLimit(images, 16, async (img) => {
        const cap = img.replace(/\.[^.\/\\]+$/, CAPTION_EXT);
        const raw = await readTextFileSmart(cap);
        if (onProgress && (++checked % 50 === 0)) {
            onProgress({ phase: "text-scan", done: checked, total: images.length });
        }
        if (raw == null) return null;
        const text = String(raw).trim().slice(0, CAPTION_MAX_CHARS);
        if (!text) return null;
        return { path: img, kind: "caption", h: textHash(text), texts: [{ start: 0, len: text.length, text }] };
    });

    // 3) 读文本文件并切片（并发 8：文件比 caption 大得多，并发太高会挤占前端线程）
    let docDone = 0;
    const docUnits = await mapLimit(realDocs, 8, async (p) => {
        if (onProgress && (++docDone % 5 === 0)) {
            onProgress({ phase: "text-scan", done: docDone, total: realDocs.length });
        }
        try {
            const st = await getStats(p);
            if (!st || (st.size || 0) > DOC_MAX_BYTES) return null;
            const raw = await readTextFileSmart(p);
            if (raw == null) return null;
            const text = String(raw);
            if (!text.trim()) return null;
            const pieces = splitDoc(text, ragLen);
            if (!pieces.length) return null;
            return { path: p, kind: "doc", h: textHash(text), texts: pieces };
        } catch (e) {
            return null;
        }
    });

    // 4) 目标条目：先 caption 后文档，各自按路径与偏移排序 —— 顺序固定，idx 才稳定
    const units = [...caps.filter(Boolean), ...docUnits.filter(Boolean)];
    const targets = [];
    for (const u of units) {
        for (const t of u.texts) {
            targets.push({
                path: u.path, kind: u.kind, h: u.h, start: t.start, len: t.len, text: t.text,
                line: t.line || 1,
                // 只留一小段预览：检索结果要显示"命中在哪"，但整片文本不该进清单
                p: t.text.slice(0, 140),
            });
        }
    }
    targets.sort((a, b) => (a.path === b.path ? a.start - b.start : a.path.localeCompare(b.path)));

    // 5) 旧条目索引：路径 + 类型 + 偏移 定位同一条，内容哈希相同才能复用向量
    const oldIdx = new Map();
    for (const it of man.items) {
        oldIdx.set(`${String(it.path).toLowerCase()}|${it.kind || "caption"}|${it.start || 0}`, it);
    }
    const needOld = targets.some((t) => {
        const o = oldIdx.get(`${t.path.toLowerCase()}|${t.kind}|${t.start}`);
        return o && o.h === t.h;
    });
    let oldFlat = null;
    if (needOld && man.dim) {
        const buf = await readBinaryFile(textVectorPath());
        if (buf && buf.byteLength >= man.items.length * man.dim * 2) {
            oldFlat = unpackFlat(buf, man.items.length, man.dim);
        }
    }

    // 6) 分流：能复用的直接搬旧向量，其余重新编码
    const dimOld = man.dim || 0;
    const slots = new Array(targets.length).fill(null);
    const todo = [];
    targets.forEach((t, i) => {
        const o = oldIdx.get(`${t.path.toLowerCase()}|${t.kind}|${t.start}`);
        if (oldFlat && o && o.h === t.h && typeof o.idx === "number") {
            slots[i] = oldFlat.subarray(o.idx * dimOld, (o.idx + 1) * dimOld);
        } else {
            todo.push(i);
        }
    });

    // 按总字符数分批：一批塞太多会超上下文（-c 4096），太少又浪费往返
    const batches = chunkIndices(todo.length, (i) => targets[todo[i]].text.length, TEXT_CHUNK_CHARS)
        .map((g) => g.map((i) => todo[i]));

    let encoded = 0;
    for (const batch of batches) {
        // 文档侧前缀：caption 与正文共用 document 模板（模型卡对检索语料的约定），
        // 用整轮开始时定下的 info.doc，而不是"此刻的下拉框"
        const vecs = await embedTexts(batch.map((i) => info.doc + targets[i].text));
        for (let k = 0; k < batch.length; k++) {
            const v = vecs[k];
            if (!v || !v.length) continue;
            if (dimOld && v.length !== dimOld) continue;
            slots[batch[k]] = v;
            encoded++;
        }
        if (onProgress) onProgress({ phase: "text", done: encoded, total: todo.length });
    }

    const firstVec = slots.find((s) => s && s.length);
    const dim = dimOld || (firstVec ? firstVec.length : 0);
    const flat = new Float32Array(targets.length * dim);
    const items = [];
    let off = 0;
    for (let i = 0; i < targets.length; i++) {
        const v = slots[i];
        if (!v || !v.length) continue;          // 编码失败的条目直接丢掉，不留空洞
        flat.set(v, off);
        items.push({
            path: targets[i].path, kind: targets[i].kind, h: targets[i].h,
            start: targets[i].start, len: targets[i].len, p: targets[i].p,
            line: targets[i].line || 1, idx: items.length,
        });
        off += dim;
    }

    // 两个分支返回的统计口径一致，先算一次，免得改了一处忘了另一处
    const stats = {
        caps: caps.filter(Boolean).length,
        docFiles: docUnits.filter(Boolean).length,
        pieces: items.filter((it) => it.kind === "doc").length,
    };
    const nextManifest = {
        version: TEXT_VERSION, dim: items.length ? dim : 0, items, ragLen,
        task: `${info.query}||${info.doc}`, space: info.doc,
        taskId: info.taskId, taskName: info.taskName,
    };
    const sameVectorLayout = !encoded && items.length === man.items.length && dim === (man.dim || 0)
        && items.every((it, i) => {
            const old = man.items[i];
            return old && it.idx === old.idx && it.path === old.path && it.kind === (old.kind || "caption")
                && it.start === (old.start || 0) && it.h === old.h;
        });
    const sameManifest = sameVectorLayout && JSON.stringify(nextManifest) === JSON.stringify({
        ...man, version: TEXT_VERSION,
    });

    // 向量布局不变时保留 tvec；manifest 元数据变化则仍更新清单
    if (sameManifest) return { encoded: 0, ...stats };

    await createDirectory(cacheDir());
    if (!sameVectorLayout && items.length && dim) {
        const out = off === flat.length ? flat : flat.subarray(0, off);
        if (!(await writeBinaryFile(textVectorPath(), packVectors(out)))) {
            throw new Error("文本向量写入失败（磁盘空间或权限）");
        }
    } else if (!sameVectorLayout) {
        await removeFile(textVectorPath());
    }
    await writeJson(textCachePath(), nextManifest);
    return { encoded, ...stats };
}

/**
 * 载入文本向量索引，形状与 buildIndex() 的单个 group 一致，可直接喂给 rank()。
 * items 与 paths 一一对应，额外带 kind/start/len，用来把命中的片段还原成"哪个文件、哪一段"。
 *
 * 索引自带的字段：
 *   space        文档侧前缀 = 这份索引所处的空间
 *   queryPrefix  建这份索引时用的查询前缀（空间不一致时的兜底）
 *   taskId/taskName  给界面显示「按什么任务建的」
 *   taskMismatch 当前选择的文档侧前缀与索引不同——只用来提示，不拒绝检索：
 *                拒绝的话，用户切一下下拉框就得把整份文本向量重编一遍，代价太大。
 * @returns {Promise<object|null>}
 */
export async function loadTextVectors() {
    const man = await readTextManifest();
    const info = taskInfoFromSignature(man.task);
    const meta = {
        taskId: man.taskId || info.taskId,
        taskName: man.taskName || info.taskName,
        queryPrefix: info.query,
        space: man.space || info.doc,
        taskMismatch: !spaceMatches(man),
    };
    const n = man.items.length;
    const dim = man.dim || 0;
    if (!n || !dim) return null;
    const buf = await readBinaryFile(textVectorPath());
    if (!buf || buf.byteLength < n * dim * 2) return null;
    const flat = unpackFlat(buf, n, dim);
    return {
        paths: man.items.map((it) => it.path),
        items: man.items,
        flat,
        norms: normsOf(flat, n, dim),
        dim,
        count: n,
        ...meta,
    };
}
