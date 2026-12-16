// The Git view of a file, beside Source in Orca's editor tab: change markers against the index,
// stage or revert one change, blame beside the code, and conflicts resolved where they are.
import { joinLines, parseConflictMarkers, pickSides } from '../conflict.mjs'
import { blobOID, diffHunks, hunkKind, linesOf } from '../diff.mjs'
import { button, byId, errorText, hoverTips, make, upload } from '../dom.mjs'
import { mergeView } from '../merge-view.mjs'

const request = (name, data = {}) => window.orca.plugin.request(name, data, { timeoutMs: 60_000 })
const lineLimit = 20_000
const view = { text: '', blob: '', lines: [], segments: [], identity: null, folder: null, matches: [], searched: false,
  baseline: null, hunks: [], peek: -1, blame: null, blameOn: false, merge: null, busy: false, failure: '', readOnly: false, generation: 0 }
const body = byId('gv-body')
let session
let rows = []
let peekNode = null

const bare = line => line.replace(/\r?\n$/, '')
const scope = () => ({ folder: view.identity.folder, repo: view.identity.repo, name: view.identity.name })
const saved = () => Boolean(view.baseline?.disk) && view.baseline.disk === view.blob
const conflicted = () => view.segments.some(segment => segment.type === 'conflict')

function setText(text) {
  view.text = text
  view.blob = blobOID(text)
  view.lines = linesOf(text)
  view.segments = parseConflictMarkers(text)
  view.peek = -1
  view.blame = null
  recompute()
}

function recompute() {
  const baseline = view.baseline
  if (!baseline || conflicted()) view.hunks = []
  else if (baseline.base !== null) view.hunks = diffHunks(linesOf(baseline.base), view.lines)
  else if (!baseline.tracked && view.lines.length) {
    view.hunks = [{ oldStart: 0, oldCount: 0, newStart: 0, newCount: view.lines.length, whole: true }]
  } else view.hunks = []
  if (view.peek >= view.hunks.length) view.peek = -1
}

async function identify() {
  const generation = ++view.generation
  try {
    const answer = await request('view.identify', { oid: view.blob })
    if (generation !== view.generation) return
    view.folder = answer.folder
    view.matches = answer.matches.map(match => ({ ...match, folder: answer.folder }))
    view.searched = true
    view.failure = ''
    if (view.matches.length === 1) view.identity = view.matches[0]
  } catch (error) {
    if (generation !== view.generation) return
    view.failure = errorText(error)
  }
  if (view.identity) await loadState(true)
  else render()
}

async function loadState(force = false) {
  const identity = view.identity
  if (!identity) return
  try {
    const baseline = await request('view.state', scope())
    if (identity !== view.identity) return
    const changed = JSON.stringify(baseline) !== JSON.stringify(view.baseline)
    view.baseline = baseline
    if (changed) {
      view.blame = null
      recompute()
    }
    if (changed || force || view.failure) {
      view.failure = ''
      render()
    }
  } catch (error) {
    if (identity !== view.identity) return
    view.failure = errorText(error)
    render()
  }
}

async function act(run) {
  if (view.busy) return
  view.busy = true
  view.failure = ''
  renderChrome()
  try {
    await run()
  } catch (error) {
    view.failure = errorText(error)
  } finally {
    view.busy = false
    await loadState(true)
  }
}

const change = (action, extras = {}) => request('repo.change', { ...scope(), action,
  branch: view.baseline.branch, oid: view.baseline.oid, ...extras })

/** Replaces the buffer, as typing would: Orca marks the tab unsaved and saves it with Cmd/Ctrl+S. */
async function edit(text) {
  if (view.readOnly) return
  setText(text)
  render()
  try {
    session.change(text)
    await session.flush()
  } catch (error) {
    view.failure = 'Orca did not accept the edit: ' + errorText(error)
    setText(session.value)
    render()
  }
}

function revert(hunk) {
  const base = linesOf(view.baseline.base)
  return edit([...view.lines.slice(0, hunk.newStart), ...base.slice(hunk.oldStart, hunk.oldStart + hunk.oldCount),
    ...view.lines.slice(hunk.newStart + hunk.newCount)].join(''))
}

