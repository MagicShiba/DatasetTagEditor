// imagehash.cpp
// 预处理好坏直接决定相似度判定是否可信，这里统一做三件事：
//   1) 保持比例、居中贴到白色正方形画布（避免 16:9 与 1:1 误判、避免透明图黑底）
//   2) 按 EXIF Orientation 摆正
//   3) 一次解码出 64x64 BGRA，后续所有特征都从这里派生

#include "imagehash.h"

// 关掉 windows.h 的 min/max 宏，避免和 std::min/std::max 冲突
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <wincodec.h>
#include <wrl/client.h>
#include <vector>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <algorithm>

#include "util.h"

#pragma comment(lib, "windowscodecs.lib")
#pragma comment(lib, "ole32.lib")

using Microsoft::WRL::ComPtr;

namespace {

constexpr int kCanvas = 64;   // 画布边长（BGRA）
constexpr int kGray   = 32;   // 灰度分析网格
constexpr int kCW = 9, kCH = 8;  // dHash 采样网格

thread_local ComPtr<IWICImagingFactory> t_factory;

float g_cos[kGray][kGray];
bool  g_cosInit = false;

void initCos() {
    if (g_cosInit) return;
    const double pi = 3.14159265358979323846;
    for (int u = 0; u < kGray; u++)
        for (int x = 0; x < kGray; x++)
            g_cos[u][x] = (float)std::cos((2.0 * x + 1.0) * u * pi / (2.0 * kGray));
    g_cosInit = true;
}

// 读取 EXIF 方向（1~8），失败按 1 处理
uint32_t readOrientation(IWICBitmapFrameDecode* frame) {
    uint32_t ori = 1;
    ComPtr<IWICMetadataQueryReader> reader;
    if (SUCCEEDED(frame->GetMetadataQueryReader(&reader)) && reader) {
        PROPVARIANT v;
        PropVariantInit(&v);
        if (SUCCEEDED(reader->GetMetadataByName(L"/app1/ifd/{ushort=274}", &v))) {
            if (v.vt == VT_UI2) ori = v.uiVal;
            else if (v.vt == VT_UI4) ori = (uint32_t)v.ulVal;
        }
        PropVariantClear(&v);
    }
    if (ori < 1 || ori > 8) ori = 1;
    return ori;
}


// 整幅图按比例装进 kCanvas×kCanvas 的小图（PBGRA，尚未按 EXIF 摆正）
struct SmallImg {
    int w = 0, h = 0;
    std::vector<uint8_t> px;
};

// 盒式平均：src (bw×bh PBGRA) -> dst (sw×sh PBGRA)
//
// 自己算而不是交给 IWICBitmapScaler，原因见 smallViaTransform 的注释。
// 累加器按目标像素分组，源像素无论多大都只扫一遍。
void boxReduce(const uint8_t* src, UINT bw, UINT bh, int sw, int sh, SmallImg& out) {
    out.w = sw;
    out.h = sh;
    out.px.assign((size_t)sw * (size_t)sh * 4, 0);
    if (!bw || !bh || sw <= 0 || sh <= 0) return;

    std::vector<uint64_t> sum((size_t)sw * (size_t)sh * 4, 0);
    std::vector<uint32_t> cnt((size_t)sw * (size_t)sh, 0);
    std::vector<int> xmap(bw);
    for (UINT x = 0; x < bw; x++) xmap[x] = (int)((uint64_t)x * (uint64_t)sw / bw);

    for (UINT y = 0; y < bh; y++) {
        const int dy = (int)((uint64_t)y * (uint64_t)sh / bh);
        const uint8_t* row = src + (size_t)y * bw * 4;
        uint64_t* srow = sum.data() + (size_t)dy * sw * 4;
        uint32_t* crow = cnt.data() + (size_t)dy * sw;
        for (UINT x = 0; x < bw; x++) {
            const uint8_t* p = row + (size_t)x * 4;
            const int dx = xmap[x];
            uint64_t* d = srow + (size_t)dx * 4;
            d[0] += p[0];
            d[1] += p[1];
            d[2] += p[2];
            d[3] += p[3];
            crow[dx]++;
        }
    }
    for (size_t i = 0; i < (size_t)sw * (size_t)sh; i++) {
        const uint32_t c = cnt[i] ? cnt[i] : 1;
        for (int k = 0; k < 4; k++)
            out.px[i * 4 + k] = (uint8_t)((sum[i * 4 + k] + c / 2) / c);
    }
}

// 走编解码器自带的比例解码（JPEG 支持 1/2、1/4、1/8 的 DCT 域缩放）
//
// 这里踩过一个很大的坑：把 4000×3000 直接丢给 IWICBitmapScaler（Cubic 或 Fant）
// 缩到 64×48，CopyPixels 单张要 20 秒 —— 它在大比例下采样时的代价近似
// "目标像素数 × 全图像素数"，1200 万像素的照片就是 3 亿次采样。实测 8 线程跑
// 这种图，界面会长时间停在"解码"不动、CPU 打满，看起来就像卡死。
// 用编解码器自己的 1/8 缩放拿 500×375，再自己做盒式平均，总耗时降到几十毫秒。
bool smallViaTransform(IWICBitmapFrameDecode* frame, int sw, int sh, SmallImg& out) {
    ComPtr<IWICBitmapSourceTransform> tr;
    if (FAILED(frame->QueryInterface(IID_PPV_ARGS(&tr))) || !tr) return false;

    UINT cw = (UINT)sw, ch = (UINT)sh;
    if (FAILED(tr->GetClosestSize(&cw, &ch))) return false;
    if (cw < (UINT)sw || ch < (UINT)sh || cw > 16384 || ch > 16384) return false;

    std::vector<uint8_t> buf((size_t)cw * (size_t)ch * 4);
    WICPixelFormatGUID fmt = GUID_WICPixelFormat32bppPBGRA;
    if (FAILED(tr->CopyPixels(nullptr, cw, ch, &fmt, WICBitmapTransformRotate0,
                              cw * 4, (UINT)buf.size(), buf.data())))
        return false;
    // 编解码器可能给回别的格式，那就不认这份数据，退回整幅解码
    if (!IsEqualGUID(fmt, GUID_WICPixelFormat32bppPBGRA)) return false;

    boxReduce(buf.data(), cw, ch, sw, sh, out);
    return true;
}

// 兜底：整幅解码成 PBGRA 再自己缩小（非 JPEG、或编码器不支持比例解码时走这里）
bool smallViaFull(IWICBitmapFrameDecode* frame, UINT fw, UINT fh, int sw, int sh, SmallImg& out) {
    ComPtr<IWICFormatConverter> conv;
    if (FAILED(t_factory->CreateFormatConverter(&conv)) || !conv) return false;
    if (FAILED(conv->Initialize(frame, GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone,
                                nullptr, 0.0, WICBitmapPaletteTypeCustom)))
        return false;

    std::vector<uint8_t> buf((size_t)fw * (size_t)fh * 4);
    if (FAILED(conv->CopyPixels(nullptr, fw * 4, (UINT)buf.size(), buf.data()))) return false;

    boxReduce(buf.data(), fw, fh, sw, sh, out);
    return true;
}

// 小图按 EXIF 方向摆正后居中贴到白底画布
void composeCanvas(const SmallImg& sm, uint32_t ori, std::vector<uint8_t>& canvas) {
    canvas.assign((size_t)kCanvas * kCanvas * 4, 0);
    for (size_t i = 0; i < canvas.size(); i += 4) {
        canvas[i + 0] = 255; canvas[i + 1] = 255; canvas[i + 2] = 255; canvas[i + 3] = 255;
    }
    const int sw = sm.w, sh = sm.h;
    const bool swap = (ori >= 5 && ori <= 8);
    const int ow = swap ? sh : sw, oh = swap ? sw : sh;
    const int ox = (kCanvas - ow) / 2, oy = (kCanvas - oh) / 2;

    for (int y = 0; y < sh; y++) {
        for (int x = 0; x < sw; x++) {
            int dx = x, dy = y;
            switch (ori) {
                case 2: dx = sw - 1 - x; break;
                case 3: dx = sw - 1 - x; dy = sh - 1 - y; break;
                case 4: dy = sh - 1 - y; break;
                case 5: dx = y; dy = x; break;
                case 6: dx = sh - 1 - y; dy = x; break;
                case 7: dx = sh - 1 - y; dy = sw - 1 - x; break;
                case 8: dx = y; dy = sw - 1 - x; break;
                default: break;
            }
            const uint8_t* p = sm.px.data() + ((size_t)y * sw + x) * 4;
            uint8_t* d = canvas.data() + ((size_t)(dy + oy) * kCanvas + (dx + ox)) * 4;
            // PBGRA 是预乘的：叠加到白底就是 c + (255 - a)
            for (int c = 0; c < 3; c++)
                d[c] = (uint8_t)std::min(255, (int)p[c] + (255 - (int)p[3]));
            d[3] = 255;
        }
    }
}

// ---------- 内容矩形：把"留边"从画面里摘出去 ----------
struct Rect { int x = 0, y = 0, w = kCanvas, h = kCanvas; };

// 按原始宽高比，画面在 64x64 画布上居中占据的矩形
Rect paddedBox(uint32_t w, uint32_t h) {
    const double k = std::min((double)kCanvas / (double)w, (double)kCanvas / (double)h);
    const int sw = (int)std::max(1.0, std::floor(w * k + 0.5));
    const int sh = (int)std::max(1.0, std::floor(h * k + 0.5));
    return Rect{(kCanvas - sw) / 2, (kCanvas - sh) / 2, sw, sh};
}

// 一行/一列是否整条都是"干净的留边"：接近纯白或纯黑，且平整无噪点。
// 阈值卡得比较死（白 ≥245 / 黑 ≤12）：只认真正的导出留白和信箱黑边，
// 浅灰卡片、亮天空这类"接近白但不是留白"的区域不能被当成边裁掉。
bool lineBlank(const std::vector<uint8_t>& c, int from, int to, bool horizontal, int fixed) {
    const int n = to - from;
    if (n <= 0) return true;
    long long s[3] = {0, 0, 0};
    auto px = [&](int i) {
        const size_t idx = horizontal ? ((size_t)fixed * kCanvas + i) : ((size_t)i * kCanvas + fixed);
        return c.data() + idx * 4;
    };
    for (int i = from; i < to; i++) {
        const uint8_t* p = px(i);
        for (int k = 0; k < 3; k++) s[k] += p[k];
    }
    int m[3];
    for (int k = 0; k < 3; k++) m[k] = (int)(s[k] / n);
    const bool white = m[0] >= 245 && m[1] >= 245 && m[2] >= 245;
    const bool black = m[0] <= 12 && m[1] <= 12 && m[2] <= 12;
    if (!white && !black) return false;
    for (int i = from; i < to; i++) {
        const uint8_t* p = px(i);
        for (int k = 0; k < 3; k++)
            if (std::abs((int)p[k] - m[k]) > 6) return false;
    }
    return true;
}

// 在给定内容矩形内，从四边向内收缩掉留边。
// 单边最多收 30%，收完宽或高不足 40% 就整个放弃（纯色底的图别裁成一条缝）。
Rect shrinkBlank(const std::vector<uint8_t>& canvas, Rect r) {
    const int limY = (int)(r.h * 0.30f), limX = (int)(r.w * 0.30f);
    int t = 0;
    while (t < limY && lineBlank(canvas, r.x, r.x + r.w, true, r.y + t)) t++;
    int b = 0;
    while (b < limY && lineBlank(canvas, r.x, r.x + r.w, true, r.y + r.h - 1 - b)) b++;
    int l = 0;
    while (l < limX && lineBlank(canvas, r.y + t, r.y + r.h - b, false, r.x + l)) l++;
    int rt = 0;
    while (rt < limX && lineBlank(canvas, r.y + t, r.y + r.h - b, false, r.x + r.w - 1 - rt)) rt++;
    // 只裁掉一两像素不值得：重新缩放一次反而给哈希引入无意义的重采样差异
    if (std::max(std::max(t, b), std::max(l, rt)) < 2) return r;
    Rect out{r.x + l, r.y + t, r.w - l - rt, r.h - t - b};
    if (out.w < (int)(r.w * 0.4f) || out.h < (int)(r.h * 0.4f)) return r;
    // 剩下那块还是全空（纯色图）就当没裁
    if (lineBlank(canvas, out.x, out.x + out.w, true, out.y + out.h / 2)) return r;
    return out;
}

// 双线性采样（画布内）
inline void sampleBilinear(const std::vector<uint8_t>& c, float sx, float sy, uint8_t* out) {
    sx = std::max(0.0f, std::min((float)kCanvas - 1.001f, sx));
    sy = std::max(0.0f, std::min((float)kCanvas - 1.001f, sy));
    const int x0 = (int)sx, y0 = (int)sy;
    const int x1 = std::min(kCanvas - 1, x0 + 1), y1 = std::min(kCanvas - 1, y0 + 1);
    const float fx = sx - x0, fy = sy - y0;
    for (int k = 0; k < 3; k++) {
        const float a = c[((size_t)y0 * kCanvas + x0) * 4 + k];
        const float b = c[((size_t)y0 * kCanvas + x1) * 4 + k];
        const float d = c[((size_t)y1 * kCanvas + x0) * 4 + k];
        const float e = c[((size_t)y1 * kCanvas + x1) * 4 + k];
        out[k] = (uint8_t)((a * (1 - fx) + b * fx) * (1 - fy) + (d * (1 - fx) + e * fx) * fy);
    }
}

// 把 r 区域按它自己的宽高比重新铺满画布，返回新的内容矩形
Rect refitCanvas(const std::vector<uint8_t>& src, const Rect& r, std::vector<uint8_t>& dst) {
    dst.assign((size_t)kCanvas * kCanvas * 4, 255);
    if (r.w <= 0 || r.h <= 0) return Rect{};
    const double k = std::min((double)kCanvas / r.w, (double)kCanvas / r.h);
    const int dw = std::max(1, (int)std::floor(r.w * k + 0.5));
    const int dh = std::max(1, (int)std::floor(r.h * k + 0.5));
    const int ox = (kCanvas - dw) / 2, oy = (kCanvas - dh) / 2;
    for (int y = 0; y < dh; y++) {
        for (int x = 0; x < dw; x++) {
            const float sx = r.x + ((float)x + 0.5f) * r.w / dw - 0.5f;
            const float sy = r.y + ((float)y + 0.5f) * r.h / dh - 0.5f;
            uint8_t px[3];
            sampleBilinear(src, sx, sy, px);
            uint8_t* d = dst.data() + ((size_t)(y + oy) * kCanvas + (x + ox)) * 4;
            d[0] = px[0]; d[1] = px[1]; d[2] = px[2]; d[3] = 255;
        }
    }
    return Rect{ox, oy, dw, dh};
}

// 解码并合成到白底正方形画布
bool decodeToCanvas(const std::wstring& path, std::vector<uint8_t>& canvas, uint32_t& outW, uint32_t& outH) {    if (!t_factory) return false;

    ComPtr<IWICBitmapDecoder> dec;
    std::wstring lp = longPath(path);
    if (FAILED(t_factory->CreateDecoderFromFilename(lp.c_str(), nullptr, GENERIC_READ,
                                                    WICDecodeMetadataCacheOnDemand, &dec)))
        return false;

    ComPtr<IWICBitmapFrameDecode> frame;
    if (FAILED(dec->GetFrame(0, &frame))) return false;

    UINT fw = 0, fh = 0;
    if (FAILED(frame->GetSize(&fw, &fh)) || fw == 0 || fh == 0) return false;

    const uint32_t ori = readOrientation(frame.Get());
    const bool swap = (ori >= 5 && ori <= 8);
    outW = swap ? fh : fw;
    outH = swap ? fw : fh;

    // 保持比例缩到 64×64 以内（两个方向都要装得下，所以比例相同）
    const double k = std::min((double)kCanvas / (double)fw, (double)kCanvas / (double)fh);
    const int sw = (int)std::max(1.0, std::floor(fw * k + 0.5));
    const int sh = (int)std::max(1.0, std::floor(fh * k + 0.5));

    SmallImg sm;
    if (!smallViaTransform(frame.Get(), sw, sh, sm)) {
        // 整幅解码要 4 字节/像素，超大图（>6400 万像素）宁可不参与比较，也不吃光内存
        if ((uint64_t)fw * (uint64_t)fh > 64ull * 1024ull * 1024ull) return false;
        if (!smallViaFull(frame.Get(), fw, fh, sw, sh, sm)) return false;
    }

    composeCanvas(sm, ori, canvas);
    return true;
}

// 画布 -> 32x32 灰度（2x2 盒式平均）
void canvasToGray32(const std::vector<uint8_t>& canvas, uint8_t gray[kGray * kGray]) {
    for (int y = 0; y < kGray; y++) {
        for (int x = 0; x < kGray; x++) {
            int acc = 0;
            for (int dy = 0; dy < 2; dy++) {
                for (int dx = 0; dx < 2; dx++) {
                    const uint8_t* p = canvas.data() + ((size_t)(y * 2 + dy) * kCanvas + (x * 2 + dx)) * 4;
                    // ITU-R BT.601 亮度
                    acc += (p[2] * 77 + p[1] * 150 + p[0] * 29) >> 8;
                }
            }
            gray[y * kGray + x] = (uint8_t)(acc >> 2);
        }
    }
}

// 32x32 灰度按中心双线性采样到 w x h
void sampleGrid(const uint8_t gray[kGray * kGray], int w, int h, float out[]) {
    for (int y = 0; y < h; y++) {
        float sy = ((float)y + 0.5f) * kGray / h - 0.5f;
        int y0 = (int)std::floor(sy);
        float fy = sy - y0;
        int y1 = std::min(kGray - 1, std::max(0, y0 + 1));
        y0 = std::min(kGray - 1, std::max(0, y0));
        for (int x = 0; x < w; x++) {
            float sx = ((float)x + 0.5f) * kGray / w - 0.5f;
            int x0 = (int)std::floor(sx);
            float fx = sx - x0;
            int x1 = std::min(kGray - 1, std::max(0, x0 + 1));
            x0 = std::min(kGray - 1, std::max(0, x0));
            float a = gray[y0 * kGray + x0], b = gray[y0 * kGray + x1];
            float c = gray[y1 * kGray + x0], d = gray[y1 * kGray + x1];
            out[y * w + x] = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
        }
    }
}

// dHash：9x8 网格，相邻像素比较
uint64_t calcDHash(const uint8_t gray[kGray * kGray]) {
    float g[kCH * kCW];
    sampleGrid(gray, kCW, kCH, g);
    uint64_t bits = 0;
    int idx = 0;
    for (int y = 0; y < kCH; y++) {
        for (int x = 0; x < kCW - 1; x++) {
            if (g[y * kCW + x] > g[y * kCW + x + 1]) bits |= (1ULL << idx);
            idx++;
        }
    }
    return bits;
}

// pHash：32x32 做 DCT-II，取左上 8x8（去直流）与中值比较
uint64_t calcPHash(const uint8_t gray[kGray * kGray]) {
    initCos();
    // 8 行中间结果：只算 v < 8，够用且省一大半乘法
    float T[8][kGray];
    for (int v = 0; v < 8; v++) {
        for (int x = 0; x < kGray; x++) {
            float s = 0;
            for (int y = 0; y < kGray; y++) s += gray[y * kGray + x] * g_cos[v][y];
            T[v][x] = s;
        }
    }
    float coef[64];
    for (int u = 0; u < 8; u++) {
        for (int v = 0; v < 8; v++) {
            float s = 0;
            for (int x = 0; x < kGray; x++) s += T[v][x] * g_cos[u][x];
            coef[u * 8 + v] = s;
        }
    }
    // 去掉直流（coef[0]）后取中值作阈值
    float vals[63];
    int m = 0;
    for (int i = 1; i < 64; i++) vals[m++] = coef[i];
    std::nth_element(vals, vals + 31, vals + 63);
    float med = vals[31];

    uint64_t bits = 0;
    for (int i = 1; i < 64; i++) {
        if (coef[i] > med) bits |= (1ULL << (i - 1));
    }
    return bits;
}

// wHash：Haar 小波两级，取 8x8 低频块与中值比较
uint64_t calcWHash(const uint8_t gray[kGray * kGray]) {
    float l1[16 * 16];
    for (int y = 0; y < 16; y++) {
        for (int x = 0; x < 16; x++) {
            int s = gray[(y * 2) * kGray + x * 2] + gray[(y * 2) * kGray + x * 2 + 1]
                  + gray[(y * 2 + 1) * kGray + x * 2] + gray[(y * 2 + 1) * kGray + x * 2 + 1];
            l1[y * 16 + x] = s * 0.25f;
        }
    }
    float l2[64];
    for (int y = 0; y < 8; y++) {
        for (int x = 0; x < 8; x++) {
            float s = l1[(y * 2) * 16 + x * 2] + l1[(y * 2) * 16 + x * 2 + 1]
                    + l1[(y * 2 + 1) * 16 + x * 2] + l1[(y * 2 + 1) * 16 + x * 2 + 1];
            l2[y * 8 + x] = s * 0.25f;
        }
    }
    float tmp[64];
    memcpy(tmp, l2, sizeof(tmp));
    std::nth_element(tmp, tmp + 31, tmp + 64);
    float med = tmp[31];
    uint64_t bits = 0;
    for (int i = 0; i < 64; i++) if (l2[i] > med) bits |= (1ULL << i);
    return bits;
}

// 颜色签名：12 bin 色相直方图（只统计饱和像素）+ 平均饱和/亮度
// area 只取画面本身，白边不算：白边会让 meanV 系统性偏高，而 meanV 参与距离计算。
void calcColor(const std::vector<uint8_t>& canvas, const Rect& area,
               uint8_t hist[12], uint8_t& cflag, uint8_t& meanS, uint8_t& meanV) {
    int bins[12] = {0};
    double sumS = 0, sumV = 0;
    int chromatic = 0;
    int total = 0;
    for (int y = area.y; y < area.y + area.h; y++) {
        for (int x = area.x; x < area.x + area.w; x++) {
            const uint8_t* p = canvas.data() + ((size_t)y * kCanvas + x) * 4;
            float b = p[0] / 255.0f, g = p[1] / 255.0f, r = p[2] / 255.0f;
            float mx = std::max(r, std::max(g, b));
            float mn = std::min(r, std::min(g, b));
            float d = mx - mn;
            float s = (mx <= 0.0f) ? 0.0f : d / mx;
            float v = mx;
            total++;
            sumS += s; sumV += v;
            if (s > 0.20f && v > 0.13f) {
                float h;
                if (d <= 0.0f) h = 0;
                else if (mx == r) h = 60.0f * std::fmod((g - b) / d, 6.0f);
                else if (mx == g) h = 60.0f * ((b - r) / d + 2.0f);
                else h = 60.0f * ((r - g) / d + 4.0f);
                if (h < 0) h += 360.0f;
                int bin = (int)(h / 30.0f);
                if (bin > 11) bin = 11;
                bins[bin]++;
                chromatic++;
            }
        }
    }
    meanS = (uint8_t)std::min(255.0, sumS / std::max(1, total) * 255.0);
    meanV = (uint8_t)std::min(255.0, sumV / std::max(1, total) * 255.0);

    // 有彩色像素占比太低视为灰度图，颜色项不参与判定
    if (chromatic < total / 20) {
        cflag = 0;
        memset(hist, 0, 12);
        return;
    }
    cflag = 1;
    for (int i = 0; i < 12; i++) {
        hist[i] = (uint8_t)std::min(255, (bins[i] * 255 + chromatic / 2) / chromatic);
    }
}

}  // namespace

