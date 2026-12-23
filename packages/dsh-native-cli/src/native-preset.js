/** Read native-CLI preset ids from DSH's official Session projection. */
import { presets } from './panel-core.js'

const nativeIds = new Set(presets.map(item => item.id))

/** The official projection is authoritative; legacy summaries may carry the field directly. */
export function nativePresetOfSession(sessions, sessionId) {
  const row = sessions?.byId?.[sessionId]
  const id = row?.projectionValues?.agentPreset ?? row?.agentPreset
  return typeof id === 'string' && nativeIds.has(id) ? id : null
}
