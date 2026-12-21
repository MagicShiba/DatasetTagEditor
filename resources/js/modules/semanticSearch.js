// semanticSearch.js - 语义搜索窗口的主逻辑
//
// 职责：环境检测与提示 → 目录缓存管理 → 编码进度 → 检索（文本 / 以图搜图）→ 结果渲染。
// 向量运算全在前端，后端只负责把图像/文本转成向量（见 semBackend.js）。

import {
    detectEnv, ensureServer, findVendor, embedTexts, embedImageBatch,
    getServerInfo, serverAlive, setImageUrlResolver,
    preprocVersion, getTokenBudget, setTokenBudget, TOKEN_BUDGETS,
    retrievalQueryText, getTaskPrefixes, taskLabelOf, docSpaceOf,
    TEXT_TASKS, TASK_FAMILIES, familyLabelOf, taskShortOf, taskHintOf,
    setTextTask, getTextTaskId, getCustomTaskName,
} from "./semBackend.js";
import {
    listFolders, addFolder, removeFolder, scanFolder, loadFolder,
    buildTextCache, loadTextVectors, textCacheStats, textCountsByDir,
    cacheDir, normsOf, DEFAULT_RAG_LEN,
} from "./semCache.js";
import { clusterIndex, classifyIndex } from "./semCluster.js";
import { createFolderDrag } from "./folderDrag.js";
import { mountDir, showFolderDialog, revealInExplorer, openWithDefaultApp, getStats, createDirectory, writeTextFile, readTextFileSmart } from "./api.js";
import { canonicalPath, dirKey, encodePathUrl, sleep, errText, mapLimit, getBasename as baseName, formatBytes as fmtBytes } from "./utils.js";
import { t as tr } from "./i18n.js";

/** 本窗口的界面文案：键都在语言包的 [semantic] 分区下 */
const S = (key) => tr(`semantic.${key}`);

const $ = (id) => document.getElementById(id);

// LMS 与模型的相关链接：缺什么就引导到哪里
const LINKS = {
    lms: "https://lmstudio.ai/download",
    model: "https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/tree/main",
};

// 检索设置的出厂值：「还原默认值」和首次运行的初值共用这一份，
// 免得改了一边忘了另一边。任务类型与分类标签不在这里 ——
// 前者决定文本索引空间（还原等于偷偷换掉检索空间），后者是用户自己敲的内容。
const DEFAULTS = {
    topk: 50,
    thImg: 0.8,              // 图找图
    thTxtImg: 0.7,           // 文找图（以图搜文沿用这一档：都是跨模态比较，刻度可比）
    thTxt: 0.72,             // 文找文：查询是短句、文档是长切片，命中明显低于短对短的 0.9
    clusterTh: 0.82,         // 聚类阈值：低于它的向量自成一类
    ragLen: DEFAULT_RAG_LEN, // 文档切片长度（字符）
};

const state = {
    env: null,               // detectEnv() 的结果
    folders: [],             // listFolders() 的结果 + enabled 标记
    mounts: [],              // [{ dir, prefix }] 用于把本地路径拼成可显示的 URL
    topk: DEFAULTS.topk,
    thImg: DEFAULTS.thImg,   // 图找图
    thTxtImg: DEFAULTS.thTxtImg,   // 文找图（以图搜文沿用）
    thTxt: DEFAULTS.thTxt,   // 文找文
    classifyTh: 0.5,         // 分类阈值：单独保留，避免跟着文找文的阈值变得几乎无匹配
    clusterTh: DEFAULTS.clusterTh, // 聚类阈值：低于它的向量自成一类
    ragLen: DEFAULTS.ragLen, // 文档切片长度（字符）
    useCaption: false,
    busy: false,
    cache: null,             // { groups, dim, count } 载入的图像索引（按档位分组）
    textRaw: null,           // 文本向量索引（全量，未按勾选目录裁剪）
    textView: null,          // { sig, index } 裁到"当前勾选目录"的文本索引视图
    docView: null,           // { sig, index } 再排除 caption 的文档视图（搜图模式的文本侧）
    lastQueryImage: "",      // 上次以图搜图的图片路径（搜索框左边的缩略图）
    labels: "",              // 分类标签原文，重启后还在
    enabledByDir: {},        // { 目录小写: 是否参与检索 }
    folderOrder: [],         // 目录显示顺序（小写路径）；新目录追加到末尾，可拖动调整
};

// ---------------------------------------------------------------- 基础工具

function toast(msg, isError = false) {
    const el = $("ss_toast");
    el.textContent = msg;
    el.classList.toggle("error", !!isError);
    el.classList.add("show");
    clearTimeout(toast._t);
    // 报错往往要看清原因，给更长的停留时间
    toast._t = setTimeout(() => el.classList.remove("show"), isError ? 9000 : 3200);
}

// 路径必须是目录：粘贴进来的可能是个文件，那样编码会得到 0 项还找不到原因
async function isDirPath(p) {
    const st = await getStats(p);
    if (!st) return false;
    return st.isDirectory === undefined ? true : !!st.isDirectory;
}

// 用户粘贴的路径常带引号或尾部分隔符，统一成缓存模块认的形式
const cleanDirInput = (v) => canonicalPath(String(v || "").trim().replace(/^["']|["']$/g, ""));

// 目录是否已在列表里。换目录时要排除自己那一条
const dirTaken = (d, exceptHash = "") => state.folders.some(
    (f) => f.hash !== exceptHash && dirKey(f.dir) === dirKey(d),
);


/** 勾选目录的键（排序后拼签名，用来判断"参与范围变没变"） */
function enabledDirKeys() {
    return state.folders.filter((f) => f.enabled).map((f) => dirKey(f.dir)).sort();
}

/**
 * 文本索引失效：原始索引与两个派生视图必须一起丢，否则视图还会拿旧数据。
 *
 * 只有"索引本身被换掉或含义变了"才该调用它 —— 这些是真正需要重建的场合：
 *   · 编码 / 更新缓存之后（清单与向量已重写）
 *   · 切片长度（ragLen）变化（旧片段边界对不上）
 *   · 任务类型的文档侧前缀（索引空间）变化（旧向量不在同一子空间）
 *   · 删除目录 / 更换目录、手动清空文本缓存
 * 不该调用的：caption 开关（只切检索范围，缓存内容没变）、阈值 / topk / 目录勾选，
 * 后者由 textView / docView 的签名自动重裁。
 */
function invalidateTextIndex() {
    state.textRaw = null;
    state.textView = null;
    state.docView = null;
}

// 相似度打分全在 rankFused() 里（rank() 是单查询的特例）：查询向量归一化一次，
// 库里的向量在载入时已算好 1/||v||，所以内层只剩点积。原来是每条都算一遍完整余弦
// （含两段平方和），慢三倍。

// 设置持久化：跟缓存放一起，清缓存时不动它
function settingsPath() { return `${cacheDir()}/settings.json`; }

async function loadSettings() {
    try {
        const raw = await Neutralino.filesystem.readFile(settingsPath());
        const d = raw ? JSON.parse(raw) : {};
        if (Number.isFinite(d.topk)) state.topk = d.topk;
        if (Number.isFinite(d.thImg)) state.thImg = d.thImg;
        if (Number.isFinite(d.thTxtImg)) state.thTxtImg = d.thTxtImg;
        if (Number.isFinite(d.thTxt)) state.thTxt = d.thTxt;
        if (Number.isFinite(d.classifyTh)) state.classifyTh = d.classifyTh;
        if (Number.isFinite(d.clusterTh)) state.clusterTh = d.clusterTh;
        if (Number.isFinite(d.budget)) setTokenBudget(d.budget);
        if (Number.isFinite(d.ragLen)) state.ragLen = d.ragLen;
        if (typeof d.useCaption === "boolean") state.useCaption = d.useCaption;
        // 任务类型要在任何文本编码之前生效：清单指纹按它算
        if (d.task) setTextTask(d.task, d.taskCustom);
        if (typeof d.labels === "string") state.labels = d.labels;
        state.enabledByDir = d.enabledByDir || {};
        if (Array.isArray(d.folderOrder)) state.folderOrder = d.folderOrder.map(String);
    } catch (e) { /* 首次运行没有设置文件 */ }
}

function settingsPayload() {
    return JSON.stringify({
        topk: state.topk,
        thImg: state.thImg,
        thTxtImg: state.thTxtImg,
        thTxt: state.thTxt,
        classifyTh: state.classifyTh,
        clusterTh: state.clusterTh,
        budget: getTokenBudget(),
        ragLen: state.ragLen,
        useCaption: state.useCaption,
        enabledByDir: state.enabledByDir || {},
        folderOrder: state.folderOrder || [],
        task: getTextTaskId(),
        taskCustom: getCustomTaskName(),
        labels: state.labels || "",
    });
}

async function writeSettings() {
    const payload = settingsPayload();
    // 目录已存在时原生 createDirectory 会抛 DIRCRER；api.js 的封装会忽略它，
    // 这里再包一层是因为建目录失败也不该挡住写文件。
    try { await createDirectory(cacheDir()); } catch (e) { /* 交给写文件报错 */ }
    if (!(await writeTextFile(settingsPath(), payload))) console.warn("保存设置失败");
}

let saveTimer = 0;
function saveSettings() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = 0; writeSettings(); }, 300);
}

/** 关窗前把防抖里还没落盘的设置立即写出，避免最后一次改动丢失 */
export async function flushSettings() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    await writeSettings();
}

// ---------------------------------------------------------------- 环境状态

function envLine(status, label, value) {
    const div = document.createElement("div");
    div.className = "ss-env-line";
    const dot = document.createElement("span");
    dot.className = `ss-dot ${status}`;
    const txt = document.createElement("span");
    const b = document.createElement("strong");
    b.textContent = label + "：";
    txt.appendChild(b);
    const v = document.createElement("span");
    v.className = "ss-env-val";
    v.textContent = value;
    txt.appendChild(v);
    div.appendChild(dot);
    div.appendChild(txt);
    return div;
}

function linkButton(text, url) {
    const btn = document.createElement("button");
    btn.className = "btn compact";
    btn.textContent = text;
    btn.addEventListener("click", () => { try { Neutralino.os.open(url); } catch (e) { window.open(url, "_blank"); } });
    return btn;
}

// 环境面板：默认只占一行，摘要用一句话说清"能不能用"。
// 缺东西时自动展开，把警告和下载入口直接摆出来，省掉用户再点一次。
function renderEnv() {
    const root = $("ss_env");
    const dot = $("ss_env_dot");
    const sum = $("ss_env_summary");
    const body = $("ss_env_body");
    const toggle = $("ss_env_toggle");
    body.innerHTML = "";
    root.classList.remove("ok", "bad", "warn");

    const env = state.env;
    if (!env) {
        dot.className = "ss-dot wait";
        sum.textContent = S("env_checking");
        toggle.hidden = true;
        body.hidden = true;
        return;
    }

    const backends = env.backends || [];
    const models = env.models || [];
    const visual = models.filter((m) => m.mmproj);

    // ---- 摘要 ----
    let status = "ok";
    let summary = "";
    if (!backends.length) {
        status = "bad";
        summary = env.reason === "no_lms" ? S("env_no_lms") : S("env_no_runtime");
    } else if (!visual.length) {
        status = "bad";
        summary = models.length ? S("env_no_mmproj") : S("env_no_model");
    } else {
        const be = backends[0];
        summary = `${be.cuda ? "CUDA" : "CPU"} · ${baseName(visual[0].text)}`;
    }
    dot.className = `ss-dot ${status}`;
    sum.textContent = summary;
    sum.title = summary;
    root.classList.toggle("ok", status === "ok");
    toggle.hidden = false;

    // ---- 详情 ----
    if (!backends.length) {
        body.appendChild(envLine("bad", "LM Studio", S("env_runtime_missing")));
        const warn = document.createElement("div");
        warn.className = "ss-env-warn";
        warn.textContent = S("env_runtime_hint");
        body.appendChild(warn);
        const act = document.createElement("div");
        act.className = "ss-env-actions";
        act.appendChild(linkButton(S("env_download_lms"), LINKS.lms));
        body.appendChild(act);
    } else {
        const backend = backends[0];
        body.appendChild(envLine("ok", S("env_row_runtime"),
            `${backend.name}${backend.cuda ? S("env_cuda") : S("env_cpu")}`));

        if (!visual.length) {
            body.appendChild(envLine("bad", S("env_row_model"),
                models.length ? S("env_model_no_mmproj") : S("env_model_missing")));
            const warn = document.createElement("div");
            warn.className = "ss-env-warn";
            warn.textContent = models.length ? S("env_mmproj_hint") : S("env_model_hint");
            body.appendChild(warn);
            const act = document.createElement("div");
            act.className = "ss-env-actions";
            act.appendChild(linkButton(S("env_download_model"), LINKS.model));
            body.appendChild(act);
        } else {
            const model = visual[0];
            body.appendChild(envLine("ok", S("env_row_model"), baseName(model.text)));
            body.appendChild(envLine("ok", S("env_row_vision"), baseName(model.mmproj)));
        }

        const info = getServerInfo();
        body.appendChild(info
            ? envLine("ok", S("env_row_service"), `127.0.0.1:${info.port}${info.adopted ? S("env_service_adopted") : ""}`)
            : envLine("wait", S("env_row_service"), S("env_service_idle")));
        body.appendChild(envLine("ok", S("env_row_preproc"),
            S("env_preproc_value").replace("{v}", preprocVersion()).replace("{n}", String(getTokenBudget()))));
        body.appendChild(envLine("ok", S("env_row_task"),
            S("env_task_value").replace("{name}", taskLabelOf(getTextTaskId(), getCustomTaskName(), true) || getTextTaskId())));
    }

    // 有问题就自动展开；正常时收成一行
    body.hidden = status === "ok";
    toggle.textContent = body.hidden ? S("env_details") : S("env_collapse");
}

