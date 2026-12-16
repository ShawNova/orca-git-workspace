import { drawGraph, layoutGraph } from './graph.mjs'

const byId = id => document.getElementById(id)
const request = (name, data = {}) => window.orca.plugin.request(name, data, { timeoutMs: 60_000 })
const state = { snapshot: null, view: 'changes', opened: new Set(), cache: new Map(),
  job: null, refreshing: false, again: false, error: '', first: true }
const slots = new Map()
const dialog = byId('dialog')

function make(tag, cls = '', value = '') {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (value !== '') node.textContent = value
  return node
}

function button(label, click, options = {}) {
  const node = make('button', options.cls, label)
  node.type = 'button'
  if (options.title) {
    node.title = options.title
    node.setAttribute('aria-label', options.title)
  }
  node.disabled = Boolean(options.disabled)
  node.addEventListener('click', click)
  return node
}

const dataFor = repo => ({ repo: repo.repo, folder: state.snapshot.folder })
const branchLabel = repo => repo.branch || (repo.oid ? 'Detached · ' + repo.oid.slice(0, 8) : 'No branch')
const errorText = error => error?.message || String(error)
const busy = repo => repo.busy || state.job?.remaining?.includes(repo.repo)
const eligible = repo => repo.branch && repo.upstream && !repo.changed && !repo.error && !busy(repo)

function cached(repo) {
  if (!state.cache.has(repo.repo)) state.cache.set(repo.repo, { ref: 'all', limit: 40, draft: '' })
  return state.cache.get(repo.repo)
}

function fail(error) {
  state.error = errorText(error)
  renderNotice()
}

function renderNotice() {
  const notice = byId('notice')
  notice.className = state.error ? 'error' : 'warn'
  const snapshot = state.snapshot
  notice.textContent = state.error || [
    snapshot?.limited ? 'Scan limit reached. Choose a narrower folder to see more repositories.' : '',
    ...(snapshot?.warnings || [])
  ].filter(Boolean).join(' · ')
  notice.hidden = !notice.textContent
}

async function refresh(rescan = false, reloadDetails = false) {
  if (state.refreshing) {
    state.again ||= rescan || reloadDetails
    return
  }
  state.refreshing = true
  byId('refresh').disabled = true
  if (rescan) state.error = ''
  try {
    const snapshot = await request('repos.list', { rescan })
    const folderChanged = snapshot.folder !== state.snapshot?.folder
    if (folderChanged) {
      state.opened.clear()
      state.job = null
      state.first = true
    }
    if (state.first && snapshot.repos.length) {
      state.opened.add(snapshot.repos.find(repo => !repo.error)?.repo ?? snapshot.repos[0].repo)
      state.first = false
    }
    const different = JSON.stringify(state.snapshot) !== JSON.stringify(snapshot)
    if (different || reloadDetails) {
      for (const repo of snapshot.repos) {
        const previous = state.snapshot?.repos.find(item => item.repo === repo.repo)
        const entry = state.cache.get(repo.repo)
        if (!entry) continue
        if (reloadDetails || JSON.stringify(previous) !== JSON.stringify(repo)) {
          entry.details = null
          entry.error = ''
        }
        if (reloadDetails || repo.oid !== previous?.oid || repo.upstream !== previous?.upstream ||
          repo.ahead !== previous?.ahead || repo.behind !== previous?.behind) {
          entry.graph = null
          entry.graphError = ''
        }
      }
    }
    state.snapshot = snapshot
    const job = snapshot.folder ? await request('sync.status', { folder: snapshot.folder }) : null
    const jobChanged = JSON.stringify(job) !== JSON.stringify(state.job)
    state.job = job
    if (jobChanged && job && !job.pending) {
      for (const result of job.results) {
        const entry = state.cache.get(result.repo)
        if (entry) entry.graph = null
      }
    }
    if (different || jobChanged || reloadDetails) render()
    else renderNotice()
    if (job?.pending) scheduleJobPoll()
  } catch (error) {
    fail(error)
    if (!state.snapshot) byId('repos').replaceChildren(make('p', 'empty', 'Use Refresh or choose another folder.'))
  } finally {
    state.refreshing = false
    byId('refresh').disabled = false
    if (state.again) {
      state.again = false
      void refresh(true, true)
    }
  }
}

