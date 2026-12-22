import {describe,expect,it} from 'vitest'
import {OutputRing} from '../src/ring.ts'
import {decodeInput,decodeResize,boundedOutput} from '../src/frames.ts'
import {encodeInput} from '../src/protocol.ts'
describe('native terminal byte foundation',()=>{

 it('behaves as a byte ring without text tampering',()=>{
  const r=new OutputRing(8);for(const value of ['中文'.repeat(10),'😀','H','I'])r.append(Buffer.from(value))
  expect(r.length).toBe(8);expect(r.snapshot().bytes.subarray(-2).toString()).toBe('HI')
  expect(r.snapshot().bytes.toString()).toBe(r.snapshot().bytes.toString('utf8'))
  const big=new OutputRing(1024);for(let i=0;i<4;i++)big.append(Buffer.from('中文'.repeat(20)));expect(big.length).toBe(480)
  big.append(Buffer.from('😀'));expect(big.snapshot().bytes.subarray(-4).toString()).toBe('😀');big.append(Buffer.from('HELLO'));expect(big.snapshot().bytes.subarray(-9).toString()).toBe('😀HELLO')
 })
 it('keeps an increasing sequence for empty output',()=>{const r=new OutputRing(8);expect(r.append(Buffer.alloc(0))).toBe(1);expect(r.length).toBe(0)})
 it('validates exact input bytes and resize ranges',()=>{
  const text='终端\n😀';expect(decodeInput(encodeInput(text).toString('base64')).toString()).toBe(text)
  expect(()=>decodeInput('AAAB')).toThrow()
  expect(()=>decodeResize({cols:'10',rows:3})).toThrow()
  expect(()=>decodeResize({cols:1,rows:3})).toThrow()
  expect(decodeResize({cols:120,rows:45})).toEqual({cols:120,rows:45})
 })
 it('encodes bounded binary output without inventing bytes',()=>{
  const bytes=Uint8Array.from([0,1,128,255]);expect(Buffer.from(boundedOutput(bytes),'base64').equals(bytes)).toBe(true)
  expect(()=>boundedOutput(new Uint8Array(5),4)).toThrow()
 })
})
