// pipeline.h - 扫描管线（CLI 与本地服务共用）
#pragma once

#include "store.h"
#include "cluster.h"

#include <string>
#include <vector>
#include <cstdint>

struct ScanStats {
    size_t images = 0;
    size_t cached = 0;
    size_t hashed = 0;
    size_t failed = 0;
    size_t groups = 0;
    size_t deleteCandidates = 0;
    size_t skippedDirs = 0;
    uint64_t reclaimBytes = 0;
    uint64_t walkMs = 0, hashMs = 0, clusterMs = 0;
    int threads = 0;

    int mode = 2;
    std::string modeName;
    int ph = 0, dh = 0, wh = 0, colorPct = 0;
};

struct GroupOut {
    bool exact = false;
    int maxDist = 0;
    int keep = -1;          // recs 下标；-1 表示不需要保留（受保护副本已存在）
    size_t deletable = 0;
    bool hasProtected = false;
    uint64_t reclaim = 0;
    std::vector<int> order; // recs 下标，已按保留优先级排序
};

// 进度回调：phase = walk / hash / cluster
class ProgressSink {
public:
    virtual ~ProgressSink() {}
    virtual void onProgress(const char* /*phase*/, size_t /*done*/, size_t /*total*/) {}

    // 当前正在处理的文件。用来让界面证明"确实在动"：单张大图解码要几百毫秒，
    // 只靠 done/total 在几万张规模下会长时间看不出变化。
    // elapsedMs 是这张图已经耗时多少毫秒。
    virtual void onCurrent(const std::wstring& /*path*/, uint32_t /*elapsedMs*/) {}

    virtual bool cancelled() { return false; }
};

struct ScanOutcome {
    std::vector<ImageRec> recs;
    std::vector<GroupOut> groups;
    ScanStats st;
    bool cancelled = false;
};

// 同步执行一次扫描；返回空串表示成功，否则为错误描述
std::string runScan(const ScanOptions& opt, ProgressSink* sink, ScanOutcome& out);

// 把结果写成 JSON 文件（组、成员、角色、耗时）
bool writeResultJson(const std::wstring& file, const ScanOptions& opt, const ScanOutcome& out);

// 组内排序：受保护优先 -> 根目录优先级 -> 像素数 -> 字节数 -> 路径
bool keeperLess(const std::vector<ImageRec>& recs, int a, int b);

std::string humanBytes(uint64_t b);
