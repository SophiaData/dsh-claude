import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, Menu, Tooltip, type MenuItem } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClaudeModelCatalogView, ClaudeModelOption, ClaudeModelSelectionView } from '../model-selection.ts'
import { sessionRowPreset, type SessionPresetRow } from './session-preset.ts'
import type { ClaudeCodeSettingsKey } from './locales.ts'
import * as styles from './styles.ts'

export interface ClaudeModelPickerInjected {
  t: (key: ClaudeCodeSettingsKey, params?: Record<string, unknown>) => string
  /** The catalog for this Session's preset, and its current pick.
   *  `key` distinguishes attempts: a preset change re-reads the same URL, and
   *  the transport must not coalesce the new read into the request it is
   *  replacing (which this component aborts). */
  load: (key: string, signal?: AbortSignal) => Promise<ClaudeModelCatalogView>
  /** Record one pick, and optionally the level it holds; the Host answers for
   *  itself when it refuses. An omitted level follows the model's default. */
  select: (provider: string, model: string, reasoningEffort?: string) => Promise<void>
  notify?: (level: 'info' | 'error', text: string) => void
}

export interface ClaudeModelPickerProps extends ClaudeModelPickerInjected {
  useSessions: SnapshotSelectorHook<{ readonly byId: Readonly<Record<string, SessionPresetRow | undefined>> }>
  sessionId: string
  /** The composer refuses interaction while a turn runs. */
  locked?: boolean
}

const PICKER_CLASS = 'dshClaudeModelPicker'

/** Monotonic across mounts, unlike a per-instance ref: a remount of the same
 *  Session's seat must not reuse a key whose request is still in flight. */
let loadAttempt = 0

function rowKey(row: { provider: string; id: string }): string {
  return `${row.provider}\u0000${row.id}`
}

function glyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 2.25l5.25 3v5.5L8 13.75l-5.25-3v-5.5l5.25-3z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M8 8l5.25-3M8 8v5.75M8 8L2.75 5" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  )
}

