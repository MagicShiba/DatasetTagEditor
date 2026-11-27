// cluster.h - 相似度判定与分组
#pragma once

#include "common.h"

#include <atomic>
#include <vector>

struct Group {
    std::vector<int> members;   // recs 下标
    int  maxDist = 0;           // 组内最大 pHash 汉明距离
    bool exact = false;         // 全组字节完全一致
};

// 相似度判定参数（档位预设与用户自定义共用这一份结构）
struct Preset {
    const char* name;
    int ph, dh, wh;    // 三种哈希的汉明距离上限，-1 表示该项不参与判定
    int colorPct;      // 配色差异上限（百分比，见 colorDist），-1 表示忽略颜色
};

// 内置档位：0=完全一致 1=几乎一致 2=标准 3=宽松 4=构图相似
Preset presetOf(int mode);

// ps 里任一项 >= 0 就做感知相似聚类；四项全 -1 时只保留字节完全重复的分组
// cancel 非空时，聚类过程会周期性检查，被取消则返回已收集的部分结果
std::vector<Group> buildGroups(const std::vector<ImageRec>& recs, const Preset& ps,
                               const std::atomic<bool>* cancel = nullptr);
