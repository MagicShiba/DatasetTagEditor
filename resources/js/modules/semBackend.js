// semBackend.js - 语义搜索后端：探测 LM Studio 的 llama.cpp 运行时，并管理 llama-server 进程
//
// 职责边界：
//   1. 探测（只读）：定位 LMS 安装目录、可用的 llama.cpp 后端、embeddinggemma 模型与 mmproj
//   2. 进程：按需拉起 llama-server，暴露 /embeddings 调用
//   3. 缓存与界面状态不在这里（见 semCache.js / semanticSearch.js）
//
// 为什么不直接用 LM Studio 的 127.0.0.1:1234：
//   LM Studio 的 /v1/embeddings 只接受字符串输入，传图像会被静默丢弃；请求非 embedding
//   模型时还会静默回退到当前已加载的 embedding 模型。原生 llama-server 的 /embeddings
//   才接受 multimodal_data，这是图像通道的唯一入口。

import { pathExists, readDirSafe } from "./api.js";
import { canonicalPath as norm, mapLimit, sleep, errText } from "./utils.js";
import { t as tr } from "./i18n.js";
import { readRecord, writeRecord, clearRecord, pidName, listenerPid, listeners, killPid, killRecordedServer } from "./semServerRecord.js";

const PORT_BASE = 47900;          // 端口从这里开始试，避开 simindex(47600) 与 LMS(1234)
const PORT_SPAN = 12;             // 端口段长度（pickPort 也试这么多个）；扫残留实例时只认这一段
const HEALTH_WAIT_MS = 45000;     // 等后端就绪的上限，CUDA 版首次加载模型要十几秒，冷启动更久
const CONTEXT = 4096;             // 上下文长度，够一批 16 张 × ~130 token
const PATCH = 16;                 // 视觉 patch 边长
const POOL = 3;                   // patch 池化倍数 → 每个软 token 覆盖 48px
const BATCH_MAX = 16;             // 单次请求最多几张：实测 32ms/张且与批量无关，16 张能把往返开销压下去
const ENCODE_CONCURRENCY = 4;     // 预处理并发数：解码 4MP 图要 70ms，并发才能喂饱 GPU；4 张约占 64MB 内存
const JPEG_QUALITY = 0.92;

// 预处理版本：一旦改动（尺寸规则 / JPEG 质量 / 采样方式 / 读取通道 / token 预算），已有缓存全部作废。
// r2：改为「解码时直接缩到目标尺寸」，重采样路径与 r1 不同，向量不可混用。
// 预算档位写进指纹里：换档位等于换了一套向量，旧缓存必须重建，不能混着用。
const DEFAULT_BUDGET = 140;
export function preprocVersion(budget = tokenBudget) { return `gemma2-${budget}t-48px-q92-r2`; }

/**
 * 从版本指纹反推 token 预算。
 * 这样老缓存（只有 version 串、没有独立 budget 字段）也能认出自己的档位，
 * 不需要迁移文件，更不会因为"缺少字段"被误判成 140 而混编。
 */
export function budgetFromVersion(version) {
    const m = /^gemma2-(\d+)t-/.exec(String(version || ""));
    if (!m) return 0;
    const n = Number(m[1]);
    return TOKEN_BUDGETS.includes(n) ? n : 0;
}

// 视觉 token 预算档位（模型卡允许 70~1120）。每张图分到的 token 越多，细节保留越多，
// 但编码时间近似线性增长：实测 70/140/280/560 ≈ 28/40/79/185 ms/张。
// 140 是性价比拐点（升到 280 只多 ~2% 的排序余量，耗时翻倍）；280 以上只对极少数场景有意义。
export const TOKEN_BUDGETS = [70, 140, 280, 560, 1120];
let tokenBudget = DEFAULT_BUDGET;
export function getTokenBudget() { return tokenBudget; }
export function setTokenBudget(n) {
    const v = Number(n);
    tokenBudget = TOKEN_BUDGETS.includes(v) ? v : DEFAULT_BUDGET;
    return tokenBudget;
}

// 文本侧的任务前缀：模型卡要求按任务切换前缀（图像、音视频不加）。
// 实测检索前缀让文本互检 top1 从 16/21 提到 21/21、最小余量从 -0.13 提到 +0.04。
//
// 官方 EmbeddingGemma 2 模型卡（Task Instruction Prefixes 表）一共 7 类，两个族：
//
//   非对称（查询端一套、文档端一套），4 类，文档端结构完全相同：
//     SearchQuery           task: search result | query:       ←→ title: {title} | text: {content}
//     QuestionAnswering     task: question answering | query:  ←→ title: {title} | text: {passage}
//     FactChecking          task: fact checking | query:       ←→ title: {title} | text: {evidence}
//     CodeRetrieval         task: code retrieval | query:      ←→ title: {title} | text: {code}
//   文档端只是 text: 里放的东西不同，前缀字符串一模一样 —— 所以这 4 类**共用同一个
//   索引空间**：换查询写法只需要重编查询，已建好的文档向量照样能用。
//
//   对称（两侧同一条前缀），3 类，没有文档端模板：
//     Classification        task: classification | query:
//     Clustering            task: clustering | query:
//     SentenceSimilarity    task: sentence similarity | query:
//
// 模型卡里的其余 prompt 名都并入这 7 类（同一个前缀，只是 MTEB 任务名不同）：
//   Retrieval / Retrieval-query / SearchQuery / Reranking / BitextMining → search result
//   MultilabelClassification → classification
//   STS / PairClassification / SentenceSimilarity / Summarization → sentence similarity
//   InstructionRetrieval → code retrieval
//
// 混用前缀不会报错，但会让分数整体偏低、排序互相干扰。所以前缀是"索引的身份证"：
// 文本清单记着建它时的文档前缀，同一空间里可以自由换查询写法，换族才需要重建。
//
// 改这里的前缀等于换了文本向量，必须同时 bump semCache 里的 TEXT_VERSION（或让空间指纹失配）。
const DOC_TEMPLATE = "title: none | text: ";

/** 任务分组：界面按它做 optgroup，也让"共用文档向量"这件事在 UI 上一眼可见 */
export const TASK_FAMILIES = [
    { id: "retrieval", labelKey: "task_family_retrieval" },
    { id: "symmetric", labelKey: "task_family_symmetric" },
];

/** 任务分组的显示名（分组说明文案跟着界面语言走） */
export const familyLabelOf = (id) => tr(`semantic.${(TASK_FAMILIES.find((f) => f.id === id) || TASK_FAMILIES[0]).labelKey}`);

