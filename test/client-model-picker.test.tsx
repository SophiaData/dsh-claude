// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeModelPicker } from '../src/client/ClaudeModelPicker.tsx'
import { en, type ClaudeCodeSettingsKey } from '../src/client/locales.ts'
import type { ClaudeModelCatalogView } from '../src/model-selection.ts'
import type { SessionPresetRow } from '../src/client/session-preset.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

globalThis.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const t = (key: ClaudeCodeSettingsKey, params?: Record<string, unknown>): string =>
  en[key].replace(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name] ?? ''))

const CLAUDE_CATALOG: ClaudeModelCatalogView = {
  preset: 'claude',
  current: { provider: 'claude', model: 'opus', name: 'Opus' },
  rows: [
    { provider: 'claude', providerName: 'Claude Code', id: 'default', name: 'Default (recommended)' },
    { provider: 'claude', providerName: 'Claude Code', id: 'opus', name: 'Opus', description: 'Deepest reasoning' },
  ],
}

let mounted: Root | undefined

afterEach(() => {
  const root = mounted
  mounted = undefined
  if (root !== undefined) act(() => { root.unmount() })
  document.body.replaceChildren()
})

function mount({ preset = 'claude', catalog = CLAUDE_CATALOG, locked = false, load, select, notify }: {
  preset?: string
  catalog?: ClaudeModelCatalogView
  locked?: boolean
  load?: (key: string, signal?: AbortSignal) => Promise<ClaudeModelCatalogView>
  select?: (provider: string, model: string) => Promise<void>
  notify?: (level: 'info' | 'error', text: string) => void
} = {}): { select: ReturnType<typeof vi.fn>; setPreset: (preset: string | undefined) => void } {
  const chosen = vi.fn(select ?? (async () => {}))
  const rows: Record<string, SessionPresetRow> = { 'session-1': { agentPreset: preset } }
  const container = document.createElement('div')
  document.body.append(container)
  mounted = createRoot(container)
  const render = (): void => {
    act(() => {
      mounted?.render(<ClaudeModelPicker
        t={t}
        sessionId="session-1"
        load={load ?? (async () => catalog)}
        select={chosen}
        {...(notify === undefined ? {} : { notify })}
        useSessions={<S,>(selector: (value: { readonly byId: Readonly<Record<string, SessionPresetRow | undefined>> }) => S): S => selector({ byId: rows })}
        locked={locked}
      />)
    })
  }
  render()
  return {
    select: chosen,
    setPreset: next => {
      rows['session-1'] = next === undefined ? {} : { agentPreset: next }
      render()
    },
  }
}

function trigger(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>('.dshClaudeModelPicker .dshClaudePermissionSelectTrigger')
}

function click(element: Element | null | undefined): void {
  if (element === null || element === undefined) throw new Error('nothing to click')
  act(() => { (element as HTMLElement).click() })
}

/** The popover's single menu card: the root rows and the drilled rows share it. */
function rootMenu(): Element {
  const menu = document.querySelector('[role="menu"]')
  if (menu === null) throw new Error('the popover is closed')
  return menu
}

