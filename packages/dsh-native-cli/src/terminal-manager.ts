/** Native lifecycle candidate shared by the PTY management surface. */
import {NativeManagementPrototype} from './native-management-proto.ts'
export class NativeTerminalManager extends NativeManagementPrototype {}
export type {PtyAdapter,Preset,SessionRequest,SessionRow,StreamEvent,StreamListener} from './native-management-proto.ts'