export const TEXT_TASKS = [
    {
        id: "search",
        labelKey: "task_search_label",
        shortKey: "task_search_short",
        family: "retrieval",
        hintKey: "task_search_hint",
        query: "task: search result | query: ",
        doc: DOC_TEMPLATE,
    },
    {
        id: "qa",
        labelKey: "task_qa_label",
        shortKey: "task_qa_short",
        family: "retrieval",
        hintKey: "task_qa_hint",
        query: "task: question answering | query: ",
        doc: DOC_TEMPLATE,
    },
    {
        id: "factcheck",
        labelKey: "task_factcheck_label",
        shortKey: "task_factcheck_short",
        family: "retrieval",
        hintKey: "task_factcheck_hint",
        query: "task: fact checking | query: ",
        doc: DOC_TEMPLATE,
    },
    {
        id: "code",
        labelKey: "task_code_label",
        shortKey: "task_code_short",
        family: "retrieval",
        hintKey: "task_code_hint",
        query: "task: code retrieval | query: ",
        doc: DOC_TEMPLATE,
    },
    {
        id: "similarity",
        labelKey: "task_similarity_label",
        shortKey: "task_similarity_short",
        family: "symmetric",
        hintKey: "task_similarity_hint",
        query: "task: sentence similarity | query: ",
        doc: "task: sentence similarity | query: ",
    },
    {
        id: "classification",
        labelKey: "task_classification_label",
        shortKey: "task_classification_short",
        family: "symmetric",
        hintKey: "task_classification_hint",
        query: "task: classification | query: ",
        doc: "task: classification | query: ",
    },
    {
        id: "clustering",
        labelKey: "task_clustering_label",
        shortKey: "task_clustering_short",
        family: "symmetric",
        hintKey: "task_clustering_hint",
        query: "task: clustering | query: ",
        doc: "task: clustering | query: ",
    },
];

let currentTaskId = "search";
let customTaskName = "";     // 非空时覆盖预设，模板按 "task: <名字> | query: " 生成

const taskById = (id) => TEXT_TASKS.find((t) => t.id === id) || TEXT_TASKS[0];

/** 设置文本任务类型；id 为 "custom" 时用 name 作为任务名 */
export function setTextTask(id, name) {
    if (id === "custom") {
        customTaskName = String(name || "").trim();
        currentTaskId = customTaskName ? "custom" : "search";
    } else {
        customTaskName = "";
        currentTaskId = TEXT_TASKS.some((t) => t.id === id) ? id : "search";
    }
    return getTextTaskId();
}

export function getTextTaskId() { return currentTaskId; }
export function getCustomTaskName() { return customTaskName; }

/**
 * 某个任务的两条前缀。
 * 这是全模块唯一的取前缀入口：调用点只声明"按哪个任务编码"，不再各自拼字符串，
 * 免得某处漏改就成了跨子空间比较（分数整体偏低，还查不出原因）。
 * @param {string} [id] 任务标识，缺省为当前选择；"custom" 用当前自定义任务名
 */
export function getTaskPrefixes(id = currentTaskId) {
    if (id === "custom") {
        const p = `task: ${customTaskName || "search result"} | query: `;
        return { query: p, doc: p };
    }
    const t = taskById(id);
    return { query: t.query, doc: t.doc };
}

/**
 * 索引空间 = 文档侧前缀。
 * 文档向量只由这一条前缀决定，所以「同空间」的任务可以共用一份索引：
 * 检索 / 问答 / 事实核查 / 代码检索 的文档端都是 title: none | text:，切换时只需换查询写法。
 */
export function docSpaceOf(taskId = currentTaskId) {
    return getTaskPrefixes(taskId).doc;
}

/**
 * 任务的展示名，给界面用。
 * @param {string} id 任务标识；自定义任务名放在 name 里（清单里读回来的老任务也能显示）
 * @param {string} [name] 自定义任务名
 * @param {boolean} [short] 取短名（"检索"/"聚类"…），给列表页脚、结果摘要这类窄位置用
 */
export function taskLabelOf(id, name, short = false) {
    if (id === "custom") {
        const n = name || customTaskName || tr("semantic.task_unnamed");
        return tr(short ? "semantic.task_custom_short" : "semantic.task_custom_long").replace("{n}", n);
    }
    const t = TEXT_TASKS.find((x) => x.id === id);
    if (!t) return "";
    return tr(`semantic.${short ? (t.shortKey || t.labelKey) : t.labelKey}`);
}

/** 任务的短描述与提示（下拉框、左栏提示文案用） */
export const taskShortOf = (id) => {
    const t = TEXT_TASKS.find((x) => x.id === id) || TEXT_TASKS[0];
    return tr(`semantic.${t.shortKey || t.labelKey}`);
};
export const taskHintOf = (id) => {
    const t = TEXT_TASKS.find((x) => x.id === id) || TEXT_TASKS[0];
    return tr(`semantic.${t.hintKey}`);
};

/** 当前生效的任务信息（编码文本时要连前缀一起记进清单，不能只记"当下选了啥"） */
export function getTaskInfo(id = currentTaskId) {
    const n = id === "custom" ? (customTaskName || "search result") : "";
    return { taskId: id, taskName: n, ...getTaskPrefixes(id) };
}

/**
 * 从清单里的前缀指纹（`query||doc`）还原任务信息。
 * 老清单只存了指纹、没有 taskId，靠它补出来 —— 为了一个字段就强制全量重建文本向量不值得。
 * 反查不到时 taskId 为空串，界面上退化成显示前缀原文，但编码仍严格按指纹来。
 * @param {string} sig
 * @returns {{taskId:string, taskName:string, query:string, doc:string}}
 */
export function taskInfoFromSignature(sig) {
    const s = String(sig || "");
    const cut = s.indexOf("||");
    if (cut < 0) return getTaskInfo("search");
    const query = s.slice(0, cut);
    const doc = s.slice(cut + 2);
    const hit = TEXT_TASKS.find((t) => t.query === query && t.doc === doc);
    if (hit) return { taskId: hit.id, taskName: "", query, doc };
    // 自定义任务：两侧同一条前缀，形如 "task: <名字> | query: "
    const m = /^task: (.+) \| query: $/.exec(query);
    if (query === doc && m) return { taskId: "custom", taskName: m[1], query, doc };
    return { taskId: "", taskName: "", query, doc };
}

