// server.cpp - 本地 HTTP 服务：/ping /job /result /cache/* /delete/* /semgroup*
//
// 只服务本机的相似图窗口（127.0.0.1 + X-Token）。索引缓存和文件回收都由
// 主程序（Neutralino 侧）完成，后端进程自身不写磁盘，因此不需要任何写入权限。

#include "server.h"
#include "pipeline.h"
#include "semgroup.h"
#include "json.h"
#include "util.h"

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

#pragma comment(lib, "ws2_32.lib")

namespace {

const char* kVersion = "0.5.0";

// ---------------------------------------------------------------- 请求结构

struct HttpReq {
    std::string method;
    std::string path;
    std::string query;
    std::string body;
    std::vector<std::pair<std::string, std::string>> headers;

    std::string header(const char* key) const {
        for (const auto& kv : headers) {
            if (_stricmp(kv.first.c_str(), key) == 0) return kv.second;
        }
        return std::string();
    }
};

std::string queryParam(const std::string& query, const char* key) {
    size_t pos = 0;
    while (pos < query.size()) {
        size_t amp = query.find('&', pos);
        if (amp == std::string::npos) amp = query.size();
        std::string kv = query.substr(pos, amp - pos);
        size_t eq = kv.find('=');
        std::string k = (eq == std::string::npos) ? kv : kv.substr(0, eq);
        std::string v = (eq == std::string::npos) ? std::string() : kv.substr(eq + 1);
        if (k == key) return v;
        pos = amp + 1;
    }
    return std::string();
}

// ---------------------------------------------------------------- 任务状态

struct Job {
    std::mutex m;
    int state = 0;              // 0=空闲 1=运行 2=完成 3=失败 4=取消
    std::string phase = "idle";
    size_t done = 0, total = 0;
    std::wstring cur;           // 正在处理的文件（让界面能显示"在动"）
    uint32_t curMs = 0;
    uint64_t tStart = 0, tEnd = 0;
    std::string error;

    ScanOutcome out;
    ScanOptions opt;

