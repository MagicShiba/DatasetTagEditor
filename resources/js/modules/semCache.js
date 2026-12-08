// semCache.js - 语义搜索的向量缓存
//
// 存储布局（都放在 {应用根}/cache/semantic/ 下，文本与图像完全同构）：
//   d_<hash>.vec    某个目录的图像向量，紧密排列的 float16，每维 2 字节
//   d_<hash>.json   与 .vec 对应的清单：文件路径、大小、修改时间、在 .vec 里的序号
//   t_<hash>.vec    同一个目录的文本向量（caption + 文档切片），同样紧密排列的 float16
//   t_<hash>.json   与 .vec 对应的清单；内容变了才重编码，可单独删除、单独清空
//
// hash 是目录路径的 FNV-1a，图像与文本用同一套，所以 d_x / t_x 天然成对。
// 都按目录拆文件的原因：删某个目录的缓存就是删它自己的两个文件，不用重排整份索引；
// 编码 A 目录时物理上只写 A 的文件，B 目录的缓存不可能被顺手覆盖或删掉。
//
// 图像与文本仍是两套文件：图像向量几乎不变（除非换模型/换预处理），
// 而 caption 与文档天天改，两者生命周期不同，必须能分别失效。
//
// 为什么文本也用二进制：768 维写成 JSON 数字文本约 15KB/条，一万条 caption 就是
// 150MB，光 JSON.parse 就要几秒；fp16 只要 1.5KB/条。

import {
    getStats, isImagePath, listFilesRecursiveParallel, createDirectory, readDirSafe,
    readBinaryFile, writeBinaryFile, appendBinaryFile, removeFile, readTextFileSmart,
} from "./api.js";
import { canonicalPath as norm, dirKey, mapLimit, appRoot } from "./utils.js";
import {
    preprocVersion, budgetFromVersion, getTokenBudget, docSpaceOf,
    getTaskInfo, taskInfoFromSignature,
    BATCH_MAX, getEncodeStats,
    embedImageBatch, embedPrepared, prepareImageItems, embedTexts,
} from "./semBackend.js";

const CAPTION_EXT = ".txt";         // 与主程序的 caption_ext 保持一致
// 文本缓存版本：7 = 每个目录一份 t_<hash>.json/.vec（与图像同构）。版本不符当作没编过。
const TEXT_VERSION = 7;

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

// 先写临时文件再替换，避免中途崩溃丢掉整份缓存。
// 图像 .vec 与文本 .vec 共用这一套，路径由调用方给。
async function writeBinaryAtomic(path, payload) {
    await createDirectory(cacheDir());
    const tmp = `${path}.tmp`;
    if (!(await writeBinaryFile(tmp, payload))) throw new Error("向量文件写入失败（磁盘空间或权限）");
    await removeFile(path);
    try {
        await Neutralino.filesystem.move(tmp, path);
    } catch (e) {
        // 某些实现不支持覆盖式移动，退化为直接写
        if (!(await writeBinaryFile(path, payload))) throw new Error("向量文件写入失败（磁盘空间或权限）");
        await removeFile(tmp);
    }
}

