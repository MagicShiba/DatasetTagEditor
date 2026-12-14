// 预览画布按可见面积分配像素，预算与缩放倍率无关。
const MAX_CANVAS_PIXELS = 4000000;
const MAX_CANVAS_EDGE = 8192;

export function previewPixelRatio(width, height) {
    return Math.min(
        window.devicePixelRatio || 1,
        Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, width * height)),
        MAX_CANVAS_EDGE / Math.max(1, width, height)
    );
}

// 只绘制视口内可见的源图区域，不生成放大后的中间位图。
export function drawVisibleImage(ctx, source, view) {
    const { x, y, dw, dh, boxW, boxH } = view;
    const left = Math.max(0, x), top = Math.max(0, y);
    const right = Math.min(boxW, x + dw), bottom = Math.min(boxH, y + dh);
    if (right <= left || bottom <= top) return;
    const sourceW = source.naturalWidth || source.width;
    const sourceH = source.naturalHeight || source.height;
    ctx.drawImage(
        source,
        (left - x) * sourceW / dw, (top - y) * sourceH / dh,
        (right - left) * sourceW / dw, (bottom - top) * sourceH / dh,
        left, top, right - left, bottom - top
    );
}