    std::atomic<bool> cancelReq{false};
    std::thread thr;
};

const char* stateName(int s) {
    switch (s) {
        case 1: return "running";
        case 2: return "done";
        case 3: return "error";
        case 4: return "cancelled";
        default: return "idle";
    }
}

class JobSink : public ProgressSink {
public:
    explicit JobSink(Job& j) : job_(j) {}
    void onProgress(const char* phase, size_t done, size_t total) override {
        std::lock_guard<std::mutex> lk(job_.m);
        job_.phase = phase;
        job_.done = done;
        job_.total = total;
        if (phase && strcmp(phase, "hash") != 0) {
            job_.cur.clear();
            job_.curMs = 0;
        }
    }
    void onCurrent(const std::wstring& path, uint32_t elapsedMs) override {
        std::lock_guard<std::mutex> lk(job_.m);
        job_.cur = path;
        job_.curMs = elapsedMs;
    }
    bool cancelled() override { return job_.cancelReq.load(); }

private:
    Job& job_;
};

// ---------------------------------------------------------------- 语义分组状态

// 语义分组与扫描任务是两条独立的路：前者同步算、几秒内返回，后者是长任务。
// 分开管就不必让"相似图查找"的两种模式互相等锁。
struct SemState {
    std::mutex busy;                 // try_lock 成功才允许开始新的一次
    std::mutex m;                    // 保护下面几个字段
    bool running = false;
    std::string phase = "idle";
    size_t done = 0, total = 0;
    uint64_t tStart = 0;
    SemCancel cancel;
};

class SemSink : public ProgressSink {
public:
    explicit SemSink(SemState& s) : st_(s) {}
    void onProgress(const char* phase, size_t done, size_t total) override {
        std::lock_guard<std::mutex> lk(st_.m);
        st_.phase = phase ? phase : "";
        st_.done = done;
        st_.total = total;
    }
    bool cancelled() override { return st_.cancel.flag.load(); }

private:
    SemState& st_;
};

// ---------------------------------------------------------------- 全局状态

struct Ctx {
    ServerConfig cfg;
    Job job;
    SemState sem;
    IndexMap memoryIndex;              // 前端送进来的哈希索引，只留内存
    std::atomic<bool> hasIndex{false};
    std::map<int, ImageRec> prepared;  // 最近一次 prepare 发放的删除授权，重新扫描即失效
    SOCKET listener = INVALID_SOCKET;
    int port = 0;
    std::atomic<uint64_t> lastBeat{0};
    std::atomic<bool> stop{false};
    std::mutex connMutex;
    std::condition_variable connDone;
    size_t activeConnections = 0;
    std::mutex mutationMutex;          // 扫描、删除、清缓存互斥，避免操作到被替换的旧结果
};

Ctx g;

uint64_t nowTick() {
    using namespace std::chrono;
    return (uint64_t)duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

std::string randomToken() {
    static const char* hex = "0123456789abcdef";
    LARGE_INTEGER q;
    QueryPerformanceCounter(&q);
    uint64_t seed = (uint64_t)q.QuadPart ^ ((uint64_t)GetCurrentProcessId() << 32) ^ nowTick();
    std::string s;
    for (int i = 0; i < 24; i++) {
        seed = seed * 6364136223846793005ull + 1442695040888963407ull;
        s.push_back(hex[(seed >> 33) & 0xF]);
    }
    return s;
}

// ---------------------------------------------------------------- HTTP 基础

bool sendAll(SOCKET s, const char* data, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        int n = ::send(s, data + sent, (int)(len - sent), 0);
        if (n <= 0) return false;
        sent += (size_t)n;
    }
    return true;
}

void sendResponse(SOCKET s, int code, const char* reason, const std::string& body,
                  const char* ctype = "application/json; charset=utf-8") {
    std::string head;
    head.reserve(256);
    head += "HTTP/1.1 " + std::to_string(code) + " " + reason + "\r\n";
    head += std::string("Content-Type: ") + ctype + "\r\n";
    head += "Content-Length: " + std::to_string(body.size()) + "\r\n";
    head += "Access-Control-Allow-Origin: *\r\n";
    head += "Access-Control-Allow-Headers: X-Token, Content-Type\r\n";
    head += "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n";
    head += "Access-Control-Max-Age: 86400\r\n";
    head += "Cache-Control: no-store\r\n";
    head += "Connection: close\r\n\r\n";
    if (!sendAll(s, head.data(), head.size())) return;
    if (!body.empty()) sendAll(s, body.data(), body.size());
}

void sendErr(SOCKET s, int code, const char* reason, const std::string& msg) {
    std::string b = "{\"ok\":false,\"error\":\"" + jsonEscape(msg) + "\"}";
    sendResponse(s, code, reason, b);
}

bool readRequest(SOCKET s, HttpReq& req) {
    std::string buf;
    buf.reserve(8192);
    char tmp[16384];
    size_t headerEnd = std::string::npos;

    const size_t kMaxHeader = 64 * 1024;

    while (headerEnd == std::string::npos) {
        int n = ::recv(s, tmp, sizeof(tmp), 0);
        if (n <= 0) return false;
        buf.append(tmp, (size_t)n);
        headerEnd = buf.find("\r\n\r\n");
        if (headerEnd == std::string::npos && buf.size() > kMaxHeader) return false;
    }

    // 请求行
    size_t lineEnd = buf.find("\r\n");
    if (lineEnd == std::string::npos || lineEnd > headerEnd) return false;
    std::string line = buf.substr(0, lineEnd);
    size_t sp1 = line.find(' ');
    size_t sp2 = (sp1 == std::string::npos) ? std::string::npos : line.find(' ', sp1 + 1);
    if (sp1 == std::string::npos || sp2 == std::string::npos) return false;
    req.method = line.substr(0, sp1);
    std::string target = line.substr(sp1 + 1, sp2 - sp1 - 1);
    size_t q = target.find('?');
    if (q == std::string::npos) {
        req.path = target;
    } else {
        req.path = target.substr(0, q);
        req.query = target.substr(q + 1);
    }

    // 头部
    size_t pos = lineEnd + 2;
    while (pos < headerEnd) {
        size_t e = buf.find("\r\n", pos);
        if (e == std::string::npos || e > headerEnd) break;
        std::string h = buf.substr(pos, e - pos);
        size_t colon = h.find(':');
        if (colon != std::string::npos) {
            std::string k = h.substr(0, colon);
            std::string v = h.substr(colon + 1);
            size_t b = v.find_first_not_of(" \t");
            if (b != std::string::npos) v = v.substr(b);
            req.headers.emplace_back(std::move(k), std::move(v));
        }
        pos = e + 2;
    }

    size_t contentLen = 0;
    {
        std::string cl = req.header("Content-Length");
        if (!cl.empty()) contentLen = (size_t)strtoull(cl.c_str(), nullptr, 10);
        // 索引导入与语义分组的请求体是唯一的大包：
        // 后者每张图一个 {hash,row}，3 万张约 1.5MB
        const size_t bodyLimit = (req.path == "/cache/import") ? 64u * 1024 * 1024
                                : (req.path == "/semgroup")   ? 16u * 1024 * 1024
                                                              : 1024 * 1024;
        if (contentLen > bodyLimit) return false;
    }

    size_t bodyStart = headerEnd + 4;
    while (buf.size() - bodyStart < contentLen) {
        int n = ::recv(s, tmp, sizeof(tmp), 0);
        if (n <= 0) break;
        buf.append(tmp, (size_t)n);
    }
    if (buf.size() >= bodyStart) {
        size_t avail = buf.size() - bodyStart;
        req.body = buf.substr(bodyStart, contentLen < avail ? contentLen : avail);
    }
    return req.body.size() == contentLen;
}

// ---------------------------------------------------------------- JSON 输出

// 组内还有多少成员（跳过已删除的；删除后不足 2 个成员的组就没有意义了）
size_t liveCount(const ScanOutcome& out, const GroupOut& grp) {
    size_t n = 0;
    for (int m : grp.order) {
        if (!(out.recs[m].flags & F_DELETED)) n++;
    }
    return n;
}

// ---------------------------------------------------------------- 任务执行

void finishJob(Job& job, const std::string& err, bool cancelled) {
    std::lock_guard<std::mutex> lk(job.m);
    job.tEnd = nowTick();
    if (!err.empty()) {
        job.state = 3;
        job.error = err;
    } else {
        job.state = cancelled ? 4 : 2;
        job.phase = "done";
    }
    job.cur.clear();
    job.curMs = 0;
    if (!cancelled && err.empty()) {
        job.done = job.out.st.hashed;
        job.total = job.out.st.hashed;
    }
}

bool startJob(const ScanOptions& opt, std::string& err) {
    Job& job = g.job;
    if (g.stop.load()) { err = "服务正在退出"; return false; }
    {
        std::lock_guard<std::mutex> lk(job.m);
        if (job.state == 1) { err = "已有任务在运行，请先取消或等待完成"; return false; }
    }
    if (job.thr.joinable()) job.thr.join();

    {
        std::lock_guard<std::mutex> lk(job.m);
        job.out = ScanOutcome();
        job.opt = opt;
        job.state = 1;
        job.phase = "walk";
        job.done = job.total = 0;
        job.cur.clear();
        job.curMs = 0;
        job.error.clear();
        job.tStart = nowTick();
        job.tEnd = 0;
    }
    g.prepared.clear();
    job.cancelReq.store(false);

    job.thr = std::thread([&job, opt]() {
        JobSink sink(job);
        ScanOutcome out;
        const std::string e = runScan(opt, &sink, out);
        const bool cancelled = out.cancelled;
        // 结果在锁内换上，避免 /result 读到半成品
        {
            std::lock_guard<std::mutex> lk(job.m);
            job.out = std::move(out);
        }
        g.hasIndex = true;   // 取消时 runScan 也会把已算完的哈希写进内存索引
        finishJob(job, e, cancelled);
    });
    if (g.stop.load()) job.cancelReq.store(true);
    return true;
}

// ---------------------------------------------------------------- 路由

void requestStop() {
    g.job.cancelReq.store(true);
    if (!g.stop.exchange(true) && g.listener != INVALID_SOCKET) closesocket(g.listener);
}

bool jobRunning() {
    std::lock_guard<std::mutex> lk(g.job.m);
    return g.job.state == 1;
}

void handlePing(SOCKET s) {
    std::lock_guard<std::mutex> lk(g.job.m);
    const std::string b = "{\"ok\":true,\"app\":\"simindex\",\"version\":\"" + std::string(kVersion) +
                          "\",\"state\":\"" + stateName(g.job.state) + "\"}";
    sendResponse(s, 200, "OK", b);
}

void handleCacheTransfer(SOCKET s, const HttpReq& req) {
    if (jobRunning()) { sendErr(s, 409, "Conflict", "扫描进行中"); return; }
    if (req.method == "POST") {
        if (!decodeIndex(req.body, g.memoryIndex)) {
            sendErr(s, 400, "Bad Request", "索引损坏或算法版本不兼容");
            return;
        }
        g.hasIndex = !req.body.empty();
        sendResponse(s, 200, "OK", "{\"ok\":true,\"bytes\":" + std::to_string(req.body.size()) + "}");
        return;
    }
    if (!g.hasIndex) { sendErr(s, 404, "Not Found", "尚无索引"); return; }
    sendResponse(s, 200, "OK", encodeIndex(g.memoryIndex), "application/octet-stream");
}

void handleCacheClear(SOCKET s) {
    if (jobRunning()) { sendErr(s, 409, "Conflict", "扫描进行中，无法清除缓存"); return; }
    g.memoryIndex.clear();
    g.hasIndex = false;
    sendResponse(s, 200, "OK", "{\"ok\":true}");
}

void handleJobStatus(SOCKET s) {
    std::lock_guard<std::mutex> lk(g.job.m);
    const Job& job = g.job;
    const uint64_t el = (job.tEnd ? job.tEnd : nowTick()) - (job.tStart ? job.tStart : nowTick());
    std::string b = "{\"state\":\"" + std::string(stateName(job.state)) + "\"" +
                    ",\"phase\":\"" + jsonEscape(job.phase) + "\"" +
                    ",\"done\":" + std::to_string(job.done) +
                    ",\"total\":" + std::to_string(job.total) +
                    ",\"cached\":" + std::to_string(job.out.st.cached) +
                    ",\"cur\":\"" + jsonEscape(toUtf8(job.cur)) + "\"" +
                    ",\"curMs\":" + std::to_string(job.curMs) +
                    ",\"elapsedMs\":" + std::to_string(el) +
                    ",\"error\":\"" + jsonEscape(job.error) + "\"}";
    sendResponse(s, 200, "OK", b);
}

void handleStartJob(SOCKET s, const HttpReq& req) {
    JVal v;
    std::string perr;
    if (!jsonParse(req.body, v, perr) || !v.isObj()) {
        sendErr(s, 400, "Bad Request", "请求体不是合法 JSON: " + perr);
        return;
    }
    const JVal* roots = v.get("roots");
    if (!roots || !roots->isArr() || roots->arr.empty()) {
        sendErr(s, 400, "Bad Request", "缺少 roots");
        return;
    }

    ScanOptions opt;
    opt.memoryIndex = &g.memoryIndex;
    for (const auto& r : roots->arr) {
        const std::string p = r.str("path");
        if (p.empty()) { sendErr(s, 400, "Bad Request", "roots[].path 为空"); return; }
        const std::wstring wp = normPath(fromUtf8(p));
        const DWORD attr = GetFileAttributesW(longPath(wp).c_str());
        if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
            sendErr(s, 400, "Bad Request", "目录不存在: " + p);
            return;
        }
        RootCfg root;
        root.path = wp;
        root.prot = r.boolean("protected", false);
        root.main = r.boolean("main", false);
        root.scanLevel = r.boolean("scanLevel", true);
        root.scanChildren = r.boolean("scanChildren", true);
        root.uniqueOnly = r.boolean("uniqueOnly", false);
        opt.roots.push_back(std::move(root));
    }

