// store.cpp
#include "store.h"
#include "util.h"

// 关掉 windows.h 的 min/max 宏，避免和 std::min/std::max 冲突
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <cstdio>
#include <vector>
#include <algorithm>
#include <cwctype>

namespace {

bool isImageExt(const std::wstring& name) {
    size_t dot = name.rfind(L'.');
    if (dot == std::wstring::npos) return false;
    std::wstring ext = name.substr(dot + 1);
    for (auto& c : ext) c = (wchar_t)towlower(c);
    for (const wchar_t* e : kImageExts) {
        if (ext == e) return true;
    }
    return false;
}

std::wstring joinPath(const std::wstring& a, const std::wstring& b) {
    if (a.empty()) return b;
    if (a.back() == L'\\') return a + b;
    return a + L"\\" + b;
}

// 系统目录，永远不进
bool isAlwaysSkipDir(const std::wstring& name) {
    return _wcsicmp(name.c_str(), L"$RECYCLE.BIN") == 0 ||
           _wcsicmp(name.c_str(), L"System Volume Information") == 0;
}

struct Walker {
    const ScanOptions* opt;
    std::vector<ImageRec>* out;
    WalkStats* st;

    bool excludedDir(const std::wstring& abs, const std::wstring& name) const {
        for (const auto& p : opt->exPaths) {
            if (pathStartsWith(abs, p)) return true;
        }
        for (const auto& pat : opt->exNames) {
            if (matchWildcard(name, pat)) return true;
        }
        return false;
    }

    void walk(const std::wstring& dir, int rootIdx, bool atRoot = true) {
        const auto& root = opt->roots[rootIdx];
        const size_t leaf = dir.find_last_of(L"\\/");
        const std::wstring name = leaf == std::wstring::npos ? dir : dir.substr(leaf + 1);
        // 根目录也必须先经过排除检查，不能只检查枚举到的子目录。
        if (isAlwaysSkipDir(name) || excludedDir(dir, name)) { st->skippedDirs++; return; }
        std::wstring pattern = longPath(dir);
        if (pattern.empty() || pattern.back() != L'\\') pattern += L'\\';
        pattern += L'*';

        WIN32_FIND_DATAW fd;
        HANDLE h = FindFirstFileExW(pattern.c_str(), FindExInfoBasic, &fd,
                                    FindExSearchNameMatch, nullptr, FIND_FIRST_EX_LARGE_FETCH);
        if (h == INVALID_HANDLE_VALUE) return;

        do {
            const wchar_t* nm = fd.cFileName;
            if (nm[0] == L'.' && (nm[1] == 0 || (nm[1] == L'.' && nm[2] == 0))) continue;
            // 跳过联接点/符号链接，防止目录环
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) continue;

            std::wstring abs = joinPath(dir, nm);
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                if (isAlwaysSkipDir(nm) || excludedDir(abs, nm)) {
                    st->skippedDirs++;
                    continue;
                }
                if (root.scanChildren) walk(abs, rootIdx, false);
            } else {
                if (atRoot && !root.scanLevel) continue;
                if (!isImageExt(nm)) continue;
                ImageRec r;
                r.path  = abs;
                r.size  = ((uint64_t)fd.nFileSizeHigh << 32) | fd.nFileSizeLow;
                r.mtime = ((uint64_t)fd.ftLastWriteTime.dwHighDateTime << 32) | fd.ftLastWriteTime.dwLowDateTime;
                r.root  = rootIdx;
                if (opt->roots[rootIdx].prot) r.flags |= F_PROTECTED;
                out->push_back(std::move(r));
                st->files++;
            }
        } while (FindNextFileW(h, &fd));
        FindClose(h);
    }
};

}  // namespace

void walkAll(const ScanOptions& opt, std::vector<ImageRec>& out, WalkStats& st) {
    Walker w{&opt, &out, &st};
    for (size_t i = 0; i < opt.roots.size(); i++) {
        w.walk(opt.roots[i].path, (int)i);
    }

    // 根目录嵌套时同一文件会被扫到多次：保留根路径最长（最具体）的那一条
    std::sort(out.begin(), out.end(), [](const ImageRec& a, const ImageRec& b) {
        return _wcsicmp(a.path.c_str(), b.path.c_str()) < 0;
    });
    std::vector<ImageRec> uniq;
    uniq.reserve(out.size());
    for (auto& r : out) {
        if (!uniq.empty() && _wcsicmp(uniq.back().path.c_str(), r.path.c_str()) == 0) {
            // 保留更具体的根；若同长度则保留受保护的
            const auto& prev = uniq.back();
            size_t lp = opt.roots[prev.root].path.size();
            size_t lc = opt.roots[r.root].path.size();
            if (lc > lp || (lc == lp && (r.flags & F_PROTECTED) && !(prev.flags & F_PROTECTED))) {
                uniq.back() = r;
            }
            st.files--;
            continue;
        }
        uniq.push_back(std::move(r));
    }
    out.swap(uniq);
}

