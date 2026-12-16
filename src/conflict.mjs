// Conflict models shared by the worker, the merge editor and the Git editor view.
import { linesOf } from './diff.mjs'

/**
 * Splits `git merge-file --diff3` output into common runs and conflicts. `size` is the marker
 * length the caller asked Git for, chosen so that no line of the merged files starts with it.
 */
export function parseMergeOutput(text, size) {
  const marker = character => character.repeat(size)
  const [open, middle, split, close] = ['<', '|', '=', '>'].map(marker)
  const chunks = []
  let common = []
  let conflict = null
  let side = ''
  for (const line of linesOf(text)) {
    const bare = line.replace(/\r?\n$/, '')
    if (!conflict && bare.startsWith(open + ' ')) {
      if (common.length) chunks.push({ type: 'common', lines: common })
      common = []
      conflict = { type: 'conflict', ours: [], base: [], theirs: [] }
      side = 'ours'
    } else if (conflict && side === 'ours' && bare.startsWith(middle + ' ')) side = 'base'
    else if (conflict && side !== 'theirs' && bare === split) side = 'theirs'
    else if (conflict && side === 'theirs' && bare.startsWith(close + ' ')) {
      chunks.push(conflict)
      conflict = null
    } else if (conflict) conflict[side].push(line)
    else common.push(line)
  }
  if (conflict) throw new Error('Git returned an incomplete conflict.')
  if (common.length) chunks.push({ type: 'common', lines: common })
  return chunks
}

/** A marker length that no line of the given texts starts with. */
export function markerSize(...texts) {
  let size = 11
  const clash = () => texts.some(text => new RegExp(`^[<|=>]{${size}}`, 'm').test(text))
  while (clash()) size += 4
  return size
}

/**
 * Finds conflict markers in a working file. Understands merge, diff3 and zdiff3 styles.
 * Returns segments of plain text and conflicts, each conflict with its sides and labels.
 */
export function parseConflictMarkers(text) {
  const segments = []
  let plain = []
  let conflict = null
  let side = ''
  let raw = []
  const flush = () => {
    if (plain.length) segments.push({ type: 'text', lines: plain })
    plain = []
  }
  for (const line of linesOf(text)) {
    const bare = line.replace(/\r?\n$/, '')
    if (!conflict && /^<{7}( |$)/.test(bare)) {
      conflict = { type: 'conflict', ours: [], base: null, theirs: [], oursLabel: bare.slice(8), theirsLabel: '' }
      side = 'ours'
      raw = [line]
    } else if (conflict && side === 'ours' && /^\|{7}( |$)/.test(bare)) {
      conflict.base = []
      side = 'base'
      raw.push(line)
    } else if (conflict && side !== 'theirs' && bare === '=======') {
      side = 'theirs'
      raw.push(line)
    } else if (conflict && side === 'theirs' && /^>{7}( |$)/.test(bare)) {
      conflict.theirsLabel = bare.slice(8)
      raw.push(line)
      flush()
      segments.push({ ...conflict, raw })
      conflict = null
    } else if (conflict) {
      conflict[side].push(line)
      raw.push(line)
    } else plain.push(line)
  }
  // An unterminated marker is ordinary text, as Git treats it.
  if (conflict) plain.push(...raw)
  flush()
  return segments
}

export function hasConflictMarkers(text) {
  return parseConflictMarkers(text).some(segment => segment.type === 'conflict')
}

/** Lines for the sides picked, in the order they were picked. */
export function pickSides(conflict, picks) {
  return picks.flatMap(side => conflict[side] || [])
}

/** Joins lines, adding the newline a side lost when it was not the last line of its file. */
export function joinLines(lines, last = true) {
  return lines.map((line, index) => line.endsWith('\n') || (last && index === lines.length - 1) ? line : line + '\n').join('')
}