    if (const JVal* ex = v.get("excludes"); ex && ex->isArr()) {
        for (const auto& e : ex->arr) {
            if (e.isStr() && !e.s.empty()) opt.exPaths.push_back(normPath(fromUtf8(e.s)));
        }
    }
    if (const JVal* ex = v.get("exnames"); ex && ex->isArr()) {
        for (const auto& e : ex->arr) {
            if (e.isStr() && !e.s.empty()) opt.exNames.push_back(fromUtf8(e.s));
        }
    }
    opt.mode = (int)v.number("mode", 3);
    if (opt.mode < 0 || opt.mode > 5) opt.mode = 3;
    // 完全一致档：只比对文件内容，下面的阈值即使传了也不生效
    opt.exactOnly = v.boolean("exactOnly", false);
    opt.threads = (int)v.number("threads", 0);
    opt.keepSecondary = v.boolean("keepSecondary", false);
    opt.useCache = v.boolean("useCache", true);

    // 自定义阈值（可选）：{phash,dhash,whash,color}，每项 -1 表示该项不参与判定
    if (const JVal* th = v.get("thresholds"); th && th->isObj()) {
        const int ph = (int)th->number("phash", -1);
        const int dh = (int)th->number("dhash", -1);
        const int wh = (int)th->number("whash", -1);
        const int cp = (int)th->number("color", -1);
        const auto okHash = [](int x) { return x >= -1 && x <= 64; };
        if (!okHash(ph) || !okHash(dh) || !okHash(wh) || cp < -1 || cp > 100) {
            sendErr(s, 400, "Bad Request", "阈值超出范围（哈希 0..64，颜色 0..100，-1 表示关闭）");
            return;
        }
        // 四项全 -1 是合法组合：等于"完全一致"档，只保留逐字节相同的分组
        opt.customTh = true;
        opt.th.name = "自定义";
        opt.th.ph = ph;
        opt.th.dh = dh;
        opt.th.wh = wh;
        opt.th.colorPct = cp;
    }