async function recheckEnv() {
    const body = $("ss_env_body");
    const sum = $("ss_env_summary");
    $("ss_env_dot").className = "ss-dot wait";
    sum.textContent = S("env_checking");
    $("ss_env_toggle").hidden = true;
    body.hidden = true;
    body.innerHTML = "";
    try {
        state.env = await detectEnv();
    } catch (e) {
        state.env = null;
        $("ss_env_dot").className = "ss-dot bad";
        sum.textContent = S("env_failed");
        body.hidden = false;
        body.innerHTML = "";
        body.appendChild(envLine("bad", S("env_failed"), errText(e)));
        return;
    }
    renderEnv();
}

// 启动失败的原因常常是多行（后端 stderr），toast 一闪就没了，
// 同时在环境面板里留一份完整文本，方便照着排查或复制。
function showLaunchError(msg) {
    const box = $("ss_env_body");
    const old = $("ss_launch_err");
    if (old) old.remove();
    const text = String(msg).slice(0, 1200);
    const wrap = document.createElement("div");
    wrap.id = "ss_launch_err";
    wrap.className = "ss-env-warn";
    wrap.style.whiteSpace = "pre-wrap";
    wrap.style.wordBreak = "break-all";
    wrap.textContent = S("launch_failed") + text;

    const act = document.createElement("div");
    act.className = "ss-env-actions";
    const btn = document.createElement("button");
    btn.className = "btn compact";
    btn.textContent = S("copy_error");
    btn.addEventListener("click", async () => {
        try {
            await Neutralino.clipboard.writeText(S("copy_error_prefix") + "\n" + text);
            toast(S("copied"));
        } catch (e) { toast(S("copy_failed"), true); }
    });
    act.appendChild(btn);
    wrap.appendChild(act);
    box.appendChild(wrap);
}

// 确保后端已启动（懒启动：第一次需要编码或检索时才拉起）
async function ensureBackendReady() {
    // 只看 getServerInfo() 是不够的：进程崩了 ctx 还在，于是每次检索都直接 fetch 失败。
    // serverAlive() 会把「进程已退出」也算作不可用，让 ensureServer 有机会重拉。
    if (serverAlive()) return true;
    const env = state.env;
    if (!env || !env.ok) {
        const reasons = {
            no_lms: S("env_no_lms"),
            no_backend: S("env_no_runtime"),
            no_model: S("env_no_model_short"),
            no_mmproj: S("env_no_mmproj_short"),
        };
        const msg = reasons[env && env.reason] || S("env_not_ready");
        showLaunchError(msg);
        throw new Error(msg);
    }
    const backend = env.backends[0];
    const model = env.models.find((m) => m.mmproj);

    toast(S("connecting"));
    try {
        // CUDA 后端的 cudart/cublas 只在 vendor 目录里，必须进 PATH，否则进程 0xC0000135 秒退
        await ensureServer({ backend, vendor: await findVendor(env.lmsDir, backend), model });
    } catch (e) {
        // CUDA 起不来（运行库缺失、显存被 LM Studio 占用、驱动不匹配）时退到 CPU，
        // 慢很多但至少能用，总比整个功能不可用强。
        const cpu = (env.backends || []).find((b) => !b.cuda);
        if (!backend.cuda || !cpu) {
            showLaunchError(errText(e));
            throw e;
        }
        toast(S("cuda_fallback"), true);
        try {
            await ensureServer({ backend: cpu, vendor: "", model });
        } catch (e2) {
            showLaunchError(errText(e) + "\n\n" + S("cuda_failed") + "\n" + errText(e2));
            throw e2;
        }
    }
    renderEnv();
    return true;
}

// ---------------------------------------------------------------- 目录与缓存

// 目录挂载成 URL，供缩略图直接引用（避免每张图读全量字节）
async function ensureMount(dir) {
    const d = canonicalPath(dir);
    const hit = state.mounts.find((m) => m.dir.toLowerCase() === d.toLowerCase());
    if (hit) return hit.prefix;
    try {
        const prefix = await mountDir(d);
        state.mounts.push({ dir: d, prefix });
        return prefix;
    } catch (e) {
        return "";
    }
}

// 绝对路径 → 可显示的图片 URL；找不到所属挂载点返回空串
function imageUrlOf(absPath) {
    const p = canonicalPath(absPath);
    let best = null;
    for (const m of state.mounts) {
        if (p.toLowerCase().startsWith(m.dir.toLowerCase() + "/")) {
            if (!best || m.dir.length > best.dir.length) best = m;
        }
    }
    if (!best) return "";
    return `${best.prefix}/${encodePathUrl(p.slice(best.dir.length + 1))}`;
}

async function refreshFolders() {
    state.folders = await listFolders();
    const enabled = state.enabledByDir || {};
    for (const f of state.folders) {
        // 默认参与检索；用户显式关掉才不参与
        f.enabled = enabled[dirKey(f.dir)] !== false;
        await ensureMount(f.dir);
    }
    applyFolderOrder();
    // 文本条目也要按目录统计：纯文本目录没有图像向量，数量列不能显示 0
    const textCounts = await textCountsByDir(state.folders.map((f) => f.dir));
    for (const f of state.folders) {
        const t = textCounts.get(dirKey(f.dir));
        f.textDocs = t ? t.docs.size : 0;
        f.textPieces = t ? t.pieces : 0;
        f.textCaps = t ? t.caps : 0;
    }
    renderFolders();
}

/**
 * 按 state.folderOrder 排目录。
 * listFolders() 是按路径字母序返回的，新增目录会直接落到它的字母位（常常是上面），
 * 看起来像"跑到第一行去了"；这里用一份显式顺序表，新目录一律追加到末尾。
 */
function applyFolderOrder() {
    const order = state.folderOrder || [];
    const alive = new Set(state.folders.map((f) => dirKey(f.dir)));
    // 先剔除已删除的目录，再给没见过的新目录补到末尾，设置文件不会越写越长
    const kept = order.filter((k) => alive.has(k));
    const unknown = state.folders
        .map((f) => dirKey(f.dir))
        .filter((k) => !kept.includes(k))
        .sort();
    if (unknown.length) kept.push(...unknown);
    state.folderOrder = kept;
    if (kept.length !== order.length || unknown.length) saveSettings();
    const rank = new Map(kept.map((k, i) => [k, i]));
    state.folders.sort((a, b) => rank.get(dirKey(a.dir)) - rank.get(dirKey(b.dir)));
}

/** 把 from 位置的目录插到 to 位置（to 为移除自身后的下标），并落盘 */
function moveFolderTo(from, to) {
    if (from < 0 || from >= state.folders.length) return;
    const clamped = Math.max(0, Math.min(to, state.folders.length - 1));
    if (clamped === from) return;
    const [f] = state.folders.splice(from, 1);
    state.folders.splice(clamped, 0, f);
    state.folderOrder = state.folders.map((x) => dirKey(x.dir));
    saveSettings();
    renderFolders();
}

function renderFolders() {
    const box = $("ss_folders");
    box.innerHTML = "";
    if (!state.folders.length) {
        const d = document.createElement("div");
        d.className = "ss-root-empty";
        d.textContent = S("empty_folders");
        box.appendChild(d);
        return;
    }
    for (let i = 0; i < state.folders.length; i++) {
        const f = state.folders[i];
        const row = document.createElement("div");
        row.className = "ss-folder-row";

        // 第 1 列：📁 走系统目录选择（与相似图查找的目录表同款）
        row.appendChild(dirPickButton(async (dir) => {
            if (state.busy) { toast(S("busy_now")); return; }
            try { await changeFolderDir(f, dir); } catch (e) { toast(errText(e), true); }
        }, f.dir));

        // 第 2 列：路径常驻输入框。平时看起来就是一行文本，点进去即可改，回车生效
        const input = document.createElement("input");
        input.type = "text";
        input.className = "ss-path-input";
        input.value = f.dir;
        input.title = S("path_title");
        input.spellcheck = false;
        input.autocomplete = "off";
        let committing = false;
        const commit = async () => {
            if (committing) return;
            const v = cleanDirInput(input.value);
            if (!v || v === f.dir) { input.value = f.dir; return; }
            committing = true;
            try {
                const ok = await changeFolderDir(f, v);
                if (!ok) input.value = f.dir;
            } finally { committing = false; }
        };
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") { e.preventDefault(); input.blur(); }
            else if (e.key === "Escape") { e.preventDefault(); input.value = f.dir; input.blur(); }
        });
        input.addEventListener("change", commit);
        row.appendChild(input);

        // 每个目录独立档位：不同目录可以不同精度，切换只重建这一个
        const sel = document.createElement("select");
        sel.className = "ss-folder-budget";
        sel.title = S("budget_title");
        for (const b of TOKEN_BUDGETS) {
            const o = document.createElement("option");
            o.value = String(b);
            o.textContent = `${b}t`;
            sel.appendChild(o);
        }
        const cur = f.budget || getTokenBudget();
        sel.value = String(cur);
        sel.addEventListener("change", async () => {
            const b = Number(sel.value);
            if (b === cur) return;
            if (state.busy) { toast(S("busy_now")); sel.value = String(cur); return; }
            await buildOne(f, b);
        });
        row.appendChild(sel);

        // 数量：图片张数 + 文档个数合成一份（caption 与图片一一对应，不重复计数）。
        // 纯文本目录没有图像向量，原来这里恒为 0，现在按文本索引里的条目算。
        const imgCount = f.count || 0;
        const docCount = f.textDocs || 0;
        const num = document.createElement("div");
        num.className = "ss-folder-num" + (f.stale ? " ss-folder-bad" : "");
        num.textContent = f.stale ? S("stale_rebuild") : String(imgCount + docCount);
        num.title = f.stale
            ? S("stale_title")
            : S("num_title").replace("{img}", String(imgCount)).replace("{doc}", String(docCount))
                + (f.textPieces ? S("num_pieces").replace("{n}", String(f.textPieces)) : "")
                + (f.textCaps ? S("num_caps").replace("{n}", String(f.textCaps)) : "")
                + (f.bytes ? S("num_cache").replace("{size}", fmtBytes(f.bytes)) : "")
                + (f.textBytes ? S("num_text_cache").replace("{size}", fmtBytes(f.textBytes)) : "");
        row.appendChild(num);

        // 启用开关放在行尾：路径最需要宽度，开关是低频操作，放最后不抢视线
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = f.enabled;
        cb.title = S("enabled_title");
        cb.addEventListener("change", () => {
            f.enabled = cb.checked;
            state.enabledByDir = state.enabledByDir || {};
            state.enabledByDir[dirKey(f.dir)] = cb.checked;
            state.cache = null;      // 参与范围变了，图像索引要重建（文本视图按签名自动重裁）
            saveSettings();
        });
        row.appendChild(cb);

        const act = document.createElement("div");
        act.className = "ss-folder-actions";
        act.appendChild(iconBtn("↻", S("act_rebuild"), () => buildOne(f)));
        act.appendChild(iconBtn("✕", S("act_delete"), async () => {
            if (!confirm(S("confirm_delete_cache").replace("{dir}", f.dir))) return;
            await removeFolder(f.hash);
            state.cache = null;
            invalidateTextIndex();
            await refreshFolders();
            toast(S("cache_deleted"));
        }, true));
        row.appendChild(act);

        // 末列：⋮⋮ 拖动把手（与相似图查找同款，只有按住它这一行才可拖）
        const grip = document.createElement("span");
        grip.className = "ss-drag-handle";
        grip.textContent = "⋮⋮";
        grip.title = S("grip_title");
        grip.setAttribute("aria-hidden", "true");
        row.appendChild(grip);

        folderDrag.bindRow(row, i);
        box.appendChild(row);
    }
}

