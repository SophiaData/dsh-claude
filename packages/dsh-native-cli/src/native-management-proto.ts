/** Independent native PTY manager, with no Chat session or agent loop. */
import {randomUUID} from 'node:crypto'
import {realpathSync,statSync} from 'node:fs'
import {type PtyAdapter,type PtyLike} from './session-lifecycle.ts'
import {OutputRing} from './ring.ts'
import {TerminalCleanupError} from './terminal.ts'
const cleanupError = (message:string,cause?:unknown,terminalId?:string):TerminalCleanupError & {terminalId?:string} => Object.assign(new Error(message,{cause}),{code:'TERMINAL_CLEANUP_UNCONFIRMED' as const,...(terminalId?{terminalId}:{})})

import {launchArgs,presets,invocation,resolveExecutable,inheritedEnv,} from './presets.ts'
export type {PtyAdapter}
export type Preset='claude'|'codex'|'agy'
export interface SessionRequest{preset:Preset;cwd:string;cols:number;rows:number;resume?:string}
export interface SessionRow{id:string;preset:Preset;cwd:string;cols:number;rows:number;pid:number;status:'running'|'exited'|'cleaning';exitCode:number|null;startedAt:string}
export type StreamEvent={type:'output';bytes:Uint8Array}|{type:'exit';exitCode:number|null}|{type:'closed';exitCode:number|null}|{type:'unconfirmed';message:string}
export type StreamListener=(event:StreamEvent)=>void
interface Session{id:string;preset:Preset;cwd:string;cols:number;rows:number;pid:number;status:'running'|'exited'|'cleaning';exitCode:number|null;startedAt:string;pty:PtyLike;request:SessionRequest;ring:OutputRing;retired:boolean;termination?:Promise<number|null>;terminationAttempted:boolean;terminating?:boolean;ctl:'idle'|'cleaning'|'exited';listeners:Set<StreamListener>;actualPid:number;nativeExit:boolean;exitDelivered:boolean;releaseConnection?:()=>void}
type TeardownKind='terminate'|'native-exit'|'release-listener'