let jobTimer
function scheduleJobPoll() {
  clearTimeout(jobTimer)
  jobTimer = setTimeout(() => void refresh(), 750)
}

function render() {
  const snapshot = state.snapshot
  if (!snapshot) return
  renderNotice()
  const label = byId('scope-label')
  label.textContent = snapshot.folder ? (snapshot.manual ? 'Folder · ' : '') + (snapshot.label || snapshot.folder) : 'Active Orca workspace'
  label.title = snapshot.folder || label.textContent

  const overview = byId('overview')
  overview.replaceChildren()
  if (snapshot.repos.length) {
    const row = make('div', 'overview row')
    const counts = make('div')
    const changed = snapshot.repos.filter(repo => repo.changed).length
    const dirty = snapshot.repos.filter(repo => repo.conflicts).length
    const tally = make('div', 'metric', snapshot.repos.length + (snapshot.repos.length === 1 ? ' repository' : ' repositories'))
    counts.append(tally, make('small', ``, `${changed} changed${dirty ? ' · ' + dirty + ' with conflicts' : ''}`))
    const candidates = snapshot.repos.filter(eligible)
    row.append(counts, button(state.job?.pending ? `Syncing ${state.job.remaining.length}…` : 'Sync eligible', () => confirmSync(candidates),
      { cls: 'primary', disabled: state.job?.pending || !candidates.length }))
    overview.append(row)
  }

  const root = byId('repos')
  const editor = document.activeElement
  const focused = editor?.tagName === 'TEXTAREA' && root.contains(editor)
    ? { repo: editor.dataset.repo, start: editor.selectionStart, end: editor.selectionEnd } : null
  const fragment = document.createDocumentFragment()
  slots.clear()
  if (!snapshot.repos.length) {
    const text = snapshot.reason || (snapshot.folder ? 'No Git repositories found in this folder.' : 'Open an Orca workspace or choose a folder to scan.')
    fragment.append(make('p', 'empty', text))
  }
  for (const repo of snapshot.repos) fragment.append(renderRepo(repo))
  root.replaceChildren(fragment)
  for (const repo of snapshot.repos) {
    if (state.opened.has(repo.repo)) renderBody(repo)
  }
  if (focused) {
    const next = slots.get(focused.repo)?.body.querySelector('textarea')
    if (next && !next.disabled) {
      next.focus({ preventScroll: true })
      next.setSelectionRange(focused.start, focused.end)
    }
  }
}

function renderRepo(repo) {
  const details = make('details', 'repo')
  const summary = make('summary', 'row')
  summary.title = repo.repo + (repo.error ? '\n' + repo.error : '')
  const title = make('div', 'grow')
  title.append(make('div', 'repo-name truncate', repo.name))
  const branch = make('div', 'repo-branch mono')
  branch.append(make('span', '', '⑂'), make('span', 'truncate', repo.error ? 'Status unavailable' : branchLabel(repo)))
  title.append(branch)
  const badges = make('div', 'badges')
  const result = state.job?.results?.find(item => item.repo === repo.repo)
  if (result && result.outcome !== 'success') {
    const badge = make('span', 'badge ' + (result.outcome === 'error' ? 'problem' : 'warn'), result.outcome === 'error' ? 'Sync error' : 'Skipped')
    badge.title = result.message
    badges.append(badge)
  }
  if (repo.conflicts) badges.append(make('span', 'badge problem', repo.conflicts + ' !'))
  if (repo.ahead) badges.append(make('span', 'badge up', '↑' + repo.ahead))
  if (repo.behind) badges.append(make('span', 'badge down', '↓' + repo.behind))
  if (repo.changed) badges.append(make('span', 'badge', repo.changed + ' Δ'))
  if (!repo.changed && !repo.ahead && !repo.behind && !repo.error) badges.append(make('span', 'badge quiet', 'Clean'))
  if (repo.error) badges.append(make('span', 'badge problem', 'Error'))
  summary.append(make('span', 'chevron', '›'), title, badges)
  details.append(summary)
  const body = make('div', 'repo-body')
  details.append(body)
  slots.set(repo.repo, { body, details })
  details.open = state.opened.has(repo.repo)
  details.addEventListener('toggle', () => {
    if (!details.isConnected) return
    if (details.open) {
      state.opened.add(repo.repo)
      renderBody(repo)
    } else state.opened.delete(repo.repo)
  })
  return details
}

