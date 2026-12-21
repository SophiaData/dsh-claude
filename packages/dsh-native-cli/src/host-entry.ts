/** Experimental bundle entry. Native terminals are opt-in and do not replace the Chat route. */
import { NativeTerminalService } from './terminal-service.ts'

/** Optional process adapter for a deployment that can verify its native handles. */
export interface NativeDeploymentConfig {
  ringBytes?: number; maxSessions?: number; graceMs?: number
  backend?: ConstructorParameters<typeof NativeTerminalService>[1]['backend']
  releaseExited?: ConstructorParameters<typeof NativeTerminalService>[1]['releaseExited']
}
export const inject = ['agents', 'typert']
export function apply(ctx: any, config: NativeDeploymentConfig = {}) {
  ctx.plugin(NativeTerminalService, config)
}
