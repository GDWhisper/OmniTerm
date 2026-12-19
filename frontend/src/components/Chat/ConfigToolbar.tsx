import { useState, useRef, useEffect, useCallback } from 'react'
import type { CSSProperties, RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { ConfigOption, ConfigSelectOption } from '../../stores/chatStore'
import { OverlayScroll } from '../Common/OverlayScroll'
import { useAppStore } from '../../stores/appStore'
import { IconSearch, IconX } from '../FileManager/icons'
import { useOverflowDistance } from '../../hooks/useOverflowDistance'

const CATEGORY_ORDER = ['mode', 'model', 'thought_level', 'model_config']

const CATEGORY_LABEL_KEYS: Record<string, string> = {
  mode: 'chat.config.label.mode',
  model: 'chat.config.label.model',
  thought_level: 'chat.config.label.thinking',
  model_config: 'chat.config.label.config',
}

/** 移动端当前值右缘渐隐带宽度（px）：遮罩带与滚动行程都用它——滚到尽头时
 *  尾字必须正好落在渐隐带内侧（清晰可读），两处不同宽就会把尾字吃掉。 */
const VALUE_FADE_PX = 16

/** 慢速轮播的移动速度（px/s）：模型名要能读完，不能一闪而过。 */
const VALUE_MARQUEE_PX_PER_SECOND = 20

/** 一轮（去程 + 回程 + 两端停留）的时长上下限（秒）。 */
const VALUE_MARQUEE_MIN_SECONDS = 8
const VALUE_MARQUEE_MAX_SECONDS = 30

/** 关键帧里「单程移动」占整轮的比例（须与 index.css 的 config-value-marquee
 *  关键帧一致）：整轮时长 = 行程时间 ÷ 该比例。 */
const VALUE_MARQUEE_TRAVEL_FRACTION = 0.36

const POPOVER_MAX_HEIGHT = 262
const POPOVER_MAX_HEIGHT_MOBILE = 'min(330px, 42vh)'
const PERMISSION_POPOVER_MAX_HEIGHT = 240

/** 选项数超过该阈值时才渲染搜索框：选项少时搜索框占位且无收益。 */
const SEARCH_OPTION_THRESHOLD = 8

const NO_VALUE = '—'

type ConfigPane = 'root' | 'model' | 'thinking' | 'advanced'

/** 轮播一轮的时长（秒）：行程时间 ÷ 单程占比，再夹到上下限。
 *
 *  夹取的意义是两头兜底：溢出很少时不必一闪而过（太短看不清），溢出很多
 *  时也不必慢到等不起——宁可偏离名义速度，也不能让人读不完或等不到。 */
function marqueeDurationSeconds(distance: number): number {
  const cycle = distance / VALUE_MARQUEE_PX_PER_SECOND / VALUE_MARQUEE_TRAVEL_FRACTION
  return Math.min(
    VALUE_MARQUEE_MAX_SECONDS,
    Math.max(VALUE_MARQUEE_MIN_SECONDS, Math.round(cycle)),
  )
}

function categoryLabel(option: ConfigOption, t: TFunction): string {
  const key = CATEGORY_LABEL_KEYS[option.category]
  if (key) return t(key)
  return option.name || option.id
}

function hasManyOptions(option: ConfigOption): boolean {
  return option.options.length > SEARCH_OPTION_THRESHOLD
}

function filterSelectOptions(
  options: ConfigSelectOption[],
  search: string,
): ConfigSelectOption[] {
  const needle = search.toLowerCase()
  return options.filter((o) => o.name.toLowerCase().includes(needle))
}

/** 配置浮层共用关闭契约：外部 mousedown 关闭；Esc 先清搜索词，再交给可选的
 *  回退处理（下钻菜单回根级），否则关闭。搜索框不自动聚焦（移动端聚焦会立刻
 *  弹软键盘挡住选项列表），因此 Esc 必须在 document 层兜底。 */
function useConfigPopoverDismiss({
  open,
  containerRef,
  search,
  onClearSearch,
  onClose,
  onBack,
}: {
  open: boolean
  containerRef: RefObject<HTMLDivElement | null>
  search: string
  onClearSearch: () => void
  onClose: () => void
  onBack?: () => boolean
}) {
  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (search) {
        onClearSearch()
      } else if (!onBack || !onBack()) {
        onClose()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, search, containerRef, onClearSearch, onClose, onBack])
}

