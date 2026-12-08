// semSimilar.js - 相似图查找的「语义（Embedding）」模式
//
// 为什么需要另一种判定：
//   pHash / dHash / wHash 都是"整幅图缩略后比灰度走向"，裁掉一角、加个边框，
//   位串就可能大面积翻转，于是同一张图的裁剪版在哈希模式下根本对不上。
//   EmbeddingGemma 把整幅图压成一个 768 维语义向量，裁剪、重压缩、调色、
//   加水印都只是轻微扰动，余弦相似度通常仍在 0.95 以上 —— 用它找"同一张图的
//   不同版本"比哈希可靠得多，也更符合人眼判断。
//
// 向量缓存**完全复用「语义搜索」那一套**（cache/semantic/d_<hash>.json/.vec）：
//   · 目录已经编过 → 直接读，不重复编码；
//   · 目录只是被部分覆盖 → 只把缺的那几张补进最近的已有缓存（addImagesToCache），
//     不会为子目录另建一份重复缓存；
//   · 整个目录从没编过 → 才新建它自己的缓存，与在语义搜索里添加该目录等价。
//   所以两个功能共用的始终是同一份缓存，删/清都只需在语义搜索里做一次。
//
// 分组不在前端做：全对比较是 O(n²) 次 768 维点积，纯 JS 一万张要五十秒。这里只负责
// 枚举、复用/补齐缓存，然后把「哪份缓存、第几行」发给后端 simindex（semgroup.cpp），
// 由它用 AVX2 多线程算余弦并分组。
//
// 分组口径（后端实现，与原先的前端版一致）：只把余弦 ≥ 阈值（默认 0.92）的图归为一组，
// 而且**组内任意两张都必须过阈值**。并查集式的单链接会把 A~B、B~C 连成一团，可 A 和
// C 可能只有 0.85 —— 去重时这会误删。后端按相似度从高到低合并，每次合并都做全对校验，
// 最后按组内平均相似度降序返回，最确定的重复排在最前面。

import { readDirSafe, listFilesRecursiveParallel, isImagePath, getStats } from "./api.js";
import { canonicalPath, dirKey, isUnderKey } from "./utils.js";
import { cacheDir, listFolders, loadFolder, addImagesToCache } from "./semCache.js";
import { detectEnv, ensureServer, findVendor, serverAlive, setTokenBudget } from "./semBackend.js";
import { api } from "./simBackend.js";
import { t as tr } from "./i18n.js";

const F = (key) => tr(`similar.${key}`);

// 余弦阈值范围：0.75 以下不同图也会大量命中，去重没有意义；0.99 只留几乎同一张图
export const SEM_TH_MIN = 0.6;
export const SEM_TH_MAX = 0.99;
export const SEM_TH_DEFAULT = 0.92;

// 全对比较不在前端做了：n 张要算 n(n-1)/2 次 768 维点积，纯 JS 实测约 110 万对/秒，
// 一万张就是五十秒。后端 simindex 用 AVX2 + 多线程读同一份缓存，一万张 0.8 秒，
// 所以这里不再需要"超过 N 张就拒绝"的保护，规模由进度条和"取消"来兜。
// 相似对上限仍在后端（阈值调低时可能爆炸），超了会在结果里标 truncated。

const joinPath = (dir, name) => canonicalPath(`${dir}/${name}`);

// 系统目录永远不进（与后端 Walker 的判断一致）：回收站里的图不该被当成重复项
const ALWAYS_SKIP = new Set(["$recycle.bin", "system volume information"]);
const inSystemDir = (key) => key.split("/").some((seg) => ALWAYS_SKIP.has(seg));

/**
 * 用语义搜索保存的 token 预算：同一份缓存必须落在同一个向量空间，
 * 否则新编的目录会因版本指纹不同而和已有缓存对不上。没保存过就用默认档。
 */
