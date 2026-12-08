// main.cpp - simindex 入口
//   simindex.exe scan  --root <目录> [选项]        命令行扫描（调试/调参用，会写索引与结果文件）
//   simindex.exe serve [--port N] [--token S]      本地 HTTP 服务（供相似图窗口调用，不写磁盘）

#include "common.h"
#include "util.h"
#include "store.h"
#include "pipeline.h"
#include "server.h"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace {

// CLI 的索引缓存目录：默认放在应用根的 cache\simindex（exe 在 simindex\ 下时取上一级），
// 这样用户能直接看到缓存位置、也能整体删掉，不会藏在 exe 旁边。
std::wstring defaultCacheDir() {
    const std::wstring dir = exeDir();
    const size_t pos = dir.find_last_of(L'\\');
    if (pos != std::wstring::npos) {
        const std::wstring leaf = dir.substr(pos + 1);
        if (_wcsicmp(leaf.c_str(), L"simindex") == 0)
            return dir.substr(0, pos) + L"\\cache\\simindex";
    }
    return dir + L"\\cache\\simindex";
}

void usage() {
    printf(
        "simindex - 相似图查找\n\n"
        "  simindex.exe scan  --root <目录> [选项]\n"
        "  simindex.exe serve [选项]        启动本地 HTTP 服务\n\n"
        "扫描选项:\n"
        "  --root <路径>      加入扫描根目录（可重复）\n"
        "  --proot <路径>     加入受保护根目录（可重复，文件不参与自动删除）\n"
        "  --exclude <路径>   排除某个子目录（整棵跳过，可重复）\n"
        "  --exname <通配>    按目录名排除，支持 * 和 ?（可重复）\n"
        "  --mode <0-5>       0=完全一致(逐字节) 1=几乎完全一致 2=几乎一致 3=标准(默认) 4=宽松 5=构图相似\n"
        "  --threads <N>      解码线程数，默认取 CPU 核数（上限 8）\n"
        "  --cache <目录>     索引缓存目录，默认 <应用根>\\cache\\simindex\n"
        "  --out <文件>       结果 JSON 路径，默认 simindex_result.json\n"
        "  --no-cache         忽略已有缓存（仍会写回新算的哈希）\n"
        "  --keep-nonprotect  受保护目录已有副本时，仍额外保留一份非受保护文件\n"
        "  --limit <N>        控制台只列出前 N 组，默认 15\n"
        "  --dump-hash        打印每张图的哈希\n\n"
        "服务选项:\n"
        "  --port <N>         监听端口，默认 0（随机）\n"
        "  --token <串>       访问令牌，默认随机生成\n"
        "  --idle-exit <秒>   连续 N 秒无心跳则取消任务并退出，默认 0（不退出）\n"
        "  --parent-pid <N>   父进程退出时取消任务并退出\n"
        "  --quiet            不打印启动信息\n");
}

// 命令行进度：解析阶段实时刷新，结束时换行
class ConsoleSink : public ProgressSink {
public:
    void onProgress(const char* phase, size_t done, size_t total) override {
        if (phase_ != phase) {
            if (!phase_.empty()) printf("\n");
            phase_ = phase;
            t0_ = nowMs();
        }
        if (strcmp(phase, "hash") == 0) {
            uint64_t el = nowMs() - t0_;
            double speed = el > 0 ? done * 1000.0 / el : 0.0;
            double eta = (speed > 0 && total > done) ? (total - done) / speed : 0.0;
            printf("\r  解码 %zu/%zu  %.1f 张/秒  剩余 %.0f 秒   ", done, total, speed, eta);
            fflush(stdout);
        } else if (strcmp(phase, "walk") == 0) {
            printf("  遍历目录...");
            fflush(stdout);
        }
    }
    bool cancelled() override { return false; }
    void newline() {
        if (!phase_.empty()) { printf("\n"); phase_.clear(); }
    }

private:
    std::string phase_;
    uint64_t t0_ = 0;
};

