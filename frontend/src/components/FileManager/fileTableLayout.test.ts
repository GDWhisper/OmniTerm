import { describe, it, expect } from 'vitest'
import { fitFileTableColumns } from './fileTableLayout'

/**
 * 自适应列宽算式（X17）。关键事实：容器 ≥ 522px 时与 D5 原算式一致（差异
 * 仅为扣除滚动条占宽）；窄容器按 size → name → mtime 顺序收缩到各自下限
 * （mtime 排最后且下限为「时间戳与表头都不省略」所需宽度）；下限之和（274）
 * 加 actions（132）、边框余量（2）与滚动条（8）即最小无溢出容器 416px，更窄时
 * 保持下限让表格横向滚动。
 */
describe('fitFileTableColumns', () => {
  // 未触底时：总宽 = name + mtime + size + actions(132) + 2 = 容器宽 - 滚动条(8)
  it('宽容器与 D5 原算式一致：name 吃剩余，mtime/size 取目标值', () => {
    expect(fitFileTableColumns(700)).toEqual({ name: 318, mtime: 140, size: 100 })
    // 不压缩的临界：可用额度恰为 mtime+size+minName
    expect(fitFileTableColumns(522)).toEqual({ name: 140, mtime: 140, size: 100 })
  })

  it('窄容器按优先级收缩：先 size、再 name、最后 mtime', () => {
    expect(fitFileTableColumns(520)).toEqual({ name: 140, mtime: 140, size: 98 })
    // mtime 仍保持目标值，缺口由 name 承担
    expect(fitFileTableColumns(450)).toEqual({ name: 108, mtime: 140, size: 60 })
    // 默认 1440 宽右面板（容器 419px）：mtime 127px 不省略，name 压到下限
    expect(fitFileTableColumns(419)).toEqual({ name: 90, mtime: 127, size: 60 })
    // 三列同触底（总宽 90+124+60+132+2=408 > 372-8，横向滚动兜底）
    expect(fitFileTableColumns(372)).toEqual({ name: 90, mtime: 124, size: 60 })
    // 最小无溢出容器 416：下限之和 274 恰好装下
    expect(fitFileTableColumns(416)).toEqual({ name: 90, mtime: 124, size: 60 })
    // 多 1px 时 mtime 抬起 1px（name 仍在下限）
    expect(fitFileTableColumns(417)).toEqual({ name: 90, mtime: 125, size: 60 })
  })

  it('下限之和不满足时保持下限（横向滚动兜底），不为负也不越下限', () => {
    expect(fitFileTableColumns(364)).toEqual({ name: 90, mtime: 124, size: 60 })
    expect(fitFileTableColumns(300)).toEqual({ name: 90, mtime: 124, size: 60 })
    expect(fitFileTableColumns(0)).toEqual({ name: 90, mtime: 124, size: 60 })
  })

  it('桌面悬浮模式（操作列零宽）把 132px 全部让给三列', () => {
    // actionsW=0：同样的容器下 name 多吃 132px，mtime/size 回到目标值
    expect(fitFileTableColumns(419, 0, 0)).toEqual({ name: 169, mtime: 140, size: 100 })
    // 触屏常驻列（默认 132）：name 被压到下限
    expect(fitFileTableColumns(419)).toEqual({ name: 90, mtime: 127, size: 60 })
    // 最小无溢出容器：零宽操作列下 284（274 下限 + 边框 2 + 滚动条 8）
    expect(fitFileTableColumns(284, 0, 0)).toEqual({ name: 90, mtime: 124, size: 60 })
    expect(fitFileTableColumns(283, 0, 0)).toEqual({ name: 90, mtime: 124, size: 60 })
  })

  it('下载模式的复选框列参与预算扣减', () => {
    // 372 容器 + 32px 复选框列 ⇒ 等效于 340 的可用宽 → 与更窄容器同解
    expect(fitFileTableColumns(404, 32)).toEqual(fitFileTableColumns(372, 0))
    expect(fitFileTableColumns(700, 32)).toEqual({ name: 286, mtime: 140, size: 100 })
  })
})
