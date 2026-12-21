/** Browser transport uses DSH's already-authenticated socket factory. */
import type { SocketLike } from './socket.ts'
interface R{type:string;reply?:string;name?:string;session?:any;sessions?:any[];probes?:any[];id?:string;data?:string;error?:string;status?:string;exitCode?:number|null}
interface NativeInput {id?:string;data?:string;cols?:number;rows?:number;name?:string;preset?:string;cwd?:string}
const newId=()=>globalThis.crypto.randomUUID()
export class NativeClient {
 readonly #ws:SocketLike
 readonly #pending=new Map<string,(r:R)=>void>()
 readonly #active=new Map<string,R[]>();#listeners=new Set<()=>void>()
 constructor(connection:{openWebSocket(path:string):SocketLike}){
  const ws=this.#ws=connection.openWebSocket('/api/dsh-native-cli/control')
  const onMessage=(event:any)=>{
   let r:R;try{r=JSON.parse(String(event.data))}catch{return}
    if (r.reply) { const done = this.#pending.get(r.reply); if (done) { this.#pending.delete(r.reply); done(r); return } }
   if(r.id){const events=this.#active.get(r.id);if(!events||r.type==='ack')return;if(r.type==='replay')events.splice(0,events.length);events.push(r);for(const f of this.#listeners)f()}
  }
  ws.addEventListener('message',onMessage)
  ws.addEventListener('close',()=>{for(const [key,pending] of this.#pending)pending({type:'error',reply:key,error:'DSH 连接断开，请刷新或重新打开终端'});this.#pending.clear();for(const f of this.#listeners)f()});ws.addEventListener('error',()=>{})
 }
 private request(m:any,reply:string){return new Promise<R>((resolve,reject)=>{const timer=setTimeout(()=>{this.#pending.delete(reply);reject(new Error('终端请求超时'))},15000);this.#pending.set(reply,m=>{clearTimeout(timer);if(m.error)reject(new Error(m.error));else resolve(m)});try{this.send({...m,reply})}catch(e){clearTimeout(timer);this.#pending.delete(reply);reject(e)}})}
 private send(m:any){this.#ws.send(JSON.stringify(m))}
 private writeFrame(data:string){const b=new TextEncoder().encode(data);if(b.length>262144)throw new Error('输入过长');const first=b[0]<128?1:(b[0]<224?2:(b[0]<240?3:4));if(!(b[0]>=128&&b.length===1)&&(b.length===0||b.length<first))throw new Error('输入 UTF8 帧不完整');return btoa((b.length-1).toString(16).padStart(8,'0')+String.fromCharCode(1,...b))}
 async call(method:string,input:NativeInput):Promise<any>{
  const reply=newId()
  switch(method){
   case 'snapshot':return (await this.request({type:'list'},reply)).sessions
   case 'probes':return (await this.request({type:'probe'},reply)).probes
   case 'create':return (await this.request({type:'create',session:input},reply)).session
   case 'restart':return (await this.request({type:'restart',id:input.id},reply)).session
   case 'rename':return (await this.request({type:'rename',id:input.id,name:input.name},reply)).name
   case 'write':return (await this.request({...input,type:method,data:this.writeFrame(input.data??'')},reply)).type
   case 'resize':return (await this.request({...input,type:'width'},reply)).type
   case 'close':return (await this.request({...input,type:method},reply)).type
   case 'openFolder':return (await this.request({...input,type:'folder'},reply)).data
   case 'gitDiff':return (await this.request({...input,type:'diff'},reply)).data
   default:throw new Error('不支持的终端操作')
  }
 }
 async attach(id:string,signal:AbortSignal,commands:AsyncIterable<string>,receive:(r:R)=>void):Promise<void>{
  if(signal.aborted||this.#ws.readyState!==1)return
  const events:R[]=[],hook=()=>{for(const x of events.splice(0))receive(x);if(events.some(x=>x.type==='exit'))return}
  this.#active.set(id,events);this.#listeners.add(hook)
  const stopEvent=()=>{if(this.#active.get(id)===events){this.#active.delete(id);for(const f of this.#listeners)f();if(this.#ws.readyState===1)this.send({type:'detach',id,reply:newId()})}}
  signal.addEventListener('abort',stopEvent,{once:true})
  try{await this.request({type:'attach',id},newId()+'-attach');hook();if(signal.aborted)stopEvent()
   for await(const data of commands){if(signal.aborted||this.#ws.readyState!==1||!this.#active.has(id))break;await this.request({type:'command',id,data},newId())}
  }finally{signal.removeEventListener('abort',stopEvent);this.#listeners.delete(hook);stopEvent()}
 }
 close(){this.#active.clear();for(const f of this.#listeners)f();this.#listeners.clear();this.#pending.clear();if(this.#ws.readyState<=1)this.#ws.close()}
}
