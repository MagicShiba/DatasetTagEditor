// folderDrag.js - 目录表的拖动排序（相似图查找 / 语义搜索共用）
//
// 交互约定：
//   · 每行默认不可拖，只有按住行尾的 ⋮⋮ 把手时这一行才临时变成可拖 ——
//     否则整行会抢走鼠标拖动，路径输入框里就没法选文字了；
//   · 拖动期间在目标行的上半/下半画插入线，松手按落点重排；
//   · 拖到表格外、或按住把手但没真正拖动就松手，都要立刻撤销状态。
//
// 两个窗口的表格结构一致，差别只在 class 名和松手后怎么重排，所以做成工厂。

/**
 * @param {object} opts
 * @param {string} opts.rowSelector 行选择器（如 ".ss-folder-row"）
 * @param {string} opts.handleSelector 行内把手选择器（如 ".ss-drag-handle"）
 * @param {string} opts.draggingClass 正在拖的那行加的 class
 * @param {[string, string]} opts.dropClasses 插入线 class：[插到上方, 插到下方]
 * @param {(from:number, to:number)=>void} opts.onDrop 松手后的重排动作
 */
export function createFolderDrag({ rowSelector, handleSelector, draggingClass, dropClasses, onDrop }) {
    const [beforeCls, afterCls] = dropClasses;
    const rows = () => Array.from(document.querySelectorAll(rowSelector));

    let dragFrom = -1;   // 正在拖的行下标
    let dragArmed = -1;  // 已按住把手、允许起拖的行下标
    let dropAt = null;   // { index, after } 落点

    function clearDropMarks() {
        dropAt = null;
        rows().forEach((r) => r.classList.remove(beforeCls, afterCls));
    }

    // 撤销"可拖"状态：行默认不可拖
    function releaseDragArm() {
        dragArmed = -1;
        rows().forEach((r) => { r.draggable = false; });
    }

    /** 给一行挂上拖动。i 是这一行在数据数组里的下标 */
    function bindRow(row, i) {
        row.dataset.index = String(i);
        row.draggable = false;
        // 按下把手 = 允许本行起拖（mousedown 之后浏览器才判定拖拽，此处设置来得及）
        row.querySelector(handleSelector).addEventListener("pointerdown", () => {
            releaseDragArm();
            dragArmed = i;
            row.draggable = true;
        });

        row.addEventListener("dragstart", (e) => {
            // 没按把手就冒出来的拖拽一律拦掉（例如拖选文字、拖图片）
            if (dragArmed !== i) { e.preventDefault(); return; }
            dragFrom = i;
            row.classList.add(draggingClass);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", String(i));   // Firefox 必须有数据才会派发 drop
        });
        row.addEventListener("dragend", () => {
            dragFrom = -1;
            clearDropMarks();
            row.classList.remove(draggingClass);
            releaseDragArm();
        });
    }

    /** 给整个表格挂上 dragover/drop（每个窗口调用一次） */
    function bindTable(table) {
        table.addEventListener("dragover", (e) => {
            if (dragFrom < 0) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            const target = e.target.closest(rowSelector);
            if (!target || target.dataset.index === undefined) return;
            const rect = target.getBoundingClientRect();
            const after = e.clientY > rect.top + rect.height / 2;
            dropAt = { index: Number(target.dataset.index), after };
            rows().forEach((r) => r.classList.remove(beforeCls, afterCls));
            target.classList.add(after ? afterCls : beforeCls);
        });

        table.addEventListener("drop", (e) => {
            if (dragFrom < 0 || !dropAt) return;
            e.preventDefault();
            // 先按"插到目标行前/后"算出目标位置，再扣掉自己移走带来的位差
            let to = dropAt.index + (dropAt.after ? 1 : 0);
            if (to > dragFrom) to -= 1;
            const from = dragFrom;
            dragFrom = -1;
            clearDropMarks();
            onDrop(from, to);
        });

        // 拖到表格外就撤销插入线
        table.addEventListener("dragleave", (e) => {
            if (!table.contains(e.relatedTarget)) clearDropMarks();
        });

        // 按住把手但没真正拖动就松手（或指针被取消）：立刻恢复"不可拖"
        document.addEventListener("pointerup", () => { if (dragFrom < 0) releaseDragArm(); });
        document.addEventListener("pointercancel", () => { if (dragFrom < 0) releaseDragArm(); });
    }

    return { bindRow, bindTable };
}
