/** Independent native PTY manager, with no Chat session or agent loop. */
import {randomUUID} from 'node:crypto'
import {realpathSync,statSync} from 'node:fs'
import {type PtyAdapter,type PtyLike} from './session-lifecycle.ts'
import {OutputRing} from './ring.ts'
import type {TerminalCleanupError} from './terminal.ts'
const cleanupError = (message:string,cause?:unknown):TerminalCleanupError => Object.assign(new Error(message,{cause}),{code:'TERMINAL_CLEANUP_UNCONFIRMED' as const})

import {launchArgs,presets,invocation,resolveExecutable,inheritedEnv,} from './presets.ts'
export type {PtyAdapter}
export type Preset='claude'|'codex'|'agy'
export interface SessionRequest{preset:Preset;cwd:string;cols:number;rows:number;resume?:string}
export interface SessionRow{id:string;preset:Preset;cwd:string;cols:number;rows:number;pid:number;status:'running'|'exited'|'cleaning';exitCode:number|null;startedAt:string}
export type StreamEvent={type:'output';bytes:Uint8Array}|{type:'exit';exitCode:number|null}
export type StreamListener=(event:StreamEvent)=>void
interface Session extends SessionRow{pty:PtyLike;request:SessionRequest;ring:OutputRing;retired:boolean;termination?:Promise<void>;terminationAttempted:boolean;terminating?:boolean;suspendExit?:boolean;refused?:boolean;ctl:'idle'|'cleaning'|'exited';listeners:Set<StreamListener>;actualPid:number;nativeExit:boolean;releaseConnection?:()=>void}

