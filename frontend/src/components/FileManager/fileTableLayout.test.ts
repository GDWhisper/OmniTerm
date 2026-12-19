import { describe, it, expect } from 'vitest'
import { fitFileTableColumns } from './fileTableLayout'

/**
 * 自适应列宽算式（X17）。关键事实：操作列恒为零宽 sticky 悬浮单元格（不占列宽
 * 预算），容器 ≥ 390px 时 name 吃剩余、mtime/size 取目标值；窄容器按
 * size → name → mtime 顺序收缩到各自下限（mtime 排最后且下限为「时间戳与表头
 * 都不省略」所需宽度）；下限之和（274）加边框余量（2）与滚动条（8）即最小
 * 无溢出容器 284px，更窄时保持下限让表格横向滚动。
 */
describe('fitFileTableColumns', () => {
  // 零宽操作列：总宽 = name + mtime + size + 2 = 容器宽 - 滚动条(8)
  it('宽容器：name 吃剩余，mtime/size 取目标值（≥390px 不再压缩）', () => {
    expect(fitFileTableColumns(700)).toEqual({ name: 450, mtime: 140, size: 100 })
    // 不压缩的临界：可用额度恰为 mtime+size+minName
    expect(fitFileTableColumns(390)).toEqual({ name: 140, mtime: 140, size: 100 })
  })

  it('窄容器按优先级收缩：先 size、再 name、最后 mtime', () => {
    expect(fitFileTableColumns(389)).toEqual({ name: 140, mtime: 140, size: 99 })
    // 移动端常见宽度（390 / 360）：390 不压缩；360 只压 size，时间戳完整
    expect(fitFileTableColumns(360)).toEqual({ name: 140, mtime: 140, size: 70 })
    // mtime 仍保持目标值，缺口由 size + name 承担
    expect(fitFileTableColumns(349)).toEqual({ name: 139, mtime: 140, size: 60 })
    // 默认 1440 宽右面板（容器 419px）：零宽操作列把宽度还给三列
    expect(fitFileTableColumns(419)).toEqual({ name: 169, mtime: 140, size: 100 })
    // size + name 已触底，缺口开始压 mtime
    expect(fitFileTableColumns(299)).toEqual({ name: 90, mtime: 139, size: 60 })
    // 三列同触底：下限之和 274 恰好装下（最小无溢出容器 284）
    expect(fitFileTableColumns(284)).toEqual({ name: 90, mtime: 124, size: 60 })
  })

  it('下限之和不满足时保持下限（横向滚动兜底），不为负也不越下限', () => {
    expect(fitFileTableColumns(283)).toEqual({ name: 90, mtime: 124, size: 60 })
    expect(fitFileTableColumns(0)).toEqual({ name: 90, mtime: 124, size: 60 })
  })

  it('下载模式的复选框列参与预算扣减', () => {
    // 404 容器 + 32px 复选框列 ⇒ 等效于 372 的可用宽 → 与更窄容器同解
    expect(fitFileTableColumns(404, 32)).toEqual(fitFileTableColumns(372, 0))
    expect(fitFileTableColumns(404, 32)).toEqual({ name: 140, mtime: 140, size: 82 })
    expect(fitFileTableColumns(700, 32)).toEqual({ name: 418, mtime: 140, size: 100 })
  })
})
