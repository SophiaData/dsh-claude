import { expect, it } from 'vitest'
import { findTerminalMatch, findTerminalMatches, pickTerminalMatch } from '../src/terminal-find.js'

type Cell = { chars: string; width: number }

function makeLine(text: string, cols: number, isWrapped = false) {
  const cells: Cell[] = []
  for (const char of text) {
    const wide = /[\u2e80-\u9fff\uf900-\ufaff]/.test(char)
    cells.push({ chars: char, width: wide ? 2 : 1 })
    if (wide) cells.push({ chars: '', width: 0 })
  }
  while (cells.length < cols) cells.push({ chars: ' ', width: 1 })
  return {
    isWrapped,
    length: cells.length,
    getCell: (index: number) => cells[index]
      ? { getChars: () => cells[index].chars, getWidth: () => cells[index].width }
      : undefined,
    translateToString: (trimRight = true, start = 0, end = cells.length) => {
      const result = cells.slice(start, end).map(cell => cell.chars).join('')
      return trimRight ? result.replace(/\s+$/, '') : result
    },
  }
}

function makeBuffer(rows: string[], cols: number, viewportY = 0) {
  const lines = rows.map((row, index) => makeLine(row.startsWith('~') ? row.slice(1) : row,
    cols, index > 0 && row.startsWith('~')))
  return { length: lines.length, viewportY, getLine: (row: number) => lines[row] }
}

it('finds literal case-insensitive matches in reading order and maps cell columns', () => {
  const buffer = makeBuffer(['Alpha alpha ALPHA a.*'], 24)
  expect(findTerminalMatches(buffer, 24, 'alpha').map(match => [match.row, match.col, match.length]))
    .toEqual([[0, 0, 5], [0, 6, 5], [0, 12, 5]])
  expect(findTerminalMatches(buffer, 24, 'a.*').map(match => [match.row, match.col, match.length]))
    .toEqual([[0, 18, 3]])
  expect(findTerminalMatches(buffer, 24, 'a+')).toEqual([])
  expect(findTerminalMatches(buffer, 24, '')).toEqual([])
  expect(findTerminalMatches(null, 24, 'x')).toEqual([])
})

it('searches wrapped rows as one logical line and returns a cross-row selection range', () => {
  const buffer = makeBuffer(['hello worl', '~d again'], 10)
  const world = findTerminalMatches(buffer, 10, 'world')
  expect(world).toEqual([{ row: 0, col: 6, length: 5, endRow: 1, endCol: 1 }])
  expect(findTerminalMatches(buffer, 10, 'again')).toEqual([{ row: 1, col: 2, length: 5, endRow: 1, endCol: 7 }])
  expect(findTerminalMatches(buffer, 10, 'hello world')).toEqual([{ row: 0, col: 0, length: 11, endRow: 1, endCol: 1 }])
})

it('maps wide characters to cell columns and selects the whole cell span', () => {
  const buffer = makeBuffer(['中a中'], 10)
  expect(findTerminalMatches(buffer, 10, 'a')).toEqual([{ row: 0, col: 2, length: 1, endRow: 0, endCol: 3 }])
  expect(findTerminalMatches(buffer, 10, '中').map(match => [match.col, match.length]))
    .toEqual([[0, 2], [3, 2]])
  expect(findTerminalMatches(buffer, 10, 'a中')).toEqual([{ row: 0, col: 2, length: 3, endRow: 0, endCol: 5 }])
})

it('navigates and wraps matches, starting from the viewport when no anchor exists', () => {
  const matches = findTerminalMatches(makeBuffer(['one two one', 'two one two'], 20), 20, 'one')
  expect(matches.map(match => [match.row, match.col])).toEqual([[0, 0], [0, 8], [1, 4]])
  expect(pickTerminalMatch(matches, 'next', null, 0)).toEqual(matches[0])
  expect(pickTerminalMatch(matches, 'next', matches[0])).toEqual(matches[1])
  expect(pickTerminalMatch(matches, 'previous', matches[1])).toEqual(matches[0])
  expect(pickTerminalMatch(matches, 'next', matches[2])).toEqual(matches[0])
  expect(pickTerminalMatch(matches, 'previous', matches[0])).toEqual(matches[2])
  expect(pickTerminalMatch(matches, 'next', null, 1)).toEqual(matches[2])
  expect(pickTerminalMatch([], 'next', null, 0)).toBeNull()
})

it('skips matches overlapping a previous cross-row anchor and finds a single-match wrap', () => {
  const candidates = [
    { row: 1, col: 0, length: 1, endRow: 1, endCol: 1 },
    { row: 1, col: 2, length: 1, endRow: 1, endCol: 3 },
    { row: 2, col: 0, length: 1, endRow: 2, endCol: 1 },
  ]
  const anchor = { row: 0, col: 0, length: 5, endRow: 1, endCol: 1 }
  expect(pickTerminalMatch(candidates, 'next', anchor)).toEqual(candidates[1])
  expect(pickTerminalMatch([candidates[1]], 'next', candidates[1])).toEqual(candidates[1])
  expect(pickTerminalMatch([candidates[1]], 'previous', candidates[1])).toEqual(candidates[1])
})

it('returns the next match through the convenience wrapper', () => {
  const buffer = makeBuffer(['alpha needle omega needle'], 40)
  const first = findTerminalMatch(buffer, 40, 'needle')
  expect(first).toEqual({ row: 0, col: 6, length: 6, endRow: 0, endCol: 12 })
  expect(findTerminalMatch(buffer, 40, 'needle', 'next', first)?.col).toBe(19)
  expect(findTerminalMatch(buffer, 40, 'missing')).toBeNull()
})