// ---------------------------------------------------------------- 拖动排序

// 交互（把手起拖、插入线、落点重排）见 folderDrag.js，两个窗口共用同一套
const folderDrag = createFolderDrag({
    rowSelector: ".ss-folder-row",
    handleSelector: ".ss-drag-handle",
    draggingClass: "ss-dragging",
    dropClasses: ["ss-drop-before", "ss-drop-after"],
    onDrop: (from, to) => moveFolderTo(from, to),
});

/**
 * 行首的 📁：走系统目录选择。表格行与草稿行共用，差别只在选完之后做什么。
 * @param {(dir:string)=>Promise|void} onPick 选中后的动作（取消不会被调用）
 * @param {string} [defaultPath] 选择框的起始目录
 */
function dirPickButton(onPick, defaultPath = "") {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn compact ss-dir-pick";
    b.textContent = "📁";
    b.title = defaultPath ? S("pick_change_from_cur") : S("pick_dir");
    b.setAttribute("aria-label", S("pick_dir_label"));
    b.addEventListener("click", async () => {
        let dir = "";
        try { dir = await showFolderDialog(S("pick_dir_dialog"), defaultPath); } catch (e) { /* 取消 */ }
        if (dir) await onPick(dir);
    });
    return b;
}

/**
 * 「+ 添加目录」插一行草稿：路径可手填，也可点行首 📁 走系统选择。
 * 草稿不写进清单，填对了才落盘 —— 与相似图查找的目录表同一个交互。
 */
function addDraftRow() {
    const box = $("ss_folders");
    box.querySelector(".ss-root-empty")?.remove();
    const old = box.querySelector(".ss-folder-draft");
    if (old) { old.querySelector("input")?.focus(); return; }

    const row = document.createElement("div");
    row.className = "ss-folder-row ss-folder-draft";
    let settled = false;

    const finish = async (raw) => {
        if (settled) return;
        const d = cleanDirInput(raw);
        if (!d) return;                       // 空着就留在草稿态，不报错
        settled = true;
        if (dirTaken(d)) {
            toast(S("dir_exists"));
            settled = false;
            input.value = "";
            input.focus();
            return;
        }
        if (!(await isDirPath(d))) {
            toast(S("dir_invalid"), true);
            settled = false;
            input.focus();
            return;
        }
        try {
            row.remove();
            // 新目录沿用上一行的精度：行里已有下拉可以随时改，没必要回到"新目录默认档位"再设一遍
            const last = state.folders[state.folders.length - 1];
            await addFolder(d, (last && last.budget) || getTokenBudget());
            await refreshFolders();      // applyFolderOrder 会把它补到末尾
            toast(S("added"));
        } catch (e) {
            settled = false;
            toast(errText(e), true);
        }
    };

    row.appendChild(dirPickButton(async (dir) => {
        input.value = dir;
        await finish(dir);
    }));

    const input = document.createElement("input");
    input.type = "text";
    input.className = "ss-path-input";
    input.placeholder = S("draft_placeholder");
    input.spellcheck = false;
    input.autocomplete = "off";
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); finish(input.value); }
        else if (e.key === "Escape") { e.preventDefault(); row.remove(); }
    });
    input.addEventListener("change", () => finish(input.value));
    row.appendChild(input);

    // 其余列留空占位，保证网格列与正式行对齐（精度 / 数量 / 启用 / 操作 / 把手）
    for (let i = 0; i < 5; i++) row.appendChild(document.createElement("span"));

    // 草稿行始终在最后一行：新目录添加后会按顺序表追加到末尾，不会再跳到字母位
    box.appendChild(row);
    input.focus();
}

/**
 * 把某个条目的目录换成另一个（路径编辑框和文件夹图标共用）。
 * 向量是按目录存的，换目录等于换了一整套数据：旧缓存删除、新目录重新编码。
 */
async function changeFolderDir(entry, rawDir) {
    const d = cleanDirInput(rawDir);
    if (!d) return false;
    const oldKey = dirKey(entry.dir);
    if (dirKey(d) === oldKey) return false;
    if (dirTaken(d, entry.hash)) { toast(S("dir_exists")); return false; }
    if (!(await isDirPath(d))) { toast(S("dir_invalid"), true); return false; }
    if (!confirm(S("confirm_change_dir").replace("{dir}", d))) return false;
    await addFolder(d, entry.budget || getTokenBudget());
    await removeFolder(entry.hash);
    delete (state.enabledByDir || {})[oldKey];
    // 换目录不该改变它在列表里的位置：把顺序表里的旧键就地替换成新键
    const pos = state.folderOrder.indexOf(oldKey);
    if (pos >= 0) state.folderOrder[pos] = dirKey(d);
    state.cache = null;
    invalidateTextIndex();
    saveSettings();
    await refreshFolders();
    toast(S("changed"));
    return true;
}

function iconBtn(text, title, onClick, danger = false) {
    const b = document.createElement("button");
    b.className = "ss-icon-btn" + (danger ? " danger" : "");
    b.textContent = text;
    b.title = title;
    b.addEventListener("click", async () => {
        if (state.busy) { toast(S("busy_now")); return; }
        try { await onClick(); } catch (e) { toast(errText(e), true); }
    });
    return b;
}

// ---------------------------------------------------------------- 编码

function showProgress(text, ratio = 0) {
    $("ss_progress").hidden = false;
    $("ss_progress_fill").style.width = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
    $("ss_progress_text").textContent = text;
}

function hideProgress() {
    $("ss_progress").hidden = true;
    $("ss_progress_cur").hidden = true;
}

// 编码单个目录（含增量）。budget 有值表示用户给这个目录换了档位。
async function buildOne(folder, budget) {
    await ensureBackendReady();
    state.busy = true;
    const changed = Number(budget) && Number(budget) !== (folder.budget || getTokenBudget());
    try {
        const res = await scanFolder(folder.dir, {
            budget: Number(budget) || undefined,
            force: folder.stale,
            onProgress: (p) => {
                if (p.phase === "scan") {
                    showProgress(S("progress_scan").replace("{done}", String(p.done)).replace("{total}", String(p.total)), p.total ? p.done / p.total * 0.15 : 0);
                } else if (p.phase === "encode") {
                    const r = 0.15 + (p.done / Math.max(1, p.total)) * 0.85;
                    showProgress(S("progress_encode").replace("{done}", String(p.done)).replace("{total}", String(p.total)), r);
                    const cur = $("ss_progress_cur");
                    cur.hidden = false;
                    cur.textContent = p.path || "";
                }
            },
        });
        state.cache = null;
        await refreshFolders();
        const prefix = changed ? S("switched_budget").replace("{b}", String(budget)) : "";
        toast(S("build_done").replace("{prefix}", prefix).replace("{a}", String(res.added)).replace("{r}", String(res.removed))
            + (res.failed ? S("build_done_failed").replace("{n}", String(res.failed)) : ""));
    } finally {
        state.busy = false;
        hideProgress();
    }
}

// 编码所有勾选目录，并在需要时顺带更新文本缓存
async function buildAll() {
    const targets = state.folders.filter((f) => f.enabled);
    if (!targets.length) { toast(S("no_enabled")); return; }
    await ensureBackendReady();
    state.busy = true;
    // 分段耗时累计：预处理（读盘/解码/缩放）与推理（GPU）是流水线重叠跑的，
    // 谁大谁就是瓶颈，这比看任务管理器的 GPU 百分比可靠。
    const agg = { list: 0, stat: 0, prepare: 0, infer: 0, read: 0, decode: 0, scale: 0, jpeg: 0, pack: 0, save: 0 };
    try {
        for (let i = 0; i < targets.length; i++) {
            const f = targets[i];
            showProgress(`(${i + 1}/${targets.length}) ${f.dir}`, i / targets.length);
            const res = await scanFolder(f.dir, {
                force: f.stale,
                onProgress: (p) => {
                    if (p.phase === "scan") {
                        showProgress(S("progress_multi_scan")
                            .replace("{i}", String(i + 1)).replace("{n}", String(targets.length))
                            .replace("{done}", String(p.done)).replace("{total}", String(p.total)),
                            (i + p.done / Math.max(1, p.total) * 0.2) / targets.length);
                    } else if (p.phase === "encode") {
                        const within = p.total ? p.done / p.total : 1;
                        showProgress(S("progress_multi_encode")
                            .replace("{i}", String(i + 1)).replace("{n}", String(targets.length))
                            .replace("{done}", String(p.done)).replace("{total}", String(p.total)),
                            (i + 0.2 + within * 0.8) / targets.length);
                        const cur = $("ss_progress_cur");
                        cur.hidden = false;
                        cur.textContent = p.path || "";
                    }
                },
            });
            if (res.ms) {
                for (const k of Object.keys(agg)) agg[k] += res.ms[k] || 0;
            }
        }
        // 文本索引独立维护：caption 与纯文本文件都在这里。
        // 不依赖图像缓存，所以不管有没有勾"只比对 caption"都做一次增量检查；
        // 失败（比如目录里没有可编码文本）不该拖累刚落好的图像缓存。
        showProgress(S("progress_text_index"), 0.95);
        try {
            const t = await buildTextCache(targets.map((f) => f.dir), {
                ragLen: state.ragLen,
                onProgress: (p) => showProgress(S("progress_text").replace("{done}", String(p.done)).replace("{total}", String(p.total)), 0.95),
            });
            if (t) console.log(`[semantic] 文本索引：新编码 ${t.encoded} 条`);
        } catch (e) {
            console.warn("[semantic] 文本索引更新失败：", e);
        }
        invalidateTextIndex();
        state.cache = null;
        await refreshFolders();
        showPerfSummary(agg);
    } finally {
        state.busy = false;
        hideProgress();
    }
}

// 编码耗时分布：这次运行到底卡在哪一段。
// 预处理与推理是流水线重叠执行的，两段相加会大于实际耗时，只能分开看，不能求和。
function showPerfSummary(agg) {
    const sec = (ms) => (ms / 1000).toFixed(1) + "s";
    const scanMs = agg.list + agg.stat;
    console.log("[semantic] 耗时分布(ms)", agg);
    const prep = S("perf_prep")
        .replace("{total}", sec(agg.prepare)).replace("{read}", sec(agg.read || 0))
        .replace("{decode}", sec(agg.decode || 0)).replace("{scale}", sec((agg.scale || 0) + (agg.jpeg || 0)));
    toast(S("perf_done").replace("{prep}", prep).replace("{infer}", sec(agg.infer))
        .replace("{scan}", sec(scanMs)).replace("{save}", sec(agg.pack + agg.save)));
}

// 任务提示：把当前实际使用的两条前缀原样列出来，并说清"换它要不要重建"
function updateTaskHint() {
    const el = $("ss_task_hint");
    if (!el) return;
    const id = getTextTaskId();
    if (id === "custom") {
        el.textContent = S("task_custom");
        el.title = getTaskPrefixes("custom").query;
        return;
    }
    const task = TEXT_TASKS.find((x) => x.id === id) || TEXT_TASKS[0];
    // 官方两族的差别就在文档端：检索系四类共用同一条文档模板，对称任务各用各的
    el.textContent = (task.family === "retrieval" ? S("task_retrieval") : S("task_symmetric"))
        .replace("{short}", taskShortOf(task.id));
    el.title = S("task_title")
        .replace("{q}", task.query).replace("{d}", task.doc).replace("{hint}", taskHintOf(task.id));
}

// ---------------------------------------------------------------- 检索索引

/**
 * 载入所有勾选目录的向量到内存（首次检索时构建，参数变化后失效）。
 * 每个 group 是一整块扁平 Float32Array + 每条预先算好的 1/||v||，
 * 检索时不用再按条取数组、也不用重算范数。
 *
 * 按 token 预算分组是因为：不同档位编码出来的向量虽然同维、同空间，
 * 但精度基准不同（实测 140 与 280 的余弦约 0.982），混成一块排序会有系统性偏移。
 * 分成小组后，"以图搜图"可以按组用对应档位重新编码查询图，组内始终同基准。
 */
