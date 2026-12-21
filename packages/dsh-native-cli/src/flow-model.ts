/** A bounded, independent PTY-session model with logical owners. It does not
 * attach a Chat provider, run DSH tools, or interpret CLI's output as chat.
 */
import {OutputRing} from './ring.ts'
import type {TerminalEvent,TerminalProcess} from './terminal.ts'

export interface Session {id:string;preset:'claude'|'codex'|'agy';cwd:string;cols:number;rows:number;state:'running'|'exited'|'closed';pid?:number;exitCode?:number|null;signal?:string|null;adapter:TerminalProcess;ring:OutputRing}
export interface SpawnRequest {preset:Session['preset'];cwd:string;cols:number;rows:number}
export interface TerminalAdapter {spawn(request:SpawnRequest):TerminalProcess|Promise<TerminalProcess>}

/** SessionManager has no dependency on DSH's Agent/Session registry. */
export class SessionManager {
 readonly #sessions=new Map<string,Session>();readonly #listeners=new Set<(id:string,e:TerminalEvent)=>void>()
 #count=0
 constructor(readonly adapter:TerminalAdapter,readonly capacity=262144){if(!Number.isSafeInteger(capacity)||capacity<1)throw new RangeError('ring capacity must be positive')}
 inspect(id:string){const s=this.#sessions.get(id);return s?{id:s.id,preset:s.preset,cwd:s.cwd,cols:s.cols,rows:s.rows,status:s.state,pid:s.pid,exitCode:s.exitCode??null,signal:s.signal??null,attached:0,startedAt:''}:undefined}
 listSessions(){return [...this.#sessions.values()].map(s=>this.inspect(s.id)!)}
 replay(id:string){const s=this.#sessions.get(id);if(!s)throw new Error('terminal session not found');return s.ring.snapshot()}
 async createSession(req:SpawnRequest){
  if(!['claude','codex','agy'].includes(req.preset))throw new Error('unknown CLI preset')
  if(![req.cols,req.rows].every(Number.isInteger)||req.cols<2||req.cols>1000||req.rows<1||req.rows>500)throw new RangeError('invalid PTY dimensions')
  if([...this.#sessions.values()].length>=12)throw new Error('too many terminal sessions')
  const adapter=await this.adapter.spawn({...req})
  const id='pty-'+(++this.#count)
  const s:Session={id,preset:req.preset,cwd:req.cwd,cols:req.cols,rows:req.rows,state:'running',pid:adapter.pid||undefined,exitCode:null,adapter,ring:new OutputRing(this.capacity)}
  this.#sessions.set(id,s);return this.inspect(id)!
 }
 write(id:string,bytes:Uint8Array){const s=this.running(id);if(bytes.length>262144)throw new RangeError('input too large');s.adapter.write(id,bytes);this.emit(s.id,{kind:'output',bytes})}
 resize(id:string,cols:number,rows:number){const s=this.running(id);if(![cols,rows].every(Number.isInteger)||cols<2||cols>1000||rows<1||rows>500)throw new RangeError('invalid PTY dimensions');s.adapter.resize(id,cols,rows);s.cols=cols;s.rows=rows}
 private emit(id:string,event:Omit<TerminalEvent,'id'>){const s=this.#sessions.get(id);if(!s)return;const e={id,...event};if(e.kind==='output'&&e.bytes){s.ring.append(e.bytes)}if(e.kind==='exit'&&s.state==='running'){s.state='exited';s.exitCode=e.exitCode??null;s.signal=e.signal??null}for(const f of this.#listeners)f(id,e)}
 output(id:string,bytes:Uint8Array){const s=this.#sessions.get(id);if(s?.state==='running')this.emit(id,{kind:'output',bytes:Buffer.from(bytes)})}
 exit(id:string,code:number|null){const s=this.#sessions.get(id);if(s?.state==='running')this.emit(id,{kind:'exit',exitCode:code})}
 subscribe(id:string,on:(event:TerminalEvent)=>void){if(!this.#sessions.has(id))throw new Error('terminal session not found');const callback=(sid:string,e:TerminalEvent)=>{if(sid===id)on(e)};this.#listeners.add(callback);return()=>{this.#listeners.delete(callback)}}
 private running(id:string){const s=this.#sessions.get(id);if(!s||s.state!=='running')throw new Error('terminal is not running');return s}
 async closeSession(id:string){const s=this.#sessions.get(id);if(!s)throw new Error('terminal session not found');try{await s.adapter.terminate(id);this.exit(id,0)}finally{this.#sessions.delete(id);this.emit(id,{kind:'closed'})}}
 async dispose(){await Promise.all([...this.#sessions.keys()].map(id=>this.closeSession(id)))}
}
