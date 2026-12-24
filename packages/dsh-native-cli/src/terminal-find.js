/**
 * Pure local search over the active xterm buffer. It never reads Host state,
 * writes the PTY or treats screen text as semantic CLI state.
 */

function columnSpan(line, startIndex, endIndex) {
  let cellIndex = 0
  let textIndex = 0
  let startCol = -1
  let endCol = -1
  while (cellIndex < line.length && textIndex < endIndex) {
    const cell = line.getCell(cellIndex)
    if (!cell) break
    const chars = cell.getChars()
    const width = Math.max(1, cell.getWidth())
    if (chars.length > 0) {
      if (startCol < 0 && textIndex + chars.length > startIndex) startCol = cellIndex
      textIndex += chars.length
      endCol = cellIndex + width
    }
    cellIndex += width
  }
  if (startCol < 0 || textIndex < endIndex) return null
  return { col: startCol, length: endCol - startCol }
}

function logicalGroups(buffer) {
  const groups = []
  let current
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row)
    if (!line) { current = undefined; continue }
    if (!current || !line.isWrapped) {
      current = { segments: [], text: '' }
      groups.push(current)
    }
    const text = line.translateToString(true)
    current.segments.push({ row, line, text, offset: current.text.length })
    current.text += text
  }
  return groups
}

function locate(segments, index) {
  for (const segment of segments) {
    if (segment.text.length > 0 && index < segment.offset + segment.text.length) {
      return { segment, local: index - segment.offset }
    }
  }
  return null
}

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** All non-overlapping matches in reading order, including wrapped rows. */
export function findTerminalMatches(buffer, cols, rawQuery) {
  if (!buffer || typeof buffer.getLine !== 'function' || !Number.isInteger(buffer.length)
    || buffer.length < 1 || typeof rawQuery !== 'string' || !rawQuery
    || !Number.isInteger(cols) || cols < 1) return []
  let expression
  try { expression = new RegExp(escapeRegExp(rawQuery), 'gi') } catch { return [] }
  const matches = []
  for (const group of logicalGroups(buffer)) {
    expression.lastIndex = 0
    let hit
    while ((hit = expression.exec(group.text)) !== null) {
      if (hit[0].length === 0) { expression.lastIndex += 1; continue }
      const start = locate(group.segments, hit.index)
      const last = locate(group.segments, hit.index + hit[0].length - 1)
      if (!start || !last) continue
      const firstCell = columnSpan(start.segment.line, start.local, start.local + 1)
      const lastCell = columnSpan(last.segment.line, last.local, last.local + 1)
      if (!firstCell || !lastCell) continue
      const startRow = start.segment.row
      const endRow = last.segment.row
      const startCol = firstCell.col
      const endCol = lastCell.col + lastCell.length
      const length = startRow === endRow ? endCol - startCol
        : (cols - startCol) + Math.max(0, endRow - startRow - 1) * cols + endCol
      if (length > 0) matches.push({ row: startRow, col: startCol, length, endRow, endCol })
    }
  }
  matches.sort((a, b) => a.row - b.row || a.col - b.col)
  return matches
}

/**
 * Pick the next/previous match with wrap-around. `anchor` is the previously
 * selected match range; a null anchor starts at the current viewport top.
 */
export function pickTerminalMatch(matches, direction = 'next', anchor = null, viewportY = 0) {
  if (!Array.isArray(matches) || matches.length === 0) return null
  const forward = direction !== 'previous'
  const validAnchor = anchor && Number.isInteger(anchor.row) && Number.isInteger(anchor.col)
    && Number.isInteger(anchor.endRow) && Number.isInteger(anchor.endCol)
  if (!validAnchor) {
    const y = Number.isInteger(viewportY) ? viewportY : 0
    if (forward) return matches.find(match => match.endRow >= y) ?? matches[0]
    let before = null
    for (const match of matches) {
      if (match.row > y) break
      before = match
    }
    return before ?? matches[matches.length - 1]
  }
  if (forward) {
    return matches.find(match => match.row > anchor.endRow
      || (match.row === anchor.endRow && match.col >= anchor.endCol)) ?? matches[0]
  }
  for (let index = matches.length - 1; index >= 0; index--) {
    const match = matches[index]
    if (match.endRow < anchor.row || (match.endRow === anchor.row && match.endCol <= anchor.col)) return match
  }
  return matches[matches.length - 1]
}

export function findTerminalMatch(buffer, cols, query, direction = 'next', anchor = null) {
  const matches = findTerminalMatches(buffer, cols, query)
  return pickTerminalMatch(matches, direction, anchor, buffer?.viewportY ?? 0)
}