bool ensureDir(const std::wstring& dir) {
    if (dir.empty()) return false;
    std::wstring cur;
    for (size_t i = 0; i < dir.size(); i++) {
        cur.push_back(dir[i]);
        if (dir[i] == L'\\' || i + 1 == dir.size()) {
            if (cur.size() <= 3) continue;
            std::wstring t = cur;
            while (!t.empty() && t.back() == L'\\') t.pop_back();
            if (t.empty()) continue;
            CreateDirectoryW(longPath(t).c_str(), nullptr);
        }
    }
    DWORD attr = GetFileAttributesW(longPath(dir).c_str());
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY);
}

// 内存编解码严格校验长度，拒绝截断/异常数量，避免部分损坏污染索引。
bool decodeIndex(const std::string& bytes, IndexMap& out) {
    if (bytes.empty()) { out.clear(); return true; }
    size_t pos = 0;
    auto take = [&](void* dst, size_t n) {
        if (n > bytes.size() - pos) return false;
        memcpy(dst, bytes.data() + pos, n); pos += n; return true;
    };
    auto pod = [&](auto& value) { return take(&value, sizeof(value)); };
    char magic[8]; uint16_t sigLen = 0; uint32_t count = 0;
    if (!take(magic, 8) || memcmp(magic, kIndexMagic, 8) || !pod(sigLen) || sigLen > 512) return false;
    std::string sig(sigLen, '\0');
    if (!take(sig.data(), sigLen) || sig != kAlgoSig || !pod(count)) return false;
    if (count > (bytes.size() - pos) / 65) return false;
    IndexMap parsed;
    for (uint32_t i = 0; i < count; ++i) {
        uint16_t plen = 0; ImageRec r;
        if (!pod(plen) || !plen || (size_t)plen * sizeof(wchar_t) > bytes.size() - pos) return false;
        r.path.resize(plen);
        if (!take(r.path.data(), (size_t)plen * sizeof(wchar_t)) || r.path.find(L'\0') != std::wstring::npos ||
            !pod(r.size) || !pod(r.mtime) || !pod(r.w) || !pod(r.h) ||
            !pod(r.phash) || !pod(r.dhash) || !pod(r.whash) || !take(r.color, 12) ||
            !pod(r.cflag) || !pod(r.meanS) || !pod(r.meanV) || !pod(r.car)) return false;
        parsed.emplace(r.path, std::move(r));
    }
    if (pos != bytes.size()) return false;
    out.swap(parsed); return true;
}

namespace {

// 索引字节格式只有这一处定义：内存导出（/cache/export）与磁盘 index.bin 完全同构
void putRec(std::string& bytes, const ImageRec& r) {
    auto put = [&](const auto& value) { bytes.append(reinterpret_cast<const char*>(&value), sizeof(value)); };
    const uint16_t plen = (uint16_t)r.path.size();
    put(plen);
    bytes.append(reinterpret_cast<const char*>(r.path.data()), (size_t)plen * sizeof(wchar_t));
    put(r.size); put(r.mtime); put(r.w); put(r.h); put(r.phash); put(r.dhash); put(r.whash);
    bytes.append(reinterpret_cast<const char*>(r.color), 12);
    put(r.cflag); put(r.meanS); put(r.meanV); put(r.car);
}

std::string indexHeader(size_t count) {
    std::string bytes;
    auto put = [&](const auto& value) { bytes.append(reinterpret_cast<const char*>(&value), sizeof(value)); };
    bytes.append(kIndexMagic, 8);
    const uint16_t sigLen = (uint16_t)strlen(kAlgoSig);
    put(sigLen);
    bytes.append(kAlgoSig, sigLen);
    const uint32_t n = (uint32_t)count;
    put(n);
    return bytes;
}

}  // namespace

std::string encodeIndex(const IndexMap& index) {
    std::string bytes = indexHeader(index.size());
    for (const auto& entry : index) putRec(bytes, entry.second);
    return bytes;
}

// 磁盘索引直接复用内存解码：一份实现，校验口径也一致
bool loadIndex(const std::wstring& file, IndexMap& out) {
    FILE* f = _wfopen(longPath(file).c_str(), L"rb");
    if (!f) return false;
    std::string bytes;
    char buf[64 * 1024];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), f)) > 0) bytes.append(buf, n);
    const bool readOk = ferror(f) == 0;
    fclose(f);
    return readOk && decodeIndex(bytes, out);
}

