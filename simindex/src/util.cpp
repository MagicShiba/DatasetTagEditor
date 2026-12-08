// util.cpp
#include "util.h"

// 关掉 windows.h 的 min/max 宏，避免和 std::min/std::max 冲突
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <immintrin.h>
#include <vector>
#include <cwctype>
#include <chrono>

std::string toUtf8(const std::wstring& w) {
    if (w.empty()) return std::string();
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), nullptr, 0, nullptr, nullptr);
    std::string s(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), (int)w.size(), s.data(), n, nullptr, nullptr);
    return s;
}

std::wstring fromUtf8(const std::string& s) {
    if (s.empty()) return std::wstring();
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    std::wstring w(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), w.data(), n);
    return w;
}

// 统一分隔符并合并重复的 '\'（保留 UNC 前缀的双斜杠）
static std::wstring collapseSlashes(const std::wstring& in) {
    std::wstring out;
    out.reserve(in.size());
    for (wchar_t c : in) {
        wchar_t ch = (c == L'/') ? L'\\' : c;
        if (ch == L'\\' && !out.empty() && out.back() == L'\\') continue;
        out.push_back(ch);
    }
    return out;
}

std::wstring normPath(const std::wstring& p) {
    if (p.empty()) return std::wstring();
    std::wstring full = p;

    // 相对路径先转绝对
    bool absolute = (p.size() >= 2 && p[1] == L':') || (p.size() >= 2 && p[0] == L'\\' && p[1] == L'\\');
    if (!absolute) {
        DWORD need = GetFullPathNameW(p.c_str(), 0, nullptr, nullptr);
        if (need > 0) {
            std::vector<wchar_t> buf(need + 1);
            DWORD got = GetFullPathNameW(p.c_str(), need + 1, buf.data(), nullptr);
            if (got > 0) full.assign(buf.data(), got);
        }
    }

    full = collapseSlashes(full);

    // 去掉末尾分隔符，但保留 "E:\" 这种根形式
    while (full.size() > 3 && full.back() == L'\\') full.pop_back();
    if (full.size() == 3 && full[1] == L':' && full[2] == L'\\') return full;
    if (full.size() == 2 && full[1] == L':') return full;

    // 盘符大写，便于做前缀比较
    if (full.size() >= 2 && full[1] == L':') full[0] = (wchar_t)towupper(full[0]);
    return full;
}

std::wstring longPath(const std::wstring& p) {
    if (p.size() >= 4 && p.compare(0, 4, L"\\\\?\\") == 0) return p;

    // 只有可能超过 MAX_PATH 时才加前缀：\\?\ 会跳过路径规范化，
    // 某些文件系统过滤驱动对带前缀的路径会直接拒绝（ERROR_ACCESS_DENIED）。
    if (p.size() < 240) return p;

    if (p.size() >= 2 && p[0] == L'\\' && p[1] == L'\\') {
        // UNC: \\server\share -> \\?\UNC\server\share
        return L"\\\\?\\UNC\\" + p.substr(2);
    }
    return L"\\\\?\\" + p;
}

bool pathStartsWith(const std::wstring& path, const std::wstring& prefix) {
    if (prefix.empty() || path.size() < prefix.size()) return false;
    for (size_t i = 0; i < prefix.size(); i++) {
        if (towlower(path[i]) != towlower(prefix[i])) return false;
    }
    if (path.size() == prefix.size()) return true;
    wchar_t next = path[prefix.size()];
    // 前缀本身以分隔符结尾（如 "E:\"）时直接算命中
    if (prefix.back() == L'\\') return true;
    return next == L'\\';
}

bool matchWildcard(const std::wstring& text, const std::wstring& pattern) {
    size_t ti = 0, pi = 0;
    size_t starP = std::wstring::npos, starT = 0;
    while (ti < text.size()) {
        if (pi < pattern.size() && (pattern[pi] == L'?' || towlower(pattern[pi]) == towlower(text[ti]))) {
            ti++; pi++;
        } else if (pi < pattern.size() && pattern[pi] == L'*') {
            starP = pi++;
            starT = ti;
        } else if (starP != std::wstring::npos) {
            pi = starP + 1;
            ti = ++starT;
        } else {
            return false;
        }
    }
    while (pi < pattern.size() && pattern[pi] == L'*') pi++;
    return pi == pattern.size();
}

std::string jsonEscape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (unsigned char c : s) {
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n";  break;
            case '\r': out += "\\r";  break;
            case '\t': out += "\\t";  break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out += (char)c;
                }
        }
    }
    return out;
}

std::wstring exeDir() {
    wchar_t buf[MAX_PATH * 4];
    DWORD n = GetModuleFileNameW(nullptr, buf, (DWORD)(sizeof(buf) / sizeof(buf[0])));
    std::wstring p(buf, n);
    size_t pos = p.find_last_of(L'\\');
    return pos == std::wstring::npos ? L"." : p.substr(0, pos);
}

uint64_t nowMs() {
    using namespace std::chrono;
    return (uint64_t)duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

// AVX2 / FMA / F16C 是否可用。语义分组的点积全压在这几条指令上。
// 三处都要查：CPUID 的功能位、操作系统有没有真的打开 XSAVE 的 YMM 状态
// （CPU 支持但 OS 没开时，执行 AVX 指令会直接触发 #UD 崩溃），以及 AVX2 位本身。
bool cpuHasAvx2() {
    int info[4];
    __cpuid(info, 0);
    if (info[0] < 7) return false;          // 太老的 CPU 连 leaf 7 都没有

    __cpuid(info, 1);
    const bool fma = (info[2] & (1 << 12)) != 0;
    const bool f16c = (info[2] & (1 << 29)) != 0;
    const bool osxsave = (info[2] & (1 << 27)) != 0;
    if (!fma || !f16c || !osxsave) return false;
    if ((_xgetbv(0) & 0x6) != 0x6) return false;   // XMM 与 YMM 状态都要保存

    __cpuidex(info, 7, 0);
    return (info[1] & (1 << 5)) != 0;
}