function ConfigNoMatches() {
  const { t } = useTranslation()
  return <div className="config-no-matches">{t('chat.config.noMatches')}</div>
}

function currentValueName(option: ConfigOption): string {
  return option.options.find((o) => o.value === option.currentValue)?.name ?? option.currentValue
}

/** 高级区根行摘要：最多列两个当前值，其余以 +N 收尾。 */
function summarizeAdvanced(options: ConfigOption[]): string {
  if (options.length === 0) return ''
  const names = options.map(currentValueName).filter((name) => name.length > 0)
  if (names.length === 0) return String(options.length)
  if (names.length <= 2) return names.join(' · ')
  return `${names.slice(0, 2).join(' · ')} +${names.length - 2}`
}

/** 当前值展示：移动端走右缘渐隐 + 慢速轮播（见 index.css 的 .config-value*），
 *  桌面端保持单行省略号。 */
function ConfigValue({
  text,
  compact,
  open,
}: {
  text: string
  compact: boolean
  open: boolean
}) {
  const viewportRef = useRef<HTMLSpanElement>(null)
  const trackRef = useRef<HTMLSpanElement>(null)
  const overflow = useOverflowDistance(viewportRef, trackRef, `${text}|${compact ? 'c' : 'd'}`)
  const travel = overflow + VALUE_FADE_PX
  const marqueeVars =
    overflow > 0
      ? ({
          '--cfg-fade-width': `${VALUE_FADE_PX}px`,
          '--cfg-marquee-distance': `${travel}px`,
          '--cfg-marquee-duration': `${marqueeDurationSeconds(travel)}s`,
        } as CSSProperties)
      : undefined

  if (!compact) {
    return (
      <span
        className="cfg-value"
        style={{
          fontWeight: 600,
          color: 'var(--text-primary)',
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {text}
      </span>
    )
  }

  return (
    <span
      ref={viewportRef}
      className={`config-value${overflow > 0 ? ' is-overflowing' : ''}${
        open ? ' is-open' : ''
      }`}
      style={{ fontWeight: 600, color: 'var(--text-primary)', ...marqueeVars }}
    >
      <span ref={trackRef} className="config-value-track">
        {text}
      </span>
    </span>
  )
}

function ConfigSearch({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="config-search-wrap">
      <div className="config-search-box">
        <IconSearch width={12} height={12} aria-hidden="true" />
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t('chat.config.searchPlaceholder')}
          aria-label={t('chat.config.searchPlaceholder')}
        />
      </div>
    </div>
  )
}

function OptionRow({
  option,
  selected,
  onSelect,
}: {
  option: ConfigSelectOption
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      className={`config-option-row${selected ? ' is-selected' : ''}`}
      onClick={onSelect}
    >
      <span className="config-option-copy">
        <span className="config-option-name">{option.name}</span>
        {option.description && (
          <span className="config-option-desc">{option.description}</span>
        )}
      </span>
      <span className="config-option-check" aria-hidden="true">
        {selected ? '✓' : ''}
      </span>
    </button>
  )
}

function AdvancedRow({
  option,
  expanded,
  onToggle,
  onSelect,
}: {
  option: ConfigOption
  expanded: boolean
  onToggle: () => void
  onSelect: (configId: string, value: string) => void
}) {
  const { t } = useTranslation()
  const label = option.name || categoryLabel(option, t) || option.id

  return (
    <div className="config-adv-row-wrap">
      <button
        type="button"
        className="config-adv-row"
        onClick={onToggle}
        aria-expanded={expanded}
      >
        <span className="config-root-label">{label}</span>
        <span className="config-root-value">{currentValueName(option)}</span>
        <span className="config-root-chev" aria-hidden="true">
          {expanded ? '▴' : '▾'}
        </span>
      </button>
      {expanded && (
        <div className="config-adv-expand">
          {option.options.map((opt) => {
            const selected = opt.value === option.currentValue
            return (
              <button
                key={opt.value}
                type="button"
                className={`config-adv-choice${selected ? ' is-selected' : ''}`}
                onClick={() => onSelect(option.id, opt.value)}
              >
                <span className="config-option-check" aria-hidden="true">
                  {selected ? '✓' : ''}
                </span>
                <span className="config-option-copy">
                  <span className="config-option-name">{opt.name}</span>
                  {opt.description && (
                    <span className="config-option-desc">{opt.description}</span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** 权限模式芯片：保持独立于右侧合并底座，沿用原下拉菜单语义。 */
function PermissionChip({
  option,
  onSelect,
  readOnly,
  compact,
}: {
  option: ConfigOption
  onSelect: (configId: string, value: string) => void
  readOnly: boolean
  compact: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const close = useCallback(() => {
    setOpen(false)
    setSearch('')
  }, [])
  const clearSearch = useCallback(() => setSearch(''), [])
  useConfigPopoverDismiss({
    open,
    containerRef: ref,
    search,
    onClearSearch: clearSearch,
    onClose: close,
  })

  const valueText = currentValueName(option)
  const filtered = filterSelectOptions(option.options, search)
  const showSearch = hasManyOptions(option)

  return (
    <div ref={ref} className="config-permission">
      <button
        type="button"
        disabled={readOnly}
        onClick={() => {
          if (open) {
            close()
          } else {
            setOpen(true)
          }
        }}
        aria-expanded={open}
        className={`cfg-chip pixel-press config-permission-trigger${open ? ' is-open' : ''}`}
      >
        {!compact && <span className="cfg-label">{categoryLabel(option, t)}:</span>}
        <ConfigValue text={valueText} compact={compact} open={open} />
        <span className="cfg-chevron" aria-hidden="true">
          {open ? '▾' : '▴'}
        </span>
      </button>
      {open && (
        <div className="pixel-float config-permission-popover">
          {showSearch && <ConfigSearch value={search} onChange={setSearch} />}
          <OverlayScroll
            contentStyle={{
              flex: '0 0 auto',
              maxHeight: compact ? POPOVER_MAX_HEIGHT_MOBILE : PERMISSION_POPOVER_MAX_HEIGHT,
              padding: compact ? 0 : '4px 0',
            }}
          >
            {filtered.map((opt) => (
              <OptionRow
                key={opt.value}
                option={opt}
                selected={opt.value === option.currentValue}
                onSelect={() => {
                  onSelect(option.id, opt.value)
                  close()
                }}
              />
            ))}
            {search && filtered.length === 0 && <ConfigNoMatches />}
          </OverlayScroll>
        </div>
      )}
    </div>
  )
}

/** 合并底座：模型 / 思考等级 / 高级设置共用一个入口与两级菜单。
 *  根级三格，点格下钻，返回键回根级；高级项在面板内联展开。 */
function CombinedConfigMenu({
  modelOption,
  thinkingOption,
  advancedOptions,
  onSelect,
  readOnly,
  compact,
}: {
  modelOption?: ConfigOption
  thinkingOption?: ConfigOption
  advancedOptions: ConfigOption[]
  onSelect: (configId: string, value: string) => void
  readOnly: boolean
  compact: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<ConfigPane>('root')
  const [search, setSearch] = useState('')
  const [expandedAdvancedId, setExpandedAdvancedId] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  const closeMenu = useCallback(() => {
    setOpen(false)
    setPane('root')
    setSearch('')
    setExpandedAdvancedId(null)
  }, [])

  const drill = useCallback((next: ConfigPane) => {
    setPane(next)
    setSearch('')
    setExpandedAdvancedId(null)
  }, [])

  const clearSearch = useCallback(() => setSearch(''), [])
  const backToRoot = useCallback(() => {
    if (pane === 'root') return false
    drill('root')
    return true
  }, [pane, drill])
  useConfigPopoverDismiss({
    open,
    containerRef: ref,
    search,
    onClearSearch: clearSearch,
    onClose: closeMenu,
    onBack: backToRoot,
  })

  const modelValue = modelOption ? currentValueName(modelOption) : ''
  const thinkingValue = thinkingOption ? currentValueName(thinkingOption) : ''
  const advancedSummary = summarizeAdvanced(advancedOptions)
  const showSearch = Boolean(modelOption && hasManyOptions(modelOption))
  const filteredModel = modelOption ? filterSelectOptions(modelOption.options, search) : []

  const paneTitle =
    pane === 'model'
      ? t('chat.config.label.model')
      : pane === 'thinking'
        ? t('chat.config.label.thinking')
        : pane === 'advanced'
          ? t('chat.config.advanced')
          : t('chat.config.baseTitle')

  return (
    <div ref={ref} className="config-combo">
      <button
        type="button"
        disabled={readOnly}
        onClick={() => {
          if (open) closeMenu()
          else {
            setPane('root')
            setSearch('')
            setExpandedAdvancedId(null)
            setOpen(true)
          }
        }}
        aria-expanded={open}
        className={`cfg-chip pixel-press config-combo-trigger${open ? ' is-open' : ''}`}
      >
        {modelOption ? (
          <>
            {!compact && (
              <span className="cfg-label">{t('chat.config.label.model')}:</span>
            )}
            <ConfigValue text={modelValue} compact={compact} open={open} />
            {thinkingOption && (
              <>
                <span className="cfg-dot" aria-hidden="true">
                  ·
                </span>
                {!compact ? (
                  <span className="cfg-caption">
                    <span className="cap-label">{t('chat.config.label.thinking')} </span>
                    {thinkingValue}
                  </span>
                ) : (
                  <span className="cfg-caption">{thinkingValue}</span>
                )}
              </>
            )}
          </>
        ) : thinkingOption ? (
          <>
            {!compact && (
              <span className="cfg-label">{t('chat.config.label.thinking')}:</span>
            )}
            <ConfigValue text={thinkingValue} compact={compact} open={open} />
          </>
        ) : (
          <>
            {!compact && (
              <span className="cfg-label">{t('chat.config.advanced')}:</span>
            )}
            <ConfigValue
              text={advancedSummary || String(advancedOptions.length)}
              compact={compact}
              open={open}
            />
          </>
        )}
        <span className="cfg-chevron" aria-hidden="true">
          {open ? '▾' : '▴'}
        </span>
      </button>

      {open && (
        <div className={`pixel-float config-combo-popover pane-${pane}`}>
          <div className="panel-title-bar config-pane-title">
            {pane !== 'root' && (
              <button
                type="button"
                className="config-titlebar-btn"
                onClick={() => drill('root')}
                aria-label={t('chat.config.back')}
                title={t('chat.config.back')}
              >
                ‹
              </button>
            )}
            <span>{paneTitle}</span>
            <span className="title-bar-spacer" />
            <button
              type="button"
              className="config-titlebar-btn"
              onClick={closeMenu}
              aria-label={t('chat.config.close')}
              title={t('chat.config.close')}
            >
              <IconX width={13} height={13} />
            </button>
          </div>

          {pane === 'root' && (
            <OverlayScroll
              contentStyle={{
                flex: '0 0 auto',
                maxHeight: compact ? POPOVER_MAX_HEIGHT_MOBILE : POPOVER_MAX_HEIGHT,
              }}
            >
              <div className="config-pane-list">
                {modelOption && (
                  <button
                    type="button"
                    className="config-root-row"
                    onClick={() => drill('model')}
                  >
                    <span className="config-root-label">
                      {t('chat.config.label.model')}
                    </span>
                    <span className="config-root-value">{modelValue || NO_VALUE}</span>
                    <span className="config-root-chev" aria-hidden="true">
                      ›
                    </span>
                  </button>
                )}
                {thinkingOption && (
                  <button
                    type="button"
                    className="config-root-row"
                    onClick={() => drill('thinking')}
                  >
                    <span className="config-root-label">
                      {t('chat.config.label.thinking')}
                    </span>
                    <span className="config-root-value">{thinkingValue || NO_VALUE}</span>
                    <span className="config-root-chev" aria-hidden="true">
                      ›
                    </span>
                  </button>
                )}
                {advancedOptions.length > 0 && (
                  <button
                    type="button"
                    className="config-root-row"
                    onClick={() => drill('advanced')}
                  >
                    <span className="config-root-label">{t('chat.config.advanced')}</span>
                    <span className="config-root-value">
                      {advancedSummary || String(advancedOptions.length)}
                    </span>
                    <span className="config-root-chev" aria-hidden="true">
                      ›
                    </span>
                  </button>
                )}
              </div>
            </OverlayScroll>
          )}

          {pane === 'model' && modelOption && (
            <>
              {showSearch && <ConfigSearch value={search} onChange={setSearch} />}
              <OverlayScroll
                contentStyle={{
                  flex: '0 0 auto',
                  maxHeight: compact ? POPOVER_MAX_HEIGHT_MOBILE : POPOVER_MAX_HEIGHT,
                }}
              >
                <div className="config-pane-list">
                  {filteredModel.map((opt) => (
                    <OptionRow
                      key={opt.value}
                      option={opt}
                      selected={opt.value === modelOption.currentValue}
                      onSelect={() => {
                        onSelect(modelOption.id, opt.value)
                        closeMenu()
                      }}
                    />
                  ))}
                  {showSearch && search && filteredModel.length === 0 && <ConfigNoMatches />}
                </div>
              </OverlayScroll>
            </>
          )}

          {pane === 'thinking' && thinkingOption && (
            <OverlayScroll
              contentStyle={{
                flex: '0 0 auto',
                maxHeight: compact ? POPOVER_MAX_HEIGHT_MOBILE : POPOVER_MAX_HEIGHT,
              }}
            >
              <div className="config-pane-list">
                {thinkingOption.options.map((opt) => (
                  <OptionRow
                    key={opt.value}
                    option={opt}
                    selected={opt.value === thinkingOption.currentValue}
                    onSelect={() => {
                      onSelect(thinkingOption.id, opt.value)
                      closeMenu()
                    }}
                  />
                ))}
              </div>
            </OverlayScroll>
          )}

          {pane === 'advanced' && (
            <OverlayScroll
              contentStyle={{
                flex: '0 0 auto',
                maxHeight: compact ? POPOVER_MAX_HEIGHT_MOBILE : POPOVER_MAX_HEIGHT,
              }}
            >
              <div className="config-pane-list">
                {advancedOptions.map((opt) => (
                  <AdvancedRow
                    key={opt.id}
                    option={opt}
                    expanded={expandedAdvancedId === opt.id}
                    onToggle={() =>
                      setExpandedAdvancedId((cur) => (cur === opt.id ? null : opt.id))
                    }
                    onSelect={(configId, value) => {
                      onSelect(configId, value)
                      setExpandedAdvancedId(null)
                    }}
                  />
                ))}
              </div>
            </OverlayScroll>
          )}
        </div>
      )}
    </div>
  )
}

export function ConfigToolbar({
  configOptions,
  onSetConfigOption,
  readOnly = false,
}: {
  configOptions: ConfigOption[]
  onSetConfigOption: (configId: string, value: string) => void
  /** 只读置灰态：configOptions 来自已结束会话的快照（无活 agent），仅作展示。
   *  样式与活跃态一致、整体 opacity 0.5（ui-style-guide Disabled 约定）。 */
  readOnly?: boolean
}) {
  const { t } = useTranslation()
  const isMobile = useAppStore((s) => s.isMobile)

  if (configOptions.length === 0) return null

  const sorted = [...configOptions].sort((a, b) => {
    const ai = CATEGORY_ORDER.indexOf(a.category)
    const bi = CATEGORY_ORDER.indexOf(b.category)
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi)
  })
  const modeOption = sorted.find((o) => o.category === 'mode')
  const modelOption = sorted.find((o) => o.category === 'model')
  const thinkingOption = sorted.find((o) => o.category === 'thought_level')
  // 权限、模型、思考各取第一个进入专用入口；其余（含同类第二项、model_config、
  // 未知类别）全部归入「高级」。这样任何上报的配置项都不会在任一端消失。
  const advancedOptions = sorted.filter(
    (o) => o !== modeOption && o !== modelOption && o !== thinkingOption,
  )
  const hasCombo = Boolean(modelOption || thinkingOption || advancedOptions.length > 0)

  return (
    <div
      className={`config-toolbar${isMobile ? ' is-mobile' : ''}${
        hasCombo ? ' has-combo' : ''
      }`}
      title={readOnly ? t('chat.config.readOnlyTitle') : undefined}
      style={{ opacity: readOnly ? 0.5 : 1 }}
    >
      {modeOption && (
        <PermissionChip
          option={modeOption}
          onSelect={onSetConfigOption}
          readOnly={readOnly}
          compact={isMobile}
        />
      )}
      {hasCombo && (
        <CombinedConfigMenu
          modelOption={modelOption}
          thinkingOption={thinkingOption}
          advancedOptions={advancedOptions}
          onSelect={onSetConfigOption}
          readOnly={readOnly}
          compact={isMobile}
        />
      )}
    </div>
  )
}
