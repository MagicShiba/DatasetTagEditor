// imagehash.h - WIC 解码 + 感知哈希 + 颜色签名
#pragma once

#include <string>
#include <cstdint>

struct HashResult {
    uint32_t w = 0, h = 0;      // 原始尺寸（已按 EXIF 方向修正）
    uint64_t phash = 0, dhash = 0, whash = 0;
    uint8_t  color[12] = {0};
    uint8_t  cflag = 0, meanS = 0, meanV = 0;
    float    car = 0;           // 摘掉留边后画面本身的宽高比
};

// 每个工作线程必须先调用一次（内部 CoInitializeEx + 创建线程内 WIC 工厂）
void comInitThread();

// 计算单张图的哈希；返回 0 成功，1 打开失败，2 解码失败，3 尺寸过小
int computeImageHashes(const std::wstring& path, HashResult& out);