/**
 * 文本缓存指纹：前缀一变，旧向量就不是同一个空间里的东西了，必须整份重建。
 * 用前缀原文而不是 id，是为了让"改了预设文案"也能自然失效。
 */
export function taskSignature() {
    const t = getTaskPrefixes();
    return `${t.query}||${t.doc}`;
}

/**
 * 查询文本，按当前任务的前缀编码。
 * 文本找图是跨模态检索，图像向量本身不带前缀，用检索前缀最贴 —— 见 retrievalQueryText()。
 */
export function retrievalQueryText(text) {
    return getTaskPrefixes("search").query + text;
}

// 耗时统计：预处理（读盘/解码/缩放/编码，纯 CPU+IPC）与推理（GPU）分开计。
// 这两者的比例就是瓶颈所在，比盯着任务管理器猜靠谱。
// 预处理内部再拆成四段：哪一段占大头，优化就该往哪投。
// 调用方按"前后差值"取分段耗时（见 semCache 的 scanFolder），所以这里只累计、不重置。
const perf = { prepareMs: 0, inferMs: 0, readMs: 0, decodeMs: 0, scaleMs: 0, jpegMs: 0 };
export function getEncodeStats() { return { ...perf }; }
export { BATCH_MAX };

let ctx = null;              // { port, marker, procId, pid, backend, model, adopted }
let ensurePromise = null;
let closing = false;

// 当前后端进程的状态。llama-server 把所有日志（包括启动失败原因）都写在 stderr，
// 不接出来就只剩"25 秒未就绪"这种没法排查的结论。
let curProcId = null;
let curProcPid = 0;
let curProcDead = false;
let curProcCode = null;
let curProcErr = "";
let eventsHooked = false;

// 日志只落控制台：失败原因已经随异常（tailErr）一起抛给界面，不需要再存一份环形缓冲。
const pushLog = (msg) => console.log("[sembackend]", msg);

// ---------------------------------------------------------------- 环境探测

// 用户主目录：Neutralino 的 getEnv 在 Windows 上返回 USERPROFILE
async function homeDir() {
    for (const key of ["USERPROFILE", "HOME"]) {
        try {
            const v = await Neutralino.os.getEnv(key);
            if (v) return norm(v);
        } catch (e) { /* 该平台没有这个变量 */ }
    }
    const p = (typeof NL_PATH !== "undefined" && NL_PATH) ? norm(NL_PATH) : "";
    return p;
}

