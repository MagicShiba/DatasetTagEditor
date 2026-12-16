// extensions.js - 应用扩展注册表与 Neutralino 子窗口启动器
//
// 扩展的页面、窗口参数和运行依赖集中登记。业务模块仍负责自己的初始化和后端，
// 这里只管理扩展的入口，避免主窗口为每个工具重复拼接 window.create 参数。

import { t, tf } from "./i18n.js";
import { errText } from "./utils.js";

const EXTENSIONS = Object.freeze({
    bboxStudio: {
        page: "/bbox_studio.html",
        titleKey: "extra_tools.bbox_studio_title",
        windowArg: "bbox_studio",
        width: 1280, height: 800, minWidth: 560, minHeight: 360,
    },
    similarFinder: {
        page: "/similar_finder.html",
        titleKey: "extra_tools.similar_finder_title",
        windowArg: "similar_finder",
        width: 1360, height: 860, minWidth: 900, minHeight: 560,
        requires: ["simindex"],
    },
    semanticSearch: {
        page: "/semantic_search.html",
        titleKey: "extra_tools.semantic_search_title",
        windowArg: "semantic_search",
        width: 1180, height: 820, minWidth: 900, minHeight: 560,
        requires: ["llama-server", "embedding-model"],
    },
});

export function getExtension(id) {
    return EXTENSIONS[id] || null;
}

export function listExtensions() {
    return Object.entries(EXTENSIONS).map(([id, definition]) => ({ id, ...definition, requires: [...(definition.requires || [])] }));
}

/**
 * 打开一个注册过的应用级扩展窗口。
 * prepare 在创建窗口前写入一次性初始数据，例如画板和语义搜索的当前图像。
 */
export async function openExtensionWindow(id, { prepare } = {}) {
    const definition = getExtension(id);
    if (!definition) throw new Error(`未知扩展：${id}`);
    if (prepare) await prepare();

    try {
        const parentPid = await Neutralino.app.getProcessId();
        const query = `?parentPid=${parentPid}`;
        await Neutralino.window.create(`${definition.page}${query}`, {
            title: t(definition.titleKey),
            width: definition.width,
            height: definition.height,
            minWidth: definition.minWidth,
            minHeight: definition.minHeight,
            enableInspector: true,
            borderless: true,
            resizable: false,
            maximizable: true,
            hidden: true,
            exitProcessOnClose: true,
            processArgs: `--window=${definition.windowArg}_${Date.now()}`,
        });
    } catch (e) {
        throw new Error(tf("extra_tools.open_failed", { name: t(definition.titleKey) }) + errText(e));
    }
}
