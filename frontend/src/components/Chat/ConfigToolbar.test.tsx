import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigToolbar } from './ConfigToolbar'
import type { ConfigOption } from '../../stores/chatStore'
import { useAppStore } from '../../stores/appStore'
import i18n from '../../i18n'

const MODE_OPTION: ConfigOption = {
  id: 'mode',
  name: 'Session Mode',
  category: 'mode',
  currentValue: 'ask',
  options: [
    { value: 'ask', name: 'Ask' },
    { value: 'code', name: 'Code' },
  ],
}

const MODEL_OPTION: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  currentValue: 'm0',
  options: Array.from({ length: 10 }, (_, i) => ({ name: `model-${i}`, value: `m${i}` })),
}

const THOUGHT_OPTION: ConfigOption = {
  id: 'thought_level',
  name: 'Thinking',
  category: 'thought_level',
  currentValue: 'high',
  options: [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
  ],
}

const CONFIG_OPTION: ConfigOption = {
  id: 'brave_mode',
  name: 'Brave Mode',
  category: 'model_config',
  currentValue: 'false',
  options: [
    { value: 'true', name: 'On' },
    { value: 'false', name: 'Off' },
  ],
}

const UNKNOWN_OPTION: ConfigOption = {
  id: 'something_else',
  name: 'Weird Knob',
  category: 'other',
  currentValue: 'a',
  options: [
    { value: 'a', name: 'A' },
    { value: 'b', name: 'B' },
  ],
}

const OVERFLOW_OPTIONS: ConfigOption[] = [
  MODE_OPTION,
  MODEL_OPTION,
  THOUGHT_OPTION,
  CONFIG_OPTION,
  UNKNOWN_OPTION,
]

/** 复刻实测数据：name 相同、倍率在 description。 */
const CREDITS_OPTION: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  currentValue: 'hy3-x',
  options: [
    { value: 'hy3', name: 'Hy3', description: 'x0.00 credits' },
    { value: 'hy3-x', name: 'Hy3', description: 'x0.05 credits' },
  ],
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(async () => {
  await i18n.changeLanguage('en')
  useAppStore.setState({ isMobile: false })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  useAppStore.setState({ isMobile: false })
  vi.unstubAllGlobals()
})

function render(opts?: {
  readOnly?: boolean
  options?: ConfigOption[]
  mobile?: boolean
}) {
  const onSetConfigOption = vi.fn()
  useAppStore.setState({ isMobile: opts?.mobile === true })
  act(() => {
    root.render(
      <ConfigToolbar
        configOptions={opts?.options ?? [MODEL_OPTION]}
        onSetConfigOption={onSetConfigOption}
        readOnly={opts?.readOnly}
      />,
    )
  })
  return { onSetConfigOption }
}

function toolbar(): HTMLElement {
  return container.querySelector<HTMLElement>('.config-toolbar')!
}

function comboTrigger(): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>('.config-combo-trigger')!
}

function permissionTrigger(): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>('.config-permission-trigger')!
}

function click(el: HTMLElement) {
  act(() => {
    el.click()
  })
}

function openCombo() {
  click(comboTrigger())
}

function rootRows(): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('.config-root-row'))
}

function rootRow(label: string): HTMLButtonElement | undefined {
  return rootRows().find((b) => b.textContent?.includes(label))
}

function optionRows(): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('.config-option-row'))
}

function optionRow(text: string): HTMLButtonElement | undefined {
  return optionRows().find((b) => b.textContent?.includes(text))
}

function advRows(): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('.config-adv-row'))
}

function advRow(text: string): HTMLButtonElement | undefined {
  return advRows().find((b) => b.textContent?.includes(text))
}

function advChoices(): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('.config-adv-choice'))
}

function advChoice(text: string): HTMLButtonElement | undefined {
  return advChoices().find((b) => b.textContent?.includes(text))
}

function searchInput(): HTMLInputElement | null {
  return container.querySelector<HTMLInputElement>('input[placeholder="Search..."]')
}

