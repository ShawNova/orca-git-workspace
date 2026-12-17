import { button, byId, errorText, hoverTips, make, upload } from './dom.mjs'
import { fuzzyMatch } from './fuzzy.mjs'
import { drawGraph, graphWidth, layoutGraph } from './graph.mjs'
import { mergeView } from './merge-view.mjs'
import { patchLines, sideBySideRows } from './patch.mjs'

const request = (name, data = {}) => window.orca.plugin.request(name, data, { timeoutMs: 60_000 })
const state = { snapshot: null, selected: null, selection: new Set(), changedOnly: false, expanded: new Set(), cache: new Map(),
  fileView: 'list', fileQuery: '', smartCommit: false, pulls: { available: null, signIn: '', results: {}, time: 0, loading: false }, agentKind: 'claude', job: null, refreshing: false, again: false, error: '' }
const dialog = byId('dialog')
const panes = ['repositories', 'worktrees', 'pulls', 'changes', 'graph']
let rememberPanes = false
for (const id of panes) {
  const pane = byId(id)
  const toggle = pane.querySelector('.pane-toggle')
  Object.defineProperty(pane, 'open', {
    get: () => pane.hasAttribute('open'),
    set(value) {
      const open = Boolean(value)
      if (open === pane.hasAttribute('open')) return
      pane.toggleAttribute('open', open)
      toggle.setAttribute('aria-expanded', String(open))
      pane.dispatchEvent(new Event('toggle'))
      if (rememberPanes) {
        void window.orca.storage?.set('panes', Object.fromEntries(panes.map(name => [name, byId(name).open]))).catch(() => {})
      }
    }
  })
  toggle.addEventListener('click', () => { pane.open = !pane.open })
}
const changeSlots = new Map()

const dataFor = repo => ({ repo: repo.repo, folder: state.snapshot.folder })
const branchLabel = repo => repo.branch || (repo.oid ? 'Detached · ' + repo.oid.slice(0, 8) : 'No branch')
const busy = repo => repo.busy || state.job?.remaining?.includes(repo.repo)
const eligible = repo => repo.branch && repo.upstream && !repo.changed && !repo.error && !busy(repo)

function cached(repo) {
  if (!state.cache.has(repo.repo)) state.cache.set(repo.repo, { ref: 'compare', limit: 40, draft: '', graphScroll: 0, fileQuery: '', collapsed: new Set(), folded: new Set() })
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
      state.selected = null
      state.selection.clear()
      state.expanded.clear()
      state.changedOnly = false
      state.job = null
    }
    for (const repo of state.selection) if (!snapshot.repos.some(item => item.repo === repo)) state.selection.delete(repo)
    // A folder with a single repository has nothing to choose, so it starts open.
    if (folderChanged && snapshot.repos.length === 1 && !snapshot.repos[0].error) {
      state.selection.add(snapshot.repos[0].repo)
      state.expanded.add(snapshot.repos[0].repo)
      byId('changes').open = true
    }
    if (!state.selection.has(state.selected)) state.selected = [...state.selection].at(-1) ?? null
    const different = JSON.stringify(state.snapshot) !== JSON.stringify(snapshot)
    if (different || reloadDetails) {
      for (const repo of snapshot.repos) {
        const previous = state.snapshot?.repos.find(item => item.repo === repo.repo)
        const entry = state.cache.get(repo.repo)
        if (!entry) continue
        if (reloadDetails || JSON.stringify(previous) !== JSON.stringify(repo)) {
          entry.details = null
          entry.error = ''
          entry.trees = null
          entry.treesError = ''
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
    void loadPulls(rescan)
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
  const root = byId('repos')
  overview.replaceChildren()
  root.replaceChildren()
  const panel = byId('workspace-details')
  panel.hidden = !snapshot.repos.length
  if (!snapshot.repos.length) {
    const text = snapshot.reason || (snapshot.folder ? 'No Git repositories found in this folder.' : 'Open an Orca workspace or choose a folder to scan.')
    root.append(make('p', 'empty', text))
    return
  }

  const candidates = snapshot.repos.filter(eligible)
  byId('repositories-count').textContent = String(snapshot.repos.length)
  const title = byId('repositories-actions')
  title.replaceChildren()
  if (snapshot.repos.length > 1) {
    const changed = snapshot.repos.filter(repo => repo.changed > 0)
    const toggle = button(state.changedOnly ? 'Show all' : 'Changed · ' + changed.length, () => {
      state.changedOnly = !state.changedOnly
      if (state.changedOnly) {
        // Focusing on changes shows every repository that has some, side by side.
        state.selection = new Set(changed.map(repo => repo.repo))
        if (!state.selection.has(state.selected)) state.selected = changed[0]?.repo ?? null
        state.expanded = new Set(state.selection)
        byId('changes').open = true
      } else state.selection = new Set(state.selected ? [state.selected] : [])
      render()
      byId('filter-repositories')?.focus({ preventScroll: true })
    }, { cls: 'quiet-button repository-filter', disabled: !state.changedOnly && !changed.length,
      title: state.changedOnly ? 'Show every repository' : 'Show and select only repositories with changes' })
    toggle.id = 'filter-repositories'
    toggle.setAttribute('aria-pressed', String(state.changedOnly))
    title.append(toggle)
    const count = candidates.length
    title.append(button(state.job?.pending ? `Syncing ${state.job.remaining.length}…` : 'Sync all',
      () => confirmSync(candidates),
      { cls: 'quiet-button sync-all', title: state.job?.pending ? 'Sync in progress'
        : `Sync all: fetch, then fast-forward or push the ${count} ${count === 1 ? 'repository' : 'repositories'} that are clean and track an upstream`,
        disabled: state.job?.pending || !count }))
  }
  if (snapshot.agents?.length) overview.append(renderAgents(snapshot.agents))
  if (state.job) overview.append(renderSyncSummary(state.job))
  const shown = snapshot.repos.filter(repo => !state.changedOnly || repo.changed > 0)
  for (const repo of state.selection) if (!shown.some(item => item.repo === repo)) state.selection.delete(repo)
  if (!state.selection.has(state.selected)) state.selected = [...state.selection].at(-1) ?? null
  if (shown.length) overview.append(makeColumnLabels())
  for (const repo of shown) root.append(renderRepo(repo))
  if (!shown.length) root.append(make('p', 'empty', 'No repositories with changes.'))
  panel.hidden = !shown.length
  renderBody(selected())
}

const agentStates = { working: 'working', blocked: 'needs you', waiting: 'needs you', done: 'done' }

// The agents of the focused Orca workspace; pressing one shows its terminal.
function renderAgents(agents) {
  const strip = make('div', 'agents row')
  strip.setAttribute('aria-label', 'Agents in this workspace')
  strip.append(make('span', 'muted', 'Agents'))
  const reachable = Boolean(state.snapshot?.host?.focusTerminal)
  for (const agent of agents) {
    const name = agent.title || agent.agent || 'Agent'
    const label = agentStates[agent.state] || agent.state
    const chip = button('', async () => {
      try {
        await request('agent.focus', { terminal: agent.terminal })
      } catch (error) {
        fail(error)
      }
    }, { cls: 'agent-chip', disabled: !reachable || !agent.terminal,
      title: [name, agent.agent, label, reachable ? 'Show its terminal' : ''].filter(Boolean).join(' · ') })
    chip.append(make('span', 'agent-dot agent-' + agent.state), make('span', 'truncate', name), make('span', 'muted', label))
    strip.append(chip)
  }
  return strip
}

const syncVerbs = { sync: 'Sync', fetch: 'Fetch', fetchAll: 'Fetch (Prune)', pull: 'Pull', pullRebase: 'Pull (Rebase)',
  pullMerge: 'Pull (Merge)', push: 'Push', forcePush: 'Force Push' }

function renderSyncSummary(job) {
  const counts = { success: 0, skipped: 0, error: 0 }
  for (const result of job.results) counts[result.outcome]++
  const label = make('div', 'sync-summary row')
  label.setAttribute('role', 'status')
  label.append(make('span', 'muted', syncVerbs[job.action] || 'Sync'))
  if (job.pending) label.append(make('span', 'muted', job.remaining.length + ' running'))
  if (counts.success) label.append(make('span', 'up', counts.success + ' succeeded'))
  if (counts.skipped) label.append(make('span', 'warn', counts.skipped + ' skipped'))
  if (counts.error) label.append(make('span', 'error', counts.error + ' failed'))
  return label
}

function makeColumnLabels() {
  const row = make('div', 'repo-columns repo-grid muted')
  row.setAttribute('aria-hidden', 'true')
  row.append(make('span', '', 'Repository'), make('span', '', 'Branch'), make('span', '', 'Status'))
  return row
}

function selected() {
  return state.snapshot?.repos.find(repo => repo.repo === state.selected)
}

function renderRepo(repo) {
  const name = make('span', 'repo-name truncate', repo.name)
  if (repo.linked) {
    const badge = make('span', 'worktree-badge', 'worktree')
    badge.title = 'Linked worktree of ' + repo.family.replace(/\/\.git$/, '')
    name.append(badge)
  }
  const branch = make('span', 'repo-branch mono truncate', repo.error ? '—' : branchLabel(repo))
  const status = make('span', 'repo-status')
  const labels = []
  function flag(text, description, cls = '') {
    const node = make('span', cls, text)
    node.title = description
    status.append(node)
    labels.push(description)
  }
  const result = state.job?.results?.find(item => item.repo === repo.repo)
  if (repo.error) flag('Error', repo.error, 'error')
  else {
    if (busy(repo)) flag('…', 'Git action in progress', 'muted')
    if (result) {
      const outcome = { success: ['✓', 'up'], skipped: ['!', 'warn'], error: ['×', 'error'] }[result.outcome]
      if (outcome) flag(outcome[0], result.message, outcome[1])
    }
    const agent = { working: ['working', 'An agent is working in this workspace'], permission: ['blocked', 'An agent in this workspace needs you'],
      done: ['done', 'An agent finished in this workspace'] }[repo.workspace?.state]
    if (agent && (repo.workspace.state !== 'done' || repo.workspace.unread)) flag('', agent[1], 'agent-dot agent-' + agent[0])
    if (repo.conflicts) flag('!' + repo.conflicts, repo.conflicts + ' conflicts', 'error')
    if (repo.changed && !repo.conflicts) {
      const details = [
        repo.staged && repo.staged + ' staged',
        repo.unstaged && repo.unstaged + ' unstaged'
      ].filter(Boolean).join(', ')
      flag(String(repo.changed), details || repo.changed + ' changed files', 'change-count')
    }
    const pull = pullOf(repo)
    if (pull) flag('#' + pull.number, pullSummary(pull), 'pull-flag ' + pullTone(pull))
    if (repo.behind) flag('↓' + repo.behind, repo.behind + ' incoming commits', 'down')
    if (repo.ahead) flag('↑' + repo.ahead, repo.ahead + ' outgoing commits', 'up')
    if (repo.ahead && repo.behind) labels.push('Branches diverged')
    if (!labels.length && !repo.upstream && repo.branch) flag('Local', 'No upstream', 'muted')
    if (!labels.length) flag('—', 'Clean', 'muted')
  }
  const row = button('', event => {
    // A click selects one repository and a second click lets go of it; Cmd/Ctrl-click adds or removes one.
    const chosen = state.selection.has(repo.repo)
    if (event.metaKey || event.ctrlKey) {
      if (chosen) state.selection.delete(repo.repo)
      else state.selection.add(repo.repo)
    } else if (chosen && state.selection.size === 1) state.selection.clear()
    else state.selection = new Set([repo.repo])
    state.selected = state.selection.has(repo.repo) ? repo.repo : [...state.selection].at(-1) ?? null
    // Changes opens on what was chosen; with nothing chosen it lists every repository, folded.
    state.expanded = new Set(state.selection)
    if (state.selection.size) byId('changes').open = true
    for (const item of byId('repos').children) {
      item.setAttribute('aria-pressed', String(state.selection.has(item.dataset.repo)))
      item.classList.toggle('primary-repo', item.dataset.repo === state.selected)
    }
    renderBody(selected())
    changeSlots.get(repo.repo)?.block.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, { cls: 'repo-grid repo-row' })
  row.dataset.repo = repo.repo
  row.classList.toggle('primary-repo', state.selected === repo.repo)
  row.setAttribute('aria-pressed', String(state.selection.has(repo.repo)))
  row.setAttribute('aria-label', [repo.name, branch.textContent, ...labels].join(', '))
  row.title = [repo.repo, repo.upstream ? `Tracks ${repo.upstream}` : '', ...labels,
    'Click to show its changes, click again to close · Cmd/Ctrl-click to show several'].filter(Boolean).join('\n')
  row.append(name, branch, status)
  return row
}

function current(repo) {
  return state.snapshot?.repos.find(item => item.repo === repo.repo)
}

async function load(repo, entry, kind) {
  const graph = kind === 'graph'
  const loading = kind + 'Loading'
  const failure = { graph: 'graphError', details: 'error', trees: 'treesError' }[kind]
  if (entry[loading]) return
  entry[loading] = true
  const scope = dataFor(repo)
  const viewParameters = graph ? { ref: entry.ref, limit: entry.limit } : {}
  try {
    const method = { graph: 'repo.history', details: 'repo.status', trees: 'repo.worktrees' }[kind]
    const value = await request(method, { ...scope, ...viewParameters })
    if (graph && (entry.ref !== viewParameters.ref || entry.limit !== viewParameters.limit)) return
    entry[kind] = value
  } catch (error) {
    entry[failure] = errorText(error)
  } finally {
    entry[loading] = false
    const live = current(repo)
    if (state.snapshot?.folder === scope.folder && live) {
      if (kind === 'details') fillChangesRepo(live)
      if (state.selected === repo.repo && kind === 'trees') renderWorktreesPane(live)
      else if (state.selected === repo.repo) renderGraphPane(live)
    }
  }
}

function renderBody(repo) {
  renderWorktreesPane(repo)
  renderPullsPane(repo)
  renderChangesPane()
  renderGraphPane(repo)
}

const chooseHint = what => make('p', 'empty', `Click a repository above to see its ${what}.`)

function renderGraphPane(repo) {
  const graph = byId('graph-body')
  byId('graph-scope').textContent = repo?.name || ''
  graph.replaceChildren()
  if (!byId('graph').open) return
  if (!repo) graph.append(chooseHint('commit graph'))
  else if (!repo.error) renderHistory(graph, repo, cached(repo))
}

function shownRepos() {
  return state.snapshot?.repos.filter(repo => !state.changedOnly || repo.changed > 0) || []
}

function renderChangesPane() {
  const root = byId('changes-body')
  const currentScroll = root.scrollTop
  const focused = document.activeElement
  const focus = root.contains(focused) && focused?.dataset.field
    ? { repo: focused.dataset.repo, field: focused.dataset.field, start: focused.selectionStart, end: focused.selectionEnd } : null
  const all = shownRepos()
  const chosen = all.filter(repo => state.selection.has(repo.repo))
  // With nothing selected, every repository and worktree is listed, each folded until asked for.
  const repos = chosen.length ? chosen : all
  const query = state.fileQuery.trim()
  const total = repos.reduce((sum, repo) => sum + (repo.changed || 0), 0)
  byId('changes-count').textContent = total ? String(total) : ''
  byId('changes-scope').textContent = chosen.length === 1 ? chosen[0].name : chosen.length ? chosen.length + ' repositories'
    : all.length > 1 ? 'All repositories' : ''
  for (const view of ['list', 'tree']) byId('view-' + view).setAttribute('aria-pressed', String(state.fileView === view))
  const filter = byId('changes-filter')
  filter.hidden = !total && !query
  filter.placeholder = repos.length > 1 ? `Filter changed files in ${repos.length} repositories` : 'Filter changed files'
  root.replaceChildren()
  changeSlots.clear()
  if (!byId('changes').open) return
  if (!all.length) root.append(chooseHint('changes'))
  for (const repo of repos) {
    // A filter only has something to find where there are changes.
    if (query && !repo.changed) continue
    const block = make('article', 'change-repo')
    const header = make('div', 'change-repo-header row')
    const heading = button('', () => {
      if (state.fileQuery.trim()) return
      if (state.expanded.has(repo.repo)) state.expanded.delete(repo.repo)
      else state.expanded.add(repo.repo)
      fillChangesRepo(repo)
    }, { cls: 'change-repo-toggle row grow' })
    const caret = make('span', 'group-chevron')
    caret.setAttribute('aria-hidden', 'true')
    heading.append(caret, make('span', 'truncate', repo.name))
    if (repo.linked) heading.append(make('span', 'worktree-badge', 'worktree'))
    const count = make('span', 'section-count', repo.changed ? String(repo.changed) : '')
    heading.append(count)
    heading.title = [repo.repo, repo.error || (repo.changed ? repo.changed + ' changed files' : 'No changes')].join('\n')
    const branch = make('span', 'change-repo-branch mono truncate', repo.error ? '—' : branchLabel(repo))
    branch.title = repo.upstream ? 'Tracks ' + repo.upstream : branch.textContent
    const actions = make('div', 'repo-actions row')
    header.append(heading, branch, actions)
    const body = make('div', 'change-repo-body')
    block.append(header, body)
    root.append(block)
    changeSlots.set(repo.repo, { block, heading, actions, body, count, matches: null })
    fillChangesRepo(repo)
  }
  summariseFilter()
  root.scrollTop = currentScroll
  if (focus) {
    const field = changeSlots.get(focus.repo)?.body.querySelector(`[data-field="${focus.field}"]`)
    if (field && !field.disabled) {
      field.focus({ preventScroll: true })
      field.setSelectionRange(focus.start, focus.end)
    }
  }
}

/** While a filter is typed: how many files match across the repositories shown, and a line when none do. */
function summariseFilter() {
  const query = state.fileQuery.trim()
  byId('changes-empty')?.remove()
  if (!query || !byId('changes').open) return
  const slots = [...changeSlots.values()]
  const waiting = slots.some(slot => slot.matches === null)
  const found = slots.reduce((sum, slot) => sum + (slot.matches || 0), 0)
  const total = [...changeSlots.keys()].reduce((sum, repo) => sum + (state.snapshot.repos.find(item => item.repo === repo)?.changed || 0), 0)
  byId('changes-count').textContent = `${found}/${total}`
  if (!found && !waiting) {
    const none = make('p', 'empty', `No changed file matches “${query}”.`)
    none.id = 'changes-empty'
    byId('changes-body').append(none)
  }
}

function fillChangesRepo(repo) {
  const slot = changeSlots.get(repo.repo)
  if (!slot) return
  const { block, heading, actions, body } = slot
  const query = state.fileQuery.trim()
  // A filter opens every repository it finds something in, and shows only those files.
  const expanded = query ? true : state.expanded.has(repo.repo)
  heading.setAttribute('aria-expanded', String(expanded))
  body.hidden = !expanded
  body.replaceChildren()
  actions.replaceChildren()
  if (!expanded) return
  const entry = cached(repo)
  if (repo.error) {
    body.append(make('p', 'error', repo.error))
    slot.matches = 0
    return
  }
  if (query) {
    const data = entry.details
    if (!data) {
      body.append(make('p', entry.error ? 'error' : 'empty', entry.error || 'Reading changes…'))
      slot.matches = entry.error ? 0 : null
      if (!entry.error) void load(repo, entry, 'details')
    } else {
      const files = make('div', 'change-groups')
      slot.matches = renderChangeGroups(files, repo, data, entry, busy(repo) || entry.mutating, query)
      slot.count.textContent = `${slot.matches}/${data.files.length}`
      block.hidden = !slot.matches
      body.append(files)
    }
    summariseFilter()
    return
  }
  const result = state.job?.results?.find(item => item.repo === repo.repo)
  if (result) body.append(make('p', `result ${{ success: 'up', skipped: 'warn', error: 'error' }[result.outcome]}`, result.message))
  if (busy(repo)) body.append(make('p', 'result muted', 'Git action in progress…'))
  renderChanges(body, repo, entry, actions)
}

function renderChanges(body, repo, entry, actions) {
  const data = entry.details
  if (!data) {
    body.append(make('p', entry.error ? 'error' : 'empty', entry.error || 'Reading changes…'))
    if (!entry.error) void load(repo, entry, 'details')
    return
  }
  if (data.inProgress) body.append(make('p', 'result warn', 'Git operation in progress.'))
  const disabled = busy(repo) || entry.mutating
  actions.append(button('⑂', () => chooseBranch(repo, data), { cls: 'icon', title: 'Switch or create branch', disabled }))
  const tracked = Boolean(repo.upstream && repo.branch)
  const publish = Boolean(!repo.upstream && repo.branch && repo.oid && data.remotes.length)
  const incoming = repo.behind ? ' ↓' + repo.behind : ''
  const outgoing = repo.ahead ? ' ↑' + repo.ahead : ''
  const diverged = Boolean(repo.ahead && repo.behind)
  const networkBusy = disabled || Boolean(state.job?.pending)
  if (tracked) {
    actions.append(button('↓', () => startSync([repo], 'fetch'), { cls: 'icon', title: 'Fetch from upstream', disabled: networkBusy }))
    actions.append(button('↻', () => confirmSync([repo]), { cls: 'icon', title: 'Sync this repository', disabled: networkBusy || !eligible(repo) }))
  }
  actions.append(button('⋯', () => openChangesMenu(repo, data, entry), { cls: 'icon', title: 'More source control actions', disabled }))
  if (diverged) {
    const banner = make('div', 'result warn diverged row')
    banner.append(make('span', 'grow', `Diverged from ${repo.upstream}: ↓${repo.behind} ↑${repo.ahead}.`))
    const blocked = networkBusy || Boolean(data.changed)
    const title = data.changed ? 'Commit or stash changes first' : ''
    banner.append(
      button('Rebase…', () => confirmSync([repo], 'pullRebase'), { cls: 'quiet-button', disabled: blocked, title: title || 'Pull (Rebase): replay local commits on top of upstream' }),
      button('Merge…', () => confirmSync([repo], 'pullMerge'), { cls: 'quiet-button', disabled: blocked, title: title || 'Pull (Merge): merge upstream into this branch' }))
    body.append(banner)
  }

  const composer = make('div', 'composer')
  const commitBox = make('textarea')
  commitBox.placeholder = 'Message (⌘/Ctrl+Enter to commit)'
  commitBox.setAttribute('aria-label', 'Commit message for ' + repo.name)
  commitBox.maxLength = 10000
  commitBox.dataset.repo = repo.repo
  commitBox.dataset.field = 'message'
  commitBox.value = entry.draft
  commitBox.disabled = disabled
  // Commit is there only while there is something to commit; a clean branch offers what is left to do with it, if anything.
  const canSync = Boolean(tracked && !data.changed && (incoming || outgoing) && !diverged)
  const showPublish = publish && !data.changed
  const other = canSync || showPublish
  const commitBtn = button(canSync ? 'Sync Changes' + incoming + outgoing : showPublish ? 'Publish Branch' : 'Commit', () => {
    if (canSync) confirmSync([repo])
    else if (showPublish) chooseRemote(repo, data)
    else if (data.staged) void change(repo, 'commit', { text: entry.draft })
    else smartCommit(repo, data, entry)
  }, { cls: 'primary commit' })
  const updateCommit = () => {
    const reason = other ? '' : data.conflicts ? 'Resolve the conflicts before committing'
      : !entry.draft.trim() ? 'Type a commit message first' : ''
    commitBtn.disabled = disabled || (other ? networkBusy : Boolean(reason))
    commitBtn.title = canSync ? 'Sync changes with ' + repo.upstream : showPublish ? 'Publish ' + repo.branch
      : reason || (data.staged ? `Commit the staged changes on ${branchLabel(repo)}`
        : `Stage all ${data.changed} changes and commit them on ${branchLabel(repo)}: nothing is staged`)
  }
  updateCommit()
  commitBox.addEventListener('input', () => {
    entry.draft = commitBox.value
    updateCommit()
  })
  commitBox.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !other && !commitBtn.disabled) {
      event.preventDefault()
      commitBtn.click()
    }
  })
  if (data.changed) composer.append(commitBox)
  if (data.changed || other) composer.append(commitBtn)
  if (composer.childElementCount) body.append(composer)

  const files = make('div', 'change-groups')
  renderChangeGroups(files, repo, data, entry, disabled, '')
  body.append(files)
  if (!data.changed) body.append(make('p', 'empty', 'No changes.'))
  if (data.changed > data.files.length) body.append(make('p', 'empty', `Showing the first ${data.files.length} changed files. Bulk staging applies to all files.`))
}

