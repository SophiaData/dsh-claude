/** A nonzero logical ConPTY pid may be a broker; public pty.pid is the binding
 * used here for the native backend's documented kill API, followed by an
 * independent liveness observation. This is not proof a whole descendant tree
 * is gone. Fallback backends require their own verified termination contract. */
import {execFile} from 'node:child_process'
import type {TerminalProcess} from './terminal.ts'
export interface PtyLike {pid:number;process?:{pid:number};write(s:string):void;resize(c:number,r:number):void;kill():void;onData(f:(s:string|Uint8Array)=>void):{dispose?():void}|unknown;onExit(f:(e:{exitCode:number})=>void):{dispose?():void}|unknown;onError?(f:(error:unknown)=>void):unknown;terminate?(force:boolean):void|Promise<void>;listenerCount?(event:'error'):number}
export interface PtyAdapter {spawn(argv:string[],cwd:string,env:Record<string,string>,cols:number,rows:number,rawCommandLine?:string):PtyLike;terminate(p:PtyLike,grace:number):Promise<void>;dispose?():Promise<void>}
type ProcessProbe=(pid:number,signal?:NodeJS.Signals|0)=>unknown
const defaultProbe:ProcessProbe=(pid,signal)=>process.kill(pid,signal)
/** Only an explicit OS "no such process" answer means absent. Permission
 * denial means it still exists; any other error cannot prove either state. */
export function isProcessPresent(pid:number,probe:ProcessProbe=defaultProbe):boolean{
 if(!Number.isSafeInteger(pid)||pid<=0||pid===process.pid)throw new Error('原生 PTY 缺少可确认的外部 PID')
 try{probe(pid,0);return true}catch(cause){
  const code=(cause as NodeJS.ErrnoException)?.code
  if(code==='ESRCH')return false
  if(code==='EPERM')return true
  throw new Error('无法确认原生进程是否已退出',{cause})
 }
}
/** Check every public numeric identity exposed by the owned terminal. Do not
 * inspect private node-pty fields or infer a descendant tree from these IDs. */
export function trackedProcessIds(p:{pid?:unknown;process?:unknown},primary?:number):number[]{
 const candidates=[primary,p.pid,(p.process as {pid?:unknown}|undefined)?.pid]
 const ids=[...new Set(candidates.filter((id):id is number=>Number.isSafeInteger(id)&&Number(id)>0&&id!==process.pid))]
 if(!ids.length)throw new Error('原生 PTY 缺少可确认的公开 PID')
 return ids
}
export async function waitProcessesAbsent(pids:number[],grace:number,probe:ProcessProbe=defaultProbe):Promise<void>{
 if(!Number.isFinite(grace)||grace<0)throw new Error('清理等待时间无效')
 const ids=[...new Set(pids)]
 if(!ids.length)throw new Error('原生 PTY 缺少可确认的公开 PID')
 const deadline=Date.now()+grace
 const wait=Math.max(5,Math.min(25,grace))
 for(;;){
  let present=false
  for(const pid of ids){if(isProcessPresent(pid,probe)){present=true;break}}
  if(!present)return
  if(Date.now()>=deadline)throw new Error('原生 PTY 尚未确认退出')
  await new Promise(r=>setTimeout(r,wait))
 }
}
export interface NativePtyBackend {
 spawn(file:string,args:string[],options: {name:string;cols:number;rows:number;cwd:string;env:Record<string,string>;useConptyDll?:boolean}):PtyLike
}
// Windows adapter prototype uses the library's own control protocol; it is
// not connected to a Desktop build. Unsupported platforms refuse to launch.
/**
 * Windows PTY control with bounded checks. An error or missing liveness proof
 * refuses cleanup; native termination events are not proof for descendants.
 */
