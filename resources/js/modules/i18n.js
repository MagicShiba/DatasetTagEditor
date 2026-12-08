// i18n.js - 中英文翻译（语言包从 {NL_PATH}/resources/locales/ 目录下的标准 TOML 文件动态加载）
// 说明：语言包文件放在应用目录的 resources/locales 子文件夹内（zh.toml / en.toml），便于用户直接编辑。
//       语言包使用标准 TOML 格式（[分区] + 键值对），解析后展开为 "分区.键" 的扁平键；
//       若某个键在语言包中缺失，则回退为键本身。
// 多语言支持：不限于 zh/en。将任意语言标签规范化为基础语言代码（如 zh-TW -> zh、ja-JP -> ja），
//       语言包缺失时按回退链 目标语言 -> en -> zh 依次降级；settings 界面的语言下拉框会自动列出
//       locales 目录下已存在的语言包文件，无需改代码即可添加新语言。

import { parse } from "../vendor/smol-toml.mjs";
import { normalizePath } from "./utils.js";

let _lang = "zh";

// 语言包缓存 { lang: { key: value } }
const packs = {};

// 已发现的语言包列表 [{ code, name }]（供设置界面的语言下拉框使用）
let availableLangs = [];

// 语言包目录（应用目录下的 resources/locales 子文件夹，与构建时 copyItems 输出路径一致）
function localesDir() {
    return normalizePath(`${NL_PATH}/resources/locales`);
}

// 将 TOML 解析出的嵌套对象展开为 "分区.键" 的扁平对象
function flatten(obj, prefix = "") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === "object" && !Array.isArray(v)) {
            Object.assign(out, flatten(v, key));
        } else {
            out[key] = v;
        }
    }
    return out;
}

// 将语言标签规范化为基础语言代码（去掉地区/脚本后缀，如 zh-TW -> zh、ja-JP -> ja、en-US -> en）
function normalizeLang(lang) {
    const s = String(lang || "").toLowerCase().trim();
    if (!s) return "";
    return s.split(/[-_]/)[0];
}

// 解析语言设置：auto 时根据系统语言决定（任意语言代码均支持，不限于 zh/en）
export function resolveLang(lang) {
    let target;
    if (lang === "auto" || !lang) {
        target = normalizeLang(navigator.language || navigator.userLanguage || "");
        if (!target) target = "en";
    } else {
        target = normalizeLang(lang);
    }
    return target || "en";
}

// 读取并解析单个语言包文件，失败或为空时返回 null
async function loadPackFile(code) {
    try {
        const file = normalizePath(`${localesDir()}/${code}.toml`);
        const text = await Neutralino.filesystem.readFile(file);
        const flat = flatten(parse(text));
        return Object.keys(flat).length > 0 ? flat : null;
    } catch (e) {
        return null;
    }
}

// 读取并缓存指定语言包；目标语言缺失时按回退链 en -> zh 降级
export async function loadLangPack(lang) {
    const code = normalizeLang(lang) || "en";
    if (packs[code]) return packs[code];
    // 依次尝试：目标语言 -> en -> zh（已加载或可加载者优先）
    const chain = [...new Set([code, "en", "zh"])];
    let pack = null;
    for (const c of chain) {
        if (packs[c]) { pack = packs[c]; break; }
        pack = await loadPackFile(c);
        if (pack) { packs[c] = pack; break; }
    }
    packs[code] = pack || {};
    return packs[code];
}

// 翻译函数：当前语言包优先，缺键时回退英文包，再回退为键本身
export function t(key) {
    const pack = packs[_lang];
    if (pack && pack[key] !== undefined) return pack[key];
    const en = packs["en"];
    if (en && en[key] !== undefined) return en[key];
    return key;
}

// 带占位符的翻译：tf("file_ops.selected_count", { n: 3 })
// 模板中的 {name} 按参数替换，未提供对应参数时原样保留
export function tf(key, params) {
    return t(key).replace(/\{(\w+)\}/g, (m, name) =>
        params && name in params ? String(params[name]) : m);
}

// 设置语言：auto 会被解析为实际语言
export function setLang(lang) {
    _lang = resolveLang(lang);
}

// ---------------- 用户自定义名称的多语言解析 ----------------
// 写法：语言:文本，多段用 | 分隔（语言标记兼容 zh-CN / en_US 等）
// 例：zh:本地模型|en:Local model
const NAME_SEGMENT_RE = /^([A-Za-z]{2,3}(?:[-_][A-Za-z]{2,4})?)\s*:\s*(.+)$/;

