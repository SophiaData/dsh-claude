import { expect, it } from 'vitest'
import { terminalClipboardShortcut, terminalFindShortcut } from '../src/panel-core.js'

const key = (init: Record<string, unknown>) => ({ keyCode: 70, isComposing: false, ...init }) as any

it('maps copy and paste chords without stealing Ctrl+C or Ctrl+V from the CLI', () => {
  expect(terminalClipboardShortcut(key({ key: 'C', ctrlKey: true, shiftKey: true }))).toBe('copy')
  expect(terminalClipboardShortcut(key({ key: 'v', ctrlKey: true, shiftKey: true }))).toBe('paste')
  expect(terminalClipboardShortcut(key({ key: 'Insert', ctrlKey: true }))).toBe('copy')
  expect(terminalClipboardShortcut(key({ key: 'Insert', shiftKey: true }))).toBe('paste')
  expect(terminalClipboardShortcut(key({ key: 'c', metaKey: true }))).toBe('copy')
  expect(terminalClipboardShortcut(key({ key: 'V', metaKey: true }))).toBe('paste')
  expect(terminalClipboardShortcut(key({ key: 'c', ctrlKey: true }))).toBeNull()
  expect(terminalClipboardShortcut(key({ key: 'v', ctrlKey: true }))).toBeNull()
  expect(terminalClipboardShortcut(key({ key: 'c', ctrlKey: true, altKey: true }))).toBeNull()
  expect(terminalClipboardShortcut(key({ key: 'C', ctrlKey: true, shiftKey: true, isComposing: true }))).toBeNull()
  expect(terminalClipboardShortcut(key({ key: 'C', ctrlKey: true, shiftKey: true, keyCode: 229 }))).toBeNull()
  expect(terminalClipboardShortcut(key({ key: 'Insert', ctrlKey: true, shiftKey: true }))).toBeNull()
  expect(terminalClipboardShortcut(key({ key: 'x', ctrlKey: true, shiftKey: true }))).toBeNull()
})

it('opens local search with Ctrl+Shift+F or Command+F only', () => {
  expect(terminalFindShortcut(key({ key: 'F', ctrlKey: true, shiftKey: true }))).toBe(true)
  expect(terminalFindShortcut(key({ key: 'f', metaKey: true }))).toBe(true)
  expect(terminalFindShortcut(key({ key: 'f', ctrlKey: true }))).toBe(false)
  expect(terminalFindShortcut(key({ key: 'f', ctrlKey: true, shiftKey: true, altKey: true }))).toBe(false)
  expect(terminalFindShortcut(key({ key: 'f', ctrlKey: true, shiftKey: true, metaKey: true }))).toBe(false)
  expect(terminalFindShortcut(key({ key: 'f', ctrlKey: true, shiftKey: true, isComposing: true }))).toBe(false)
  expect(terminalFindShortcut(key({ key: 'g', ctrlKey: true, shiftKey: true }))).toBe(false)
})
