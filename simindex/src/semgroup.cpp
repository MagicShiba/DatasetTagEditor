// semgroup.cpp - 语义相似分组（AVX2 全对比较 + 强边优先合并）
//
// 分组口径与前端原来的 JS 版完全一致，便于结果对比：
//   · 只把余弦 ≥ 阈值 的图归为一组，且**组内任意两张都必须过阈值**
//     （并查集式的单链接会把 A~B、B~C 连成一团，可 A 和 C 可能只有 0.85，去重会误删）；
//   · 相似对按相似度从高到低处理，先成组的总是最像的那一对，弱边只能"加入"已稳固的组；
//   · 两个已有组合并时必须所有交叉对都过阈值，规模太大时宁可不合；
//   · 最后按组内平均相似度降序返回，最确定的重复排在最前。

#include "semgroup.h"
#include "util.h"

#include <immintrin.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <thread>
#include <vector>

namespace {

// 相似对上限：阈值调低（0.6）时相似对可能爆炸。每对 12 字节，200 万对 ≈ 24MB，
// 仍然可控；再多就截断并标记结果不完整，让界面能提示"改阈值再试"。
const size_t kMaxEdges = 2000000;
// 每块的起始行数：块内是 kChunk × n 次点积，太大不便让出、太小则调度开销高
const int kChunk = 64;
// 组内统计用全对比较的规模上限，超过就用"与代表比"的估算，避免 O(k²)
const size_t kExactSummary = 200;
const size_t kRepCount = 16;
// 两个已有组合并前的交叉校验规模上限，太大直接放弃合并
const size_t kMergeCap = 64;

struct Edge {
    float s;
    int a, b;
};

// ---------------------------------------------------------------- SIMD 基础

// 余弦点积：输入已按模长归一化，所以点积就是余弦
inline float dotNorm(const float* a, const float* b, int dim) {
    __m256 s0 = _mm256_setzero_ps();
    __m256 s1 = _mm256_setzero_ps();
    int k = 0;
    for (; k + 16 <= dim; k += 16) {
        s0 = _mm256_fmadd_ps(_mm256_loadu_ps(a + k), _mm256_loadu_ps(b + k), s0);
        s1 = _mm256_fmadd_ps(_mm256_loadu_ps(a + k + 8), _mm256_loadu_ps(b + k + 8), s1);
    }
    if (k + 8 <= dim) {
        s0 = _mm256_fmadd_ps(_mm256_loadu_ps(a + k), _mm256_loadu_ps(b + k), s0);
        k += 8;
    }
    __m256 s = _mm256_add_ps(s0, s1);
    float t[8];
    _mm256_storeu_ps(t, s);
    float r = ((t[0] + t[1]) + (t[2] + t[3])) + ((t[4] + t[5]) + (t[6] + t[7]));
    for (; k < dim; k++) r += a[k] * b[k];
    return r;
}

inline float halfToFloat(uint16_t h) {
    return _mm_cvtss_f32(_mm_cvtph_ps(_mm_cvtsi32_si128((int)h)));
}

// fp16 行 -> float32 并就地把模长归一化。全零向量没有方向，视为无效。
// .vec 是 IEEE 754 half 紧密排列，用 F16C 一次转 8 个。
bool decodeRow(const uint16_t* h, int dim, float* out) {
    int k = 0;
    for (; k + 8 <= dim; k += 8) {
        _mm256_storeu_ps(out + k, _mm256_cvtph_ps(_mm_loadu_si128((const __m128i*)(h + k))));
    }
    for (; k + 4 <= dim; k += 4) {
        _mm_storeu_ps(out + k, _mm_cvtph_ps(_mm_loadu_si128((const __m128i*)(h + k))));
    }
    for (; k < dim; k++) out[k] = halfToFloat(h[k]);

    // 平方和：转成 float32 后再扫一遍，全部走 AVX2（3KB 一行，全在 L1 里）
    __m256 n0 = _mm256_setzero_ps();
    __m256 n1 = _mm256_setzero_ps();
    int m = 0;
    for (; m + 16 <= dim; m += 16) {
        const __m256 a = _mm256_loadu_ps(out + m);
        const __m256 b = _mm256_loadu_ps(out + m + 8);
        n0 = _mm256_fmadd_ps(a, a, n0);
        n1 = _mm256_fmadd_ps(b, b, n1);
    }
    if (m + 8 <= dim) {
        const __m256 a = _mm256_loadu_ps(out + m);
        n0 = _mm256_fmadd_ps(a, a, n0);
        m += 8;
    }
    float t[8];
    _mm256_storeu_ps(t, _mm256_add_ps(n0, n1));
    float sq = ((t[0] + t[1]) + (t[2] + t[3])) + ((t[4] + t[5]) + (t[6] + t[7]));
    for (; m < dim; m++) sq += out[m] * out[m];

    const float norm = std::sqrt(sq);
    if (!(norm > 1e-6f)) return false;
    const __m256 inv = _mm256_set1_ps(1.0f / norm);
    m = 0;
    for (; m + 8 <= dim; m += 8) {
        _mm256_storeu_ps(out + m, _mm256_mul_ps(_mm256_loadu_ps(out + m), inv));
    }
    const float finv = 1.0f / norm;
    for (; m < dim; m++) out[m] *= finv;
    return true;
}

// ---------------------------------------------------------------- 文件读取

// 整份读入 .vec。单个目录的缓存通常只有几 MB（768 维 fp16 = 1.5KB/张），
// 一次顺序读比逐行 seek 快得多；超过上限才走"只取需要的行"的慢路径。
bool readWhole(const std::wstring& file, std::vector<char>& buf, uint64_t maxBytes) {
    FILE* f = _wfopen(longPath(file).c_str(), L"rb");
    if (!f) return false;
    _fseeki64(f, 0, SEEK_END);
    const __int64 size = _ftelli64(f);
    _fseeki64(f, 0, SEEK_SET);
    if (size <= 0 || (uint64_t)size > maxBytes) {
        fclose(f);
        return false;
    }
    buf.resize((size_t)size);
    const size_t got = fread(buf.data(), 1, buf.size(), f);
    fclose(f);
    buf.resize(got);
    return got > 0;
}

}  // namespace