function resolve(segment, picks) {
  const lines = view.segments.flatMap(item => item === segment ? pickSides(segment, picks) : item.type === 'conflict' ? item.raw : item.lines)
  return edit(joinLines(lines))
}

async function toggleBlame() {
  view.blameOn = !view.blameOn
  if (view.blameOn && !view.blame) {
    renderChrome()
    try {
      const blame = await request('repo.blameLines', scope())
      if (blame.lines.length !== view.lines.length) throw new Error('Save the file to see who changed each line.')
      view.blame = blame
    } catch (error) {
      view.failure = errorText(error)
      view.blameOn = false
    }
  }
  render()
}

async function openMerge() {
  view.failure = ''
  try {
    const data = await request('repo.mergeDocument', scope())
    if (data.deleted) throw new Error('One side deleted this file. Keep or delete it from the Git Workspace panel.')
    const complete = button('Complete Merge', () => void act(async () => {
      if (!saved()) throw new Error('Save or revert your edits in Source first: completing the merge replaces the file on disk.')
      const id = await upload(request, merge.text())
      await change('completeMerge', { key: data.key, upload: id })
      view.merge = null
    }), { cls: 'primary' })
    const merge = mergeView(data, { readOnly: view.readOnly, changed: remaining => {
      complete.disabled = Boolean(remaining) || view.readOnly
      complete.title = remaining ? 'Resolve every conflict first' : 'Write the result to the file and stage it'
    } })
    view.merge = { ...merge, complete }
  } catch (error) {
    view.failure = errorText(error)
  }
  render()
}

function jump(direction) {
  if (!view.hunks.length) return
  const top = body.getBoundingClientRect().top
  const anchors = view.hunks.map(hunk => rows[Math.min(hunk.newStart, rows.length - 1)]).filter(Boolean)
  const ordered = direction > 0 ? anchors : [...anchors].reverse()
  const target = ordered.find(row => (row.getBoundingClientRect().top - top - 60) * direction > 2) || ordered[0]
  body.scrollTop += target.getBoundingClientRect().top - top - 60
  const index = anchors.indexOf(target)
  if (!view.hunks[index].whole) showPeek(index)
}

function showPeek(index) {
  peekNode?.remove()
  peekNode = null
  for (const row of rows) row.classList.remove('active')
  view.peek = index
  const hunk = view.hunks[index]
  if (!hunk || hunk.whole) return
  const kind = hunkKind(hunk)
  const base = linesOf(view.baseline.base)
  const peek = make('div', 'gv-peek')
  const bar = make('div', 'gv-peek-bar')
  const count = Math.max(hunk.oldCount, hunk.newCount)
  bar.append(make('span', 'grow', `Change ${index + 1} of ${view.hunks.length} · ${{ add: 'added', delete: 'deleted', modify: 'modified' }[kind]} ${count} line${count === 1 ? '' : 's'}`))
  const file = view.baseline.file
  const stageable = saved() && file?.unstaged && file.xy !== '??' && file.xy[1] === 'M'
  bar.append(
    button('Stage', () => void act(async () => {
      await change('stageHunk', { blob: view.blob, hunk })
      view.peek = -1
    }), { disabled: view.busy || !stageable,
      title: stageable ? 'Stage this change' : !saved() ? 'Save the file before staging' : 'Stage the whole file: it is new, renamed or deleted' }),
    button('Revert', () => void revert(hunk), { disabled: view.readOnly, title: 'Put back the lines from the index (edits the buffer; save to keep)' }),
    button('↑', () => showPeek((index - 1 + view.hunks.length) % view.hunks.length), { cls: 'icon', title: 'Previous change' }),
    button('↓', () => showPeek((index + 1) % view.hunks.length), { cls: 'icon', title: 'Next change' }),
    button('×', () => showPeek(-1), { cls: 'icon', title: 'Close' }))
  const code = make('div', 'gv-peek-code')
  for (const line of base.slice(hunk.oldStart, hunk.oldStart + hunk.oldCount)) code.append(make('div', 'delete', bare(line) || ' '))
  for (const line of view.lines.slice(hunk.newStart, hunk.newStart + hunk.newCount)) code.append(make('div', 'add', bare(line) || ' '))
  peek.append(bar, code)
  const last = hunk.newStart + hunk.newCount - 1
  for (let line = hunk.newStart; line <= last; line++) rows[line]?.classList.add('active')
  const anchor = rows[Math.min(Math.max(last, hunk.newStart - 1), rows.length - 1)]
  if (!anchor || (hunk.newCount === 0 && hunk.newStart === 0)) body.prepend(peek)
  else anchor.after(peek)
  peekNode = peek
  peek.scrollIntoView({ block: 'nearest' })
}