async function restoreTokenBudget() {
    try {
        const raw = await Neutralino.filesystem.readFile(`${cacheDir()}/settings.json`);
        const d = raw ? JSON.parse(raw) : {};
        if (Number.isFinite(d.budget)) setTokenBudget(d.budget);
    } catch (e) { /* 没有设置文件就用默认档 */ }
}

// ---------------------------------------------------------------- 后端（llama-server）

let envPromise = null;

/** 探测环境；失败原因翻译成简短说明，供结果区直接显示 */
async function envOrThrow() {
    if (!envPromise) envPromise = detectEnv().catch((e) => { envPromise = null; throw e; });
    const env = await envPromise;
    if (env.ok) return env;
    const reasons = {
        no_lms: F("sem_no_lms"),
        no_backend: F("sem_no_backend"),
        no_model: F("sem_no_model"),
        no_mmproj: F("sem_no_mmproj"),
    };
    throw new Error(reasons[env.reason] || F("sem_env_not_ready"));
}

/**
 * 确保图像编码后端在跑。环境探测过一次就缓存（找目录比找进程慢），
 * 但后端进程本身每次都要确认 —— 被别的窗口收掉后要能重新拉起。
 */
async function ensureSemanticReady() {
    const env = await envOrThrow();
    if (serverAlive()) return true;
    const backend = env.backends[0];
    const model = env.models.find((m) => m.mmproj);
    try {
        await ensureServer({ backend, vendor: await findVendor(env.lmsDir, backend), model });
    } catch (e) {
        // CUDA 起不来（运行库缺失 / 显存被占）时退到 CPU：慢很多，但功能还能用
        const cpu = (env.backends || []).find((b) => !b.cuda);
        if (!backend.cuda || !cpu) throw e;
        await ensureServer({ backend: cpu, vendor: "", model });
    }
    return true;
}

// ---------------------------------------------------------------- 目录与缓存

/**
 * 枚举一个扫描根下的图片：等价于后端的 walk（本级 / 子目录）。
 * 返回 canonical 路径集合；目录读不到就当空目录。「排除」由调用方统一处理。
 *
 * 注意「扫描本级」关掉、但「扫描子目录」开着时，递归枚举里也包含直接躺在
 * 根目录下的文件，必须按父目录再筛一次，否则会和后端行为不一致。
 */
async function collectRootFiles(root) {
    const base = canonicalPath(root.path);
    const out = new Set();
    const add = (p) => {
        if (isImagePath(p) && !inSystemDir(p.toLowerCase())) out.add(p);
    };
    // 只扫本级：递归会白读整棵子树；两项都关就什么都不扫
    if (root.scanChildren === false) {
        if (root.scanLevel === false) return out;
        for (const e of await readDirSafe(base)) if (e.type === "FILE") add(joinPath(base, e.entry));
        return out;
    }
    for (const f of await listFilesRecursiveParallel(base)) {
        const p = canonicalPath(f);
        // 递归结果里也含根目录下的文件：「扫描本级」关掉时要把它们剔除
        if (root.scanLevel === false && p.slice(0, p.lastIndexOf("/")) === base) continue;
        add(p);
    }
    return out;
}

/** 缓存目录里已经覆盖到本次扫描范围的（祖先 / 后代都算，后代也能提供部分向量） */
function relevantFolders(folders, rootKeys) {
    return folders.filter((f) => {
        const fd = dirKey(f.dir);
        return rootKeys.some((k) => isUnderKey(k, fd) || isUnderKey(fd, k));
    });
}

/** 把一张图归到"最近的已有缓存目录"；没有就落到它所属的扫描根（新建缓存） */
function storageDirOf(fileKey, folders, roots) {
    let best = null;        // 最长的那个祖先缓存目录
    for (const f of folders) {
        const d = dirKey(f.dir);
        if (isUnderKey(fileKey, d) && (!best || d.length > best.key.length)) best = { key: d, folder: f };
    }
    if (best) return best.folder;
    // 没有现成缓存：用最深的那层扫描根（缓存文件名按它算，不会多建无关目录）
    let bestRoot = null;
    let bestLen = -1;
    for (const r of roots) {
        const k = dirKey(r.path);
        if (!isUnderKey(fileKey, k)) continue;
        if (k.length > bestLen) { bestLen = k.length; bestRoot = r; }
    }
    return bestRoot ? { dir: bestRoot.path, hash: "", budget: 0, count: 0, dim: 0 } : null;
}

