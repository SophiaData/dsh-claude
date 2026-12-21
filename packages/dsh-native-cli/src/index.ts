/** Out-of-tree terminal transport foundation; Desktop/PTY/UI are not implemented here. */
export {OutputRing} from './ring.ts'
export {decodeInput,decodeResize,boundedOutput} from './frames.ts'
export {NativeTerminalManager} from './terminal-manager.ts'
export {nativePtyAdapter} from './session-lifecycle.ts'
export {TerminalCleanupError} from './terminal.ts'
export type {SessionRequest,SessionRow,StreamEvent,StreamListener} from './native-management-proto.ts'