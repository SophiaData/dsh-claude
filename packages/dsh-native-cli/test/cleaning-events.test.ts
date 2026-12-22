import {describe,expect,it,vi} from 'vitest'
import {EventEmitter} from 'node:events'
import {NativeTerminalManager as Manager} from '../src/terminal-manager.ts'
const req={preset:'codex' as const,cwd:process.cwd(),cols:80,rows:24}
function make(){
 const emitter=new EventEmitter();let start:any
 const lock=new Promise<void>((_,reject)=>{start=reject})
 const pty={pid:4010,kill(){},write(){},resize(){},onData(f:any){emitter.on('data',f)},onExit(f:any){emitter.on('exit',f)}}
 const m=new Manager({spawn(){return pty},async terminate(){await lock}},{env:{PATH:process.env.PATH??''},codexPath:process.execPath,graceMs:100})
 return {m,emitter,reject:()=>start(Error('not confirmed'))}
}
describe('native negative events during a cleanup acknowledgement',()=>{
 it('retains cleanup evidence without sending a fresh exit event or accepting additional input',async()=>{
  const {m,emitter,reject}=make(),row=await m.createSession(req),output=vi.fn(),exit=vi.fn();const unsub=m.subscribe(row.id,e=>e.type==='exit'?exit(e.exitCode):output(e.bytes));const close=m.closeSession(row.id)
  await Promise.resolve();expect(m.getSession(row.id)?.status).toBe('cleaning')
  let writeError='';try{m.write(row.id,Buffer.from('X'))}catch(e){writeError=(e as Error).message}
  emitter.emit('data','out-of-band stdout');emitter.emit('exit',{exitCode:12});const during={output:output.mock.calls.length,exit:exit.mock.calls.length,exitFact:m.getSession(row.id)?.exitCode};reject();await expect(close).rejects.toMatchObject({code:'TERMINAL_CLEANUP_UNCONFIRMED'});unsub()
  expect(during).toEqual({output:0,exit:0,exitFact:12});expect(writeError).toBe('终端正在清理');expect(m.getSession(row.id)?.exitCode).toBe(12);expect(m.hasCleanupFailure()).toBe(true)
 })
})
