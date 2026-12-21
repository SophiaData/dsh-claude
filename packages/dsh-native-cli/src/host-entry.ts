/** Experimental bundle entry. Native terminals are opt-in and do not replace the Chat route. */
import { NativeTerminalService } from './terminal-service.ts'

export const inject = ['agents', 'typert']
export function apply(ctx: any, config: { ringBytes?: number; maxSessions?: number; graceMs?: number } = {}) {
  ctx.plugin(NativeTerminalService, config)
}