void comInitThread() {
    static thread_local bool inited = false;
    if (inited) return;
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (!t_factory) {
        CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                         IID_PPV_ARGS(&t_factory));
    }
    inited = true;
}

int computeImageHashes(const std::wstring& path, HashResult& out) {
    comInitThread();
    if (!t_factory) return 2;

    std::vector<uint8_t> canvas;
    uint32_t w = 0, h = 0;
    if (!decodeToCanvas(path, canvas, w, h)) return 2;
    if (w < 16 || h < 16) return 3;   // 过小的图标类图片不参与比较

    // 先按补边后的位置定位画面，再把白边/黑边这类"留边"收掉。
    // 目的：同一张图"原图"和"导出时加了白边/黑边"的版本落到同一个比例上，
    // 否则补边画布上的白框会让 pHash 直接差二十几位，被当成两张不同的图。
    Rect box = paddedBox(w, h);
    const Rect tight = shrinkBlank(canvas, box);
    if (tight.w != box.w || tight.h != box.h) {
        std::vector<uint8_t> refit;
        box = refitCanvas(canvas, tight, refit);
        canvas.swap(refit);
    }

    uint8_t gray[kGray * kGray];
    canvasToGray32(canvas, gray);

    out.w = w;
    out.h = h;
    // 画面本身的宽高比（不含留边），供聚类阶段筛候选
    out.car = (box.h > 0) ? (float)box.w / (float)box.h : 0.0f;
    out.dhash = calcDHash(gray);
    out.phash = calcPHash(gray);
    out.whash = calcWHash(gray);
    calcColor(canvas, box, out.color, out.cflag, out.meanS, out.meanV);
    return 0;
}