async function buildIndex() {
    if (state.cache) return state.cache;
    const enabled = state.folders.filter((f) => f.enabled && !f.stale);
    const loaded = [];
    for (const f of enabled) {
        const data = await loadFolder(f.hash).catch(() => null);
        if (data && data.vectors && data.vectors.length) loaded.push(data);
    }

    // 维度不一致说明混了不同模型的向量，不可比：只留数量最多的那一档
    const byDim = new Map();
    for (const d of loaded) byDim.set(d.dim, (byDim.get(d.dim) || 0) + d.count);
    let dim = 0;
    let best = -1;
    for (const [k, v] of byDim) if (v > best) { best = v; dim = k; }
    const usable = loaded.filter((d) => d.dim === dim);
    const skipped = loaded.length - usable.length;

    // 再按 token 预算分桶
    const groups = [];
    const byBudget = new Map();
    for (const d of usable) {
        const b = d.budget || 0;
        let g = byBudget.get(b);
        if (!g) { g = { budget: b, dirs: [], count: 0 }; byBudget.set(b, g); groups.push(g); }
        g.dirs.push(d);
        g.count += d.count;
    }
    for (const g of groups) {
        const flat = new Float32Array(g.count * dim);
        const paths = new Array(g.count);
        let off = 0;
        for (const d of g.dirs) {
            flat.set(d.vectors, off * dim);
            for (let i = 0; i < d.count; i++) paths[off + i] = d.items[i].path;
            off += d.count;
        }
        g.paths = paths;
        g.flat = flat;
        g.norms = normsOf(flat, g.count, dim);
        g.dim = dim;
        delete g.dirs;
    }

    const count = groups.reduce((s, g) => s + g.count, 0);
    state.cache = { groups, dim, count, skipped, budgets: groups.map((g) => g.budget) };
    if (skipped) console.warn(`[semantic] ${skipped} 个目录的向量维度与其余不一致，已排除在检索之外`);
    if (groups.length > 1) {
        console.log("[semantic] 索引包含多档精度：" + groups.map((g) => `${g.budget || "?"}t×${g.count}`).join(" / "));
    }
    return state.cache;
}

// ---------------------------------------------------------------- 勾选范围

/**
 * 按行下标从索引里取子集：向量、路径、清单一起裁，idx 重排，norms 重算。
 * 注意不能只过滤 paths：groupHits 用 idx 回查 items，三者必须同序。
 * @param {object} src 索引（含 flat / items / paths / dim / count）
 * @param {number[]} keep 要保留的原始行号
 */
function pickRows(src, keep) {
    const { dim } = src;
    const flat = new Float32Array(keep.length * dim);
    const items = new Array(keep.length);
    const paths = new Array(keep.length);
    keep.forEach((srcIdx, dst) => {
        flat.set(src.flat.subarray(srcIdx * dim, (srcIdx + 1) * dim), dst * dim);
        items[dst] = { ...src.items[srcIdx], idx: dst };
        paths[dst] = src.paths[srcIdx];
    });
    const out = {
        ...src, flat, items, paths, count: keep.length,
        norms: dim ? normsOf(flat, keep.length, dim) : new Float32Array(0),
    };
    delete out.fileCount;   // 原索引的文件数统计，裁完必须重算
    return out;
}

/**
 * 把文本索引裁剪到"当前勾选目录"内。
 *
 * 文本缓存按目录分份，但载入时会把所有份合起来 —— 取消勾选某个目录后，它的
 * caption / 文档条目仍在索引里，不裁就会混进结果。图像索引按目录各自成组，
 * 本来就只加载勾选的那些，不需要这一步。
 */
function clipTextIndex(raw, keys) {
    if (!raw || !raw.count) return raw;
    const keep = [];
    for (let i = 0; i < raw.count; i++) {
        const p = dirKey(raw.items[i] && raw.items[i].path);
        if (keys.some((k) => p.startsWith(k + "/"))) keep.push(i);
    }
    return keep.length === raw.count ? raw : pickRows(raw, keep);   // 全在范围内就不复制
}

/**
 * 索引里的文件数（与片段数区分：一个文档切了几十片，摘要里该报文件数）。
 * 结果挂在索引对象上，只算一次；文本索引的条目数上万，每次检索都重算没必要。
 */
function fileCountOf(index) {
    if (index.fileCount == null) {
        index.fileCount = new Set(index.paths.map((p) => String(p).toLowerCase())).size;
    }
    return index.fileCount;
}

/**
 * 文本索引里的「独立文档」条目（排除图片同名 caption）。
 *
 * 搜图模式忽略 caption 是为了打标：caption 是图像的附属文本，拿它当检索目标等于自己跟自己对。
 * 但独立文档不属于图像，不该被一起忽略 —— 否则「文档占多数、只夹几张图」的目录里，
 * 只要图像索引非空，文档就整批查不到（这就是"文本被忽略"的来源）。
 */
async function docIndex() {
    const ti = await captionIndex();
    if (!ti || !ti.count) return ti;
    const sig = `${enabledDirKeys().join("|")}#${ti.count}`;
    if (state.docView && state.docView.sig === sig) return state.docView.index;
    const keep = [];
    // 只认 kind === "doc"：caption 条目的 kind 是 caption，不能被当成文档放进来
    for (let i = 0; i < ti.count; i++) if (ti.items[i].kind === "doc") keep.push(i);
    let index = keep.length === ti.count ? ti : pickRows(ti, keep);
    // 文件数与片段数是两回事：摘要里"共 N 个文件"要报文件数，别把切片数当文件数
    index = { ...index, fileCount: fileCountOf(index) };
    state.docView = { sig, index };
    return index;
}

/**
 * 取"只含勾选目录"的文本索引。
 * 勾选范围变了就重新裁一次（用签名判断），避免在检索路径上反复复制几万条向量。
 */
async function captionIndex() {
    if (!state.textRaw) state.textRaw = await loadTextVectors();
    const raw = state.textRaw;
    if (!raw || !raw.count) return raw;
    const keys = enabledDirKeys();
    const sig = keys.join("|");
    if (!state.textView || state.textView.sig !== sig) {
        state.textView = { sig, index: clipTextIndex(raw, keys) };
    }
    return state.textView.index;
}

/**
 * 把查询向量归一化成单位向量。检索里所有查询都走这一步，
 * 库里每条的 1/||v|| 在载入时已算好，内层于是只剩点积。
 */
function unitVec(vec, dim) {
    let n = 0;
    for (let i = 0; i < dim; i++) n += vec[i] * vec[i];
    n = n > 0 ? 1 / Math.sqrt(n) : 0;
    const q = new Float32Array(dim);
    for (let i = 0; i < dim; i++) q[i] = vec[i] * n;
    return q;
}

// 维度不符说明索引和模型对不上，继续算只会得到一堆不可比的分数
function unitVecFor(vec, dim) {
    if (vec.length !== dim) {
        throw new Error(S("err_dim_mismatch").replace("{q}", String(vec.length)).replace("{total}", String(dim)));
    }
    return unitVec(vec, dim);
}

/**
 * 按余弦相似度打分并取前 N；阈值为 0 表示不设限，只按排序取。
 * 单查询就是"融合"权重全给同一条的特例，直接复用 rankFused —— 打分口径只有一处实现。
 */
function rank(queryVec, index, threshold, topk) {
    return rankFused([{ vec: queryVec, w: 1 }], index, threshold, topk);
}

// ---------------------------------------------------------------- 图文联合检索

/**
 * 融合权重的整理：丢掉没有向量的项，把剩下的权重归一化到和为 1。
 * 这样融合分仍是"余弦量级"的加权平均，阈值和单模态分数可比。
 */
function normalizeParts(parts) {
    const ok = parts.filter((p) => p.vec && p.w > 0);
    const total = ok.reduce((s, p) => s + p.w, 0);
    return total > 0 ? ok.map((p) => ({ ...p, w: p.w / total })) : [];
}

/**
 * 融合阈值：各模态阈值按同一组权重加权（只看 w / th，不需要真向量）。
 * 含义是"两边都刚好达标时融合分刚好压线"—— 所以一项远超阈值、另一项略低时仍能进结果，
 * 这正是图文互补想要的行为（图给外观、文给限定，不必两边都同样强）。
 */
const fusedTh = (parts) => parts.reduce((s, p) => s + p.w * (p.th || 0), 0);

/**
 * 多查询融合打分：同一份索引上，把几条查询向量（文字 + 图像）的余弦按权重加权求和。
 *
 * 为什么是"分数融合"而不是"向量平均"：图向量与文向量直接相加再归一化，落点不对应任何
 * 一个真实输入（既不是这张图也不是这段文字的语义），没法解释，也没法按模态分别调权；
 * 分数融合每一项都能拆开看，权重还能按各自阈值校准。
 *
 * EmbeddingGemma 本身一次只能吃一种输入，所以"图文一起检索"只能在这一层合并：
 * 两条查询向量本来就同处一个多模态空间（图像无前缀、文本用检索前缀），余弦可直接相加。
 */
function rankFused(parts, group, threshold, topk) {
    const { paths, flat, norms, dim, count } = group;
    if (!count || !dim || !parts.length) return [];
    const qs = parts.map((p) => ({ q: unitVecFor(p.vec, dim), w: p.w }));

    const hits = [];
    for (let i = 0; i < count; i++) {
        const base = i * dim;
        let s = 0;
        for (const { q, w } of qs) {
            let dot = 0;
            for (let k = 0; k < dim; k++) dot += q[k] * flat[base + k];
            s += dot * norms[i] * w;
        }
        if (threshold > 0 && s < threshold) continue;
        // idx 是原始下标：文本索引里同一文件可能有多片，聚合时要靠它回查 path/kind/start
        hits.push({ path: paths[i], score: s, idx: i });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, topk);
}

/**
 * 多档精度合并检索：每组用自己档位编出来的查询去比，组内公平，再统一排序。
 * 组内取前 topk 再合并是安全的：组内第 N+1 名的分数不可能超过组内第 N 名。
 * @param {(budget:number)=>Array} run 对单个 group 打分，返回已按分数降序的命中
 */
function rankAcrossGroups(index, run, topk) {
    const hits = [];
    for (const g of index.groups) {
        for (const h of run(g)) hits.push({ ...h, budget: g.budget });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, topk);
}

/**
 * 以图搜图 / 单查询向量：pickVec(budget) 给出该档位的查询向量。
 * 不同档位编码出来的向量精度基准不同（实测 140 与 280 的余弦约 0.982），
 * 所以每档都要用"同档位编出来的查询"去比，混成一块会有系统性偏移。
 */
function rankMixed(pickVec, index, threshold, topk) {
    return rankAcrossGroups(index, (g) => {
        const v = pickVec(g.budget);
        return v ? rank(v, g, threshold, topk) : [];
    }, topk);
}

/** 多档精度 + 多查询（图文联合）：文字向量各档共用，查询图按档分别编码 */
function rankMixedFused(makeParts, index, threshold, topk) {
    return rankAcrossGroups(index, (g) => {
        const parts = makeParts(g.budget);
        return parts.length ? rankFused(parts, g, threshold, topk) : [];
    }, topk);
}

// ---------------------------------------------------------------- 结果渲染

const extLabel = (p) => {
    const m = String(p).match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toUpperCase() : "TXT";
};

function emptyBox(text) {
    const d = document.createElement("div");
    d.className = "ss-empty";
    d.textContent = text;
    return d;
}

// 结果卡片与聚类缩略图共用的打开方式：单击用默认程序打开，右键在资源管理器中定位。
// 两个 api 已经自己吞掉失败（返回 false），这里不再包 try/catch。
function bindOpen(el, path) {
    el.addEventListener("click", () => { openWithDefaultApp(path); });
    el.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        revealInExplorer(path);
    });
}

/**
 * 把命中按文件聚合成卡片数据。
 * 一个文件命中多段时不再只留最高分那一段：全部保留、按分数降序，
 * 第一段用于卡片摘要，其余折进"另有 N 段命中"里展开看。
 */
function groupHits(hits, items) {
    const map = new Map();
    for (const h of hits) {
        const it = (items && items[h.idx]) || {};
        const key = String(h.path).toLowerCase();
        let g = map.get(key);
        if (!g) {
            g = { path: h.path, kind: it.kind || "image", score: h.score, hits: [] };
            map.set(key, g);
        }
        g.hits.push({
            // path 每个片段都带一份：补全正文要按命中自己的文件回源读，
            // 只有分组上有 path 不够用（hitsDetails 拿到的是一堆片段）
            path: h.path,
            score: h.score, start: it.start || 0, len: it.len || 0,
            line: it.line || 1, p: it.p || "", idx: h.idx,
        });
        if (h.score > g.score) g.score = h.score;
    }
    for (const g of map.values()) g.hits.sort((a, b) => b.score - a.score);
    return [...map.values()].sort((a, b) => b.score - a.score);
}

/** 清空结果区并写好摘要，返回容器。检索与聚类两套渲染共用 */
function resetResults(note, clustered = false) {
    const box = $("ss_results");
    box.innerHTML = "";
    box.classList.toggle("ss-results-cluster", clustered);
    $("ss_summary").textContent = note;
    return box;
}

