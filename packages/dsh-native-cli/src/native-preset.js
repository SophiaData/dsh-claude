/** Read terminal-owner preset ids from DSH's official Session projection. */
import { presets } from './panel-core.js'

// Generic names such as `claude` belong to other runtime compositions (the
// repository's official Claude preset is an Agent SDK bridge). A terminal may
// only claim a preset that is explicitly owned by this package.
const presetIds = new Map(presets.map(item => [`native-cli-${item.id}`, item.id]))

/** The official projection is authoritative; legacy summaries may carry the field directly. */
export function nativePresetOfSession(sessions, sessionId) {
  const row = sessions?.byId?.[sessionId]
  const id = row?.projectionValues?.agentPreset ?? row?.agentPreset
  return typeof id === 'string' ? presetIds.get(id) ?? null : null
}