/**
 * 把一份已载入的目录缓存里、本次扫描需要的向量搬进 vecByKey（已有的不覆盖）。
 * 缓存失效、或维度与已有向量不一致（换过模型）时整份跳过。
 *
 * 除了向量本身，还记下它来自哪份缓存、第几行 —— 分组交给后端算时，
 * 前端只把这个 (hash, row) 发过去，后端直接读同一份 .vec，不用传几十 MB 的浮点。
 *
 * @returns {number} 生效后的维度（0 表示还没有可用缓存）
 */
function absorbFolder(data, dim, needed, vecByKey) {
    if (!data || data.stale || data.broken || !data.dim || !data.count) return dim;
    if (dim && data.dim !== dim) return dim;
    const items = data.items || [];
    const rowDim = data.dim;
    const before = vecByKey.size;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const k = String(it.path).toLowerCase();
        if (!needed.has(k) || vecByKey.has(k)) continue;
        const row = Number.isInteger(it.idx) && it.idx >= 0 && it.idx < items.length ? it.idx : i;
        vecByKey.set(k, {
            size: it.size || 0,
            mtime: it.mtime || 0,
            dim: rowDim,
            hash: data.hash,
            row,
        });
    }
    // 一份缓存里没有一个本次要的文件时，不该拿它的维度当比较基准
    return vecByKey.size > before ? (dim || rowDim) : dim;
}

// ---------------------------------------------------------------- 后端分组

// 后端算全对相似度 + 分组。请求期间轮询进度，用户取消时同步通知后端停下。
//
// 后端只收「哪份缓存、第几行」，向量由它自己读 cache/semantic/d_<hash>.vec ——
// 所以这里不必把几十 MB 的浮点发过去，前端也不再需要常驻一份扁平向量。
async function runGrouping({ picks, dim, threshold, report, cancelled }) {
    let polling = true;
    let notified = false;
    // 进度轮询：后端最慢也就几秒，200ms 一次足够让进度条动起来，
    // 又不至于和真正的计算抢主线程（分组已经不在主线程了）
    const poll = (async () => {
        while (polling) {
            await new Promise((r) => setTimeout(r, 200));
            if (!polling) break;
            if (!notified && cancelled()) {
                notified = true;
                api("/semgroup/cancel", { method: "POST" }).catch(() => {});
            }
            try {
                const p = await api("/semgroup/progress");
                if (!polling) break;
                if (p.running && p.total) {
                    report({ pct: 0.82 + 0.15 * Math.min(1, p.done / p.total), text: F("sem_grouping") });
                }
            } catch (e) { /* 进度拉不到不影响主请求 */ }
        }
    })();
    try {
        const r = await api("/semgroup", {
            method: "POST",
            body: { cacheDir: cacheDir(), dim, threshold, picks },
        });
        return {
            groups: r.groups || [],
            truncated: !!r.truncated,
            cancelled: !!r.cancelled,
            ms: (r.matchMs || 0) + (r.groupMs || 0),
        };
    } finally {
        polling = false;
        await poll;
    }
}

// ---------------------------------------------------------------- 主流程

// 取消信号：编码不能像分组那样每行检查一次，只能借 onProgress 抛出去中断整批
const CANCELLED = Symbol("cancelled");

/**
 * 按语义相似度查找重复/相似图。
 *
 * @param {Array<{path:string, protected?:boolean, main?:boolean, scanLevel?:boolean,
 *                scanChildren?:boolean, uniqueOnly?:boolean, excludes?:string[]}>} roots
 * @param {{threshold:number, excludes?:string[], onProgress?:Function,
 *          cancelled?:Function}} opts
 *        excludes 是"整棵目录排除"的列表（目录状态为「排除」的行）
 * @returns {Promise<{groups:Array, stats:object, cancelled?:boolean}>}
 */
