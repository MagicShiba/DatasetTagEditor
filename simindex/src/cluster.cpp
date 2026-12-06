// cluster.cpp
// 两段式：先用"尺寸"找出零误报的字节重复，再用感知哈希找近似重复。
// 规模在数万张以内时全对比较完全够用（3 万张 ≈ 1.5 亿对有效比较），
// 所以这里不加 BK-tree / 分桶索引，只用宽高比窗口把候选量压下来。

#include "cluster.h"
#include "store.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <numeric>
#include <thread>
#include <unordered_map>

namespace {

struct DSU {
    std::vector<int> p;
    explicit DSU(size_t n) : p(n) { std::iota(p.begin(), p.end(), 0); }
    int find(int x) {
        while (p[x] != x) { p[x] = p[p[x]]; x = p[x]; }
        return x;
    }
    void uni(int a, int b) {
        a = find(a); b = find(b);
        if (a != b) p[a] = b;
    }
};

inline int popcnt64(uint64_t v) {
#if defined(_M_X64) || defined(_M_AMD64)
    return (int)__popcnt64(v);
#else
    int c = 0;
    while (v) { v &= v - 1; c++; }
    return c;
#endif
}

// 圆形色相直方图的推土机距离（EMD）。
// 以前用的是直方图交集，对 30° 一档的硬边界太敏感：整体色相挪 15° 就可能让
// 主色整块掉进隔壁档，距离从 0.1 跳到 0.5。EMD 按"把像素搬几档"计代价，
// 偏移多少就付多少，曲线是连续的。
//
// 一维圆周上的最优传输有闭合解：Σ|S_i − median(S)|，S 是各档分界处的累积差。
// 归一化：除总质量 255，再除最大搬运量 6 档，结果落在 0..1。
inline float hueEmd(const ImageRec& a, const ImageRec& b) {
    int s[11];
    int acc = 0;
    for (int i = 0; i < 11; i++) {
        acc += (int)a.color[i] - (int)b.color[i];
        s[i] = acc;
    }
    int t[11];
    memcpy(t, s, sizeof(t));
    std::nth_element(t, t + 5, t + 11);   // 11 个元素的中位数
    const int med = t[5];
    int cost = 0;
    for (int i = 0; i < 11; i++) cost += std::abs(s[i] - med);
    return std::min(1.0f, (float)cost / 255.0f / 6.0f);
}

// 颜色差异：色相分布 62% + 亮度 23% + 饱和度 15%。
// 加饱和度是因为三种哈希都是灰度哈希，对"同色相但浓淡差很远"的图完全失明。
inline float colorDist(const ImageRec& a, const ImageRec& b) {
    if (!a.cflag || !b.cflag) return 0.0f;   // 任一为灰度图则不计颜色
    const float dv = std::abs((int)a.meanV - (int)b.meanV) / 255.0f;
    const float ds = std::abs((int)a.meanS - (int)b.meanS) / 255.0f;
    return 0.62f * hueEmd(a, b) + 0.23f * dv + 0.15f * ds;
}

}  // namespace

// 档位里的颜色阈值按新口径重新标定过：
// 0.15≈容忍 30° 以内的整体偏色，0.22≈50°，0.40≈90°，100 等于不设限。
//
// 0 档是真正的"完全一致"：四项阈值全 -1，buildGroups 于是跳过感知哈希，
// 只输出逐字节比对确认过的分组。以前 0 档是"三项哈希距离都为 0"，
// 那只是哈希碰撞意义上的相同——改一个像素、重新压一次 JPEG 都可能全 0，
// 差一点点但不是同一份文件也会被当成完全一致，所以整体后移一档。
Preset presetOf(int mode) {
    switch (mode) {
        case 0: return {"完全一致", -1, -1, -1, -1};
        case 1: return {"几乎完全一致", 0, 0, 0, 100};
        case 2: return {"几乎一致", 4, 6, 8, 15};
        case 3: return {"标准", 8, 10, 12, 22};
        case 4: return {"宽松", 12, 12, 16, 40};
        case 5: return {"构图相似", 16, 16, 20, 100};
        default: return {"标准", 8, 10, 12, 22};
    }
}