function renderChrome() {
  const identity = view.identity
  const baseline = view.baseline
  byId('gv-file').textContent = identity ? identity.name : 'Git'
  byId('gv-file').title = identity ? identity.repo + '/' + identity.name : ''
  const file = baseline?.file
  const condition = !baseline ? '' : file?.conflict ? 'Merge conflict' : !baseline.tracked ? 'Untracked'
    : file?.staged && file?.unstaged ? 'Staged and modified' : file?.staged ? 'Staged' : file?.unstaged ? 'Modified' : 'No changes'
  byId('gv-context').textContent = identity
    ? [identity.label, baseline?.branch || identity.branch, condition, baseline?.inProgress ? 'Git operation in progress' : ''].filter(Boolean).join(' · ')
    : 'Changes against the Git index'

  const summary = byId('gv-summary')
  summary.replaceChildren()
  const counts = { add: 0, modify: 0, delete: 0 }
  for (const hunk of view.hunks) counts[hunkKind(hunk)] += Math.max(hunk.oldCount, hunk.newCount)
  if (counts.add) summary.append(make('span', 'up', '+' + counts.add))
  if (counts.modify) summary.append(make('span', 'down', '~' + counts.modify))
  if (counts.delete) summary.append(make('span', 'delete', '−' + counts.delete))
  const open = view.segments.filter(segment => segment.type === 'conflict').length
  if (open) summary.append(make('span', 'error', open + (open === 1 ? ' conflict' : ' conflicts')))

  const tools = byId('gv-tools')
  tools.replaceChildren()
  if (view.merge) {
    tools.append(view.merge.complete, button('Back to File', () => {
      view.merge = null
      render()
    }))
  } else if (identity && baseline) {
    if (view.hunks.length && !view.hunks[0].whole) {
      tools.append(button('↑', () => jump(-1), { cls: 'icon', title: 'Previous change' }),
        button('↓', () => jump(1), { cls: 'icon', title: 'Next change' }))
    }
    if (file?.conflict) tools.append(button('Merge Editor', () => void openMerge(), { cls: 'primary', title: 'Resolve in the three-way merge editor' }))
    const blame = button('Blame', () => void toggleBlame(), { title: saved() ? 'Show who last changed each line' : 'Save the file to see blame', disabled: !saved() || !baseline.tracked || conflicted() })
    blame.setAttribute('aria-pressed', String(view.blameOn))
    tools.append(blame)
    if (file && (file.unstaged || file.conflict)) {
      tools.append(button(file.conflict ? 'Stage as Resolved' : 'Stage File', () => void act(() => change('stage')), {
        disabled: view.busy || !saved() || (file.conflict && conflicted()),
        title: !saved() ? 'Save the file before staging' : file.conflict && conflicted() ? 'Resolve the conflict markers first' : 'Stage the whole file' }))
    }
    tools.append(button('↻', () => void loadState(true), { cls: 'icon', title: 'Refresh Git status' }))
  }

  const notice = byId('gv-notice')
  notice.replaceChildren()
  notice.className = 'gv-notice' + (view.failure ? ' error' : '')
  if (view.failure) notice.append(make('span', 'grow', view.failure))
  else if (!identity && view.searched) {
    if (view.matches.length > 1) {
      const select = make('select')
      select.setAttribute('aria-label', 'Which file is this?')
      for (const [index, match] of view.matches.entries()) {
        const option = make('option', '', `${match.label} · ${match.name}`)
        option.value = String(index)
        select.append(option)
      }
      notice.append(make('span', '', 'Several files have exactly this content.'), select, button('Use This File', () => {
        view.identity = view.matches[Number(select.value)]
        void loadState(true)
      }, { cls: 'primary' }))
    } else {
      const input = make('input')
      input.placeholder = 'Absolute path of this file'
      input.setAttribute('aria-label', 'Absolute path of this file')
      notice.append(make('span', '', view.folder
        ? 'No saved file in the Git Workspace folder has this content. Save the file (Cmd/Ctrl+S), or name it:'
        : 'Open an Orca workspace or choose a folder in the Git Workspace panel.'))
      if (view.folder) {
        notice.append(input, button('Find', async () => {
          try {
            const answer = await request('view.locate', { path: input.value.trim() })
            view.identity = { ...answer.matches[0], folder: answer.folder }
            await loadState(true)
          } catch (error) {
            view.failure = errorText(error)
            renderChrome()
          }
        }), button('Search Again', () => void identify()))
      }
    }
  } else if (identity && baseline && !saved() && !view.merge) {
    notice.append(make('span', '', baseline.disk
      ? 'Unsaved edits: markers compare this buffer with the index. Save (Cmd/Ctrl+S) to stage or blame.'
      : 'This file is not on disk.'))
  } else if (view.readOnly) notice.append(make('span', '', 'Read-only document.'))
  notice.hidden = !notice.childElementCount
}