std::string runSemGroup(const std::wstring& cacheDir,
                        const std::vector<SemPickIn>& picks,
                        float threshold, int expectDim,
                        SemCancel& cancel, SemGroupStats& st,
                        std::vector<SemGroupOut>& groups,
                        ProgressSink* sink) {
    const uint64_t t0 = nowMs();

    const int dim = expectDim > 0 ? expectDim : 768;
    st.dim = dim;
    st.picked = 0;
    for (const auto& p : picks) st.picked += p.rows.size();
    if (st.picked < 2) return std::string();

    // ---------- 1) 读向量：只取前端点名的那几行，压缩成连续数组 ----------
    // order 把"压缩后的下标"映射回"全局下标"，返回分组时用；读不到的行直接跳过。
    std::vector<int> order;
    order.reserve(st.picked);
    std::vector<float> data;
    data.reserve(st.picked * (size_t)dim);

    const size_t rowBytes = (size_t)dim * 2;          // fp16
    const uint64_t kMaxFile = 512ull * 1024 * 1024;   // 单份缓存上限 512MB
    std::vector<char> buf;
    size_t globalBase = 0;

    std::wstring prefix = cacheDir;
    if (!prefix.empty() && prefix.back() != L'\\' && prefix.back() != L'/') prefix.push_back(L'\\');

    for (const auto& p : picks) {
        const size_t n = p.rows.size();
        if (cancel.flag.load()) { st.cancelled = true; return std::string(); }
        if (!n) continue;

        std::wstring file = prefix + L"d_";
        for (char c : p.hash) file.push_back((wchar_t)(unsigned char)c);
        file += L".vec";

        buf.clear();
        if (!readWhole(file, buf, kMaxFile)) {
            globalBase += n;         // 整份读不到：这些行全部丢弃
            continue;
        }
        // 缓存被截断时只接受完整落在文件内的行
        const size_t rowsInFile = buf.size() / rowBytes;
        // at 是"已写入多少个 float"，不是行号：指针偏移时不能再乘一次 dim
        const size_t at = data.size();
        data.resize(at + n * (size_t)dim);

        size_t put = 0;
        for (size_t i = 0; i < n; i++) {
            const int row = p.rows[i];
            if (row < 0 || (size_t)row >= rowsInFile) continue;
            float* out = data.data() + at + put * (size_t)dim;
            if (!decodeRow((const uint16_t*)(buf.data() + (size_t)row * rowBytes), dim, out)) continue;
            order.push_back((int)(globalBase + i));
            put++;
        }
        data.resize(at + put * (size_t)dim);
        globalBase += n;
    }

    st.loaded = order.size();
    if (order.size() < 2) return std::string();
    const int n = (int)order.size();
    st.msLoad = (double)(nowMs() - t0);

    // ---------- 2) 全对比较：分块多线程，块末让出便于上报进度 ----------
    const uint64_t tMatch = nowMs();
    unsigned nt = std::thread::hardware_concurrency();
    if (!nt) nt = 1;
    if (nt > 8) nt = 8;
    if (n < 1200) nt = 1;      // 小规模并行开销反而更大（与哈希聚类同一个经验值）

    std::vector<std::vector<Edge>> local(nt);
    std::atomic<int> cur{0};
    std::atomic<int> rowsDone{0};
    std::atomic<bool> overflow{false};

    const float* base = data.data();
    auto work = [&](unsigned tid) {
        std::vector<Edge>& mine = local[tid];
        for (;;) {
            if (cancel.flag.load() || overflow.load()) return;
            const int a0 = cur.fetch_add(kChunk);
            if (a0 >= n) return;
            const int a1 = std::min(n, a0 + kChunk);
            for (int a = a0; a < a1; a++) {
                if (cancel.flag.load()) return;
                const float* va = base + (size_t)a * dim;
                for (int b = a + 1; b < n; b++) {
                    const float s = dotNorm(va, base + (size_t)b * dim, dim);
                    if (s >= threshold) mine.push_back(Edge{s, a, b});
                }
            }
            const int done = rowsDone.fetch_add(a1 - a0) + (a1 - a0);
            if (sink) sink->onProgress("match", (size_t)done, (size_t)n);
            if (mine.size() > kMaxEdges) { overflow.store(true); return; }
            if (sink && sink->cancelled()) return;
        }
    };

    if (nt == 1) {
        work(0);
    } else {
        std::vector<std::thread> ths;
        ths.reserve(nt);
        for (unsigned t = 0; t < nt; t++) ths.emplace_back(work, t);
        for (auto& t : ths) t.join();
    }
    if (cancel.flag.load() || (sink && sink->cancelled())) {
        st.cancelled = true;
        return std::string();
    }

    // 合并各线程收集到的边；超限即截断
    std::vector<Edge> edges;
    size_t totalEdges = 0;
    for (auto& v : local) totalEdges += v.size();
    st.truncated = overflow.load() || totalEdges > kMaxEdges;
    edges.reserve(std::min(totalEdges, kMaxEdges));
    for (auto& v : local) {
        for (const Edge& e : v) {
            if (edges.size() >= kMaxEdges) break;
            edges.push_back(e);
        }
        if (edges.size() >= kMaxEdges) break;
    }
    st.edges = edges.size();

    // 强边优先。相同相似度时保持 (a,b) 递增的产生顺序（stable_sort），
    // 让结果与前端 JS 版的稳定排序口径一致，便于逐组比对。
    std::stable_sort(edges.begin(), edges.end(),
                     [](const Edge& x, const Edge& y) { return x.s > y.s; });

    // ---------- 3) 合并成组 ----------
    const uint64_t tGroup = nowMs();
    std::vector<int> groupOf((size_t)n, -1);
    std::vector<std::vector<int>> members;

    auto sim = [&](int a, int b) {
        return dotNorm(base + (size_t)a * dim, base + (size_t)b * dim, dim);
    };

    for (const Edge& e : edges) {
        const int a = e.a, b = e.b;
        const int ga = groupOf[a], gb = groupOf[b];
        if (ga < 0 && gb < 0) {
            groupOf[a] = groupOf[b] = (int)members.size();
            members.push_back(std::vector<int>{a, b});
        } else if (ga >= 0 && gb < 0) {
            std::vector<int>& g = members[ga];
            bool ok = true;
            for (int m : g) {
                if (sim(m, b) < threshold) { ok = false; break; }
            }
            if (ok) { g.push_back(b); groupOf[b] = ga; }
        } else if (gb >= 0 && ga < 0) {
            std::vector<int>& g = members[gb];
            bool ok = true;
            for (int m : g) {
                if (sim(m, a) < threshold) { ok = false; break; }
            }
            if (ok) { g.push_back(a); groupOf[a] = gb; }
        } else if (ga != gb) {
            // 两个组能不能合到一起，必须所有交叉对都过阈值，
            // 否则会破坏"组内任意两张都相似"这个去重的前提
            std::vector<int>& A = members[ga];
            std::vector<int>& B = members[gb];
            if (A.size() + B.size() > kMergeCap) continue;
            bool ok = true;
            for (int x : A) {
                for (int y : B) {
                    if (sim(x, y) < threshold) { ok = false; break; }
                }
                if (!ok) break;
            }
            if (!ok) continue;
            for (int m : B) { A.push_back(m); groupOf[m] = ga; }
            B.clear();
        }
    }

    // ---------- 4) 组内统计 + 排序 ----------
    for (const auto& ms : members) {
        if (ms.size() < 2) continue;
        SemGroupOut g;
        float mn = 1.0f, mx = 0.0f;
        double sum = 0;
        size_t cnt = 0;
        if (ms.size() <= kExactSummary) {
            for (size_t i = 0; i < ms.size(); i++) {
                for (size_t j = i + 1; j < ms.size(); j++) {
                    const float s = sim(ms[i], ms[j]);
                    if (s < mn) mn = s;
                    if (s > mx) mx = s;
                    sum += s;
                    cnt++;
                }
            }
        } else {
            // 大组按"每个成员与组内代表的最高相似度"估，避免 O(k²)
            const size_t reps = std::min(kRepCount, ms.size());
            for (size_t i = 0; i < ms.size(); i++) {
                float best = 0;
                for (size_t r = 0; r < reps; r++) {
                    if (ms[r] == ms[i]) continue;
                    const float s = sim(ms[i], ms[r]);
                    if (s > best) best = s;
                }
                sum += best;
                cnt++;
                if (best > 0 && best < mn) mn = best;
                if (best > mx) mx = best;
            }
        }
        g.avg = cnt ? (float)(sum / (double)cnt) : 0.0f;
        g.mn = mn;
        g.mx = mx;
        g.members.reserve(ms.size());
        for (int m : ms) g.members.push_back(order[(size_t)m]);
        groups.push_back(std::move(g));
    }

    std::stable_sort(groups.begin(), groups.end(), [](const SemGroupOut& x, const SemGroupOut& y) {
        if (x.avg != y.avg) return x.avg > y.avg;
        return x.members.size() > y.members.size();
    });

    st.msMatch = (double)(tGroup - tMatch);
    st.msGroup = (double)(nowMs() - tGroup);
    return std::string();
}