// 解析名称为语言段 [{ label, lang, text }]；不是多语言写法时返回 null。
// 只有一段且语言不是 zh / en 时按普通名称处理（避免 "note:xxx"、"API:xxx" 被误解析）
function parseName(name) {
    const segments = String(name ?? "").split("|").map(part => {
        const m = NAME_SEGMENT_RE.exec(part.trim());
        return m ? { label: m[1], lang: normalizeLang(m[1]), text: m[2].trim() } : null;
    });
    if (segments.some(s => !s)) return null;
    if (segments.length === 1 && segments[0].lang !== "zh" && segments[0].lang !== "en") return null;
    return segments;
}

// 取名称在当前语言下的显示文本：不是多语言写法时原样返回。
// 与界面语言切换一致：中文系回落 zh，其它语言回落 en，都没有时取第一段
export function tName(name) {
    const raw = String(name ?? "").trim();
    const segments = parseName(raw);
    if (!segments) return raw;
    const find = code => segments.find(s => s.lang === code);
    return (find(_lang) || find(_lang.startsWith("zh") ? "zh" : "en") || segments[0]).text;
}

// 复制条目时追加后缀：多语言名称逐段追加，保持写法有效
// 例：zh:本地模型|en:Local model + 副本 -> zh:本地模型 副本|en:Local model 副本
export function appendNameSuffix(name, suffix) {
    const raw = String(name ?? "").trim();
    const segments = parseName(raw);
    if (!segments) return `${raw} ${suffix}`.trim();
    return segments.map(s => `${s.label}:${s.text} ${suffix}`).join("|");
}

// 发现 locales 目录下可用的语言包（按 .toml 文件，按基础语言代码去重），
// 语言显示名优先取语言包内 [meta] name，否则回退为代码本身
export async function discoverLanguages() {
    try {
        const dir = normalizePath(localesDir());
        const entries = await Neutralino.filesystem.readDirectory(dir);
        const seen = new Set();
        const langs = [];
        for (const e of entries) {
            if (e.type !== "FILE") continue;
            const m = /^([A-Za-z]{2,3}(?:[-_][A-Za-z]{2,4})?)\.toml$/.exec(e.entry);
            if (!m) continue;
            const code = normalizeLang(m[1]);
            if (!code || seen.has(code)) continue;
            seen.add(code);
            let name = code;
            try {
                const text = await Neutralino.filesystem.readFile(normalizePath(`${dir}/${e.entry}`));
                const meta = parse(text).meta;
                if (meta && meta.name) name = String(meta.name);
            } catch (e2) { /* 使用代码作为显示名 */ }
            langs.push({ code, name });
        }
        // 保证 zh / en 作为回退语言始终可用
        for (const c of ["zh", "en"]) {
            if (!langs.some(l => l.code === c)) langs.unshift({ code: c, name: c === "zh" ? "中文" : "English" });
        }
        langs.sort((a, b) => {
            const rank = c => c === "zh" ? 0 : c === "en" ? 1 : 2;
            return rank(a.code) - rank(b.code) || a.code.localeCompare(b.code);
        });
        availableLangs = langs;
    } catch (e) {
        // 读不到 locales 目录（或没有 Neutralino）：退回两门内置语言
        availableLangs = [
            { code: "zh", name: "中文" },
            { code: "en", name: "English" },
        ];
    }
    return availableLangs;
}

// 获取已发现的语言包列表（供设置界面的语言下拉框使用）
export function getAvailableLanguages() {
    return availableLangs;
}

export async function applyI18n() {
    // 确保语言包已加载
    await loadLangPack(_lang);
    // 更新所有 data-i18n 元素的文本
    document.querySelectorAll("[data-i18n]").forEach(el => {
        el.innerHTML = t(el.getAttribute("data-i18n"));
    });
    // 更新 placeholder
    document.querySelectorAll("[data-i18n-placeholder]").forEach(el => {
        el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
    });
    // 更新 title
    document.querySelectorAll("[data-i18n-title]").forEach(el => {
        el.setAttribute("title", t(el.getAttribute("data-i18n-title")));
    });
    // 更新 aria-label（纯图标的按钮、分组容器）
    document.querySelectorAll("[data-i18n-aria-label]").forEach(el => {
        el.setAttribute("aria-label", t(el.getAttribute("data-i18n-aria-label")));
    });
}