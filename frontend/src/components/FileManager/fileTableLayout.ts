/**
 * 文件表格列宽的单一真源：常量 + 自适应分配算式。
 *
 * 自适应模式（`nameColAuto`，用户尚未手动拖列）下表格总宽 = 容器宽 - 滚动条宽：
 * - 宽容器（≥ 522px）与历史 D5 算式完全一致（name 吃剩余，mtime/size 取目标值）；
 * - 窄容器按优先级收缩：先 size（信息最次要）、再 name、最后 mtime，各自到
 *   下限为止。mtime 排最后且下限抬到「时间戳与表头都不省略」所需宽度
 *   （`FM_COL_MIN.mtime`，取时间戳 114.6 与表头含排序箭头的 ~123.3 较大者）：
 *   窄面板下宁可让文件名先收窄，也不再把每行时间戳裁成省略号。
 *   下限之和尚装不下时保持下限、表格横向滚动，由 sticky 操作列兜住操作性
 *   （X17：修复此前窄容器下 name 被 `minName` 锁死、表格溢出而 sticky 操作列
 *   盖住「大小/修改时间」两列的缺陷）。桌面悬浮模式下该列是**零宽 sticky**
 *   单元格——不占宽度但同样钉在可视区右缘，横向滚动时动作仍可达。
 * - 操作列的实占宽度由调用方给：触屏常驻列 `FM_COL.actions`；桌面悬浮模式 0
 *   （名称列拿回全部宽度）。
 *
 * 手动态（用户拖过任意列）不走本算式——列宽与横向滚动行为与历史一致。
 */

/** 目标列宽（px）——宽容器下的分配（与 D5 原算式同值） */
export const FM_COL = { mtime: 140, size: 100, actions: 132, minName: 140 } as const

/**
 * 窄容器收缩下限（px）——到达后不再继续压，宁愿横向滚动。
 * mtime 下限由「时间戳不省略」与「排序箭头不裁切」两者取大：td 文字
 * 105.6 + 8 左内边距 + 1 左边框 = 114.6；表头 `Last Modified` + 排序箭头
 * （92.3 + 4 + 10 + 16 内边距 + 1 边框 ≈ 123.3）更宽，故取 124。
 * 下限之和（124+60+90=274）+ actions 132 + 边框 2 + 滚动条 8 = 416px
 * 为最小无溢出容器；桌面悬浮模式（actionsW=0）下为 284px。
 */
export const FM_COL_MIN = { mtime: 124, size: 60, name: 90 } as const

/** 下载模式的复选框列宽（px），参与容器预算扣减 */
export const FM_COL_CHECKBOX = 32

/** 滚动容器常显滚动条的宽度（px，与 index.css 的 .fm-table-scroll 同步） */
export const FM_SCROLLBAR_W = 8

export interface FileTableColWidths {
  name: number
  mtime: number
  size: number
}

/**
 * 按容器宽度分配 name/mtime/size 三列（actions 列不参与分配，只从预算里扣）。
 *
 * @param containerW 表格外层容器宽度（px，`.fm-table-wrap` 的 clientWidth）
 * @param extra      额外固定列的扣减额（下载模式的复选框列，默认 0）
 * @param actionsW   操作列实占宽度。触屏常驻列传 `FM_COL.actions`（默认）；
 *                   桌面悬浮模式传 0——操作列是零宽 sticky 单元格，宽度全部
 *                   让给 name（见 `useHoverCapable` 与 `.fm-actions-overlay`）。
 */
export function fitFileTableColumns(
  containerW: number,
  extra = 0,
  actionsW: number = FM_COL.actions,
): FileTableColWidths {
  // -FM_SCROLLBAR_W：滚动条常显占宽；-2：与历史算式一致的边框/滚动余量
  const avail = containerW - FM_SCROLLBAR_W - actionsW - extra - 2
  const idealName = avail - FM_COL.mtime - FM_COL.size
  if (idealName >= FM_COL.minName) {
    return { name: idealName, mtime: FM_COL.mtime, size: FM_COL.size }
  }
  // 缺口 = 理想总额 - 可用额度；按 size → name → mtime 顺序收缩，各自到下限
  let deficit = FM_COL.mtime + FM_COL.size + FM_COL.minName - avail
  const dSize = Math.min(deficit, FM_COL.size - FM_COL_MIN.size)
  deficit -= dSize
  const dName = Math.min(deficit, FM_COL.minName - FM_COL_MIN.name)
  deficit -= dName
  const dMtime = Math.min(deficit, FM_COL.mtime - FM_COL_MIN.mtime)
  return {
    name: FM_COL.minName - dName,
    mtime: FM_COL.mtime - dMtime,
    size: FM_COL.size - dSize,
  }
}
