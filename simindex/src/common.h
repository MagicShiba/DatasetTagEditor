// common.h - 共享数据结构与常量
#pragma once

#include <string>
#include <cstdint>
#include <vector>

// 索引文件版本：算法或预处理一改就换签名，旧缓存整体失效（不做迁移）
static const char* kIndexMagic = "SIIDX001";
// v2：解码改成编解码器 DCT 比例缩放 + 盒式平均（v1 是 WIC Cubic 缩放器，两者像素值有差异）
// v3：补边前先摘掉白/黑留边并按内容重新铺画布；颜色改用色相 EMD + 亮度 + 饱和度
static const char* kAlgoSig    = "v3|square-white|stripblank|ph32dct|dh9x8|wh-haar2l|hue12emd|dct-scale+box";

// 图片扩展名（小写，不含点）
static const wchar_t* kImageExts[] = {
    L"jpg", L"jpeg", L"png", L"bmp", L"gif", L"webp", L"tif", L"tiff", L"avif", L"ico"
};

enum ImageFlags : uint8_t {
    F_PROTECTED = 1,   // 位于受保护目录
    F_FAILED    = 2,   // 解码失败
    F_CACHED    = 4,   // 哈希来自缓存
    F_DELETED   = 8,   // 本次会话中已删除（仅服务端使用，不落索引）
    F_HASHED    = 16,  // 本次扫描刚算出的哈希（与 F_CACHED 合起来表示“哈希有效”）
    F_SEEN      = 32,  // 合并索引时标记“本次扫描产出过”，仅内存用，不落盘
};

struct ImageRec {
    std::wstring path;
    uint64_t size  = 0;
    uint64_t mtime = 0;          // FILETIME（100ns）
    uint32_t w = 0, h = 0;       // 原始像素尺寸（已按 EXIF 方向修正）
    uint64_t phash = 0, dhash = 0, whash = 0;
    uint8_t  color[12] = {0};    // 12 bin 色相直方图，归一化到总和 255
    uint8_t  cflag = 0;          // 0=无彩色信息（灰度/近灰） 1=有彩色
    uint8_t  meanS = 0, meanV = 0;
    // 摘掉白边/黑边后画面本身的宽高比。文件被补成方形导出时，w/h 已经不能反映
    // 真正的画面比例，候选筛选要用这个值；0 表示没有（老数据/纯色图），回退到 w/h。
    float    car = 0;
    uint8_t  flags = 0;
    int32_t  root  = -1;         // 所属根目录下标
};
