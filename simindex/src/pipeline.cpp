// pipeline.cpp - 遍历 -> 缓存命中 -> 解码哈希 -> 分组 -> 角色分配
#include "pipeline.h"
#include "util.h"
#include "imagehash.h"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <memory>
#include <thread>
#include <mutex>

bool keeperLess(const std::vector<ImageRec>& recs, int a, int b) {
    const ImageRec& A = recs[a];
    const ImageRec& B = recs[b];
    bool pa = (A.flags & F_PROTECTED) != 0, pb = (B.flags & F_PROTECTED) != 0;
    if (pa != pb) return pa > pb;
    if (A.root != B.root) return A.root < B.root;
    uint64_t aa = (uint64_t)A.w * A.h, ab = (uint64_t)B.w * B.h;
    if (aa != ab) return aa > ab;
    if (A.size != B.size) return A.size > B.size;
    return A.path < B.path;
}

std::string humanBytes(uint64_t b) {
    char buf[64];
    if (b >= (1ull << 30))      snprintf(buf, sizeof(buf), "%.2f GB", b / 1073741824.0);
    else if (b >= (1ull << 20)) snprintf(buf, sizeof(buf), "%.2f MB", b / 1048576.0);
    else if (b >= 1024)         snprintf(buf, sizeof(buf), "%.1f KB", b / 1024.0);
    else                        snprintf(buf, sizeof(buf), "%llu B", (unsigned long long)b);
    return std::string(buf);
}

namespace {

struct ScopedProgress {
    ProgressSink* sink = nullptr;
    std::thread th;
    std::atomic<bool> stop{false};
    std::atomic<bool> cancel{false};
    std::atomic<size_t> done{0};
    std::atomic<size_t> total{0};
    std::mutex m;
    std::string phase = "hash";

    // 每个 worker 的"当前正在解码的图"，用来给界面展示具体文件名。
    // 单张 4K 图要几十毫秒、超大图要几百毫秒，几万张规模时只看 done/total
    // 会让人以为卡死；显示当前文件才能证明在动。
    const std::vector<ImageRec>* recs = nullptr;
    std::unique_ptr<std::atomic<int>[]> curIdx;
    std::unique_ptr<std::atomic<uint64_t>[]> curStart;
    int workers = 0;

    ~ScopedProgress() {
        stop.store(true);
        if (th.joinable()) th.join();
    }

    void attachWorkers(int n, const std::vector<ImageRec>* r) {
        workers = n;
        recs = r;
        curIdx.reset(new std::atomic<int>[n]);
        curStart.reset(new std::atomic<uint64_t>[n]);
        for (int i = 0; i < n; i++) {
            curIdx[i].store(-1, std::memory_order_relaxed);
            curStart[i].store(0, std::memory_order_relaxed);
        }
    }
    void setCur(int t, int idx) {
        if (!curIdx || t < 0 || t >= workers) return;
        curStart[t].store(nowMs(), std::memory_order_relaxed);
        curIdx[t].store(idx, std::memory_order_relaxed);
    }
    void clearCur(int t) {
        if (!curIdx || t < 0 || t >= workers) return;
        curIdx[t].store(-1, std::memory_order_relaxed);
    }