/** A nonzero logical ConPTY pid is a broker, not reliable termination proof. */
export class NativeManagementPrototype {
  readonly #sessions=new Map<string,Session>()
  readonly adapter:PtyAdapter
  readonly config:{ringBytes?:number;maxSessions?:number;graceMs?:number;releaseExited?:(sessionId:string,pid:number)=>Promise<void>;env?:Record<string,string>;codexPath?:string;claudePath?:string;agyPath?:string;presetOverride?:Partial<Record<Preset,import('./presets.ts').Preset>>}
  constructor(adapter:PtyAdapter,config:NativeManagementPrototype['config']={}){this.config=config;this.adapter=adapter
    if(!Number.isSafeInteger(config.maxSessions??12)||(config.maxSessions??12)<1||!Number.isSafeInteger(config.ringBytes??262144)||(config.ringBytes??262144)<1||!Number.isSafeInteger(config.graceMs??1500)||(config.graceMs??1500)<0)throw new RangeError('invalid terminal limits')
  }
  listSessions(){return [...this.#sessions.values()].filter(s=>!s.retired).map(s=>this.current(s))}
  private current(s:Session){const failure=s.status==='cleaning'||s.terminationAttempted&&!s.retired&&!s.terminating&&!s.refused;if(!failure&&Number.isSafeInteger(s.pty.pid)&&s.pty.pid>0)s.pid=s.pty.pid;return {id:s.id,preset:s.preset,cwd:s.cwd,cols:s.cols,rows:s.rows,pid:s.pid,status:(s.nativeExit&&(!failure||s.refused)?'exited':failure?'cleaning':s.status) as SessionRow['status'],exitCode:s.exitCode,startedAt:s.startedAt}}
  getSession(id:string){const s=this.#sessions.get(id);return s&&!s.retired?this.current(s):undefined}
  replay(id:string){return this.require(id).ring.snapshot()}
  hasCleanupFailure(){return [...this.#sessions.values()].some(s=>!s.retired&&(s.status==='cleaning'||s.terminationAttempted&&!s.terminating&&!s.refused||s.nativeExit&&s.terminating===true))}
  async createSession(req:SessionRequest){
    const {request,executable,cwd,env}=this.prepare(req)
    if([...this.#sessions.values()].filter(s=>s.status!=='cleaning').length>=(this.config.maxSessions??12))throw new Error('终端会话已达上限')
    const preset=presets(this.config,env)[req.preset]
    const argv=invocation(executable,launchArgs(preset,this.config??{},request),process.platform)
    const pty=this.adapter.spawn([argv.file,...argv.args],cwd,env,req.cols,req.rows)
    if(!pty||typeof pty.onData!=='function'||typeof pty.onExit!=='function'||typeof pty.kill!=='function'){try{pty?.kill()}catch{};throw new Error('PTY 未提供原生事件流')}
    const id=randomUUID(),pid=pty.pid
    try{
      const actualPid:unknown=Number.isSafeInteger(pty.pid)&&pty.pid>0?pty.pid:(pty as {process?:{pid?:number}}).process?.pid
      const s:Session={id,pid,status:'running',exitCode:null,preset:req.preset,cwd,cols:req.cols,rows:req.rows,startedAt:new Date().toISOString(),pty,request,ring:new OutputRing(this.config.ringBytes??262144),retired:false,terminationAttempted:false,ctl:'idle',listeners:new Set(),actualPid:Number.isSafeInteger(actualPid)&&Number(actualPid)>0?Number(actualPid):0,nativeExit:false}
      this.#sessions.set(id,s)
      // onExit is a connection method on native PTY objects, not a resource
      // returned at session startup. Keep its listener for the PTY's lifetime.
      pty.onData((chunk:string|Uint8Array)=>{
        if(s.retired||s.status==='cleaning')return
        const bytes=typeof chunk==='string'?Buffer.from(chunk,'utf8'):Buffer.from(chunk)
        s.ring.append(bytes)
        for(const f of s.listeners)f({type:'output',bytes})
      })
      const exitRegistration=pty.onExit(({exitCode}:{exitCode:number})=>{
        if(s.retired||s.suspendExit)return
        if(s.termination||s.terminating){s.terminationAttempted=true;if(!s.nativeExit){s.nativeExit=true;s.exitCode=exitCode??null;s.status='exited'};for(const f of s.listeners)f({type:'exit',exitCode:s.exitCode});return}
        if(s.nativeExit){if(!s.terminationAttempted&&s.ctl==='idle'){s.ctl='cleaning';s.status='exited'}return}
        s.nativeExit=true
        s.exitCode=exitCode??null
        s.status='exited';s.terminationAttempted=true
        for(const f of s.listeners)f({type:'exit',exitCode:s.exitCode})
      })
      if(typeof exitRegistration!=='object'||exitRegistration===null||typeof (exitRegistration as {dispose?:unknown}).dispose!=='function')return this.current(s)
      s.releaseConnection=()=>(exitRegistration as {dispose():void}).dispose()
      return this.current(s)
    }catch(e){
      const failed=this.#sessions.get(id)
      if(failed&&!failed.retired&&!failed.termination){failed.status='cleaning';failed.ctl='cleaning';failed.terminationAttempted=true}
      throw cleanupError('原生事件订阅失败，未能确认终端状态',e)
    }
  }
  private prepare(req:SessionRequest){
    if(!['claude','codex','agy'].includes(req.preset))throw new Error('不支持的 CLI 预设')
    if(!Number.isInteger(req.cols)||!Number.isInteger(req.rows)||req.cols<2||req.cols>1000||req.rows<1||req.rows>500)throw new RangeError('终端尺寸无效')
    if(!req.cwd||req.cwd.includes('\0'))throw new Error('项目目录无效')
    let cwd:string
    try{cwd=realpathSync(req.cwd);if(!statSync(cwd).isDirectory())throw new Error('nope')}catch{throw new Error('项目目录不存在或不可访问')}
    const env=inheritedEnv(process.env,this.config.env)
    const builtin=presets(this.config,env)[req.preset]
    const executable=resolveExecutable(builtin.command,env)
    if(!executable)throw new Error(`未找到 ${builtin.name}，请配置 ${builtin.configKey}`)
    if(req.resume!==undefined&&(typeof req.resume!=='string'||req.resume.length>512||/[\u0000-\u001f\u007f]/.test(req.resume)))throw new Error('恢复会话标识无效')
    const request={preset:req.preset,cwd:req.cwd,cols:req.cols,rows:req.rows,...(req.resume?{resume:req.resume}:{})}
    return {request,executable,cwd,env}
  }
  private require(id:string){const s=this.#sessions.get(id);if(!s)throw new Error('终端会话不存在');return s}
  write(id:string,input:Uint8Array){
    const s=this.require(id)
    if(s.status==='cleaning')throw new Error('终端正在清理')
    if(s.status!=='running')throw new Error('终端已退出')
    if(input.length>262144)throw new RangeError('输入超出上限')
    if(!Buffer.from(input).equals(Buffer.from(Buffer.from(input).toString('utf8'))))throw new Error('输入不是有效 UTF8')
    if(input.length===0)return
    s.pty.write(Buffer.from(input).toString('utf8'))
  }
  resize(id:string,cols:number,rows:number){
    const s=this.require(id);if(s.status==='cleaning')throw new Error('终端正在清理')
    if(s.status!=='running')throw new Error('终端已退出')
    if(!Number.isInteger(cols)||!Number.isInteger(rows)||cols<2||cols>1000||rows<1||rows>500)throw new RangeError('终端尺寸无效')
    s.pty.resize(cols,rows);s.cols=cols;s.rows=rows
  }
  subscribe(id:string,listener:StreamListener){const s=this.require(id);if(s.status==='cleaning')throw new Error('终端正在清理');s.listeners.add(listener);return()=>{s.listeners.delete(listener)}}
  async closeSession(id:string){await this.stop(this.require(id))}
  private async stop(s:Session){
    if(s.retired)return
    if(s.termination){s.terminationAttempted=true;await s.termination;return}
    if(s.nativeExit){const wasIdle=s.ctl==='idle';s.ctl='exited';if(wasIdle&&!s.terminationAttempted&&!s.terminating){s.refused=true;s.terminationAttempted=true}throw cleanupError('普通退出事件不能替代 native process 回收确认')}
    if(s.terminationAttempted){s.status='cleaning';throw cleanupError('先前清理未确认')}
    if(s.ctl==='cleaning'){s.ctl='exited';throw cleanupError('普通退出事件不能替代 native process 回收确认')}
    s.terminating=true;s.ctl='cleaning'
    // A rejected attempt clears its wait before releasing callers.
    s.status='cleaning';s.terminationAttempted=true
    let finish!:()=>void,rejectPending!:(reason:unknown)=>void
    const pending=new Promise<void>((resolve,reject)=>{finish=resolve;rejectPending=reject})
    // Every waiter sees the same failure; consume the alias to avoid a second
    // unhandled rejection when no caller joined, while the initiator still awaits work.
    void pending.catch(()=>{})
    s.termination=pending
    let clean=false
    try{await this.adapter.terminate(s.pty,this.config.graceMs??1500);clean=true}
    catch(e){const failure=cleanupError('未能确认原生进程退出',e);rejectPending(failure);throw failure}
    finally{if(s.termination===pending)s.termination=undefined;s.terminating=false;s.suspendExit=false;finish()}
    if(clean){s.retired=true;s.listeners.clear();s.terminationAttempted=false;s.ctl='exited';s.status='exited';this.#sessions.delete(s.id)}
    else throw cleanupError('原生记录仍保留，未确认可以回收')
  }
  /** Reap a terminal that the native backend has reported as normally exited. */
  async releaseExited(id:string){return this.reconcileExit(this.require(id))}
  private async reconcileExit(s:Session){
    if(s.termination){await s.termination;return}
    if(s.retired)throw cleanupError('该终端已确认回收')
    if(!s.nativeExit||s.status==='cleaning'||s.terminationAttempted&&!s.refused)throw cleanupError('正常退出尚未进入可确认的回收状态，待原生核实')
    s.ctl='cleaning';s.status='cleaning'
    // An exit notification alone isn't confirmation. A failed callback (or an
    // exit racing an active termination request) retains the session. The
    // explicit host callback must perform and verify any OS/native release.
    let releaseAttempted=false
    try{
      if(!s.nativeExit||s.status==='cleaning')throw cleanupError('其他清理正在进行，待原生核实')
      let active=true
      const confirmation=Promise.resolve().then(()=>{if(active&&this.config.releaseExited)return this.config.releaseExited(s.id,s.pid)})
      s.termination=confirmation.then(()=>undefined)
      try{releaseAttempted=true;await confirmation}catch(error){if(!releaseAttempted)throw error;throw cleanupError('未确认已退出终端的回收',error)}
      finally{active=false}
      if(!s.nativeExit||s.terminationAttempted&&!s.refused||this.getSession(s.id)?.status!=='cleaning')throw cleanupError('终端退出或回收确认状态已变化')
      try{const cleanup=s.releaseConnection;if(cleanup){s.releaseConnection=undefined;cleanup()}}catch(error){if(s.ctl==='cleaning')s.terminationAttempted=true;throw cleanupError('退出监听回收未确认',error)}
      s.retired=true;s.listeners.clear();s.terminationAttempted=false;s.refused=false;s.ctl='exited';s.status='exited';this.#sessions.delete(s.id)
    }finally{if(s.ctl==='cleaning'){s.ctl='exited';if(releaseAttempted)s.status='cleaning';if(releaseAttempted){s.refused=false;s.terminationAttempted=true}};s.termination=undefined}
  }
  async restartSession(id:string){const s=this.require(id);if(s.status==='cleaning')throw new Error('终端仍在清理');if(s.nativeExit)throw cleanupError('普通退出后使用 releaseExited 核实回收，不可绕过');const req=s.request;await this.stop(s);return this.createSession(req)}
  async dispose(){
    const errors:unknown[]=[]
    const ids=[...this.#sessions.keys()]
    for(const id of ids){
      const s=this.require(id)
      if(s.termination){errors.push(cleanupError('清理仍在执行'));continue}
      if(s.status==='cleaning'){errors.push(cleanupError('先前清理未确认'));continue}
      try{await this.stop(this.require(id));this.#sessions.delete(id)}catch(e){errors.push(e)}
    }
    if(errors.length)throw cleanupError('仍有未确认退出或清理中的原生进程',errors)
  }
}
