// json.h - 极简 JSON 解析（只用于接收前端请求体，够用即可）
#pragma once

#include <string>
#include <vector>
#include <utility>

struct JVal {
    enum Type { Null, Bool, Num, Str, Arr, Obj } t = Null;

    bool b = false;
    double num = 0;
    std::string s;
    std::vector<JVal> arr;
    std::vector<std::pair<std::string, JVal>> obj;

    bool isObj() const { return t == Obj; }
    bool isArr() const { return t == Arr; }
    bool isStr() const { return t == Str; }
    bool isNum() const { return t == Num; }

    const JVal* get(const char* key) const;
    std::string str(const char* key, const std::string& def = std::string()) const;
    double number(const char* key, double def = 0) const;
    bool boolean(const char* key, bool def = false) const;
};

bool jsonParse(const std::string& text, JVal& out, std::string& err);
