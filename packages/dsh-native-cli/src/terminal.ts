/** Logical native process flow. A broker can own the long-lived shell even when
 * its frontend reports pid 0. No chat/LLM events traverse this interface.
 */
export type TerminalEvent={id:string;kind:'output'|'exit'|'closed';bytes?:Uint8Array;exitCode?:number|null;signal?:string|null}
export interface TerminalProcess {
 pid:number
 write(byId:string,data:Uint8Array):void
 resize(byId:string,cols:number,rows:number):void
 terminate(byId:string):Promise<void>
 dispose():Promise<void>
}
export class TerminalCleanupError extends Error {
 readonly code:'TERMINAL_CLEANUP_UNCONFIRMED'='TERMINAL_CLEANUP_UNCONFIRMED'
 constructor(message:string,cause?:unknown){super(message,{cause});this.name='TerminalCleanupError'}
}
export interface TerminalFlow {
 subscribe(id:string,listener:(event:TerminalEvent)=>void):() => void
 snapshot(id:string):{sequence:number;bytes:Uint8Array}
 inspect(id:string):{id:string;status:'running'|'exited';pid?:number;exitCode?:number|null}|undefined
 list():string[]
 install(id:string,adapter:TerminalProcess,meta?:Record<string,unknown>):void
}