function renderResults(groups, note) {
    const box = resetResults(note);
    if (!groups.length) {
        box.appendChild(emptyBox(S("empty_results")));
        return;
    }
    const pending = [];      // 需要回源补全正文的文档卡片
    for (const g of groups) box.appendChild(buildResultCard(g, pending));
    fillSnippets(pending);
}

/**
 * 命中片段：文档卡片把它当主体（可滚动的多行），图片卡片只在有 caption 时补两行。
 * 不加 title —— 挂上去的也是同一段被截断的预览，悬停看到的还是"没有下文"的文本，
 * 反而把完整正文在卡片里读这件事掩盖了。
 */
function snippetBlock(text, prominent) {
    const sn = document.createElement("div");
    sn.className = "ss-card-snippet" + (prominent ? " prominent" : "");
    sn.textContent = text || S("snippet_empty");
    return sn;
}

// ---------------------------------------------------------------- 片段正文补全

// 清单里每片只存 140 字预览（semCache 的 p 字段），卡片显示全文得回源文件切
const SNIPPET_CACHE_MAX = 120;
const snippetCache = new Map();      // 文件路径(小写) → 全文

/**
 * 取某条命中的完整片段正文。
 *
 * 清单里的 p 是这一片的开头，用它定位比用 start 稳：切片时会 trim，起点会往后漂几个字符。
 * 同一文件只读一次 —— 一个文件命中多段时，卡片共用这份正文。
 * @param {{path:string,start:number,len:number,p:string}} h
 */
async function fullChunkText(h) {
    const key = String(h.path).toLowerCase();
    let raw = snippetCache.get(key);
    if (raw === undefined) {
        const got = await readTextFileSmart(h.path);
        raw = got == null ? "" : String(got).replace(/\r\n?/g, "\n");
        // 简单封顶：够覆盖一屏卡片就行，别把整批文档长期留在内存里
        if (snippetCache.size >= SNIPPET_CACHE_MAX) snippetCache.clear();
        snippetCache.set(key, raw);
    }
    if (!raw) return "";
    const len = h.len || 0;
    if (!len) return "";
    const start = h.start || 0;
    const head = h.p ? h.p.slice(0, 24) : "";
    let at = -1;
    if (head && raw.startsWith(head.slice(0, 8), start)) at = start;
    else if (head) at = raw.indexOf(head);
    if (at < 0) at = start;
    return raw.slice(at, at + len).trim();
}

/**
 * 把文档卡片的预览换成整片正文（并发 4：文件读取走 IPC，一次几十个会互相拖住）。
 * 卡片在等待期间可能已被下一次检索替换，落笔前先确认还挂在文档里。
 */
async function fillSnippets(pending) {
    if (!pending.length) return;
    await mapLimit(pending, 4, async (p) => {
        if (!p.el.isConnected) return;
        const full = await fullChunkText(p.hit);
        if (full && full.length > p.el.textContent.length) p.el.textContent = full;
    });
}

/**
 * 同一文件的其它命中段：默认折叠，点标题展开。
 * 文档卡片的第 1 段已经在上面当正文显示了，这里从第 2 段开始列，避免同一段出现两次。
 * @param {number} offset 序号起点（跳过的那几段），只影响左侧序号显示
 */
function hitsDetails(hits, kind, offset = 0) {
    const wrap = document.createElement("div");
    wrap.className = "ss-hits";
    const btn = document.createElement("button");
    btn.className = "ss-hits-toggle";
    btn.textContent = S("hits_more").replace("{n}", String(hits.length));
    const list = document.createElement("div");
    list.className = "ss-hits-list";
    list.hidden = true;

    const texts = [];        // 与 hits 同序的文本节点，稍后补全整段（清单里只有预览）
    hits.forEach((h, i) => {
        const line = document.createElement("div");
        line.className = "ss-hit";
        const pos = document.createElement("span");
        pos.className = "ss-hit-pos";
        // 两行：第一行只有序号数字；第二行是原文行号（文档片段才有）
        const ord = document.createElement("span");
        ord.className = "ss-hit-ord";
        ord.textContent = String(i + 1 + offset);
        pos.appendChild(ord);
        if (kind === "doc") {
            const ln = document.createElement("span");
            ln.className = "ss-hit-line";
            ln.textContent = String(h.line || 1);
            pos.appendChild(ln);
            pos.title = S("hits_pos_title").replace("{line}", String(h.line || 1)).replace("{start}", String(h.start));
        }
        const sc = document.createElement("span");
        sc.className = "ss-hit-score";
        sc.textContent = h.score.toFixed(3);
        const txt = document.createElement("span");
        txt.className = "ss-hit-text";
        txt.textContent = h.p || "…";
        line.appendChild(pos);
        line.appendChild(sc);
        line.appendChild(txt);
        list.appendChild(line);
        texts.push(txt);
    });
    // 展开后每段也补成整段原文，2 行放不下时可以滚，不必再靠 tooltip 看残缺预览。
    // 只对文档做：caption 的正文在 .txt 里，回源读图片文件只会读到乱码。
    if (kind === "doc") {
        mapLimit(hits, 4, async (h, i) => {
            const full = await fullChunkText(h);
            if (full && texts[i].isConnected) texts[i].textContent = full;
        });
    }

    btn.addEventListener("click", (e) => {
        e.stopPropagation();          // 别把"展开"当成"打开文件"
        list.hidden = !list.hidden;
        btn.textContent = list.hidden
            ? S("hits_more").replace("{n}", String(hits.length))
            : S("hits_collapse");
        // 卡片默认锁高（和图像卡片齐平），展开后要放开，否则列表会被裁在卡片里
        const card = btn.closest(".ss-card");
        if (card) card.classList.toggle("is-expanded", !list.hidden);
    });
    wrap.appendChild(btn);
    wrap.appendChild(list);
    return wrap;
}

/**
 * 一张结果卡片。
 * @param {object} g groupHits 聚合出来的一组
 * @param {Array} [pending] 需要回源补全正文的卡片 {el, hit}，由 renderResults 统一补
 */
function buildResultCard(g, pending) {
    const isDoc = g.kind === "doc";
    const card = document.createElement("div");
    card.className = "ss-card" + (isDoc ? " ss-card-text" : "");
    const top = g.hits[0];

    if (isDoc) {
        // 文档没有缩略图：扩展名做成小标签，命中原文当主角，
        // 不再用一张占满卡片的大占位图抢走显示文本的位置
        const head = document.createElement("div");
        head.className = "ss-card-head";
        const ext = document.createElement("span");
        ext.className = "ss-ext";
        ext.textContent = extLabel(g.path);
        const name = document.createElement("span");
        name.className = "ss-card-name";
        name.textContent = baseName(g.path);
        name.title = g.path;
        const score = document.createElement("span");
        score.className = "ss-card-score-static";
        score.textContent = g.score.toFixed(3);
        head.appendChild(ext);
        head.appendChild(name);
        head.appendChild(score);
        card.appendChild(head);
        const code = snippetBlock(top.p, true);
        card.appendChild(code);
        // 预览只有 140 字，正文要靠回源补全（卡片先出来，补全后原地替换）
        if (pending && top.len > String(top.p).length) pending.push({ el: code, hit: top });
    } else {
        const url = imageUrlOf(g.path);
        if (url) {
            const img = document.createElement("img");
            img.className = "ss-card-thumb";
            img.loading = "lazy";
            img.src = url;
            img.alt = baseName(g.path);
            card.appendChild(img);
        } else {
            const ph = document.createElement("div");
            ph.className = "ss-card-thumb ss-card-thumb-empty";
            ph.textContent = baseName(g.path);
            card.appendChild(ph);
        }
        const score = document.createElement("div");
        score.className = "ss-card-score";
        score.textContent = g.score.toFixed(3);
        card.appendChild(score);
    }

    const meta = document.createElement("div");
    meta.className = "ss-card-meta";
    if (!isDoc) {
        const name = document.createElement("div");
        name.className = "ss-card-name";
        name.textContent = baseName(g.path);
        name.title = g.path;
        meta.appendChild(name);
    }
    const p = document.createElement("div");
    p.className = "ss-card-path";
    p.textContent = g.path;
    p.title = g.path;
    meta.appendChild(p);
    card.appendChild(meta);

    // 图片（caption 命中）的说明文字放在 meta 之后，先看到图再看到文字
    if (!isDoc && top.p) card.appendChild(snippetBlock(top.p, false));
    // 第 1 段已经是卡片主体（文档当正文、图片当缩略图），列表只列其余的，
    // 否则同一段会在卡片里出现两遍
    if (g.hits.length > 1) card.appendChild(hitsDetails(g.hits.slice(1), g.kind, isDoc ? 1 : 0));

    // 单击打开看原图；右键在资源管理器中定位（避免单击就弹资源管理器窗口）
    bindOpen(card, g.path);
    card.title = g.path + "\n"
        + (g.hits.length > 1 ? S("card_hits").replace("{n}", String(g.hits.length)) + "\n" : "")
        + S("card_open_hint");
    return card;
}

// ---------------------------------------------------------------- 聚类渲染

/**
 * 聚类结果按簇分块显示：每块可折叠，头部给规模和紧密度，展开后是成员。
 * 单点簇（只有它自己一类）收进末尾的"未归类"，否则列表会被几百个"1 项"的块淹掉。
 */
function renderClusters(res, note) {
    const box = resetResults(note, true);

    if (!res.groups.length) { box.appendChild(emptyBox(S("empty_nothing_to_group"))); return; }

    // 分类结果每组都有名字，不能再把"单点组"折叠成未归类——那是聚类的处理方式
    if (res.named) {
        res.groups.forEach((g, i) => {
            const label = g.unmatched ? S("unmatched") : g.label;
            box.appendChild(clusterCard(g, label, res, g.unmatched ? false : i < 3));
        });
        return;
    }

    const multi = res.groups.filter((g) => g.size > 1);
    const singles = res.groups.filter((g) => g.size === 1);
    if (!multi.length && !singles.length) { box.appendChild(emptyBox(S("empty_nothing_to_cluster"))); return; }

    multi.forEach((g, i) => box.appendChild(clusterCard(g, S("cluster_name").replace("{i}", String(i + 1)), res, i < 3)));
    if (singles.length) {
        box.appendChild(clusterCard(
            { size: singles.length, avg: 0, members: singles.flatMap((g) => g.members) },
            S("unclassified"), res, false,
        ));
    }
}

function clusterCard(g, label, res, open) {
    const wrap = document.createElement("div");
    wrap.className = "ss-cluster";

    const head = document.createElement("button");
    head.className = "ss-cluster-head";
    const caret = document.createElement("span");
    caret.className = "ss-cluster-caret";
    caret.textContent = open ? "▾" : "▸";
    const title = document.createElement("span");
    title.className = "ss-cluster-title";
    title.textContent = label;
    const meta = document.createElement("span");
    meta.className = "ss-cluster-meta";
    meta.textContent = S("cluster_meta").replace("{n}", String(g.size))
        + (g.avg ? S("cluster_avg").replace("{v}", g.avg.toFixed(3)) : "");
    head.appendChild(caret);
    head.appendChild(title);
    head.appendChild(meta);

    const body = document.createElement("div");
    body.className = "ss-cluster-body" + (res.source === "text" ? " ss-cluster-body-text" : "");
    body.hidden = !open;

    head.addEventListener("click", () => {
        body.hidden = !body.hidden;
        caret.textContent = body.hidden ? "▸" : "▾";
    });

    const index = res.index;
    const items = index.items || null;
    const isText = res.source === "text";
    const MAX_SHOW = 60;
    for (const idx of g.members.slice(0, MAX_SHOW)) {
        const path = index.paths[idx];
        if (isText) {
            const it = (items && items[idx]) || {};
            body.appendChild(textClusterItem(path, it));
        } else {
            body.appendChild(imageClusterItem(path));
        }
    }
    if (g.members.length > MAX_SHOW) {
        const more = document.createElement("div");
        more.className = "ss-cluster-more";
        more.textContent = S("cluster_more").replace("{n}", String(g.members.length - MAX_SHOW));
        body.appendChild(more);
    }

    wrap.appendChild(head);
    wrap.appendChild(body);
    return wrap;
}

function imageClusterItem(path) {
    const url = imageUrlOf(path);
    const cell = document.createElement("div");
    cell.className = "ss-cluster-item";
    cell.title = path;
    if (url) {
        const img = document.createElement("img");
        img.className = "ss-cluster-thumb";
        img.loading = "lazy";
        img.src = url;
        img.alt = baseName(path);
        cell.appendChild(img);
    } else {
        cell.classList.add("ss-cluster-thumb-empty");
        cell.textContent = baseName(path);
    }
    bindOpen(cell, path);
    return cell;
}