function conflictBlock(segment) {
  const block = make('div', 'gv-conflict')
  const bar = make('div', 'gv-conflict-bar')
  const disabled = view.readOnly
  bar.append(make('span', 'grow', 'Merge conflict'),
    button('Accept Current', () => void resolve(segment, ['ours']), { disabled }),
    button('Accept Incoming', () => void resolve(segment, ['theirs']), { disabled }),
    button('Accept Both', () => void resolve(segment, ['ours', 'theirs']), { disabled }))
  if (segment.base) bar.append(button('Accept Base', () => void resolve(segment, ['base']), { disabled }))
  block.append(bar)
  const sides = [['ours', 'Current', segment.oursLabel], ...(segment.base ? [['base', 'Base', '']] : []), ['theirs', 'Incoming', segment.theirsLabel]]
  for (const [side, name, label] of sides) {
    const part = make('div', 'gv-side ' + side)
    part.append(make('div', 'gv-side-title', name + (label ? ' · ' + label : '')))
    for (const line of segment[side]) part.append(make('div', 'gv-code', bare(line) || ' '))
    if (!segment[side].length) part.append(make('div', 'gv-code muted', '(no lines)'))
    block.append(part)
  }
  return block
}

function codeRow(index) {
  const row = make('div', 'gv-line')
  const blame = make('span', 'gv-blame')
  const mark = make('span', 'gv-mark')
  const number = make('span', 'gv-number', String(index + 1))
  number.setAttribute('aria-hidden', 'true')
  row.append(blame, mark, number, make('span', 'gv-text', bare(view.lines[index]) || ' '))
  return row
}