// VS Code's "smart commit": with nothing staged, Commit takes every change, after asking once.
function smartCommit(repo, data, entry) {
  if (state.smartCommit) {
    void change(repo, 'commitAll', { text: entry.draft })
    return
  }
  const wrapper = make('div', 'stash-form')
  const always = make('input')
  always.type = 'checkbox'
  const label = make('label', 'stash-index row')
  label.append(always, 'Always do this when nothing is staged')
  wrapper.append(make('p', 'repo-meta',
    `Nothing is staged in ${repo.name}. Stage all ${data.changed} changes, untracked files included, and commit them?`), label)
  showDialog('Commit all changes · ' + repo.name, wrapper, [submit('Commit All', async () => {
    if (always.checked) {
      state.smartCommit = true
      void window.orca.storage?.set('smart-commit', true).catch(() => {})
    }
    if (await change(repo, 'commitAll', { text: entry.draft })) dialog.close()
    else throw new Error(state.error || 'Git could not commit the changes.')
  })])
}

const collation = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function renderChangeGroups(root, repo, data, entry, disabled, query) {
  root.replaceChildren()
  // Matched letters, by file, for the rows to highlight.
  const marks = new Map()
  const files = data.files.filter(file => {
    if (!query) return true
    const found = fuzzyMatch(file.name, query) || (file.previous && fuzzyMatch(file.previous, query) ? [] : null)
    if (found) marks.set(file.name, found)
    return Boolean(found)
  }).sort((a, b) => collation.compare(a.name, b.name))
  const groups = [
    { title: 'Merge conflicts', key: 'conflict', count: data.conflicts },
    { title: 'Staged changes', key: 'staged', count: data.staged, action: 'unstageAll', actionLabel: 'Unstage all' },
    { title: 'Changes', key: 'unstaged', count: data.unstaged, action: 'stageAll', actionLabel: 'Stage all' }
  ]
  for (const { title, key, count, action, actionLabel } of groups) {
    if (!count) continue
    const matches = files.filter(file => file[key])
    if (query && !matches.length) continue
    const section = make('section', 'change-group')
    const heading = make('div', 'group-title row')
    const rows = make('div', 'file-rows')
    const trigger = button('', () => {
      if (entry.collapsed.has(key)) entry.collapsed.delete(key)
      else entry.collapsed.add(key)
      updateGroup()
    }, { cls: 'group-toggle grow row' })
    function updateGroup() {
      rows.hidden = entry.collapsed.has(key) && !query
      trigger.setAttribute('aria-expanded', String(!rows.hidden))
    }
    trigger.disabled = Boolean(query)
    trigger.append(make('span', 'group-chevron'), make('span', '', title),
      make('span', 'section-count', query ? `${matches.length}/${count}` : String(count)))
    heading.append(trigger)
    if (key === 'conflict' && state.snapshot?.host?.launchAgent) heading.append(button('✦', () => askAgent(repo, data, 'conflicts'), {
      cls: 'icon group-icon', title: 'Ask an agent to resolve these conflicts…', disabled }))
    if (key === 'unstaged') heading.append(button('↶', () => confirmDiscardAll(repo, data), {
      cls: 'icon group-icon', title: 'Discard all changes…', disabled: disabled || Boolean(data.conflicts) || Boolean(data.inProgress) }))
    if (action) heading.append(button(action === 'stageAll' ? '+' : '−', () => void change(repo, action), {
      cls: 'icon group-icon', title: actionLabel, disabled: disabled || (action === 'stageAll' && Boolean(data.conflicts))
    }))
    if (state.fileView === 'tree') renderFileTree(rows, repo, matches, key, disabled, entry, marks)
    else for (const file of matches) rows.append(renderChangedFile(repo, file, key, disabled, marks.get(file.name)))
    updateGroup()
    section.append(heading, rows)
    root.append(section)
  }
  return files.length
}

function renderFileTree(root, repo, files, group, disabled, entry, marks) {
  const top = { dirs: new Map(), files: [] }
  for (const file of files) {
    let node = top
    for (const part of file.name.split('/').slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] })
      node = node.dirs.get(part)
    }
    node.files.push(file)
  }
  const under = node => [...node.files, ...[...node.dirs.values()].flatMap(under)]
  function draw(parent, node, prefix, depth) {
    const dirs = [...node.dirs].sort(([a], [b]) => collation.compare(a, b))
    for (let [name, child] of dirs) {
      // A folder whose only content is another folder shares its row, as VS Code's compact folders do.
      while (!child.files.length && child.dirs.size === 1) {
        const [[next, inner]] = child.dirs
        name += '/' + next
        child = inner
      }
      const path = prefix + name + '/'
      const key = group + ':' + path
      const contents = under(child)
      const folder = make('div', 'tree-folder')
      const row = make('div', 'file row tree-row')
      row.style.setProperty('--depth', depth)
      const children = make('div', 'tree-children')
      const toggle = button('', () => {
        if (entry.folded.has(key)) entry.folded.delete(key)
        else entry.folded.add(key)
        sync()
      }, { cls: 'file-open tree-toggle' })
      toggle.title = path
      toggle.append(make('span', 'group-chevron'), make('span', 'file-name truncate grow', name),
        make('span', 'section-count', String(contents.length)))
      function sync() {
        // A filter shows what it found, whatever was folded before.
        const open = marks.size > 0 || !entry.folded.has(key)
        children.hidden = !open
        toggle.setAttribute('aria-expanded', String(open))
      }
      row.append(toggle)
      if (group !== 'conflict') {
        const staged = group === 'staged'
        row.append(button(staged ? '−' : '+', () => void change(repo, staged ? 'unstage' : 'stage', { names: contents.map(file => file.name) }),
          { cls: 'icon file-icon', title: `${staged ? 'Unstage' : 'Stage'} ${contents.length} files in ${path}`, disabled }))
      }
      folder.append(row, children)
      parent.append(folder)
      draw(children, child, path, depth + 1)
      sync()
    }
    for (const file of node.files) {
      const row = renderChangedFile(repo, file, group, disabled, marks.get(file.name))
      row.classList.add('tree-row', 'tree-file')
      row.style.setProperty('--depth', depth)
      parent.append(row)
    }
  }
  draw(root, top, '', 0)
}

function menuBuilder() {
  const options = make('div', 'change-menu')
  return {
    options,
    heading: label => options.append(make('h3', 'menu-heading', label)),
    option(label, execute, disabled = false, opensDialog = false, title = '') {
      options.append(button(label, () => {
        if (!opensDialog) dialog.close()
        execute()
      }, { cls: 'quiet-button', disabled, title }))
    }
  }
}