function current(repo) {
  return state.snapshot?.repos.find(item => item.repo === repo.repo)
}

async function load(repo, entry, kind) {
  const graph = kind === 'graph'
  const loading = graph ? 'graphLoading' : 'detailsLoading'
  const failure = graph ? 'graphError' : 'error'
  if (entry[loading]) return
  entry[loading] = true
  const scope = dataFor(repo)
  const viewParameters = graph ? { ref: entry.ref, limit: entry.limit } : {}
  try {
    const value = await request(graph ? 'repo.history' : 'repo.status', { ...scope, ...viewParameters })
    if (graph && (entry.ref !== viewParameters.ref || entry.limit !== viewParameters.limit)) return
    entry[kind] = value
  } catch (error) {
    entry[failure] = errorText(error)
  } finally {
    entry[loading] = false
    const live = current(repo)
    if (state.snapshot?.folder === scope.folder && live && state.opened.has(repo.repo)) renderBody(live)
  }
}

function renderBody(repo) {
  const body = slots.get(repo.repo)?.body
  if (!body) return
  const entry = cached(repo)
  body.replaceChildren()
  const meta = make('div', 'repo-meta')
  meta.textContent = repo.relative + (repo.upstream ? ' · tracks ' + repo.upstream : ' · no upstream')
  meta.title = repo.repo
  body.append(meta)
  if (repo.error) {
    body.append(make('p', 'error', repo.error))
    return
  }
  const result = state.job?.results?.find(item => item.repo === repo.repo)
  if (result) body.append(make('p', `result ${{ success: 'up', skipped: 'warn', error: 'error' }[result.outcome]}`, result.message))
  if (busy(repo)) body.append(make('p', 'result muted', 'Git action in progress…'))
  if (state.view === 'changes') renderChanges(body, repo, entry)
  else renderHistory(body, repo, entry)
}

function renderChanges(body, repo, entry) {
  const data = entry.details
  if (!data) {
    body.append(make('p', entry.error ? 'error' : 'empty', entry.error || 'Reading changes…'))
    if (!entry.error) void load(repo, entry, 'details')
    return
  }
  if (data.inProgress) body.append(make('p', 'result warn', 'Git operation in progress.'))
  const disabled = busy(repo) || entry.mutating
  const actions = make('div', 'actions row')
  actions.append(button('Branches', () => chooseBranch(repo, data), { disabled }))
  if (repo.upstream && repo.branch) {
    actions.append(button('Fetch', () => startSync([repo], 'fetch'), { disabled: disabled || state.job?.pending }))
    actions.append(button('Sync', () => confirmSync([repo]),
      { disabled: disabled || Boolean(state.job?.pending) || !eligible(repo), title: 'Sync this repository' }))
  } else if (repo.branch && repo.oid && data.remotes.length) {
    actions.append(button('Publish branch', () => chooseRemote(repo, data), { disabled }))
  }
  body.append(actions)

  const commitBox = make('textarea')
  commitBox.placeholder = 'Commit message'
  commitBox.setAttribute('aria-label', 'Commit message for ' + repo.name)
  commitBox.maxLength = 10000
  commitBox.dataset.repo = repo.repo
  commitBox.value = entry.draft
  commitBox.disabled = disabled
  const commitBtn = button('Commit staged', () => void change(repo, 'commit', { text: entry.draft }),
    { cls: 'primary commit', disabled: disabled || !data.staged || data.conflicts || !entry.draft.trim() })
  commitBox.addEventListener('input', () => {
    entry.draft = commitBox.value
    commitBtn.disabled = disabled || !data.staged || Boolean(data.conflicts) || !entry.draft.trim()
  })
  commitBox.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !commitBtn.disabled) {
      event.preventDefault()
      commitBtn.click()
    }
  })
  body.append(commitBox, commitBtn)

  const groups = [
    ['Conflicts', 'conflict', data.conflicts],
    ['Staged', 'staged', data.staged, 'unstageAll', '−'],
    ['Changes', 'unstaged', data.unstaged, 'stageAll', '+']
  ]
  for (const [title, group, count, all, glyph] of groups) {
    if (!count) continue
    const section = make('section')
    const heading = make('div', 'group-title row')
    heading.append(make('h3', '', title + ' · ' + count))
    if (all) heading.append(button(glyph, () => void change(repo, all), { cls: 'icon', title: title === 'Staged' ? 'Unstage all' : 'Stage all', disabled: disabled || (all === 'stageAll' && Boolean(data.conflicts)) }))
    section.append(heading)
    for (const file of data.files.filter(file => file[group])) {
      const row = make('div', 'file row')
      const status = group === 'staged' ? file.xy[0] : group === 'unstaged' ? file.xy[1] : file.xy
      const fileBtn = button('', () => void showDiff(repo, file, group === 'staged'), { cls: 'file-open' })
      fileBtn.title = (file.previous ? file.previous + ' → ' : '') + file.name
      fileBtn.append(make('span', `code mono ${group === 'conflict' || status === 'D' ? 'delete' : status === 'M' ? 'warn' : 'add'}`, status),
        make('span', 'truncate', file.name))
      row.append(fileBtn)
      const action = group === 'staged' ? 'unstage' : 'stage'
      const title = { conflict: 'Stage resolved file ', staged: 'Unstage ', unstaged: 'Stage ' }[group]
      row.append(button(action === 'unstage' ? '−' : '+', () => void change(repo, action, { name: file.name }),
        { cls: 'icon file-icon', title: title + file.name, disabled }))
      section.append(row)
    }
    body.append(section)
  }
  if (data.changed > data.files.length) body.append(make('p', 'empty', `Showing status for the first ${data.files.length} changed files. Bulk staging covers all files.`))
  if (!data.changed) body.append(make('p', 'empty', 'Working tree is clean.'))
}