function render() {
  renderChrome()
  const scroll = body.scrollTop
  body.replaceChildren()
  rows = []
  peekNode = null
  body.hidden = Boolean(view.merge)
  document.querySelector('.gv-merge')?.remove()
  if (view.merge) {
    const host = make('div', 'gv-merge')
    host.append(view.merge.element)
    body.after(host)
    return
  }
  const total = Math.min(view.lines.length, lineLimit)
  const fragment = document.createDocumentFragment()
  if (conflicted()) {
    let index = 0
    for (const segment of view.segments) {
      if (segment.type === 'conflict') {
        fragment.append(conflictBlock(segment))
        index += segment.raw.length
        continue
      }
      for (let line = 0; line < segment.lines.length && index < total; line++, index++) {
        const row = codeRow(index)
        rows[index] = row
        fragment.append(row)
      }
    }
  } else {
    for (let index = 0; index < total; index++) {
      const row = codeRow(index)
      rows.push(row)
      fragment.append(row)
    }
    for (const [at, hunk] of view.hunks.entries()) {
      const kind = hunkKind(hunk)
      if (kind === 'delete') {
        const below = hunk.newStart >= rows.length
        const row = rows[below ? rows.length - 1 : hunk.newStart]
        if (!row) continue
        row.classList.add('gone')
        if (below) row.classList.add('gone-below')
        row.children[1].title = `${hunk.oldCount} deleted line${hunk.oldCount === 1 ? '' : 's'}: click to review`
        row.children[1].addEventListener('click', () => showPeek(view.peek === at ? -1 : at))
        continue
      }
      for (let line = hunk.newStart; line < hunk.newStart + hunk.newCount && line < rows.length; line++) {
        const row = rows[line]
        row.classList.add(kind)
        if (hunk.whole) continue
        const toggle = () => showPeek(view.peek === at ? -1 : at)
        row.children[1].addEventListener('click', toggle)
        row.children[2].addEventListener('click', toggle)
        row.children[1].title = 'Click to stage or revert this change'
      }
    }
    if (view.blameOn && view.blame) {
      const date = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
      for (let index = 0; index < total; index++) {
        const commit = view.blame.commits[view.blame.lines[index]]
        const cell = rows[index].children[0]
        if (!commit) continue
        const local = /^0+$/.test(commit.oid)
        cell.title = local ? 'Not committed yet' : `${commit.oid.slice(0, 8)} · ${commit.author} · ${date.format(commit.time)}\n${commit.summary}`
        if (index && view.blame.lines[index - 1] === view.blame.lines[index]) continue
        cell.classList.add('first')
        cell.classList.toggle('local', local)
        cell.textContent = local ? 'Uncommitted' : `${commit.author} · ${date.format(commit.time)} · ${commit.summary}`
      }
    }
  }
  const blaming = Boolean(view.blameOn && view.blame && !conflicted())
  body.classList.toggle('blaming', blaming)
  body.style.setProperty('--gv-blame', blaming ? '34ch' : '0px')
  if (!view.lines.length) fragment.append(make('div', 'gv-empty', 'This file is empty.'))
  if (view.lines.length > total) fragment.append(make('div', 'gv-empty', `Showing the first ${total} lines.`))
  body.append(fragment)
  body.scrollTop = scroll
  if (view.peek !== -1) showPeek(view.peek)
}

function typography(settings) {
  if (!settings) return
  const leading = settings.lineHeight
  body.style.setProperty('--gv-font', settings.cssFontFamily || settings.fontFamily)
  body.style.setProperty('--gv-size', settings.fontSize + 'px')
  // Like the editor setting: 0 is automatic, small values multiply the font size, larger are pixels.
  body.style.setProperty('--gv-leading', !leading ? '1.5' : leading < 8 ? String(leading) : leading + 'px')
}

async function start() {
  if (!window.orca?.document) {
    body.append(make('div', 'gv-empty', 'Open a file in Orca and switch its view to Git.'))
    return
  }
  if (window.orca.host.has('editor.readTypography')) {
    void window.orca.host.call('editor.readTypography').then(typography, () => {})
    window.orca.on('editor.typography.changed', typography)
  }
  session = await window.orca.document.session()
  view.readOnly = session.readOnly
  setText(session.value)
  render()
  // The file changed on disk, or Orca merged an outside write: compare again from scratch.
  session.onReplace(value => {
    setText(value)
    view.merge = null
    render()
    if (view.identity) void loadState(true)
    else void identify()
  })
  await identify()
  // Searching every repository again is left to the person; a known file just refreshes its status.
  setInterval(() => {
    if (!document.hidden && !view.busy && !view.merge && view.identity) void loadState()
  }, 6_000)
}

hoverTips()
void start().catch(error => {
  view.failure = errorText(error)
  renderChrome()
})