export function nativePtyAdapter(pty:NativePtyBackend,platform=process.platform):PtyAdapter {
 return {
  spawn(argv,cwd,env,cols,rows){
   if(platform!=='win32')throw new Error('当前平台的交互适配尚未验证')
   return pty.spawn(argv[0],argv.slice(1),{name:'xterm-256color',cols,rows,cwd,env,useConptyDll:false})
  },
  async terminate(p,grace):Promise<void>{
   if(platform!=='win32')throw new Error('当前平台的清理适配尚未验证')
   const pid=Number(p?.pid),ms=Number(grace)
   if(!Number.isSafeInteger(pid)||pid<=0)throw new Error('原生 PTY 缺少可确认的公开 PID')
   if(!Number.isFinite(ms)||ms<0)throw new Error('清理等待时间无效')
   let failure:unknown,done=false,terminated=false
   let release!:()=>void
   const stopped=new Promise<void>(resolve=>{release=resolve}),deferred=stopped.then(()=>undefined,()=>undefined)
   const cleanFailed=(e:unknown)=>{if(done)return;done=true;failure=e;release()}
   let onError:unknown,timer:NodeJS.Timeout|undefined
   try{
    if(typeof p.terminate!=='function')throw new Error('原生后端缺少终止控制')
    // Native onExit is a permanent connection, not cleanup. Do not dispose it:
    // a later genuine native exit must still cancel a pending confirmation.
    p.onExit?.bind(p)(e=>cleanFailed(new Error(`原生退出事件 ${e.exitCode} 需要进一步确认清理`)))
    if(typeof p.onError==='function'){
     const handled=p.onError.bind(p)((e:unknown)=>{void e;cleanFailed(new Error('原生终止事件报告错误'))})
     // EventEmitter2 returns the emitter, not a subscription handle. Do not remove it globally.
     if(handled!==p)onError=handled
    }else{const handled=p.listenerCount?.('error');if(!handled)throw new Error('原生事件源没有错误监听')}
   }catch(e){
    if(typeof p.onError==='function')try{p.onError(()=>{})}catch{}
    throw e
   }
   try{
    try{
     const call=p.terminate.bind(p)(true)
     if(typeof (call as PromiseLike<unknown>|undefined)?.then==='function')void (call as PromiseLike<unknown>).then(()=>cleanFailed(new Error('等待原生终止确认超时')),cleanFailed)
     else {terminated=true;cleanFailed(new Error('仅有同步终止返回，无法确认实际退出'))}
    }catch(e){cleanFailed(e)}
    timer=setTimeout(()=>cleanFailed(new Error('等待原生终止确认超时')),ms)
    await deferred
   }finally{
    clearTimeout(timer)
    p.onError=()=>{}
    try{(onError as {dispose?:()=>void}|undefined)?.dispose?.()}catch{}
   }
   if(!done)throw new Error('尚未收到任何原生反馈，不能确认实际退出')
   if(failure)throw new Error('原生终止确认失败：'+String((failure as Error)?.message??failure),{cause:failure})
   throw new Error(terminated?'仅有同步终止返回，无法确认实际退出':'仅有原生终止调用，不能确认实际退出')
  }
 }
}

export async function waitProcessAbsent(pid:number,grace:number,probe:ProcessProbe=defaultProbe):Promise<void>{
 await waitProcessesAbsent([pid],grace,probe)
}

export async function terminateTree(p:PtyLike,graceMs:number,platform=process.platform,childPid?:number):Promise<void>{
 const pid=childPid??p.pid;if(!Number.isSafeInteger(pid)||pid<1||pid===process.pid)throw new Error('原生进程缺少可验证 PID，无法确认清理')
 const task=(args:string[])=>new Promise<void>((res,rej)=>execFile('taskkill.exe',args,{timeout:Math.max(1000,graceMs),windowsHide:true},(e)=>e?rej(e):res()))
 try{if(platform==='win32')await task(['/PID',String(pid),'/T','/F']);else process.kill(-pid,'SIGTERM');p.kill()}catch(e){if(platform!=='win32'||isProcessPresent(pid))throw e}
 const deadline=Date.now()+Math.max(1000,graceMs);while(isProcessPresent(pid)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,40));if(isProcessPresent(pid))throw new Error('未能确认原生进程退出')
}
export function managedPty(p:PtyLike,backend:PtyAdapter,graceMs:number):TerminalProcess & {dispose():Promise<void>}{
 let stopped:Promise<void>|undefined
 const pid=p.pid
 return {pid,write(_id,v){p.write(Buffer.from(v).toString('utf8'))},resize(_id,c,r){p.resize(c,r)},terminate(_id){
  if(!stopped)stopped=backend.terminate(p,graceMs).finally(async()=>{await backend.dispose?.()})
  return stopped
 },dispose(){return this.terminate('')}}
}
