// Three-way merge editor: incoming, current and base beside an editable result, one conflict at a
// time. Used by the panel's dialog and by the Git editor view.
import { hasConflictMarkers, joinLines, pickSides } from './conflict.mjs'
import { changedLines, linesOf } from './diff.mjs'
import { button, make } from './dom.mjs'

const sides = [['theirs', 'Incoming'], ['ours', 'Current'], ['base', 'Base']]
const bare = line => line.replace(/\r?\n$/, '')

function codeLines(lines, first, marks = null, tone = '') {
  const block = make('div', 'merge-code mono')
  for (const [index, line] of lines.entries()) {
    const row = make('div', 'merge-line' + (marks?.[index] ? ' ' + tone : ''))
    const number = make('span', 'line-number', first === null ? '' : String(first + index))
    number.setAttribute('aria-hidden', 'true')
    row.append(number, make('span', 'merge-text', bare(line) || ' '))
    block.append(row)
  }
  if (!lines.length) block.append(make('div', 'merge-line merge-empty muted', 'No lines on this side'))
  return block
}

/**
 * `document` is what the worker's `repo.mergeDocument` answers. `changed(remaining)` runs whenever
 * the result changes. Returns the element, `text()` for the result and `remaining()` conflicts.
 */
export function mergeView(document, { changed = () => {}, readOnly = false } = {}) {
  const root = make('div', 'merge')
  const conflicts = []
  let whole = null
  let showBase = false

  const stateOf = item => item.manual !== null ? 'edited' : item.picks.length ? 'resolved' : 'open'
  const resultOf = item => item.manual ?? joinLines(pickSides(item.chunk, item.picks), false)

  function assemble(markers) {
    const lines = []
    for (const chunk of document.chunks) {
      if (chunk.type === 'common') {
        lines.push(...chunk.lines)
        continue
      }
      const item = conflicts.find(entry => entry.chunk === chunk)
      if (markers && stateOf(item) === 'open') {
        lines.push('<<<<<<< Current\n', ...chunk.ours.map(line => joinLines([line], false)),
          '=======\n', ...chunk.theirs.map(line => joinLines([line], false)), '>>>>>>> Incoming\n')
      } else lines.push(...linesOf(resultOf(item)))
    }
    return joinLines(lines)
  }

  const text = () => whole === null ? assemble(false) : whole
  const remaining = () => whole === null ? conflicts.filter(item => stateOf(item) === 'open').length
    : Number(hasConflictMarkers(whole))

  const status = make('span', 'merge-status grow')
  status.setAttribute('role', 'status')
  function update() {
    const left = remaining()
    status.textContent = whole !== null
      ? (left ? 'Conflict markers remain in the result' : 'Editing the whole result')
      : !conflicts.length ? 'No conflicts left: Git merged every change'
      : left ? `${conflicts.length - left} of ${conflicts.length} conflicts resolved` : `All ${conflicts.length} conflicts resolved`
    status.classList.toggle('warn', Boolean(left))
    status.classList.toggle('up', !left)
    changed(left)
  }

  const body = make('div', 'merge-body')
  const editor = make('textarea', 'merge-whole mono')
  editor.spellcheck = false
  editor.wrap = 'off'
  editor.setAttribute('aria-label', 'Merge result')
  editor.readOnly = readOnly
  editor.hidden = true
  editor.addEventListener('input', () => {
    whole = editor.value
    update()
  })

  function jump(direction) {
    const blocks = [...body.querySelectorAll('.merge-conflict')]
    const open = blocks.filter(block => block.dataset.state === 'open')
    const list = open.length ? open : blocks
    if (!list.length) return
    const top = body.getBoundingClientRect().top
    const ordered = direction > 0 ? list : [...list].reverse()
    const target = ordered.find(block => (block.getBoundingClientRect().top - top) * direction > 4) || ordered[0]
    body.scrollTop += target.getBoundingClientRect().top - top
    target.querySelector('textarea')?.focus({ preventScroll: true })
  }

  function acceptAll(side) {
    for (const item of conflicts) {
      if (stateOf(item) !== 'open' || !item.chunk[side].length) continue
      item.picks = [side]
      item.sync()
    }
    update()
  }

  const baseToggle = button('Base', () => {
    showBase = !showBase
    baseToggle.setAttribute('aria-pressed', String(showBase))
    root.classList.toggle('with-base', showBase)
  }, { cls: 'quiet-button', title: 'Show the common ancestor beside each conflict' })
  baseToggle.setAttribute('aria-pressed', 'false')
  const wholeToggle = button('Edit whole file', () => {
    if (whole === null) {
      whole = assemble(true)
      editor.value = whole
    } else if (whole !== assemble(true) && !wholeToggle.dataset.armed) {
      // Sandboxed frames have no confirm dialog, so a second press drops the edits.
      wholeToggle.dataset.armed = 'true'
      wholeToggle.textContent = 'Drop whole-file edits?'
      return
    } else whole = null
    delete wholeToggle.dataset.armed
    editor.hidden = whole === null
    body.hidden = whole !== null
    wholeToggle.textContent = whole === null ? 'Edit whole file' : 'Back to conflicts'
    for (const control of bulk) control.disabled = whole !== null || readOnly
    update()
  }, { cls: 'quiet-button', title: 'Edit the complete result as text' })
  const bulk = [
    button('All Incoming', () => acceptAll('theirs'), { cls: 'quiet-button', title: 'Accept the incoming side of every open conflict', disabled: readOnly }),
    button('All Current', () => acceptAll('ours'), { cls: 'quiet-button', title: 'Accept the current side of every open conflict', disabled: readOnly })
  ]
  const bar = make('div', 'merge-bar row')
  bar.append(status, button('↑', () => jump(-1), { cls: 'icon', title: 'Previous conflict' }),
    button('↓', () => jump(1), { cls: 'icon', title: 'Next conflict' }), ...bulk, baseToggle, wholeToggle)
  if (!document.hasBase) baseToggle.hidden = true

  const legend = make('div', 'merge-legend muted')
  legend.append(make('span', 'truncate', 'Incoming' + (document.labels?.theirs ? ' · ' + document.labels.theirs : '')),
    make('span', 'truncate', 'Current' + (document.labels?.ours ? ' · ' + document.labels.ours : '')),
    make('span', 'merge-base-label truncate', 'Base · common ancestor'))

  let oursLine = 1
  let theirsLine = 1
  let baseLine = 1
  const total = document.chunks.length
  for (const [position, chunk] of document.chunks.entries()) {
    if (chunk.type === 'common') {
      const context = 3
      const lines = chunk.lines
      const head = position === 0 ? 0 : context
      const tail = position === total - 1 ? 0 : context
      const block = make('div', 'merge-common')
      if (lines.length <= head + tail + 2) block.append(codeLines(lines, oursLine))
      else {
        const start = oursLine
        const fold = button(`⋯ ${lines.length - head - tail} unchanged lines`, () => block.replaceChildren(codeLines(lines, start)),
          { cls: 'quiet-button merge-fold', title: 'Show the unchanged lines' })
        if (head) block.append(codeLines(lines.slice(0, head), start))
        block.append(fold)
        if (tail) block.append(codeLines(lines.slice(-tail), start + lines.length - tail))
      }
      body.append(block)
      oursLine += lines.length
      theirsLine += lines.length
      baseLine += lines.length
      continue
    }

    const item = { chunk, picks: [], manual: null }
    conflicts.push(item)
    const block = make('section', 'merge-conflict')
    const title = make('div', 'merge-conflict-title row')
    const label = make('span', 'grow', `Conflict ${conflicts.length}`)
    const chip = make('span', 'merge-chip')
    const result = make('textarea', 'merge-result mono')
    result.spellcheck = false
    result.wrap = 'off'
    result.readOnly = readOnly
    result.setAttribute('aria-label', `Result for conflict ${conflicts.length}`)
    const boxes = new Map()
    item.sync = () => {
      const state = stateOf(item)
      const value = resultOf(item)
      if (result.value !== value) result.value = value
      result.rows = Math.max(1, Math.min(18, value.split('\n').length - (value.endsWith('\n') ? 1 : 0)))
      result.placeholder = state === 'open' ? 'Accept a side, or type the result here' : 'Empty: these lines are removed'
      block.dataset.state = state
      chip.textContent = { open: 'Unresolved', resolved: 'Resolved', edited: 'Edited by hand' }[state]
      for (const [side, box] of boxes) {
        box.checked = item.manual === null && item.picks.includes(side)
        const order = item.picks.indexOf(side)
        box.parentElement.dataset.order = item.manual === null && item.picks.length > 1 && order !== -1 ? String(order + 1) : ''
      }
    }
    result.addEventListener('input', () => {
      item.manual = result.value
      item.sync()
      update()
    })
    const neither = button('Neither', () => {
      item.picks = []
      item.manual = ''
      item.sync()
      update()
    }, { cls: 'quiet-button', title: 'Resolve by removing both sides', disabled: readOnly })
    const reset = button('Reset', () => {
      item.picks = []
      item.manual = null
      item.sync()
      update()
    }, { cls: 'quiet-button', title: 'Mark this conflict unresolved again', disabled: readOnly })
    title.append(label, chip, neither, reset)

    const grid = make('div', 'merge-sides')
    const firsts = { ours: oursLine, theirs: theirsLine, base: baseLine }
    for (const [side, name] of sides) {
      const column = make('div', 'merge-side merge-' + side)
      const head = make('label', 'merge-side-head row')
      const box = make('input')
      box.type = 'checkbox'
      box.disabled = readOnly
      box.setAttribute('aria-label', `Accept ${name} for conflict ${conflicts.length}`)
      boxes.set(side, box)
      box.addEventListener('change', () => {
        // Sides are appended in the order they are ticked, as VS Code's merge editor does.
        item.picks = box.checked ? [...item.picks.filter(pick => pick !== side), side] : item.picks.filter(pick => pick !== side)
        if (item.manual !== null) item.picks = box.checked ? [side] : []
        item.manual = null
        item.sync()
        update()
      })
      head.append(box, make('span', 'grow', 'Accept ' + name))
      const marks = side === 'base' ? null : changedLines(chunk.base, chunk[side])
      column.append(head, codeLines(chunk[side], firsts[side], marks, 'changed'))
      grid.append(column)
    }
    const resultLabel = make('div', 'merge-result-label muted', 'Result')
    block.append(title, grid, resultLabel, result)
    body.append(block)
    item.sync()
    oursLine += chunk.ours.length
    theirsLine += chunk.theirs.length
    baseLine += chunk.base.length
  }

  root.append(bar, legend, body, editor)
  update()
  return { element: root, text, remaining }
}
