// semCluster.js - 语义聚类
//
// 目的：不靠查询词，把"本来就相似的东西"自动分组，用来发现数据集里的系列图、重复图、
// 同一主题的文档片段，或者给一批 caption 找主题簇。
//
// 算法选择：
//   · 不用 k-means：k 得先知道，且对初始化敏感；用户手里只有"多像算一类"这个直觉。
//   · 不用层次聚类：O(n²) 距离矩阵，一万条就是 400MB / 几十秒。
//   · 用贪心 leader（阈值）聚类：按顺序把每条向量和已有中心比，够像就并入、否则自立一类，
//     复杂度 O(n·k)，k 通常远小于 n，几千条几百毫秒；再做一轮 k-means 式重分配让结果稳定
//     （leader 聚类对输入顺序敏感，重算中心后再分一次能显著减少"顺序造成的误差"）。
//
// 阈值语义与余弦一致：0.82 表示"夹角约 35° 以内算同类"。阈值越高越细碎。

const DEFAULT_MAX_ITEMS = 3000;      // 参与聚类的条数上限：再多就抽样，否则界面会卡
const DEFAULT_MAX_CLUSTERS = 200;

/**
 * 对索引做聚类。
 * @param {{flat:Float32Array, norms:Float32Array, dim:number, count:number}} index
 * @param {{threshold?:number, maxItems?:number, maxClusters?:number, onProgress?:Function}} opts
 * @returns {Promise<{groups:Array, count:number, truncated:boolean}>}
 */
export async function clusterIndex(index, opts = {}) {
    const {
        threshold = 0.82, maxItems = DEFAULT_MAX_ITEMS, maxClusters = DEFAULT_MAX_CLUSTERS, onProgress,
    } = opts;
    const { flat, norms, dim, count } = index;
    if (!count || !dim) return { groups: [], count: 0, truncated: false };

    // 1) 抽样：超过上限按固定步长抽，保持原顺序（结果可解释、可复现）
    const ids = [];
    if (count <= maxItems) {
        for (let i = 0; i < count; i++) ids.push(i);
    } else {
        const stride = count / maxItems;
        for (let k = 0; k < maxItems; k++) ids.push(Math.floor(k * stride));
    }
    const n = ids.length;

    // 2) 取出抽样并向内归一化：之后所有比较都退化成纯点积（与 rank() 的做法一致）
    const data = new Float32Array(n * dim);
    for (let r = 0; r < n; r++) {
        const i = ids[r];
        const src = i * dim;
        const dst = r * dim;
        const nv = norms[i] || 0;
        for (let k = 0; k < dim; k++) data[dst + k] = flat[src + k] * nv;
    }

    const dotRows = (aOff, ctr) => {
        let s = 0;
        for (let k = 0; k < dim; k++) s += data[aOff + k] * ctr[k];
        return s;
    };

    // 中心单独存：centers 归一化用于比较，sums 是未归一化的向量和用于增量更新
    const centers = [];
    const sums = [];
    const members = [];      // 每个簇的成员行号
    const centerBuf = () => new Float32Array(dim);

    const addToCluster = (c, r) => {
        const off = r * dim;
        const sum = sums[c];
        for (let k = 0; k < dim; k++) sum[k] += data[off + k];
        // 增量更新中心：均值方向即可，不除以成员数也能拿到同样的方向
        const ctr = centers[c];
        let len = 0;
        for (let k = 0; k < dim; k++) len += sum[k] * sum[k];
        len = len > 0 ? 1 / Math.sqrt(len) : 0;
        for (let k = 0; k < dim; k++) ctr[k] = sum[k] * len;
        members[c].push(r);
    };

    const newCluster = (r) => {
        const ctr = centerBuf();
        ctr.set(data.subarray(r * dim, (r + 1) * dim));
        const sum = centerBuf();
        sum.set(ctr);
        centers.push(ctr);
        sums.push(sum);
        members.push([r]);
    };

    // 3) leader 聚类。分块 yield：几千条 × 几十个中心的点积是纯 CPU，长时间不让出会卡住界面
    const CHUNK = 120;
    for (let r = 0; r < n; r++) {
        const off = r * dim;
        let best = -1;
        let bestSim = -1;
        for (let c = 0; c < centers.length; c++) {
            const d = dotRows(off, centers[c]);
            if (d > bestSim) { bestSim = d; best = c; }
        }
        if (best >= 0 && (bestSim >= threshold || centers.length >= maxClusters)) {
            addToCluster(best, r);
        } else {
            newCluster(r);
        }
        if ((r + 1) % CHUNK === 0) {
            if (onProgress) onProgress({ done: r + 1, total: n, clusters: centers.length });
            await new Promise((res) => setTimeout(res, 0));
        }
    }

    // 4) 一轮重分配 + 重算中心：把因顺序而"站错队"的向量拉回来
    if (members.length > 1) {
        const k = centers.length;
        const freshMembers = Array.from({ length: k }, () => []);
        for (let r = 0; r < n; r++) {
            const off = r * dim;
            let best = 0;
            let bestSim = -Infinity;
            for (let c = 0; c < k; c++) {
                const d = dotRows(off, centers[c]);
                if (d > bestSim) { bestSim = d; best = c; }
            }
            freshMembers[best].push(r);
            if ((r + 1) % 400 === 0) await new Promise((res) => setTimeout(res, 0));
        }
        if (onProgress) onProgress({ done: n, total: n, clusters: k });
        // 用新成员重算中心（空簇直接丢弃）
        const newCtr = [];
        const newMem = [];
        for (let c = 0; c < k; c++) {
            const ms = freshMembers[c];
            if (!ms.length) continue;
            const sum = centerBuf();
            for (const r of ms) {
                const off = r * dim;
                for (let q = 0; q < dim; q++) sum[q] += data[off + q];
            }
            let len = 0;
            for (let q = 0; q < dim; q++) len += sum[q] * sum[q];
            len = len > 0 ? 1 / Math.sqrt(len) : 0;
            for (let q = 0; q < dim; q++) sum[q] *= len;
            newCtr.push(sum);
            newMem.push(ms);
        }
        centers.length = 0;
        members.length = 0;
        centers.push(...newCtr);
        members.push(...newMem);
    }

    // 5) 汇总：组内平均相似度用"成员与中心的余弦均值"，是这一簇紧不紧的直接指标
    const groups = [];
    for (let c = 0; c < centers.length; c++) {
        const ctr = centers[c];
        const ms = members[c];
        let sum = 0;
        for (const r of ms) {
            const off = r * dim;
            let d = 0;
            for (let q = 0; q < dim; q++) d += data[off + q] * ctr[q];
            sum += d;
        }
        // 组内两两相似度只在小组里算：大组按 o(n²) 会很慢，平均值已足够判断紧密度
        groups.push({
            size: ms.length,
            avg: ms.length ? sum / ms.length : 0,
            members: ms.map((r) => ids[r]),
            center: ctr,
        });
    }
    groups.sort((a, b) => b.size - a.size || b.avg - a.avg);

    return { groups, count: n, truncated: count > maxItems };
}

