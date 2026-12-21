import {describe,expect,it} from 'vitest'
import {EventEmitter} from 'node:events'
import {nativePtyAdapter} from '../src/session-lifecycle.ts'
const fake=()=>{const e=new EventEmitter(),pty:any={pid:123,kill(){},terminate:()=>{},onExit(f:()=>void){e.on('exit',f);return {dispose(){e.off('exit',f)}}},onError(f:()=>void){e.on('error',f);return {dispose(){e.off('error',f)}}}};return {e,pty}}
describe('Windows cleanup completion with native fail notifications',()=>{
 it('ends with an explicit native failure even while teardown rejects',async()=>{const {e,pty}=fake();pty.terminate=()=>{e.emit('error',Error('native rejected'));return new Promise(()=>{})};let started=Date.now();try{await nativePtyAdapter({spawn(){return pty}},'win32').terminate(pty,5000)}catch(error){expect((error as Error).message).toContain('原生终止事件报告错误');expect(Date.now()-started).toBeLessThan(2000)}expect(e.listenerCount('exit')).toBeGreaterThanOrEqual(1);expect(e.listenerCount('error')).toBe(0)})
 it('does not use missing teardown feedback as an OS cleanup success',async()=>{const {e,pty}=fake();pty.terminate=()=>new Promise(()=>{});await expect(nativePtyAdapter({spawn(){return pty}},'win32').terminate(pty,20)).rejects.toThrow('超时');expect(e.listenerCount('exit')).toBeGreaterThanOrEqual(1);expect(e.listenerCount('error')).toBe(0)})
 it('does not interpret resolved termination promise alone as an exit; waiter gets bounded timeout',async()=>{const {e,pty}=fake();pty.terminate=()=>Promise.resolve();await expect(nativePtyAdapter({spawn(){return pty}},'win32').terminate(pty,25)).rejects.toThrow('超时');expect(e.listenerCount('exit')>=1&&e.listenerCount('error')===0).toBe(true)})
})