    std::string err;
    if (!startJob(opt, err)) {
        sendErr(s, 409, "Conflict", err);
        return;
    }
    sendResponse(s, 200, "OK", "{\"ok\":true,\"state\":\"running\"}");
}

void handleCancel(SOCKET s) {
    const bool running = jobRunning();
    if (running) g.job.cancelReq.store(true);
    sendResponse(s, 200, "OK", std::string("{\"ok\":true,\"cancelling\":") + (running ? "true" : "false") + "}");
}

void handleResult(SOCKET s, const HttpReq& req) {
    std::lock_guard<std::mutex> lk(g.job.m);
    const Job& job = g.job;
    if (job.state != 2 && job.state != 4) {
        sendErr(s, 409, "Conflict", "任务尚未完成");
        return;
    }

    int offset = atoi(queryParam(req.query, "offset").c_str());
    int limit = atoi(queryParam(req.query, "limit").c_str());
    if (offset < 0) offset = 0;
    if (limit <= 0) limit = 20;
    if (limit > 500) limit = 500;

    const auto& og = job.out.groups;

    // 删除后成员不足 2 个的组不再有意义，从列表里隐去
    std::vector<size_t> vis;
    vis.reserve(og.size());
    for (size_t i = 0; i < og.size(); i++) {
        if (liveCount(job.out, og[i]) >= 2) vis.push_back(i);
    }
    const size_t total = vis.size();
    const size_t begin = (size_t)offset < total ? (size_t)offset : total;
    size_t end = begin + (size_t)limit;
    if (end > total) end = total;

    std::string b = "{\"total\":" + std::to_string(total) +
                    ",\"offset\":" + std::to_string(begin) +
                    ",\"limit\":" + std::to_string(limit) +
                    ",\"groups\":[";

    for (size_t k = begin; k < end; k++) {
        const GroupOut& grp = og[vis[k]];
        if (k != begin) b += ",";
        b += std::string("\n{\"exact\":") + (grp.exact ? "true" : "false") +
             ",\"maxDist\":" + std::to_string(grp.maxDist) +
             ",\"items\":[";
        bool first = true;
        for (int m : grp.order) {
            const ImageRec& r = job.out.recs[m];
            if (r.flags & F_DELETED) continue;
            const char* role = (r.flags & F_PROTECTED) ? "protected" : (m == grp.keep ? "keep" : "dup");
            if (!first) b += ",";
            first = false;
            b += "\n {\"id\":" + std::to_string(m) +
                 ",\"path\":\"" + jsonEscape(toUtf8(r.path)) + "\"" +
                 ",\"size\":" + std::to_string(r.size) +
                 ",\"w\":" + std::to_string(r.w) +
                 ",\"h\":" + std::to_string(r.h) +
                 ",\"mtime\":" + std::to_string(r.mtime) +
                 ",\"root\":" + std::to_string(r.root) +
                 ",\"role\":\"" + role + "\"}";
        }
        b += "]}";
    }
    b += "\n]}";
    sendResponse(s, 200, "OK", b);
}

