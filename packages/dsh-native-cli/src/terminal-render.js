/** Compute the incremental write for a read-only xterm.js screen. Raw string
 *  slices are fed to the emulator, never evaluated or inserted as HTML. */
export function terminalOutputDelta(previous, next) {
  if (typeof next !== 'string' || next.length === 0) {
    return { reset: typeof previous === 'string' && previous.length > 0, write: '' }
  }
  if (typeof previous === 'string' && next.startsWith(previous)) {
    return { reset: false, write: next.slice(previous.length) }
  }
  return { reset: typeof previous === 'string' && previous.length > 0, write: next }
}