/**
 * 零样本分类：给每个标签一条（已归一化的）文本向量，把索引里的每条内容归到最像的标签下。
 *
 * 这不是训练出来的分类器：EmbeddingGemma 把图像和文本放在同一个向量空间里，
 * 所以「标签文本 · 内容向量」的余弦就等于"这条内容最像哪一类"。
 * 低于 threshold 的不硬塞进某一类，统一进「未匹配」——错标签比没标签更糟。
 *
 * @param {{flat:Float32Array, norms:Float32Array, dim:number, count:number}} index
 * @param {Array<{label:string, vec:Float32Array}>} labels  vec 需为单位向量
 * @param {{threshold?:number, onProgress?:Function}} opts
 * @returns {Promise<{groups:Array, count:number}>}
 */
export async function classifyIndex(index, labels, opts = {}) {
    const { threshold = 0, onProgress } = opts;
    const { flat, norms, dim, count } = index;
    if (!count || !dim || !labels || !labels.length) return { groups: [], count: 0 };

    const bins = labels.map((l) => ({ label: l.label, members: [], sum: 0 }));
    // 未匹配用标记而不是文案：label 由界面按当前语言显示
    const none = { label: "", unmatched: true, members: [], sum: 0 };

    for (let i = 0; i < count; i++) {
        const off = i * dim;
        const inv = norms ? (norms[i] || 0) : 1;
        let best = 0;
        let bestSim = -Infinity;
        for (let c = 0; c < labels.length; c++) {
            const v = labels[c].vec;
            let d = 0;
            for (let k = 0; k < dim; k++) d += flat[off + k] * v[k];
            d *= inv;
            if (d > bestSim) { bestSim = d; best = c; }
        }
        const bin = bestSim < threshold ? none : bins[best];
        bin.members.push(i);
        bin.sum += bestSim;
        // 分块让出主线程：几千条 × 几个标签的纯点积也会把界面卡住
        if ((i + 1) % 400 === 0) {
            if (onProgress) onProgress({ done: i + 1, total: count });
            await new Promise((r) => setTimeout(r, 0));
        }
    }

    const pack = (g) => ({
        label: g.label,
        unmatched: !!g.unmatched,
        members: g.members,
        size: g.members.length,
        avg: g.members.length ? g.sum / g.members.length : 0,
    });
    const groups = bins.filter((g) => g.members.length).map(pack).sort((a, b) => b.size - a.size || b.avg - a.avg);
    if (none.members.length) groups.push(pack(none));
    if (onProgress) onProgress({ done: count, total: count });

    return { groups, count };
}