/** A nonzero logical ConPTY pid is a broker, not reliable termination proof. */
export class NativeManagementPrototype {
  readonly #sessions=new Map<string,Session>()
  readonly #uncertainRelease=new Set<Session>()
  readonly #teardown=new WeakMap<TerminalCleanupError,{session:Session;kind:TeardownKind}>()
  readonly adapter:PtyAdapter
  readonly config:{ringBytes?:number;maxSessions?:number;graceMs?:number;releaseExited?:(sessionId:string,pid:number,pty:PtyLike)=>Promise<void>;env?:Record<string,string>;codexPath?:string;claudePath?:string;agyPath?:string;presetOverride?:Partial<Record<Preset,import('./presets.ts').Preset>>}
  constructor(adapter:PtyAdapter,config:NativeManagementPrototype['config']={}){this.config=config;this.adapter=adapter
    if(!Number.isSafeInteger(config.maxSessions??12)||(config.maxSessions??12)<1||!Number.isSafeInteger(config.ringBytes??262144)||(config.ringBytes??262144)<1||!Number.isSafeInteger(config.graceMs??1500)||(config.graceMs??1500)<0)throw new RangeError('invalid terminal limits')
  }
  listSessions(){return [...this.#sessions.values()].filter(s=>!s.retired).map(s=>this.current(s))}
  // An observed exit is always an exit fact. Cleanup progress/evidence lives
  // separately and must not hide it; release confirmation owns retiring it.
  private current(s:Session):SessionRow{const status=s.nativeExit?'exited':s.terminating||s.status==='cleaning'?'cleaning':s.status;if(!s.nativeExit&&Number.isSafeInteger(s.pty.pid)&&s.pty.pid>0)s.pid=s.pty.pid;return {id:s.id,preset:s.preset,cwd:s.cwd,cols:s.cols,rows:s.rows,pid:s.pid,status,exitCode:s.exitCode,startedAt:s.startedAt}}
  getSession(id:string){const s=this.#sessions.get(id);return s&&!s.retired?this.current(s):undefined}

  replay(id:string){const s=this.require(id);if(this.#uncertainRelease.has(s))throw new Error('终端会话不存在');return s.ring.snapshot()}
  /** Cleanup evidence is tracked separately from the native exit fact and viewing history. */
  hasCleanupFailure(){return [...this.#sessions.values()].some(s=>!s.retired&&(s.nativeExit||s.status==='cleaning'||s.ctl==='cleaning'||this.#uncertainRelease.has(s)))}
  async createSession(req:SessionRequest){
    const {request,executable,cwd,env}=this.prepare(req)
    if([...this.#sessions.values()].filter(s=>s.status!=='cleaning').length>=(this.config.maxSessions??12))throw new Error('终端会话已达上限')
    const preset=presets(this.config,env)[req.preset]
    const argv=invocation(executable,launchArgs(preset,this.config??{},request),process.platform)
    const pty=this.adapter.spawn([argv.file,...argv.args],cwd,env,req.cols,req.rows,argv.rawCommandLine)
    if(!pty||typeof pty.onData!=='function'||typeof pty.onExit!=='function'||typeof pty.kill!=='function'){try{pty?.kill()}catch{};throw new Error('PTY 未提供原生事件流')}
    const id=randomUUID(),pid=pty.pid
    try{
      const actualPid:unknown=Number.isSafeInteger(pty.pid)&&pty.pid>0?pty.pid:(pty as {process?:{pid?:number}}).process?.pid
      const s:Session={id,pid,status:'running',exitCode:null,preset:req.preset,cwd,cols:req.cols,rows:req.rows,startedAt:new Date().toISOString(),pty,request,ring:new OutputRing(this.config.ringBytes??262144),retired:false,terminationAttempted:false,ctl:'idle',listeners:new Set(),actualPid:Number.isSafeInteger(actualPid)&&Number(actualPid)>0?Number(actualPid):0,nativeExit:false,exitDelivered:false}
      if(Number.isSafeInteger(pid)&&pid>0)s.actualPid=pid
      this.#sessions.set(id,s)
      // onExit is a connection method on native PTY objects, not a resource
      // returned at session startup. Keep its listener for the PTY's lifetime.
      pty.onData((chunk:string|Uint8Array)=>{
        if(s.retired||s.status!=='running')return
        const bytes=typeof chunk==='string'?Buffer.from(chunk,'utf8'):Buffer.from(chunk)
        s.ring.append(bytes)
        for(const f of s.listeners)f({type:'output',bytes})
      })
      const exitRegistration=pty.onExit(({exitCode}:{exitCode:number})=>{
        if(s.retired)return
        // Native teardown can begin before its shared promise is published.
        // The exit is still an observed event even while the control waits
        // for its promise or acknowledgement. Never let it become a success.
        if(!s.nativeExit){s.nativeExit=true;s.exitCode=exitCode??null}
        // Record the observed fact without a fresh exit notification while
        // a termination attempt owns the observation lifecycle.
        // An active termination owns notification until it settles. The
        // observed fact still is not permission to confirm release.
        if(s.termination)return
        s.status='exited'
        this.notifyExit(s)
      })
      if(typeof exitRegistration!=='object'||exitRegistration===null||typeof (exitRegistration as {dispose?:unknown}).dispose!=='function')return this.current(s)
      s.releaseConnection=()=>(exitRegistration as {dispose():void}).dispose()
      // An already-exited process is verified through releaseExited, never
      // discarded just because its first stream subscriber could not attach.
      if(s.nativeExit){s.ctl='cleaning';s.terminationAttempted=false}
      return this.current(s)
    }catch(e){
      const failed=this.#sessions.get(id)
      if(failed&&!failed.retired&&!failed.termination){failed.ctl='cleaning';failed.status='cleaning'}
      throw cleanupError('原生事件订阅失败，未能确认终端状态',e,id)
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
  private notifyExit(s:Session){
    if(s.exitDelivered||s.retired)return
    s.exitDelivered=true
    for(const listener of [...s.listeners])try{listener({type:'exit',exitCode:s.exitCode})}catch(error){console.error('原生终端退出通知失败',error)}
  }
  private notifyClosed(s:Session){
    for(const listener of [...s.listeners])try{listener({type:'closed',exitCode:s.exitCode})}catch(error){console.error('原生终端关闭通知失败',error)}
  }
  /** End observers without claiming an exit when a cleanup attempt is unconfirmed. */
  private notifyUnconfirmed(s:Session){
    for(const listener of [...s.listeners])try{listener({type:'unconfirmed',message:'未能确认原生终端已回收；请重试关闭或检查宿主进程'})}catch(error){console.error('原生终端清理失败通知失败',error)}
  }
  /** A cleanup acknowledgement ends every waiting observation even when no
   * native exit event supplied an exit code. Do not label this as an exit. */
  private retire(s:Session){
    if(!s.exitDelivered){
      if(s.nativeExit)this.notifyExit(s)
      if(!s.exitDelivered)this.notifyClosed(s)
    }
    s.retired=true;this.#uncertainRelease.delete(s);s.listeners.clear();s.terminationAttempted=false;s.ctl='exited';s.status='exited';this.#sessions.delete(s.id)
  }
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
  /** All explicit cleanup intents share one manager-owned operation. The fact
   * that a native exit was observed selects verification; it never starts a
   * second termination. A failed attempt can only be retried by verification. */
  async closeSession(id:string){return await this.cleanup(this.require(id),true)}
  /** Verify a reported normal exit or a termination whose acknowledgement is
   * unknown. This never invokes the kill path, including for a reused PID. */
  releaseExited(id:string):Promise<number|null>{
    try{return this.cleanup(this.require(id),false)}catch(error){return Promise.reject(error)}
  }
  private cleanup(s:Session,allowTerminate:boolean):Promise<number|null>{
    if(s.retired)return Promise.reject(cleanupError('该终端已确认回收'))
    if(s.termination)return s.termination
    if(s.nativeExit||s.terminationAttempted||this.#uncertainRelease.has(s))return this.verifyCleanup(s)
    if(!allowTerminate)return Promise.reject(cleanupError('尚未观察到原生退出，不能确认释放'))
    return this.terminateOwned(s)
  }
  private terminateOwned(s:Session):Promise<number|null>{
    s.terminationAttempted=true;s.ctl='cleaning';s.terminating=true;s.status='cleaning'
    let resolvePending!:(code:number|null)=>void,rejectPending!:(reason:unknown)=>void
    const pending=new Promise<number|null>((resolve,reject)=>{resolvePending=resolve;rejectPending=reject})
    // The initiator and all joiners share this outcome. Consume the alias to
    // avoid a second unhandled rejection when no caller joined directly.
    void pending.catch(()=>{})
    s.termination=pending
    void (async()=>{
      try{
        if(s.nativeExit)throw cleanupError('退出状态改变，已取消终止并等待显式核实回收')
        await this.adapter.terminate(s.pty,this.config.graceMs??1500)
        const code=s.exitCode
        this.retire(s)
        resolvePending(code)
      }catch(e){
        const failure=e instanceof TerminalCleanupError?e:cleanupError('未能确认原生进程退出',e)
        if(!this.#teardown.has(failure))this.#teardown.set(failure,{session:s,kind:'terminate'})
        s.ctl='cleaning';s.status='cleaning'
        // Deliver an exit observed during teardown once, even though cleanup
        // itself failed. The retained owner is still not released.
        if(s.nativeExit&&!s.exitDelivered){s.status='exited';this.notifyExit(s)}
        else if(!s.nativeExit)this.notifyUnconfirmed(s)
        rejectPending(failure)
      }finally{
        if(s.termination===pending)s.termination=undefined
        s.terminating=false
      }
    })()
    return pending
  }
  private verifyCleanup(s:Session):Promise<number|null>{
    s.terminating=true
    this.#uncertainRelease.delete(s)
    let resolvePending!:(code:number|null)=>void,rejectPending!:(reason:unknown)=>void
    const pending=new Promise<number|null>((resolve,reject)=>{resolvePending=resolve;rejectPending=reject})
    void pending.catch(()=>{})
    s.termination=pending
    void (async()=>{
      try{
        if(typeof this.config.releaseExited!=='function')throw cleanupError('未提供已退出终端的原生回收确认器')
        // This hook verifies/reclaims the original owned handle. It is not a
        // numerical PID lookup that repeats an unproven termination.
        await this.config.releaseExited(s.id,s.pid,s.pty)
        try{const cleanup=s.releaseConnection;if(cleanup){cleanup();s.releaseConnection=undefined}}catch(error){
          const failure=cleanupError('退出监听回收未确认',error)
          s.ctl='cleaning';s.status='cleaning';s.terminationAttempted=true
          this.#teardown.set(failure,{session:s,kind:'release-listener'})
          throw failure
        }
        const code=s.exitCode
        this.retire(s)
        resolvePending(code)
      }catch(error){
        const failure=error instanceof TerminalCleanupError&&this.#teardown.has(error)?error:cleanupError('尚未确认已退出终端的回收',error)
        if(!this.#teardown.has(failure))this.#teardown.set(failure,{session:s,kind:'native-exit'})
        this.#uncertainRelease.add(s)
        s.ctl='cleaning';s.status='cleaning'
        if(s.nativeExit&&!s.exitDelivered){s.status='exited';this.notifyExit(s)}
        else if(!s.nativeExit)this.notifyUnconfirmed(s)
        rejectPending(failure)
      }finally{
        if(s.termination===pending)s.termination=undefined
        s.terminating=false
      }
    })()
    return pending
  }
  async restartSession(id:string){const s=this.require(id);if(s.nativeExit)throw cleanupError('普通退出后使用 releaseExited 核实回收，不可绕过');if(s.status==='cleaning'||s.termination||this.#uncertainRelease.has(s))throw new Error('终端仍在清理');const req=s.request;await this.closeSession(id);return this.createSession(req)}
  async dispose(){
    const errors:unknown[]=[]
    const ids=[...this.#sessions.keys()]
    for(const id of ids){
      // Earlier cleanup can complete and retire a later row, or another
      // owner can already be cleaning it. Re-read the live map and join the
      // same manager-owned promise instead of failing on a stale snapshot.
      if(!this.#sessions.has(id))continue
      try{await this.closeSession(id)}catch(e){errors.push(e)}
    }
    if(errors.length)throw cleanupError('仍有未确认退出或清理中的原生进程',errors)
  }
}