function rootItems(): HTMLElement[] {
  return [...rootMenu().querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .filter(item => item.closest('[role="menu"]') === rootMenu())
}

/** The rows of the pane a drill row opened, without its back row. */
function drillItems(): HTMLElement[] {
  return rootItems().filter(item => item.querySelector('.dshClaudePermissionSelectRowName') !== null)
}

function rootValue(label: string): string | undefined {
  return rootItems().find(item => item.querySelector('.dshClaudePermissionSelectCellLabel')?.textContent === label)
    ?.querySelector('.dshClaudePermissionSelectCellValue')?.textContent ?? undefined
}

/** Open one drill row: the model list or the level list. */
function drill(label: string): void {
  click(rootItems().find(item => item.querySelector('.dshClaudePermissionSelectCellLabel')?.textContent === label))
}

function pick(items: readonly HTMLElement[], name: string): void {
  click(items.find(item => item.querySelector('.dshClaudePermissionSelectRowName')?.textContent === name))
}

async function settle(): Promise<void> {
  await act(async () => { await Promise.resolve() })
}

describe('Claude model picker', () => {
  it('shows the session\'s current model in the Host trigger metrics', async () => {
    mount()
    await settle()
    expect(trigger()?.textContent).toBe('Opus')
    expect(trigger()?.getAttribute('aria-label')).toBe('Model: Opus')
    expect(trigger()?.disabled).toBe(false)
  })

  it('lists the catalog it was handed, with provider and description per row', async () => {
    mount()
    await settle()
    click(trigger())
    drill('Model')
    expect(drillItems().map(row => row.querySelector('.dshClaudePermissionSelectRowName')?.textContent))
      .toEqual(['Default (recommended)', 'Opus'])
    expect(drillItems().map(row => row.querySelector('.dshClaudePermissionSelectRowHint')?.textContent))
      .toEqual(['Claude Code', 'Claude Code · Deepest reasoning'])
  })

  it('records a pick and shows it before the Host answers', async () => {
    const { select } = mount()
    await settle()
    click(trigger())
    drill('Model')
    pick(drillItems(), 'Default (recommended)')
    expect(select).toHaveBeenCalledWith('claude', 'default')
    expect(trigger()?.textContent).toBe('Default (recommended)')
  })

  it('keeps the old selection and says why when the Host refuses', async () => {
    const notify = vi.fn()
    mount({ notify, select: async () => { throw new Error('preset-provider-mismatch') } })
    await settle()
    click(trigger())
    drill('Model')
    pick(drillItems(), 'Default (recommended)')
    await settle()
    expect(trigger()?.textContent).toBe('Opus')
    expect(notify).toHaveBeenCalledWith('error', 'Could not switch the model: preset-provider-mismatch')
  })

  it('locks the trigger while a turn runs', async () => {
    mount({ locked: true })
    await settle()
    expect(trigger()?.disabled).toBe(true)
  })

  it('leaves one disabled trigger rather than an empty seat when the catalog fails', async () => {
    mount({ load: async () => { throw new Error('route-missing') } })
    await settle()
    expect(trigger()).not.toBeNull()
    expect(trigger()?.disabled).toBe(true)
  })

  it('drops the stale catalog when a reload fails', async () => {
    let fail = false
    const load = vi.fn(async (): Promise<ClaudeModelCatalogView> => {
      if (fail) throw new Error('route-missing')
      return CLAUDE_CATALOG
    })
    const { setPreset } = mount({ load })
    await settle()
    expect(trigger()?.disabled).toBe(false)
    fail = true
    setPreset('standard')
    await settle()
    // Rows from the previous preset must not stay selectable behind a failed read.
    expect(trigger()?.disabled).toBe(true)
    click(trigger())
    // A disabled trigger opens nothing at all.
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })

  it('re-reads under a fresh key when the preset settles', async () => {
    const load = vi.fn(async (): Promise<ClaudeModelCatalogView> => CLAUDE_CATALOG)
    const { setPreset } = mount({ preset: 'standard', load })
    await settle()
    setPreset('claude')
    await settle()
    expect(load).toHaveBeenCalledTimes(2)
    const keys = load.mock.calls.map(call => call[0])
    expect(new Set(keys).size).toBe(2)
  })

  it('takes a new key when the same Session seat remounts', async () => {
    const load = vi.fn(async (): Promise<ClaudeModelCatalogView> => CLAUDE_CATALOG)
    mount({ load })
    await settle()
    // A remount must not reuse a key whose request may still be in flight.
    const root = mounted
    mounted = undefined
    act(() => { root?.unmount() })
    document.body.replaceChildren()
    mount({ load })
    await settle()
    const keys = load.mock.calls.map(call => call[0])
    expect(keys.length).toBeGreaterThanOrEqual(2)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('offers the current model\'s reasoning levels inside the same menu', async () => {
    const catalog: ClaudeModelCatalogView = {
      ...CLAUDE_CATALOG,
      current: {
        provider: 'claude',
        model: 'opus',
        name: 'Opus',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
      },
      rows: [
        { provider: 'claude', providerName: 'Claude Code', id: 'default', name: 'Default (recommended)' },
        { provider: 'claude', providerName: 'Claude Code', id: 'opus', name: 'Opus' },
      ],
    }
    mount({ catalog })
    await settle()
    // The trigger names the level an omitted pick resolves to.
    expect(trigger()?.textContent).toBe('Opus · Low')
    expect(trigger()?.getAttribute('aria-label')).toBe('Model: Opus, reasoning effort Low')
    click(trigger())
    // The popover root names the two choices and their current values, as the
    // Host's own seat does, instead of mixing levels into the model list.
    expect(rootItems().map(row => row.querySelector('.dshClaudePermissionSelectCellLabel')?.textContent))
      .toEqual(['Model', 'Reasoning effort'])
    expect(rootValue('Model')).toBe('Opus')
    expect(rootValue('Reasoning effort')).toBe('Low')
    drill('Reasoning effort')
    expect(drillItems().map(row => row.querySelector('.dshClaudePermissionSelectRowName')?.textContent))
      .toEqual(['Low', 'High'])
  })

  it('drills inside one portaled menu card on click, with no hover-opened submenu', async () => {
    const catalog: ClaudeModelCatalogView = {
      ...CLAUDE_CATALOG,
      current: {
        provider: 'claude',
        model: 'opus',
        name: 'Opus',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
      },
    }
    mount({ catalog })
    await settle()
    click(trigger())
    // A single card, outside the picker's subtree so composer overflow cannot clip it.
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1)
    expect(rootMenu().closest('.dshClaudeModelPicker')).toBeNull()
    // Root rows are plain drill actions: none declares a submenu the pointer could auto-open.
    for (const row of rootItems()) expect(row.getAttribute('aria-haspopup')).toBeNull()
    drill('Model')
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1)
    expect(drillItems()).not.toHaveLength(0)
    // The back row returns to the root pane inside the same card.
    click(rootItems().find(item => item.querySelector('.dshClaudePermissionSelectCellLabel')?.textContent === 'Model'))
    expect(rootItems().map(row => row.querySelector('.dshClaudePermissionSelectCellLabel')?.textContent))
      .toEqual(['Model', 'Reasoning effort'])
  })

  it('records a level pick against the current model', async () => {
    const catalog: ClaudeModelCatalogView = {
      ...CLAUDE_CATALOG,
      current: {
        provider: 'claude',
        model: 'opus',
        name: 'Opus',
        reasoningEffort: 'low',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      },
      rows: [{ provider: 'claude', providerName: 'Claude Code', id: 'opus', name: 'Opus' }],
    }
    const { select } = mount({ catalog })
    await settle()
    click(trigger())
    drill('Reasoning effort')
    pick(drillItems(), 'High')
    expect(select).toHaveBeenCalledWith('claude', 'opus', 'high')
    expect(trigger()?.textContent).toBe('Opus · High')
  })

  it('keeps the old level and says why when the Host refuses it', async () => {
    const notify = vi.fn()
    const catalog: ClaudeModelCatalogView = {
      ...CLAUDE_CATALOG,
      current: {
        provider: 'claude',
        model: 'opus',
        name: 'Opus',
        reasoningEffort: 'low',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      },
      rows: [{ provider: 'claude', providerName: 'Claude Code', id: 'opus', name: 'Opus' }],
    }
    mount({ catalog, notify, select: async () => { throw new Error('unsupported-effort') } })
    await settle()
    click(trigger())
    drill('Reasoning effort')
    pick(drillItems(), 'High')
    await settle()
    expect(trigger()?.textContent).toBe('Opus · Low')
    expect(notify).toHaveBeenCalledWith('error', 'Could not switch the model: unsupported-effort')
  })

  it('draws no level rows for a model that exposes none', async () => {
    mount()
    await settle()
    click(trigger())
    // Only the model row: the model declares no levels, so there is no second
    // drill row to open an empty list.
    expect(rootItems().map(row => row.querySelector('.dshClaudePermissionSelectCellLabel')?.textContent))
      .toEqual(['Model'])
  })

  it('offers the way back to the endpoint default', async () => {
    const catalog: ClaudeModelCatalogView = {
      ...CLAUDE_CATALOG,
      current: {
        provider: 'claude',
        model: 'opus',
        name: 'Opus',
        reasoningEffort: 'high',
        // No defaultEffort: the endpoint decides, so the list carries a row for
        // that choice and a pick must be able to return to it.
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      },
      rows: [{ provider: 'claude', providerName: 'Claude Code', id: 'opus', name: 'Opus' }],
    }
    const { select } = mount({ catalog })
    await settle()
    click(trigger())
    drill('Reasoning effort')
    expect(drillItems().map(row => row.querySelector('.dshClaudePermissionSelectRowName')?.textContent))
      .toEqual(['Default', 'Low', 'High'])
    pick(drillItems(), 'Default')
    expect(select).toHaveBeenCalledWith('claude', 'opus', undefined)
    expect(trigger()?.textContent).toBe('Opus')
  })
})
