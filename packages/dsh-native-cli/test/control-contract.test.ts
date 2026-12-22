import {describe,expect,it,vi} from 'vitest'
import {EventEmitter} from 'node:events'
import {NativeTerminalManager} from '../src/terminal-manager.ts'
import {nativePtyAdapter} from '../src/session-lifecycle.ts'

const req={preset:'codex' as const,cwd:process.cwd(),cols:80,rows:24}
function root(){
 const pty=new EventEmitter();let clean=false
 Object.assign(pty,{pid:1234,terminate:()=>new Promise<void>(()=>{}),write(){},resize(){},kill(){},onData(f){pty.on('data',f);return pty},onExit(f){pty.on('exit',f);return {dispose(){pty.off('exit',f)}}},onError(f){pty.on('error',f);return{dispose(){pty.off('error',f)}}}})
 const adapter=nativePtyAdapter({spawn(){return Object.assign(pty,{process:{pid:0}})}},'win32')
 const m=new NativeTerminalManager(adapter,{env:{PATH:process.env.PATH??''},codexPath:process.execPath})
 return {pty,m}
}
describe('native PTY control and output contracts (synthetic emitter)',()=>{
 it('does not fabricate an output event or ring replay for keyboard input',async()=>{
  const {pty,m}=root(),row=await m.createSession(req)
  const received=vi.fn();const unsubscribe=m.subscribe(row.id,received);m.write(row.id,Buffer.from('a'));m.write(row.id,Buffer.alloc(0))
  expect(received).not.toHaveBeenCalled();expect(m.replay(row.id).bytes).toEqual(Buffer.alloc(0));unsubscribe();await m.dispose().catch(()=>{})
 })
 it('only acknowledged control is bounded, never a successful residue-free exit',async()=>{
  const {pty,m}=root(),row=await m.createSession(req);await expect(m.closeSession(row.id)).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'});expect(m.getSession(row.id)?.status).toBe('cleaning');await expect(m.dispose()).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'})
 })
 it('does not wait the complete grace after negative control',async()=>{vi.useFakeTimers();try{const p=new EventEmitter() as any;p.pid=1234;p.onError=f=>{p.on('error',f);return {dispose(){p.off('error',f)}}};p.onExit=f=>{p.on('exit',f);return {dispose(){p.off('exit',f)}}};p.terminate=()=>{p.emit('error',Error('denied'))};await expect(nativePtyAdapter({spawn(){return p}},'win32').terminate(p,5000)).rejects.toThrow('报告错误');expect(p.listenerCount('exit')).toBeGreaterThanOrEqual(1);expect(p.listenerCount('error')).toBe(0)}finally{vi.useRealTimers()}})
 it('does not confirm a later async veto merely because initiate returned',async()=>{const p=new EventEmitter() as any;p.pid=1234;p.onExit=f=>{p.on('exit',f);return{dispose(){p.off('exit',f)}}};p.onError=f=>{p.on('error',f);return{dispose(){p.off('error',f)}}};p.terminate=()=>new Promise<void>((_,reject)=>setTimeout(()=>reject(Error('denied')),10));await expect(nativePtyAdapter({spawn(){return p}},'win32').terminate(p,500)).rejects.toThrow('denied');expect(p.listenerCount('error')).toBe(0);expect(p.listenerCount('exit')).toBeGreaterThanOrEqual(1)})
  it('exits observed normally are not reclaimed without a verified control',async()=>{const {pty,m}=root(),row=await m.createSession(req);pty.emit('exit',{exitCode:19});expect(m.getSession(row.id)?.exitCode).toBe(19);await expect(m.closeSession(row.id)).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'});expect(m.getSession(row.id)?.status).toBe('exited');await expect(m.dispose()).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'});expect(m.getSession(row.id)?.exitCode).toBe(19)})
 it('rejects unknown PID and missing control without touching a caller-supplied kill',async()=>{const {pty,m}=root();await m.createSession(req);const noPid={...pty,pid:0};await expect(m.adapter.terminate(noPid,25)).rejects.toThrow('PID');const noControl={...pty,terminate:undefined};await expect(m.adapter.terminate(noControl,25)).rejects.toThrow('终止控制')})
})
