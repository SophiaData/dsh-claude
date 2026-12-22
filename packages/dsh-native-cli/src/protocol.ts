/** Wire protocol for native terminal control; no loopback listener or credential storage. */
export const MAX_CONTROL = 262144
export function binary(bytes:Uint8Array):string {return Buffer.from(bytes).toString('base64')}
export function unBinary(data:unknown, limit:number):Buffer {
  if (typeof data!=='string' || data.length>Math.ceil(limit/3)*4) throw new Error('终端数据无效或超过上限')
  const b=Buffer.from(data,'base64');if(b.length>limit)throw new Error('终端数据超过上限');return b
}
export type Control = {op:1|5;bytes:Buffer}|{op:2;cols:number;rows:number}
export function decodeControl(bytes:Uint8Array):Control {
  const b=Buffer.from(bytes);if (!b.length)throw new Error('空控制帧')
  if(b[0]===1||b[0]===5)return{op:b[0],bytes:b.subarray(1)}
  if(b[0]===2&&b.length===5)return{op:2,cols:b.readUInt16BE(1),rows:b.readUInt16BE(3)}
  throw new Error('未知或损坏的终端控制帧')
}
export function encodeInput(data:string,raw=false):Buffer {return Buffer.concat([Buffer.from([raw?5:1]),Buffer.from(data,'utf8')])}
export function encodeResize(cols:number,rows:number):Buffer {const b=Buffer.alloc(5);b[0]=2;b.writeUInt16BE(cols,1);b.writeUInt16BE(rows,3);return b}
export function toFrame(message:any):{type:string;bytes?:Buffer}|undefined {
  if(message?.type==='changed')return {type:'changed'}
  if(message?.type==='exit')return {type:'exit'}
  if(message?.type!=='data')return
  const b=unBinary(message.data,MAX_CONTROL+1)
  if(b[0]===5)return {type:'snapshot',bytes:b.subarray(1)}
  if(b[0]===4)return {type:'exit'}
  if(b[0]===1||b[0]===2||b[0]===3||b[0]>=8)return {type:'output',bytes:b}
  throw new Error('未知输出帧')
}
export function normalizeTerminalPath(path:string,kind:'control'|'attach'):boolean {
  return kind==='control'?path==='control':path==='attach'
}
export interface TerminalClient {call(method:string,...args:unknown[]):Promise<any>;attach(id:string,signal:AbortSignal,commands:(cmd:string[])=>Promise<void>,receive:(frame:any)=>void):Promise<void>;close():Promise<void>}
/** Each command is an official DSH route; the browser never sees credentials. */
export function dshClient(connection:{fetch(req:Request):Promise<Response>}, origin:string):TerminalClient {
  const req=(endpoint:string,method:string,args:Record<string,unknown>)=>new Request(`${origin}/api/${endpoint}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,args})})
  return {
    async call(method,...args){
      const res=await connection.fetch(req('dsh-native-control','invoke',{method,args}))
      const json=await res.json() as any;if(!res.ok||json.ok===false)throw new Error(json?.error?.message??json?.message??`终端 RPC 失败 (${res.status})`)
      return json.value??json.result
    },
    async attach(id,signal,commands,receive){
      const response=await connection.fetch(req('dsh-native-control','attach',{id,signal:commands}))
      // Host methods return an official Remote stream; the connection owns multiplexing.
      if(!response.ok)throw new Error(`终端连接失败 (${response.status})`)
      const stream=response as unknown as AsyncIterable<{type:string;data?:string}>
      for await(const f of stream){if(signal.aborted)break;const frame=toFrame(f);if(frame)receive(frame)}
    },
    async close(){ /* Gateway owns remote stream disposal. */ },
  }
}