// 版本号比较：从目录名里抓 x.y.z，用于给后端排序
function verOf(name) {
    const m = String(name).match(/(\d+\.\d+\.\d+)/);
    return m ? m[1].split(".").map(Number) : [0, 0, 0];
}
function cmpVer(a, b) {
    const x = verOf(a), y = verOf(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
}

// 读 LMS 主设置，拿模型下载目录（模型可能不在 ~/.lmstudio/models 下）
async function readModelRoot(lmsDir) {
    const file = `${lmsDir}/settings.json`;
    if (!(await pathExists(file))) return "";
    try {
        const raw = await Neutralino.filesystem.readFile(file);
        const cfg = JSON.parse(raw);
        return cfg && cfg.downloadsFolder ? norm(cfg.downloadsFolder) : "";
    } catch (e) {
        pushLog("读取 LMS settings.json 失败: " + errText(e));
        return "";
    }
}

// 列出可用的 llama-server 后端。CUDA 版优先（快 15~26 倍），avx2 作回退
async function findBackends(lmsDir) {
    const base = `${lmsDir}/extensions/backends`;
    const entries = await readDirSafe(base);
    const list = [];
    for (const e of entries) {
        if (e.type !== "DIRECTORY") continue;
        if (!/^llama\.cpp-/i.test(e.entry)) continue;
        const dir = `${base}/${e.entry}`;
        const exe = `${dir}/llama-server.exe`;
        if (!(await pathExists(exe))) continue;
        const m = e.entry.match(/cuda(\d+)/i);
        list.push({
            name: e.entry,
            dir,
            exe,
            cuda: !!m,
            cudaVersion: m ? Number(m[1]) : 0,
        });
    }
    // CUDA 优先，其次版本号高的在前
    list.sort((a, b) => {
        if (a.cuda !== b.cuda) return a.cuda ? -1 : 1;
        if (a.cuda && a.cudaVersion !== b.cudaVersion) return b.cudaVersion - a.cudaVersion;
        return cmpVer(b.name, a.name);
    });
    return list;
}

/**
 * CUDA 后端需要的 cudart/cublas 只在 vendor 目录里，必须进 PATH，否则进程以 0xC0000135 秒退。
 * 由调用方在 ensureServer 时传进来，这里只负责定位目录。
 */
export async function findVendor(lmsDir, backend) {
    if (!backend || !backend.cuda) return "";
    const base = `${lmsDir}/extensions/backends/vendor`;
    const want = `cuda${backend.cudaVersion}`;
    const dirs = (await readDirSafe(base)).filter((e) => e.type === "DIRECTORY").map((e) => e.entry);
    const hit = dirs.find((d) => d.toLowerCase().includes(want));
    return hit ? `${base}/${hit}` : "";
}

// 列目录并返回文件名，失败时就是个空目录
async function lsNames(dir) {
    return (await readDirSafe(dir)).filter((e) => e.type === "FILE").map((e) => e.entry);
}

// 在模型目录里找配套的 mmproj（视觉编码器）。没有它就只能处理文本
async function findMmproj(modelDir) {
    const names = await lsNames(modelDir);
    // mmproj 文件名形如 mmproj-embeddinggemma-2-Q8_0.gguf；F16 版本有激活溢出问题，不选
    const cands = names.filter((n) => /^mmproj.*\.gguf$/i.test(n) && !/f16/i.test(n));
    if (cands.length) return `${modelDir}/${cands[0]}`;
    const anyF16 = names.find((n) => /^mmproj.*\.gguf$/i.test(n));
    return anyF16 ? `${modelDir}/${anyF16}` : "";
}

// 用 lms ls --json 找 embedding 模型；失败时回退为遍历模型目录
async function findModels(lmsDir, modelRoot) {
    const lmsExe = `${lmsDir}/bin/lms.exe`;
    const out = [];

    if (await pathExists(lmsExe)) {
        try {
            const cmd = `"${lmsExe}" ls --json`;
            const res = await Neutralino.os.execCommand(cmd, { cwd: lmsDir });
            const arr = JSON.parse(res.stdOut || "[]");
            for (const m of arr) {
                if (m.type !== "embedding") continue;
                if (!m.path || !/\.gguf$/i.test(m.path)) continue;
                if (!/embeddinggemma/i.test(m.path + " " + (m.modelKey || ""))) continue;
                const rel = norm(m.path);
                // 有的 lms 版本返回绝对路径，直接拼接会拼出 "E:/models/E:/models/..." 这种错路径
                const abs = /^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith("//")
                    ? rel
                    : (modelRoot ? `${modelRoot}/${rel}` : rel);
                if (!(await pathExists(abs))) continue;
                const dir = abs.slice(0, abs.lastIndexOf("/"));
                out.push({
                    name: m.displayName || m.modelKey || abs,
                    text: abs,
                    mmproj: await findMmproj(dir),
                    sizeBytes: m.sizeBytes || 0,
                    arch: m.architecture || "",
                });
            }
        } catch (e) {
            pushLog("lms ls 失败，回退到目录遍历: " + errText(e));
        }
    }

    // 回退：直接扫模型根目录两层，找 embeddinggemma*.gguf
    if (!out.length && modelRoot) {
        for (const pub of await readDirSafe(modelRoot)) {
            if (pub.type !== "DIRECTORY") continue;
            const pubDir = `${modelRoot}/${pub.entry}`;
            for (const repo of await readDirSafe(pubDir)) {
                if (repo.type !== "DIRECTORY") continue;
                if (!/embeddinggemma/i.test(repo.entry)) continue;
                const repoDir = `${pubDir}/${repo.entry}`;
                const names = await lsNames(repoDir);
                const text = names.find((n) => /\.gguf$/i.test(n) && !/^mmproj/i.test(n));
                if (!text) continue;
                out.push({
                    name: `${pub.entry}/${repo.entry}`,
                    text: `${repoDir}/${text}`,
                    mmproj: await findMmproj(repoDir),
                    sizeBytes: 0,
                    arch: "",
                });
            }
        }
    }

    // 有视觉编码器的排前面（能处理图像才是目标）
    out.sort((a, b) => (b.mmproj ? 1 : 0) - (a.mmproj ? 1 : 0));
    return out;
}

/**
 * 探测运行环境。返回结构化的状态，供界面直接展示原因与下一步动作。
 * @returns {Promise<{ok:boolean, reason?:string, home:string, lmsDir:string, modelRoot:string,
 *                    backends:Array, models:Array}>}
 */
export async function detectEnv() {
    const home = await homeDir();
    const lmsDir = `${home}/.lmstudio`;
    const env = { ok: false, home, lmsDir, modelRoot: "", backends: [], models: [] };

    if (!(await pathExists(lmsDir))) {
        env.reason = "no_lms";
        return env;
    }

    env.modelRoot = await readModelRoot(lmsDir);
    env.backends = await findBackends(lmsDir);
    env.models = await findModels(lmsDir, env.modelRoot);

    if (!env.backends.length) env.reason = "no_backend";
    else if (!env.models.length) env.reason = "no_model";
    else if (!env.models.some((m) => m.mmproj)) env.reason = "no_mmproj";
    else env.ok = true;

    pushLog(`探测: 后端 ${env.backends.length} 个, 模型 ${env.models.length} 个, 模型根 ${env.modelRoot || "未配置"}`);
    return env;
}

// ---------------------------------------------------------------- 图像预处理
// 尺寸规则与 DigUp 一致：等比放大到填满 token 预算，每边向下取整到 48 的倍数。
// 同图永远得到同一尺寸，这是向量可比的前提；改动即作废缓存。
function targetSize(h, w, budget = tokenBudget) {
    const mp = budget * POOL * POOL;
    const f = Math.sqrt((mp * PATCH * PATCH) / (h * w));
    const side = POOL * PATCH;
    let th = Math.floor((f * h) / side) * side;
    let tw = Math.floor((f * w) / side) * side;
    const maxSide = Math.floor(mp / (POOL * POOL)) * side;
    if (th === 0) { th = side; tw = Math.min(Math.floor((w / h) * side), maxSide); }
    else if (tw === 0) { tw = side; th = Math.min(Math.floor((h / w) * side), maxSide); }
    return { w: Math.max(side, tw), h: Math.max(side, th) };
}

function mimeOf(path) {
    const ext = String(path).toLowerCase().match(/\.([a-z0-9]+)$/);
    const map = {
        jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
        bmp: "image/bmp", gif: "image/gif", avif: "image/avif", ico: "image/x-icon",
        tif: "image/tiff", tiff: "image/tiff",
    };
    return (ext && map[ext[1]]) || "image/jpeg";
}

// 路径 → 可直接 fetch 的 URL。由上层注入（semanticSearch.js 有挂载表），
// 没注入或该路径不在任何挂载点下时返回空串，走 IPC 兜底。
let urlResolver = null;
export function setImageUrlResolver(fn) { urlResolver = typeof fn === "function" ? fn : null; }

/**
 * 读到图像的二进制。
 * 优先走本地静态服务器的挂载 URL：浏览器直接从 HTTP 响应流拿字节，
 * 而 Neutralino 的 readBinaryFile 是「整个文件 base64 走 WebSocket + 逐字节
 * charCodeAt 循环」，一张 3MB 的图光这一步就要几十毫秒且全在主线程。
 * @returns {Promise<Blob>}
 */
async function readImageBlob(path) {
    const url = urlResolver ? urlResolver(path) : "";
    const type = mimeOf(path);      // 以扩展名为准：静态服务器给的 Content-Type 不一定靠谱
    if (url) {
        try {
            const res = await fetch(url, { cache: "no-store" });
            if (res.ok) {
                const blob = await res.blob();
                // slice 只换类型标签、不复制数据
                if (blob.size) return blob.type === type ? blob : blob.slice(0, blob.size, type);
            }
        } catch (e) {
            // 挂载被卸载或前缀失效：退回 IPC
        }
    }
    const buf = await Neutralino.filesystem.readBinaryFile(path);
    return new Blob([buf], { type });
}

function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => {
            const s = String(fr.result || "");
            resolve(s.slice(s.indexOf(",") + 1));
        };
        fr.onerror = () => reject(new Error(tr("semantic.err_img_read")));
        fr.readAsDataURL(blob);
    });
}

function loadBitmap(blob) {
    if (typeof createImageBitmap === "function") {
        return createImageBitmap(blob).catch(() => loadViaImage(blob));
    }
    return loadViaImage(blob);
}

function loadViaImage(blob) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(tr("semantic.err_decode"))); };
        img.src = url;
    });
}