// ---------------------------------------------------------------- 语义分组

// 同步执行：向量在后端读、点积和分组都在后端算，前端只等一个结果。
// 6000 张约 0.2 秒、3 万张几秒，用进度轮询比异步 job 状态机省一整套状态字段；
// 真正跑得久时前端每 250ms 拉一次 /semgroup/progress，进度条照样能动。
void handleSemGroup(SOCKET s, const HttpReq& req) {
    JVal v;
    std::string perr;
    if (!jsonParse(req.body, v, perr) || !v.isObj()) {
        sendErr(s, 400, "Bad Request", "请求体不是合法 JSON: " + perr);
        return;
    }
    const std::string dirU8 = v.str("cacheDir");
    if (dirU8.empty()) { sendErr(s, 400, "Bad Request", "缺少 cacheDir"); return; }

    const JVal* picks = v.get("picks");
    if (!picks || !picks->isArr() || picks->arr.empty()) {
        sendErr(s, 400, "Bad Request", "缺少 picks");
        return;
    }

    std::vector<SemPickIn> ins;
    ins.reserve(picks->arr.size());
    for (const auto& e : picks->arr) {
        if (!e.isObj()) continue;
        SemPickIn p;
        p.hash = e.str("hash");
        const JVal* rows = e.get("rows");
        if (rows && rows->isArr()) {
            p.rows.reserve(rows->arr.size());
            for (const auto& r : rows->arr) {
                if (r.isNum() && std::floor(r.num) == r.num) p.rows.push_back((int)r.num);
            }
        }
        if (!p.hash.empty() && !p.rows.empty()) ins.push_back(std::move(p));
    }
    if (ins.empty()) { sendErr(s, 400, "Bad Request", "picks 里没有可用的行"); return; }

    float th = (float)v.number("threshold", 0.92);
    if (!(th > 0.0f && th <= 1.0f)) th = 0.92f;
    const int dim = (int)v.number("dim", 768);

    std::unique_lock<std::mutex> busy(g.sem.busy, std::try_to_lock);
    if (!busy.owns_lock()) {
        sendErr(s, 409, "Conflict", "已有一次语义分组在进行");
        return;
    }

    g.sem.cancel.flag.store(false);
    {
        std::lock_guard<std::mutex> lk(g.sem.m);
        g.sem.running = true;
        g.sem.phase = "load";
        g.sem.done = g.sem.total = 0;
        g.sem.tStart = nowTick();
    }

    SemGroupStats st;
    std::vector<SemGroupOut> groups;
    SemSink sink(g.sem);
    const std::string err = runSemGroup(fromUtf8(dirU8), ins, th, dim, g.sem.cancel, st, groups, &sink);

    {
        std::lock_guard<std::mutex> lk(g.sem.m);
        g.sem.running = false;
        g.sem.phase = "idle";
    }
    if (!err.empty()) { sendErr(s, 400, "Bad Request", err); return; }

    char num[160];
    std::string b;
    b.reserve(320 + groups.size() * 96);
    b += "{\"ok\":true,\"count\":" + std::to_string(st.loaded) +
         ",\"picked\":" + std::to_string(st.picked) +
         ",\"dim\":" + std::to_string(st.dim) +
         ",\"edges\":" + std::to_string(st.edges) +
         ",\"truncated\":" + (st.truncated ? "true" : "false") +
         ",\"cancelled\":" + (st.cancelled ? "true" : "false");
    snprintf(num, sizeof(num), ",\"loadMs\":%.0f,\"matchMs\":%.0f,\"groupMs\":%.0f",
             st.msLoad, st.msMatch, st.msGroup);
    b += num;
    b += ",\"groups\":[";
    for (size_t i = 0; i < groups.size(); i++) {
        const SemGroupOut& gr = groups[i];
        if (i) b += ',';
        snprintf(num, sizeof(num), "{\"avg\":%.4f,\"min\":%.4f,\"max\":%.4f,\"members\":[",
                 gr.avg, gr.mn, gr.mx);
        b += num;
        for (size_t k = 0; k < gr.members.size(); k++) {
            if (k) b += ',';
            b += std::to_string(gr.members[k]);
        }
        b += "]}";
    }
    b += "]}";
    sendResponse(s, 200, "OK", b);
}

void handleSemProgress(SOCKET s) {
    std::lock_guard<std::mutex> lk(g.sem.m);
    const uint64_t el = g.sem.tStart ? nowTick() - g.sem.tStart : 0;
    const std::string b = "{\"ok\":true,\"running\":" + std::string(g.sem.running ? "true" : "false") +
                          ",\"phase\":\"" + jsonEscape(g.sem.phase) + "\"" +
                          ",\"done\":" + std::to_string(g.sem.done) +
                          ",\"total\":" + std::to_string(g.sem.total) +
                          ",\"elapsedMs\":" + std::to_string(el) + "}";
    sendResponse(s, 200, "OK", b);
}

void handleSemCancel(SOCKET s) {
    bool running;
    {
        std::lock_guard<std::mutex> lk(g.sem.m);
        running = g.sem.running;
    }
    g.sem.cancel.flag.store(true);
    sendResponse(s, 200, "OK",
                 std::string("{\"ok\":true,\"cancelling\":") + (running ? "true" : "false") + "}");
}

// ---------------------------------------------------------------- 删除

