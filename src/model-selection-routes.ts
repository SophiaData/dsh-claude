import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { CLAUDE_CODE_PROVIDER, CLAUDE_MODEL_PATH, CLAUDE_MODELS_PATH } from './constants.ts'
import { registerPluginRoute, type PluginRouteIo } from './http.ts'
import { canonicalClaudeModelId } from './model-catalog.ts'
import {
  providerAllowedForPreset,
  type ClaudeModelCatalogView,
  type ClaudeModelOption,
  type ClaudeModelReasoning,
  type ClaudeModelSelectionView,
} from './model-selection.ts'

const MAX_BODY_BYTES = 4 * 1024
const MAX_SESSION_ID_CHARS = 1_024
const MAX_PROVIDER_CHARS = 128
const MAX_MODEL_CHARS = 256
const MAX_EFFORT_CHARS = 64

/** The Host faces this route needs; every one is a call the plugin already
 *  makes elsewhere, passed in rather than reached for through the Context so
 *  the route stays testable without a mounted Host. */
export interface ClaudeModelAccess {
  /** Whether the Host still holds the Session. */
  hasSession: (sessionId: string) => boolean
  /** The Session's composed preset; `undefined` until composition settles. */
  presetOf: (sessionId: string) => string | undefined
  /** Registered provider routes, in selector order. */
  providers: () => readonly ClaudeModelProvider[]
  /** One provider's discoverable models. */
  models: (provider: string) => Promise<readonly ClaudeModelInfo[]>
  /** The reasoning levels one exact route accepts, if the adapter exposes any.
   *  Omitted when the Host cannot resolve exact model metadata, which leaves
   *  the selector to offer models alone. */
  reasoning?: (provider: string, model: string) => Promise<ClaudeModelReasoning | undefined>
  /** The Session's current selection, when it has one. */
  current: (sessionId: string) => { provider: string; model: string; reasoningEffort?: string } | undefined
  /** Record a selection through the Host's own writer. */
  select: (sessionId: string, selection: { provider: string; model: string; reasoningEffort?: string }) => Promise<void>
}

export interface ClaudeModelProvider {
  readonly id: string
  readonly name: string
}