function makeCanvas(w, h) {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext("2d");
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    return { canvas, g };
}

/**
 * 首选路径：解码时就缩到目标尺寸（WebCodecs ImageDecoder）。
 * 好处是根本不产生全尺寸位图 —— 6000×4000 的图原来是先解码出 96MB RGBA 再往下压，
 * 并发 4 张就是几百 MB 的瞬时内存，遇到大 PNG 很容易顶爆。
 * 不支持的格式/环境返回 null，交给全尺寸解码兜底。
 * @returns {Promise<HTMLCanvasElement|null>}
 */
async function decodeAtTargetSize(blob, type, budget = tokenBudget) {
    if (typeof ImageDecoder !== "function") return null;
    let dec = null;
    try {
        dec = new ImageDecoder({ data: blob.stream(), type, preferAnimation: false });
        await dec.tracks.ready;
        const track = dec.tracks.selectedTrack;
        if (!track || !track.codedWidth || !track.codedHeight) return null;
        const { w, h } = targetSize(track.codedHeight, track.codedWidth, budget);
        const { image } = await dec.decode({
            frameIndex: 0, desiredWidth: w, desiredHeight: h, completeFramesOnly: true,
        });
        const { canvas, g } = makeCanvas(w, h);
        g.drawImage(image, 0, 0, w, h);
        image.close();
        return canvas;
    } catch (e) {
        return null;
    } finally {
        try { if (dec) dec.close(); } catch (e) { /* 已关闭 */ }
    }
}

// 兜底路径：全尺寸解码 → 画布缩放
async function decodeThenResize(blob, budget = tokenBudget) {
    const bmp = await loadBitmap(blob);
    const { w, h } = targetSize(bmp.height, bmp.width, budget);
    const { canvas, g } = makeCanvas(w, h);
    g.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    return canvas;
}

/**
 * 把一张图压成后端要的 base64 JPEG。尺寸按 token 预算算，不依赖原图分辨率。
 * @param {string} path 绝对路径
 * @param {number} [budget] token 预算；不传则用当前默认档位
 * @returns {Promise<string>} base64（不含 data: 前缀）
 */
async function encodeImageFile(path, budget = tokenBudget) {
    const t0 = performance.now();
    const blob = await readImageBlob(path);
    const t1 = performance.now();

    let canvas = await decodeAtTargetSize(blob, blob.type || mimeOf(path), budget);
    const t2 = performance.now();
    if (!canvas) canvas = await decodeThenResize(blob, budget);
    const t3 = performance.now();

    const jpeg = await new Promise((r) => canvas.toBlob(r, "image/jpeg", JPEG_QUALITY));
    if (!jpeg) throw new Error(tr("semantic.err_jpeg"));
    const b64 = await blobToBase64(jpeg);
    const t4 = performance.now();

    perf.readMs += t1 - t0;
    perf.decodeMs += t2 - t1;   // 走兜底时这段接近 0，解码开销计入 scaleMs
    perf.scaleMs += t3 - t2;
    perf.jpegMs += t4 - t3;
    return b64;
}

// ---------------------------------------------------------------- 进程管理

// 订阅子进程输出。Neutralino 的 spawnProcess 会把 stdout/stderr 逐块抛事件，
// 只有 id 对得上当前后端时才收（别的窗口可能也开了后端）。
function hookSpawnEvents() {
    if (eventsHooked) return;
    if (typeof Neutralino === "undefined" || !Neutralino.events) return;
    eventsHooked = true;
    Neutralino.events.on("spawnedProcess", (evt) => {
        const d = (evt && evt.detail) || {};
        if (curProcId === null || d.id !== curProcId) return;
        if (d.action === "stdErr" || d.action === "stdOut") {
            const s = String(d.data || "").trim();
            if (!s) return;
            curProcErr = (curProcErr + "\n" + s).slice(-6000);
            // 全量写进日志会刷屏，这里只挑和失败有关的行
            for (const line of s.split(/\r?\n/)) {
                const t = line.trim();
                if (t && /error|failed|cannot|unable|invalid|not found|unknown argument|out of memory|no such/i.test(t)) {
                    pushLog("后端: " + t.slice(0, 300));
                }
            }
        } else if (d.action === "exit") {
            curProcDead = true;
            curProcCode = d.data;
            pushLog(`后端进程退出，code=${d.data}`);
        }
    });
}

// 退出码翻成人话，光甩一个整数没人看得懂
const EXIT_HINTS = {
    3221225781: "exit_hint_dll",
    3221225477: "exit_hint_access_violation",
    3221226505: "exit_hint_stack",
    1: "exit_hint_bad_args",
};

// 退出码说明按当前语言取，光甩一个整数没人看得懂
const exitHint = (code) => (EXIT_HINTS[code] ? tr(`semantic.${EXIT_HINTS[code]}`) : "");

// 错误尾部：把后端最后几行输出拼进来，直接说明为什么起不来
function tailErr() {
    const s = curProcErr.trim();
    if (!s) return tr("semantic.err_no_output");
    const lines = s.split(/\r?\n/).filter((x) => x.trim());
    return lines.slice(-6).join("\n");
}

