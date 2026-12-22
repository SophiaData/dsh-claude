/** Wire-byte validation for the foundation; no native Desktop UI is included. */
import { decodeControl, unBinary } from './protocol.ts'
export function decodeInput(data:unknown):Buffer {
  const bytes=unBinary(data,262153)
  const c=decodeControl(bytes)
  if(c.op!==1&&c.op!==5)throw new Error('Expected input, not terminal control')
  return c.bytes
}
export function decodeResize(input:{cols:unknown;rows:unknown}):{cols:number;rows:number} {
  const cols=Number(input.cols),rows=Number(input.rows)
  if(!Number.isInteger(cols)||!Number.isInteger(rows)||cols<2||cols>1000||rows<1||rows>500||typeof input.cols!=='number'||typeof input.rows!=='number')throw new RangeError('Invalid terminal dimensions')
  return {cols,rows}
}
export function boundedOutput(bytes:Uint8Array,limit=262144):string {
  if(bytes.length>limit)throw new RangeError('Output exceeds bound')
  return Buffer.from(bytes).toString('base64')
}