// 删除前逐条复核：ID 有效、未被删、未受保护、落在扫描根内且不在排除目录。
// commit 额外要求 prepare 发放过授权，并确认文件确实已经离开原位。
struct DelCand {
    int id = -1;
    std::wstring path;
    uint64_t size = 0;
    bool ok = true;
    std::string error;
};

void reviewIds(const std::vector<JVal>& ids, bool commit, std::vector<DelCand>& cands) {
    const Job& job = g.job;
    std::set<int> seen;
    for (const auto& e : ids) {
        if (!e.isNum() || std::floor(e.num) != e.num) continue;
        const int id = (int)e.num;
        if (!seen.insert(id).second) continue;   // 同一请求里重复的 ID 只算一次

        DelCand c;
        c.id = id;
        auto fail = [&c](std::string msg) { c.ok = false; c.error = std::move(msg); };

        if (id < 0 || (size_t)id >= job.out.recs.size()) {
            fail("无效的文件 ID");
            cands.push_back(std::move(c));
            continue;
        }
        const ImageRec& r = job.out.recs[id];
        c.path = r.path;
        c.size = r.size;

        const bool inRoot = std::any_of(job.opt.roots.begin(), job.opt.roots.end(),
            [&](const RootCfg& root) { return pathStartsWith(r.path, root.path); });
        const bool excluded = std::any_of(job.opt.exPaths.begin(), job.opt.exPaths.end(),
            [&](const std::wstring& ex) { return pathStartsWith(r.path, ex); });

        if (r.flags & F_DELETED) {
            fail("已删除");
        } else if (r.flags & F_PROTECTED) {
            fail("受保护文件不可删除");
        } else if (!inRoot) {
            fail("不在任何扫描根目录内");
        } else if (excluded) {
            fail("位于排除目录内");
        } else if (commit) {
            auto issued = g.prepared.find(id);
            if (issued == g.prepared.end() || issued->second.path != r.path ||
                issued->second.size != r.size || issued->second.mtime != r.mtime) {
                fail("ID 未经 prepare 授权或已失效");
            } else {
                SetLastError(ERROR_SUCCESS);
                const DWORD attrs = GetFileAttributesW(longPath(r.path).c_str());
                const DWORD error = GetLastError();
                if (attrs != INVALID_FILE_ATTRIBUTES ||
                    (error != ERROR_FILE_NOT_FOUND && error != ERROR_PATH_NOT_FOUND)) {
                    fail("文件仍存在或无法确认已移除");
                }
            }
        } else {
            // 扫描后被改动过的文件不再可信
            WIN32_FILE_ATTRIBUTE_DATA fad;
            if (!GetFileAttributesExW(longPath(r.path).c_str(), GetFileExInfoStandard, &fad)) {
                fail("文件不存在或无法访问");
            } else {
                const uint64_t size = ((uint64_t)fad.nFileSizeHigh << 32) | fad.nFileSizeLow;
                const uint64_t mtime = ((uint64_t)fad.ftLastWriteTime.dwHighDateTime << 32) |
                                       fad.ftLastWriteTime.dwLowDateTime;
                if (size != r.size || mtime != r.mtime) fail("扫描后文件已变化，请重新扫描");
            }
        }
        cands.push_back(std::move(c));
    }

    // 任意请求都不能删掉组内最后一份：预留幸存项后再继续
    for (const auto& grp : job.out.groups) {
        bool survivor = false;
        for (int m : grp.order) {
            if (job.out.recs[m].flags & F_DELETED) continue;
            const bool requested = std::any_of(cands.begin(), cands.end(),
                [&](const DelCand& c) { return c.ok && c.id == m; });
            if (!requested) { survivor = true; break; }
        }
        if (survivor) continue;
        int keep = grp.keep;
        if (keep < 0 || (job.out.recs[keep].flags & F_DELETED)) {
            keep = -1;
            for (int m : grp.order) {
                if (!(job.out.recs[m].flags & F_DELETED)) { keep = m; break; }
            }
        }
        for (auto& c : cands) {
            if (c.ok && c.id == keep) {
                c.ok = false;
                c.error = "必须保留组内最后一份副本";
            }
        }
    }
}

// 解析 ids 并复核；返回空串表示可以继续，否则 code/msg 是要回给前端的错
std::string parseDeleteReq(const HttpReq& req, bool commit, std::vector<DelCand>& cands, int& code) {
    JVal v;
    std::string perr;
    if (!jsonParse(req.body, v, perr) || !v.isObj()) {
        code = 400;
        return "请求体不是合法 JSON: " + perr;
    }
    const JVal* ids = v.get("ids");
    if (!ids || !ids->isArr() || ids->arr.empty()) {
        code = 400;
        return "缺少 ids";
    }
    std::lock_guard<std::mutex> lk(g.job.m);
    if (g.job.state == 1) { code = 409; return "扫描进行中，无法删除"; }
    if (g.job.out.recs.empty()) { code = 409; return "没有可操作的结果"; }
    reviewIds(ids->arr, commit, cands);
    return std::string();
}

std::string delCandJson(const DelCand& c) {
    return "{\"id\":" + std::to_string(c.id) +
           ",\"path\":\"" + jsonEscape(toUtf8(c.path)) + "\"" +
           ",\"size\":" + std::to_string(c.size);
}