async function ping(port, timeoutMs = 600) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: ctrl.signal });
        return res.ok;
    } catch (e) {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

// 挑一个没人应答的端口：能应答说明已有实例在跑，换下一个
async function pickPort(start) {
    for (let i = 0; i < 12; i++) {
        if (!(await ping(start + i, 250))) return start + i;
    }
    return start;
}

// 组装命令行。路径一律走引号，纯函数便于排查时复制出来手跑。
function buildServerCommand(cfg, port) {
    const args = [
        `-m "${norm(cfg.model.text)}"`,
        `--mmproj "${norm(cfg.model.mmproj)}"`,
        "--embeddings", "--pooling", "mean",
        "--host", "127.0.0.1", "--port", String(port),
        "-c", String(CONTEXT), "-b", String(CONTEXT), "-ub", String(CONTEXT),
        "-ngl", String(cfg.gpuLayers ?? 99),
        "-t", String(cfg.threads || Math.min(8, (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 8)),
        "--no-warmup",
    ];
    return `llama-server.exe ${args.join(" ")}`;
}

// CUDA 的 cudart/cublas 只在 vendor 目录里，必须出现在 PATH 上，
// 否则 llama-server 以 0xC0000135（找不到 DLL）直接退出，且没有任何日志。
//
// 首选做法是临时改写本进程的 PATH 再 spawn：子进程继承的是完整环境。
// 用 spawnProcess 的 envs 选项会构造一个只有 PATH 的极简环境块，SystemRoot/ComSpec
// 之类统统丢失，是个容易踩的坑，所以只作兜底。
// 进程创建完成后立刻恢复父进程 PATH，不影响 Neutralino 自己后续的命令。
async function spawnServer(cmd, cfg) {
    const vendor = cfg.vendor ? norm(cfg.vendor) : "";
    const opts = { cwd: cfg.backend.dir };
    if (!vendor) return Neutralino.os.spawnProcess(cmd, opts);

    let oldPath = "";
    try { oldPath = await Neutralino.os.getEnv("PATH"); } catch (e) { /* 取不到就只给 vendor */ }
    const merged = oldPath ? `${vendor};${oldPath}` : vendor;

    try {
        await Neutralino.os.setEnv("PATH", merged);
    } catch (e) {
        pushLog("无法改写进程 PATH，退回命令内 set：" + errText(e));
        return Neutralino.os.spawnProcess(`set "PATH=${merged}" && ${cmd}`, { ...opts, envs: { PATH: merged } });
    }

    try {
        return await Neutralino.os.spawnProcess(cmd, opts);
    } finally {
        try { await Neutralino.os.setEnv("PATH", oldPath || ""); } catch (e) { /* 忽略 */ }
    }
}

/**
 * 探一下某个端口上的 llama-server 是否可用：返回 { marker, model } 或 null。
 * 用来判断"上次留下的实例还能不能直接接管"。
 */
async function probeServer(port, timeoutMs = 1500) {
    try {
        const res = await fetch(`http://127.0.0.1:${port}/props`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return null;
        const props = await res.json();
        if (!props || !props.media_marker) return null;
        return { marker: props.media_marker, model: norm(props.model_path || "") };
    } catch (e) {
        return null;
    }
}

/**
 * 记录里的属主进程是否还活着（另一个仍在运行的实例）。
 * 活着就说明这份后端还有人用，可以接管使用，但绝不能替别人结束它。
 */
async function ownerBusy(rec) {
    if (!rec || !rec.ownerPid) return false;
    if (Number(rec.ownerPid) === (await myPid())) return false;
    return !!(await pidName(rec.ownerPid));
}

// 当前进程号；取不到就返回 0（浏览器模式等）
async function myPid() {
    try { return Number(await Neutralino.app.getProcessId()) || 0; } catch (e) { return 0; }
}

/**
 * 接管一个已经在跑的实例：重置本进程的进程状态，ctx 打上 adopted
 * （关窗时不主动结束，留给程序退出时统一收）。
 * 「记录里找到的」和「扫端口找到的」两条路径共用这一段，免得两处各写一遍。
 */
function adoptContext({ port, marker, pid, backendDir, backend, model }) {
    curProcId = null;          // 不是本窗口起的，没有 Neutralino 句柄，也不必订阅输出
    curProcPid = pid;
    curProcDead = false;
    curProcCode = null;
    curProcErr = "";
    ctx = { port, marker, procId: null, pid, backendDir, backend, model, adopted: true };
    return ctx;
}

/**
 * 接管上次遗留的后端（同一个 llama-server，不重新拉起）。
 *
 * 记录文件只由本程序写，所以"记录里还活着的 llama-server"必然是自己起的那个：
 * 模型对得上就直接用，省掉十几秒的模型加载，也不会多占一份显存。
 * 对不上/不服务时，只有确认它不是另一个仍在运行的实例拉起的，才顺手结束掉。
 */
async function tryAdopt(cfg) {
    const rec = await readRecord();
    if (!rec) return null;

    // 映像名核对：PID 可能已被系统复用成别的程序，绝不能拿来当自己的后端
    if ((await pidName(rec.pid)) !== "llama-server.exe") {
        if (rec.stage === "starting") {
            // 上次加载模型时被强制退出：记录里是 cmd 包装层，连树结束（/T 会带上 llama-server）
            // 没杀掉就留着记录，下次启动还能再收
            if (!(await ownerBusy(rec)) && await killPid(rec.pid)) {
                await clearRecord();
                pushLog(`清理未就绪的后端 ${rec.pid}`);
            }
            return null;
        }
        // 进程没了但端口可能还站着（cmd 包装层退出、PID 变了）：属主不忙时按端口找回并清掉。
        // 属主是另一个还在运行的实例时不动这条记录 —— 那是它的收尾凭据，它会自己清。
        if (!(await ownerBusy(rec))) await killRecordedServer();
        return null;
    }

    const want = norm(cfg.model.text);
    let probed = await probeServer(rec.port);
    if (!probed) {
        // 正在忙着编码时 /props 可能短暂不应答：等一下再探一次，
        // 免得把另一个窗口正在用的实例误判成残留给结束掉
        await sleep(600);
        probed = await probeServer(rec.port, 4000);
    }
    const matchModel = !probed || !probed.model || probed.model === want;
    if (!probed || !matchModel) {
        // 活着但不服务或换了模型：多半是上次启动到一半被强制退出，收掉重新来
        if (!(await ownerBusy(rec)) && await killPid(rec.pid)) {
            await clearRecord();
            pushLog(`清理上次遗留的后端 ${rec.pid}`);
        }
        return null;
    }

    adoptContext({
        port: rec.port, marker: probed.marker, pid: rec.pid,
        backendDir: rec.backendDir || "", backend: rec.backend || "", model: rec.model || want,
    });
    pushLog(`接管已有后端 :${rec.port} (pid ${rec.pid})，不重复启动`);
    return ctx;
}

/**
 * 没有记录时扫一遍自己的端口段，收拾上次留下的实例（记录文件被删、程序被强杀等情况）。
 *
 * 只在 PORT_BASE 起的一小段端口上找，且必须同时满足「映像是 llama-server.exe」
 * 和「/props 里的模型就是我们这个模型」，才会认作自己的后端：
 * 第一个接管使用，其余重复的直接结束 —— 它们本来就是同一份模型的多余副本。
 */
async function sweepOrphans(cfg) {
    const want = norm(cfg.model.text);
    const ports = Array.from({ length: PORT_SPAN }, (_, i) => PORT_BASE + i);
    const byPort = await listeners(ports);

    let keeper = null;
    const extras = [];
    for (const port of ports) {
        const pid = Number(byPort[port]) || 0;
        if (!pid) continue;
        if ((await pidName(pid)) !== "llama-server.exe") continue;
        const probed = await probeServer(port);
        if (!probed || (probed.model && probed.model !== want)) continue;
        if (!keeper) keeper = { pid, port, marker: probed.marker };
        else extras.push({ pid, port });
    }

    for (const ex of extras) {
        if (await killPid(ex.pid)) pushLog(`结束重复的后端 :${ex.port} (pid ${ex.pid})`);
    }
    if (!keeper) return null;

    adoptContext({
        port: keeper.port, marker: keeper.marker, pid: keeper.pid,
        backendDir: cfg.backend.dir, backend: cfg.backend.name, model: cfg.model.text,
    });
    // 补一份记录：接管来的实例同样由本程序负责在退出时收掉
    await writeRecord({
        pid: ctx.pid, port: ctx.port,
        model: ctx.model, backend: ctx.backend, backendDir: ctx.backendDir,
        ownerPid: await myPid(), ts: Date.now(),
    });
    pushLog(`接管残留后端 :${keeper.port} (pid ${keeper.pid})，不重复启动`);
    return ctx;
}

/**
 * 拉起 llama-server 并等到可服务。
 * @param {{backend:object, vendor:string, model:object, threads:number, gpuLayers:number}} cfg
 */
export async function ensureServer(cfg) {
    if (closing) throw new Error(tr("semantic.err_window_closing"));
    // 上一个进程已经没了（被外部结束/崩溃），清掉上下文重新拉起
    if (ctx && curProcDead) { ctx = null; curProcDead = false; }
    if (ctx) return ctx;
    if (ensurePromise) return ensurePromise;

    ensurePromise = (async () => {
        if (!cfg || !cfg.backend) throw new Error(tr("semantic.err_no_backend"));
        if (!cfg.model || !cfg.model.text) throw new Error(tr("semantic.err_no_model"));
        if (!cfg.model.mmproj) throw new Error(tr("semantic.err_no_mmproj"));

        // 先看有没有自己上次留下的实例可以直接用：同一份模型不该反复加载
        const adopted = await tryAdopt(cfg);
        if (adopted) return adopted;
        // 记录不在（缓存被清、程序被强杀）时，扫一遍自己的端口段把残留实例接过来
        const swept = await sweepOrphans(cfg);
        if (swept) return swept;

        const port = await pickPort(PORT_BASE);
        const cmd = buildServerCommand(cfg, port);

        hookSpawnEvents();
        curProcId = null;
        curProcDead = false;
        curProcCode = null;
        curProcErr = "";

        pushLog(`启动 ${cfg.backend.name} :${port}`);
        const proc = await spawnServer(cmd, cfg);
        curProcId = proc.id;
        curProcPid = proc.pid;
        // 先落一份"启动中"的记录：万一加载模型时程序被强制结束，下次能认出这个包装层并收掉，
        // 不至于留下一个没人管的 llama-server 又新起第二个。
        const ownerPid = await myPid();
        await writeRecord({
            pid: proc.pid, port, stage: "starting",
            model: cfg.model.text, backend: cfg.backend.name, backendDir: cfg.backend.dir,
            ownerPid, ts: Date.now(),
        });

        const startedAt = Date.now();
        const deadline = startedAt + HEALTH_WAIT_MS;
        let announced = false;
        while (Date.now() < deadline) {
            await sleep(250);
            // 启动即退出：八成是 DLL 缺失、参数不被识别、端口被占或显存不足，
            // 后端的 stderr 里一定有原因，直接抛出来，别让用户干等。
            if (curProcDead) {
                const why = exitHint(curProcCode);
                const hint = why ? "\n" + tr("semantic.exit_reason").replace("{hint}", why) : "";
                throw new Error(tr("semantic.err_launch_exit")
                    .replace("{code}", String(curProcCode)).replace("{hint}", hint).replace("{tail}", tailErr()));
            }
            if (!announced && Date.now() - startedAt > 10000) {
                announced = true;
                pushLog("后端仍在加载模型，继续等待…");
            }
            if (await ping(port, 500)) {
                const props = await fetch(`http://127.0.0.1:${port}/props`).then((r) => r.json()).catch(() => null);
                const marker = (props && props.media_marker) || "";
                if (!marker) throw new Error(tr("semantic.err_no_marker"));
                // 记录真实监听进程号：spawnProcess 拿到的是 cmd 包装层，
                // 按监听者结束才是"精确结束这个 llama-server"（关窗/退出都靠它）
                const listenPid = (await listenerPid(port)) || proc.pid;
                ctx = {
                    port, marker,
                    procId: proc.id,     // Neutralino 内部 id
                    pid: listenPid,      // 真实进程号，结束进程要用它
                    backendDir: cfg.backend.dir,
                    backend: cfg.backend.name,
                    model: cfg.model.text,
                };
                await writeRecord({
                    pid: listenPid, port,
                    model: ctx.model, backend: ctx.backend, backendDir: ctx.backendDir,
                    ownerPid: Number(ownerPid) || 0, ts: Date.now(),
                });
                pushLog(`就绪 :${port} (pid ${listenPid})`);
                return ctx;
            }
        }
        // 超时但进程还活着：通常是模型加载慢或卡在显存分配上，stderr 里往往有线索
        const alive = tr(curProcDead ? "semantic.state_proc_dead" : "semantic.state_proc_hung");
        throw new Error(tr("semantic.err_not_ready_timeout")
            .replace("{s}", String(HEALTH_WAIT_MS / 1000)).replace("{state}", alive)
            .replace("{tail}", tailErr()).replace("{cmd}", cmd));
    })();

    try {
        return await ensurePromise;
    } catch (e) {
        // 失败时别留个半死的进程占显存（超时那种情况进程可能还在加载模型）
        await killCurrentProc();
        throw e;
    } finally {
        ensurePromise = null;
    }
}

// 结束本次拉起的进程：按真实 PID 精确结束，不动别人的
async function killCurrentProc() {
    const pid = curProcPid;
    curProcPid = 0;
    if (!pid) return;
    if (await killPid(pid)) {
        pushLog(`已清理未就绪的后端进程 ${pid}`);
        await clearRecord();
    }
}

// 统一把 embedding 响应压成一维数组：不同端点/模式下返回结构可能是 [[...]] 或 [...]
function flatVec(v) {
    if (!Array.isArray(v)) return [];
    if (Array.isArray(v[0])) {
        // token 级二维数组：均值池化（--pooling none 时会出现）
        const n = v.length;
        const dim = v[0].length;
        const out = new Float32Array(dim);
        for (let i = 0; i < n; i++) for (let d = 0; d < dim; d++) out[d] += v[i][d];
        for (let d = 0; d < dim; d++) out[d] /= n;
        return Array.from(out);
    }
    return v;
}

async function postEmbeddings(input, timeoutMs = 180000) {
    if (!ctx) throw new Error(tr("semantic.err_backend_not_ready"));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = performance.now();
    try {
        const res = await fetch(`http://127.0.0.1:${ctx.port}/embeddings`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ input }),
            signal: ctrl.signal,
        });
        const text = await res.text();
        if (!res.ok) {
            let msg = text;
            try { msg = JSON.parse(text).error?.message || text; } catch (e) { /* 非 JSON */ }
            throw new Error(tr("semantic.err_embed_http").replace("{status}", String(res.status))
                .replace("{msg}", String(msg).slice(0, 200)));
        }
        const data = JSON.parse(text);
        if (!Array.isArray(data)) throw new Error(tr("semantic.err_embed_bad"));
        return data.map((d) => flatVec(d.embedding));
    } finally {
        clearTimeout(timer);
        perf.inferMs += performance.now() - t0;
    }
}