export async function findSemanticGroups(roots, opts = {}) {
    const { threshold, excludes = [], cancelled = () => false } = opts;
    const report = opts.onProgress || (() => {});
    const stats = { files: 0, indexed: 0, cached: 0, encoded: 0, failed: 0, folders: 0, dim: 0 };
    const done = (extra = {}) => ({ groups: [], stats: { ...stats, ...extra }, cancelled: true });

    // 1) 枚举：按每个根自己的"本级 / 子目录"规则，合并嵌套根
    const rootKeys = roots.map((r) => dirKey(r.path));
    const excludedKeys = excludes.map(dirKey);
    const needed = new Map();        // 文件 key -> { path, root }
    report({ pct: 0.01, text: F("sem_collecting") });

    for (let i = 0; i < roots.length; i++) {
        if (cancelled()) return done();
        const r = roots[i];
        const base = rootKeys[i];
        const ownExcludes = (r.excludes || []).map(dirKey);
        const files = await collectRootFiles(r);
        for (const f of files) {
            const k = f.toLowerCase();
            // 整目录排除（状态为「排除」的行）对任何根都生效，与后端一致
            if (excludedKeys.some((e) => isUnderKey(k, e))) continue;
            if (ownExcludes.some((e) => isUnderKey(k, e))) continue;
            const prev = needed.get(k);
            if (!prev) { needed.set(k, { path: f, root: i }); continue; }
            // 嵌套根：保留更具体的那个；同长度时优先受保护（保护信息更"重"）
            const lp = rootKeys[prev.root].length;
            if (base.length > lp || (base.length === lp && r.protected && !roots[prev.root].protected)) {
                needed.set(k, { path: f, root: i });
            }
        }
        report({ pct: 0.01 + 0.05 * ((i + 1) / roots.length), text: F("sem_collecting") });
    }
    stats.files = needed.size;

    // 2) 读已有缓存：只要与扫描范围有交集的目录，别的目录连向量文件都不读
    const folders = (await listFolders()).filter((f) => !f.stale && f.count > 0 && f.dim > 0);
    const relevant = relevantFolders(folders, rootKeys);
    stats.folders = relevant.length;
    report({ pct: 0.07, text: F("sem_loading") });

    const vecByKey = new Map();      // 文件 key -> { size, mtime, dim, hash, row }（不存向量本体）
    let dim = 0;
    for (const f of relevant) {
        if (cancelled()) return done();
        dim = absorbFolder(await loadFolder(f.hash, { vectors: false }).catch(() => null), dim, needed, vecByKey);
    }
    stats.cached = vecByKey.size;

    // 3) 补齐缺的向量：只编这几张，并且写进"最近的已有缓存"，不新建重复目录
    const missing = [...needed.keys()].filter((k) => !vecByKey.has(k));
    if (missing.length) {
        report({ pct: 0.12, text: F("sem_backend_wait") });
        await restoreTokenBudget();      // 新编码沿用语义搜索选定的档位
        await ensureSemanticReady();
        if (cancelled()) return done();

        const plan = new Map();      // 缓存目录 key -> { dir, paths, budget, count }
        for (const k of missing) {
            const target = storageDirOf(k, relevant, roots);
            if (!target) continue;
            const dk = dirKey(target.dir);
            if (!plan.has(dk)) plan.set(dk, { dir: target.dir, paths: [], budget: target.budget || 0 });
            plan.get(dk).paths.push(needed.get(k).path);
        }

        const totalMissing = [...plan.values()].reduce((n, p) => n + p.paths.length, 0);
        let encodedDone = 0;
        for (const job of plan.values()) {
            if (cancelled()) return done({ encoded: stats.encoded });
            const base = encodedDone;
            let res;
            try {
                res = await addImagesToCache(job.dir, job.paths, {
                    budget: job.budget || undefined,
                    onProgress: (p) => {
                        if (cancelled()) throw CANCELLED;
                        if (p.phase !== "encode") return;
                        const frac = totalMissing ? (base + p.done) / totalMissing : 0;
                        report({
                            pct: 0.12 + 0.68 * frac,
                            text: F("sem_encoding").replace("{done}", String(base + p.done)).replace("{total}", String(totalMissing)),
                            cur: p.path || "",
                        });
                    },
                });
            } catch (e) {
                // 取消：这一批还没落盘，旧缓存不受影响，直接结束
                if (e === CANCELLED) return done({ encoded: stats.encoded });
                // 一个目录补失败不该拖垮整次扫描：已编好的照常参与分组
                stats.failed += job.paths.length;
                encodedDone += job.paths.length;
                console.warn("[semSimilar] 补向量失败", job.dir, e);
                continue;
            }
            stats.failed += res.failed || 0;
            encodedDone += job.paths.length;
            stats.encoded += res.encoded || 0;

            // 重新读一遍这份缓存，把新编好的那几行（hash + 行号）并进索引
            dim = absorbFolder(await loadFolder(res.hash, { vectors: false }).catch(() => null), dim, needed, vecByKey);
        }
    }

    // 4) 组装请求：把「哪份缓存、第几行」按 keys 顺序切成若干段。
    //    同一份缓存被别的缓存打断时会再起一段 —— 后端按顺序拼接，
    //    返回的成员下标因此正好等于 keys 的下标，不需要额外的映射表。
    const keys = [...needed.keys()].filter((k) => {
        const v = vecByKey.get(k);
        return v && v.dim === dim;
    });
    stats.indexed = keys.length;
    if (keys.length < 2 || !dim) {
        return { groups: [], stats, cancelled: false };
    }

    const picks = [];
    let cur = null;
    for (const k of keys) {
        const v = vecByKey.get(k);
        if (!cur || cur.hash !== v.hash) {
            cur = { hash: v.hash, rows: [] };
            picks.push(cur);
        }
        cur.rows.push(v.row);
    }
    stats.dim = dim;

    // 5) 全对比较 + 分组交给后端：AVX2 多线程读同一份缓存，一万张不到 1 秒
    report({ pct: 0.82, text: F("sem_grouping") });
    const res = await runGrouping({ picks, dim, threshold, report, cancelled });
    if (res.cancelled) return done();
    stats.backendMs = res.ms || 0;

    const groups = [];
    for (const g of res.groups) {
        const members = [];
        for (const i of g.members) {
            const k = keys[i];
            if (!k) continue;
            const v = vecByKey.get(k);
            members.push({ path: needed.get(k).path, root: needed.get(k).root, size: v.size, mtime: v.mtime });
        }
        if (members.length >= 2) {
            groups.push({ sim: g.avg, minSim: g.min, maxSim: g.max, members });
        }
    }
    return { groups, stats, truncated: !!res.truncated, cancelled: false };
}

// ---------------------------------------------------------------- 删除

/**
 * 把文件移到系统回收站。
 * 语义模式的分组是前端算出来的，后端 simindex 的 /delete 不认识这些 id，
 * 所以这里直接调用 Neutralino 的回收站接口；调用方负责只传可删项。
 * @param {string[]} paths
 * @returns {Promise<{deleted:number, freedBytes:number, items:Array}>}
 */
export async function trashSemanticFiles(paths) {
    const items = [];
    let deleted = 0;
    let freedBytes = 0;
    for (const p of paths) {
        try {
            const st = await getStats(p).catch(() => null);
            await Neutralino.os.trashItem(p);
            deleted++;
            if (st && st.size) freedBytes += st.size;
            items.push({ path: p, ok: true });
        } catch (e) {
            items.push({ path: p, ok: false, error: String((e && e.message) || e) });
        }
    }
    return { deleted, freedBytes, items };
}
