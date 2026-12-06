// store.h - 目录遍历与哈希索引缓存
#pragma once

#include "common.h"
#include "cluster.h"      // ScanOptions 里带 Preset

#include <string>
#include <vector>
#include <unordered_map>

struct RootCfg {
    std::wstring path;
    bool prot = false;   // 受保护目录：文件不参与自动删除
    bool main = false;   // 启用主目录时，只输出含主目录成员的重复组
    bool scanLevel = true;   // 扫描根目录本层文件
    bool scanChildren = true; // 递归扫描子目录
    bool uniqueOnly = false; // 重复项优先清理，其他位置无副本时仍保留最后一份
};

using IndexMap = std::unordered_map<std::wstring, ImageRec>;

struct ScanOptions {
    IndexMap* memoryIndex = nullptr; // serve 模式：索引只留内存，由前端负责落盘（CLI 走 cacheDir）
    std::vector<RootCfg> roots;
    std::vector<std::wstring> exPaths;   // 绝对路径排除（整棵跳过）
    std::vector<std::wstring> exNames;   // 目录名通配排除，如 *_备份
    std::wstring cacheDir;
    // 0=完全一致（逐字节） 1=几乎完全一致 2=几乎一致 3=标准 4=宽松 5=构图相似
    int  mode = 3;
    // 完全一致档：只比对文件内容，不做感知哈希聚类（阈值与 customTh 都不参与）
    bool exactOnly = false;
    // 自定义阈值：customTh 为真时忽略 mode 预设，直接用 th（各项 -1 表示不参与判定）
    bool   customTh = false;
    Preset th{"自定义", -1, -1, -1, -1};
    int  threads = 0;       // 0 = 自动
    bool useCache = true;
    bool keepSecondary = false;  // 受保护副本存在时，是否仍额外保留一份非受保护文件
};

struct WalkStats {
    size_t files = 0;         // 命中图片文件数
    size_t skippedDirs = 0;   // 被排除的目录数
};

// 递归遍历所有根目录，结果去重（同一文件归属最具体的根目录）
void walkAll(const ScanOptions& opt, std::vector<ImageRec>& out, WalkStats& st);

// 与磁盘 index.bin 完全相同的字节格式；解析失败不改动原索引。
bool decodeIndex(const std::string& bytes, IndexMap& out);
std::string encodeIndex(const IndexMap& index);

bool loadIndex(const std::wstring& file, IndexMap& out);
// 落盘一整份索引表（不再接收“本次扫描的 recs”：索引可能包含本次没扫到的目录）
bool saveIndex(const std::wstring& file, const IndexMap& index);
bool ensureDir(const std::wstring& dir);

// 逐字节比较两个文件内容（仅用于同尺寸候选，量很小）
bool sameContent(const std::wstring& a, const std::wstring& b);

// 读文件前 64KB 算 FNV-1a 指纹。用于"同尺寸"组内先分桶：
// 只对指纹相同的文件做全量比较，避免同尺寸组退化成 O(k^2) 次整文件读取。
bool fileHeadHash(const std::wstring& path, uint64_t& out);