const writeVectorsAtomic = (hash, payload) => writeBinaryAtomic(vectorPath(hash), payload);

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
        // 文本缓存也是"一个目录一份"，顺手把它的占用一起报出来
        const ts = await getStats(textVectorPath(hash));
        out.push({
            hash,
            dir: man.dir,
            count: (man.items || []).length,
            dim: man.dim || 0,
            bytes: (vs && vs.size) || 0,
            textBytes: (ts && ts.size) || 0,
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

/** 删除某目录的缓存（图像与文本各一份清单 + 向量，共四个文件） */
export async function removeFolder(hash) {
    await removeFile(manifestPath(hash));
    await removeFile(vectorPath(hash));
    await removeFile(textManifestPath(hash));
    await removeFile(textVectorPath(hash));
}

/**
 * 读取某目录的缓存并载入内存。
 * vectors 是扁平 Float32Array（count × dim），比"一堆小数组"对后续点积更友好。
 * @param {string} hash 目录路径的 FNV-1a 缓存名
 * @param {{vectors?:boolean}} opts vectors=false 时只读清单、不碰 .vec。
 *        相似图查找的语义分组把点积交给后端了，前端只需要行号，不需要向量本体 ——
 *        一万张的 .vec 有 30MB，白读一遍纯属浪费。
 * @returns {Promise<{dir, dim, count, items, vectors:Float32Array, stale?:boolean, broken?:boolean}|null>}
 */
export async function loadFolder(hash, opts = {}) {
    const man = await readJson(manifestPath(hash));
    if (!man) return null;
    // 调用方要靠它把向量指回自己那份 .vec（后端分组时只收 hash + 行号）
    man.hash = hash;
    const budget = folderBudget(man);
    if (!manifestFresh(man)) {
        return { ...man, budget, vectors: new Float32Array(0), count: 0, stale: true };
    }
    const items = man.items || [];
    const dim = man.dim || 0;
    if (!items.length || !dim) return { ...man, budget, vectors: new Float32Array(0), count: 0 };
    if (opts.vectors === false) {
        return { ...man, budget, dim, count: items.length, vectors: new Float32Array(0) };
    }
    const vectors = await readVectors(hash, items, dim);
    if (!vectors) return { ...man, budget, vectors: new Float32Array(0), count: 0, broken: true };
    return { ...man, budget, dim, count: items.length, vectors };
}

// 编码过程中的异常只写控制台，不打断整批
const pushLogSafe = (msg) => console.log("[semcache]", msg);

/**
 * 并发取一批文件的状态。每张是一次 IPC 往返，逐个 await 时大目录会卡几十秒。
 * @param {string[]} paths
 * @param {{onProgress?:Function, phase?:string, step?:number}} opts
 * @returns {Promise<{items:Array<{path:string,size:number,mtime:number}>, failed:number}>}
 */
async function statFiles(paths, opts = {}) {
    const { onProgress, phase = "stat", step = 50 } = opts;
    let failed = 0;
    let done = 0;
    const rows = await mapLimit(paths, STAT_CONCURRENCY, async (path) => {
        const st = await getStats(path);
        if (!st) failed++;
        if (onProgress && (++done % step === 0)) onProgress({ phase, done, total: paths.length });
        return st ? { path, size: st.size, mtime: st.modified } : null;
    });
    return { items: rows.filter(Boolean), failed };
}

/**
 * 分批编码一组图片，scanFolder 与 addImagesToCache 共用。
 *
 * 预处理（读图、缩放、JPEG、base64）是 CPU/IO，推理在 GPU：先把下一批的预处理排上，
 * 再 await 当前批推理，两边重叠跑。整批预处理失败（坏图）时逐张补一次。
 *
 * @param {Array<{path:string,size:number,mtime:number}>} list
 * @param {{budget:number, oldDim?:number, onProgress?:Function}} opts
 * @returns {Promise<{items:Array, vecs:Float32Array[], failed:number}>} items 与 vecs 一一对应
 */
async function encodeImageList(list, opts) {
    const { budget, oldDim = 0, onProgress } = opts;
    const items = [];
    const vecs = [];
    let failed = 0;
    let done = 0;
    if (!list.length) return { items, vecs, failed };

    const BATCH = BATCH_MAX;
    let pending = prepareImageItems(list.slice(0, BATCH).map((x) => x.path), budget);
    for (let i = 0; i < list.length; i += BATCH) {
        const chunk = list.slice(i, i + BATCH);
        let prepared = null;
        try {
            prepared = await pending;
        } catch (e) {
            pushLogSafe("预处理失败：" + (e && e.message));
        }

        // 立刻启动下一批预处理，让它在本次推理期间进行
        const next = list.slice(i + BATCH, i + 2 * BATCH);
        pending = next.length ? prepareImageItems(next.map((x) => x.path), budget).catch(() => null) : null;

        let vs = null;
        if (prepared) {
            try {
                vs = await embedPrepared(prepared);
            } catch (e) {
                pushLogSafe("整批推理失败：" + (e && e.message));
            }
        }
        if (!vs) {
            // 只有预处理整批失败才会走到这里（推理内部已二分容错），逐张补一次
            vs = [];
            for (const x of chunk) {
                try {
                    vs.push((await embedImageBatch([x.path]))[0]);
                } catch (e2) {
                    vs.push(null);
                }
            }
        }

        for (let k = 0; k < chunk.length; k++) {
            const v = vs[k];
            done++;
            if (!v || !v.length) failed++;                 // 坏图/被后端拒绝：跳过但记账
            else if (oldDim && v.length !== oldDim) { /* 维度不符（换过模型但没清缓存），丢弃 */ }
            else {
                items.push(chunk[k]);
                vecs.push(v);
            }
            if (onProgress) onProgress({ phase: "encode", done, total: list.length, path: chunk[k].path });
        }
    }
    return { items, vecs, failed };
}

/**
 * 读某个目录的图像向量；文件缺失或长度不足时返回 null（由调用方决定重编还是丢弃）。
 * @returns {Promise<Float32Array|null>}
 */
async function readVectors(hash, items, dim) {
    if (!items.length || !dim) return null;
    const buf = await readBinaryFile(vectorPath(hash));
    if (!buf || buf.byteLength < items.length * dim * 2) return null;
    return unpackFlat(buf, items.length, dim);
}

/**
 * 把一批指定图片补进某个目录的缓存，只编码清单里缺的那几张，不遍历目录。
 *
 * 给「相似图查找的语义模式」用：它的扫描范围往往只是某个大目录的一部分，
 * 为了补几张图去 scanFolder 整棵目录既慢、又可能为子目录再建一份重复缓存。
 * 这里只动同一个 d_<hash>.json/.vec，已有条目的向量原样保留。
 *
 * @param {string} dir 缓存所属目录（必须是该文件的祖先目录）
 * @param {string[]} paths 要确保有向量的图片路径
 * @param {{budget?:number, onProgress?:Function}} opts
 * @returns {Promise<{hash:string, encoded:number, total:number, failed:number}>}
 */
export async function addImagesToCache(dir, paths, opts = {}) {
    const { onProgress } = opts;
    const d = norm(dir);
    const hash = hashPath(d);
    const prevMan = await readJson(manifestPath(hash));
    // 目标预算：显式传入优先，否则沿用该目录已有档位（与 scanFolder 一致）
    const budget = Number(opts.budget) || folderBudget(prevMan);
    // 版本/预算不符时旧向量不可用，当作空清单重建（旧文件仍在，随后被覆盖）
    const fresh = manifestFresh(prevMan) && folderBudget(prevMan) === budget;
    const oldItems = fresh && Array.isArray(prevMan.items) ? prevMan.items : [];
    const oldDim = (fresh && prevMan.dim) || 0;

    const have = new Set(oldItems.map((it) => String(it.path).toLowerCase()));

    const todo = [];
    const seen = new Set();
    for (const p of paths || []) {
        const k = String(p).toLowerCase();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        if (!have.has(k)) todo.push(p);
    }
    if (!todo.length) return { hash, encoded: 0, total: oldItems.length, failed: 0 };

    // 取状态：清单要记 size/mtime，下次 scanFolder 才能判断"没变过"
    const stat = await statFiles(todo, { onProgress, phase: "stat", step: 25 });
    let failed = stat.failed;
    const add = stat.items;
    if (!add.length) return { hash, encoded: 0, total: oldItems.length, failed };

    // 旧向量：新增项要接在后面，必须先把旧文件读出来
    const oldFlat = await readVectors(hash, oldItems, oldDim);
    if (oldItems.length && oldDim && !oldFlat) {
        pushLogSafe("向量文件不可用，改为只写本次新增：" + d);
    }

    const enc = await encodeImageList(add, { budget, oldDim, onProgress });
    failed += enc.failed;
    const newItems = enc.items;
    const newVecs = enc.vecs;

    // 合并：旧条目在前（保持原顺序，.vec 里的行号才对得上），新增在后
    const dim = oldDim || (newVecs[0] ? newVecs[0].length : 0);
    const items = [];
    const flat = new Float32Array((oldItems.length + newItems.length) * dim);
    let off = 0;
    if (oldFlat) {
        for (let i = 0; i < oldItems.length; i++) {
            const it = oldItems[i];
            flat.set(oldFlat.subarray(i * dim, (i + 1) * dim), off);
            items.push({ path: it.path, size: it.size, mtime: it.mtime, idx: items.length });
            off += dim;
        }
    }
    // 旧向量文件读不出来时旧清单也一并丢掉：宁可让上层下一轮重编，也别留下错位的向量
    for (let i = 0; i < newItems.length; i++) {
        flat.set(newVecs[i], off);
        off += dim;
        items.push({ path: newItems[i].path, size: newItems[i].size, mtime: newItems[i].mtime, idx: items.length });
    }

    if (items.length && dim) {
        await writeVectorsAtomic(hash, packVectors(flat.subarray(0, off)));
    } else {
        await removeFile(vectorPath(hash));
    }
    await writeJson(manifestPath(hash), {
        version: preprocVersion(budget),
        budget,
        dim: items.length ? dim : 0,
        dir: d,
        updated: Date.now(),
        items,
    });
    return { hash, encoded: newItems.length, total: items.length, failed };
}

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
    const scan = await statFiles(files, { onProgress, phase: "scan" });
    let failed = scan.failed;
    const onDisk = new Map();
    for (const f of scan.items) onDisk.set(f.path.toLowerCase(), { ...f, used: false });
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
    const oldFlat = await readVectors(hash, oldItems, oldDim);
    if (keepIdx.length && !oldFlat) {
        // 向量文件缺失/损坏：想保留的也只能重编（keepIdx 清空后追加写自然不成立，会走全量写）
        pushLogSafe("向量文件不可用，改为全量重编：" + d);
        for (const i of keepIdx) {
            const o = oldItems[i];
            todo.unshift({ path: o.path, size: o.size, mtime: o.mtime });
        }
        keepIdx.length = 0;
    }

    // 6) 编码：预处理（CPU/IO）与推理（GPU）流水线化
    const enc = await encodeImageList(todo, { budget, oldDim, onProgress });
    failed += enc.failed;
    const newItems = enc.items;
    const newVecs = enc.vecs;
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
//
// 与图像缓存完全同构：一个目录一份 t_<hash>.json + t_<hash>.vec（hash 与图像那份相同）。
// 这不是为了"看起来整齐"，而是为了让失效范围等于写入范围：
//   · 编码 A 目录只写 A 的两个文件，B 目录的缓存物理上不可能被覆盖或删掉；
//   · 删某个目录的缓存就是删它自己的两个文件，不用重排整份清单、也不用搬向量；
//   · 文本（caption / 文档天天改）与图像（基本不变）各自失效，互不牵连。

const textManifestPath = (hash) => `${cacheDir()}/t_${hash}.json`;
const textVectorPath = (hash) => `${cacheDir()}/t_${hash}.vec`;

// 内容哈希：条目内容没变就复用旧向量。格式必须与已有清单一致，否则全部重编。
const textHash = (s) => fnv1a(s).toString(16);

// 一条目在清单里的定位键：同路径、同类型、同起点
const textItemKey = (it) => `${String(it.path).toLowerCase()}|${it.kind || "caption"}|${it.start || 0}`;

/** 读某个目录自己的文本清单；不存在或版本不符都返回 null（当作没编过） */
async function readTextManifestAt(hash) {
    const d = await readJson(textManifestPath(hash));
    return d && d.version === TEXT_VERSION ? d : null;
}

/** 列出所有目录级文本缓存（只读清单，不读向量；统计与载入都从这里出发） */
async function listTextManifests() {
    const out = [];
    for (const e of await readDirSafe(cacheDir())) {
        if (e.type !== "FILE" || !/^t_[0-9a-f]{8}\.json$/.test(e.entry)) continue;
        const hash = e.entry.slice(2, 10);
        const man = await readTextManifestAt(hash);
        if (man) out.push({ hash, man });
    }
    return out;
}

// 文档侧前缀与当前选择不在同一个空间时，旧向量不能复用，也不能拿新前缀去查
const spaceMatches = (man) => (man.space || "") === docSpaceOf();

/**
 * 文本缓存统计：跨所有目录级缓存汇总（只算当前索引空间里的那些）。
 * spaceOk=false 表示有目录的缓存是用别的文档前缀编的，重建之后才会换过来。
 */
export async function textCacheStats() {
    const all = await listTextManifests();
    const matched = all.filter((x) => spaceMatches(x.man));
    const use = matched.length ? matched : all;
    let bytes = 0;
    for (const { hash } of use) {
        const st = await getStats(textVectorPath(hash));
        if (st) bytes += st.size || 0;
    }
    // 嵌套目录可能在两份缓存里各有一份条目，统计时去重
    const items = [];
    const seen = new Set();
    for (const { man } of use) {
        for (const it of man.items) {
            const k = textItemKey(it);
            if (seen.has(k)) continue;
            seen.add(k);
            items.push(it);
        }
    }
    const docs = items.filter((it) => it.kind === "doc");
    const head = use[0] ? use[0].man : null;
    return {
        count: items.length,
        caps: items.length - docs.length,
        docFiles: new Set(docs.map((it) => String(it.path).toLowerCase())).size,
        pieces: docs.length,
        bytes,
        dirs: use.length,
        space: head ? head.space || "" : "",
        taskId: head ? head.taskId || "" : "",
        taskName: head ? head.taskName || "" : "",
        spaceOk: all.length > 0 && matched.length === all.length,
    };
}

/** 清空文本缓存（所有目录的 t_*；图像缓存不受影响） */
export async function clearTextCache() {
    for (const e of await readDirSafe(cacheDir())) {
        if (e.type !== "FILE" || !/^t_[0-9a-f]{8}\.(json|vec)$/.test(e.entry)) continue;
        await removeFile(`${cacheDir()}/${e.entry}`);
    }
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
 * 按目录统计文本索引里的条目：文档文件数、文档片段数、caption 数。
 *
 * 一个目录一份缓存，直接读各自的清单即可；嵌套目录（E:/a 与 E:/a/b 都注册了）时，
 * 外层文件里也包含内层文件，用"最长前缀"归属 + 去重，避免同一个文件被数两遍。
 * 只读清单不读向量，几百毫秒内就能返回，刷新目录表时可以随手调。
 * @param {string[]} dirs 目录列表
 * @returns {Promise<Map<string, {docs:Set<string>, pieces:number, caps:number}>>} 键是统一后的目录小写形式
 */
export async function textCountsByDir(dirs) {
    // 长的目录先匹配，嵌套目录里的文件就算给内层，外层不会虚高
    const keys = [...new Set((dirs || []).map(dirKey))].sort((a, b) => b.length - a.length);
    const out = new Map(keys.map((k) => [k, { docs: new Set(), pieces: 0, caps: 0 }]));
    const seen = new Set();
    for (const { man } of await listTextManifests()) {
        for (const it of man.items) {
            const p = dirKey(it.path);
            const hit = keys.find((k) => p === k || p.startsWith(k + "/"));
            if (!hit) continue;
            const id = textItemKey(it);
            if (seen.has(id)) continue;
            seen.add(id);
            const rec = out.get(hit);
            if ((it.kind || "caption") === "doc") { rec.docs.add(p); rec.pieces++; }
            else rec.caps++;
        }
    }
    return out;
}

/**
 * 收集文本并编码进文本缓存。两类来源：
 *   1) 图片同名的 .txt —— 作为该图的 caption（kind: "caption"）
 *   2) 目录里的纯文本文件 —— 按长度切片（kind: "doc"），一片一条向量
 *
 * **一个目录一份缓存**：这里只写 dirs 里列出的目录的 t_<hash>.*，
 * 别的目录的文件连读都不读 —— 切换目录再编码，永远动不到别人的缓存。
 * 内容哈希相同就复用旧向量；文档以"整个文件"为单位，文件一改整组重编。
 * @param {string[]} dirs
 * @param {{onProgress?:Function, ragLen?:number}} opts
 * @returns {Promise<{encoded:number}>} 本轮新编码的条目数（其余条目复用了旧向量）
 */
export async function buildTextCache(dirs, opts = {}) {
    const { onProgress } = opts;
    const ragLen = Math.max(128, Math.floor(Number(opts.ragLen) || DEFAULT_RAG_LEN));
    // 前缀在这一刻定下来：整轮编码（可能几分钟）都用它，中途改选择也不会混进两份向量
    const info = getTaskInfo();
    const list = [];
    const seenDir = new Set();
    for (const d of dirs || []) {
        const n = norm(d);
        const k = dirKey(n);
        if (seenDir.has(k)) continue;
        seenDir.add(k);
        list.push(n);
    }
    const agg = { encoded: 0 };
    if (!list.length) return agg;

    // 1) 枚举：逐目录列出候选文件；先把总数算出来，进度才有分母
    const scans = [];
    let scanTotal = 0;
    for (const d of list) {
        const files = await listFilesRecursiveParallel(d);
        const images = [];
        const docPaths = [];
        let perDir = 0;
        for (const f of files) {
            if (isImagePath(f)) { images.push(f); continue; }
            if (!isDocPath(f)) continue;
            if (++perDir <= DOC_MAX_FILES) docPaths.push(f);
            else if (perDir === DOC_MAX_FILES + 1) {
                pushLogSafe(`文本文件超过 ${DOC_MAX_FILES} 个，只索引前 ${DOC_MAX_FILES} 个：${d}`);
            }
        }
        // 与图片同名的 .txt 是 caption，不再当作文档重复编码
        const stems = new Set(images.map((p) => p.replace(/\.[^.\/\\]+$/, "").toLowerCase()));
        const realDocs = docPaths.filter(
            (p) => !(/\.txt$/i.test(p) && stems.has(p.slice(0, -4).toLowerCase())),
        );
        scans.push({ dir: d, hash: hashPath(d), images, realDocs, caps: [], docUnits: [] });
        scanTotal += images.length + realDocs.length;
    }

    // 2) 读文本：caption 并发 16（每次都是一轮 IPC 往返），文档并发 8（文件大，别挤占前端线程）
    let scanDone = 0;
    for (const s of scans) {
        const capBase = scanDone;
        let capDone = 0;
        s.caps = await mapLimit(s.images, 16, async (img) => {
            const cap = img.replace(/\.[^.\/\\]+$/, CAPTION_EXT);
            const raw = await readTextFileSmart(cap);
            if (onProgress && (++capDone % 50 === 0)) {
                onProgress({ phase: "text-scan", done: capBase + capDone, total: scanTotal });
            }
            if (raw == null) return null;
            const text = String(raw).trim().slice(0, CAPTION_MAX_CHARS);
            if (!text) return null;
            return { path: img, kind: "caption", h: textHash(text), texts: [{ start: 0, len: text.length, text }] };
        });
        const docBase = capBase + s.images.length;
        let docDone = 0;
        s.docUnits = await mapLimit(s.realDocs, 8, async (p) => {
            if (onProgress && (++docDone % 5 === 0)) {
                onProgress({ phase: "text-scan", done: docBase + docDone, total: scanTotal });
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
        scanDone = docBase + s.realDocs.length;
        if (scanDone > scanTotal) scanTotal = scanDone;   // 枚举到读之间目录有变化时别让进度倒退
    }

    // 3) 每个目录各自算目标条目：顺序固定（caption 在前、按路径与偏移排），idx 才稳定
    for (const s of scans) {
        const units = [...s.caps.filter(Boolean), ...s.docUnits.filter(Boolean)];
        s.targets = [];
        for (const u of units) {
            for (const t of u.texts) {
                s.targets.push({
                    path: u.path, kind: u.kind, h: u.h, start: t.start, len: t.len, text: t.text,
                    line: t.line || 1,
                    // 只留一小段预览：检索结果要显示"命中在哪"，但整片文本不该进清单
                    p: t.text.slice(0, 140),
                });
            }
        }
        s.targets.sort((a, b) => (a.path === b.path ? a.start - b.start : a.path.localeCompare(b.path)));

        // 每个目录只跟自己上一次的缓存比：空间或切片长度变了，旧向量直接作废
        s.old = await readTextManifestAt(s.hash);
        const reusable = !!s.old && s.old.space === info.doc && s.old.ragLen === ragLen;
        s.oldItems = reusable ? s.old.items : [];
        s.dimOld = reusable ? (s.old.dim || 0) : 0;
        s.oldFlat = null;
        s.slots = new Array(s.targets.length).fill(null);
        s.encoded = 0;
        s.todo = s.targets.map((_, i) => i);   // 下一步把能复用的旧向量挑出去
    }

    // 4) 读各目录旧的 .vec（真有可复用条目时才读），能复用的直接把向量搬过来
    for (const s of scans) {
        if (!s.dimOld || !s.oldItems.length) continue;
        const oldIdx = new Map(s.oldItems.map((it) => [textItemKey(it), it]));
        if (s.targets.some((t) => oldIdx.get(textItemKey(t))?.h === t.h)) {
            const buf = await readBinaryFile(textVectorPath(s.hash));
            if (buf && buf.byteLength >= s.oldItems.length * s.dimOld * 2) {
                s.oldFlat = unpackFlat(buf, s.oldItems.length, s.dimOld);
            }
        }
        s.todo = [];
        s.targets.forEach((t, i) => {
            const o = oldIdx.get(textItemKey(t));
            if (s.oldFlat && o && o.h === t.h) {
                s.slots[i] = s.oldFlat.subarray(o.idx * s.dimOld, (o.idx + 1) * s.dimOld);
            } else {
                s.todo.push(i);
            }
        });
    }

    // 5) 编码：按目录依次发，进度用全局计数，界面上不会每个目录都从 0 开始
    const encodeTotal = scans.reduce((n, s) => n + s.todo.length, 0);
    let encodeDone = 0;
    for (const s of scans) {
        if (!s.todo.length) continue;
        // 按总字符数分批：一批塞太多会超上下文（-c 4096），太少又浪费往返
        const batches = chunkIndices(s.todo.length, (i) => s.targets[s.todo[i]].text.length, TEXT_CHUNK_CHARS)
            .map((g) => g.map((i) => s.todo[i]));
        for (const batch of batches) {
            // 文档侧前缀：caption 与正文共用 document 模板（模型卡对检索语料的约定），
            // 用整轮开始时定下的 info.doc，而不是"此刻的下拉框"
            const vecs = await embedTexts(batch.map((i) => info.doc + s.targets[i].text));
            for (let k = 0; k < batch.length; k++) {
                const v = vecs[k];
                encodeDone++;
                if (!v || !v.length) continue;
                if (s.dimOld && v.length !== s.dimOld) continue;
                s.slots[batch[k]] = v;
                s.encoded++;
                agg.encoded++;
            }
            if (onProgress) onProgress({ phase: "text", done: encodeDone, total: encodeTotal });
        }
    }

    // 6) 逐目录落盘：写自己的 .vec 与清单，别的目录一概不动
    for (const s of scans) {
        const had = s.oldItems.length;

        const firstVec = s.slots.find((v) => v && v.length);
        const dim = s.dimOld || (firstVec ? firstVec.length : 0);
        const flat = new Float32Array(s.targets.length * dim);
        const items = [];
        let off = 0;
        for (let i = 0; i < s.targets.length; i++) {
            const v = s.slots[i];
            if (!v || !v.length) continue;                // 编码失败的条目直接丢掉，不留空洞
            flat.set(v, off);
            items.push({
                path: s.targets[i].path, kind: s.targets[i].kind, h: s.targets[i].h,
                start: s.targets[i].start, len: s.targets[i].len, p: s.targets[i].p,
                line: s.targets[i].line || 1, idx: items.length,
            });
            off += dim;
        }

        // 目录里没有可索引的文本了：缓存跟着删掉，别留一份空清单
        if (!items.length) {
            await removeFile(textVectorPath(s.hash));
            await removeFile(textManifestPath(s.hash));
            continue;
        }

        const nextManifest = {
            version: TEXT_VERSION, dir: s.dir, dim, items, ragLen,
            task: `${info.query}||${info.doc}`, space: info.doc,
            taskId: info.taskId, taskName: info.taskName,
        };
        // 条目全部复用旧向量时布局不变，就不重写 .vec；连任务信息都没变就什么都不写
        const sameVec = !s.encoded && items.length === had;
        const sameMeta = s.old && s.old.ragLen === ragLen && s.old.space === info.doc
            && s.old.task === nextManifest.task && s.old.taskId === info.taskId
            && s.old.taskName === info.taskName && s.old.dir === s.dir;
        if (sameVec && sameMeta) continue;

        if (!sameVec) await writeBinaryAtomic(textVectorPath(s.hash), packVectors(flat.subarray(0, off)));
        await writeJson(textManifestPath(s.hash), nextManifest);
    }
    return agg;
}

/**
 * 载入文本向量索引：把所有目录级缓存合并成一份，形状与 buildIndex() 的单个 group 一致，
 * 可直接喂给 rank()。items 与 paths 一一对应，额外带 kind/start/len，用来把命中的片段
 * 还原成"哪个文件、哪一段"。
 *
 * 合并时优先只取当前空间（文档侧前缀）的那几份；一份都不是当前空间的，
 * 就全取回来并置 taskMismatch —— 只用来提示，不拒绝检索。
 * 索引自带的字段：
 *   space        文档侧前缀 = 这份索引所处的空间
 *   queryPrefix  建这份索引时用的查询前缀（空间不一致时的兜底）
 *   taskId/taskName  给界面显示「按什么任务建的」
 * @returns {Promise<object|null>}
 */
export async function loadTextVectors() {
    const all = await listTextManifests();
    if (!all.length) return null;
    const cur = docSpaceOf();
    const matched = all.filter((x) => spaceMatches(x.man));
    const use = matched.length ? matched : all;

    // 先确定维度：换过模型时各份的维度会不一致，维度对不上的那份跳过
    let dim = 0;
    const parts = [];
    for (const { hash, man } of use) {
        const n = man.items.length;
        if (!n || !man.dim) continue;
        if (!dim) dim = man.dim;
        if (man.dim !== dim) continue;
        const buf = await readBinaryFile(textVectorPath(hash));
        if (!buf || buf.byteLength < n * dim * 2) continue;
        parts.push({ man, flat: unpackFlat(buf, n, dim) });
    }
    if (!parts.length || !dim) return null;

    // 合并：嵌套目录可能把同一个条目写进两份缓存，按路径+类型+起点去重
    const items = [];
    const paths = [];
    const seen = new Set();
    const flat = new Float32Array(parts.reduce((n, p) => n + p.man.items.length, 0) * dim);
    let off = 0;
    for (const p of parts) {
        for (let i = 0; i < p.man.items.length; i++) {
            const it = p.man.items[i];
            const k = textItemKey(it);
            if (seen.has(k)) continue;
            seen.add(k);
            flat.set(p.flat.subarray(i * dim, (i + 1) * dim), off);
            items.push({ ...it, idx: items.length });
            paths.push(it.path);
            off += dim;
        }
    }
    const count = items.length;
    if (!count) return null;
    const used = off === flat.length ? flat : flat.subarray(0, off);

    const head = use[0].man;
    const info = taskInfoFromSignature(head.task);
    return {
        paths,
        items,
        flat: used,
        norms: normsOf(used, count, dim),
        dim,
        count,
        taskId: head.taskId || info.taskId,
        taskName: head.taskName || info.taskName,
        queryPrefix: info.query,
        space: head.space || info.doc,
        taskMismatch: !matched.length,
    };
}