async function change(repo, action, extras = {}) {
  const entry = cached(repo)
  if (entry.mutating) return false
  entry.mutating = true
  state.error = ''
  renderBody(repo)
  try {
    await request('repo.change', { ...dataFor(repo), action, branch: repo.branch, oid: repo.oid, ...extras })
    if (action === 'commit') entry.draft = ''
    return true
  } catch (error) {
    fail(error)
    return false
  } finally {
    entry.mutating = false
    await refresh(false, true)
  }
}

function renderHistory(body, repo, entry) {
  const filters = make('div', 'actions row')
  const filter = make('select', 'grow')
  filter.setAttribute('aria-label', 'Graph references for ' + repo.name)
  const values = [['all', 'All refs'], ['HEAD', 'Current branch']]
  for (const item of entry.details?.local || []) values.push(['refs/heads/' + item.name, item.name])
  for (const [value, label] of values) {
    const option = make('option', '', label)
    option.value = value
    filter.append(option)
  }
  if (!values.some(([value]) => value === entry.ref) && entry.details) entry.ref = 'all'
  filter.value = entry.ref
  filter.addEventListener('change', () => {
    entry.ref = filter.value
    entry.limit = 40
    entry.graphError = ''
    entry.graph = null
    renderBody(repo)
  })
  filters.append(filter)
  body.append(filters)
  if (!entry.details && !entry.error) void load(repo, entry, 'details')

  const graph = entry.graph
  if (!graph) {
    body.append(make('p', entry.graphError ? 'error' : 'empty', entry.graphError || 'Loading commit graph…'))
    if (!entry.graphError) void load(repo, entry, 'graph')
    return
  }
  if (!graph.commits.length) {
    body.append(make('p', 'empty', 'No commits for this selection.'))
    return
  }
  const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
  const rows = layoutGraph(graph.commits)
  const columns = Math.max(1, ...rows.map(row => row.width))
  const list = make('div', 'graph-list')
  for (const [index, item] of graph.commits.entries()) {
    const isHead = item.oid === repo.oid
    const line = make('div', 'commit-row')
    const lane = make('canvas')
    lane.setAttribute('aria-hidden', 'true')
    const itemButton = button('', () => void showCommit(repo, item), { cls: 'commit-open' })
    itemButton.title = item.subject + '\n' + item.oid
    const refs = make('span', 'refs')
    if (isHead) refs.append(make('span', 'ref head', 'HEAD'))
    for (const ref of item.refs) {
      const label = ref.replace(/^refs\/(heads|remotes|tags)\//, '')
      const chip = make('span', 'ref', label)
      chip.title = ref
      refs.append(chip)
    }
    itemButton.append(make('span', 'subject truncate', item.subject || '(no subject)'),
      make('span', 'muted truncate mono', item.oid.slice(0, 8) + ' · ' + item.author + ' · ' + date.format(item.time)))
    if (refs.childElementCount) itemButton.append(refs)
    line.append(lane, itemButton)
    // Draw against the measured commit row so wrapped branch labels do not break the lanes.
    const onResize = new ResizeObserver(() => {
      if (line.isConnected) drawGraph(lane, rows[index], columns, isHead, line.clientHeight)
      else onResize.disconnect()
    })
    onResize.observe(line)
    list.append(line)
  }
  body.append(list)
  if (graph.more && entry.limit < 200) body.append(button('Load more commits', () => {
    entry.limit = Math.min(200, entry.limit + 40)
    entry.graph = null
    renderBody(repo)
  }, { cls: 'more' }))
  if (graph.more && entry.limit === 200) body.append(make('p', 'empty', 'Showing 200 commits. Choose a branch to narrow the graph.'))
}

function showDialog(title, content, actions = [], wide = false) {
  byId('dialog-title').textContent = title
  byId('dialog-content').replaceChildren(content)
  byId('dialog-error').textContent = ''
  byId('dialog-actions').replaceChildren(...actions, button('Close', () => dialog.close()))
  dialog.classList.toggle('wide', wide)
  if (!dialog.open) dialog.showModal()
}

function submit(label, handler) {
  const node = button(label, async () => {
    node.disabled = true
    byId('dialog-error').textContent = ''
    try {
      await handler()
    } catch (error) {
      byId('dialog-error').textContent = errorText(error)
    } finally {
      node.disabled = false
    }
  }, { cls: 'primary' })
  return node
}

function chooseFolder() {
  const wrapper = make('div')
  const label = make('label', 'muted', 'Absolute folder path')
  const input = make('input')
  input.id = 'root-path'
  input.placeholder = '/path/to/projects'
  input.value = state.snapshot?.manual ? state.snapshot.folder : ''
  label.htmlFor = input.id
  wrapper.append(label, input)
  async function set(folder) {
    await request('scope.set', { folder })
    dialog.close()
    await refresh(true, true)
  }
  showDialog('Repository folder', wrapper, [
    submit('Scan folder', () => set(input.value.trim())),
    button('Follow Orca workspace', () => void set(null).catch(fail))
  ])
  input.focus()
}

function chooseBranch(repo, info) {
  const wrapper = make('div')
  const select = make('select')
  select.setAttribute('aria-label', 'Local branch')
  const placeholder = make('option', '', 'Choose a local branch')
  placeholder.value = ''
  select.append(placeholder)
  for (const item of info.local) {
    const option = make('option', '', item.name + (item.worktree ? ' · checked out' : ''))
    option.value = item.name
    option.disabled = Boolean(item.worktree) || item.name === repo.branch
    option.title = item.worktree
    select.append(option)
  }
  const create = make('input')
  create.placeholder = 'New branch name'
  create.setAttribute('aria-label', 'New branch name')
  wrapper.append(make('p', 'repo-meta', 'Current branch · ' + branchLabel(repo)), select, make('p', 'repo-meta', 'Or create a branch at HEAD'), create)
  showDialog('Branches · ' + repo.name, wrapper, [
    submit('Switch', async () => {
      if (!select.value) throw new Error('Choose a local branch.')
      if (await change(repo, 'switch', { target: select.value })) dialog.close()
      else throw new Error(state.error || 'Git could not switch branches.')
    }),
    submit('Create', async () => {
      if (!create.value.trim()) throw new Error('Enter a branch name.')
      if (await change(repo, 'create', { target: create.value })) dialog.close()
      else throw new Error(state.error || 'Git could not create the branch.')
    })
  ])
}

function chooseRemote(repo, info) {
  const wrapper = make('div')
  const select = make('select')
  select.setAttribute('aria-label', 'Publish remote')
  for (const remote of info.remotes) select.append(make('option', '', remote))
  wrapper.append(make('p', 'repo-meta', `Push ${repo.branch} and configure its upstream.`), select)
  showDialog('Publish branch · ' + repo.name, wrapper, [submit('Publish', async () => {
    if (await change(repo, 'publish', { target: select.value })) dialog.close()
    else throw new Error(state.error || 'Git could not publish the branch.')
  })])
}

function confirmSync(repos) {
  if (!repos.length) return
  const wrapper = make('div')
  const list = make('ul')
  for (const repo of repos) list.append(make('li', '', `${repo.relative === '.' ? repo.name : repo.relative} · ${repo.branch} → ${repo.upstream}`))
  wrapper.append(make('p', 'muted', 'Fetch upstream, fast-forward incoming commits, or push outgoing commits. Diverged branches are skipped.'), list)
  showDialog('Sync ' + repos.length + (repos.length === 1 ? ' repository' : ' repositories'), wrapper, [
    submit('Start sync', async () => {
      await startSync(repos, 'sync', true)
      dialog.close()
    })
  ])
}

async function startSync(repos, action, throwError = false) {
  try {
    state.error = ''
    state.job = await request('sync.start', { folder: state.snapshot.folder, action,
      targets: repos.map(repo => ({ repo: repo.repo, branch: repo.branch })) })
    render()
    scheduleJobPoll()
  } catch (error) {
    if (throwError) throw error
    fail(error)
  }
}

function patchView(data) {
  if (!data.text) return make('p', 'empty', 'No textual diff.')
  const pre = make('pre', 'patch mono')
  pre.tabIndex = 0
  const text = data.text.split('\n')
  let patch = false
  // Keep large diffs responsive and the full line available horizontally.
  for (const line of text.slice(0, 1800)) {
    if (line.startsWith('diff --git ')) patch = true
    const cls = line.startsWith('@@') ? 'hunk' : patch && line.startsWith('+++') ? 'hunk' :
      patch && line.startsWith('---') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'delete' : ''
    pre.append(make('span', cls, line))
  }
  const wrapper = make('div')
  wrapper.append(pre)
  if (data.truncated || text.length > 1800) wrapper.append(make('p', 'muted', 'Preview truncated.'))
  return wrapper
}

let previewSequence = 0
async function showPreview(repo, title, method, payload) {
  const id = ++previewSequence
  const wrapper = make('div')
  const content = make('div', 'muted', 'Loading…')
  wrapper.append(make('p', 'repo-meta mono', `${repo.relative === '.' ? repo.name : repo.relative} · ${branchLabel(repo)}`), content)
  showDialog(title, wrapper, [], true)
  try {
    const data = await request(method, { ...dataFor(repo), ...payload })
    if (id === previewSequence && dialog.open) content.replaceChildren(patchView(data))
  } catch (error) {
    if (id === previewSequence && dialog.open) content.replaceChildren(make('p', 'error', errorText(error)))
  }
}

function showDiff(repo, file, staged) {
  return showPreview(repo, (staged ? 'Staged · ' : 'Working tree · ') + file.name, 'repo.diff', { name: file.name, staged })
}
function showCommit(repo, commit) {
  return showPreview(repo, commit.subject || commit.oid.slice(0, 8), 'repo.commitDetails', { oid: commit.oid })
}

byId('refresh').addEventListener('click', () => void refresh(true, true))
byId('folder').addEventListener('click', chooseFolder)
for (const view of ['changes', 'graph']) {
  byId(view).addEventListener('click', () => {
    state.view = view
    for (const tab of ['changes', 'graph']) byId(tab).setAttribute('aria-pressed', String(state.view === tab))
    render()
  })
}
byId('dialog-form').addEventListener('submit', event => event.preventDefault())
dialog.addEventListener('close', () => { previewSequence++ })

if (window.orca?.plugin) {
  window.orca.on('workspace.changed', () => void refresh())
  window.orca.on('theme', () => { if (state.view === 'graph') render() })
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
  setInterval(() => { if (!document.hidden && !dialog.open) void refresh() }, 9_000)
  void refresh()
} else {
  byId('repos').replaceChildren(make('p', 'empty', 'Open this panel in Orca to access Git repositories.'))
}
