import {describe,expect,it} from 'vitest'
import {EventEmitter} from 'node:events'
import {nativePtyAdapter} from '../src/session-lifecycle.ts'
describe('termination feedback ordering',()=>{
 it('keeps a synchronous error when the termination callback returns a promise',async()=>{
  const e=new EventEmitter();let completed=false
  const p:any={pid:991,terminate(){e.emit('error',Error('原生终止失败'));return Promise.resolve()},onExit(f:any){e.on('exit',f)},onError(f:any){e.on('error',f);return{dispose(){e.off('error',f)}}}}
  await expect(nativePtyAdapter({spawn(){return p}},'win32').terminate(p,900).catch(error=>error as Error)).resolves.toMatchObject({message:'原生终止确认失败：原生终止事件报告错误'});completed=true
  expect(completed).toBe(true)
  expect(e.listenerCount('error')).toBe(0)
 })
})
