import {expect,it} from 'vitest'
import {EventEmitter} from 'node:events'
import {NativeTerminalManager as Manager} from '../src/terminal-manager.ts'
const request={preset:'codex' as const,cwd:process.cwd(),cols:80,rows:24}
function create(terminate:()=>Promise<void>){
 const pty=new EventEmitter(),calls:number[]=[]
 const adapter={spawn(){return Object.assign(pty,{pid:0,process:{pid:0},write(){},resize(){},kill(){},onData(f:()=>void){pty.on('data',f);return pty},onExit(f:()=>void){pty.on('exit',f);return {dispose(){pty.off('exit',f)}}}})},terminate:async()=>{calls.push(1);await terminate()}}
 const m=new Manager(adapter,{env:{PATH:process.env.PATH??''},codexPath:process.execPath})
 return {m,pty,calls}
}
const unconfirmed={code:'TERMINAL_CLEANUP_UNCONFIRMED'}
it('exit by native callback requires confirming cleanup',async()=>{
 const {m,pty,calls}=create(()=>Promise.resolve());const {id}=await m.createSession(request);pty.emit('exit',{exitCode:7});await expect(m.closeSession(id)).rejects.toMatchObject(unconfirmed);expect(calls).toEqual([]);expect(m.getSession(id)).toMatchObject({status:'exited',exitCode:7});await expect(m.dispose()).rejects.toMatchObject(unconfirmed)
})
it('exit fact during a shared attempt does not leak into successful cleanup acknowledgement or destroy its waiters',async()=>{
 let resolve!:()=>void
 const {m,pty,calls}=create(()=>new Promise(r=>{resolve=r}));const {id}=await m.createSession(request);const a=m.closeSession(id),b=m.closeSession(id);await expect.poll(()=>calls.length).toBe(1);pty.emit('exit',{exitCode:4});expect(m.getSession(id)).toMatchObject({status:'exited',exitCode:4});expect(m.hasCleanupFailure()).toBe(true);resolve();await expect(Promise.all([a,b])).resolves.toEqual([undefined,undefined]);expect(m.getSession(id)).toBeUndefined()
})
it('native onExit does not overwrite a rejected attempt as clean',async()=>{
 let reject!:()=>void
 const {m,pty,calls}=create(()=>new Promise((_,j)=>{reject=j}));const {id}=await m.createSession(request);const a=m.closeSession(id);await expect.poll(()=>calls.length).toBe(1);pty.emit('exit',{exitCode:5});expect(m.getSession(id)).toMatchObject({status:'exited',exitCode:5});reject();await expect(a).rejects.toMatchObject(unconfirmed);expect(m.getSession(id)).toMatchObject({status:'exited',exitCode:5});expect(m.hasCleanupFailure()).toBe(true);expect(calls).toEqual([1]);await expect(m.dispose()).rejects.toMatchObject(unconfirmed)
})