function textClusterItem(path, it) {
    const cell = document.createElement("div");
    cell.className = "ss-cluster-item ss-cluster-text";
    cell.title = path;
    const sn = document.createElement("div");
    sn.className = "ss-cluster-snip";
    sn.textContent = it.p || S("item_no_preview");
    const nm = document.createElement("div");
    nm.className = "ss-cluster-path";
    nm.textContent = baseName(path) + (it.kind === "doc" && it.start ? ` · @${it.start}` : "");
    cell.appendChild(sn);
    cell.appendChild(nm);
    bindOpen(cell, path);
    return cell;
}

// ---------------------------------------------------------------- 检索

const NO_INDEX_MSG = () => S("no_index");

async function searchByText(q) {
    const text = String(q || "").trim();
    if (!text) { toast(S("need_query")); return; }
    await ensureBackendReady();

    // 两路一起查：图像向量 + 文本索引里的独立文档（caption 在搜图模式下仍然忽略）。
    // 只按"图像索引是否为空"决定查哪边，会让文档多、图片少的目录把文档整批漏掉 ——
    // 只要夹一张图，文字就再也查不到那些文档。
    const imgIndex = await buildIndex();
    const docs = await docIndex();
    const hasImg = !!imgIndex.count;
    const hasDoc = !!(docs && docs.count);
    if (!hasImg && !hasDoc) {
        // 两边都没有向量：可能只建了 caption，交给文本检索给出明确提示
        await searchByCaption(text);
        return;
    }

    showProgress(S("progress_encode_query"), 0.3);
    try {
        // 两路前缀不同：文本找图是跨模态检索，图像向量不带前缀、查询侧固定用检索前缀；
        // 文档侧跟索引空间走（左栏的任务选择只影响文本索引，不参与找图）。
        const inputs = [];
        if (hasImg) inputs.push(retrievalQueryText(text));
        if (hasDoc) inputs.push(queryPrefixFor(docs) + text);
        const vecs = await embedTexts(inputs);
        const vecImg = hasImg ? vecs[0] : null;
        const vecDoc = hasDoc ? vecs[hasImg ? 1 : 0] : null;
        if ((hasImg && !vecImg) || (hasDoc && !vecDoc)) throw new Error(S("err_query_embed"));

        showProgress(S("progress_compare"), 0.7);
        await sleep(0);

        const lists = [];
        if (hasImg) {
            // 文本向量只有一个，各档位共用它（文本本身没有预算概念）
            const hits = rankMixed(() => vecImg, imgIndex, state.thTxtImg, state.topk);
            lists.push({ kind: "image", th: state.thTxtImg, total: imgIndex.count, groups: groupHits(hits, null) });
        }
        if (hasDoc) {
            // 先取全部命中再按文件聚合：一个文档切成几十片时，先截断会被同一文件霸榜
            const raw = rank(vecDoc, docs, state.thTxt, docs.count);
            lists.push({ kind: "doc", th: state.thTxt, total: docs.fileCount || docs.count, groups: groupHits(raw, docs.items) });
        }

        const merged = mergeScoped(lists).slice(0, state.topk);
        const note = S("note_text_to_image").replace("{q}", text)
            .replace("{scale}", scopeText(lists)).replace("{th}", thText(lists));
        showProgress(S("progress_done"), 1);
        renderResults(merged, note);
    } finally {
        setTimeout(hideProgress, 200);
    }
}

/**
 * 以图搜文档时的"贴近最高分"带宽。
 *
 * 跨模态到长文档的分数整体被压低、且分布很近：8865 片文档里 p50 0.63、p90 0.69、p99 0.71，
 * 单张图的最高分只有 0.75 上下。绝对阈值切在这条曲线上等于按百分比捞尾巴，
 * 阈值 0.7 会放进 100~500 片。取本路 top1 减去 0.02 作相对线，实测保留 16~43 片。
 */
const DOC_BAND = 0.02;

/**
 * 合并来自不同索引的结果。
 *
 * 两路分数不在同一量级（文→图 多在 0.55~0.75，文→文 在 0.7~0.9），直接按原始分排序
 * 等于按索引排序；这里按"到各自阈值的比例"排，刚好达标都是 1.0，才谈得上可比。
 * @param {{groups:Array, th:number}[]} lists
 */
function mergeScoped(lists) {
    const out = [];
    for (const { groups, th } of lists) {
        for (const g of groups) out.push({ ...g, rel: th > 0 ? g.score / th : g.score });
    }
    out.sort((a, b) => b.rel - a.rel);
    return out;
}

/** 结果摘要里的检索范围：查到哪几路就报哪几路，别把没查的也写上去 */
function scopeText(lists) {
    return lists.map((l) => S(l.kind === "image" ? "scope_images" : "scope_docs")
        .replace("{hits}", String(l.groups.length))
        .replace("{total}", String(l.total))).join(" / ");
}

/**
 * 阈值说明：只查一路就只写那个数，两路都查才写"图 x · 文 y"。
 *
 * 数值取自各路实际用的阈值，而不是再按模式猜一遍 —— 文本检索是 文→图 / 文→文，
 * 以图搜图是 图→图 / 图→文，两种组合的数字不一样，写成箭头形式才不会看错。
 * @param {Array} lists 每一路都带自己的 th
 * @param {"text"|"image"} mode 查询侧是文字还是图片，只影响文案里的箭头方向
 */
function thText(lists, mode = "text") {
    if (lists.length > 1) {
        const img = lists.find((l) => l.kind === "image");
        const doc = lists.find((l) => l.kind === "doc");
        return S(mode === "image" ? "th_pair_image" : "th_pair")
            .replace("{img}", String(img.th)).replace("{txt}", String(doc.th));
    }
    return String(lists.length ? lists[0].th : 0);
}

/**
 * 按每个精度档位各编码一次查询图。
 * 库里的 140 向量要配 140 的查询图才公平，拿当前档位去比另一档位的库会有一边系统性偏高。
 * 查询图只有 1 张，多编几次的成本可以忽略。
 * @param {number[]} budgets 档位列表（图像索引里每一档各一次）
 * @returns {Promise<Map<number,Float32Array>>} 档位 → 查询向量
 */
async function encodeQueryImage(budgets, path) {
    const vecByBudget = new Map();
    for (let i = 0; i < budgets.length; i++) {
        if (budgets.length > 1) showProgress(S("progress_encode_query_img_n")
            .replace("{i}", String(i + 1)).replace("{n}", String(budgets.length)), 0.3);
        const [v] = await embedImageBatch([path], budgets[i] || undefined);
        if (v) vecByBudget.set(budgets[i], v);
    }
    if (!vecByBudget.size) throw new Error(S("err_img_embed"));
    return vecByBudget;
}

// 索引里出现过的档位（去重）。同一档位编出来的向量基准一致，不同档位必须分开比。
const imageBudgets = (index) => [...new Set(index.groups.map((g) => g.budget))];

/**
 * 以图搜图：图像索引（图→图）+ 文本索引里的独立文档（图→文）两路一起查。
 *
 * 和文本检索对称。忽略 caption 是为了打标（caption 与图像同名，拿它当结果等于自己跟自己比），
 * 但独立文档不属于图像，不该因为目录里夹了几张图就被一起丢掉 —— 那样的目录
 * 图像索引非空，文档整批进不了检索，正是"文本被忽略"的来源。
 * caption 在本模式仍然不参与，要它请用「以图搜文」。
 */
async function searchByImage(path) {
    if (!path) return;
    await ensureBackendReady();
    const imgIndex = await buildIndex();
    const docs = await docIndex();
    const hasImg = !!imgIndex.count;
    const hasDoc = !!(docs && docs.count);
    if (!hasImg && !hasDoc) {
        // 只有 caption 可查（图片还没编码）：退回「以图搜文」，比直接报无索引有用
        await searchImageToText(path);
        return;
    }

    // 文档侧用当前档位的向量比对，和图像索引的档位可能重合，最后去重只编一次
    const docBudget = getTokenBudget();
    const imgBudgets = hasImg ? imageBudgets(imgIndex) : [];
    const budgets = [...new Set([...imgBudgets, ...(hasDoc ? [docBudget] : [])])];

    showProgress(S("progress_encode_query_img"), 0.3);
    try {
        const vecByBudget = await encodeQueryImage(budgets, path);
        showProgress(S("progress_compare"), 0.7);
        await sleep(0);

        const lists = [];
        if (hasImg) {
            const hits = rankMixed((b) => vecByBudget.get(b), imgIndex, state.thImg, state.topk);
            lists.push({ kind: "image", th: state.thImg, total: imgIndex.count, groups: groupHits(hits, null) });
        }
        if (hasDoc) {
            // 图→文与文→图同为跨模态，共用同一档阈值；但绝对阈值在长文档索引上不灵：
            // 实测 8865 片文档、单张截图 top1 ≈ 0.75，而 p99 就有 0.71 —— 0.7 一刀会放进
            // 100~500 片噪声，把图像结果挤出去。所以再叠一个相对条件：只留贴近本路最高分的片段。
            const all = rank(vecByBudget.get(docBudget), docs, 0, docs.count);
            const cut = all.length ? Math.max(state.thTxtImg, all[0].score - DOC_BAND) : state.thTxtImg;
            const raw = all.filter((h) => h.score >= cut);
            lists.push({ kind: "doc", th: state.thTxtImg, total: docs.fileCount || docs.count, groups: groupHits(raw, docs.items) });
        }

        const merged = mergeScoped(lists).slice(0, state.topk);
        const mixed = imgBudgets.length > 1
            ? S("mixed_precision").replace("{list}", imgBudgets.map((b) => `${b || "?"}t`).join("/"))
            : "";
        const note = S("note_image_to_image").replace("{name}", baseName(path))
            .replace("{scale}", scopeText(lists)).replace("{th}", thText(lists, "image")).replace("{mixed}", mixed);
        state.lastQueryImage = path;
        renderResults(merged, note);
    } finally {
        setTimeout(hideProgress, 200);
    }
}

/**
 * 以图搜文：拿查询图直接比对文本索引（caption / 文档片段）。
 *
 * 可行性来自模型本身：EmbeddingGemma 的图像与文本向量落在同一个空间里——
 * 「文找图」走的正是这条跨模态通道，反过来把图像向量和文本向量算余弦同样成立。
 * 阈值借「文→图」那一档：两者都是跨模态比较，分数刻度可比。实测 21 组真实
 * 图-caption 对，命中分均值 0.80（最低 0.71），而不相关对最高能到 0.78，
 * 可用的缝在 0.72–0.75。文→文的阈值是按「短句查长切片」定的，另一个量级，
 * 直接拿来用会把结果整批滤掉。
 *
 * 实用边界：caption 是"一眼能说出的话"，效果最好；长文档片段语义更散，
 * 命中率会明显下降，属于正常现象而不是实现问题。
 */
async function searchImageToText(path) {
    if (!path) return;
    await ensureBackendReady();
    const index = await captionIndex();
    if (!index || !index.count) {
        toast(S("text_index_empty"), true);
        return;
    }

    showProgress(S("progress_encode_query_img"), 0.35);
    try {
        // 文本索引按当前档位编码，查询图也用同一档位，基准才一致
        const [vec] = await embedImageBatch([path]);
        if (!vec) throw new Error(S("err_img_embed"));
        showProgress(S("progress_compare"), 0.7);
        await sleep(0);

        // 先取全部命中再按文件聚合：一个文档切成几十片时，先截断会被同一文件霸榜
        const raw = rank(vec, index, state.thTxtImg, index.count);
        const groups = groupHits(raw, index.items);
        const hits = groups.slice(0, state.topk);
        const folded = raw.length > groups.length ? S("folded").replace("{n}", String(raw.length - groups.length)) : "";
        state.lastQueryImage = path;
        renderResults(
            hits,
            S("note_image_to_text").replace("{name}", baseName(path)).replace("{hits}", String(hits.length))
                .replace("{total}", String(groups.length)).replace("{th}", String(state.thTxtImg)).replace("{folded}", folded),
        );
    } finally {
        setTimeout(hideProgress, 200);
    }
}

/**
 * 图文联合检索：文字说明"要什么"，图片说明"长什么样"。
 *
 * EmbeddingGemma 一次只能编码一种输入，所以合并没有发生在输入端，而是在打分这一层：
 * 图像侧无前缀、文字侧用检索前缀，两条查询向量本来就同处一个多模态空间，
 * 各自与库里每条向量算余弦，再按各半权重相加（阈值同样按权重混）。
 *
 * 范围：图像索引与文档索引都查，两路结果按各自阈值归一后合并。
 * 原来的实现是"图像索引非空就只查图像"，文档占多数的目录里文字等于查不到任何文档。
 * 勾了「只比对文本索引」时相反：只查文本索引（caption 与文档都在里面）。
 */