// 这些错误说明后端根本没在服务，二分重试只会把同一个错误重复 N 次
function isFatalError(e) {
    // 文案会跟着界面语言变，所以拿"当前语言的提示"来比对，而不是写死中文
    const text = errText(e);
    if (/Failed to fetch|NetworkError|Load failed|aborted|AbortError/i.test(text)) return true;
    return text.includes(tr("semantic.err_backend_not_ready")) || text.includes(tr("semantic.err_window_closing"));
}

/**
 * 逐段发送并把结果按位置写回 out。
 * 整批失败时二分重试：坏一张图只连累它自己，其余的不必重做预处理
 * （原来退回逐张时每张都要重新读盘+解码+缩放，一次失败能拖成 16 倍时间）。
 */
async function embedSlice(items, out, offset) {
    const payloadIdx = [];
    for (let i = 0; i < items.length; i++) if (items[i]) payloadIdx.push(i);
    if (!payloadIdx.length) return;

    try {
        const vecs = await postEmbeddings(payloadIdx.map((i) => items[i]));
        payloadIdx.forEach((i, k) => {
            out[offset + i] = vecs[k] && vecs[k].length ? Float32Array.from(vecs[k]) : null;
        });
    } catch (e) {
        if (payloadIdx.length === 1 || isFatalError(e)) {
            pushLog(`嵌入失败（${payloadIdx.length} 项）: ${errText(e)}`);
            // 连接层失败说明后端已经不在了（接管的实例没有 exit 事件可等），
            // 清掉上下文，下一次 ensureServer 才会重新拉起或再接管
            if (isFatalError(e)) { ctx = null; curProcDead = true; }
            payloadIdx.forEach((i) => { out[offset + i] = null; });
            return;
        }
        const mid = Math.floor(items.length / 2);
        await embedSlice(items.slice(0, mid), out, offset);
        await embedSlice(items.slice(mid), out, offset + mid);
    }
}