/** The leading mark on the row a list already holds. */
function check(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-6.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** The composer's model selector, drawn from the Session's preset.
 *
 *  The Host's own seat lists every registered provider in every Session, and
 *  this plugin registers Claude Code globally, so the Claude lineup would
 *  otherwise appear everywhere — and a pick from the wrong side is not a
 *  harmless one: it errors the next turn. This takes the same seat (a single
 *  slot, shadowed by a lower `priority`) and offers only the models the preset
 *  can actually run.
 *
 *  A failed catalog read leaves one disabled generic trigger rather than an
 *  empty seat: the reader sees the control is there and why it cannot be
 *  opened. A reload starts from no catalog, so rows belonging to the previous
 *  preset are never left selectable behind a failed or in-flight read. */
export function ClaudeModelPicker({ t, sessionId, load, select, notify, useSessions, locked = false }: ClaudeModelPickerProps) {
  const preset = useSessions(state => sessionRowPreset(state.byId[sessionId]))
  const [catalog, setCatalog] = useState<ClaudeModelCatalogView | null>(null)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [open, setOpen] = useState(false)
  // Which list the single menu card is showing. One card that swaps its rows
  // keeps the pointer off an auto-opening submenu: a hover-opened child card
  // beside the trigger closes and reopens under the same pointer.
  const [pane, setPane] = useState<'root' | 'models' | 'efforts'>('root')
  const [busy, setBusy] = useState(false)
  // A model pick changes which levels the Session runs at, and only the
  // selection's own levels are resolved, so the catalog is read again after one
  // rather than guessed from the model it replaced.
  const [reload, setReload] = useState(0)
  // The injected faces are rebuilt whenever the seat re-renders; the effect
  // below keys on the preset alone, so it reads them through refs.
  const loadRef = useRef(load)
  loadRef.current = load
  const selectRef = useRef(select)
  selectRef.current = select

  useEffect(() => {
    const controller = new AbortController()
    setCatalog(null)
    setFailure(undefined)
    loadAttempt += 1
    loadRef.current(`${sessionId}:${loadAttempt}`, controller.signal).then(next => {
      if (!controller.signal.aborted) setCatalog(next)
    }, (error: unknown) => {
      if (controller.signal.aborted) return
      setFailure(error instanceof Error ? error.message : String(error))
    })
    return () => { controller.abort() }
  }, [preset, sessionId, reload])

  const choose = (row: ClaudeModelOption): void => {
    setOpen(false)
    setPane('root')
    const previous = catalog?.current ?? null
    if (previous?.provider === row.provider && previous.model === row.id) return
    // The pick shows at once; a refused write puts the previous one back, so the
    // trigger never claims a selection the Session does not hold.
    const chosen: ClaudeModelSelectionView = { provider: row.provider, model: row.id, name: row.name }
    setCatalog(current => current === null ? current : { ...current, current: chosen })
    setBusy(true)
    selectRef.current(row.provider, row.id).then(() => {
      // The seat would otherwise keep the previous model's level rows.
      setReload(value => value + 1)
    }, (error: unknown) => {
      setCatalog(current => current === null ? current : { ...current, current: previous })
      notify?.('error', t('modelSelectFailed', { message: error instanceof Error ? error.message : String(error) }))
    }).finally(() => { setBusy(false) })
  }

  const rows = catalog?.rows ?? []
  const current = catalog?.current ?? null
  const label = current === null ? t('modelSelect') : current.name ?? current.model
  const disabled = locked || busy || catalog === null || rows.length === 0
  const hint = failure !== undefined ? t('modelSelectUnavailable') : locked ? t('modelSelectLocked') : t('modelSelectHint')
  // The levels belong to the selection, which is what the next turn runs. The
  // adapter's default is the level an omitted pick resolves to, so it is what
  // the trigger names.
  const levels = current?.reasoning?.efforts ?? []
  const effectiveEffort = current?.reasoningEffort ?? current?.reasoning?.defaultEffort
  const effortName = effectiveEffort === undefined ? undefined : levels.find(level => level.id === effectiveEffort)?.name ?? effectiveEffort
  const triggerLabel = effortName === undefined ? label : `${label} · ${effortName}`
  const chooseEffort = (effort: string | undefined): void => {
    setOpen(false)
    setPane('root')
    if (current === null || effectiveEffort === effort) return
    // The levels stay with the optimistic pick: they belong to this model, so
    // the trigger keeps naming the level rather than its raw id until the
    // catalog is read again.
    const { reasoningEffort: _previous, ...rest } = current
    const chosen: ClaudeModelSelectionView = effort === undefined ? rest : { ...rest, reasoningEffort: effort }
    setCatalog(state => state === null ? state : { ...state, current: chosen })
    setBusy(true)
    selectRef.current(current.provider, current.model, effort).catch((error: unknown) => {
      setCatalog(state => state === null ? state : { ...state, current })
      notify?.('error', t('modelSelectFailed', { message: error instanceof Error ? error.message : String(error) }))
    }).finally(() => { setBusy(false) })
  }
  // Two rows, as the Host's own seat is: the model and the level it runs at,
  // each naming its current value and opening its own list. The catalog is long
  // and the levels belong to one model, so listing them in one flat menu makes
  // the levels read as a property of the list rather than of the model.
  const currentModelKey = current === null ? undefined : rowKey({ provider: current.provider, id: current.model })
  const modelItems: readonly MenuItem[] = rows.map(row => ({
    id: rowKey(row),
    label: (
      <span className={styles.permissionSelectRowClass}>
        <span className={styles.permissionSelectRowNameClass}>{row.name}</span>
        <span className={styles.permissionSelectRowHintClass}>
          {row.description === undefined ? row.providerName : `${row.providerName} · ${row.description}`}
        </span>
      </span>
    ),
    ...currentModelKey === rowKey(row) ? { icon: check() } : {},
  }))
  const levelItems: readonly MenuItem[] = levels.map(level => ({
    id: `effort:${level.id}`,
    label: (
      <span className={styles.permissionSelectRowClass}>
        <span className={styles.permissionSelectRowNameClass}>{level.name}</span>
        <span className={styles.permissionSelectRowHintClass}>{t('modelEffortHint')}</span>
      </span>
    ),
    ...effectiveEffort === level.id ? { icon: check() } : {},
  }))
  // A route that declares no default resolves an omitted level itself, so the
  // list also needs the row that goes back to that: without it a pick could
  // only ever move up, never back to "let the endpoint decide".
  const effortItems: readonly MenuItem[] = [
    ...levels.length === 0 || current?.reasoning?.defaultEffort !== undefined ? [] : [{
      id: 'effort-default',
      label: (
        <span className={styles.permissionSelectRowClass}>
          <span className={styles.permissionSelectRowNameClass}>{t('modelEffortProviderDefault')}</span>
          <span className={styles.permissionSelectRowHintClass}>{t('modelEffortProviderDefaultHint')}</span>
        </span>
      ),
      ...effectiveEffort === undefined ? { icon: check() } : {},
    }],
    ...levelItems,
  ]
  const cell = (labelText: string, value: string | undefined): ReactNode => (
    <span className={styles.permissionSelectCellClass}>
      <span className={styles.permissionSelectCellLabelClass}>{labelText}</span>
      <span className={styles.permissionSelectCellValueClass}>{value ?? t('modelValueMissing')}</span>
    </span>
  )
  const drillCell = (labelText: string, value: string | undefined): ReactNode => (
    <span className={styles.permissionSelectCellClass}>
      <span className={styles.permissionSelectCellLabelClass}>{labelText}</span>
      <span className={styles.permissionSelectCellValueClass}>{value ?? t('modelValueMissing')}</span>
      <span aria-hidden="true" className={styles.permissionSelectCellGlyphClass}><IconChevronRightOutlineRegular /></span>
    </span>
  )
  const backRow = (parent: 'models' | 'efforts'): MenuItem => ({
    id: 'back',
    label: parent === 'models' ? cell(t('modelModels'), label) : cell(t('modelEffortLevels'), effortName),
    icon: <IconChevronLeftOutlineRegular />,
  })
  const entries: readonly MenuItem[] = pane === 'root'
    ? [
        { id: 'pane:models', label: drillCell(t('modelModels'), label) },
        ...effortItems.length === 0 ? [] : [{ id: 'pane:efforts', label: drillCell(t('modelEffortLevels'), effortName) }],
      ]
    : pane === 'models'
      ? [backRow('models'), ...modelItems]
      : [backRow('efforts'), ...effortItems]

  return (
    <span className={`${PICKER_CLASS} ${styles.permissionSelectClass}`}>
      <style data-dsh-claude-model-picker-styles>{styles.permissionSelectCss}{styles.permissionSelectRowCss}</style>
      <Menu
        open={open}
        portal
        items={entries}
        onSelect={id => {
          if (id === 'back') {
            setPane('root')
            return
          }
          if (id === 'pane:models') {
            setPane('models')
            return
          }
          if (id === 'pane:efforts') {
            setPane('efforts')
            return
          }
          if (id === 'effort-default') {
            chooseEffort(undefined)
            return
          }
          if (id.startsWith('effort:')) {
            chooseEffort(id.slice('effort:'.length))
            return
          }
          const row = rows.find(candidate => rowKey(candidate) === id)
          if (row !== undefined) { choose(row); return }
          setOpen(false)
          setPane('root')
        }}
        onClose={() => { setOpen(false); setPane('root') }}
        side="top"
        anchor={(
          <Tooltip label={hint} side="top" delayMs={250} disabled={open}>
            <button
              type="button"
              className={styles.permissionSelectTriggerClass}
              aria-label={effortName === undefined ? t('modelSelectAria', { name: label }) : t('modelSelectEffortAria', { name: label, effort: effortName })}
              aria-haspopup="menu"
              aria-expanded={open}
              disabled={disabled}
              onClick={() => { setPane('root'); setOpen(!open) }}
            >
              <span className={styles.permissionSelectIconClass}>{glyph()}</span>
              <span className={styles.permissionSelectLabelClass}>{triggerLabel}</span>
              <svg className={styles.permissionSelectChevronClass} width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" data-open={open ? '' : undefined}>
                <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </Tooltip>
        )}
      />
    </span>
  )
}
