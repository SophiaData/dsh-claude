import {describe,expect,it} from 'vitest'
import {EventEmitter} from 'node:events'
import {nativePtyAdapter} from '../src/session-lifecycle.ts'
import {NativeTerminalManager as Manager} from '../src/terminal-manager.ts'
const req={preset:'codex' as const,cwd:process.cwd(),cols:80,rows:24}
describe('native exit subscription lifespan',()=>{
 it('retains captured handlers after cleanup scope closes and reports a later server withdrawal event as an exit',async()=>{
  const emitter=new EventEmitter();const live=(f:any)=>{emitter.on('data',f);return {dispose(){emitter.off('data',f)}}};const captured=(f:any)=>{emitter.on('exit',f);return {dispose(){emitter.off('exit',f)}}}
  const pty={pid:3311,kill(){},write(){},resize(){},onData:live,onExit:captured,onError:f=>{emitter.on('error',f);return {dispose(){emitter.off('error',f)}}},terminate:async()=>{}}
  const m=new Manager(nativePtyAdapter({spawn(){return pty}},'win32'),{env:{PATH:process.env.PATH??''},codexPath:process.execPath,graceMs:100})
  const row=await m.createSession(req)
  // A native failure while starting an attempt must undo only the temporary error subscription.
  await expect(m.closeSession(row.id)).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'})
  expect(emitter.listenerCount('error')).toBe(0)
  expect(emitter.listenerCount('exit')).toBeGreaterThanOrEqual(1)
  emitter.emit('exit',{exitCode:7});expect(m.getSession(row.id)).toMatchObject({status:'exited',exitCode:7});expect(m.hasCleanupFailure()).toBe(true)
 })
 it('does not treat an already fired native exit as clear to remove cleanup state after later cleanup failure',async()=>{
  const emitter=new EventEmitter() as any;const pty={pid:3322,onData(f:any){emitter.on('data',f)},onExit(f:any){emitter.on('exit',f)},kill(){},write(){},resize(){}}
  const m=new Manager({spawn(){return pty},async terminate(){throw Error('不能确认OS退出')}},{env:{PATH:process.env.PATH??''},codexPath:process.execPath})
  const id=(await m.createSession(req)).id;emitter.emit('exit',{exitCode:8});expect(m.getSession(id)).toMatchObject({status:'exited',exitCode:8});await expect(m.closeSession(id)).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'});emitter.emit('exit',{exitCode:9});expect(m.getSession(id)?.status).toBe('exited');expect(m.hasCleanupFailure()).toBe(true);expect(emitter.listenerCount('exit')).toBeGreaterThanOrEqual(1)
 })
})
