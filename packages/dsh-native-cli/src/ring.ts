/** Stores bounded terminal bytes without imposing text decoding on the PTY. */
export class OutputRing {
  readonly capacity:number
  #bytes=Buffer.alloc(0)
  #sequence=0
  constructor(capacity:number){if(!Number.isSafeInteger(capacity)||capacity<1)throw new RangeError('Ring size must be positive');this.capacity=capacity}
  get length(){return this.#bytes.length}
  get sequence(){return this.#sequence}
  append(input:Uint8Array):number{
    this.#sequence+=1
    if(input.length>=this.capacity){this.#bytes=Buffer.from(input.subarray(input.length-this.capacity));return this.#sequence}
    const next=this.#bytes.length+input.length
    const bytes=Buffer.alloc(Math.min(this.capacity,next))
    if(this.#bytes.length+input.length<=this.capacity){bytes.set(this.#bytes);bytes.set(input,this.#bytes.length)}
    else {const previousKept=Math.min(this.capacity-input.length,this.#bytes.length);bytes.set(this.#bytes.subarray(this.#bytes.length-previousKept),0);bytes.set(input,previousKept)}
    this.#bytes=bytes
    return this.#sequence
  }
  snapshot(){return {sequence:this.#sequence,bytes:Buffer.from(this.#bytes)}}
}