export interface ClaudeModelInfo {
  readonly id: string
  readonly name: string
  readonly description?: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

async function readJson(io: PluginRouteIo): Promise<Record<string, unknown> | undefined> {
  // A malformed body is this route's 400. Every other read failure — an
  // oversized body above all — is the wrapper's to answer, so it is rethrown
  // rather than folded into the same 400.
  try {
    return record(await io.body<unknown>(MAX_BODY_BYTES))
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

function bounded(value: unknown, maxChars: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars ? value : undefined
}

/** One provider's catalog, bounded: a provider that never answers costs the
 *  selector its own rows, not the whole list. */
const PROVIDER_CATALOG_BUDGET_MS = 2_000

/** Run one metadata read under the provider budget, falling back instead of
 *  rejecting: metadata is advisory, so a slow or throwing route loses only the
 *  detail it would have contributed. */
async function boundedRead<Value>(work: () => Promise<Value>, fallback: Value): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<Value>(resolve => {
    timer = setTimeout(() => { resolve(fallback) }, PROVIDER_CATALOG_BUDGET_MS)
    timer.unref?.()
  })
  // `work` is wrapped, not called bare: an implementation that throws
  // synchronously must cost this read its detail, not reject the batch.
  const reading = Promise.resolve().then(work).catch(() => fallback)
  try {
    return await Promise.race([reading, expired])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function boundedModels(access: ClaudeModelAccess, provider: string): Promise<readonly ClaudeModelInfo[]> {
  return boundedRead(() => access.models(provider), [])
}

/** One route's selectable levels, normalized: an adapter that answers with no
 *  levels, or with malformed rows, contributes no level list at all. */
async function boundedReasoning(access: ClaudeModelAccess, provider: string, model: string): Promise<ClaudeModelReasoning | undefined> {
  const read = access.reasoning
  if (read === undefined) return undefined
  const raw = await boundedRead(() => read(provider, model), undefined)
  if (raw === undefined) return undefined
  const efforts = raw.efforts.filter(effort => typeof effort.id === 'string' && effort.id.length > 0 && typeof effort.name === 'string' && effort.name.length > 0)
  if (efforts.length === 0) return undefined
  return {
    efforts: efforts.map(effort => ({ id: effort.id, name: effort.name })),
    ...typeof raw.defaultEffort !== 'string' || raw.defaultEffort.length === 0 ? {} : { defaultEffort: raw.defaultEffort },
  }
}

async function catalogOf(access: ClaudeModelAccess, preset: string | undefined): Promise<readonly ClaudeModelOption[]> {
  const providers = access.providers().filter(provider => providerAllowedForPreset(preset, provider.id))
  // Providers are asked side by side: a slow one must not stack its wait onto
  // the next one's, and the whole list must not outlive the route's budget.
  const listings = await Promise.all(providers.map(async (provider): Promise<readonly ClaudeModelOption[]> => {
    const models = await boundedModels(access, provider.id)
    return models.map(model => ({
      provider: provider.id,
      providerName: provider.name,
      id: model.id,
      name: model.name,
      ...model.description === undefined || model.description.length === 0 ? {} : { description: model.description },
    }))
  }))
  const rows: ClaudeModelOption[] = []
  for (const listing of listings) rows.push(...listing)
  return rows
}

async function currentView(access: ClaudeModelAccess, sessionId: string, rows: readonly ClaudeModelOption[]): Promise<ClaudeModelSelectionView | null> {
  const current = access.current(sessionId)
  if (current === undefined) return null
  const effort = typeof current.reasoningEffort === 'string' && current.reasoningEffort.length > 0
    ? { reasoningEffort: current.reasoningEffort }
    : {}
  // Only the selection's own levels are resolved: the catalog can hold dozens
  // of models across a dozen routes, and asking every one of them for exact
  // metadata spends the route's whole budget before the list is even drawn.
  const levels = await boundedReasoning(access, current.provider, current.model)
  const reasoning = levels === undefined ? {} : { reasoning: levels }
  const listed = rows.find(row => row.provider === current.provider && row.id === current.model)
  if (listed !== undefined) return { provider: current.provider, model: current.model, name: listed.name, ...effort, ...reasoning }
  // A selection the preset filter hides (a Session mid-switch) still needs its
  // label; ask only the provider it names, on the same bounded read.
  const models = await boundedModels(access, current.provider)
  const name = models.find(model => model.id === current.model)?.name
  return { provider: current.provider, model: current.model, ...(name === undefined ? {} : { name }), ...effort, ...reasoning }
}

/** `GET <path>?sessionId=…`: the model catalog this Session's preset may pick
 *  from, each row's selectable reasoning levels, plus the Session's current
 *  selection and level. `POST <path>` with
 *  `{ sessionId, provider, model, reasoningEffort? }`: record one, refusing a
 *  provider the preset does not run. */
export function registerClaudeModelRoute(ctx: Context, access: ClaudeModelAccess): void {
  registerPluginRoute(ctx, {
    mode: 'unary',
    kind: 'exact',
    path: CLAUDE_MODELS_PATH,
    methods: ['GET'],
    // The catalog comes from the Host's in-memory provider registry.
    budget: 'fast',
    handler: async io => {
      const sessionId = bounded(io.url.searchParams.get('sessionId'), MAX_SESSION_ID_CHARS)
      if (sessionId === undefined) return { status: 400, value: { error: 'invalid-request' } }
      if (!access.hasSession(sessionId)) return { status: 404, value: { error: 'session-unavailable' } }
      const preset = access.presetOf(sessionId)
      const rows = await catalogOf(access, preset)
      const value: ClaudeModelCatalogView = {
        ...(preset === undefined ? {} : { preset }),
        current: await currentView(access, sessionId, rows),
        rows,
      }
      return { status: 200, value }
    },
  })
  registerPluginRoute(ctx, {
    mode: 'unary',
    kind: 'exact',
    path: CLAUDE_MODEL_PATH,
    methods: ['POST'],
    // One Host selection write and the Session-log append it makes.
    budget: 'fast',
    handler: async io => {
      // A malformed body reads as no input and fails the 400 below; an
      // oversized one rethrows to the wrapper's 413.
      const input = await readJson(io)
      const sessionId = bounded(input?.sessionId, MAX_SESSION_ID_CHARS)
      const provider = bounded(input?.provider, MAX_PROVIDER_CHARS)
      const model = bounded(input?.model, MAX_MODEL_CHARS)
      if (sessionId === undefined || provider === undefined || model === undefined) {
        return { status: 400, value: { error: 'invalid-request' } }
      }
      if (!access.hasSession(sessionId)) return { status: 404, value: { error: 'session-unavailable' } }
      const preset = access.presetOf(sessionId)
      // A settled preset owns the answer. Before composition there is nothing
      // to contradict, and the request route guards the dispatch anyway.
      if (preset !== undefined && !providerAllowedForPreset(preset, provider)) {
        return { status: 409, value: { error: 'preset-provider-mismatch' } }
      }
      // The level is optional: a model pick keeps no level, which lets the
      // adapter apply the route's own default instead of inheriting one from
      // the model the Session just left.
      const effort = input?.reasoningEffort
      const reasoningEffort = bounded(effort, MAX_EFFORT_CHARS)
      if (effort !== undefined && effort !== null && reasoningEffort === undefined) {
        return { status: 400, value: { error: 'invalid-request' } }
      }
      const selection = {
        provider,
        model: provider === CLAUDE_CODE_PROVIDER ? canonicalClaudeModelId(model) : model,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
      }
      try {
        await access.select(sessionId, selection)
      } catch (error) {
        return {
          status: 409,
          value: { error: 'selection-failed', message: error instanceof Error ? error.message : String(error) },
        }
      }
      return { status: 200, value: selection }
    },
  })
}
