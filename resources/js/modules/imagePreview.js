// 原图预览：缩放只改变坐标，主画布始终不超过可见区域大小。
import { drawVisibleImage, previewPixelRatio } from "./previewCanvas.js";

let zoom = 1;
let pan = { x: 0, y: 0 };
let drag = null;
let frame = 0;
let onViewChange = null;

function viewMetrics() {
    const box = document.getElementById("image_preview");
    const img = document.getElementById("preview_img");
    const boxW = box?.clientWidth || 0;
    const boxH = box?.clientHeight || 0;
    const iw = img?.naturalWidth || 0;
    const ih = img?.naturalHeight || 0;
    const fit = iw && ih ? Math.min(1, boxW / iw, boxH / ih) : 0;
    const dw = iw * fit * zoom, dh = ih * fit * zoom;
    return { boxW, boxH, dw, dh, x: (boxW - dw) / 2 + pan.x, y: (boxH - dh) / 2 + pan.y };
}

// 提供未裁切的逻辑图像矩形，供 bbox 与分桶裁剪统一换算坐标。
export function getPreviewImageRect() {
    const box = document.getElementById("image_preview");
    const rect = box.getBoundingClientRect();
    const view = viewMetrics();
    return {
        left: rect.left + box.clientLeft + view.x,
        top: rect.top + box.clientTop + view.y,
        width: view.dw,
        height: view.dh,
    };
}

function render() {
    const box = document.getElementById("image_preview");
    const img = document.getElementById("preview_img");
    const canvas = document.getElementById("preview_canvas");
    if (!box || !img || !canvas) return;
    box.scrollTop = 0;
    box.scrollLeft = 0;
    const m = viewMetrics();
    const left = Math.max(0, m.x), top = Math.max(0, m.y);
    const right = Math.min(m.boxW, m.x + m.dw), bottom = Math.min(m.boxH, m.y + m.dh);
    if (!img.getAttribute("src") || !img.complete || !img.naturalWidth || right <= left || bottom <= top) {
        canvas.hidden = true;
        canvas.width = 1;
        canvas.height = 1;
    } else {
        const width = right - left, height = bottom - top;
        const dpr = previewPixelRatio(width, height);
        const bw = Math.max(1, Math.floor(width * dpr));
        const bh = Math.max(1, Math.floor(height * dpr));
        if (canvas.width !== bw) canvas.width = bw;
        if (canvas.height !== bh) canvas.height = bh;
        canvas.style.left = left + "px";
        canvas.style.top = top + "px";
        canvas.style.width = width + "px";
        canvas.style.height = height + "px";
        canvas.hidden = false;
        const ctx = canvas.getContext("2d");
        ctx.setTransform(bw / width, 0, 0, bh / height, 0, 0);
        ctx.clearRect(0, 0, width, height);
        ctx.imageSmoothingEnabled = true;
        drawVisibleImage(ctx, img, { x: m.x - left, y: m.y - top, dw: m.dw, dh: m.dh, boxW: width, boxH: height });
    }
    if (onViewChange) onViewChange();
}

// 高频滚轮与拖动每帧合并为一次绘制。
function scheduleRender() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
        frame = 0;
        render();
    });
}

export function resetPreviewZoom() {
    zoom = 1;
    pan = { x: 0, y: 0 };
    drag = null;
    const box = document.getElementById("image_preview");
    if (box) {
        box.classList.remove("dragging-image");
        box.scrollTop = 0;
        box.scrollLeft = 0;
        const canvas = box.querySelector(".bbox-canvas");
        if (canvas) canvas.style.cursor = "";
    }
    scheduleRender();
}

export function initPreviewZoom(onChange) {
    const box = document.getElementById("image_preview");
    const img = document.getElementById("preview_img");
    if (!box || !img) return;
    onViewChange = onChange;
    box.addEventListener("wheel", (e) => {
        if (!img.complete || !img.naturalWidth) return;
        e.preventDefault();
        const rect = box.getBoundingClientRect();
        const mx = e.clientX - rect.left - box.clientLeft - box.clientWidth / 2;
        const my = e.clientY - rect.top - box.clientTop - box.clientHeight / 2;
        const next = Math.max(1, zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
        // 只防止浮点溢出，不按倍率或图层尺寸限制放大。
        if (next === zoom || !Number.isFinite(next * Math.max(img.naturalWidth, img.naturalHeight))) return;
        pan.x = mx - (mx - pan.x) * (next / zoom);
        pan.y = my - (my - pan.y) * (next / zoom);
        zoom = next;
        scheduleRender();
    }, { passive: false });
    box.addEventListener("mousedown", (e) => {
        if (e.button !== 0 && e.button !== 1) return;
        drag = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
        box.classList.add("dragging-image");
        const canvas = box.querySelector(".bbox-canvas");
        if (canvas) canvas.style.cursor = "grabbing";
        e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
        if (!drag) return;
        pan.x = drag.panX + e.clientX - drag.x;
        pan.y = drag.panY + e.clientY - drag.y;
        scheduleRender();
    });
    window.addEventListener("mouseup", () => {
        if (!drag) return;
        drag = null;
        box.classList.remove("dragging-image");
        const canvas = box.querySelector(".bbox-canvas");
        if (canvas) canvas.style.cursor = "";
    });
    img.addEventListener("load", scheduleRender);
    img.addEventListener("error", scheduleRender);
    window.addEventListener("resize", scheduleRender);
    if (window.ResizeObserver) new ResizeObserver(scheduleRender).observe(box);
    scheduleRender();
}
