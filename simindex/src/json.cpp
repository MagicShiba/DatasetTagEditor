// json.cpp
#include "json.h"

#include <cstdlib>
#include <cstring>

const JVal* JVal::get(const char* key) const {
    if (t != Obj) return nullptr;
    for (const auto& kv : obj) {
        if (kv.first == key) return &kv.second;
    }
    return nullptr;
}

std::string JVal::str(const char* key, const std::string& def) const {
    const JVal* v = get(key);
    if (!v || v->t != Str) return def;
    return v->s;
}

double JVal::number(const char* key, double def) const {
    const JVal* v = get(key);
    if (!v || v->t != Num) return def;
    return v->num;
}

bool JVal::boolean(const char* key, bool def) const {
    const JVal* v = get(key);
    if (!v) return def;
    if (v->t == Bool) return v->b;
    if (v->t == Num) return v->num != 0;
    return def;
}

namespace {

void appendUtf8(std::string& out, unsigned cp) {
    if (cp < 0x80) {
        out.push_back((char)cp);
    } else if (cp < 0x800) {
        out.push_back((char)(0xC0 | (cp >> 6)));
        out.push_back((char)(0x80 | (cp & 0x3F)));
    } else if (cp < 0x10000) {
        out.push_back((char)(0xE0 | (cp >> 12)));
        out.push_back((char)(0x80 | ((cp >> 6) & 0x3F)));
        out.push_back((char)(0x80 | (cp & 0x3F)));
    } else {
        out.push_back((char)(0xF0 | (cp >> 18)));
        out.push_back((char)(0x80 | ((cp >> 12) & 0x3F)));
        out.push_back((char)(0x80 | ((cp >> 6) & 0x3F)));
        out.push_back((char)(0x80 | (cp & 0x3F)));
    }
}

bool hex4(const std::string& s, size_t i, unsigned& v) {
    if (i + 4 > s.size()) return false;
    v = 0;
    for (int k = 0; k < 4; k++) {
        char c = s[i + k];
        unsigned d;
        if (c >= '0' && c <= '9') d = (unsigned)(c - '0');
        else if (c >= 'a' && c <= 'f') d = (unsigned)(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F') d = (unsigned)(c - 'A' + 10);
        else return false;
        v = (v << 4) | d;
    }
    return true;
}

void skipWs(const std::string& s, size_t& i) {
    while (i < s.size()) {
        char c = s[i];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') i++;
        else break;
    }
}

bool parseString(const std::string& s, size_t& i, std::string& out) {
    if (i >= s.size() || s[i] != '"') return false;
    i++;
    out.clear();
    while (i < s.size()) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"') { i++; return true; }
        if (c == '\\') {
            i++;
            if (i >= s.size()) return false;
            char e = s[i++];
            switch (e) {
                case '"':  out.push_back('"');  break;
                case '\\': out.push_back('\\'); break;
                case '/':  out.push_back('/');  break;
                case 'b':  out.push_back('\b'); break;
                case 'f':  out.push_back('\f'); break;
                case 'n':  out.push_back('\n'); break;
                case 'r':  out.push_back('\r'); break;
                case 't':  out.push_back('\t'); break;
                case 'u': {
                    unsigned cp = 0;
                    if (!hex4(s, i, cp)) return false;
                    i += 4;
                    // 代理对
                    if (cp >= 0xD800 && cp <= 0xDBFF && i + 6 <= s.size() &&
                        s[i] == '\\' && s[i + 1] == 'u') {
                        unsigned lo = 0;
                        if (hex4(s, i + 2, lo) && lo >= 0xDC00 && lo <= 0xDFFF) {
                            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                            i += 6;
                        }
                    }
                    appendUtf8(out, cp);
                    break;
                }
                default: return false;
            }
            continue;
        }
        out.push_back((char)c);
        i++;
    }
    return false;
}

bool parseValue(const std::string& s, size_t& i, JVal& v, int depth, std::string& err) {
    if (depth > 32) { err = "json too deep"; return false; }
    skipWs(s, i);
    if (i >= s.size()) { err = "unexpected end"; return false; }
    char c = s[i];
    if (c == '{') {
        v.t = JVal::Obj;
        i++;
        skipWs(s, i);
        if (i < s.size() && s[i] == '}') { i++; return true; }
        for (;;) {
            skipWs(s, i);
            std::string k;
            if (!parseString(s, i, k)) { err = "bad object key"; return false; }
            skipWs(s, i);
            if (i >= s.size() || s[i] != ':') { err = "expect ':'"; return false; }
            i++;
            JVal child;
            if (!parseValue(s, i, child, depth + 1, err)) return false;
            v.obj.emplace_back(std::move(k), std::move(child));
            skipWs(s, i);
            if (i < s.size() && s[i] == ',') { i++; continue; }
            if (i < s.size() && s[i] == '}') { i++; return true; }
            err = "expect ',' or '}'";
            return false;
        }
    }
    if (c == '[') {
        v.t = JVal::Arr;
        i++;
        skipWs(s, i);
        if (i < s.size() && s[i] == ']') { i++; return true; }
        for (;;) {
            JVal child;
            if (!parseValue(s, i, child, depth + 1, err)) return false;
            v.arr.push_back(std::move(child));
            skipWs(s, i);
            if (i < s.size() && s[i] == ',') { i++; continue; }
            if (i < s.size() && s[i] == ']') { i++; return true; }
            err = "expect ',' or ']'";
            return false;
        }
    }
    if (c == '"') {
        v.t = JVal::Str;
        return parseString(s, i, v.s);
    }
    if (c == 't' && s.compare(i, 4, "true") == 0)  { v.t = JVal::Bool; v.b = true;  i += 4; return true; }
    if (c == 'f' && s.compare(i, 5, "false") == 0) { v.t = JVal::Bool; v.b = false; i += 5; return true; }
    if (c == 'n' && s.compare(i, 4, "null") == 0)  { v.t = JVal::Null; i += 4; return true; }
    if (c == '-' || (c >= '0' && c <= '9')) {
        size_t start = i;
        if (s[i] == '-') i++;
        while (i < s.size() && ((s[i] >= '0' && s[i] <= '9') || s[i] == '.' || s[i] == 'e' || s[i] == 'E' ||
                                s[i] == '+' || s[i] == '-')) {
            i++;
        }
        std::string num = s.substr(start, i - start);
        v.t = JVal::Num;
        v.num = strtod(num.c_str(), nullptr);
        return true;
    }
    err = "unexpected character";
    return false;
}

}  // namespace

bool jsonParse(const std::string& text, JVal& out, std::string& err) {
    out = JVal();
    size_t i = 0;
    if (!parseValue(text, i, out, 0, err)) return false;
    skipWs(text, i);
    if (i != text.size()) { err = "trailing characters"; return false; }
    return true;
}