// 发送已预处理的一批，返回与入参同序的向量（失败的为 null）
export async function embedPrepared(items) {
    if (!ctx) throw new Error(tr("semantic.err_backend_not_ready"));
    const out = new Array(items.length).fill(null);
    await embedSlice(items, out, 0);
    return out;
}

// 有并发上限的 map 见 utils.mapLimit：读盘和解码都是异步的（浏览器在内部线程池解码），
// 并发几个就能把 GPU 喂满，又不会一次解码一堆大图把内存顶爆。

/**
 * 预处理一批图：读盘 → 解码 → 缩放 → JPEG → base64。
 * 与推理拆开是为了能流水线：这一批在算的时候，下一批已经在解码了。
 * 单张失败不抛错，对应位置为 null，交给上层决定怎么补救。
 * @param {string[]} paths
 * @param {number} [budget] token 预算（每个目录可以不同，所以必须显式传）
 * @returns {Promise<Array<{prompt_string:string, multimodal_data:string[]}|null>>}
 */
export async function prepareImageItems(paths, budget = tokenBudget) {
    if (!ctx) throw new Error(tr("semantic.err_backend_not_ready"));
    const marker = ctx.marker;
    const t0 = performance.now();
    const items = await mapLimit(paths, ENCODE_CONCURRENCY, async (p) => {
        try {
            const b64 = await encodeImageFile(p, budget);
            return { prompt_string: marker, multimodal_data: [b64] };
        } catch (e) {
            pushLog(`预处理失败 ${p}: ${errText(e)}`);
            return null;
        }
    });
    perf.prepareMs += performance.now() - t0;
    return items;
}

/**
 * 批量编码图像（预处理 + 推理一步到位，单批用）。
 * @param {string[]} paths 绝对路径数组（不超过 BATCH_MAX）
 * @param {number} [budget] token 预算
 * @returns {Promise<Float32Array[]>}
 */
export async function embedImageBatch(paths, budget = tokenBudget) {
    const list = paths.slice(0, BATCH_MAX);
    const items = await prepareImageItems(list, budget);
    return embedPrepared(items);
}

/** 文本批量编码，返回与输入同序的向量 */
export async function embedTexts(texts) {
    if (!ctx) throw new Error(tr("semantic.err_backend_not_ready"));
    if (!texts.length) return [];
    const out = new Array(texts.length).fill(null);
    await embedSlice(texts, out, 0);
    return out;
}

export function getServerInfo() {
    return ctx ? { ...ctx } : null;
}

// 后端是否还活着：进程退了但 ctx 还在时，界面不该以为还能用
export function serverAlive() {
    return !!ctx && !curProcDead;
}

// 关闭后端进程：按真实 PID 精确结束（只动自己启起的那个），不做模糊匹配
export async function shutdownServer() {
    closing = true;
    const owned = ctx;
    ctx = null;
    curProcPid = 0;          // 别再对这个 PID 做任何操作，它可能被系统复用
    if (!owned) return;
    if (owned.adopted) {
        // 不是这个窗口拉起的：留着给其它窗口继续用，由程序退出时的统一收尾结束它
        pushLog("后端由其它窗口拉起，保留运行");
        return;
    }
    const target = owned.pid || owned.procId;
    if (await killPid(target)) {
        pushLog(`已结束后端 PID ${target}`);
        await clearRecord();
    } else {
        // 没杀掉就别删记录：程序退出时主窗口还会按记录再收一次
        pushLog(`结束后端未成功（PID ${target}），记录保留给退出流程兜底`);
    }
}
