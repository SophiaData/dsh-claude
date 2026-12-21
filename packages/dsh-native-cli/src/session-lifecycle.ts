/** A subprocess is reclaimed using its actual PID, never a ConPTY broker's zero. */
import {execFile} from 'node:child_process'
import type {TerminalProcess} from './terminal.ts'
export interface PtyLike {pid:number;process?:{pid:number};write(s:string):void;resize(c:number,r:number):void;kill():void;onData(f:(s:string|Uint8Array)=>void):{dispose?():void}|unknown;onExit(f:(e:{exitCode:number})=>void):{dispose?():void}|unknown}
export interface PtyAdapter {spawn(argv:string[],cwd:string,env:Record<string,string>,cols:number,rows:number):PtyLike;terminate(p:PtyLike,grace:number):Promise<void>;dispose?():Promise<void>}
const alive=(pid:number)=>{try{process.kill(pid,0);return true}catch(e){return (e as NodeJS.ErrnoException).code==='EPERM'}}
/** Last resort for fallback native backends without verified exit; never
 * accepted as cleanup evidence when the platform's termination fails. */
export async function terminateTree(p:PtyLike,graceMs:number,platform=process.platform,childPid?:number):Promise<void>{
 const pid=childPid??p.pid;if(!Number.isSafeInteger(pid)||pid<1||pid===process.pid)throw new Error('原生进程缺少可验证 PID，无法确认清理')
 const task=(args:string[])=>new Promise<void>((res,rej)=>execFile('taskkill.exe',args,{timeout:Math.max(1000,graceMs),windowsHide:true},(e)=>e?rej(e):res()))
 try{if(platform==='win32')await task(['/PID',String(pid),'/T','/F']);else process.kill(-pid,'SIGTERM');p.kill()}catch(e){if(platform!=='win32'||alive(pid))throw e}
 const deadline=Date.now()+Math.max(1000,graceMs);while(alive(pid)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,40));if(alive(pid))throw new Error('未能确认原生进程退出')
}
export function managedPty(p:PtyLike,backend:PtyAdapter,graceMs:number):TerminalProcess & {dispose():Promise<void>}{
 let stopped:Promise<void>|undefined
 const pid=(p as any).process?.pid??p.pid
 return {pid,write(_id,v){p.write(Buffer.from(v).toString('utf8'))},resize(_id,c,r){p.resize(c,r)},terminate(_id){
  if(!stopped)stopped=backend.terminate(p,graceMs).finally(async()=>{await backend.dispose?.()})
  return stopped
 },dispose(){return this.terminate('')}}
}