async function searchHybrid(text, path) {
    await ensureBackendReady();
    // 搜图模式查「图像 + 文档」，caption 仍然忽略；文本索引模式只查文本索引
    const textIdx = await captionIndex();
    const legs = [];
    if (!state.useCaption) {
        const img = await buildIndex();
        if (img.count) legs.push({ kind: "image", index: img, total: img.count });
        const docs = await docIndex();
        if (docs && docs.count) legs.push({ kind: "doc", index: docs, total: docs.fileCount || docs.count });
    } else if (textIdx && textIdx.count) {
        legs.push({ kind: "doc", index: textIdx, total: fileCountOf(textIdx) });
    }
    if (!legs.length) { toast(NO_INDEX_MSG(), true); return; }

    showProgress(S("progress_encode_text"), 0.25);
    try {
        // 两路的文字前缀不同（图像侧固定检索前缀），一次批量编完
        const textVecs = await embedTexts(legs.map((l) => (l.kind === "image"
            ? retrievalQueryText(text)
            : queryPrefixFor(textIdx) + text)));
        if (textVecs.some((v) => !v)) throw new Error(S("err_text_embed"));

        // 查询图按档位各编一次：两路都用得上，合并成一份预算清单只编一遍
        const budgets = new Set();
        for (const leg of legs) {
            if (leg.kind === "image") imageBudgets(leg.index).forEach((b) => budgets.add(b));
            else budgets.add(getTokenBudget());
        }
        const vecByBudget = await encodeQueryImage([...budgets], path);

        showProgress(S("progress_compare"), 0.7);
        await sleep(0);

        const lists = [];
        let foldedPieces = 0;
        for (let i = 0; i < legs.length; i++) {
            const leg = legs[i];
            const textVec = textVecs[i];
            // 图像索引里：图向量查图库用「图找图」，文向量查图库用「文找图」；
            // 文本索引里：图向量查文本就是「以图搜文」，与 searchImageToText 同档（文→图阈值），
            // 文向量查文本仍是「文找文」。
            const thImg = leg.kind === "image" ? state.thImg : state.thTxtImg;
            const thTxt = leg.kind === "image" ? state.thTxtImg : state.thTxt;
            const makeParts = (imgVec) => normalizeParts([
                { vec: imgVec, w: 0.5, th: thImg },
                { vec: textVec, w: 0.5, th: thTxt },
            ]);
            const th = fusedTh([{ w: 0.5, th: thImg }, { w: 0.5, th: thTxt }]);

            // 先在全部命中上做文件级聚合再截断：一个文档切成几十片时，先截 topk 会被同一文件霸榜
            const raw = leg.kind === "image"
                ? rankMixedFused((b) => makeParts(vecByBudget.get(b)), leg.index, th, state.topk)
                : rankFused(makeParts(vecByBudget.get(getTokenBudget())), leg.index, th, leg.index.count);
            const groups = groupHits(raw, leg.kind === "image" ? null : leg.index.items);
            foldedPieces += raw.length - groups.length;
            lists.push({ kind: leg.kind, th, total: leg.total, groups });
        }

        const hits = mergeScoped(lists).slice(0, state.topk);
        const folded = foldedPieces > 0 ? S("folded").replace("{n}", String(foldedPieces)) : "";
        const byKind = (k) => lists.find((l) => l.kind === k);
        const thNote = byKind("image") && byKind("doc")
            ? S("fused_th_pair").replace("{img}", byKind("image").th.toFixed(2)).replace("{doc}", byKind("doc").th.toFixed(2))
            : S("fused_th").replace("{th}", lists[0].th.toFixed(2));
        state.lastQueryImage = path;
        renderResults(
            hits,
            S("note_hybrid").replace("{q}", text).replace("{name}", baseName(path))
                .replace("{scale}", scopeText(lists)).replace("{th}", thNote).replace("{folded}", folded),
        );
    } finally {
        setTimeout(hideProgress, 200);
    }
}

/**
 * 搜索按钮 / 回车共用入口：图文都有值走联合检索，只有图走以图搜图，只有文字走文本检索。
 * 只有图时有一条退路：勾了「只比对文本索引」或目录里根本没有图像向量，就改走「以图搜文」。
 */
async function runSearch() {
    if (state.busy) { toast(S("busy_encoding")); return; }
    const text = $("ss_query").value.trim();
    const img = state.lastQueryImage;
    try {
        if (text && img) { await searchHybrid(text, img); return; }
        if (img) {
            if (state.useCaption) await searchImageToText(img);
            else await searchByImage(img);
            return;
        }
        if (!text) {
            toast(S("need_input"));
            $("ss_query").focus();
            return;
        }
        if (state.useCaption) await searchByCaption(text);
        else await searchByText(text);
    } catch (e) { toast(errText(e), true); hideProgress(); }
}

/**
 * 查文本索引该用哪条查询前缀。
 * 文档侧前缀相同 = 同一个索引空间：检索 / 问答 / 事实核查 / 代码检索 四种查询写法
 * 都能直接用在同一份文档向量上，用户换写法只是想换一种"问法"，不必重建。
 * 空间不同说明索引还是按旧任务建的，只能沿用它的查询前缀（结果摘要里会标出来）。
 */
function queryPrefixFor(index) {
    const cur = getTaskPrefixes();
    if (!index || !index.space || cur.doc === index.space) return cur.query;
    return index.queryPrefix || cur.query;
}

// 文本检索的另一条路：直接比对 caption / 文档向量（不依赖图像缓存）
async function searchByCaption(q) {
    const text = String(q || "").trim();
    if (!text) { toast(S("need_query")); return; }
    await ensureBackendReady();
    // 只查已勾选目录的条目：文本索引是全局单份，未勾选目录的条目会混进来
    const index = await captionIndex();
    if (!index || !index.count) {
        toast(S("text_index_empty"), true);
        return;
    }

    showProgress(S("progress_encode_query"), 0.4);
    try {
        // 前缀由索引空间 + 当前查询写法决定，见 queryPrefixFor()
        const [vec] = await embedTexts([queryPrefixFor(index) + text]);
        if (!vec) throw new Error(S("err_query_embed"));
        // 先取全部命中（不截断），做文件级聚合后再截：
        // 一个文档切了 20 片时，若先截 top50 再聚合，容易出现"同一文件的十几片霸榜"。
        const raw = rank(vec, index, state.thTxt, index.count);
        const groups = groupHits(raw, index.items);
        const hits = groups.slice(0, state.topk);
        const pieces = raw.length;
        const extra = pieces > groups.length ? S("folded").replace("{n}", String(pieces - groups.length)) : "";
        const byTask = index.taskMismatch
            ? S("built_by").replace("{name}", taskLabelOf(index.taskId, index.taskName, true) || S("old_prefix"))
            : "";
        renderResults(
            hits,
            S("note_text_search").replace("{q}", text).replace("{hits}", String(hits.length))
                .replace("{total}", String(groups.length)).replace("{th}", String(state.thTxt))
                .replace("{extra}", extra).replace("{byTask}", byTask),
        );
    } finally {
        setTimeout(hideProgress, 200);
    }
}

/**
 * 聚类 / 分类共用的索引选择：优先图像（取项数最多的一档），没有图像再退到文本索引。
 * 图像按"最大的一档 token 预算"取，是因为跨档位的向量基准不同，混在一起会按档位分裂。
 * 返回的文本索引自带 space / queryPrefix / taskId —— 后续查询编码、提示文案都以索引为准。
 */
async function pickAnalysisIndex() {
    if (!state.useCaption) {
        const img = await buildIndex();
        if (img.count) {
            const g = [...img.groups].sort((a, b) => b.count - a.count)[0];
            return {
                index: g,
                source: "image",
                extra: img.groups.length > 1 ? S("only_budget").replace("{b}", String(g.budget || "?")) : "",
            };
        }
    }
    // 文本索引同样只取已勾选目录的部分，否则聚类/分类会把没勾选的目录也带进来
    const t = await captionIndex();
    if (!t || !t.count) return { index: null, source: "", extra: "" };
    return { index: t, source: "text", extra: S("text_index_suffix") };
}

/**
 * 文本索引不是按当前分析任务建的时，提示"换个任务重建更准"——但结果照样可用，
 * 所以只作尾注，不拦着不让看。判断依据是索引自己的 taskId，不是左栏下拉框。
 */
function rebuildHint(index, source, taskId, taskLabel) {
    if (source !== "text" || index.taskId === taskId) return "";
    const name = taskLabelOf(index.taskId, index.taskName, true) || S("old_prefix");
    return S("rebuild_hint").replace("{name}", name).replace("{task}", taskLabel);
}

/**
 * 聚类：不靠查询词，把本来就相似的内容自动分组。
 * 文本索引直接聚，但要提示任务类型——用「聚类」前缀重建过的索引聚出来最干净。
 */
async function runCluster() {
    if (state.busy) { toast(S("busy_encoding")); return; }
    state.busy = true;
    showProgress(S("progress_prepare_cluster"), 0.05);
    try {
        await ensureBackendReady();
        const { index, source, extra } = await pickAnalysisIndex();
        if (!index) { toast(NO_INDEX_MSG(), true); return; }

        const th = state.clusterTh;
        const res = await clusterIndex(index, {
            threshold: th,
            onProgress: (p) => showProgress(
                S("progress_cluster").replace("{done}", String(p.done)).replace("{total}", String(p.total))
                    .replace("{n}", String(p.clusters)),
                p.total ? 0.1 + (p.done / p.total) * 0.85 : 0.5,
            ),
        });
        res.index = index;
        res.source = source;
        const many = res.groups.filter((g) => g.size > 1);
        renderClusters(res, S("note_cluster").replace("{n}", String(many.length))
            .replace("{c}", String(res.count)).replace("{th}", String(th))
            + (res.truncated ? S("sampled") : "") + extra + rebuildHint(index, source, "clustering", S("cluster_label")));
    } catch (e) {
        toast(errText(e), true);
    } finally {
        state.busy = false;
        setTimeout(hideProgress, 200);
    }
}

// 分类标签：逗号 / 顿号 / 分号 / 换行都算分隔符；去重后保持输入顺序
const LABEL_SPLIT = /[,，、;；\n\r]+/;
function parseLabels() {
    const raw = ($("ss_labels").value || "").split(LABEL_SPLIT).map((x) => x.trim()).filter(Boolean);
    return [...new Set(raw)];
}

/**
 * 零样本分类：把每个标签编码成一条向量，内容归到最像的标签下。
 * 不需要训练、也不需要事先标注 —— EmbeddingGemma 的图像/文本在同一个空间里，
 * 标签文本和内容向量直接算余弦就等价于"最像哪一类"。
 *
 * 标签前缀必须和索引对齐，这是这里最容易出错的一步：
 *   · 文本索引 —— 和索引同一个空间就用当前的查询写法（检索系四类共用文档向量），
 *     否则沿用索引建时的查询前缀；拿另一个空间的前缀编标签，等于跨子空间比距离，
 *     分数会整体偏低、边界也会偏。
 *   · 图像索引 —— 图像向量本身不带前缀，标签固定用跨模态的检索前缀（与文本找图一致）。
 */
async function runClassify() {
    if (state.busy) { toast(S("busy_encoding")); return; }
    const labels = parseLabels();
    if (labels.length < 2) {
        toast(S("labels_need_two"), true);
        $("ss_labels").focus();
        return;
    }
    state.busy = true;
    showProgress(S("progress_prepare_classify"), 0.05);
    try {
        await ensureBackendReady();
        const { index, source, extra } = await pickAnalysisIndex();
        if (!index) { toast(NO_INDEX_MSG(), true); return; }

        showProgress(S("progress_encode_labels"), 0.15);
        // 标签必须落在索引所在的空间里，规则与文本检索一致（见 queryPrefixFor）；
        // 图像向量不带前缀，标签固定用跨模态的检索前缀
        const labelPrefix = source === "text"
            ? queryPrefixFor(index)
            : getTaskPrefixes("search").query;
        const vecs = await embedTexts(labels.map((l) => labelPrefix + l));
        const dim = index.dim;
        const used = [];
        labels.forEach((label, i) => {
            const v = vecs[i];
            if (!v || v.length !== dim) return;
            used.push({ label, vec: unitVec(v, dim) });
        });
        if (!used.length) throw new Error(S("err_label_embed"));

        // 低于分类阈值的不硬塞进某一类：宁可进「未匹配」，也不要给用户一个错标签
        const th = state.classifyTh;
        const out = await classifyIndex(index, used, {
            threshold: th,
            onProgress: (p) => showProgress(
                S("progress_classify").replace("{done}", String(p.done)).replace("{total}", String(p.total)),
                p.total ? 0.2 + (p.done / p.total) * 0.75 : 0.5,
            ),
        });
        const res = { groups: out.groups, count: out.count, dim, source, index, named: true };
        renderClusters(res, S("note_classify").replace("{n}", String(used.length)).replace("{c}", String(out.count))
            + S("classify_below").replace("{th}", String(th)) + extra
            + rebuildHint(index, source, "classification", S("classify_label")));
    } catch (e) {
        toast(errText(e), true);
    } finally {
        state.busy = false;
        setTimeout(hideProgress, 200);
    }
}