bool saveIndex(const std::wstring& file, const std::vector<ImageRec>& recs) {
    std::string bytes = indexHeader(recs.size());
    for (const auto& r : recs) putRec(bytes, r);

    const std::wstring tmp = file + L".tmp";
    FILE* f = _wfopen(longPath(tmp).c_str(), L"wb");
    if (!f) return false;
    const bool written = fwrite(bytes.data(), 1, bytes.size(), f) == bytes.size();
    fclose(f);
    // 原子替换，避免中途失败留下半个索引
    if (!written || !MoveFileExW(longPath(tmp).c_str(), longPath(file).c_str(), MOVEFILE_REPLACE_EXISTING)) {
        DeleteFileW(longPath(tmp).c_str());
        return false;
    }
    return true;
}

namespace {

// 从指定偏移读一段；返回 false 表示读失败
bool readChunkAt(HANDLE h, uint64_t off, uint8_t* buf, DWORD len, DWORD& got) {
    LARGE_INTEGER li;
    li.QuadPart = (LONGLONG)off;
    got = 0;
    if (!SetFilePointerEx(h, li, nullptr, FILE_BEGIN)) return false;
    return ReadFile(h, buf, len, &got, nullptr) != 0;
}

}  // namespace

bool fileHeadHash(const std::wstring& path, uint64_t& out) {
    HANDLE h = CreateFileW(longPath(path).c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                           nullptr, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;

    const DWORD PROBE = 64u * 1024u;
    std::vector<uint8_t> buf(PROBE);
    DWORD got = 0;
    BOOL ok = ReadFile(h, buf.data(), PROBE, &got, nullptr);
    CloseHandle(h);
    if (!ok) return false;

    // FNV-1a 64：够散、够快，这里只用来分桶，不需要抗碰撞
    uint64_t v = 1469598103934665603ull;
    for (DWORD i = 0; i < got; i++) {
        v ^= buf[i];
        v *= 1099511628211ull;
    }
    v ^= (uint64_t)got * 0x9E3779B97F4A7C15ull;
    out = v;
    return true;
}

bool sameContent(const std::wstring& a, const std::wstring& b) {
    HANDLE ha = CreateFileW(longPath(a).c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                            nullptr, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (ha == INVALID_HANDLE_VALUE) return false;
    HANDLE hb = CreateFileW(longPath(b).c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                            nullptr, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (hb == INVALID_HANDLE_VALUE) { CloseHandle(ha); return false; }

    LARGE_INTEGER fa, fb;
    if (!GetFileSizeEx(ha, &fa) || !GetFileSizeEx(hb, &fb) || fa.QuadPart != fb.QuadPart) {
        CloseHandle(ha); CloseHandle(hb);
        return false;
    }
    const uint64_t sz = (uint64_t)fa.QuadPart;

    // 先用头尾各 64KB 排除。同尺寸但内容不同的文件（批量导出、同机位截图）很常见，
    // 若直接全量比较，同尺寸组里会退化成 O(k^2) 次整文件读取 —— 几千张就能卡住几分钟。
    const DWORD PROBE = 64u * 1024u;
    const uint64_t probeLen = sz < PROBE ? sz : PROBE;
    std::vector<uint8_t> pa(PROBE), pb(PROBE);

    bool same = false;
    do {
        DWORD na = 0, nb = 0;
        if (!readChunkAt(ha, 0, pa.data(), (DWORD)probeLen, na)) break;
        if (!readChunkAt(hb, 0, pb.data(), (DWORD)probeLen, nb)) break;
        if (na != nb || memcmp(pa.data(), pb.data(), na) != 0) break;

        if (sz > PROBE) {
            uint64_t tailOff = sz - PROBE;
            if (!readChunkAt(ha, tailOff, pa.data(), PROBE, na)) break;
            if (!readChunkAt(hb, tailOff, pb.data(), PROBE, nb)) break;
            if (na != nb || memcmp(pa.data(), pb.data(), na) != 0) break;
        }

        // 头尾一致，再全量确认
        const DWORD CH = 1u << 20;
        std::vector<uint8_t> ba(CH), bb(CH);
        LARGE_INTEGER zero;
        zero.QuadPart = 0;
        SetFilePointerEx(ha, zero, nullptr, FILE_BEGIN);
        SetFilePointerEx(hb, zero, nullptr, FILE_BEGIN);

        same = true;
        for (;;) {
            DWORD ca = 0, cb = 0;
            if (!ReadFile(ha, ba.data(), CH, &ca, nullptr)) { same = false; break; }
            if (!ReadFile(hb, bb.data(), CH, &cb, nullptr)) { same = false; break; }
            if (ca != cb) { same = false; break; }
            if (ca == 0) break;
            if (memcmp(ba.data(), bb.data(), ca) != 0) { same = false; break; }
        }
    } while (false);

    CloseHandle(ha);
    CloseHandle(hb);
    return same;
}
