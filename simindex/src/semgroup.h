// semgroup.h - 语义（Embedding）相似分组
//
// 为什么放在后端算：全对比较是 O(n²) 次 768 维点积。纯 JS 实测约 110 万对/秒
// （没有任何可提前退出的条件，768 次乘加必须全算完），6000 张的 1800 万对要 16 秒，
// 3 万张要 6 分钟；同一个循环用 AVX2 + FMA + 多线程能到上亿对/秒，6000 张 0.2 秒内
// 就跑完。所以前端不再需要「超过 N 张就拒绝」的保护。
//
// 向量本身不走 HTTP：前端只传「哪个目录缓存、取第几行」，后端直接读
// cache/semantic/d_<hash>.vec（fp16 紧密排列，768 维 = 1536 字节/张），
// 省掉几十 MB 的序列化，也不用在后端复刻前端的路径规范化和 FNV-1a。
#pragma once

#include <atomic>
#include <string>
#include <vector>

#include "pipeline.h"   // ProgressSink

// 一份目录缓存里要取的若干行（行号来自 d_<hash>.json 清单里的 idx）
struct SemPickIn {
    std::string hash;
    std::vector<int> rows;
};

// 一组成员 + 组内相似度统计（最小/平均/最大余弦）
struct SemGroupOut {
    std::vector<int> members;   // 全局下标：按 picks 顺序展开、只算真正取到向量的那些
    float avg = 0, mn = 1, mx = 0;
};

struct SemGroupStats {
    size_t picked = 0;      // 请求取的行数
    size_t loaded = 0;      // 真正读到向量的行数
    size_t edges = 0;       // 过阈值的相似对数量
    int dim = 0;
    bool truncated = false; // 相似对过多被截断，结果不完整
    bool cancelled = false; // 中途被取消，groups 为空
    double msLoad = 0, msMatch = 0, msGroup = 0;
};

struct SemCancel {
    std::atomic<bool> flag{false};
};

// 同步执行一次语义分组。返回空串表示成功，否则是可直接显示的错误描述。
//
// cacheDir      : 语义检索的缓存目录（<应用根>/cache/semantic），由前端传入
// threshold     : 余弦阈值，0.6 ~ 0.99
// expectDim     : 向量维度（前端从缓存清单里拿到），<= 0 时用 768 兜底
// cancelled     : 中途取消返回 true，此时 groups 为空、stats 保留已完成的量
std::string runSemGroup(const std::wstring& cacheDir,
                        const std::vector<SemPickIn>& picks,
                        float threshold, int expectDim,
                        SemCancel& cancelled, SemGroupStats& st,
                        std::vector<SemGroupOut>& groups,
                        ProgressSink* sink);