// ---------------------------------------------------------------- 界面绑定

// 阈值与条数只影响过滤和截断，已载入的向量索引不受影响，所以改完不重建、只落盘
//
// 绑过的条目记在 numberPairs 里（state 键 → 写值函数）：「还原默认值」照着这张表
// 回写，就不用再抄一遍六个 id，也不会出现两边对不上的情况。
const numberPairs = new Map();

function bindNumberPair(rangeId, numId, key) {
    const range = $(rangeId);
    const num = $(numId);
    const apply = (v) => {
        let n = Number(v);
        if (!Number.isFinite(n)) n = Number(range.min);
        n = Math.max(Number(range.min), Math.min(Number(range.max), n));
        range.value = n;
        num.value = n;
        state[key] = n;
        saveSettings();
    };
    range.value = state[key];
    num.value = state[key];
    range.addEventListener("input", () => apply(range.value));
    num.addEventListener("change", () => apply(num.value));
    numberPairs.set(key, apply);
}

/** 检索设置的数值项恢复出厂值；任务类型与分类标签不动（换任务等于换索引空间） */
function resetSearchDefaults() {
    let ragChanged = false;
    for (const [key, apply] of numberPairs) {
        if (!(key in DEFAULTS)) continue;
        const before = state[key];
        apply(DEFAULTS[key]);
        if (key === "ragLen" && state.ragLen !== before) ragChanged = true;
    }
    saveSettings();
    // 切片长度变了，旧片段边界就对不上，得提示重建
    if (ragChanged) invalidateTextIndex();
    toast(S(ragChanged ? "reset_done_rebuild" : "reset_done"));
}

// 搜索框里的查询图槽：同一格内切换两种状态 —— 空着显示图片图标，选好图换成缩略图（带 ✕）
async function setQueryImage(path) {
    const slot = $("ss_img_slot");
    const icon = $("ss_img_icon");
    const thumb = $("ss_img_thumb");
    const clear = $("ss_img_clear");
    state.lastQueryImage = path || "";
    if (!path) {
        thumb.hidden = true;
        thumb.removeAttribute("src");
        thumb.removeAttribute("title");
        icon.hidden = false;
        clear.hidden = true;
        slot.classList.remove("has-img");
        slot.title = S("qimg_slot_title");
        return;
    }
    // 查询图通常在缓存目录之外：单独把它所在目录挂上，缩略图才能直接引用
    const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    if (cut > 0) await ensureMount(path.slice(0, cut));
    const url = imageUrlOf(path);
    if (url) {
        thumb.src = url;
        thumb.title = S("qimg_thumb_title").replace("{path}", path);
        thumb.hidden = false;
        icon.hidden = true;
    } else {
        // 挂载失败也别把槽弄空：留着图标，至少能再点一次换图
        thumb.hidden = true;
        icon.hidden = false;
    }
    clear.hidden = false;
    slot.classList.toggle("has-img", !!url);
    slot.title = S("qimg_slot_current").replace("{path}", path);
}

// 选图：拿到路径后先挂到查询图槽，再立刻按当前输入检索一次
// （输入框里有文字时这一下就是图文联合检索）
async function pickImageFlow() {
    let path = "";
    try {
        const sel = await Neutralino.os.showOpenDialog(S("pick_image_dialog"), {
            filters: [{ name: S("pick_image_filter"), extensions: ["jpg", "jpeg", "png", "webp", "bmp"] }],
        });
        path = Array.isArray(sel) ? sel[0] : sel;
    } catch (e) { return; }        // 取消
    if (!path) return;
    await setQueryImage(path);
    await runSearch();
}

function setupUI() {
    $("ss_add_row").addEventListener("click", addDraftRow);

    $("ss_build").addEventListener("click", async () => {
        if (state.busy) { toast(S("busy_encoding")); return; }
        try { await buildAll(); } catch (e) { toast(errText(e), true); hideProgress(); }
    });

    $("ss_search").addEventListener("click", runSearch);

    $("ss_query").addEventListener("keydown", (e) => {
        if (e.key === "Enter") $("ss_search").click();
    });

    // 图槽：点击（或键盘空格/回车）= 选 / 换一张图；✕ = 清掉它，槽回到图标状态
    const openPicker = async () => {
        if (state.busy) { toast(S("busy_encoding")); return; }
        try { await pickImageFlow(); } catch (e) { toast(errText(e), true); hideProgress(); }
    };
    $("ss_img_slot").addEventListener("click", openPicker);
    $("ss_img_slot").addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPicker(); return; }
        // 键盘也能清掉查询图，不必去点那个 14px 的小叉
        if ((e.key === "Delete" || e.key === "Backspace") && state.lastQueryImage) {
            e.preventDefault();
            setQueryImage("");
        }
    });
    $("ss_img_clear").addEventListener("click", async (e) => {
        e.stopPropagation();
        await setQueryImage("");
        $("ss_query").focus();
    });

    $("ss_cluster").addEventListener("click", runCluster);
    $("ss_classify").addEventListener("click", runClassify);

    $("ss_env_recheck").addEventListener("click", recheckEnv);
    // 展开 / 收起环境详情
    $("ss_env_toggle").addEventListener("click", () => {
        const body = $("ss_env_body");
        body.hidden = !body.hidden;
        $("ss_env_toggle").textContent = body.hidden ? S("env_details") : S("env_collapse");
    });

    bindNumberPair("ss_topk_range", "ss_topk", "topk");
    bindNumberPair("ss_th_img_range", "ss_th_img", "thImg");
    bindNumberPair("ss_th_txtimg_range", "ss_th_txtimg", "thTxtImg");
    bindNumberPair("ss_th_txt_range", "ss_th_txt", "thTxt");
    bindNumberPair("ss_cluster_th_range", "ss_cluster_th", "clusterTh");
    bindNumberPair("ss_rag_len_range", "ss_rag_len", "ragLen");
    $("ss_reset").addEventListener("click", resetSearchDefaults);
    // 切片长度改了，旧片段边界对不上：丢掉文本视图，提示重建
    $("ss_rag_len").addEventListener("change", () => {
        invalidateTextIndex();
        toast(S("rag_changed"));
    });

    // 文本任务：官方 7 类，按"文档向量能不能共用"分成两族，界面上直接分组
    // （检索系 4 类共用文档前缀，切查询写法不动向量；对称 3 类各自一套）。
    const taskSel = $("ss_task");
    const customInput = $("ss_task_custom");
    const groups = new Map();
    for (const f of TASK_FAMILIES) {
        const g = document.createElement("optgroup");
        g.label = familyLabelOf(f.id);
        taskSel.appendChild(g);
        groups.set(f.id, g);
    }
    for (const task of TEXT_TASKS) {
        const o = document.createElement("option");
        o.value = task.id;
        o.textContent = taskLabelOf(task.id);
        (groups.get(task.family) || taskSel).appendChild(o);
    }
    const customGroup = document.createElement("optgroup");
    customGroup.label = S("task_custom_group");
    taskSel.appendChild(customGroup);
    const customOpt = document.createElement("option");
    customOpt.value = "custom";
    customOpt.textContent = S("task_custom_opt");
    customGroup.appendChild(customOpt);
    taskSel.value = getTextTaskId();
    customInput.value = getCustomTaskName();
    customInput.hidden = getTextTaskId() !== "custom";
    updateTaskHint();

    const applyTask = async () => {
        if (state.busy) { taskSel.value = getTextTaskId(); toast(S("task_busy")); return; }
        if (taskSel.value === "custom" && !customInput.value.trim()) {
            customInput.hidden = false;
            customInput.focus();
            return;
        }
        // 要不要重建，看文档侧前缀有没有变：检索系内部切换只是换查询写法
        let prevSpace = "";
        try { prevSpace = (await textCacheStats()).space || ""; } catch (e) { /* 读不到就当需要重建 */ }
        const id = setTextTask(taskSel.value, customInput.value);
        taskSel.value = id;
        customInput.hidden = id !== "custom";
        saveSettings();
        const sameSpace = !!prevSpace && prevSpace === docSpaceOf();
        // 同空间只换了查询写法：索引里的向量和前缀都还能用，不必丢掉重新载入
        // （文本索引动辄上千万向量，重读一次要几秒）。只有空间真的变了才失效。
        if (prevSpace && !sameSpace) invalidateTextIndex();
        updateTaskHint();
        renderEnv();
        toast(!prevSpace
            ? S("task_done_new")
            : sameSpace
                ? S("task_done_same")
                : S("task_done_rebuild"));
    };
    taskSel.addEventListener("change", applyTask);
    customInput.addEventListener("change", applyTask);
    customInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); applyTask(); } });

    // 目录表：拖动排序（拖动能力绑在每行的 ⋮⋮ 上，这里只挂一次容器级落点处理）
    folderDrag.bindTable($("ss_folders"));

    const labelsInput = $("ss_labels");
    labelsInput.value = state.labels || "";
    labelsInput.addEventListener("change", () => {
        state.labels = labelsInput.value;
        saveSettings();
    });

    const capChk = $("ss_use_caption");
    capChk.checked = state.useCaption;
    // 这个开关只决定"查不查图像向量"，不碰文本缓存：
    // 文本索引里 caption 与文档一直都在，切换只是换检索范围，不需要重建，更不该清空。
    capChk.addEventListener("change", async () => {
        state.useCaption = capChk.checked;
        saveSettings();
        if (!state.useCaption) return;
        // 已有文本索引就直接沿用；只有确实没有索引时才提示去编码
        let count = 0;
        try { count = (await textCacheStats()).count || 0; } catch (e) { /* 读不到按没有处理 */ }
        if (count) {
            toast(S("caption_mode_on_reuse").replace("{n}", String(count)));
        } else {
            toast(S("caption_mode_on"));
        }
    });

    // 拖拽图片入窗口直接以图搜图
    const app = document.querySelector(".ss-app");
    let dragDepth = 0;
    app.addEventListener("dragenter", (e) => { e.preventDefault(); dragDepth++; app.classList.add("ss-dragging"); });
    app.addEventListener("dragover", (e) => e.preventDefault());
    app.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; app.classList.remove("ss-dragging"); } });
    app.addEventListener("drop", async (e) => {
        e.preventDefault();
        dragDepth = 0;
        app.classList.remove("ss-dragging");
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (!f) return;
        // WebView 拖入的文件拿不到真实路径，只能提示走按钮选择
        toast(S("drop_no_path"));
    });
}

/** 读取主窗口传来的初始图片；读后即删，避免下次打开误用旧图。 */
async function takeSeedImage() {
    try {
        const seed = await Neutralino.storage.getData("semantic_search_init_data");
        // storage 对不存在的键会报错；只有读到实际数据时才删除。
        if (seed !== null && seed !== undefined) {
            try {
                await Neutralino.storage.removeData("semantic_search_init_data");
            } catch (e) {
                console.warn("语义搜索初始图片清理失败", e);
            }
        }
        if (seed) return seed;
    } catch (e) { /* 兼容 storage 不可用的启动环境 */ }
    // 兼容旧版主窗口仍通过查询参数传图的情况。
    return new URLSearchParams(window.location.search).get("image") || "";
}

/** 初始化：设置 → 环境 → 目录 → 界面 */
export async function initSemanticSearch() {
    await loadSettings();
    setupUI();
    // 预处理器读图时优先走已挂载的本地 URL（比 IPC 传整文件快得多）；
    // 解析器每次调用都读实时挂载表，所以在这里注册一次就够。
    setImageUrlResolver(imageUrlOf);
    renderEnv();
    await recheckEnv();
    await refreshFolders();
    $("ss_summary").textContent = state.folders.length
        ? S("summary_cached_dirs").replace("{n}", String(state.folders.filter((f) => f.enabled).length))
        : S("not_searched");

    // 从主程序带过来的选中图：直接以图搜图，省去再选一次文件
    const seed = await takeSeedImage();
    if (seed) {
        $("ss_summary").textContent = S("summary_seed").replace("{name}", baseName(seed));
        try {
            await setQueryImage(seed);      // 槽里留下缩略图，之后可以重复用
            await searchByImage(seed);
        } catch (e) {
            toast(errText(e), true);
            hideProgress();
        }
    }
}