    void setPhase(const char* ph, size_t tot) {
        std::lock_guard<std::mutex> lk(m);
        phase = ph;
        total.store(tot);
        done.store(0);
    }
    std::string getPhase() {
        std::lock_guard<std::mutex> lk(m);
        return phase;
    }
    void start(const char* ph, size_t tot) {
        if (!sink) return;
        setPhase(ph, tot);
        th = std::thread([this]() {
            while (!stop.load()) {
                if (sink->cancelled()) cancel.store(true);
                std::string ph2 = getPhase();
                sink->onProgress(ph2.c_str(), done.load(), total.load());

                // 挑一张正在解码的图上报告。规则：
                //   1) 有 worker 单张已经超过 4 秒 —— 优先显示它（这才是"慢"的那张）
                //   2) 否则显示最新开始的那张，文件名一直在变，界面才像在动
                // 若只固定看第一个 worker，一旦它碰上慢图，界面就会长时间停在
                // 同一个文件名上，看起来跟卡死没区别（早期就是这个问题）。
                if (curIdx && recs) {
                    const uint64_t now = nowMs();
                    int pick = -1, stuck = -1;
                    uint64_t pickStart = 0, stuckEl = 0, stuckStart = 0;

                    for (int i = 0; i < workers; i++) {
                        const int idx = curIdx[i].load(std::memory_order_relaxed);
                        if (idx < 0 || (size_t)idx >= recs->size()) continue;
                        const uint64_t st0 = curStart[i].load(std::memory_order_relaxed);
                        const uint64_t el = now > st0 ? now - st0 : 0;

                        if (el > 4000 && el > stuckEl) { stuckEl = el; stuck = idx; stuckStart = st0; }
                        if (st0 >= pickStart) { pickStart = st0; pick = idx; }
                    }
                    if (stuck >= 0) { pick = stuck; pickStart = stuckStart; }
                    if (pick >= 0) {
                        const uint64_t shown = now > pickStart ? now - pickStart : 0;
                        sink->onCurrent((*recs)[pick].path, (uint32_t)shown);
                    }
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(120));
            }
        });
    }
    void finish(const char* ph, size_t d, size_t t) {
        if (!sink) return;
        stop.store(true);
        if (th.joinable()) th.join();
        sink->onProgress(ph, d, t);
    }
};

// 文件（而不是目录）是否还存在
bool fileExists(const std::wstring& p) {
    const DWORD a = GetFileAttributesW(longPath(p).c_str());
    return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

// file 相对 root 的路径；file 就是根目录本身时返回 false
bool relToRoot(const std::wstring& file, const std::wstring& root, std::wstring& rel) {
    if (!pathStartsWith(file, root) || file.size() <= root.size()) return false;
    size_t start = root.size();
    if (file[start] == L'\\') start++;
    if (start >= file.size()) return false;
    rel = file.substr(start);
    return true;
}

// 该路径是否落在本次扫描"按配置应当枚举到"的范围内。
// 只有范围内的条目才可能在本次扫描里消失；范围外的一律保留 ——
// 例如这次没勾“扫描子目录”，子目录里的哈希必须原样留着，下次勾回来直接命中。
bool inScanScope(const ScanOptions& opt, const std::wstring& file) {
    std::wstring rel;
    for (const auto& root : opt.roots) {
        if (!relToRoot(file, root.path, rel)) continue;
        const size_t slash = rel.find_last_of(L'\\');
        const bool direct = (slash == std::wstring::npos);      // 直接躺在根目录下
        if (direct ? !root.scanLevel : !root.scanChildren) continue;

        bool excluded = false;
        for (const auto& e : opt.exPaths) {
            if (pathStartsWith(file, e)) { excluded = true; break; }
        }
        // 目录名通配排除只作用于目录，文件名本身不参与（与 walk 的口径一致）
        if (!excluded && !opt.exNames.empty() && !direct) {
            const std::wstring dir = rel.substr(0, slash);
            size_t pos = 0;
            while (!excluded && pos < dir.size()) {
                const size_t nx = dir.find(L'\\', pos);
                const std::wstring seg = dir.substr(pos, nx == std::wstring::npos ? std::wstring::npos : nx - pos);
                for (const auto& pat : opt.exNames) {
                    if (matchWildcard(seg, pat)) { excluded = true; break; }
                }
                if (nx == std::wstring::npos) break;
                pos = nx + 1;
            }
        }
        if (!excluded) return true;
    }
    return false;
}

// 合并本次扫描结果与旧索引（base 会被接管，返回后为空；base 为空表示没有旧索引）：
//   1) 旧条目整体保留 —— 只扫了一个子目录时，别的目录的哈希不能丢；
//   2) 本次产出（命中缓存或新算）的条目覆盖同名旧条目；
//   3) 范围内、本次没产出、且文件已不存在 的条目清掉（删除或改名后的残留）。
void mergeIndex(IndexMap& out, IndexMap* base,
                const std::vector<ImageRec>& recs, const ScanOptions& opt) {
    if (base) out = std::move(*base);
    else out.clear();

    for (auto& kv : out) kv.second.flags &= (uint8_t)~F_SEEN;   // 清掉上一轮留下的标记
    for (const auto& r : recs) {
        if (!(r.flags & (F_CACHED | F_HASHED))) continue;       // 取消扫描时没算完的不进索引
        ImageRec& slot = out[r.path];
        slot = r;
        slot.flags |= F_SEEN;
    }

    if (!base) return;   // 没有旧索引就没有需要清理的残留
    for (auto it = out.begin(); it != out.end(); ) {
        if (it->second.flags & F_SEEN) { ++it; continue; }
        if (!inScanScope(opt, it->first) || fileExists(it->first)) { ++it; continue; }
        it = out.erase(it);
    }
}

}  // namespace

std::string runScan(const ScanOptions& opt, ProgressSink* sink, ScanOutcome& out) {
    out = ScanOutcome();
    ScanStats& st = out.st;

    // 完全一致档只做逐字节比对（四项 -1 让分组阶段跳过感知哈希）；
    // 其余情况自定义阈值优先，没设过就用档位预设
    Preset preset = opt.exactOnly ? Preset{"完全一致", -1, -1, -1, -1}
                                  : (opt.customTh ? opt.th : presetOf(opt.mode));
    st.mode = opt.exactOnly ? 0 : opt.mode;
    st.modeName = preset.name;
    st.ph = preset.ph;
    st.dh = preset.dh;
    st.wh = preset.wh;
    st.colorPct = preset.colorPct;

    ScopedProgress prog;
    prog.sink = sink;
    prog.start("walk", 0);   // 进度线程全程运行，因此每个阶段都能响应取消

    // ---------- 1. 遍历 ----------
    const uint64_t t0 = nowMs();
    WalkStats ws;
    walkAll(opt, out.recs, ws);
    st.walkMs = nowMs() - t0;
    st.skippedDirs = ws.skippedDirs;
    st.images = out.recs.size();
    if (out.recs.empty()) {
        prog.finish("done", 0, 0);
        return std::string();
    }

    // ---------- 2. 索引命中 ----------
    const bool cacheEnabled = !opt.memoryIndex && !opt.cacheDir.empty() && ensureDir(opt.cacheDir);
    const std::wstring indexFile = cacheEnabled ? opt.cacheDir + L"\\index.bin" : L"";
    // 旧索引不只是命中来源，也是后面合并保存的底：只扫一部分目录时，
    // 其他目录的哈希要原样留住，否则改一次勾选就得全量重算。
    IndexMap diskIdx;                  // CLI 模式：从磁盘读出的索引
    IndexMap* baseIdx = nullptr;
    if ((cacheEnabled || opt.memoryIndex) && opt.useCache) {
        if (opt.memoryIndex) baseIdx = opt.memoryIndex;
        else if (loadIndex(indexFile, diskIdx)) baseIdx = &diskIdx;
        if (baseIdx) {
            const IndexMap& idx = *baseIdx;
            for (auto& r : out.recs) {
                auto it = idx.find(r.path);
                if (it == idx.end()) continue;
                const ImageRec& c = it->second;
                if (c.size != r.size || c.mtime != r.mtime) continue;
                r.w = c.w; r.h = c.h;
                r.phash = c.phash; r.dhash = c.dhash; r.whash = c.whash;
                memcpy(r.color, c.color, 12);
                r.cflag = c.cflag; r.meanS = c.meanS; r.meanV = c.meanV; r.car = c.car;
                r.flags |= F_CACHED;
                st.cached++;
            }
        }
    }

    // 两个保存点共用：取消时也要把已算完的哈希合并进索引
    auto persist = [&]() {
        IndexMap merged;
        mergeIndex(merged, baseIdx, out.recs, opt);
        baseIdx = nullptr;          // 旧索引已被接管，别再用第二次
        if (opt.memoryIndex) *opt.memoryIndex = std::move(merged);
        else if (cacheEnabled) saveIndex(indexFile, merged);
    };

    // ---------- 3. 解码 + 哈希（多线程） ----------
    std::vector<int> todo;
    todo.reserve(out.recs.size());
    for (size_t i = 0; i < out.recs.size(); i++) {
        if (!(out.recs[i].flags & F_CACHED)) todo.push_back((int)i);
    }
    int threads = opt.threads > 0 ? opt.threads : (int)std::thread::hardware_concurrency();
    threads = std::max(1, std::min(threads, 8));
    if (threads > (int)todo.size()) threads = std::max(1, (int)todo.size());

    prog.setPhase("hash", todo.size());

    const uint64_t tHash = nowMs();
    std::atomic<size_t> cursor{0};

    prog.attachWorkers(threads, &out.recs);

    std::vector<std::thread> pool;
    for (int t = 0; t < threads; t++) {
        pool.emplace_back([&, t]() {
            comInitThread();
            for (;;) {
                if (prog.cancel.load()) break;
                size_t k = cursor.fetch_add(1);
                if (k >= todo.size()) break;
                int idx = todo[k];
                prog.setCur(t, idx);

                HashResult hr;
                const int rc = computeImageHashes(out.recs[idx].path, hr);

                if (rc == 0) {
                    ImageRec& r = out.recs[idx];
                    r.w = hr.w; r.h = hr.h;
                    r.phash = hr.phash; r.dhash = hr.dhash; r.whash = hr.whash;
                    memcpy(r.color, hr.color, 12);
                    r.cflag = hr.cflag; r.meanS = hr.meanS; r.meanV = hr.meanV; r.car = hr.car;
                    r.flags |= F_HASHED;      // 标记“哈希有效”，取消扫描时据此决定哪些能进索引
                } else {
                    out.recs[idx].flags |= F_FAILED;
                }
                prog.clearCur(t);
                prog.done.fetch_add(1);
            }
        });
    }
    for (auto& th : pool) th.join();
    st.hashMs = nowMs() - tHash;
    st.hashed = prog.done.load();   // 取消时只统计真正算完的
    if (sink) sink->onProgress("hash", prog.done.load(), todo.size());

    const bool cancelled = prog.cancel.load();
    out.cancelled = cancelled;

    // ---------- 4. 剔除解码失败 ----------
    {
        std::vector<ImageRec> ok;
        ok.reserve(out.recs.size());
        for (auto& r : out.recs) {
            if (r.flags & F_FAILED) st.failed++;
            else ok.push_back(std::move(r));
        }
        out.recs.swap(ok);
    }

    // ---------- 4.5 已取消：跳过聚类（省下的时间足够重跑一次），但索引照写 ----------
    if (cancelled) {
        persist();
        prog.finish("done", st.hashed, todo.size());
        return std::string();
    }

    // ---------- 5. 分组 ----------
    prog.setPhase("cluster", 0);   // 进度线程继续跑，这个阶段也能被取消
    const uint64_t tClu = nowMs();
    std::vector<Group> groups = buildGroups(out.recs, preset, &prog.cancel);
    st.clusterMs = nowMs() - tClu;

    // ---------- 6. 组内角色 ----------
    const bool mainEnabled = std::any_of(opt.roots.begin(), opt.roots.end(),
                                        [](const RootCfg& r) { return r.main; });
    for (auto& g : groups) {
        if (mainEnabled && !std::any_of(g.members.begin(), g.members.end(),
            [&](int m) { return opt.roots[out.recs[m].root].main; })) continue;
        GroupOut o;
        o.exact = g.exact;
        o.maxDist = g.maxDist;
        o.order = g.members;
        std::sort(o.order.begin(), o.order.end(),
                  [&](int a, int b) {
                      const bool ua = opt.roots[out.recs[a].root].uniqueOnly;
                      const bool ub = opt.roots[out.recs[b].root].uniqueOnly;
                      if (ua != ub) return !ua;
                      return keeperLess(out.recs, a, b);
                  });
        for (int m : o.order) {
            if (out.recs[m].flags & F_PROTECTED) { o.hasProtected = true; continue; }
            if (o.keep < 0) o.keep = m;
        }
        // 受保护目录里已有副本时，默认不再额外保留一份
        if (o.hasProtected && (!opt.keepSecondary ||
            (o.keep >= 0 && opt.roots[out.recs[o.keep].root].uniqueOnly))) o.keep = -1;
        for (int m : o.order) {
            if (m == o.keep) continue;
            if (out.recs[m].flags & F_PROTECTED) continue;
            o.reclaim += out.recs[m].size;
            o.deletable++;
        }
        out.groups.push_back(std::move(o));
    }
    std::sort(out.groups.begin(), out.groups.end(), [](const GroupOut& a, const GroupOut& b) {
        return a.reclaim > b.reclaim;
    });

    for (auto& o : out.groups) {
        st.reclaimBytes += o.reclaim;
        st.deleteCandidates += o.deletable;
    }
    st.groups = out.groups.size();

    // ---------- 7. 保存索引（与旧索引合并，别把没扫到的目录冲掉） ----------
    persist();

    prog.finish("done", st.hashed, todo.size());
    return std::string();
}

bool writeResultJson(const std::wstring& file, const ScanOptions& opt, const ScanOutcome& out) {
    if (file.empty()) return false;
    const ScanStats& st = out.st;
    std::string js;
    js.reserve(64 * 1024);
    js += "{\n\"version\":1,\n";
    js += "\"mode\":" + std::to_string(st.mode) + ",\n";
    js += "\"modeName\":\"" + jsonEscape(st.modeName) + "\",\n";
    js += "\"thresholds\":{\"phash\":" + std::to_string(st.ph) +
          ",\"dhash\":" + std::to_string(st.dh) +
          ",\"whash\":" + std::to_string(st.wh) +
          ",\"color\":" + std::to_string(st.colorPct) + "},\n";

    js += "\"roots\":[";
    for (size_t i = 0; i < opt.roots.size(); i++) {
        if (i) js += ",";
        js += "{\"path\":\"" + jsonEscape(toUtf8(opt.roots[i].path)) +
              "\",\"protected\":" + (opt.roots[i].prot ? "true" : "false") +
              ",\"main\":" + (opt.roots[i].main ? "true" : "false") +
              ",\"scanLevel\":" + (opt.roots[i].scanLevel ? "true" : "false") +
              ",\"scanChildren\":" + (opt.roots[i].scanChildren ? "true" : "false") +
              ",\"uniqueOnly\":" + (opt.roots[i].uniqueOnly ? "true" : "false") + "}";
    }
    js += "],\n";

    js += "\"stats\":{\"images\":" + std::to_string(st.images) +
          ",\"cached\":" + std::to_string(st.cached) +
          ",\"hashed\":" + std::to_string(st.hashed) +
          ",\"failed\":" + std::to_string(st.failed) +
          ",\"groups\":" + std::to_string(st.groups) +
          ",\"deleteCandidates\":" + std::to_string(st.deleteCandidates) +
          ",\"reclaimBytes\":" + std::to_string(st.reclaimBytes) +
          ",\"skippedDirs\":" + std::to_string(st.skippedDirs) +
          ",\"walkMs\":" + std::to_string(st.walkMs) +
          ",\"hashMs\":" + std::to_string(st.hashMs) +
          ",\"clusterMs\":" + std::to_string(st.clusterMs) + "},\n";

    js += "\"groups\":[";
    for (size_t gi = 0; gi < out.groups.size(); gi++) {
        const auto& o = out.groups[gi];
        if (gi) js += ",";
        js += "\n{\"exact\":" + std::string(o.exact ? "true" : "false") +
              ",\"maxDist\":" + std::to_string(o.maxDist) +
              ",\"count\":" + std::to_string(o.order.size()) +
              ",\"reclaimBytes\":" + std::to_string(o.reclaim) +
              ",\"items\":[";
        bool first = true;
        for (int m : o.order) {
            const ImageRec& r = out.recs[m];
            const char* role = (r.flags & F_PROTECTED) ? "protected" : (m == o.keep ? "keep" : "dup");
            if (!first) js += ",";
            first = false;
            js += "\n {\"id\":" + std::to_string(m) +
                  ",\"p\":\"" + jsonEscape(toUtf8(r.path)) + "\"" +
                  ",\"size\":" + std::to_string(r.size) +
                  ",\"w\":" + std::to_string(r.w) +
                  ",\"h\":" + std::to_string(r.h) +
                  ",\"mtime\":" + std::to_string(r.mtime) +
                  ",\"root\":" + std::to_string(r.root) +
                  ",\"role\":\"" + role + "\"}";
        }
        js += "]}";
    }
    js += "\n]\n}\n";

    FILE* f = _wfopen(longPath(file).c_str(), L"wb");
    if (!f) return false;
    fwrite(js.data(), 1, js.size(), f);
    fclose(f);
    return true;
}
