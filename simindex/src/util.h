// util.h - 路径、编码、通配符等基础设施
#pragma once

#include <string>
#include <cstdint>

// 宽字符 <-> UTF-8
std::string toUtf8(const std::wstring& w);
std::wstring fromUtf8(const std::string& s);

// 路径规范化：统一反斜杠、合并重复分隔符、去掉末尾分隔符（根目录如 "E:\" 保留）、盘符大写
std::wstring normPath(const std::wstring& p);

// 给 Win32 API 用的长路径前缀（\\?\ 或 \\?\UNC\）
std::wstring longPath(const std::wstring& p);

// 目录前缀判断：大小写不敏感，且要求按分隔符边界匹配
bool pathStartsWith(const std::wstring& path, const std::wstring& prefix);

// 通配符匹配，仅支持 * 与 ?，大小写不敏感
bool matchWildcard(const std::wstring& text, const std::wstring& pattern);

// 转义为 JSON 字符串内容（不含首尾引号）
std::string jsonEscape(const std::string& s);

// 毫秒时间戳（仅用于计时）
uint64_t nowMs();

// 当前可执行文件所在目录（不带末尾分隔符）
std::wstring exeDir();

// CPU 是否支持 AVX2 + FMA + F16C。整个程序按 /arch:AVX2 编译，
// 不支持时必须在启动阶段就明确报错，否则会以"非法指令"的方式直接崩掉。
bool cpuHasAvx2();