function typeSearch(value: string) {
  const input = searchInput()!
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function pressEscape() {
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
}

describe('ConfigToolbar combined base', () => {
  it('keeps the permission chip separate from the combined model/thinking base', () => {
    render({ options: OVERFLOW_OPTIONS })

    expect(permissionTrigger()).toBeTruthy()
    expect(permissionTrigger().textContent).toContain('Mode:')
    expect(permissionTrigger().textContent).toContain('Ask')

    expect(comboTrigger()).toBeTruthy()
    expect(comboTrigger().textContent).toContain('Model:')
    expect(comboTrigger().textContent).toContain('model-0')
    expect(comboTrigger().textContent).toContain('Thinking')
    expect(comboTrigger().textContent).toContain('High')
    expect(comboTrigger().textContent).not.toContain('Ask')
  })

  it('opens a root menu with Model / Thinking / Advanced and drills into Model', () => {
    const { onSetConfigOption } = render({ options: OVERFLOW_OPTIONS })
    openCombo()

    expect(rootRows()).toHaveLength(3)
    expect(rootRow('Model')?.textContent).toContain('model-0')
    expect(rootRow('Thinking')?.textContent).toContain('High')
    expect(rootRow('Advanced')?.textContent).toContain('Off · A')
    expect(container.querySelector('.config-pane-title')?.textContent).toContain(
      'Model & Config',
    )

    click(rootRow('Model')!)
    expect(searchInput(), 'search input should render for >8 options').toBeTruthy()
    expect(optionRows()).toHaveLength(10)
    expect(optionRow('model-0')?.classList.contains('is-selected')).toBe(true)

    click(optionRow('model-3')!)
    expect(onSetConfigOption).toHaveBeenCalledWith('model', 'm3')
    expect(container.querySelector('.config-combo-popover')).toBeNull()
  })

  it('navigates back to the root pane and closes via the title-bar buttons', () => {
    render({ options: OVERFLOW_OPTIONS })
    openCombo()
    click(rootRow('Model')!)
    expect(container.querySelector('.config-combo-popover.pane-model')).toBeTruthy()

    click(container.querySelector<HTMLButtonElement>('[aria-label="Back"]')!)
    expect(container.querySelector('.config-combo-popover.pane-root')).toBeTruthy()
    expect(rootRows()).toHaveLength(3)

    click(container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!)
    expect(container.querySelector('.config-combo-popover')).toBeNull()
  })

  it('drills into Thinking and applies an option', () => {
    const { onSetConfigOption } = render({ options: OVERFLOW_OPTIONS })
    openCombo()
    click(rootRow('Thinking')!)
    expect(container.querySelector('.config-combo-popover.pane-thinking')).toBeTruthy()
    expect(optionRow('Low')).toBeTruthy()
    expect(optionRow('High')?.classList.contains('is-selected')).toBe(true)

    click(optionRow('Low')!)
    expect(onSetConfigOption).toHaveBeenCalledWith('thought_level', 'low')
    expect(container.querySelector('.config-combo-popover')).toBeNull()
  })

  it('drills into Advanced and applies a collapsed option inline', () => {
    const { onSetConfigOption } = render({ options: OVERFLOW_OPTIONS })
    openCombo()
    click(rootRow('Advanced')!)

    expect(advRows()).toHaveLength(2)
    expect(advRow('Brave Mode')?.textContent).toContain('Off')
    expect(advRow('Weird Knob')?.textContent).toContain('A')
    expect(advChoices()).toHaveLength(0)

    click(advRow('Brave Mode')!)
    expect(advChoices()).toHaveLength(2)
    click(advChoice('On')!)

    expect(onSetConfigOption).toHaveBeenCalledWith('brave_mode', 'true')
    // 高级项点选后收起该行，面板保持打开（可继续改其他项）。
    expect(advChoices()).toHaveLength(0)
    expect(advRows()).toHaveLength(2)
  })

  it('keeps the search box unfocused and handles Escape step by step', () => {
    render({ options: [MODEL_OPTION] })
    openCombo()
    click(rootRow('Model')!)

    const input = searchInput()
    expect(input, 'search input should render for >8 options').toBeTruthy()
    expect(document.activeElement).not.toBe(input)

    typeSearch('model-1')
    expect(optionRows()).toHaveLength(1)
    expect(optionRow('model-1')).toBeTruthy()

    typeSearch('zzz')
    expect(optionRows()).toHaveLength(0)
    expect(container.textContent).toContain('No matches')

    // 第一次 Esc 清搜索词；第二次回根级；第三次关闭菜单。
    pressEscape()
    expect(searchInput()?.value).toBe('')
    expect(optionRows()).toHaveLength(10)
    expect(container.querySelector('.config-combo-popover.pane-model')).toBeTruthy()

    pressEscape()
    expect(container.querySelector('.config-combo-popover.pane-root')).toBeTruthy()

    pressEscape()
    expect(container.querySelector('.config-combo-popover')).toBeNull()
  })

  it('dims and disables every trigger for a read-only snapshot', () => {
    const { onSetConfigOption } = render({ options: OVERFLOW_OPTIONS, readOnly: true })

    expect(toolbar().style.opacity).toBe('0.5')
    expect(toolbar().title).toContain('Session ended')
    expect(permissionTrigger().disabled).toBe(true)
    expect(comboTrigger().disabled).toBe(true)

    click(comboTrigger())
    expect(container.querySelector('.config-combo-popover')).toBeNull()
    click(permissionTrigger())
    expect(container.querySelector('.config-permission-popover')).toBeNull()
    expect(onSetConfigOption).not.toHaveBeenCalled()
  })

  it('closes on a second trigger click and on an outside mousedown', () => {
    render({ options: OVERFLOW_OPTIONS })

    openCombo()
    expect(container.querySelector('.config-combo-popover')).toBeTruthy()
    click(comboTrigger())
    expect(container.querySelector('.config-combo-popover')).toBeNull()

    openCombo()
    act(() => {
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(container.querySelector('.config-combo-popover')).toBeNull()
  })

  it('omits the Advanced root row when no advanced options are reported', () => {
    render({ options: [MODE_OPTION, MODEL_OPTION, THOUGHT_OPTION] })
    openCombo()
    expect(rootRows()).toHaveLength(2)
    expect(rootRow('Model')).toBeTruthy()
    expect(rootRow('Thinking')).toBeTruthy()
    expect(rootRow('Advanced')).toBeUndefined()
  })

  it('renders a mode-only toolbar without a combined trigger', () => {
    render({ options: [MODE_OPTION] })
    expect(permissionTrigger()).toBeTruthy()
    expect(container.querySelector('.config-combo-trigger')).toBeNull()
  })

  it('keeps advanced-only and duplicate-category options reachable', () => {
    const duplicateModel: ConfigOption = {
      ...MODEL_OPTION,
      id: 'model_extra',
      name: 'Backup Model',
      currentValue: 'm2',
    }
    render({ options: [MODEL_OPTION, duplicateModel, CONFIG_OPTION] })

    openCombo()
    expect(rootRows()).toHaveLength(2) // Model + Advanced
    expect(rootRow('Model')?.textContent).toContain('model-0')
    expect(rootRow('Advanced')?.textContent).toContain('Off')
    click(rootRow('Advanced')!)
    expect(advRow('Backup Model')?.textContent).toContain('model-2')
    expect(advRow('Brave Mode')?.textContent).toContain('Off')
  })

  it('renders an Advanced-only trigger when no model/thinking option exists', () => {
    render({ options: [CONFIG_OPTION] })
    expect(comboTrigger().textContent).toContain('Advanced:')
    expect(comboTrigger().textContent).toContain('Off')
    openCombo()
    expect(rootRows()).toHaveLength(1)
    expect(rootRow('Advanced')).toBeTruthy()
  })
})

describe('ConfigToolbar mobile layout', () => {
  it('uses compact trigger labels and still exposes all three root entries', () => {
    render({ mobile: true, options: OVERFLOW_OPTIONS })

    expect(toolbar().classList.contains('is-mobile')).toBe(true)
    expect(permissionTrigger().textContent).toContain('Ask')
    expect(permissionTrigger().textContent).not.toContain('Mode:')
    expect(comboTrigger().textContent).toContain('model-0')
    expect(comboTrigger().textContent).toContain('High')
    expect(comboTrigger().textContent).not.toContain('Model:')
    expect(comboTrigger().textContent).not.toContain('Thinking')

    openCombo()
    expect(rootRows()).toHaveLength(3)
    expect(rootRow('Model')).toBeTruthy()
    expect(rootRow('Thinking')).toBeTruthy()
    expect(rootRow('Advanced')).toBeTruthy()
  })

  it('opens the permission chip menu and applies a mode', () => {
    const { onSetConfigOption } = render({ mobile: true, options: OVERFLOW_OPTIONS })
    click(permissionTrigger())
    expect(container.querySelector('.config-permission-popover')).toBeTruthy()
    expect(optionRow('Ask')?.classList.contains('is-selected')).toBe(true)
    click(optionRow('Code')!)
    expect(onSetConfigOption).toHaveBeenCalledWith('mode', 'code')
    expect(container.querySelector('.config-permission-popover')).toBeNull()
  })

  it('closes the permission chip menu on Escape and toggles via its trigger', () => {
    render({ mobile: true, options: OVERFLOW_OPTIONS })
    click(permissionTrigger())
    expect(container.querySelector('.config-permission-popover')).toBeTruthy()
    pressEscape()
    expect(container.querySelector('.config-permission-popover')).toBeNull()

    click(permissionTrigger())
    expect(container.querySelector('.config-permission-popover')).toBeTruthy()
    click(permissionTrigger())
    expect(container.querySelector('.config-permission-popover')).toBeNull()
  })

  it('marks the root with has-combo only when the combined base is present', () => {
    render({ mobile: true, options: OVERFLOW_OPTIONS })
    expect(toolbar().classList.contains('has-combo')).toBe(true)

    render({ mobile: true, options: [MODE_OPTION] })
    expect(toolbar().classList.contains('has-combo')).toBe(false)
  })
})

describe('ConfigToolbar option descriptions', () => {
  it('renders each same-named option with its own description in the Model pane', () => {
    render({ options: [CREDITS_OPTION] })
    expect(comboTrigger().textContent).not.toContain('x0.05 credits')

    openCombo()
    click(rootRow('Model')!)
    expect(optionRow('x0.00 credits')).toBeTruthy()
    expect(optionRow('x0.05 credits')).toBeTruthy()
  })

  it('renders descriptions in Advanced choices, not on the row header', () => {
    const config: ConfigOption = {
      ...CONFIG_OPTION,
      options: [
        { value: 'true', name: 'On', description: 'x2 credits' },
        { value: 'false', name: 'Off', description: 'x1 credit' },
      ],
    }
    render({ options: [MODE_OPTION, MODEL_OPTION, THOUGHT_OPTION, config] })

    openCombo()
    click(rootRow('Advanced')!)
    click(advRow('Brave Mode')!)

    expect(advChoice('x2 credits')).toBeTruthy()
    expect(advChoice('x1 credit')).toBeTruthy()
    expect(advRow('Brave Mode')!.textContent).toContain('Off')
    expect(advRow('Brave Mode')!.textContent).not.toContain('x1 credit')
  })
})

describe('ConfigToolbar mobile value marquee', () => {
  let resizeCallback: ResizeObserverCallback | undefined

  beforeEach(() => {
    class SpyResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', SpyResizeObserver as unknown as typeof ResizeObserver)
  })

  /** 桩出「内容比视口宽 93px」的几何并触发一次测量。 */
  function stubOverflow(viewport: HTMLElement, track: HTMLElement) {
    Object.defineProperty(track, 'offsetWidth', { configurable: true, value: 234 })
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 141 })
    act(() => {
      resizeCallback?.([], null as unknown as ResizeObserver)
    })
  }

  it('marks the combined trigger value with marquee vars and pauses it when open', () => {
    render({ mobile: true, options: [MODEL_OPTION] })

    const viewport = container.querySelector<HTMLElement>(
      '.config-combo-trigger .config-value',
    )!
    const track = container.querySelector<HTMLElement>(
      '.config-combo-trigger .config-value-track',
    )!
    expect(viewport.classList.contains('is-overflowing')).toBe(false)
    expect(viewport.style.getPropertyValue('--cfg-marquee-distance')).toBe('')
    stubOverflow(viewport, track)

    expect(viewport.classList.contains('is-overflowing')).toBe(true)
    // 行程 = 溢出 93 + 渐隐带 16 = 109px；时长 = 109 ÷ 20 ÷ 0.36 ≈ 15s
    expect(viewport.style.getPropertyValue('--cfg-marquee-distance')).toBe('109px')
    expect(viewport.style.getPropertyValue('--cfg-fade-width')).toBe('16px')
    expect(viewport.style.getPropertyValue('--cfg-marquee-duration')).toBe('15s')

    openCombo()
    expect(viewport.classList.contains('is-open')).toBe(true)
  })

  it('marks the permission chip value when it overflows', () => {
    render({ mobile: true, options: [MODE_OPTION] })

    const viewport = container.querySelector<HTMLElement>(
      '.config-permission-trigger .config-value',
    )!
    const track = container.querySelector<HTMLElement>(
      '.config-permission-trigger .config-value-track',
    )!
    expect(viewport.classList.contains('is-overflowing')).toBe(false)
    stubOverflow(viewport, track)
    expect(viewport.classList.contains('is-overflowing')).toBe(true)
    expect(viewport.style.getPropertyValue('--cfg-marquee-distance')).toBe('109px')
  })

  it('uses ellipsis truncation on desktop without marquee markup', () => {
    render({ mobile: false, options: [MODEL_OPTION] })

    expect(container.querySelector('.config-value')).toBeNull()
    const value = container.querySelector<HTMLElement>('.config-combo-trigger .cfg-value')!
    expect(value.style.textOverflow).toBe('ellipsis')
    expect(value.textContent).toBe('model-0')
  })
})