// 第一步：核对并发放删除授权，告诉前端哪些文件可以去回收站
void handleDeletePrepare(SOCKET s, const HttpReq& req) {
    std::vector<DelCand> cands;
    int code = 400;
    const std::string err = parseDeleteReq(req, false, cands, code);
    if (!err.empty()) {
        sendErr(s, code, code == 400 ? "Bad Request" : "Conflict", err);
        return;
    }

    std::lock_guard<std::mutex> lk(g.job.m);
    g.prepared.clear();
    std::string candidates, items;
    for (const auto& c : cands) {
        if (!items.empty()) items += ",";
        items += delCandJson(c) + ",\"ok\":" + (c.ok ? "true" : "false") +
                 (c.ok ? "" : ",\"error\":\"" + jsonEscape(c.error) + "\"") + "}";
        if (!c.ok) continue;
        g.prepared[c.id] = g.job.out.recs[c.id];
        if (!candidates.empty()) candidates += ",";
        candidates += delCandJson(c) + "}";
    }
    sendResponse(s, 200, "OK",
                 "{\"ok\":true,\"candidates\":[" + candidates + "],\"items\":[" + items + "]}");
}

// 第二步：前端已把文件移进回收站，这里确认并更新结果集，顺便给出审计 CSV
void handleDeleteCommit(SOCKET s, const HttpReq& req) {
    std::vector<DelCand> cands;
    int code = 400;
    const std::string err = parseDeleteReq(req, true, cands, code);
    if (!err.empty()) {
        sendErr(s, code, code == 400 ? "Bad Request" : "Conflict", err);
        return;
    }

    std::lock_guard<std::mutex> lk(g.job.m);
    SYSTEMTIME ts;
    GetLocalTime(&ts);
    char stamp[32];
    snprintf(stamp, sizeof(stamp), "%04d-%02d-%02d %02d:%02d:%02d",
             ts.wYear, ts.wMonth, ts.wDay, ts.wHour, ts.wMinute, ts.wSecond);

    size_t deleted = 0, failed = 0;
    uint64_t freed = 0;
    std::string items, audit = "time,result,size,group,path\r\n";

    for (const auto& c : cands) {
        if (c.ok) {
            g.job.out.recs[c.id].flags |= F_DELETED;
            g.prepared.erase(c.id);
            deleted++;
            freed += c.size;
        } else {
            failed++;
        }

        if (!items.empty()) items += ",";
        items += delCandJson(c) + ",\"ok\":" + (c.ok ? "true" : "false") +
                 (c.ok ? "" : ",\"error\":\"" + jsonEscape(c.error) + "\"") + "}";

        // 组号只是为了让人看得懂日志
        std::string group = "-";
        for (size_t gi = 0; gi < g.job.out.groups.size(); gi++) {
            const auto& ord = g.job.out.groups[gi].order;
            if (std::find(ord.begin(), ord.end(), c.id) != ord.end()) {
                group = "G" + std::to_string(gi + 1);
                break;
            }
        }
        std::string quoted;
        for (char ch : toUtf8(c.path)) {
            if (ch == '"') quoted += '"';
            quoted += ch;
        }
        audit += std::string(stamp) + "," + (c.ok ? "deleted" : "failed") + "," +
                 std::to_string(c.size) + "," + group + ",\"" + quoted + "\"\r\n";
    }

    sendResponse(s, 200, "OK",
                 "{\"ok\":true,\"deleted\":" + std::to_string(deleted) +
                 ",\"failed\":" + std::to_string(failed) +
                 ",\"freedBytes\":" + std::to_string(freed) +
                 ",\"auditLog\":\"" + jsonEscape(audit) + "\"" +
                 ",\"items\":[" + items + "]}");
}

// ---------------------------------------------------------------- 连接处理