int runCli(int argc, wchar_t** argv) {
    ScanOptions opt;
    std::wstring outFile = L"simindex_result.json";
    int consoleLimit = 15;
    bool dumpHash = false;

    for (int i = 2; i < argc; i++) {
        std::wstring a = argv[i];
        auto next = [&](std::wstring& dst) -> bool {
            if (i + 1 >= argc) return false;
            dst = argv[++i];
            return true;
        };
        std::wstring v;
        if (a == L"--root" && next(v))            opt.roots.push_back({normPath(v), false});
        else if (a == L"--proot" && next(v))      opt.roots.push_back({normPath(v), true});
        else if (a == L"--exclude" && next(v))    opt.exPaths.push_back(normPath(v));
        else if (a == L"--exname" && next(v))     opt.exNames.push_back(v);
        else if (a == L"--mode" && next(v))       opt.mode = _wtoi(v.c_str());
        else if (a == L"--threads" && next(v))    opt.threads = _wtoi(v.c_str());
        else if (a == L"--cache" && next(v))      opt.cacheDir = normPath(v);
        else if (a == L"--out" && next(v))        outFile = v;
        else if (a == L"--limit" && next(v))      consoleLimit = _wtoi(v.c_str());
        else if (a == L"--no-cache")              opt.useCache = false;
        else if (a == L"--dump-hash")             dumpHash = true;
        else if (a == L"--keep-nonprotect")       opt.keepSecondary = true;
        else printf("[警告] 忽略未知参数: %ls\n", a.c_str());
    }
    if (opt.roots.empty()) {
        printf("[错误] 至少需要一个 --root 或 --proot\n");
        return 1;
    }
    if (opt.cacheDir.empty()) opt.cacheDir = defaultCacheDir();
    outFile = normPath(outFile);
    if (opt.mode < 0 || opt.mode > 5) opt.mode = 3;

    const Preset preset = presetOf(opt.mode);
    if (preset.ph < 0 && preset.dh < 0 && preset.wh < 0 && preset.colorPct < 0)
        printf("扫描档位: %s (只比对文件内容，逐字节相同才算重复)\n", preset.name);
    else
        printf("扫描档位: %s (pHash<=%d dHash<=%d wHash<=%d %s)\n",
               preset.name, preset.ph, preset.dh, preset.wh,
               preset.colorPct < 0 ? "忽略颜色" : "颜色项启用");

    ConsoleSink sink;
    ScanOutcome out;
    std::string err = runScan(opt, &sink, out);
    sink.newline();

    if (!err.empty()) {
        printf("[错误] %s\n", err.c_str());
        return 1;
    }
    const ScanStats& st = out.st;
    if (st.images == 0) {
        printf("没有找到图片，结束。\n");
        return 0;
    }

    printf("遍历完成: %zu 张图片，索引命中 %zu 张，跳过 %zu 个排除目录\n",
           st.images, st.cached, st.skippedDirs);
    if (st.hashed > 0) {
        double sec = st.hashMs / 1000.0;
        printf("  解码 %zu 张，用时 %.1f 秒 (%.1f 张/秒)\n",
               st.hashed, sec, sec > 0 ? st.hashed / sec : 0.0);
    }
    if (st.failed) printf("  解码失败 %zu 张（不写入缓存）\n", st.failed);

    if (dumpHash) {
        printf("\n[哈希转储] pHash            dHash            wHash           色彩 尺寸 路径\n");
        for (const auto& r : out.recs) {
            printf("  %016llx %016llx %016llx c%d %ux%u %s\n",
                   (unsigned long long)r.phash, (unsigned long long)r.dhash,
                   (unsigned long long)r.whash, r.cflag, r.w, r.h, toUtf8(r.path).c_str());
        }
    }

    writeResultJson(outFile, opt, out);

    printf("\n========================================\n");
    printf("发现 %zu 组重复/相似，可清理 %zu 个文件，约 %s\n",
           st.groups, st.deleteCandidates, humanBytes(st.reclaimBytes).c_str());
    printf("用时: 遍历 %llu ms / 解码 %llu ms / 聚类 %llu ms\n",
           (unsigned long long)st.walkMs, (unsigned long long)st.hashMs,
           (unsigned long long)st.clusterMs);
    printf("----------------------------------------\n");

    int shown = 0;
    for (const auto& o : out.groups) {
        if (shown++ >= consoleLimit) {
            printf("...（其余 %zu 组见 JSON）\n", out.groups.size() - (size_t)consoleLimit);
            break;
        }
        printf("[组 %d] %s · %zu 张 · 可清理 %zu 张 · %s\n", shown,
               o.exact ? "完全重复" : (o.maxDist == 0 ? "哈希一致" : "相似"),
               o.order.size(), o.deletable, humanBytes(o.reclaim).c_str());
        for (int m : o.order) {
            const ImageRec& r = out.recs[m];
            const char* tag = (r.flags & F_PROTECTED) ? "保护" : (m == o.keep ? "保留" : "重复");
            printf("    %s  %ux%u  %s\n", tag, r.w, r.h, toUtf8(r.path).c_str());
        }
    }
    printf("\n完整结果: %s\n", toUtf8(outFile).c_str());
    return 0;
}

int runServe(int argc, wchar_t** argv) {
    ServerConfig cfg;
    for (int i = 2; i < argc; i++) {
        std::wstring a = argv[i];
        auto next = [&](std::wstring& dst) -> bool {
            if (i + 1 >= argc) return false;
            dst = argv[++i];
            return true;
        };
        std::wstring v;
        if (a == L"--port" && next(v))            cfg.port = _wtoi(v.c_str());
        else if (a == L"--token" && next(v))      cfg.token = toUtf8(v);
        else if (a == L"--idle-exit" && next(v))  cfg.idleExitSec = _wtoi(v.c_str());
        else if (a == L"--parent-pid" && next(v)) {
            wchar_t* end = nullptr;
            unsigned long pid = wcstoul(v.c_str(), &end, 10);
            if (!pid || !end || *end || v[0] == L'-') {
                fprintf(stderr, "[错误] --parent-pid 需要正整数 PID\n");
                return 1;
            }
            cfg.parentPid = pid;
        }
        else if (a == L"--quiet")                 cfg.quiet = true;
        else printf("[警告] 忽略未知参数: %ls\n", a.c_str());
    }
    return runServer(cfg);
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    SetConsoleOutputCP(CP_UTF8);

    // 整个程序按 /arch:AVX2 编译（语义分组的点积要用 AVX2 + FMA + F16C）。
    // 在跑任何业务代码之前先确认，否则老 CPU 上会以"非法指令"直接崩掉，
    // 前端只能看到一个没有原因的进程退出。
    if (!cpuHasAvx2()) {
        fprintf(stderr, "[错误] 本程序需要支持 AVX2 / FMA 的 CPU"
                        "（Intel Haswell 或 AMD Excavator 及更新型号）\n");
        return 2;
    }

    if (argc < 2) {
        usage();
        return 1;
    }
    if (_wcsicmp(argv[1], L"scan") == 0) return runCli(argc, argv);
    if (_wcsicmp(argv[1], L"serve") == 0) return runServe(argc, argv);
    if (_wcsicmp(argv[1], L"help") == 0 || _wcsicmp(argv[1], L"--help") == 0) {
        usage();
        return 0;
    }
    usage();
    return 1;
}