function openChangesMenu(repo, data, entry) {
  const { options, heading, option } = menuBuilder()
  const network = Boolean(state.job?.pending)
  const tracked = Boolean(repo.upstream && repo.branch)
  const conflicts = Boolean(data.conflicts)
  const working = Boolean(data.inProgress)
  if (['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].includes(data.inProgress)) {
    heading('Operation in progress')
    option('Continue Operation', () => void change(repo, 'continueOperation'), conflicts)
    option('Abort Operation…', () => confirmChange(repo, 'abortOperation', 'Abort operation',
      'Abort the in-progress Git operation in this repository. Resolution edits from this operation may be lost.', 'Abort'), false, true)
  }
  heading('Commit')
  const ready = Boolean(data.staged) && !conflicts && Boolean(entry.draft.trim())
  option('Commit All…', () => confirmCommit(repo, 'commitAll', entry), !data.changed || conflicts, true)
  option('Commit (Signed Off)', () => void change(repo, 'commit', { text: entry.draft, signoff: true }), !ready, false,
    'Commit staged changes and add a Signed-off-by line')
  for (const [label, next] of [['Commit & Push', 'push'], ['Commit & Sync', 'sync']]) {
    option(label, async () => {
      if (await change(repo, 'commit', { text: entry.draft }) && current(repo)) void startSync([current(repo)], next)
    }, !ready || !tracked || network)
  }
  option('Commit Staged (Amend)…', () => confirmCommit(repo, 'amend', entry), !repo.oid || working, true)
  option('Commit Empty…', () => confirmCommit(repo, 'commitEmpty', entry), !repo.branch || Boolean(data.staged) || conflicts || working, true)
  option('Undo Last Commit…', () => confirmChange(repo, 'undoCommit', 'Undo last commit',
    'Move the current branch back one commit and keep the change staged.', 'Undo Commit'),
  !repo.oid || working || Boolean(data.staged), true)

  heading('Changes')
  option(state.fileView === 'list' ? 'View as Tree' : 'View as List', () => setFileView(state.fileView === 'list' ? 'tree' : 'list'))
  option('Stage All Changes', () => void change(repo, 'stageAll'), !data.unstaged || conflicts)
  option('Unstage All Changes', () => void change(repo, 'unstageAll'), !data.staged)
  option('Discard All Changes…', () => confirmDiscardAll(repo, data), !data.unstaged || conflicts || working, true)

  heading('Pull, Push')
  option('Fetch', () => void startSync([repo], 'fetch'), !tracked || network)
  option('Fetch (Prune) from All Remotes', () => void startSync([repo], 'fetchAll'), !data.remotes.length || network, false,
    'Fetch every remote and drop remote-tracking branches that were deleted there')
  option('Pull…', () => confirmSync([repo], 'pull'), !tracked || network, true)
  option('Pull (Rebase)…', () => confirmSync([repo], 'pullRebase'), !tracked || network, true)
  option('Pull (Merge)…', () => confirmSync([repo], 'pullMerge'), !tracked || network, true)
  option('Push…', () => confirmSync([repo], 'push'), !tracked || network, true)
  option('Force Push…', () => confirmSync([repo], 'forcePush'), !tracked || network || !repo.behind, true,
    repo.behind ? 'Replace the upstream branch with this one' : 'Only needed when upstream has commits this branch does not')
  option('Push Tags…', () => chooseRemote(repo, data, 'pushTags'), !data.remotes.length, true)

  heading('Branches, Remotes')
  option('Branches and Tags…', () => chooseBranch(repo, data), false, true)
  option('Remotes…', () => void openRemotes(repo), false, true)

  heading('Stash')
  option('Stash Changes…', () => chooseStashMode(repo, data), !data.changed || conflicts, true)
  option('Manage Stashes…', () => void openStashes(repo), false, true)

  if (state.snapshot?.host?.launchAgent) {
    heading('Agent')
    option('Ask Agent to Resolve Conflicts…', () => askAgent(repo, data, 'conflicts'), !conflicts, true)
    option('Ask Agent to Review Changes…', () => askAgent(repo, data, 'review'), !data.changed, true)
    option('Ask Agent…', () => askAgent(repo, data, 'free'), false, true)
  }

  heading('History, Worktrees')
  option('File History…', () => chooseFileHistory(repo), false, true)
  option('Worktrees…', () => {
    selectRepo(repo)
    byId('worktrees').open = true
    byId('worktrees').scrollIntoView({ block: 'nearest' })
  })
  option('New Worktree…', () => createWorktree(repo), false, true)
  showDialog('Source Control · ' + repo.name, options)
}

function agentPicker(none = '') {
  const select = make('select')
  select.setAttribute('aria-label', 'Agent')
  if (none) {
    const off = make('option', '', none)
    off.value = ''
    select.append(off)
  }
  for (const kind of state.snapshot?.agentKinds || []) select.append(make('option', '', kind))
  if (!none) select.value = state.agentKind
  select.addEventListener('change', () => {
    if (!select.value) return
    state.agentKind = select.value
    void window.orca.storage?.set('agent-kind', select.value).catch(() => {})
  })
  return select
}

const operations = { MERGE_HEAD: 'merge', 'rebase-merge': 'rebase', 'rebase-apply': 'rebase', CHERRY_PICK_HEAD: 'cherry-pick', REVERT_HEAD: 'revert' }

function agentPrompt(repo, data, kind) {
  const where = `the Git repository at ${repo.repo} (branch ${branchLabel(repo)})`
  if (kind === 'conflicts') {
    const operation = operations[data.inProgress] || 'merge'
    const files = data.files.filter(file => file.conflict).map(file => '- ' + file.name)
    return [`Resolve the Git conflicts of the ${operation} in progress in ${where}.`, '',
      'Conflicted files:', ...files, '',
      'For each file, read both sides and the code around them, keep the intent of both where they are compatible, and remove every conflict marker. Run the project\'s checks if they are quick. Stage each file you resolved with `git add`.', '',
      `Do not commit, and do not continue or abort the ${operation}. Stop when the files are staged and summarise what you chose for each conflict so I can review it.`].join('\n')
  }
  if (kind === 'review') {
    return [`Review the uncommitted changes in ${where}: run \`git status\`, \`git diff\` and \`git diff --cached\` there.`, '',
      'Report, most serious first: bugs, behaviour changes that look unintended, missing tests, and anything that should not be committed (secrets, debug code, generated files).', '',
      'Do not modify, stage or commit anything.'].join('\n')
  }
  return `In ${where}:\n\n`
}

function askAgent(repo, data, kind) {
  const wrapper = make('div', 'stash-form')
  const agent = agentPicker()
  const prompt = make('textarea', 'agent-prompt')
  prompt.setAttribute('aria-label', 'Prompt for the agent')
  prompt.maxLength = 8000
  prompt.value = agentPrompt(repo, data, kind)
  const show = make('input')
  show.type = 'checkbox'
  show.checked = true
  const showLabel = make('label', 'stash-index row')
  showLabel.append(show, 'Show the agent\'s terminal')
  wrapper.append(make('p', 'repo-meta', 'Starts an agent in the Orca workspace that holds this repository and sends it this prompt.'), agent, prompt)
  if (state.snapshot?.host?.focusTerminal) wrapper.append(showLabel)
  const title = { conflicts: 'Resolve conflicts with an agent', review: 'Review changes with an agent', free: 'Ask an agent' }[kind]
  showDialog(title + ' · ' + repo.name, wrapper, [submit('Start Agent', async () => {
    if (!prompt.value.trim()) throw new Error('Write what the agent should do.')
    const result = await request('agent.start', { ...dataFor(repo), agent: agent.value, prompt: prompt.value, show: show.checked })
    showDialog(title + ' · ' + repo.name, make('p', 'repo-meta',
      `${agent.value} started in the workspace ${result.workspace}.${result.focused ? '' : ' Find it in that workspace\'s terminals.'}`))
    void refresh()
  })], true)
  if (kind === 'free') prompt.setSelectionRange(prompt.value.length, prompt.value.length)
  prompt.focus()
}

async function openGuard() {
  const wrapper = make('div', 'stash-form')
  wrapper.append(make('p', 'muted', 'Reading the rules…'))
  showDialog('Agent guardrails', wrapper)
  let data
  try {
    data = await request('guard.get')
  } catch (error) {
    if (wrapper.isConnected) wrapper.replaceChildren(make('p', 'error', errorText(error)))
    return
  }
  if (!dialog.open || !wrapper.isConnected) return
  const boxes = {}
  const rows = [
    ['enabled', 'Check the Git commands agents are about to run'],
    ['forcePush', 'Refuse git push --force (--force-with-lease stays allowed)'],
    ['hardReset', 'Refuse git reset --hard'],
    ['clean', 'Refuse git clean --force'],
    ['deleteBranch', 'Refuse git branch -D'],
    ['protect', 'Refuse commits and pushes on protected branches:']
  ]
  const fields = make('div', 'guard-rules')
  for (const [key, text] of rows) {
    const label = make('label', 'stash-index row')
    const box = make('input')
    box.type = 'checkbox'
    box.checked = data.rules[key]
    boxes[key] = box
    label.append(box, text)
    fields.append(label)
  }
  const branches = make('input')
  branches.value = data.rules.branches
  branches.placeholder = 'main, master, release/*'
  branches.setAttribute('aria-label', 'Protected branches, separated by commas')
  function sync() {
    for (const [key] of rows.slice(1)) boxes[key].disabled = !boxes.enabled.checked
    branches.disabled = !boxes.enabled.checked || !boxes.protect.checked
  }
  fields.addEventListener('change', sync)
  sync()
  wrapper.replaceChildren(
    make('p', 'repo-meta', 'A refused command is not run, and the agent is told why. This stops Claude Code running in an Orca terminal. Agent chats and other agents are not stopped: Orca does not ask about their commands, or does not wait for the answer.'),
    fields, branches)
  if (data.blocked.length) {
    const list = make('div', 'guard-log')
    list.append(make('p', 'repo-meta', 'Recently refused'))
    for (const item of data.blocked) {
      const row = make('div', 'guard-entry')
      row.append(make('span', 'mono', item.command), make('span', 'muted', [item.agent, item.reason].filter(Boolean).join(' · ')))
      list.append(row)
    }
    wrapper.append(list)
  }
  showDialog('Agent guardrails', wrapper, [submit('Save', async () => {
    const rules = { branches: branches.value }
    for (const [key] of rows) rules[key] = boxes[key].checked
    await request('guard.set', { rules })
    dialog.close()
  })], true)
}

function confirmChange(repo, action, title, message, label, payload = {}) {
  showDialog(title + ' · ' + repo.name, make('p', 'repo-meta', message), [submit(label, async () => {
    if (await change(repo, action, payload)) dialog.close()
    else throw new Error(state.error || 'Git could not complete the action.')
  })])
}

function chooseStashMode(repo, data) {
  const wrapper = make('div', 'stash-form')
  const modes = make('select')
  modes.setAttribute('aria-label', 'Changes to stash')
  for (const [value, label] of [['tracked', 'Tracked changes'], ['all', 'Include untracked files'], ['staged', 'Staged changes only']]) {
    const option = make('option', '', label)
    option.value = value
    option.disabled = value === 'staged' && !data.staged
    modes.append(option)
  }
  const input = make('input')
  input.placeholder = 'Stash message (optional)'
  input.maxLength = 300
  wrapper.append(modes, input)
  showDialog('Stash Changes · ' + repo.name, wrapper, [submit('Stash', async () => {
    if (await change(repo, 'stash', { mode: modes.value, text: input.value })) dialog.close()
    else throw new Error(state.error || 'Git could not create the stash.')
  })])
}

async function openStashes(repo) {
  const wrapper = make('div', 'stash-form')
  wrapper.append(make('p', 'muted', 'Loading stashes…'))
  showDialog('Stashes · ' + repo.name, wrapper)
  try {
    const stashes = await request('repo.stashes', dataFor(repo))
    if (!dialog.open || !wrapper.isConnected) return
    if (!stashes.length) {
      wrapper.replaceChildren(make('p', 'empty', 'No stashes in this repository.'))
      return
    }
    const choices = make('select')
    choices.setAttribute('aria-label', 'Saved stash')
    for (const [index, stash] of stashes.entries()) {
      const choice = make('option', '', stash.ref + ' · ' + stash.subject)
      choice.value = String(index)
      choices.append(choice)
    }
    const restore = make('label', 'stash-index row')
    const index = make('input')
    index.type = 'checkbox'
    restore.append(index, 'Restore staged state')
    wrapper.replaceChildren(choices, restore)
    const stash = () => stashes[Number(choices.value)]
    const apply = async action => {
      const { ref, oid } = stash()
      if (await change(repo, action, { ref, stashOID: oid, restoreIndex: index.checked })) dialog.close()
      else throw new Error(state.error || 'Git could not restore the stash.')
    }
    showDialog('Stashes · ' + repo.name, wrapper, [
      button('Show', () => {
        const { ref, oid, subject } = stash()
        void showPreview(repo, ref + ' · ' + subject, 'repo.stashDiff', { ref, stashOID: oid })
      }, { title: 'Show the changes saved in this stash' }),
      submit('Apply', () => apply('stashApply')),
      submit('Pop', () => apply('stashPop')),
      button('Drop…', () => {
        const { ref, oid, subject } = stash()
        confirmChange(repo, 'stashDrop', 'Drop stash', 'Remove ' + ref + ' · ' + subject, 'Drop', { ref, stashOID: oid })
      }),
      button('Drop All…', () => confirmChange(repo, 'stashClear', 'Drop all stashes',
        `Remove all ${stashes.length} stashes of this repository. Their changes cannot be restored afterwards.`, 'Drop All',
        { expected: stashes.length }))
    ])
  } catch (error) {
    if (wrapper.isConnected) wrapper.replaceChildren(make('p', 'error', errorText(error)))
  }
}

function confirmCommit(repo, action, entry) {
  const wrapper = make('div')
  const input = make('textarea')
  input.placeholder = action === 'amend' ? 'Leave blank to reuse the previous commit message' : 'Commit message'
  input.setAttribute('aria-label', 'Commit message')
  input.maxLength = 10000
  input.value = entry.draft
  const [title, label, reason] = {
    amend: ['Amend last commit', 'Amend Commit', 'Amend replaces the current commit. This action is available for commits ahead of their upstream or on a local branch.'],
    commitAll: ['Commit all changes', 'Commit All', 'Stage and commit all changes in this repository, including untracked files.'],
    commitEmpty: ['Commit without changes', 'Commit Empty', 'Create a commit that changes no files, for example to trigger a build.']
  }[action]
  const sign = make('label', 'stash-index row')
  const signoff = make('input')
  signoff.type = 'checkbox'
  sign.append(signoff, 'Add a Signed-off-by line')
  wrapper.append(make('p', 'repo-meta', reason), input, sign)
  showDialog(title + ' · ' + repo.name, wrapper, [
    submit(label, async () => {
      if (await change(repo, action, { text: input.value, signoff: signoff.checked })) dialog.close()
      else throw new Error(state.error || 'Git could not commit the changes.')
    })
  ])
}

const fileStatuses = {
  M: ['M', 'Modified', 'warn'], A: ['A', 'Added', 'add'], D: ['D', 'Deleted', 'delete'],
  R: ['R', 'Renamed', 'warn'], C: ['C', 'Copied', 'add'], T: ['T', 'Type changed', 'warn'],
  '?': ['?', 'Untracked', 'add']
}

function fileStatus(file, group) {
  if (group === 'conflict') return ['!', 'Merge conflict', 'delete']
  const code = file.xy[group === 'staged' ? 0 : 1]
  return fileStatuses[code] || [code, code, 'muted']
}

function lineStats(stats) {
  if (!stats) return null
  const bits = make('span', 'line-stats mono')
  if (stats.binary) {
    bits.textContent = 'Binary'
    return bits
  }
  if (stats.added) bits.append(make('span', 'up', '+' + stats.added))
  if (stats.deleted) bits.append(make('span', 'delete', '−' + stats.deleted))
  return bits.childElementCount ? bits : null
}

/** `text`, a slice of a path starting at `offset`, with the letters a filter matched marked. */
function highlighted(cls, text, offset, marks) {
  const node = make('span', cls)
  if (!marks?.some(index => index >= offset && index < offset + text.length)) {
    node.textContent = text
    return node
  }
  const hits = new Set(marks)
  for (let index = 0; index < text.length;) {
    const hit = hits.has(offset + index)
    let end = index + 1
    while (end < text.length && hits.has(offset + end) === hit) end++
    node.append(hit ? make('mark', '', text.slice(index, end)) : text.slice(index, end))
    index = end
  }
  return node
}

function renderChangedFile(repo, file, group, disabled, marks) {
  const row = make('div', 'file row')
  const [code, description, tone] = fileStatus(file, group)
  const opened = button('', () => void (group === 'conflict' ? openMergeEditor(repo, file) : showDiff(repo, file, group)), { cls: 'file-open' })
  const old = file.previous && group === 'staged' ? file.previous + ' → ' : ''
  opened.title = old + file.name + '\n' + description
  opened.setAttribute('aria-label', [description, file.name, group === 'conflict' ? 'Open merge editor' : 'Open diff'].join(' · '))
  const slash = file.name.lastIndexOf('/')
  const path = make('span', 'file-path grow')
  path.append(highlighted('file-name truncate', file.name.slice(slash + 1), slash + 1, marks))
  // A filter can match the folder, so the folder is shown with it even in the tree.
  if (slash !== -1 && (state.fileView === 'list' || marks)) path.append(highlighted('file-directory muted truncate', file.name.slice(0, slash), 0, marks))
  opened.append(path)
  const stats = lineStats(group === 'staged' ? file.stagedLines : group === 'unstaged' ? file.workingLines : null)
  if (stats) opened.append(stats)
  opened.append(make('span', `code mono ${tone}`, code))
  row.append(opened)
  const tools = make('span', 'file-tools row')
  const deleted = file.xy[group === 'staged' ? 0 : 1] === 'D'
  if (state.snapshot?.host?.openFile && !deleted) {
    tools.append(button('↗', () => void openFile(repo, file.name), { cls: 'icon file-icon', title: 'Open ' + file.name + ' in the editor' }))
  }
  if (group === 'conflict') {
    tools.append(button('≠', () => void showDiff(repo, file, group), { cls: 'icon file-icon', title: 'Show the conflict as a diff: ' + file.name }))
  }
  if (group === 'unstaged' && file.xy === '??') {
    tools.append(button('⊘', () => void change(repo, 'ignore', { names: [file.name] }), { cls: 'icon file-icon',
      title: 'Add ' + file.name + ' to .gitignore', disabled }))
  }
  if (group === 'unstaged') {
    tools.append(button('↶', () => void discardFile(repo, file), { cls: 'icon file-icon',
      title: (file.xy === '??' ? 'Delete untracked ' : 'Discard changes in ') + file.name, disabled }))
  }
  const action = group === 'staged' ? 'unstage' : 'stage'
  const title = { conflict: 'Stage as resolved: ', staged: 'Unstage ', unstaged: 'Stage ' }[group]
  tools.append(button(action === 'unstage' ? '−' : '+', () => void change(repo, action, { name: file.name }),
    { cls: 'icon file-icon', title: title + file.name, disabled }))
  row.append(tools)
  return row
}

async function openFile(repo, name) {
  try {
    state.error = ''
    renderNotice()
    await request('file.open', { ...dataFor(repo), name })
  } catch (error) {
    fail(error)
  }
}

async function discardFile(repo, file) {
  if (file.xy === '??') {
    confirmChange(repo, 'discardUntracked', 'Delete untracked file',
      `Delete ${file.name} from disk? It is not tracked by Git, so this cannot be undone.`, 'Delete File', { name: file.name })
    return
  }
  try {
    const diff = await request('repo.diff', { ...dataFor(repo), name: file.name, staged: false })
    if (!diff.text || diff.truncated) {
      void showDiff(repo, file, 'unstaged')
      return
    }
    confirmChange(repo, 'discard', 'Discard file changes',
      `Restore ${file.name} from the index? Its unstaged edits are lost.`, 'Discard Changes', { name: file.name, expectedText: diff.text })
  } catch (error) {
    fail(error)
  }
}

function confirmDiscardAll(repo, data) {
  const wrapper = make('div')
  const untracked = data.files.filter(file => file.xy === '??').length
  const label = make('label', 'stash-index row')
  const box = make('input')
  box.type = 'checkbox'
  label.append(box, `Also delete ${untracked} untracked file${untracked === 1 ? '' : 's'}`)
  wrapper.append(make('p', 'repo-meta', `Restore every tracked file of ${repo.name} from the index. Unstaged edits in ${data.unstaged} file${data.unstaged === 1 ? '' : 's'} are lost; staged changes stay.`))
  if (untracked) wrapper.append(label)
  showDialog('Discard all changes · ' + repo.name, wrapper, [submit('Discard All', async () => {
    if (await change(repo, 'discardAll', { expected: data.changed, untracked: box.checked })) dialog.close()
    else throw new Error(state.error || 'Git could not discard the changes.')
  })])
}

function selectRepo(repo) {
  state.selection = new Set([repo.repo])
  state.selected = repo.repo
  state.expanded.add(repo.repo)
  byId('changes').open = true
  render()
}

function setFileView(view) {
  state.fileView = view
  void window.orca.storage?.set('file-view', view).catch(() => {})
  renderChangesPane()
}

async function change(repo, action, extras = {}) {
  const entry = cached(repo)
  if (entry.mutating) return false
  entry.mutating = true
  state.error = ''
  fillChangesRepo(repo)
  try {
    await request('repo.change', { ...dataFor(repo), action, branch: repo.branch, oid: repo.oid, ...extras })
    if (['commit', 'commitAll', 'commitEmpty', 'amend'].includes(action)) entry.draft = ''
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
  const filters = make('div', 'graph-filters row')
  const filter = make('select', 'grow')
  filter.setAttribute('aria-label', 'Graph references for ' + repo.name)
  const values = [['compare', repo.upstream ? 'Current + upstream' : 'Current branch'],
    ...(repo.upstream ? [['HEAD', 'Current branch only']] : []), ['all', 'Branches and tags']]
  for (const item of entry.details?.local || []) values.push(['refs/heads/' + item.name, item.name])
  for (const [value, label] of values) {
    const option = make('option', '', label)
    option.value = value
    filter.append(option)
  }
  if (!values.some(([value]) => value === entry.ref) && entry.details) {
    entry.ref = 'compare'
    entry.graph = null
    entry.graphError = ''
    entry.graphScroll = 0
  }
  filter.value = entry.ref
  filter.addEventListener('change', () => {
    entry.ref = filter.value
    entry.limit = 40
    entry.graphScroll = 0
    entry.graphError = ''
    entry.graph = null
    renderGraphPane(repo)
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
  body.append(list)
  const draws = new Map()
  let drawFrame
  const resize = new ResizeObserver(() => {
    if (!list.isConnected) {
      resize.disconnect()
      cancelAnimationFrame(drawFrame)
      return
    }
    cancelAnimationFrame(drawFrame)
    drawFrame = requestAnimationFrame(drawRows)
  })
  function drawRows() {
    for (const [line, draw] of draws) draw(line.clientHeight)
  }
  for (const [index, item] of graph.commits.entries()) {
    const isHead = item.oid === repo.oid
    const isUpstream = item.oid === graph.upstreamOID && Boolean(repo.upstream)
    const line = make('div', 'commit-row')
    const rail = make('div', 'commit-rail')
    rail.style.width = graphWidth(columns) + 'px'
    const lane = make('canvas')
    rail.setAttribute('aria-hidden', 'true')
    rail.append(lane)
    const itemButton = button('', () => void showCommit(repo, item), { cls: 'commit-open' })
    const dateLabel = Number.isFinite(item.time) ? date.format(item.time) : ''
    itemButton.title = [item.subject, item.author + ' · ' + dateLabel, item.oid, ...item.refs].join('\n')
    const refLabels = item.refs.map(ref => ref.replace(/^refs\/(heads|remotes|tags)\//, ''))
    const refs = make('span', 'refs')
    if (isHead) {
      const head = make('span', 'ref head', branchLabel(repo))
      head.title = 'HEAD · ' + branchLabel(repo)
      refs.append(head)
    }
    if (isUpstream && !isHead) {
      const upstream = make('span', 'ref upstream', repo.upstream)
      upstream.title = 'Upstream · ' + repo.upstream
      refs.append(upstream)
    }
    const shown = refLabels.filter(ref => (!isHead || ref !== repo.branch) &&
      (!isUpstream || isHead || ref !== repo.upstream))
    if (shown.length && refs.childElementCount < 2) {
      const ref = make('span', 'ref', shown[0])
      ref.title = shown.join(' · ')
      refs.append(ref)
      if (shown.length > 1) {
        const more = make('span', 'ref-count', '+' + (shown.length - 1))
        more.title = shown.slice(1).join(' · ')
        refs.append(more)
      }
    }
    itemButton.append(make('span', 'subject truncate', item.subject || '(no subject)'),
      make('span', 'commit-author muted truncate', item.author))
    if (refs.childElementCount) itemButton.append(refs)
    line.append(rail, itemButton)
    // Keep the lanes continuous when branch labels wrap.
    let drawnHeight = 0
    draws.set(line, height => {
      if (height === drawnHeight) return
      drawnHeight = height
      drawGraph(lane, rows[index], columns, isHead, height)
    })
    list.append(line)
    resize.observe(line)
  }
  drawRows()
  list.scrollTop = entry.graphScroll
  list.addEventListener('scroll', () => { entry.graphScroll = list.scrollTop })
  if (graph.more && entry.limit < 200) body.append(button('Load more commits', () => {
    entry.limit = Math.min(200, entry.limit + 40)
    entry.graph = null
    renderGraphPane(repo)
  }, { cls: 'more' }))
  if (graph.more && entry.limit === 200) body.append(make('p', 'empty', 'Showing 200 commits. Choose a branch to narrow the graph.'))
}

function showDialog(title, content, actions = [], wide = false) {
  byId('dialog-title').textContent = title
  byId('dialog-content').replaceChildren(content)
  byId('dialog-error').textContent = ''
  byId('dialog-actions').replaceChildren(...actions, button('Close', () => dialog.close()))
  dialog.classList.toggle('wide', Boolean(wide))
  dialog.classList.toggle('full', wide === 'full')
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
  const wrapper = make('div', 'stash-form')
  const select = make('select')
  select.setAttribute('aria-label', 'Branch or tag')
  const placeholder = make('option', '', 'Choose a branch or tag')
  placeholder.value = ''
  select.append(placeholder)
  function group(label, kind, names, describe = () => '') {
    if (!names.length) return
    const options = make('optgroup')
    options.label = label
    for (const name of names) {
      const option = make('option', '', name + describe(name))
      option.value = kind + ':' + name
      options.append(option)
    }
    select.append(options)
  }
  const locations = new Map(info.local.map(item => [item.name, item.worktree]))
  group('Local branches', 'local', info.local.map(item => item.name),
    name => name === repo.branch ? ' · current' : locations.get(name) ? ' · checked out in a worktree' : '')
  void request('repo.refs', dataFor(repo)).then(refs => {
    if (!select.isConnected) return
    group('Remote branches', 'remote', refs.remote)
    group('Tags', 'tag', refs.tags)
  }, () => {})
  const create = make('input')
  create.placeholder = 'New branch name'
  create.setAttribute('aria-label', 'New branch name')
  wrapper.append(make('p', 'repo-meta', 'Current branch · ' + branchLabel(repo)), select, make('p', 'repo-meta', 'Or create a branch at HEAD'), create)
  function picked(kinds, message) {
    const at = select.value.indexOf(':')
    const choice = { kind: select.value.slice(0, at), name: select.value.slice(at + 1) }
    if (select.value && kinds.includes(choice.kind)) return choice
    byId('dialog-error').textContent = message
    return null
  }
  showDialog('Branches · ' + repo.name, wrapper, [
    submit('Switch', async () => {
      const choice = picked(['local', 'remote'], 'Choose a local or remote branch.')
      if (!choice) return
      if (choice.kind === 'local' && (choice.name === repo.branch || locations.get(choice.name))) {
        throw new Error(choice.name === repo.branch ? 'That branch is already checked out here.'
          : `That branch is checked out at ${locations.get(choice.name)}. Open that worktree instead.`)
      }
      const done = choice.kind === 'local' ? await change(repo, 'switch', { target: choice.name })
        // A remote branch is checked out as a new local branch that tracks it.
        : await change(repo, 'checkoutRemote', { target: choice.name, name: choice.name.slice(choice.name.indexOf('/') + 1) })
      if (done) dialog.close()
      else throw new Error(state.error || 'Git could not switch branches.')
    }),
    button('Merge…', () => {
      const choice = picked(['local'], 'Choose a local branch to merge.')
      if (choice) confirmChange(repo, 'mergeBranch', 'Merge branch', `Merge ${choice.name} into ${repo.branch}.`, 'Merge', { target: choice.name })
    }),
    button('Rebase…', () => {
      const choice = picked(['local'], 'Choose a local branch to rebase onto.')
      if (choice) confirmChange(repo, 'rebaseBranch', 'Rebase branch', `Replay commits from ${repo.branch} onto ${choice.name}.`, 'Rebase', { target: choice.name })
    }),
    button('Rename…', () => {
      const choice = picked(['local'], 'Choose a local branch to rename.')
      if (!choice) return
      const input = make('input')
      input.value = choice.name
      input.setAttribute('aria-label', 'New name for ' + choice.name)
      showDialog('Rename branch · ' + choice.name, input, [submit('Rename', async () => {
        if (await change(repo, 'renameBranch', { target: choice.name, name: input.value })) dialog.close()
        else throw new Error(state.error || 'Git could not rename the branch.')
      })])
      input.select()
    }),
    button('Delete…', () => {
      const choice = picked(['local', 'tag', 'remote'], 'Choose a branch or a tag to delete.')
      if (!choice) return
      if (choice.kind === 'remote') {
        confirmChange(repo, 'deleteRemoteBranch', 'Delete remote branch',
          `Delete ${choice.name} on its remote. The branch disappears there for everyone; local branches are kept.`,
          'Delete Remote Branch', { target: choice.name })
        return
      }
      if (choice.kind === 'tag') {
        confirmChange(repo, 'deleteTag', 'Delete tag', `Delete the local tag ${choice.name}.`, 'Delete Tag', { name: choice.name })
        return
      }
      const body = make('div')
      const label = make('label', 'stash-index row')
      const force = make('input')
      force.type = 'checkbox'
      label.append(force, 'Delete even if it is not merged')
      body.append(make('p', 'repo-meta', `Delete the local branch ${choice.name}.`), label)
      showDialog('Delete branch · ' + repo.name, body, [submit('Delete Branch', async () => {
        if (await change(repo, force.checked ? 'forceDeleteBranch' : 'deleteBranch', { target: choice.name })) dialog.close()
        else throw new Error(state.error || 'Git could not delete the branch.')
      })])
    }),
    submit('Create', async () => {
      if (!create.value.trim()) throw new Error('Enter a branch name.')
      if (await change(repo, 'create', { target: create.value })) dialog.close()
      else throw new Error(state.error || 'Git could not create the branch.')
    })
  ])
}

function renderWorktreesPane(repo) {
  const body = byId('worktrees-body')
  body.replaceChildren()
  const add = byId('worktree-add')
  add.disabled = !repo || Boolean(repo.error)
  const entry = repo && !repo.error ? cached(repo) : null
  byId('worktrees-count').textContent = entry?.trees ? String(entry.trees.list.length) : ''
  byId('worktrees-scope').textContent = repo?.name || ''
  if (!byId('worktrees').open) return
  if (!entry) {
    body.append(chooseHint('worktrees'))
    return
  }
  const data = entry.trees
  if (!data) {
    body.append(make('p', entry.treesError ? 'error' : 'empty', entry.treesError || 'Reading worktrees…'))
    if (!entry.treesError) void load(repo, entry, 'trees')
    return
  }
  const disabled = busy(repo) || entry.mutating
  const host = state.snapshot?.host || {}
  for (const tree of data.list) {
    const row = make('div', 'file row worktree')
    const slash = tree.path.lastIndexOf('/')
    const target = state.snapshot.repos.find(item => item.repo === tree.scanned)
    // Pressing a worktree shows its changes, which is what one is usually opened for.
    const label = button('', () => (target ? selectRepo(target) : worktreeMenu(repo, tree)), { cls: 'file-open' })
    label.title = [tree.path, tree.locked ? 'Locked' + (tree.locked === true ? '' : ': ' + tree.locked) : '',
      tree.prunable ? 'Its folder is missing' : target ? 'Click to show its changes and commit graph' : ''].filter(Boolean).join('\n')
    const name = make('span', 'file-path grow')
    name.append(make('span', 'file-name truncate', tree.path.slice(slash + 1)))
    for (const [flag, text] of [[tree.main, 'main'], [tree.current, 'here'], [tree.locked, 'locked'], [tree.prunable, 'missing']]) {
      if (flag) name.append(make('span', 'worktree-badge' + (text === 'missing' ? ' error' : ''), text))
    }
    label.append(name, make('span', 'repo-branch mono truncate',
      tree.bare ? 'bare' : tree.branch || 'Detached · ' + tree.oid.slice(0, 8)))
    const tools = make('span', 'file-tools row')
    if (tree.workspace && host.openWorkspace) {
      tools.append(button('↗', () => void openWorkspace(tree.workspace), { cls: 'icon file-icon', title: 'Open its Orca workspace' }))
    }
    tools.append(button('⋯', () => worktreeMenu(repo, tree), { cls: 'icon file-icon', title: 'Path, lock, remove…' }))
    row.append(label, tools)
    body.append(row)
  }
  const footer = make('div', 'worktree-actions row')
  footer.append(button('+ New worktree', () => void createWorktree(repo), { cls: 'quiet-button',
    title: 'Check out another branch in its own folder, to work on two branches at once', disabled }))
  if (data.list.some(tree => tree.prunable)) {
    footer.append(button('Prune missing', () => void change(repo, 'worktreePrune'), { cls: 'quiet-button', title: 'Forget worktrees whose folders were deleted', disabled }))
  }
  body.append(footer)
}

async function openWorkspace(workspace) {
  try {
    state.error = ''
    renderNotice()
    await request('workspace.show', { folder: state.snapshot.folder, workspace })
  } catch (error) {
    fail(error)
  }
}

function worktreeMenu(repo, tree) {
  const options = make('div', 'change-menu')
  const disabled = busy(repo) || cached(repo).mutating
  const option = (label, execute, off = false) => options.append(button(label, execute, { cls: 'quiet-button', disabled: off }))
  const target = state.snapshot.repos.find(item => item.repo === tree.scanned)
  option('Show Changes and Graph', () => {
    dialog.close()
    selectRepo(target)
  }, !target)
  option('Open Orca Workspace', () => {
    dialog.close()
    void openWorkspace(tree.workspace)
  }, !tree.workspace || !state.snapshot?.host?.openWorkspace)
  option('Copy Path', event => {
    void navigator.clipboard?.writeText(tree.path).then(() => { event.target.textContent = 'Copied' }, () => {})
  })
  if (!tree.main) {
    if (tree.locked) option('Unlock', () => {
      dialog.close()
      void change(repo, 'worktreeUnlock', { target: tree.path })
    }, disabled)
    else option('Lock…', () => {
      const reason = make('input')
      reason.placeholder = 'Reason (optional)'
      reason.maxLength = 200
      showDialog('Lock worktree', reason, [submit('Lock', async () => {
        if (await change(repo, 'worktreeLock', { target: tree.path, reason: reason.value })) dialog.close()
        else throw new Error(state.error || 'Git could not lock the worktree.')
      })])
    }, disabled)
    option('Remove…', () => removeWorktree(repo, tree), disabled || tree.current)
  }
  const details = make('div')
  details.append(make('p', 'repo-meta', tree.path), make('p', 'repo-meta mono',
    (tree.branch || 'Detached') + ' · ' + tree.oid.slice(0, 8)), options)
  showDialog('Worktree · ' + tree.path.slice(tree.path.lastIndexOf('/') + 1), details)
}

function removeWorktree(repo, tree) {
  const body = make('div')
  const label = make('label', 'stash-index row')
  const force = make('input')
  force.type = 'checkbox'
  label.append(force, 'Remove even with uncommitted or untracked files')
  body.append(make('p', 'repo-meta', `Delete the folder ${tree.path} and unregister the worktree. ${tree.branch ? 'The branch ' + tree.branch + ' is kept.' : ''}`), label)
  showDialog('Remove worktree · ' + repo.name, body, [submit('Remove Worktree', async () => {
    if (await change(repo, 'worktreeRemove', { target: tree.path, force: force.checked })) {
      dialog.close()
      void refresh(true, true)
    } else throw new Error(state.error || 'Git could not remove the worktree.')
  })])
}

async function createWorktree(repo) {
  const wrapper = make('div', 'stash-form')
  wrapper.append(make('p', 'muted', 'Reading worktrees…'))
  showDialog('New worktree · ' + repo.name, wrapper)
  const entry = cached(repo)
  try {
    const [data, details] = await Promise.all([
      entry.trees || request('repo.worktrees', dataFor(repo)),
      entry.details || request('repo.status', dataFor(repo))
    ])
    if (!wrapper.isConnected) return
    const free = details.local.filter(item => !item.worktree)
    const branch = make('input')
    branch.placeholder = 'Branch: a new name, or a local branch not checked out'
    branch.setAttribute('aria-label', 'Branch for the worktree')
    const names = make('datalist')
    names.id = 'worktree-branches'
    for (const item of free) names.append(make('option', '', item.name))
    branch.setAttribute('list', names.id)
    const base = make('select')
    base.setAttribute('aria-label', 'Start a new branch from')
    for (const item of details.local) {
      const option = make('option', '', 'From ' + item.name)
      option.value = item.name
      base.append(option)
    }
    if (repo.branch) base.value = repo.branch
    const target = make('input')
    target.setAttribute('aria-label', 'Worktree folder')
    target.placeholder = data.root + '/…'
    let typed = false
    target.addEventListener('input', () => { typed = true })
    const hint = make('p', 'repo-meta')
    const managed = make('input')
    managed.type = 'checkbox'
    const managedLabel = make('label', 'stash-index row')
    managedLabel.append(managed, `Create as an Orca workspace in ${data.project?.name || ''}`)
    const agent = agentPicker('Do not start an agent')
    const task = make('textarea', 'agent-prompt')
    task.placeholder = 'What the agent should do in the new workspace'
    task.setAttribute('aria-label', 'Task for the agent')
    task.maxLength = 8000
    const launch = make('div', 'stash-form')
    launch.append(agent, task)
    agent.addEventListener('change', () => sync())
    function sync() {
      launch.hidden = !managed.checked || !state.snapshot?.host?.launchAgent
      task.hidden = !agent.value
      const name = branch.value.trim()
      const existing = free.some(item => item.name === name)
      if (!typed) target.value = name ? data.root + '/' + name.replace(/[^\w.-]+/g, '-') : ''
      base.disabled = existing
      target.disabled = managed.checked
      hint.textContent = managed.checked
        ? 'Orca creates a new branch and worktree, picks the folder and runs the project’s setup.' + (agent.value ? ` ${agent.value} starts there with the task below.` : '')
        : !name ? 'A new branch starts from the chosen base.'
        : existing ? `Checks out the existing branch ${name}.` : `Creates ${name} from ${base.value}.`
    }
    branch.addEventListener('input', sync)
    base.addEventListener('change', sync)
    managed.addEventListener('change', sync)
    wrapper.replaceChildren(branch, names, base, target, hint)
    if (data.project) wrapper.append(managedLabel, launch)
    sync()
    showDialog('New worktree · ' + repo.name, wrapper, [submit('Create Worktree', async () => {
      const name = branch.value.trim()
      if (managed.checked) {
        if (agent.value && !task.value.trim()) throw new Error('Write the task for the agent, or choose not to start one.')
        await request('workspace.createWorktree', { ...dataFor(repo), project: data.project.id, name, base: base.value, open: false,
          ...(agent.value ? { agent: agent.value, prompt: task.value } : {}) })
      } else {
        if (!name) throw new Error('Enter a branch name.')
        if (!await change(repo, 'worktreeAdd', { target: target.value.trim(), name, base: base.value })) {
          throw new Error(state.error || 'Git could not add the worktree.')
        }
      }
      dialog.close()
      byId('worktrees').open = true
      void refresh(true, true)
    })])
    branch.focus()
  } catch (error) {
    if (wrapper.isConnected) wrapper.replaceChildren(make('p', 'error', errorText(error)))
  }
}

function chooseRemote(repo, info, action = 'publish') {
  const wrapper = make('div')
  const select = make('select')
  select.setAttribute('aria-label', 'Remote')
  for (const remote of info.remotes) select.append(make('option', '', remote))
  const tags = action === 'pushTags'
  wrapper.append(make('p', 'repo-meta', tags ? 'Push every local tag to the remote.' : `Push ${repo.branch} and configure its upstream.`), select)
  showDialog((tags ? 'Push tags · ' : 'Publish branch · ') + repo.name, wrapper, [submit(tags ? 'Push Tags' : 'Publish', async () => {
    if (await change(repo, action, { target: select.value })) dialog.close()
    else throw new Error(state.error || 'Git could not push to the remote.')
  })])
}

async function openRemotes(repo) {
  const wrapper = make('div', 'stash-form')
  wrapper.append(make('p', 'muted', 'Loading remotes…'))
  showDialog('Remotes · ' + repo.name, wrapper)
  let remotes
  try {
    remotes = await request('repo.remotes', dataFor(repo))
  } catch (error) {
    if (wrapper.isConnected) wrapper.replaceChildren(make('p', 'error', errorText(error)))
    return
  }
  if (!dialog.open || !wrapper.isConnected) return
  const list = make('div', 'remote-list')
  for (const remote of remotes) {
    const row = make('div', 'remote-row row')
    const text = make('div', 'grow remote-text')
    text.append(make('strong', 'truncate', remote.name), make('span', 'muted mono remote-url', remote.fetch || remote.push))
    if (remote.push && remote.push !== remote.fetch) text.append(make('span', 'muted mono remote-url', 'push · ' + remote.push))
    row.append(text, button('Remove…', () => {
      const live = current(repo)
      if (live) confirmChange(live, 'remoteRemove', 'Remove remote',
        `Remove ${remote.name} and its remote-tracking branches from this repository. The remote repository itself is not touched.`,
        'Remove Remote', { name: remote.name })
    }, { cls: 'quiet-button' }))
    list.append(row)
  }
  if (!remotes.length) list.append(make('p', 'empty', 'No remotes. Add one to publish this repository.'))
  const name = make('input')
  name.placeholder = 'Name'
  name.setAttribute('aria-label', 'Remote name')
  name.value = remotes.some(remote => remote.name === 'origin') ? '' : 'origin'
  const url = make('input')
  url.placeholder = 'https://… or git@host:owner/repo.git'
  url.setAttribute('aria-label', 'Remote URL')
  wrapper.replaceChildren(list, make('p', 'repo-meta', 'Add a remote'), name, url)
  showDialog('Remotes · ' + repo.name, wrapper, [submit('Add Remote', async () => {
    const live = current(repo)
    if (!live) throw new Error('The repository is no longer listed. Refresh the panel.')
    if (!await change(live, 'remoteAdd', { name: name.value.trim(), url: url.value.trim() })) throw new Error(state.error || 'Git could not add the remote.')
    const next = current(repo)
    if (next) void openRemotes(next)
  })])
}

function confirmSync(repos, action = 'sync') {
  if (!repos.length) return
  const wrapper = make('div')
  const list = make('ul', 'sync-targets')
  for (const repo of repos) {
    const item = make('li')
    const label = repo.relative === '.' ? repo.name : repo.relative
    item.append(make('strong', 'truncate', label))
    const comparison = [repo.behind && `↓${repo.behind}`, repo.ahead && `↑${repo.ahead}`].filter(Boolean).join(' ')
    const branch = make('span', 'muted', `${repo.branch} → ${repo.upstream}${comparison ? ' · ' + comparison : ''}`)
    item.append(branch)
    list.append(item)
  }
  const messages = {
    sync: 'Fetch and sync against each upstream. Diverged branches are skipped.',
    fetch: 'Fetch each upstream branch. Nothing is merged.',
    pull: 'Fetch and fast-forward this branch from its configured upstream.',
    pullRebase: 'Fetch, then replay your local commits on top of the upstream branch. A conflict stops the rebase for you to resolve.',
    pullMerge: 'Fetch, then merge the upstream branch into this one. A conflict stops the merge for you to resolve.',
    push: 'Push local commits to the configured upstream.',
    forcePush: 'Replace the upstream branch with your local branch. Upstream commits that are not in your branch are removed from the remote. The push is refused if the remote moved after it was fetched for this push.'
  }
  const verb = syncVerbs[action]
  wrapper.append(list, make('p', action === 'forcePush' ? 'result warn' : 'muted', messages[action]))
  showDialog(verb + ' ' + repos.length + (repos.length === 1 ? ' repository' : ' repositories'), wrapper, [
    submit(action === 'sync' ? 'Start sync' : verb, async () => {
      await startSync(repos, action, true)
      dialog.close()
    })
  ])
}

async function startSync(repos, action, throwError = false) {
  try {
    state.error = ''
    const folder = state.snapshot.folder
    const job = await request('sync.start', { folder, action,
      targets: repos.map(repo => ({ repo: repo.repo, branch: repo.branch })) })
    if (state.snapshot.folder !== folder) return
    state.job = job
    render()
    scheduleJobPoll()
  } catch (error) {
    if (throwError) throw error
    fail(error)
  }
}

function chooseFileHistory(repo) {
  const input = make('input')
  input.placeholder = 'Relative file path'
  input.setAttribute('aria-label', 'Relative file path')
  showDialog('File History · ' + repo.name, input, [
    submit('History', () => showFileHistory(repo, input.value.trim())),
    submit('Blame', () => showBlame(repo, input.value.trim()))
  ])
  input.focus()
}

async function showFileHistory(repo, name) {
  if (!name) throw new Error('Enter a relative file path.')
  const wrapper = make('div', 'file-history')
  wrapper.append(make('p', 'muted', 'Loading history…'))
  showDialog('History · ' + name, wrapper, [], true)
  try {
    const log = await request('repo.fileHistory', { ...dataFor(repo), name })
    if (!wrapper.isConnected) return
    wrapper.replaceChildren()
    const displayDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
    for (const commit of log) {
      const entry = button(commit.subject, () => void showCommit(repo, commit), { cls: 'quiet-button history-commit truncate' })
      const meta = make('span', 'muted', `${commit.oid.slice(0, 8)} · ${commit.author} · ${displayDate.format(commit.time)}`)
      const row = make('div', 'file-history-row')
      row.append(entry, meta)
      wrapper.append(row)
    }
    if (!log.length) wrapper.append(make('p', 'empty', 'No commits found for this file.'))
  } catch (error) {
    if (wrapper.isConnected) wrapper.replaceChildren(make('p', 'error', errorText(error)))
  }
}

async function showBlame(repo, name) {
  if (!name) throw new Error('Enter a relative file path.')
  const pre = make('pre', 'patch mono', 'Loading blame…')
  showDialog('Blame · ' + name, pre, [], true)
  try {
    const blame = await request('repo.blame', { ...dataFor(repo), name })
    if (pre.isConnected) pre.textContent = blame.text
  } catch (error) {
    if (pre.isConnected) pre.textContent = errorText(error)
  }
}

async function openMergeEditor(repo, file) {
  const name = file.name
  const wrapper = make('div')
  wrapper.append(make('p', 'muted', 'Reading the three versions Git is merging…'))
  showDialog('Merge · ' + name, wrapper, [], 'full')
  const sequence = ++previewSequence
  try {
    const data = await request('repo.mergeDocument', { ...dataFor(repo), name })
    if (sequence !== previewSequence || !wrapper.isConnected) return
    const accept = (side, label, text) => button(label + '…', () => confirmChange(repo, 'acceptConflict', label, text,
      label, { name, key: data.key, side }))
    const diff = button('Diff', () => void showDiff(repo, file, 'conflict'), { title: 'Show the conflicted working file as a diff' })
    if (data.deleted) {
      const who = data.deleted === 'ours' ? 'the current branch' : 'the incoming change'
      const kept = data.deleted === 'ours' ? 'theirs' : 'ours'
      wrapper.replaceChildren(make('p', 'repo-meta',
        `${name} was deleted by ${who} and modified by the other side. Keep the modified file, or delete it.`))
      byId('dialog-actions').prepend(diff,
        accept(kept, 'Keep File', `Keep the modified version of ${name} and stage it.`),
        accept('delete', 'Delete File', `Delete ${name} and stage the deletion.`))
      return
    }
    const complete = submit('Complete Merge', async () => {
      const id = await upload(request, view.text())
      if (await change(repo, 'completeMerge', { name, key: data.key, upload: id })) dialog.close()
      else throw new Error(state.error || 'Git could not stage the merge result.')
    })
    const mutable = !busy(repo) && !cached(repo).mutating
    const view = mergeView(data, { changed: remaining => {
      complete.disabled = Boolean(remaining) || !mutable
      complete.title = remaining ? 'Resolve every conflict first' : `Write the result to ${name} and stage it`
    } })
    const meta = make('div', 'diff-meta row')
    meta.append(make('span', 'grow truncate', `${repo.relative === '.' ? repo.name : repo.relative} · ${branchLabel(repo)}`))
    wrapper.replaceChildren(meta, view.element)
    const more = [
      accept('theirs', 'Take Incoming File', `Replace ${name} with the incoming version as a whole and stage it.`),
      accept('ours', 'Take Current File', `Replace ${name} with the current branch's version as a whole and stage it.`)]
    byId('dialog-actions').prepend(...more, complete)
  } catch (error) {
    if (sequence !== previewSequence || !wrapper.isConnected) return
    // A binary or oversized file still resolves by taking one side as a whole.
    wrapper.replaceChildren(make('p', 'error', errorText(error)))
    try {
      const stages = await request('repo.conflictVersions', { ...dataFor(repo), name })
      if (!wrapper.isConnected) return
      const actions = [button('Diff', () => void showDiff(repo, file, 'conflict'))]
      for (const [side, label] of [['theirs', 'Take Incoming File'], ['ours', 'Take Current File']]) {
        if (stages[side]) actions.push(button(label + '…', () => confirmChange(repo, 'acceptConflict', label,
          `Replace ${name} with that version as a whole and stage it.`, label, { name, key: stages.key, side })))
      }
      byId('dialog-actions').prepend(...actions)
    } catch {
      // The conflict is gone; the refresh shows the file's new status.
    }
  }
}

function patchView(data, untracked = false, partial = null) {
  if (!data.text) return make('p', 'empty', 'No textual diff.')
  const patch = make('div', 'patch mono')
  patch.tabIndex = 0
  patch.setAttribute('aria-label', 'Diff with old and new line numbers')
  const parsed = patchLines(data.text, untracked)
  const hunks = []
  for (const line of parsed.rows) {
    const row = make('div', `patch-row ${line.tone}`)
    row.dataset.line = String(line.index)
    if (line.tone === 'hunk') hunks.push(row)
    const before = make('span', 'line-number old-line', line.oldNumber ?? '')
    const after = make('span', 'line-number new-line', line.newNumber ?? '')
    before.setAttribute('aria-hidden', 'true')
    after.setAttribute('aria-hidden', 'true')
    row.append(before, after, make('span', 'patch-text', line.text || ' '))
    patch.append(row)
  }
  const wrapper = make('div')
  if (hunks.length > 1 || (partial && hunks.length)) {
    const controls = make('div', 'patch-navigation row')
    const count = make('span', 'muted grow', 'Hunk 1 of ' + hunks.length)
    count.setAttribute('aria-live', 'polite')
    let activeHunk = 0
    function markHunk(index) {
      activeHunk = index
      count.textContent = `Hunk ${index + 1} of ${hunks.length}`
    }
    function jump(direction) {
      const top = patch.getBoundingClientRect().top
      const ordered = direction > 0 ? hunks : [...hunks].reverse()
      const next = ordered.find(hunk => (hunk.getBoundingClientRect().top - top) * direction > 2)
      const target = next || ordered[0]
      patch.scrollTop += target.getBoundingClientRect().top - top
      markHunk(hunks.indexOf(target))
    }
    controls.append(count)
    if (hunks.length > 1) {
      controls.append(button('↑', () => jump(-1), { cls: 'icon', title: 'Previous hunk' }),
        button('↓', () => jump(1), { cls: 'icon', title: 'Next hunk' }))
    }
    if (partial && !parsed.truncated) {
      let range = null
      const apply = (first, last) => {
        dialog.querySelector('#dialog-error').textContent = ''
        void partial.run(first, last).catch(error => {
          dialog.querySelector('#dialog-error').textContent = errorText(error)
        })
      }
      const selectedLines = button(partial.verb + ' Selection', () => {
        if (range) apply(...range)
      }, { cls: 'quiet-button', disabled: true })
      const wholeHunk = button(partial.verb + ' Hunk', () => {
        const first = Number(hunks[activeHunk].dataset.line)
        const next = hunks[activeHunk + 1]
        const last = next ? Number(next.dataset.line) - 1 : parsed.rows.at(-1).index
        apply(first, last)
      }, { cls: 'quiet-button' })
      const updateSelection = () => {
        const selection = window.getSelection()
        const point = (node, offset, end) => {
          const element = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement
          const row = element?.closest('.patch-row')
          if (!row || !patch.contains(row)) return null
          return Number(row.dataset.line) - (end && offset === 0 ? 1 : 0)
        }
        if (!selection || selection.isCollapsed || !selection.rangeCount) {
          range = null
        } else {
          const span = selection.getRangeAt(0)
          const start = point(span.startContainer, span.startOffset, false)
          const end = point(span.endContainer, span.endOffset, true)
          range = start !== null && end !== null && end >= start ? [start, end] : null
        }
        if (!range || !parsed.rows.some(row => row.index >= range[0] && row.index <= range[1] &&
          (row.tone === 'add' || row.tone === 'delete'))) {
          range = null
        }
        selectedLines.disabled = !range
      }
      patch.addEventListener('mouseup', updateSelection)
      patch.addEventListener('keyup', updateSelection)
      for (const [index, hunk] of hunks.entries()) hunk.addEventListener('click', () => markHunk(index))
      controls.append(wholeHunk, selectedLines)
    }
    wrapper.append(controls)
  }
  wrapper.append(patch)
  if (data.truncated || parsed.truncated) wrapper.append(make('p', 'muted', 'Preview truncated.'))
  return wrapper
}

function splitPatchView(data, untracked) {
  const parsed = patchLines(data.text, untracked)
  const wrapper = make('div')
  const columns = make('div', 'split-labels muted')
  columns.append(make('span', '', 'Before'), make('span', '', 'After'))
  const patch = make('div', 'patch patch-split mono')
  patch.tabIndex = 0
  patch.setAttribute('aria-label', 'Side by side diff')
  for (const pair of sideBySideRows(parsed.rows)) {
    if (pair.header) {
      patch.append(make('div', `split-header ${pair.header.tone}`, pair.header.text))
      continue
    }
    const row = make('div', 'split-row')
    for (const [line, number] of [[pair.old, 'oldNumber'], [pair.fresh, 'newNumber']]) {
      const cell = make('span', `split-cell ${line?.tone || 'gap'}`)
      const gutter = make('span', 'line-number', line?.[number] ?? '')
      gutter.setAttribute('aria-hidden', 'true')
      cell.append(gutter, make('span', 'patch-text', line?.text?.slice(1) || ' '))
      row.append(cell)
    }
    patch.append(row)
  }
  wrapper.append(columns, patch)
  if (data.truncated || parsed.truncated) wrapper.append(make('p', 'muted', 'Preview truncated.'))
  return wrapper
}

let previewSequence = 0
let diffLayout = 'unified'
async function showPreview(repo, title, method, payload, fileOptions) {
  const id = ++previewSequence
  const wrapper = make('div')
  const content = make('div', 'muted', 'Loading…')
  const meta = make('div', 'diff-meta row')
  const location = `${repo.relative === '.' ? repo.name : repo.relative} · ${branchLabel(repo)}`
  meta.append(make('span', 'grow truncate', fileOptions ? location + ' · ' + fileOptions.label : location))
  if (fileOptions?.stats) meta.append(fileOptions.stats)
  wrapper.append(meta, content)
  const action = fileOptions?.action
  if (action) action.disabled = true
  showDialog(title, wrapper, action ? [action] : [], true)
  try {
    const data = await request(method, { ...dataFor(repo), ...payload })
    if (id === previewSequence && dialog.open) {
      const partial = data.patchID && fileOptions?.partial && !fileOptions.disabled
        ? { verb: fileOptions.partial.verb, run: (first, last) => fileOptions.partial.run(data.patchID, first, last) } : null
      let displayed = data
      const update = () => content.replaceChildren(diffLayout === 'split' && displayed.text
        ? splitPatchView(displayed, fileOptions?.untracked)
        : patchView(displayed, fileOptions?.untracked, partial))
      if (data.text) {
        const layout = button(diffLayout === 'split' ? 'Unified' : 'Side by Side', () => {
          diffLayout = diffLayout === 'split' ? 'unified' : 'split'
          layout.textContent = diffLayout === 'split' ? 'Unified' : 'Side by Side'
          update()
        }, { cls: 'quiet-button' })
        meta.append(layout)
      }
      update()
      if (fileOptions?.resolve) {
        byId('dialog-actions').prepend(button('Merge Editor', fileOptions.resolve))
      }
      if (method === 'repo.diff' && !fileOptions?.untracked && !fileOptions?.resolve) {
        byId('dialog-actions').prepend(
          button('History', () => void showFileHistory(repo, payload.name)),
          button('Blame', () => void showBlame(repo, payload.name))
        )
      }
      if (method === 'repo.diff' && state.snapshot?.host?.openFile && !fileOptions?.deleted) {
        byId('dialog-actions').prepend(button('Open File', () => void openFile(repo, payload.name),
          { title: 'Open in the editor; its Git view marks changes beside the code' }))
      }
      if (data.files?.length) {
        const select = make('select', 'commit-files')
        select.setAttribute('aria-label', 'Changed files in commit')
        const allFiles = make('option', '', `All changed files · ${data.files.length}`)
        allFiles.value = ''
        select.append(allFiles)
        for (const file of data.files) select.append(make('option', '', file))
        meta.after(select)
        select.addEventListener('change', async () => {
          const name = select.value
          try {
            const file = name ? await request(method, { ...dataFor(repo), ...payload, name }) : data
            if (select.isConnected && select.value === name) {
              displayed = file
              update()
            }
          } catch (error) {
            if (select.isConnected) content.replaceChildren(make('p', 'error', errorText(error)))
          }
        })
      }
      if (fileOptions?.discard && data.text && !data.truncated && !fileOptions.disabled) {
        byId('dialog-actions').prepend(button('Discard Changes…', () => fileOptions.discard(data.text)))
      }
      if (action) action.disabled = fileOptions.disabled
    }
  } catch (error) {
    if (id === previewSequence && dialog.open) content.replaceChildren(make('p', 'error', errorText(error)))
  }
}

function showDiff(repo, file, group) {
  const staged = group === 'staged'
  const conflict = group === 'conflict'
  const action = submit(staged ? 'Unstage file' : conflict ? 'Stage resolved file' : 'Stage file', async () => {
    if (await change(repo, staged ? 'unstage' : 'stage', { name: file.name })) dialog.close()
    else throw new Error(state.error || 'The file’s status could not be updated.')
  })
  return showPreview(repo, file.name, 'repo.diff', { name: file.name, staged }, {
    label: staged ? 'Staged' : conflict ? 'Merge conflict' : 'Working tree',
    untracked: file.xy === '??',
    deleted: file.xy[staged ? 0 : 1] === 'D',
    stats: lineStats(staged ? file.stagedLines : file.workingLines),
    action,
    resolve: conflict ? () => void openMergeEditor(repo, file) : null,
    discard: !staged && !conflict && file.xy !== '??' ? expectedText => {
      confirmChange(repo, 'discard', 'Discard file changes',
        `Restore the working copy of ${file.name} from the index? This removes the unstaged edits shown in the diff.`,
        'Discard Changes', { name: file.name, expectedText })
    } : null,
    partial: !conflict && file.xy[staged ? 0 : 1] === 'M' ? {
      verb: staged ? 'Unstage' : 'Stage',
      async run(patchID, first, last) {
        if (await change(repo, 'applyLines', { name: file.name, staged, patchID, first, last })) dialog.close()
        else throw new Error(state.error || 'Git could not apply the selected lines.')
      }
    } : null,
    disabled: busy(repo) || cached(repo).mutating
  })
}

function nameAt(repo, commit, kind) {
  const wrapper = make('div', 'stash-form')
  const input = make('input')
  input.placeholder = kind === 'tag' ? 'Tag name' : 'New branch name'
  input.setAttribute('aria-label', input.placeholder)
  const note = make('input')
  note.placeholder = 'Message (optional, makes an annotated tag)'
  const label = make('label', 'stash-index row')
  const box = make('input')
  box.type = 'checkbox'
  box.checked = !repo.changed
  label.append(box, 'Switch to the new branch')
  wrapper.append(make('p', 'repo-meta', `At ${commit.oid.slice(0, 8)} · ${commit.subject || ''}`), input, kind === 'tag' ? note : label)
  showDialog((kind === 'tag' ? 'Create tag · ' : 'Create branch · ') + repo.name, wrapper, [submit('Create', async () => {
    if (!input.value.trim()) throw new Error('Enter a name.')
    const extras = kind === 'tag' ? { text: note.value } : { checkout: box.checked }
    if (await change(repo, kind === 'tag' ? 'createTag' : 'createAt', { name: input.value, target: commit.oid, ...extras })) dialog.close()
    else throw new Error(state.error || 'Git could not create it.')
  })])
  input.focus()
}

async function showCommit(repo, commit) {
  const shown = showPreview(repo, commit.subject || commit.oid.slice(0, 8), 'repo.commitDetails', { oid: commit.oid })
  if (!repo.error) {
    byId('dialog-actions').prepend(
      button('Copy ID', event => {
        void navigator.clipboard?.writeText(commit.oid).then(() => { event.target.textContent = 'Copied' }, () => {
          byId('dialog-error').textContent = commit.oid
        })
      }, { title: commit.oid }),
      button('Branch…', () => nameAt(repo, commit, 'branch'), { title: 'Create a branch at this commit' }),
      button('Tag…', () => nameAt(repo, commit, 'tag'), { title: 'Create a tag at this commit' }))
  }
  if (!repo.changed && !repo.error) {
    const actions = [
      button('Checkout…', () => confirmChange(repo, 'checkoutCommit', 'Checkout commit',
        `Checkout ${commit.oid.slice(0, 8)} in detached HEAD mode.`, 'Checkout', { target: commit.oid })),
      button('Cherry-pick…', () => confirmChange(repo, 'cherryPick', 'Cherry-pick commit',
        `Apply commit ${commit.oid.slice(0, 8)} on ${branchLabel(repo)}.`, 'Cherry-pick', { target: commit.oid })),
      button('Revert…', () => confirmChange(repo, 'revertCommit', 'Revert commit',
        `Create a new commit that reverses ${commit.oid.slice(0, 8)}.`, 'Revert', { target: commit.oid }))
    ]
    byId('dialog-actions').prepend(...actions)
  }
  await shown
}

byId('refresh').addEventListener('click', () => void refresh(true, true))
byId('folder').addEventListener('click', chooseFolder)
let filterTimer
byId('changes-filter').addEventListener('input', event => {
  state.fileQuery = event.target.value
  clearTimeout(filterTimer)
  filterTimer = setTimeout(renderChangesPane, 90)
})
byId('changes-filter').addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !state.fileQuery) return
  event.preventDefault()
  event.target.value = state.fileQuery = ''
  renderChangesPane()
})
for (const pane of ['changes', 'worktrees', 'pulls', 'graph']) {
  byId(pane).addEventListener('toggle', () => {
    if (pane === 'changes') renderChangesPane()
    else if (pane === 'worktrees') renderWorktreesPane(selected())
    else if (pane === 'pulls') renderPullsPane(selected())
    else renderGraphPane(selected())
  })
}
// Buttons inside a pane's summary act without folding the pane.
function openWorkspaceMenu() {
  const snapshot = state.snapshot
  if (!snapshot?.folder) {
    chooseFolder()
    return
  }
  const { options, heading, option } = menuBuilder()
  const network = Boolean(state.job?.pending)
  const usable = snapshot.repos.filter(repo => !repo.error && !busy(repo))
  const tracked = usable.filter(repo => repo.branch && repo.upstream)
  const pullable = tracked.filter(repo => repo.behind && !repo.ahead && !repo.changed)
  const pushable = tracked.filter(repo => repo.ahead && !repo.behind)
  heading(`All repositories · ${snapshot.repos.length}`)
  option(`Fetch All · ${tracked.length}`, () => void startSync(tracked, 'fetch'), !tracked.length || network)
  option('Fetch (Prune) from All Remotes', () => void startSync(usable, 'fetchAll'), !usable.length || network, false,
    'Fetch every remote of every repository and drop remote-tracking branches that were deleted there')
  option(`Pull All… · ${pullable.length}`, () => confirmSync(pullable, 'pull'), !pullable.length || network, true,
    'Fast-forward every clean repository that is only behind its upstream')
  option(`Push All… · ${pushable.length}`, () => confirmSync(pushable, 'push'), !pushable.length || network, true,
    'Push every repository that is only ahead of its upstream')
  option(`Sync All… · ${snapshot.repos.filter(eligible).length}`, () => confirmSync(snapshot.repos.filter(eligible)),
    !snapshot.repos.some(eligible) || network, true, 'Fetch, then fast-forward or push every repository that is clean and tracks an upstream')
  heading('Add a repository')
  option('Clone Repository…', () => cloneRepository(), false, true)
  option('Initialize Repository…', () => initRepository(), false, true)
  heading('Settings')
  if (snapshot.host?.guard) option('Agent Guardrails…', () => void openGuard(), false, true)
  option(snapshot.autoFetch ? 'Auto Fetch · On' : 'Auto Fetch · Off', async () => {
    try {
      await request('settings.set', { autoFetch: !snapshot.autoFetch })
      await refresh()
    } catch (error) {
      fail(error)
    }
  }, false, false, 'Fetch every upstream in this folder every three minutes while Orca is open')
  option('Choose Folder…', () => chooseFolder(), false, true)
  showDialog('Git Workspace', options)
}

async function showNewRepository(repo) {
  await refresh(true, true)
  const live = state.snapshot?.repos.find(item => item.repo === repo)
  if (live) selectRepo(live)
}

function initRepository() {
  const folder = state.snapshot.folder
  const wrapper = make('div', 'stash-form')
  const name = make('input')
  name.placeholder = 'Folder name'
  name.setAttribute('aria-label', 'New repository folder name')
  wrapper.append(make('p', 'repo-meta', 'Create an empty Git repository in a new folder of ' + folder), name)
  showDialog('Initialize repository', wrapper, [submit('Initialize', async () => {
    const { repo } = await request('folder.init', { folder, name: name.value.trim() })
    dialog.close()
    await showNewRepository(repo)
  })])
  name.focus()
}

let cloneTimer
function cloneRepository() {
  const folder = state.snapshot.folder
  const wrapper = make('div', 'stash-form')
  const url = make('input')
  url.placeholder = 'https://… or git@host:owner/repo.git'
  url.setAttribute('aria-label', 'Repository URL')
  const name = make('input')
  name.placeholder = 'Folder name (from the URL)'
  name.setAttribute('aria-label', 'Folder name')
  const progress = make('p', 'muted')
  progress.setAttribute('role', 'status')
  wrapper.append(make('p', 'repo-meta', 'Clone into a new folder of ' + folder), url, name, progress)
  const start = submit('Clone', async () => {
    const job = await request('clone.start', { folder, url: url.value.trim(), name: name.value.trim() })
    url.disabled = name.disabled = true
    start.hidden = true
    watchClone(folder, job, progress)
  })
  showDialog('Clone repository', wrapper, [start])
  url.focus()
  void request('clone.status', { folder }).then(job => {
    if (!job?.pending || !progress.isConnected) return
    url.disabled = name.disabled = true
    start.hidden = true
    watchClone(folder, job, progress)
  }, () => {})
}

// The clone continues in the worker if the dialog is closed; its outcome is still reported here.
function watchClone(folder, job, progress) {
  const began = Date.now()
  clearTimeout(cloneTimer)
  const show = current => {
    if (progress.isConnected) progress.textContent = current.pending ? `Cloning ${current.name}… ${Math.round((Date.now() - began) / 1000)} s` : ''
  }
  show(job)
  const poll = async () => {
    let current
    try {
      current = await request('clone.status', { folder })
    } catch (error) {
      fail(error)
      return
    }
    if (!current || state.snapshot?.folder !== folder) return
    show(current)
    if (current.pending) {
      cloneTimer = setTimeout(poll, 1000)
      return
    }
    if (current.error) {
      if (progress.isConnected) byId('dialog-error').textContent = current.error
      else fail(new Error(`Clone of ${current.name} failed: ${current.error}`))
      return
    }
    if (progress.isConnected) dialog.close()
    await showNewRepository(current.repo)
  }
  cloneTimer = setTimeout(poll, 600)
}

function summaryAction(id, run) {
  byId(id).addEventListener('click', event => {
    event.preventDefault()
    event.stopPropagation()
    run()
  })
}
summaryAction('view-list', () => setFileView('list'))
summaryAction('view-tree', () => setFileView('tree'))
summaryAction('pull-add', () => {
  const repo = selected()
  if (repo && !repo.error) void openPullRequest(repo)
  else createPullRequests()
})
summaryAction('worktree-add', () => {
  const repo = selected()
  if (repo && !repo.error) void createWorktree(repo)
})
byId('more').addEventListener('click', openWorkspaceMenu)
hoverTips()
byId('dialog-form').addEventListener('submit', event => event.preventDefault())
dialog.addEventListener('close', () => { previewSequence++ })

if (window.orca?.plugin) {
  window.orca.on('workspace.changed', () => void refresh())
  // The worker says when a save, an agent or Orca itself probably changed Git state.
  window.orca.plugin.on?.('changed', ({ reason } = {}) => {
    if (!document.hidden && !dialog.open) void refresh(reason === 'workspace', true)
  })
  void Promise.resolve(window.orca.storage?.get('agent-kind')).then(kind => { if (typeof kind === 'string' && kind) state.agentKind = kind }, () => {})
  window.orca.on('theme', () => { if (byId('graph').open) renderBody(selected()) })
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
  setInterval(() => { if (!document.hidden && !dialog.open) void refresh() }, 9_000)
  void Promise.all(['file-view', 'panes', 'smart-commit'].map(key => Promise.resolve(window.orca.storage?.get(key)).catch(() => null))).then(([view, open, smart]) => {
    if (view === 'tree' || view === 'list') state.fileView = view
    // Sections reopen the way they were left.
    if (open && typeof open === 'object') for (const id of panes) if (typeof open[id] === 'boolean') byId(id).open = open[id]
    state.smartCommit = smart === true
  }).finally(() => {
    rememberPanes = true
    void refresh()
  })
} else {
  byId('repos').replaceChildren(make('p', 'empty', 'Open this panel in Orca to access Git repositories.'))
}

// Pull requests, through the GitHub CLI on the Orca host.
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`
const pullStates = { OPEN: 'Open', MERGED: 'Merged', CLOSED: 'Closed' }
const reviewStates = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', REVIEW_REQUIRED: 'Review required' }

function pullOf(repo) {
  const result = state.pulls.results[repo.repo]
  return result?.pull && result.pull.headRefName === repo.branch ? result.pull : null
}

function pullTone(pull) {
  if (pull.state === 'MERGED') return 'pull-merged'
  if (pull.state === 'CLOSED') return 'pull-closed'
  if (pull.isDraft) return 'pull-draft'
  return pull.checks.fail ? 'pull-failing' : pull.checks.pending ? 'pull-pending' : 'pull-open'
}

function checksText(checks) {
  const parts = [[checks.pass, 'passed'], [checks.fail, 'failing'], [checks.pending, 'pending']].filter(([count]) => count)
  return parts.length ? 'Checks: ' + parts.map(([count, label]) => `${count} ${label}`).join(', ') : 'No checks'
}

function pullSummary(pull) {
  return [`Pull request #${pull.number}: ${pull.title}`, (pull.isDraft && pull.state === 'OPEN' ? 'Draft' : pullStates[pull.state]) +
    ` · ${pull.headRefName} → ${pull.baseRefName}`, reviewStates[pull.reviewDecision] || '', checksText(pull.checks)].filter(Boolean).join('\n')
}

let pullsTimer
async function loadPulls(force = false) {
  const snapshot = state.snapshot
  const pulls = state.pulls
  if (!snapshot?.folder || pulls.loading || pulls.available === false && !force) return
  if (!force && Date.now() - pulls.time < 60_000 && pulls.folder === snapshot.folder) return
  const targets = snapshot.repos.filter(repo => repo.branch && !repo.error).map(repo => ({ repo: repo.repo, branch: repo.branch }))
  if (!targets.length) return
  pulls.loading = true
  try {
    const result = await request('pr.statuses', { folder: snapshot.folder, targets, force })
    if (state.snapshot?.folder !== snapshot.folder) return
    const before = JSON.stringify([pulls.available, pulls.signIn, pulls.results])
    if (pulls.folder !== snapshot.folder) pulls.results = {}
    Object.assign(pulls, { available: result.available, signIn: result.signIn || '', folder: snapshot.folder, time: Date.now() })
    Object.assign(pulls.results, result.results)
    if (before !== JSON.stringify([pulls.available, pulls.signIn, pulls.results])) renderPullBadges()
  } catch (error) {
    pulls.time = Date.now()
    pulls.error = errorText(error)
  } finally {
    pulls.loading = false
  }
  clearTimeout(pullsTimer)
  pullsTimer = setTimeout(() => { if (!document.hidden) void loadPulls() }, 61_000)
}

// Statuses arrive after the rows, so only the rows and the pane are redrawn.
function renderPullBadges() {
  for (const row of [...byId('repos').children]) {
    const repo = state.snapshot?.repos.find(item => item.repo === row.dataset?.repo)
    if (repo) row.replaceWith(renderRepo(repo))
  }
  renderPullsPane(selected())
}

function openExternal(url) {
  Promise.resolve(window.orca.shell?.openExternal(url)).catch(fail)
}

function pullRow(repo, pull, showRepo = false) {
  const row = make('div', 'file row pull-row')
  const label = button('', () => void showPull(repo, pull.number), { cls: 'file-open' })
  label.title = pullSummary(pull)
  const name = make('span', 'file-path grow')
  if (showRepo) name.append(make('span', 'file-name truncate', repo.name))
  name.append(make('span', 'pull-number ' + pullTone(pull), '#' + pull.number), make('span', 'truncate' + (showRepo ? ' muted' : ''), pull.title))
  const detail = make('span', 'repo-branch mono truncate', showRepo ? pullStates[pull.state] === 'Open' ? (pull.isDraft ? 'Draft' : checksIcon(pull.checks)) : pullStates[pull.state]
    : `${pull.author ? pull.author + ' · ' : ''}${pull.headRefName}`)
  label.append(name, detail)
  const tools = make('span', 'file-tools row')
  if (pull.url) tools.append(button('↗', () => openExternal(pull.url), { cls: 'icon file-icon', title: 'Open on GitHub' }))
  row.append(label, tools)
  return row
}

function checksIcon(checks) {
  return checks.fail ? '× ' + checks.fail : checks.pending ? '… ' + checks.pending : checks.pass ? '✓ ' + checks.pass : 'Open'
}

function renderPullsPane(repo) {
  const body = byId('pulls-body')
  const pulls = state.pulls
  const shown = shownRepos().filter(item => !item.error)
  const branchPulls = shown.map(item => [item, pullOf(item)]).filter(([, pull]) => pull)
  const entry = repo && !repo.error ? cached(repo) : null
  byId('pulls-count').textContent = entry?.pullList ? String(entry.pullList.pulls.length) : branchPulls.length ? String(branchPulls.length) : ''
  byId('pulls-scope').textContent = repo?.name || ''
  byId('pull-add').disabled = pulls.available === false || Boolean(repo && (repo.error || !repo.branch))
  body.replaceChildren()
  if (!byId('pulls').open) return
  if (pulls.available === false) {
    body.append(make('p', 'empty', 'Pull requests need the GitHub CLI (gh) on this computer, signed in with `gh auth login`.'),
      button('Get the GitHub CLI', () => openExternal('https://cli.github.com'), { cls: 'quiet-button' }))
    return
  }
  if (pulls.signIn) {
    body.append(make('p', 'empty', pulls.signIn), button('Try Again', () => void loadPulls(true), { cls: 'quiet-button' }))
    return
  }
  if (!entry) {
    if (pulls.available === null) body.append(make('p', 'empty', 'Reading pull requests…'))
    else if (!branchPulls.length) body.append(make('p', 'empty', 'No branch shown has a pull request. Click a repository to see all of its open ones.'))
    else for (const [item, pull] of branchPulls) body.append(pullRow(item, pull, true))
    const footer = make('div', 'worktree-actions row')
    footer.append(button('+ Pull requests for a branch…', () => createPullRequests(), { cls: 'quiet-button',
      title: 'Open one pull request in each repository that has the same branch, linked to each other' }))
    body.append(footer)
    return
  }
  const result = pulls.results[repo.repo]
  const own = pullOf(repo)
  const head = make('div', 'pull-branch')
  if (result?.github === false) head.append(make('p', 'empty', 'This repository has no GitHub remote.'))
  else if (result?.error) head.append(make('p', 'error', result.error))
  else if (own) head.append(make('h3', 'pull-heading muted', 'This branch'), pullRow(repo, own))
  else if (repo.branch && !/^(main|master|trunk)$/.test(repo.branch)) {
    const line = make('div', 'row pull-create')
    line.append(make('span', 'grow muted truncate', `No pull request for ${repo.branch}.`),
      button('Create Pull Request…', () => void openPullRequest(repo), { cls: 'quiet-button', disabled: busy(repo) }))
    head.append(line)
  }
  body.append(head)
  if (result?.github === false) return
  body.append(make('h3', 'pull-heading muted', 'Open pull requests'))
  if (!entry.pullList) {
    body.append(make('p', entry.pullListError ? 'error' : 'empty', entry.pullListError || 'Reading pull requests…'))
    if (!entry.pullListError && !entry.pullListLoading) void loadPullList(repo, entry)
    return
  }
  if (!entry.pullList.pulls.length) body.append(make('p', 'empty', 'None.'))
  for (const pull of entry.pullList.pulls) body.append(pullRow(repo, pull))
  const footer = make('div', 'worktree-actions row')
  footer.append(button('Reload', () => {
    entry.pullList = null
    void loadPulls(true)
    renderPullsPane(repo)
  }, { cls: 'quiet-button', title: 'Ask GitHub again' }))
  body.append(footer)
}

async function loadPullList(repo, entry) {
  entry.pullListLoading = true
  try {
    entry.pullList = await request('pr.list', dataFor(repo))
    entry.pullListError = ''
  } catch (error) {
    entry.pullListError = errorText(error)
  } finally {
    entry.pullListLoading = false
    if (state.selected === repo.repo) renderPullsPane(current(repo) || repo)
  }
}

function forgetPulls(repo) {
  state.pulls.time = 0
  if (repo) cached(repo).pullList = null
}

async function showPull(repo, number) {
  const wrapper = make('div', 'pull-details')
  wrapper.append(make('p', 'muted', 'Reading the pull request…'))
  showDialog(`#${number} · ${repo.name}`, wrapper, [], true)
  let pull
  try {
    pull = await request('pr.details', { ...dataFor(repo), number })
  } catch (error) {
    if (wrapper.isConnected) wrapper.replaceChildren(make('p', 'error', errorText(error)))
    return
  }
  if (!wrapper.isConnected) return
  const open = pull.state === 'OPEN'
  byId('dialog-title').textContent = `#${pull.number} ${pull.title}`
  const meta = make('p', 'repo-meta mono')
  meta.textContent = [pull.slug, pull.author, `${pull.headRefName} → ${pull.baseRefName}`,
    `${pull.changedFiles} files +${pull.additions} −${pull.deletions}`].filter(Boolean).join(' · ')
  const badges = make('div', 'row pull-badges')
  badges.append(make('span', 'pull-number ' + pullTone(pull), pull.isDraft && open ? 'Draft' : pullStates[pull.state]))
  if (reviewStates[pull.reviewDecision]) badges.append(make('span', pull.reviewDecision === 'APPROVED' ? 'up' : 'warn', reviewStates[pull.reviewDecision]))
  if (open && pull.mergeable === 'CONFLICTING') badges.append(make('span', 'error', 'Conflicts with ' + pull.baseRefName))
  for (const label of pull.labels) badges.append(make('span', 'worktree-badge', label))
  wrapper.replaceChildren(meta, badges)
  if (pull.checks.list.length) {
    const checks = make('details', 'pull-section')
    checks.open = Boolean(pull.checks.fail)
    checks.append(make('summary', '', checksText(pull.checks)))
    for (const check of pull.checks.list) {
      const line = make('div', 'row pull-check')
      line.append(make('span', { pass: 'up', fail: 'error', pending: 'warn' }[check.outcome], { pass: '✓', fail: '×', pending: '…' }[check.outcome]),
        make('span', 'grow truncate', check.name))
      if (check.url) line.append(button('↗', () => openExternal(check.url), { cls: 'icon file-icon', title: 'Open the check' }))
      checks.append(line)
    }
    wrapper.append(checks)
  }
  if (pull.reviews.length) {
    wrapper.append(make('p', 'repo-meta', 'Reviews: ' + pull.reviews.map(review => `${review.login} (${review.state.toLowerCase().replace(/_/g, ' ')})`).join(', ')))
  }
  wrapper.append(make('div', 'pull-body', pull.body.trim() || 'No description.'))
  if (pull.commentCount) {
    const comments = make('details', 'pull-section')
    comments.append(make('summary', '', plural(pull.commentCount, 'comment', 'comments') + (pull.commentCount > pull.comments.length ? ` · newest ${pull.comments.length}` : '')))
    for (const comment of pull.comments) {
      const item = make('div', 'pull-comment')
      item.append(make('div', 'muted', comment.author + ' · ' + new Date(comment.createdAt).toLocaleString()), make('div', 'pull-body', comment.body))
      comments.append(item)
    }
    wrapper.append(comments)
  }
  const actions = [
    button(`Files · ${pull.changedFiles}`, () => void showPreview(repo, `#${pull.number} ${pull.title}`, 'pr.diff', { number: pull.number }, { label: `pull request #${pull.number} → ${pull.baseRefName}` })),
    button('Open on GitHub', () => openExternal(pull.url))
  ]
  if (open) actions.push(button('Review in Worktree…', () => void reviewPull(repo, pull), { title: 'Check the pull request out in its own worktree, optionally as an Orca workspace with an agent reviewing it' }))
  if (open && !pull.isDraft) actions.push(submit('Merge…', async () => mergePull(repo, pull)))
  byId('dialog-actions').replaceChildren(...actions, button('Close', () => dialog.close()))
}

function mergePull(repo, pull) {
  const wrapper = make('div', 'stash-form')
  const method = make('select')
  method.setAttribute('aria-label', 'Merge method')
  for (const [value, text] of [['merge', 'Create a merge commit'], ['squash', 'Squash and merge'], ['rebase', 'Rebase and merge']]) {
    const option = make('option', '', text)
    option.value = value
    method.append(option)
  }
  const remove = make('input')
  remove.type = 'checkbox'
  remove.checked = !pull.isCrossRepository
  remove.disabled = pull.isCrossRepository
  const removeLabel = make('label', 'stash-index row')
  removeLabel.append(remove, `Delete the branch ${pull.headRefName} on GitHub afterwards`)
  const warnings = [
    pull.checks.fail && plural(pull.checks.fail, 'check is', 'checks are') + ' failing.',
    pull.checks.pending && plural(pull.checks.pending, 'check has', 'checks have') + ' not finished.',
    pull.reviewDecision && pull.reviewDecision !== 'APPROVED' && reviewStates[pull.reviewDecision] + '.',
    pull.mergeable === 'CONFLICTING' && `It conflicts with ${pull.baseRefName}.`
  ].filter(Boolean)
  wrapper.append(make('p', 'repo-meta', `Merge #${pull.number} into ${pull.baseRefName} of ${pull.slug}. Only the commit shown, ${pull.headRefOid.slice(0, 8)}, is merged: if someone pushes meanwhile, nothing happens.`))
  if (warnings.length) wrapper.append(make('p', 'warn', warnings.join(' ')))
  wrapper.append(method, removeLabel, make('p', 'muted', 'Your local branches and worktrees are left as they are.'))
  showDialog(`Merge #${pull.number} · ${repo.name}`, wrapper, [submit('Merge Pull Request', async () => {
    const result = await request('pr.merge', { ...dataFor(repo), number: pull.number, method: method.value, head: pull.headRefOid, deleteBranch: remove.checked })
    forgetPulls(repo)
    const done = make('div', 'stash-form')
    done.append(make('p', 'repo-meta', `#${pull.number} was merged into ${pull.baseRefName}.${result.deleted ? ` ${pull.headRefName} was deleted on GitHub.` : ''}`))
    const local = state.snapshot?.repos.filter(item => item.family && item.family === repo.family && item.branch === pull.headRefName)
    if (local?.length) done.append(make('p', 'muted', `${pull.headRefName} is still checked out in ${local.map(item => item.name).join(', ')}. Switch to ${pull.baseRefName} and pull when you are done with it.`))
    showDialog(`Merged #${pull.number}`, done, [button('Open on GitHub', () => openExternal(pull.url))])
    void refresh(false, true)
    void loadPulls(true)
  })])
}

function reviewPrompt(pull) {
  return [`Review pull request #${pull.number} "${pull.title}" of ${pull.slug} (${pull.headRefName} → ${pull.baseRefName}). This worktree has its head checked out.`, '',
    `Read it with \`gh pr view ${pull.number} -R ${pull.slug}\` and \`gh pr diff ${pull.number} -R ${pull.slug}\`, look at the code around each change, and run the project's checks if they are quick.`, '',
    'Report, most serious first: bugs, behaviour changes that look unintended, security problems, missing tests, and unclear code. Point at files and lines.', '',
    'Do not push, comment on GitHub, approve or merge. Stop when the report is written so I can read it.'].join('\n')
}

async function reviewPull(repo, pull) {
  const wrapper = make('div', 'stash-form')
  wrapper.append(make('p', 'muted', 'Reading worktrees…'))
  showDialog(`Review #${pull.number} · ${repo.name}`, wrapper, [], true)
  let trees
  try {
    trees = cached(repo).trees || await request('repo.worktrees', dataFor(repo))
  } catch (error) {
    if (wrapper.isConnected) wrapper.replaceChildren(make('p', 'error', errorText(error)))
    return
  }
  if (!wrapper.isConnected) return
  const host = state.snapshot?.host || {}
  const canWorkspace = Boolean(trees.project && host.createWorkspace)
  const managed = make('input')
  managed.type = 'checkbox'
  managed.checked = canWorkspace
  const managedLabel = make('label', 'stash-index row')
  managedLabel.append(managed, `Create as an Orca workspace in ${trees.project?.name || ''}`)
  const agent = agentPicker('Do not start an agent')
  agent.value = host.launchAgent ? state.agentKind : ''
  const task = make('textarea', 'agent-prompt')
  task.setAttribute('aria-label', 'Task for the agent')
  task.maxLength = 8000
  task.value = reviewPrompt(pull)
  const hint = make('p', 'repo-meta')
  const launch = make('div', 'stash-form')
  launch.append(agent, task)
  const folder = repo.repo.replace(/\/[^/]+$/, '') + '/' + repo.name + '-pr-' + pull.number
  function sync() {
    launch.hidden = !managed.checked || !host.launchAgent
    task.hidden = !agent.value
    hint.textContent = managed.checked
      ? `Fetches the pull request into pr/${pull.number}, and Orca makes a workspace review-pr-${pull.number} from it.` + (agent.value ? ` ${agent.value} starts there and reviews it.` : '')
      : `Fetches the pull request into pr/${pull.number} and checks it out in ${folder}.`
  }
  managed.addEventListener('change', sync)
  agent.addEventListener('change', sync)
  wrapper.replaceChildren(hint)
  if (canWorkspace) wrapper.append(managedLabel, launch)
  sync()
  showDialog(`Review #${pull.number} · ${repo.name}`, wrapper, [submit(managed.checked && agent.value ? 'Start Review' : 'Check Out', async () => {
    if (managed.checked && agent.value && !task.value.trim()) throw new Error('Write the task for the agent, or choose not to start one.')
    const result = await request('pr.review', { ...dataFor(repo), number: pull.number, workspace: managed.checked,
      ...(managed.checked ? { project: trees.project.id } : {}), ...(managed.checked && agent.value ? { agent: agent.value, prompt: task.value } : {}) })
    const done = make('div', 'stash-form')
    if (result.existing) done.append(make('p', 'repo-meta', `pr/${pull.number} is already checked out at ${result.existing}.`))
    else if (result.workspace) done.append(make('p', 'repo-meta', `The workspace review-pr-${pull.number} is ready.` + (agent.value ? ` ${agent.value} is reviewing #${pull.number} there.` : '')))
    else done.append(make('p', 'repo-meta', `#${pull.number} is checked out at ${result.path}.`))
    const actions = []
    if (result.workspace && host.openWorkspace) actions.push(button('Open Workspace', () => { dialog.close(); void openWorkspace(result.workspace) }))
    if (result.terminal && host.focusTerminal) actions.push(button('Show Agent', () => void request('agent.focus', { terminal: result.terminal }).catch(fail)))
    showDialog(`Review #${pull.number} · ${repo.name}`, done, actions)
    cached(repo).trees = null
    void refresh(true, true)
  })], true)
}

function pullForm(draft) {
  const base = make('select')
  base.setAttribute('aria-label', 'Base branch')
  for (const name of draft.bases.length ? draft.bases : [draft.base].filter(Boolean)) {
    const option = make('option', '', 'Into ' + name)
    option.value = name
    base.append(option)
  }
  base.value = draft.base
  const title = make('input')
  title.setAttribute('aria-label', 'Title')
  title.placeholder = 'Title'
  title.maxLength = 256
  title.value = draft.title
  const body = make('textarea', 'agent-prompt')
  body.setAttribute('aria-label', 'Description')
  body.placeholder = 'Description (Markdown)'
  body.maxLength = 30_000
  body.value = draft.body
  const asDraft = make('input')
  asDraft.type = 'checkbox'
  const draftLabel = make('label', 'stash-index row')
  draftLabel.append(asDraft, 'Open as a draft')
  return { base, title, body, asDraft, draftLabel }
}

function pushNote(draft) {
  if (!draft.upstream) return `Publishes ${draft.branch} to ${draft.pushRemote} first.`
  if (draft.ahead) return `Pushes ${draft.ahead} ${draft.ahead === 1 ? 'commit' : 'commits'} to ${draft.upstream} first.`
  return ''
}

async function openPullRequest(repo) {
  const wrapper = make('div', 'stash-form')
  wrapper.append(make('p', 'muted', 'Reading the branch…'))
  showDialog('New pull request · ' + repo.name, wrapper, [], true)
  let draft
  try {
    draft = await request('pr.draft', dataFor(repo))
    if (!draft.github) throw new Error('This repository has no GitHub remote.')
  } catch (error) {
    if (wrapper.isConnected) wrapper.replaceChildren(make('p', 'error', errorText(error)))
    return
  }
  if (!wrapper.isConnected) return
  const existing = pullOf(repo)
  if (draft.branch === draft.base) {
    wrapper.replaceChildren(make('p', 'repo-meta', `${draft.branch} is the default branch of ${draft.slug}. Create a branch for the change first, then open its pull request.`))
    return
  }
  if (existing?.state === 'OPEN') {
    wrapper.replaceChildren(make('p', 'repo-meta', `${draft.branch} already has the open pull request #${existing.number}.`))
    byId('dialog-actions').prepend(button('Show It', () => void showPull(repo, existing.number)))
    return
  }
  const form = pullForm(draft)
  const notes = [
    `${draft.branch} → ${draft.slug}` + (draft.commits ? ` · ${draft.commits} ${draft.commits === 1 ? 'commit' : 'commits'}` : ''),
    pushNote(draft),
    draft.changed ? `${draft.changed} uncommitted ${draft.changed === 1 ? 'change is' : 'changes are'} not included.` : '',
    draft.behind ? `${draft.branch} is ${draft.behind} behind ${draft.upstream}: pull first.` : ''
  ].filter(Boolean)
  wrapper.replaceChildren(make('p', 'repo-meta mono', notes.shift()), ...notes.map(note => make('p', 'warn', note)), form.base, form.title, form.body, form.draftLabel)
  showDialog('New pull request · ' + repo.name, wrapper, [submit('Create Pull Request', async () => {
    const created = await request('pr.create', { ...dataFor(repo), branch: draft.branch, oid: draft.oid, base: form.base.value,
      title: form.title.value, body: form.body.value, draft: form.asDraft.checked })
    forgetPulls(repo)
    showCreated([{ repo, ...created }])
    void refresh(false, true)
    void loadPulls(true)
  })], true)
  form.title.focus()
}

function showCreated(results) {
  const done = make('div', 'stash-form')
  for (const result of results) {
    const line = make('div', 'row pull-create')
    if (result.error) line.append(make('span', 'grow error', `${result.repo.name}: ${result.error}`))
    else {
      line.append(make('span', 'grow truncate', `${result.repo.name} · ${result.slug}#${result.number}`))
      if (result.url) line.append(button('Open on GitHub', () => openExternal(result.url), { cls: 'quiet-button' }))
    }
    done.append(line)
  }
  showDialog(results.length === 1 ? 'Pull request created' : 'Pull requests', done)
}

/** One pull request per repository that has the same branch, each linking to the others. */
function createPullRequests() {
  // Repositories whose branch already has an open pull request are listed, unchecked, so the set is complete.
  const repos = shownRepos().filter(repo => repo.branch && !/^(main|master|trunk)$/.test(repo.branch) && !repo.error &&
    state.pulls.results[repo.repo]?.github !== false)
  const chosen = repos.filter(repo => state.selection.has(repo.repo))
  const counts = new Map()
  for (const repo of repos) counts.set(repo.branch, (counts.get(repo.branch) || 0) + 1)
  const names = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  if (!names.length) {
    showDialog('New pull requests', make('p', 'empty', 'No repository shown is on a feature branch with a GitHub remote.'))
    return
  }
  const wrapper = make('div', 'stash-form')
  const branch = make('select')
  branch.setAttribute('aria-label', 'Branch')
  for (const [name, count] of names) {
    const option = make('option', '', `${name} · ${count} ${count === 1 ? 'repository' : 'repositories'}`)
    option.value = name
    branch.append(option)
  }
  const favourite = chosen.length ? chosen[0].branch : names.find(([name]) => !/^(main|master|develop|trunk)$/.test(name))?.[0]
  if (favourite) branch.value = favourite
  const list = make('div', 'pull-targets')
  const title = make('input')
  title.setAttribute('aria-label', 'Title')
  title.placeholder = 'Title, shared by every pull request'
  title.maxLength = 256
  const body = make('textarea', 'agent-prompt')
  body.setAttribute('aria-label', 'Description')
  body.placeholder = 'Description (Markdown). Links to the other pull requests are added below it.'
  body.maxLength = 25_000
  const asDraft = make('input')
  asDraft.type = 'checkbox'
  const draftLabel = make('label', 'stash-index row')
  draftLabel.append(asDraft, 'Open as drafts')
  const rows = []
  let version = 0
  async function fill() {
    const id = ++version
    list.replaceChildren()
    rows.length = 0
    const members = repos.filter(repo => repo.branch === branch.value)
    for (const repo of members) {
      const row = { repo, check: make('input'), base: make('select'), note: make('span', 'muted truncate', 'Reading…'), draft: null }
      row.check.type = 'checkbox'
      row.check.checked = !chosen.length || state.selection.has(repo.repo)
      row.base.disabled = true
      row.base.setAttribute('aria-label', 'Base branch of ' + repo.name)
      const line = make('label', 'row pull-target')
      line.append(row.check, make('span', 'file-name truncate', repo.name), row.base, row.note)
      list.append(line)
      rows.push(row)
    }
    await Promise.all(rows.map(async row => {
      const open = pullOf(row.repo)?.state === 'OPEN' ? pullOf(row.repo) : null
      if (open) {
        row.check.checked = false
        row.check.disabled = true
        row.note.textContent = `has #${open.number}`
        row.base.style.visibility = 'hidden'
        return
      }
      try {
        const draft = await request('pr.draft', dataFor(row.repo))
        if (id !== version) return
        if (!draft.github) throw new Error('No GitHub remote')
        if (draft.branch === draft.base) throw new Error('It is the default branch here')
        row.draft = draft
        for (const name of draft.bases.length ? draft.bases : [draft.base].filter(Boolean)) row.base.append(make('option', '', name))
        row.base.value = draft.base
        row.base.disabled = false
        row.note.textContent = [draft.commits ? plural(draft.commits, 'commit', 'commits') : '', pushNote(draft) && 'will push', draft.changed ? `${draft.changed} uncommitted` : ''].filter(Boolean).join(' · ')
        if (!title.value && draft.title) title.value = draft.title
      } catch (error) {
        if (id !== version) return
        row.check.checked = false
        row.check.disabled = true
        row.note.textContent = errorText(error)
        row.note.className = 'error truncate'
      }
    }))
  }
  branch.addEventListener('change', () => {
    title.value = ''
    void fill()
  })
  wrapper.append(make('p', 'repo-meta', 'Opens a pull request in each repository checked below, all with this title and description, and links them to each other.'),
    branch, list, title, body, draftLabel)
  void fill()
  showDialog('New pull requests', wrapper, [submit('Create Pull Requests', async () => {
    const picked = rows.filter(row => row.check.checked && row.draft)
    if (!picked.length) throw new Error('Check at least one repository.')
    if (!title.value.trim()) throw new Error('Enter a title.')
    const results = []
    for (const row of picked) {
      byId('dialog-error').textContent = `Creating ${results.length + 1} of ${picked.length}: ${row.repo.name}…`
      try {
        const created = await request('pr.create', { ...dataFor(row.repo), branch: row.draft.branch, oid: row.draft.oid, base: row.base.value,
          title: title.value, body: body.value, draft: asDraft.checked })
        results.push({ repo: row.repo, ...created })
      } catch (error) {
        results.push({ repo: row.repo, error: errorText(error) })
      }
      forgetPulls(row.repo)
    }
    const made = results.filter(result => !result.error && result.number)
    if (made.length > 1) {
      for (const result of made) {
        const others = made.filter(other => other !== result).map(other => `- ${other.slug}#${other.number}`)
        const text = (body.value.trim() ? body.value.trim() + '\n\n' : '') + '---\nRelated pull requests:\n' + others.join('\n')
        try {
          await request('pr.editBody', { ...dataFor(result.repo), number: result.number, body: text })
        } catch (error) {
          result.error = 'Created, but the links to the others could not be added: ' + errorText(error)
        }
      }
    }
    showCreated(results)
    void refresh(false, true)
    void loadPulls(true)
  })], true)
}
