/**
 * Bounded terminal bytes. Do not decode and re-encode PTY frames: this can
 * corrupt a multi-byte character split between frames or on ring eviction.
 * The byte ring is lossless within capacity; a consumer can drop its oldest
 * partial UTF-8 sequence when rendering a retained snapshot.
 */
export class OutputRing {
  readonly capacity:number
  #bytes=Buffer.alloc(0)
  #sequence=0
  constructor(capacity:number){if(!Number.isSafeInteger(capacity)||capacity<1)throw new RangeError('Ring size must be positive');this.capacity=capacity}
  get length(){return this.#bytes.length}
  get sequence(){return this.#sequence}
  append(input:Uint8Array):number{
    this.#sequence+=1
    const next=Buffer.concat([this.#bytes,Buffer.from(input)])
    const start=Math.max(0,next.length-this.capacity)
    // Keep the exact bytes. Skipped bytes at the start of the snapshot are
    // the oldest bytes, not necessarily a complete terminal sequence.
    this.#bytes=Buffer.from(next.subarray(start))
    return this.#sequence
  }
  snapshot(){return {sequence:this.#sequence,bytes:Buffer.from(this.#bytes)}}
}