void handleConn(SOCKET sock) {
    struct ConnectionGuard {
        ~ConnectionGuard() {
            std::lock_guard<std::mutex> lk(g.connMutex);
            --g.activeConnections;
            g.connDone.notify_all();
        }
    } connectionGuard;

    // 单次请求即关闭，给个超时避免半开连接挂住线程
    DWORD tv = 15000;
    setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, (const char*)&tv, sizeof(tv));
    setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, (const char*)&tv, sizeof(tv));

    HttpReq req;
    if (!readRequest(sock, req)) {
        closesocket(sock);
        return;
    }

    if (req.method == "OPTIONS") {
        sendResponse(sock, 204, "No Content", std::string());
        closesocket(sock);
        return;
    }

    // 令牌校验（/ping 免校验，便于探测存活）
    if (req.path != "/ping" && !g.cfg.token.empty() && req.header("X-Token") != g.cfg.token) {
        sendErr(sock, 401, "Unauthorized", "令牌无效");
        closesocket(sock);
        return;
    }

    // /ping 只是存活探测（可能来自另一个窗口找端口），不该续租，否则空闲退出永远不触发
    if (req.path != "/ping") g.lastBeat.store(nowTick());

    // 会改动结果的请求串行化，避免扫描与删除、缓存搬运撞在一起
    const bool mutating =
        (req.method == "POST" && (req.path == "/job" || req.path == "/cache/clear" ||
                                  req.path == "/cache/import" || req.path == "/delete/prepare" ||
                                  req.path == "/delete/commit")) ||
        (req.method == "GET" && req.path == "/cache/export");
    std::unique_lock<std::mutex> mutationLock(g.mutationMutex, std::defer_lock);
    if (mutating) mutationLock.lock();

    if (req.path == "/ping" && req.method == "GET") {
        handlePing(sock);
    } else if (req.path == "/heartbeat" && req.method == "POST") {
        sendResponse(sock, 200, "OK", "{\"ok\":true}");
    } else if ((req.path == "/cache/export" && req.method == "GET") ||
               (req.path == "/cache/import" && req.method == "POST")) {
        handleCacheTransfer(sock, req);
    } else if (req.path == "/cache/clear" && req.method == "POST") {
        handleCacheClear(sock);
    } else if (req.path == "/delete/prepare" && req.method == "POST") {
        handleDeletePrepare(sock, req);
    } else if (req.path == "/delete/commit" && req.method == "POST") {
        handleDeleteCommit(sock, req);
    } else if (req.path == "/job" && req.method == "POST") {
        handleStartJob(sock, req);
    } else if (req.path == "/job" && req.method == "GET") {
        handleJobStatus(sock);
    } else if (req.path == "/job/cancel" && req.method == "POST") {
        handleCancel(sock);
    } else if (req.path == "/result" && req.method == "GET") {
        handleResult(sock, req);
    } else if (req.path == "/semgroup" && req.method == "POST") {
        handleSemGroup(sock, req);
    } else if (req.path == "/semgroup/progress" && req.method == "GET") {
        handleSemProgress(sock);
    } else if (req.path == "/semgroup/cancel" && req.method == "POST") {
        handleSemCancel(sock);
    } else if (req.path == "/shutdown" && req.method == "POST") {
        sendResponse(sock, 200, "OK", "{\"ok\":true}");
        requestStop();
    } else {
        sendErr(sock, 404, "Not Found", "未知接口: " + req.path);
    }

    shutdown(sock, SD_BOTH);
    closesocket(sock);
}

}  // namespace

int runServer(const ServerConfig& cfg) {
    g.cfg = cfg;
    if (g.cfg.token.empty()) g.cfg.token = randomToken();

    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        fprintf(stderr, "[错误] winsock 初始化失败\n");
        return 1;
    }

    g.listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (g.listener == INVALID_SOCKET) {
        fprintf(stderr, "[错误] 创建 socket 失败\n");
        return 1;
    }
    BOOL yes = TRUE;
    setsockopt(g.listener, SOL_SOCKET, SO_REUSEADDR, (const char*)&yes, sizeof(yes));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);   // 只监听本机
    addr.sin_port = htons((u_short)(cfg.port > 0 ? cfg.port : 0));

    if (bind(g.listener, (sockaddr*)&addr, sizeof(addr)) != 0) {
        fprintf(stderr, "[错误] 绑定 127.0.0.1:%d 失败 (WSA=%d)\n", cfg.port, WSAGetLastError());
        return 1;
    }
    if (listen(g.listener, 16) != 0) {
        fprintf(stderr, "[错误] listen 失败\n");
        return 1;
    }

    int len = sizeof(addr);
    getsockname(g.listener, (sockaddr*)&addr, &len);
    g.port = ntohs(addr.sin_port);

    if (!cfg.quiet) {
        printf("simindex server %s\n", kVersion);
        printf("  监听: http://127.0.0.1:%d\n", g.port);
        printf("  令牌: %s\n", g.cfg.token.c_str());
        printf("  接口: GET /ping | POST /job | GET /job | POST /job/cancel | GET /result\n");
        printf("        POST /delete/prepare | POST /delete/commit | GET/POST /cache/export|import\n");
        printf("        POST /semgroup | GET /semgroup/progress | POST /semgroup/cancel\n");
        fflush(stdout);
    }

    g.lastBeat.store(nowTick());

    HANDLE parent = nullptr;
    if (cfg.parentPid) {
        parent = OpenProcess(SYNCHRONIZE, FALSE, cfg.parentPid);
        // 无法确认父进程存活时直接退出，不留孤儿进程
        if (!parent) requestStop();
    }
    std::thread watchdog;
    if (cfg.idleExitSec > 0 || parent) {
        watchdog = std::thread([&cfg, parent]() {
            while (!g.stop.load()) {
                if ((parent && WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) ||
                    (cfg.idleExitSec > 0 && nowTick() - g.lastBeat.load() > (uint64_t)cfg.idleExitSec * 1000)) {
                    requestStop();
                    break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(100));
            }
        });
    }

    while (!g.stop.load()) {
        sockaddr_in cli{};
        int clen = sizeof(cli);
        SOCKET c = accept(g.listener, (sockaddr*)&cli, &clen);
        if (c == INVALID_SOCKET) {
            if (g.stop.load()) break;
            continue;
        }
        {
            std::lock_guard<std::mutex> lk(g.connMutex);
            ++g.activeConnections;
        }
        std::thread(handleConn, c).detach();
    }

    requestStop();
    if (watchdog.joinable()) watchdog.join();
    if (parent) CloseHandle(parent);
    {
        std::unique_lock<std::mutex> lk(g.connMutex);
        g.connDone.wait(lk, [] { return g.activeConnections == 0; });
    }
    if (g.job.thr.joinable()) {
        g.job.cancelReq.store(true);
        g.job.thr.join();
    }
    WSACleanup();
    return 0;
}
