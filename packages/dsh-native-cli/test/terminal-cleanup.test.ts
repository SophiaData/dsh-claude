import {describe,expect,it} from 'vitest'
import {EventEmitter} from 'node:events'
import {NativeTerminalManager,type PtyAdapter} from '../src/terminal-manager.ts'
const request={preset:'codex' as const,cwd:process.cwd(),cols:80,rows:24}
function create(terminate:PtyAdapter['terminate']){
 let calls=0
 const pty=new EventEmitter()
 const adapter:PtyAdapter={spawn:()=>Object.assign(pty,{pid:0,process:{pid:0},write(){},resize(){},kill(){},onData:()=>pty,onExit:()=>pty}),terminate:async()=>{calls++;await terminate(pty)}}
 const m=new NativeTerminalManager(adapter,{graceMs:300,env:{PATH:process.env.PATH??''},preset:{codex:{name:'Codex',command:process.execPath,configKey:'DSH_NATIVE_CLI_CODEX_BIN',args:[]}}})
 return {m,pty,count:()=>calls}
}
describe('native terminal cleanup confirmation (in-memory adapter only)',()=>{
 it('shares an in-flight termination and blocks restart until it is confirmed',async()=>{
  let release!:()=>void
  const {m,count}=create(()=>new Promise(resolve=>{release=resolve}))
  try{
   const s=await m.createSession(request),a=m.closeSession(s.id)
   expect(count()).toBe(1)
   const b=m.closeSession(s.id)
   await expect(m.restartSession(s.id)).rejects.toThrow(/清理/)
   release()
   await expect(Promise.all([a,b])).resolves.toEqual([undefined,undefined])
   expect(m.getSession(s.id)).toBeUndefined()
   expect(count()).toBe(1)
  }finally{await m.dispose()}
 })
 it('propagates a failed termination to a waiter for the same attempt',async()=>{
  let release!:()=>void
  const {m,count}=create(async()=>{await new Promise<void>((_,reject)=>{release=()=>reject(new Error('adapter has no exit proof'))})})
  const s=await m.createSession(request)
  const a=m.closeSession(s.id)
  await expect.poll(count).toBe(1)
  const b=m.closeSession(s.id)
  release()
  const outcomes=await Promise.all([a,b].map(p=>p.then(()=>null,e=>e)))
  expect(outcomes.map(e=>e?.code)).toEqual(['TERMINAL_CLEANUP_UNCONFIRMED','TERMINAL_CLEANUP_UNCONFIRMED'])
  expect(m.getSession(s.id)?.status).toBe('cleaning')
  expect(m.hasCleanupFailure()).toBe(true)
  expect(count()).toBe(1)
  await expect(m.dispose()).rejects.toThrow(/清理/)
 })
 it('negative termination cannot masquerade as successful cleanup',async()=>{
  const {m,count}=create(async()=>{throw new Error('adapter has no exit proof')})
  const s=await m.createSession(request)
  await expect(m.closeSession(s.id)).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'})
  expect(m.getSession(s.id)?.status).toBe('cleaning')
  expect(m.hasCleanupFailure()).toBe(true)
  expect(count()).toBe(1)
  await expect(m.dispose()).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'})
  expect(count()).toBe(1)
 })
 it('a subsequent close retries instead of returning a previously rejected result',async()=>{
  let release!:()=>void
  const {m,count}=create(async()=>{await new Promise<void>((_,reject)=>{release=()=>reject(new Error('no exit proof'))})})
  const s=await m.createSession(request)
  const a=m.closeSession(s.id)
  await expect.poll(count).toBe(1)
  release()
  await expect(a).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'})
  const b=m.closeSession(s.id)
  await expect.poll(count).toBe(2)
  release()
  await expect(b).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'})
  expect(m.getSession(s.id)?.status).toBe('cleaning')
  await expect(m.dispose()).rejects.toThrow(/清理/)
  expect(count()).toBe(2)
 })
 it('native exit is a separate fact from a successful cleanup acknowledgement',async()=>{
  const {m,pty,count}=create(async()=>{throw new Error('exit not yet confirmed by adapter')})
  const s=await m.createSession(request)
  await expect(m.closeSession(s.id)).rejects.toThrow(/未能确认/)
  pty.emit('exit',{exitCode:0})
  expect(m.getSession(s.id)?.status).toBe('cleaning')
  expect(m.hasCleanupFailure()).toBe(true)
  expect(count()).toBe(1)
  await expect(m.dispose()).rejects.toThrow(/清理/)
 })
})