std::vector<Group> buildGroups(const std::vector<ImageRec>& recs, const Preset& ps,
                               const std::atomic<bool>* cancel) {
    const size_t n = recs.size();
    std::vector<Group> groups;
    if (n < 2) return groups;

    DSU dsu(n);
    // exactId[i] >= 0 表示该文件属于某个字节级重复组
    std::vector<int> exactId(n, -1);
    int nextExact = 0;

    // 聚类是纯 CPU 的 O(n^2)：3 万张同宽高比时约 4.5 亿次比较，单线程要几分钟，
    // 表现就是"进度条停在 95% 不动、CPU 吃满"。这里改成多线程分块。
    unsigned nt = 1;
    {
        unsigned hw = std::thread::hardware_concurrency();
        nt = hw ? hw : 1u;
        if (nt > 8) nt = 8;
        if (n < 1200) nt = 1;   // 规模小的时候并行开销反而更大
    }

    // ---------- 第一段：字节级重复 ----------
    {
        std::vector<int> order(n);
        std::iota(order.begin(), order.end(), 0);
        std::sort(order.begin(), order.end(), [&](int a, int b) {
            if (recs[a].size != recs[b].size) return recs[a].size < recs[b].size;
            return recs[a].path < recs[b].path;
        });

        // 先切出"同尺寸"区间，区间之间互不相干，可以放心并行
        std::vector<std::pair<size_t, size_t>> ranges;
        for (size_t i = 0; i < n;) {
            size_t j = i + 1;
            while (j < n && recs[order[j]].size == recs[order[i]].size) j++;
            if (j - i >= 2) ranges.emplace_back(i, j);
            i = j;
        }

        if (!ranges.empty()) {
            std::atomic<size_t> cur{0};
            std::mutex mu;
            auto work = [&]() {
                std::vector<std::pair<int, int>> edges;
                std::vector<int> bucket;
                std::unordered_map<uint64_t, std::vector<int>> byHead;
                for (;;) {
                    if (cancel && cancel->load()) return;
                    size_t k = cur.fetch_add(1);
                    if (k >= ranges.size()) return;
                    const size_t i0 = ranges[k].first, i1 = ranges[k].second;
                    edges.clear();
                    bucket.clear();
                    byHead.clear();

                    // 同尺寸只是必要条件，还要内容相同。先用前 64KB 指纹分桶：
                    // 批量导出、同机位截图这类"同尺寸但内容各异"的图很多，如果不分桶，
                    // bucket 会一路累积，退化成 O(k^2) 次整文件读取，几千张就卡死几分钟。
                    for (size_t p = i0; p < i1; p++) {
                        uint64_t hh = 0;
                        if (!fileHeadHash(recs[order[p]].path, hh)) continue;
                        byHead[hh].push_back(order[p]);
                    }

                    for (auto& kv : byHead) {
                        if (kv.second.size() < 2) continue;
                        bucket.clear();
                        for (int ci : kv.second) {
                            bool merged = false;
                            for (int rep : bucket) {
                                if (sameContent(recs[ci].path, recs[rep].path)) {
                                    edges.emplace_back(ci, rep);
                                    merged = true;
                                    break;
                                }
                            }
                            if (!merged) bucket.push_back(ci);
                        }
                    }

                    if (edges.empty()) continue;
                    std::lock_guard<std::mutex> lk(mu);
                    for (auto& e : edges) {
                        dsu.uni(e.first, e.second);
                        if (exactId[e.second] < 0) exactId[e.second] = nextExact++;
                        exactId[e.first] = exactId[e.second];
                    }
                }
            };
            std::vector<std::thread> ths;
            for (unsigned t = 0; t < nt; t++) ths.emplace_back(work);
            for (auto& t : ths) t.join();
        }
    }

    // ---------- 第二段：感知哈希 ----------
    // 四项全 -1 = 用户把所有条件都关了，只保留字节重复的分组
    const bool perceptual = ps.ph >= 0 || ps.dh >= 0 || ps.wh >= 0 || ps.colorPct >= 0;
    if (perceptual) {
        // 画面比例优先用 car（摘掉留边后的比例）：一张补成方形的导出图，文件比例
        // 已经变成 1:1，用 w/h 筛的话它连和原图的比较机会都没有。
        auto arOf = [](const ImageRec& r) {
            if (r.car > 0.05f) return (double)r.car;
            return (double)r.w / std::max<uint32_t>(1, r.h);
        };
        std::vector<int> order(n);
        std::iota(order.begin(), order.end(), 0);
        // 按宽高比排序，只在与当前项 AR 差异 < 12% 的窗口内比较
        std::sort(order.begin(), order.end(), [&](int a, int b) {
            double aa = arOf(recs[a]);
            double ab = arOf(recs[b]);
            if (aa != ab) return aa < ab;
            return recs[a].path < recs[b].path;
        });
        std::vector<double> ar(n);
        for (size_t k = 0; k < n; k++) ar[k] = arOf(recs[order[k]]);

        // 分块分配：每块负责 CHUNK 个 a，块内收集命中的对，块末一次性并入并查集。
        // 这样既保持了负载均衡（不同 a 的窗口长度差别很大），又限制了中间边集的内存。
        const size_t CHUNK = 256;
        const size_t nChunks = (n + CHUNK - 1) / CHUNK;
        std::atomic<size_t> chunkCur{0};
        std::mutex dsuM;

        auto work = [&]() {
            std::vector<std::pair<int, int>> edges;
            for (;;) {
                if (cancel && cancel->load()) return;
                size_t c = chunkCur.fetch_add(1);
                if (c >= nChunks) return;
                const size_t a0 = c * CHUNK;
                const size_t a1 = std::min(n, a0 + CHUNK);
                edges.clear();

                for (size_t a = a0; a < a1; a++) {
                    const ImageRec& ra = recs[order[a]];
                    for (size_t b = a + 1; b < n; b++) {
                        if (ar[b] > ar[a] * 1.12) break;
                        const ImageRec& rb = recs[order[b]];
                        // 每一项都可以单独关闭（-1）：关掉就等于这一项不设限
                        if (ps.ph >= 0 && popcnt64(ra.phash ^ rb.phash) > ps.ph) continue;
                        if (ps.dh >= 0 && popcnt64(ra.dhash ^ rb.dhash) > ps.dh) continue;
                        if (ps.wh >= 0 && popcnt64(ra.whash ^ rb.whash) > ps.wh) continue;
                        if (ps.colorPct >= 0 && colorDist(ra, rb) > ps.colorPct / 100.0f) continue;
                        edges.emplace_back(order[a], order[b]);
                    }
                }
                if (edges.empty()) continue;
                std::lock_guard<std::mutex> lk(dsuM);
                for (auto& e : edges) dsu.uni(e.first, e.second);
            }
        };

        std::vector<std::thread> ths;
        for (unsigned t = 0; t < nt; t++) ths.emplace_back(work);
        for (auto& t : ths) t.join();
    }

    // ---------- 收集分组 ----------
    std::vector<int> indexed(n, -1);
    std::vector<Group> tmp;
    for (size_t k = 0; k < n; k++) {
        int r = dsu.find((int)k);
        if (indexed[r] < 0) {
            indexed[r] = (int)tmp.size();
            tmp.push_back(Group{});
        }
        tmp[indexed[r]].members.push_back((int)k);
    }

    for (auto& g : tmp) {
        if (g.members.size() < 2) continue;
        // 组内最大 pHash 距离，供 UI 提示"这组有多松"。
        // 单链接会把相似图连成大字团，组很大时全对比较又是 O(k^2)，这里做大组采样。
        int mx = 0;
        const size_t k = g.members.size();
        if (k <= 400) {
            for (size_t i = 0; i < k; i++) {
                for (size_t j = i + 1; j < k; j++) {
                    int d = popcnt64(recs[g.members[i]].phash ^ recs[g.members[j]].phash);
                    if (d > mx) mx = d;
                }
            }
        } else {
            // 大组：每个成员只和少量代表比，结果够 UI 判断松紧
            const size_t REP = 16;
            for (size_t i = 0; i < k; i++) {
                for (size_t j = 0; j < REP && j < k; j++) {
                    if (i == j) continue;
                    int d = popcnt64(recs[g.members[i]].phash ^ recs[g.members[j]].phash);
                    if (d > mx) mx = d;
                }
            }
        }
        g.maxDist = mx;
        // 全组同一 exactId 才算字节完全一致
        int eid = exactId[g.members[0]];
        g.exact = (eid >= 0);
        for (int m : g.members) if (exactId[m] != eid) { g.exact = false; break; }
        groups.push_back(std::move(g));
    }
    return groups;
}
