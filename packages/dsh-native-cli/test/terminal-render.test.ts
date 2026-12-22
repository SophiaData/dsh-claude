import { describe, expect, it, vi } from 'vitest'
import { nativePanelState } from '../src/panel-core.js'

const row = {
  id: 'terminal-a', status: 'running', exitCode: null, cols: 100, rows: 28,
  preset: 'claude', cwd: 'C:\\work', pid: 4100, startedAt: '2026-12-22T00:00:00.000Z', sessionId: 'session-a',
}
const bytes = (text: string) => Buffer.from(text, 'utf8').toString('base64')

async function attached() {
  let onItem!: (item: unknown) => boolean
  const transport = {
    list: vi.fn(async (): Promise<any[]> => []), launch: vi.fn(async () => ({ sessionId: 'session-a', terminal: { ...row } })),
    input: vi.fn(async () => undefined), resize: vi.fn(async () => undefined), close: vi.fn(async () => ({ exitCode: 0 })),
    stream: vi.fn((_request: unknown, listener: typeof onItem) => { onItem = listener; return vi.fn() }),
  }
  const panel = nativePanelState({ transport, sessionId: 'session-a' })
  await panel.launch('claude')
  expect(onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })).toBe(false)
  return { panel, transport, onItem }
}

describe('read-only screen replay channel', () => {
  it('keeps incremental offsets past the bounded legacy transcript and only reports a gap outside the replay window', async () => {
    const { panel, onItem } = await attached()
    try {
      const first = 'x'.repeat(262144)
      expect(onItem({ type: 'chunk', id: 'terminal-a', b64: bytes(first) })).toBe(false)
      expect(panel.getSnapshot().text.length).toBe(262144)
      expect(panel.getSnapshot().outputRevision).toBeGreaterThan(0)
      const revision = panel.getSnapshot().outputRevision
      const epoch = panel.getSnapshot().renderEpoch
      expect(panel.readOutput(epoch, null)).toMatchObject({ epoch, reset: true, offset: 0, end: 262144, truncated: false, text: first })
      expect(onItem({ type: 'chunk', id: 'terminal-a', b64: bytes('y') })).toBe(false)
      expect(panel.getSnapshot().text.length).toBe(262144)
      expect(panel.getSnapshot().outputRevision).toBe(revision + 1)
      expect(panel.readOutput(epoch, 262144)).toEqual({ epoch, reset: false, offset: 262144, end: 262145, truncated: false, text: 'y' })

      // A reader at the current end stays current when the replay window
      // advances, even though its prefix is now discarded.
      expect(onItem({ type: 'chunk', id: 'terminal-a', b64: bytes('z'.repeat(1048576)) })).toBe(false)
      expect(panel.readOutput(epoch, 262145)).toMatchObject({ reset: false, offset: 262145, end: 1310721, truncated: false })
      expect(panel.readOutput(epoch, 262145).text).toHaveLength(1048576)
      expect(panel.readOutput(epoch, 1310721)).toMatchObject({ reset: false, offset: 1310721, end: 1310721, text: '', truncated: false })
      // One more character evicts exactly the reader's unread position.
      expect(onItem({ type: 'chunk', id: 'terminal-a', b64: bytes('w') })).toBe(false)
      expect(panel.readOutput(epoch, 262145)).toMatchObject({ epoch, reset: true, offset: 262146, end: 1310722, truncated: true })
      const tail = 'z'.repeat(1048575) + 'w'
      expect(panel.readOutput(epoch, null)).toMatchObject({ reset: true, offset: 262146, end: 1310722, truncated: true })
      expect(panel.readOutput(epoch, null).text).toBe(tail)
      // A fresh emulator reading from its own first write is not a gap.
      expect(panel.readOutput(epoch, 262146)).toMatchObject({ reset: false, offset: 262146, truncated: false })
      expect(panel.readOutput(epoch, 262146).text).toBe(tail)
      expect(panel.readOutput(epoch + 1, 0)).toMatchObject({ epoch, reset: true })
    } finally { panel.dispose() }
  })

  it('resets the replay log for each attachment and preserves a split UTF-8 character', async () => {
    const { panel, onItem, transport } = await attached()
    try {
      const initialEpoch = panel.getSnapshot().renderEpoch
      const chineseBytes = Buffer.from('中', 'utf8')
      expect(onItem({ type: 'chunk', id: 'terminal-a', b64: chineseBytes.subarray(0, 2).toString('base64') })).toBe(false)
      expect(onItem({ type: 'chunk', id: 'terminal-a', b64: chineseBytes.subarray(2).toString('base64') })).toBe(false)
      expect(panel.readOutput(initialEpoch, null)).toMatchObject({ reset: true, offset: 0, end: 1, text: '中', truncated: false })
      expect(onItem({ type: 'closed', id: 'terminal-a', exitCode: 0 })).toBe(true)
      // A final observed screen stays readable after an exit/close event.
      expect(panel.readOutput(initialEpoch, null)).toMatchObject({ epoch: initialEpoch, reset: true, end: 1, text: '中' })
      transport.list.mockResolvedValueOnce([{ ...row, id: 'terminal-b' }])
      await panel.refresh()
      expect(onItem({ type: 'ready', id: 'terminal-b', snapshotBytes: 0 })).toBe(false)
      expect(panel.getSnapshot().renderEpoch).toBeGreaterThan(initialEpoch)
      expect(panel.readOutput(panel.getSnapshot().renderEpoch, null)).toMatchObject({ reset: true, offset: 0, end: 0, text: '', truncated: false })
      expect(panel.readOutput(initialEpoch, 0)).toMatchObject({ epoch: panel.getSnapshot().renderEpoch, reset: true, end: 0, text: '' })
    } finally { panel.dispose() }
  })
})
