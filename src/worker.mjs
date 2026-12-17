import path from 'node:path'
import { realpath } from 'node:fs/promises'
import { blobOID } from './diff.mjs'
import { available as ghAvailable, branchPull, createPull, editBody, fetchPull, listPulls, mergePull, pullDetails, pullDiff, pullDraft, target as githubTarget } from './github.mjs'
import { denial, normalizeRules, protects, review } from './guard.mjs'
import { acceptConflictSide, addWorktree, applyPartialDiff, blameLines, branches, changeRemote, changeWorktree, clonePlan, cloneRepository, commitDetails, completeMerge, conflictVersions, discover, fileBaseline, fileBlame, fileDiff, fileHistory, filePath, findByContent, git, history, ignoreFiles, initRepository, mergeDocument, operation, parallel, references, remotes, stageHunk, stashes, status, sync, withLineStats, worktreeIdentity, worktrees } from './git.mjs'

const message = error => String(error?.message || error).slice(0, 1500)
const branchText = repo => repo.branch || (repo.oid ? 'Detached · ' + repo.oid.slice(0, 8) : 'No branch')
const rootKey = 'manual-root'
const ttl = 30_000
const fetchKey = 'auto-fetch'
const guardKey = 'guard'
const agentKinds = ['claude', 'codex', 'gemini', 'opencode', 'cursor', 'copilot', 'droid', 'pi', 'qwen-code', 'kimi', 'grok', 'devin', 'antigravity', 'kiro']
const syncActions = ['fetch', 'fetchAll', 'pull', 'pullRebase', 'pullMerge', 'push', 'forcePush', 'sync']
let stop

export default function activate(orca) {
  const scans = new Map()
  const running = new Set()
  const jobs = new Map()
  const identities = new Map()
  const uploads = new Map()
  const clones = new Map()
  const fetching = new Map()
  let generation = 0
  // Opening files and workspaces is optional access: without it those controls stay hidden.
  const access = { 'editor.open': 'workspace:write', 'workspace.open': 'workspace:write', 'terminal.focus': 'workspace:write',
    'workspace.create': 'workspace:create', 'agents.list': 'agent:read', 'agent.launch': 'agent:launch', 'notifications.show': 'notifications:show' }
  const can = method => orca.host.has(method) && (!access[method] || orca.grantedCapabilities.includes(access[method]))
  const saved = new Map()
  const places = new Map()
  const blocked = []
  let rules = null

  async function notify(title, body = '') {
    if (!can('notifications.show')) return
    try {
      const shown = await orca.host.call('notifications.show', { title, ...(body ? { body: String(body).slice(0, 400) } : {}) })
      if (!shown?.delivered) orca.log(`Notification not delivered: ${title}`)
    } catch (error) {
      orca.log(message(error))
    }
  }

  // Tells open panels that Git state probably changed. A burst of saves or tool calls sends one message.
  let nudging = null
  function nudge(reason, delay = 400) {
    if (nudging) return
    nudging = setTimeout(() => {
      nudging = null
      try {
        orca.panels.post('changed', { reason })
      } catch (error) {
        orca.log(message(error))
      }
    }, delay)
    nudging.unref?.()
  }

  // Requests carry at most 64 KiB, so a merge result arrives in parts.
  function takeUpload(panel, id) {
    const key = panel.id + ':' + id
    const upload = uploads.get(key)
    uploads.delete(key)
    if (!upload?.complete) throw new Error('The edited text did not arrive. Try again.')
    return upload.parts.join('')
  }

  async function localWorkspaces(includeStatus = false) {
    const { workspaces } = await orca.host.call('workspace.list', includeStatus ? { includeStatus: true } : {})
    const rows = []
    for (const row of workspaces.filter(row => !row.hostId || row.hostId === 'local')) {
      try {
        rows.push({ ...row, real: await realpath(row.path) })
      } catch {
        // A workspace whose folder is gone cannot hold the file.
      }
    }
    // Hooks name a workspace by id and must answer at once, so its folder is kept at hand.
    places.clear()
    for (const row of rows) {
      places.set(row.id, row.real)
      if (row.projectId) places.set(`${row.projectId}::${row.path}`, row.real)
    }
    return rows
  }

  /**
   * The folder of the workspace a hook or event names. Hooks and events name it by project and
   * folder (`<project>::<path>`), `workspace.list` by its own id, with or without a host prefix.
   */
  function place(id) {
    if (!id) return ''
    if (places.has(id)) return places.get(id)
    const folder = id.split('::')[1]
    if (folder && path.isAbsolute(folder)) return folder
    const match = [...places].filter(([key]) => key.endsWith(':' + id) || id.endsWith(':' + key))
    return match.length === 1 ? match[0][1] : ''
  }

  /** The deepest local workspace whose folder holds `target`; of several on one folder, the focused one. */
  async function holder(target) {
    const rows = (await localWorkspaces()).filter(row => target === row.real || target.startsWith(row.real + path.sep))
    const depth = Math.max(...rows.map(row => row.real.length))
    const deepest = rows.filter(row => row.real.length === depth)
    if (deepest.length < 2) return deepest[0]
    const focused = (await orca.host.call('workspace.readContext'))?.workspaceId
    return deepest.find(row => row.id === focused) || deepest[0]
  }

  async function identity(repo) {
    if (!identities.has(repo)) {
      try {
        identities.set(repo, await worktreeIdentity(repo))
      } catch {
        return { linked: false, commonDir: '' }
      }
      if (identities.size > 400) identities.delete(identities.keys().next().value)
    }
    return identities.get(repo)
  }

  async function workspace() {
    const context = await orca.host.call('workspace.readContext')
    if (!context?.workspaceId) return null
    const { workspaces } = await orca.host.call('workspace.list')
    const matches = workspaces.filter(row => row.id === context.workspaceId || row.id.endsWith(':' + context.workspaceId))
    return matches.length === 1 ? matches[0] : null
  }

  async function scope() {
    const root = await orca.storage.get(rootKey)
    if (root) return { folder: root, label: path.basename(root) || root, manual: true }
    const active = await workspace()
    if (active?.hostId && active.hostId !== 'local') {
      return { folder: null, label: active.name, reason: 'Open a local Orca workspace or choose a local folder.' }
    }
    return { folder: active?.path || null, label: active?.name ?? null, manual: false }
  }

  /**
   * Adds the linked worktrees of the repositories found, wherever their folders are: Orca keeps
   * the ones it creates outside the project, and they are part of the same work.
   */
  async function withWorktrees(scanned) {
    const known = new Set(scanned.paths)
    const outside = []
    await parallel(scanned.paths, 6, async repo => {
      try {
        for (const tree of (await worktrees(repo)).list) {
          if (tree.bare || tree.prunable) continue
          const real = await realpath(tree.path)
          if (known.has(real) || known.size >= 200) continue
          known.add(real)
          outside.push(real)
        }
      } catch {
        // A repository whose worktrees cannot be listed still shows itself.
      }
    })
    return { ...scanned, paths: [...scanned.paths, ...outside.sort()], outside }
  }

  function scan(folder, force = false) {
    const cached = scans.get(folder)
    if (cached && (!cached.ready || (!force && Date.now() - cached.ready < ttl))) return cached.result
    const next = { result: discover(folder).then(withWorktrees) }
    scans.set(folder, next)
    if (scans.size > 12) scans.delete(scans.keys().next().value)
    next.result.then(() => { next.ready = Date.now() }, () => {
      if (scans.get(folder) === next) scans.delete(folder)
    })
    return next.result
  }

  async function allowed(input) {
    const current = await scope()
    if (!current.folder || input?.folder !== current.folder) throw new Error('The workspace changed. Refresh the panel.')
    return scan(current.folder)
  }

  async function validateRepo(repo) {
    const actual = (await git(repo, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '')
    if (await realpath(actual) !== repo) throw new Error('The repository moved. Refresh the panel.')
    return repo
  }

  async function inclusion(input) {
    const scanned = await allowed(input)
    if (!scanned.paths.includes(input.repo)) throw new Error('Repository is outside the current scan.')
    return validateRepo(input.repo)
  }

  const turns = new Map()
  async function inTurn(key, run) {
    const next = (turns.get(key) || Promise.resolve()).then(run, run)
    const settled = next.catch(() => {})
    turns.set(key, settled)
    try {
      return await next
    } finally {
      if (turns.get(key) === settled) turns.delete(key)
    }
  }

  async function useRepo(repo, run) {
    if (running.has(repo)) throw new Error('A Git action is already running in this repository.')
    running.add(repo)
    try {
      return await run(repo)
    } finally {
      running.delete(repo)
    }
  }

  async function updateBar() {
    const version = ++generation
    let text = ''
    let tooltip = ''
    try {
      const active = await workspace()
      if (active?.path && (!active.hostId || active.hostId === 'local')) {
        const repo = await status(active.path)
        const counts = [repo.behind && '↓' + repo.behind, repo.ahead && '↑' + repo.ahead].filter(Boolean).join(' ')
        text = branchText(repo) + (repo.changed ? '*' : '') + (counts ? ' ' + counts : '')
        tooltip = [`${active.name} · ${active.path}`, branchText(repo) + (repo.upstream ? ' → ' + repo.upstream : ''),
          repo.conflicts ? repo.conflicts + ' conflicts' : repo.changed ? repo.changed + ' changed files' : 'Working tree clean',
          ...(repo.upstream ? ['Click to fetch'] : [])].join('\n')
      } else if (active?.branch) {
        text = active.branch
        tooltip = `${active.name} · ${active.branch}`
      }
    } catch {
      // A folder workspace can have several repositories and no checked-out branch of its own.
    }
    if (version === generation) await orca.host.call('statusBar.update', { id: 'branch', text, tooltip, visible: Boolean(text) })
  }

  const refreshBar = () => updateBar().catch(error => orca.log(message(error)))
  orca.events.on('workspace.changed', refreshBar)
  const timer = setInterval(refreshBar, 16_000)
  timer.unref?.()

  // Opt-in, as in VS Code's `git.autofetch`: keeps incoming counts current for the folder the panel showed.
  let round = null
  async function autoFetch() {
    if (round || !(await orca.storage.get(fetchKey))) return
    const current = await scope()
    const cached = current.folder && scans.get(current.folder)
    if (!cached?.ready || [...jobs.values()].some(job => job.pending)) return
    const { paths } = await cached.result
    const news = []
    round = parallel(paths, 3, async repo => {
      if (running.has(repo)) return
      const task = (async () => {
        try {
          const snapshot = await status(repo)
          if (!snapshot.branch || !snapshot.upstream) return
          await sync(repo, snapshot.branch, 'fetch')
          const behind = (await status(repo)).behind
          if (behind > snapshot.behind) news.push(`${path.basename(repo)} ↓${behind}`)
        } catch {
          // Offline or no access: the next round tries again.
        }
      })()
      fetching.set(repo, task)
      await task
      fetching.delete(repo)
    })
    try {
      await round
    } finally {
      round = null
    }
    if (news.length) {
      void notify(news.length === 1 ? 'New incoming commits' : `New incoming commits in ${news.length} repositories`, news.sort().join(', '))
      nudge('fetch')
    }
    await refreshBar()
  }
  const fetchTimer = setInterval(() => void autoFetch().catch(error => orca.log(message(error))), 180_000)
  fetchTimer.unref?.()
  stop = () => {
    clearInterval(timer)
    clearInterval(fetchTimer)
  }

  void Promise.resolve(orca.storage.get(guardKey)).then(value => { rules ||= normalizeRules(value) }, () => {})
  void localWorkspaces().catch(() => {})

  /** The directory a Git call of an agent's command runs in, as far as the command line tells. */
  function runsIn(event, call) {
    let cwd = place(event.workspaceId)
    for (const step of [call.cd, ...call.dirs]) if (step) cwd = path.resolve(cwd || path.sep, step.replace(/^~(?=\/|$)/, process.env.HOME || '~'))
    return cwd
  }

  function refuse(event, command, reason) {
    blocked.unshift({ time: Date.now(), agent: event.agent || '', command: command.slice(0, 300), reason })
    blocked.length = Math.min(blocked.length, 20)
    void notify('Git Workspace stopped an agent', reason + ': ' + command.slice(0, 160))
    nudge('guard')
    return { deny: denial(reason) }
  }

  const hook = (name, handler) => {
    try {
      orca.hooks?.on(name, handler)
    } catch (error) {
      orca.log(`${name}: ${message(error)}`)
    }
  }
  // The answer is ready before any host call: a call that fails ahead of it would let the action through.
  hook('agent.tool.before', async event => {
    const command = Array.isArray(event.input?.command) ? event.input.command.join(' ') : event.input?.command
    if (!rules?.enabled || typeof command !== 'string' || !command.includes('git')) return
    const verdict = review(command, rules)
    if (verdict.deny) return refuse(event, command, verdict.deny)
    for (const check of verdict.checks) {
      let branch = check.names.find(name => protects(rules, name))
      if (!branch && check.current) {
        const cwd = runsIn(event, check.call)
        if (!cwd) continue
        try {
          const current = (await status(cwd)).branch
          if (protects(rules, current)) branch = current
        } catch {
          // Not a repository the plugin can read: nothing to protect.
        }
      }
      if (branch) return refuse(event, command, `agents may not ${check.action} the protected branch ${branch}`)
    }
  })
  hook('agent.tool.after', event => {
    if (/bash|shell|exec|edit|write|patch|create|delete|move|notebook/i.test(event.tool || '')) nudge('agent')
  })
  hook('editor.save.before', event => {
    // Passes at once. The path is remembered so the Git view can name the file it shows.
    const base = place(event.workspaceId)
    const target = path.isAbsolute(event.path) ? event.path : base ? path.join(base, event.path) : ''
    if (target && typeof event.text === 'string' && event.text.length < 2_000_000) {
      saved.set(blobOID(event.text), target)
      if (saved.size > 300) saved.delete(saved.keys().next().value)
    }
    nudge('save', 600)
  })

  for (const name of ['workspace.created', 'workspace.removed']) {
    orca.events.on(name, () => {
      scans.clear()
      identities.clear()
      void localWorkspaces().catch(() => {})
      nudge('workspace')
    })
  }
  orca.events.on('agent.status.changed', () => nudge('agent'))

  // Commands run without the panel, so they report through a notification.
  async function command(action, title, choose) {
    const current = await scope()
    if (!current.folder) {
      await notify(title, 'Open a local Orca workspace first.')
      return 'No local workspace.'
    }
    const scanned = await scan(current.folder)
    const active = choose === 'active' ? await workspace() : null
    const targets = []
    await parallel(scanned.paths, 6, async repo => {
      try {
        const snapshot = await status(repo)
        const tracked = snapshot.branch && snapshot.upstream
        const wanted = choose === 'active' ? active?.path && await realpath(active.path) === repo
          : choose === 'tracked' ? tracked
          : choose === 'behind' ? tracked && snapshot.behind && !snapshot.ahead && !snapshot.changed
          : tracked && !snapshot.changed
        if (wanted) targets.push({ repo, branch: snapshot.branch || '' })
      } catch {
        // A repository that cannot be read is left out.
      }
    })
    if (!targets.length) {
      const text = choose === 'active' ? 'The active workspace is not a single repository. Use the commands for all repositories.' : 'No repository needs it.'
      await notify(title, text)
      return text
    }
    const { job, done } = startJob('command', current.folder, action, targets)
    void done.then(() => {
      const count = outcome => job.results.filter(result => result.outcome === outcome).length
      const parts = [[count('success'), 'succeeded'], [count('skipped'), 'skipped'], [count('error'), 'failed']].filter(([total]) => total)
      const only = job.results.length === 1 ? job.results[0].message : ''
      void notify(title, only || parts.map(([total, label]) => `${total} ${label}`).join(', '))
      nudge('sync')
    })
    return `${title}: ${targets.length} ${targets.length === 1 ? 'repository' : 'repositories'}`
  }
  const commands = {
    fetchAll: ['fetch', 'Fetch all repositories', 'tracked'],
    pullAll: ['pull', 'Pull all repositories', 'behind'],
    syncAll: ['sync', 'Sync all repositories', 'clean'],
    fetchActive: ['fetch', 'Fetch', 'active'],
    syncActive: ['sync', 'Sync', 'active']
  }
  for (const [id, [action, title, choose]] of Object.entries(commands)) {
    try {
      orca.commands?.register(id, async () => {
        try {
          return await command(action, title, choose)
        } catch (error) {
          await notify(title, message(error))
          return message(error)
        }
      })
    } catch (error) {
      orca.log(`${id}: ${message(error)}`)
    }
  }

  orca.panels.handle('settings.set', async input => {
    if (typeof input?.autoFetch !== 'boolean') throw new Error('Invalid setting.')
    await orca.storage.set(fetchKey, input.autoFetch)
    if (input.autoFetch) void autoFetch().catch(error => orca.log(message(error)))
    return { autoFetch: input.autoFetch }
  })

  orca.panels.handle('folder.init', async input => {
    const scanned = await allowed(input)
    const repo = await initRepository(scanned.root, input.name)
    scans.delete(input.folder)
    return { repo }
  })

  // A clone can outlast one request, so the panel starts it and asks again for the outcome.
  orca.panels.handle('clone.start', async (input, { panel }) => {
    const scanned = await allowed(input)
    if (clones.get(panel.id)?.pending) throw new Error('A clone is already running in this panel.')
    const plan = await clonePlan(scanned.root, input.url, input.name)
    const job = { pending: true, folder: input.folder, name: path.basename(plan.target), repo: '', error: '' }
    clones.set(panel.id, job)
    if (clones.size > 25) clones.delete([...clones].find(([, previous]) => !previous.pending)?.[0])
    void cloneRepository(scanned.root, plan).then(repo => {
      job.repo = repo
      scans.delete(input.folder)
      void notify('Clone finished', job.name + ' is ready in Git Workspace.')
    }, error => {
      job.error = message(error)
      void notify('Clone failed', job.name + ': ' + job.error)
    }).finally(() => {
      job.pending = false
      nudge('workspace')
    })
    return job
  })

  orca.panels.handle('clone.status', async (input, { panel }) => clones.get(panel.id) || null)

  orca.panels.handle('scope.set', async input => {
    const folder = input?.folder
    if (folder === null) await orca.storage.delete(rootKey)
    else {
      if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw new Error('Enter an absolute folder path.')
      await scan(folder, true)
      await orca.storage.set(rootKey, folder)
    }
    return { saved: true }
  })

  orca.panels.handle('repos.list', async input => {
    const current = await scope()
    if (!current.folder) return { ...current, repos: [], warnings: [] }
    const scanned = await scan(current.folder, input?.rescan === true)
    let live = []
    let agents = null
    try {
      live = await localWorkspaces(true)
      // Several workspaces can share one folder; the focused one speaks for it.
      const focused = (await orca.host.call('workspace.readContext'))?.workspaceId
      live.sort((a, b) => Number(b.id === focused) - Number(a.id === focused))
      if (can('agents.list')) {
        agents = (await orca.host.call('agents.list')).agents.map(agent => ({ terminal: agent.terminalId, title: agent.title || agent.task?.title || '',
          agent: agent.agent || '', state: agent.state, since: agent.stateStartedAt }))
      }
    } catch (error) {
      orca.log(message(error))
    }
    const repos = await parallel(scanned.paths, 6, async repo => {
      const outside = scanned.outside.includes(repo)
      const relative = outside ? repo : path.relative(scanned.root, repo)
      const row = { repo, name: path.basename(repo), relative: relative || '.', ...(outside ? { outside } : {}) }
      // A repository that is itself an Orca workspace carries that workspace's agent status.
      const own = live.find(item => item.real === repo)
      if (own) row.workspace = { id: own.id, name: own.name, state: own.status?.state || '', unread: own.status?.unread === true }
      try {
        const [{ files, ...summary }, tree] = await Promise.all([status(repo), identity(repo)])
        return { ...row, ...summary, linked: tree.linked, family: tree.commonDir, busy: running.has(repo) }
      } catch (error) {
        return { ...row, error: message(error) }
      }
    })
    repos.sort((a, b) => Number(b.relative === '.') - Number(a.relative === '.') ||
      urgency(b) - urgency(a) || a.relative.localeCompare(b.relative))
    return { ...current, repos, limited: scanned.limited, warnings: scanned.warnings, autoFetch: Boolean(await orca.storage.get(fetchKey)),
      agents, agentKinds,
      host: { openFile: can('editor.open'), openWorkspace: can('workspace.open'), createWorkspace: can('workspace.create'),
        launchAgent: can('agent.launch'), focusTerminal: can('terminal.focus'), guard: Boolean(orca.hooks) } }
  })

  orca.panels.handle('repo.status', async input => {
    const repo = await inclusion(input)
    const [snapshot, local, remotes, inProgress] = await Promise.all([
      status(repo), branches(repo), git(repo, ['remote']), operation(repo)
    ])
    return { ...snapshot, files: await withLineStats(repo, snapshot.files), local: local.slice(0, 300), remotes: remotes.trim().split('\n').filter(Boolean), inProgress }
  })

  orca.panels.handle('repo.diff', async input => {
    const repo = await inclusion(input)
    const snapshot = await status(repo)
    const file = snapshot.files.find(file => file.name === input.name)
    if (!file) throw new Error('This file’s status changed. Refresh the repository.')
    const mode = input.staged ? 'staged' : file.xy === '??' ? 'untracked' : 'working'
    return fileDiff(repo, mode, file.name, file.previous)
  })

  orca.panels.handle('repo.history', async input => {
    const repo = await inclusion(input)
    const { ref } = input
    if (!['all', 'HEAD', 'compare'].includes(ref)) {
      const branch = (await branches(repo)).find(branch => 'refs/heads/' + branch.name === ref)
      if (!branch) throw new Error('That local branch is unavailable.')
    }
    const limit = Math.min(200, Math.max(40, Number(input.limit) || 40))
    return history(repo, ref, limit)
  })

  orca.panels.handle('repo.commitDetails', async input => commitDetails(await inclusion(input), input.oid, input.name))
  orca.panels.handle('repo.conflictVersions', async input => conflictVersions(await inclusion(input), input.name))
  orca.panels.handle('repo.fileHistory', async input => fileHistory(await inclusion(input), input.name))
  orca.panels.handle('repo.blame', async input => fileBlame(await inclusion(input), input.name))
  orca.panels.handle('repo.stashes', async input => stashes(await inclusion(input)))
  orca.panels.handle('repo.stashDiff', async input => {
    const repo = await inclusion(input)
    const stash = (await stashes(repo)).find(item => item.ref === input.ref && item.oid === input.stashOID)
    if (!stash) throw new Error('The stash changed. Reopen the stash list.')
    return commitDetails(repo, stash.oid)
  })
  orca.panels.handle('repo.refs', async input => references(await inclusion(input)))
  orca.panels.handle('repo.remotes', async input => remotes(await inclusion(input)))
  orca.panels.handle('repo.blameLines', async input => blameLines(await inclusion(input), input.name))
  orca.panels.handle('repo.mergeDocument', async input => mergeDocument(await inclusion(input), input.name))
  orca.panels.handle('repo.worktrees', async input => {
    const repo = await inclusion(input)
    const [result, scanned, tree] = await Promise.all([worktrees(repo), allowed(input), identity(repo)])
    let workspaces = []
    let project = null
    try {
      workspaces = await localWorkspaces()
      if (can('project.list') && can('workspace.create')) {
        const main = result.list.find(entry => entry.main)?.path
        const { projects } = await orca.host.call('project.list')
        for (const candidate of projects.filter(item => item.kind === 'git' && (!item.hostId || item.hostId === 'local'))) {
          try {
            if (main && await realpath(candidate.path) === await realpath(main)) project = { id: candidate.id, name: candidate.name }
          } catch {
            // A project whose folder is gone cannot take a workspace.
          }
        }
      }
    } catch (error) {
      orca.log(message(error))
    }
    for (const entry of result.list) {
      let real = entry.path
      try {
        real = await realpath(entry.path)
      } catch {
        // Prunable: the directory is gone.
      }
      entry.scanned = scanned.paths.includes(real) ? real : ''
      entry.workspace = workspaces.find(row => row.real === real)?.id || ''
    }
    return { ...result, linked: tree.linked, project }
  })

  orca.panels.handle('upload.put', async (input, { panel }) => {
    const key = panel.id + ':' + input?.id
    if (typeof input?.id !== 'string' || typeof input.text !== 'string' || !Number.isSafeInteger(input.seq)) {
      throw new Error('Invalid upload.')
    }
    const now = Date.now()
    for (const [name, upload] of uploads) if (now - upload.time > 300_000) uploads.delete(name)
    const upload = input.seq === 0 ? { parts: [], size: 0, time: now } : uploads.get(key)
    if (!upload || upload.parts.length !== input.seq || upload.complete) throw new Error('The upload is out of order. Try again.')
    upload.size += input.text.length
    if (upload.size > 1_300_000 || uploads.size > 20) throw new Error('The edited text is too large.')
    upload.parts.push(input.text)
    upload.complete = input.last === true
    uploads.set(key, upload)
    return { received: upload.parts.length }
  })

  // The Git editor view only ever gets a document, never its path, so it asks which file of the
  // current scope has exactly this content on disk.
  async function locate(current, target) {
    const scanned = await scan(current.folder)
    const absolute = await realpath(target)
    const repo = scanned.paths.filter(item => absolute.startsWith(item + path.sep)).sort((a, b) => b.length - a.length)[0]
    if (!repo) throw new Error('That file is not in a repository of the current folder.')
    const snapshot = await status(repo)
    return { folder: current.folder, matches: [{ repo, name: path.relative(repo, absolute).split(path.sep).join('/'),
      label: path.basename(repo), branch: branchText(snapshot) }] }
  }

  orca.panels.handle('view.identify', async input => {
    const current = await scope()
    if (!current.folder) return { folder: null, matches: [] }
    // A file saved in this session is known by path, which also tells apart files with equal content.
    if (saved.has(input?.oid)) {
      try {
        return await locate(current, saved.get(input.oid))
      } catch {
        // Saved outside the scanned folder, or moved since: fall back to matching content.
      }
    }
    const scanned = await scan(current.folder)
    const matches = []
    await parallel(scanned.paths, 6, async repo => {
      try {
        const snapshot = await status(repo)
        for (const name of await findByContent(repo, input?.oid, snapshot)) {
          matches.push({ repo, name, label: path.basename(repo), branch: branchText(snapshot) })
        }
      } catch {
        // A repository that cannot be read holds no match.
      }
    })
    matches.sort((a, b) => a.repo.localeCompare(b.repo) || a.name.localeCompare(b.name))
    return { folder: current.folder, matches: matches.slice(0, 40) }
  })

  orca.panels.handle('view.locate', async input => {
    const current = await scope()
    if (!current.folder || typeof input?.path !== 'string' || !path.isAbsolute(input.path)) throw new Error('Enter the absolute path of this file.')
    return locate(current, input.path)
  })

  orca.panels.handle('view.state', async input => {
    const repo = await inclusion(input)
    const [snapshot, inProgress] = await Promise.all([status(repo), operation(repo)])
    return { ...await fileBaseline(repo, input.name, snapshot), label: path.basename(repo), inProgress }
  })

  orca.panels.handle('file.open', async input => {
    const repo = await inclusion(input)
    if (!can('editor.open')) throw new Error('This Orca version cannot open files for plugins.')
    const absolute = filePath(repo, input.name)
    const workspace = await holder(absolute)
    if (!workspace) throw new Error('Open this folder as an Orca workspace to open its files in the editor.')
    // Orca's window names a worktree workspace by project and folder, not by the id `workspace.list` gives it.
    const ids = [...new Set([workspace.id, workspace.projectId ? `${workspace.projectId}::${workspace.path}` : workspace.id])]
    for (const [index, workspaceId] of ids.entries()) {
      try {
        await orca.host.call('editor.open', { workspaceId, path: path.relative(workspace.real, absolute).split(path.sep).join('/') })
        break
      } catch (error) {
        if (error?.code !== 'action_failed' || index === ids.length - 1) throw error
      }
    }
    return { opened: true }
  })

  orca.panels.handle('workspace.show', async input => {
    await allowed(input)
    if (!can('workspace.open')) throw new Error('This Orca version cannot open workspaces for plugins.')
    const workspace = (await localWorkspaces()).find(row => row.id === input.workspace)
    if (!workspace) throw new Error('That Orca workspace is no longer available.')
    await orca.host.call('workspace.open', { workspaceId: workspace.id })
    return { opened: true }
  })

  orca.panels.handle('workspace.createWorktree', async input => {
    const repo = await inclusion(input)
    if (!can('workspace.create')) throw new Error('This Orca version cannot create workspaces for plugins.')
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 120) : ''
    const base = typeof input.base === 'string' ? input.base.trim() : ''
    if (base && !(await branches(repo)).some(branch => branch.name === base)) throw new Error('Choose a local base branch.')
    const agent = typeof input.agent === 'string' ? input.agent : ''
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim().slice(0, 8000) : ''
    if (agent && (!can('agent.launch') || !agentKinds.includes(agent))) throw new Error('That agent cannot be started from this plugin.')
    const result = await orca.host.call('workspace.create', { projectId: input.project,
      ...(name ? { name } : {}), ...(base ? { baseBranch: base } : {}),
      ...(agent ? { agent, ...(prompt ? { prompt } : {}) } : {}), open: input.open === true })
    scans.delete(input.folder)
    return { workspace: result.workspaceId, terminal: result.terminalId || '' }
  })

  orca.panels.handle('agent.start', async input => {
    const repo = await inclusion(input)
    if (!can('agent.launch')) throw new Error('This plugin has no access to start agents.')
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    if (!agentKinds.includes(input.agent) || !prompt || prompt.length > 8000) throw new Error('Choose an agent and write a prompt of up to 8,000 characters.')
    const workspace = await holder(repo)
    if (!workspace) throw new Error('Open this folder as an Orca workspace to start an agent in it.')
    const { terminalId } = await orca.host.call('agent.launch', { workspaceId: workspace.id, agent: input.agent, prompt })
    let focused = false
    if (input.show === true && can('terminal.focus')) {
      try {
        focused = (await orca.host.call('terminal.focus', { terminalId })).focused
      } catch (error) {
        orca.log(message(error))
      }
    }
    return { terminal: terminalId, workspace: workspace.name, focused }
  })

  orca.panels.handle('agent.focus', async input => {
    if (!can('terminal.focus') || typeof input?.terminal !== 'string') throw new Error('This plugin has no access to show terminals.')
    return orca.host.call('terminal.focus', { terminalId: input.terminal })
  })

  // Pull requests go through the GitHub CLI. The branch of each repository is asked about once a minute at most.
  const pulls = new Map()
  const pullKey = (repo, branch) => repo + '\0' + branch
  const forget = repo => { for (const key of pulls.keys()) if (key.startsWith(repo + '\0')) pulls.delete(key) }
  const pullNumber = input => {
    if (!Number.isSafeInteger(input?.number) || input.number < 1) throw new Error('Invalid pull request number.')
    return input.number
  }

  orca.panels.handle('pr.statuses', async input => {
    const scanned = await allowed(input)
    if (!await ghAvailable()) return { available: false, results: {} }
    const targets = Array.isArray(input.targets) ? input.targets.slice(0, 200) : []
    if (targets.some(item => !scanned.paths.includes(item?.repo) || typeof item.branch !== 'string' || !item.branch)) throw new Error('Invalid repositories.')
    const results = {}
    let signIn = ''
    await parallel(targets, 4, async ({ repo, branch }) => {
      const key = pullKey(repo, branch)
      const known = pulls.get(key)
      if (known && !input.force && Date.now() - known.time < 60_000) {
        results[repo] = known.value
        return
      }
      if (signIn) return
      try {
        const value = await branchPull(repo, branch)
        pulls.set(key, { time: Date.now(), value })
        results[repo] = value
      } catch (error) {
        if (error.code === 'auth') signIn = message(error)
        else results[repo] = { error: message(error) }
      }
    })
    if (pulls.size > 400) pulls.delete(pulls.keys().next().value)
    return { available: true, signIn, results }
  })
  orca.panels.handle('pr.list', async input => listPulls(await inclusion(input)))
  orca.panels.handle('pr.details', async input => pullDetails(await inclusion(input), pullNumber(input)))
  orca.panels.handle('pr.diff', async input => {
    const repo = await inclusion(input)
    if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 4096)) throw new Error('Invalid file.')
    return pullDiff(repo, pullNumber(input), input.name)
  })
  orca.panels.handle('pr.draft', async input => {
    const repo = await inclusion(input)
    const snapshot = await status(repo)
    if (!snapshot.branch) throw new Error('Check out a branch to open a pull request.')
    const draft = await pullDraft(repo, snapshot.branch)
    return { ...draft, branch: snapshot.branch, oid: snapshot.oid, upstream: snapshot.upstream, ahead: snapshot.ahead, behind: snapshot.behind, changed: snapshot.changed }
  })
  orca.panels.handle('pr.create', async input => useRepo(await inclusion(input), async repo => {
    const snapshot = await status(repo)
    if (!snapshot.branch || snapshot.branch !== input.branch || snapshot.oid !== input.oid) throw new Error('HEAD changed. Review the pull request again.')
    if (snapshot.ahead && snapshot.behind) throw new Error(`${snapshot.branch} and ${snapshot.upstream} have diverged. Pull first, then open the pull request.`)
    if (snapshot.branch === input.base) throw new Error('Choose a base branch other than the branch itself.')
    const where = await githubTarget(repo, snapshot.branch)
    if (!where) throw new Error('This repository has no GitHub remote.')
    // The branch goes up first, as GitHub only opens pull requests of branches it has.
    const ref = 'refs/heads/' + snapshot.branch
    if (!snapshot.upstream) {
      await git(repo, ['-c', 'push.followTags=false', 'push', '--recurse-submodules=no', '--set-upstream', '--', where.pushRemote, ref + ':' + ref], { timeout: 120_000 })
    } else if (snapshot.ahead) {
      await git(repo, ['-c', 'push.followTags=false', 'push', '--recurse-submodules=no'], { timeout: 120_000 })
    }
    const created = await createPull(repo, { branch: snapshot.branch, base: input.base, title: input.title, body: input.body, draft: input.draft === true })
    forget(repo)
    nudge('pull')
    await refreshBar()
    return created
  }))
  orca.panels.handle('pr.editBody', async input => {
    const repo = await inclusion(input)
    await editBody(repo, pullNumber(input), input.body)
    return { done: true }
  })
  orca.panels.handle('pr.merge', async input => {
    const repo = await inclusion(input)
    const result = await mergePull(repo, pullNumber(input), { method: input.method, head: input.head, deleteBranch: input.deleteBranch === true })
    forget(repo)
    nudge('pull')
    return result
  })
  orca.panels.handle('pr.review', async input => useRepo(await inclusion(input), async repo => {
    const id = pullNumber(input)
    let fetched
    try {
      fetched = await fetchPull(repo, id, await branches(repo))
    } catch (error) {
      if (error.worktree) return { existing: error.worktree }
      throw error
    }
    const agent = typeof input.agent === 'string' ? input.agent : ''
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim().slice(0, 8000) : ''
    let result
    if (input.workspace === true) {
      if (!can('workspace.create') || typeof input.project !== 'string') throw new Error('This plugin cannot create Orca workspaces here.')
      if (agent && (!can('agent.launch') || !agentKinds.includes(agent))) throw new Error('That agent cannot be started from this plugin.')
      const created = await orca.host.call('workspace.create', { projectId: input.project, name: `review-pr-${id}`, baseBranch: fetched.branch,
        ...(agent ? { agent, ...(prompt ? { prompt } : {}) } : {}), open: input.open === true })
      result = { workspace: created.workspaceId, terminal: created.terminalId || '' }
    } else {
      const folder = path.join(path.dirname(repo), `${path.basename(repo)}-pr-${id}`)
      result = { path: (await addWorktree(repo, { target: folder, branch: fetched.branch })).path }
    }
    scans.delete(input.folder)
    return { ...result, branch: fetched.branch }
  }))

  orca.panels.handle('guard.get', async () => ({ rules: rules || normalizeRules(await orca.storage.get(guardKey)), blocked, available: Boolean(orca.hooks) }))
  orca.panels.handle('guard.set', async input => {
    rules = normalizeRules(input?.rules)
    await orca.storage.set(guardKey, rules)
    return { rules }
  })
  orca.panels.handle('repo.change', async (input, { panel }) => useRepo(await inclusion(input), async repo => {
    const snapshot = await status(repo)
    if (snapshot.branch !== input.branch || snapshot.oid !== input.oid) {
      throw new Error('HEAD changed. Refresh before modifying the repository.')
    }

    const { action } = input
    const named = () => {
      const names = Array.isArray(input.names) ? input.names : [input.name]
      const files = names.map(name => snapshot.files.find(file => file.name === name))
      if (!files.length || files.length > 200 || files.some(file => !file)) throw new Error('This file’s status changed. Refresh the repository.')
      return files
    }
    if (action === 'acceptConflict') {
      await acceptConflictSide(repo, input.name, input.key, input.side)
    } else if (action === 'completeMerge') {
      await completeMerge(repo, input.name, input.key, takeUpload(panel, input.upload))
    } else if (action === 'stageHunk') {
      await stageHunk(repo, snapshot.files.find(file => file.name === input.name), input.blob, input.hunk)
    } else if (['worktreeAdd', 'worktreeRemove', 'worktreeLock', 'worktreeUnlock', 'worktreePrune'].includes(action)) {
      // `branch` in the request is the checked-out branch the panel saw, so the new one is `name`.
      if (action === 'worktreeAdd') await addWorktree(repo, { target: input.target, branch: input.name, base: input.base, detach: input.detach === true })
      else await changeWorktree(repo, action.slice(8).toLowerCase(), input.target, input)
      scans.delete(input.folder)
    } else if (action === 'applyLines') {
      const file = snapshot.files.find(file => file.name === input.name)
      await applyPartialDiff(repo, file, input.staged === true, input.patchID, input.first, input.last)
    } else if (action === 'stage' || action === 'unstage') {
      const args = [...new Set(named().flatMap(file => file.previous ? [file.previous, file.name] : [file.name]))]
      if (action === 'stage') await git(repo, ['--literal-pathspecs', 'add', '--', ...args])
      else await git(repo, ['--literal-pathspecs', 'reset', '--quiet', '--', ...args])
    } else if (action === 'discardUntracked') {
      const files = named()
      if (files.some(file => file.xy !== '??')) throw new Error('Only untracked files can be deleted here.')
      await git(repo, ['--literal-pathspecs', 'clean', '--force', '--quiet', '--', ...files.map(file => file.name)])
    } else if (action === 'ignore') {
      const files = named()
      if (files.some(file => file.xy !== '??')) throw new Error('Only untracked files can be added to .gitignore here.')
      await ignoreFiles(repo, files.map(file => file.name))
    } else if (action === 'remoteAdd' || action === 'remoteRemove') {
      await changeRemote(repo, action.slice(6).toLowerCase(), input.name, input.url)
    } else if (action === 'pushTags') {
      if (!(await remotes(repo)).some(remote => remote.name === input.target)) throw new Error('Choose a configured remote.')
      await git(repo, ['push', '--recurse-submodules=no', '--tags', '--', input.target])
    } else if (action === 'deleteRemoteBranch') {
      const remote = (await remotes(repo)).map(item => item.name).filter(name => String(input.target).startsWith(name + '/'))
        .sort((a, b) => b.length - a.length)[0]
      if (!remote || !(await references(repo)).remote.includes(input.target)) throw new Error('That remote branch is unavailable.')
      await git(repo, ['push', '--recurse-submodules=no', '--delete', '--', remote, 'refs/heads/' + input.target.slice(remote.length + 1)])
    } else if (action === 'stashClear') {
      const count = (await stashes(repo)).length
      if (!count || count !== input.expected) throw new Error('The stashes changed. Reopen the stash list.')
      await git(repo, ['stash', 'clear'])
    } else if (action === 'discardAll') {
      if (snapshot.conflicts || await operation(repo) || snapshot.changed !== input.expected) {
        throw new Error('The changes differ from what was shown, or a Git operation is in progress. Refresh and review again.')
      }
      const tracked = snapshot.files.some(file => file.unstaged && file.xy !== '??')
      if (tracked) await git(repo, ['restore', '--worktree', '--', '.'])
      if (input.untracked === true) await git(repo, ['clean', '--force', '-d', '--quiet', '--', '.'])
    } else if (action === 'discard') {
      const file = snapshot.files.find(file => file.name === input.name)
      if (!file?.unstaged || file.conflict || file.xy === '??') throw new Error('This file has no tracked working tree changes to discard.')
      const diff = await fileDiff(repo, 'working', file.name)
      if (!input.expectedText || diff.truncated || diff.text !== input.expectedText) {
        throw new Error('The diff changed or cannot be verified. Review the file again.')
      }
      await git(repo, ['--literal-pathspecs', 'restore', '--worktree', '--', file.name])
    } else if (action === 'continueOperation' || action === 'abortOperation') {
      const marker = await operation(repo)
      const type = {
        MERGE_HEAD: 'merge', 'rebase-merge': 'rebase', 'rebase-apply': 'rebase',
        CHERRY_PICK_HEAD: 'cherry-pick', REVERT_HEAD: 'revert'
      }[marker]
      if (!type || (action === 'continueOperation' && snapshot.conflicts)) {
        throw new Error('There is no supported operation to finish, or some files still have conflicts.')
      }
      await git(repo, [type, action === 'continueOperation' ? '--continue' : '--abort'], { env: { GIT_EDITOR: 'true' } })
    } else if (['cherryPick', 'revertCommit', 'checkoutCommit'].includes(action)) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.target) ||
          await operation(repo) || snapshot.conflicts || snapshot.changed) {
        throw new Error('These actions require a valid commit and a clean working tree.')
      }
      const args = {
        cherryPick: ['cherry-pick', input.target],
        revertCommit: ['revert', '--no-edit', input.target],
        checkoutCommit: ['switch', '--detach', input.target]
      }[action]
      await git(repo, args)
    } else if (action === 'undoCommit') {
      if (!snapshot.branch || !snapshot.oid || snapshot.staged || snapshot.conflicts || await operation(repo) ||
          (snapshot.upstream && !(snapshot.ahead > 0))) {
        throw new Error('Undo requires an unpushed commit on a branch and an empty staging area.')
      }
      const parents = (await git(repo, ['rev-list', '--parents', '-n', '1', snapshot.oid])).trim().split(' ')
      if (parents.length !== 2) throw new Error('Undo requires a commit with one parent.')
      await git(repo, ['reset', '--soft', parents[1]])
    } else if (action === 'stash') {
      if (!snapshot.changed || snapshot.conflicts || await operation(repo)) {
        throw new Error('Stash requires changes and no unresolved conflicts or Git operation.')
      }
      const args = input.mode === 'all' ? ['--include-untracked'] : input.mode === 'staged' ? ['--staged'] : []
      const text = typeof input.text === 'string' ? input.text.trim().slice(0, 300) : ''
      await git(repo, ['stash', 'push', ...args, ...(text ? ['-m', text] : [])])
    } else if (['stashApply', 'stashPop', 'stashDrop'].includes(action)) {
      const stash = (await stashes(repo)).find(item => item.ref === input.ref && item.oid === input.stashOID)
      if (!stash || !/^stash@\{\d+\}$/.test(stash.ref)) throw new Error('The stash changed. Reopen the stash list.')
      const command = { stashApply: 'apply', stashPop: 'pop', stashDrop: 'drop' }[action]
      await git(repo, ['stash', command, ...(action === 'stashDrop' || !input.restoreIndex ? [] : ['--index']), stash.ref])
    } else if (action === 'stageAll') {
      await git(repo, ['add', '--all', '--', '.'])
    } else if (action === 'unstageAll') {
      await git(repo, ['reset', '--quiet', '--', '.'])
    } else if (['commit', 'commitAll', 'commitEmpty', 'amend'].includes(action)) {
      const text = typeof input.text === 'string' ? input.text.trim() : ''
      if ((!text && action !== 'amend') || text.length > 10_000) {
        throw new Error('Enter a commit message of up to 10,000 characters.')
      }
      if (snapshot.conflicts) throw new Error('Resolve all conflicts before committing.')
      if (action === 'commitAll') {
        if (!snapshot.changed) throw new Error('There are no changes to commit.')
        await git(repo, ['add', '--all', '--', '.'])
      }
      if (action === 'amend' &&
          (!snapshot.oid || await operation(repo) || (snapshot.upstream && !(snapshot.ahead > 0)))) {
        throw new Error('Amend requires an unpushed commit and no Git operation in progress.')
      }
      if (action === 'commit' && !snapshot.staged) throw new Error('Stage changes before committing.')
      if (action === 'commitEmpty' && snapshot.staged) throw new Error('An empty commit takes no staged changes. Unstage them or commit normally.')
      await git(repo, ['commit', ...(action === 'amend' ? ['--amend'] : []), ...(action === 'commitEmpty' ? ['--allow-empty'] : []),
        ...(input.signoff === true ? ['--signoff'] : []), ...(text ? ['-m', text] : ['--no-edit'])])
    } else if (['checkoutRemote', 'createAt', 'createTag', 'deleteTag', 'renameBranch'].includes(action)) {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      const kind = action.endsWith('Tag') ? 'tags' : 'heads'
      if (!name || name.startsWith('-') || name === 'HEAD' || name.includes('@{')) throw new Error('Enter a valid name.')
      await git(repo, ['check-ref-format', `refs/${kind}/${name}`])
      const refs = await references(repo)
      if (action === 'checkoutRemote') {
        if (!refs.remote.includes(input.target) || await operation(repo)) throw new Error('That remote branch is unavailable, or a Git operation is in progress.')
        if (refs.local.some(branch => branch.name === name)) throw new Error(`A local branch named ${name} already exists. Switch to it instead.`)
        await git(repo, ['switch', '--create', name, '--track', 'refs/remotes/' + input.target])
      } else if (action === 'createAt') {
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.target)) throw new Error('Invalid commit.')
        if (input.checkout === true) {
          if (await operation(repo)) throw new Error('Finish the Git operation before switching branches.')
          await git(repo, ['switch', '--create', name, input.target])
        } else await git(repo, ['branch', '--', name, input.target])
      } else if (action === 'createTag') {
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.target)) throw new Error('Invalid commit.')
        const text = typeof input.text === 'string' ? input.text.trim().slice(0, 2000) : ''
        await git(repo, ['tag', ...(text ? ['--annotate', '--message', text] : []), '--', name, input.target])
      } else if (action === 'deleteTag') {
        if (!refs.tags.includes(name)) throw new Error('That tag is unavailable.')
        await git(repo, ['tag', '--delete', '--', name])
      } else {
        if (!refs.local.some(branch => branch.name === input.target)) throw new Error('This local branch is unavailable.')
        await git(repo, ['branch', '--move', '--', input.target, name])
      }
    } else if (['switch', 'create', 'mergeBranch', 'rebaseBranch', 'deleteBranch', 'forceDeleteBranch'].includes(action)) {
      const target = typeof input.target === 'string' && input.target.trim()
      if (!target || target.startsWith('-') || target === 'HEAD' || target === '@' || target.includes('@{')) {
        throw new Error('Enter a valid branch name.')
      }
      await git(repo, ['check-ref-format', 'refs/heads/' + target])
      if (await operation(repo)) throw new Error('Finish the Git operation before switching branches.')
      if (action !== 'create' && !(await branches(repo)).some(branch => branch.name === target)) {
        throw new Error('This local branch is unavailable.')
      }
      if (['mergeBranch', 'rebaseBranch'].includes(action) && (!snapshot.branch || snapshot.changed || target === snapshot.branch)) {
        throw new Error('Choose another local branch and commit or stash all changes first.')
      }
      const args = {
        switch: ['switch', '--no-guess', '--', target],
        create: ['switch', '-c', target],
        mergeBranch: ['merge', '--no-edit', 'refs/heads/' + target],
        rebaseBranch: ['rebase', 'refs/heads/' + target],
        deleteBranch: ['branch', '-d', '--', target],
        forceDeleteBranch: ['branch', '-D', '--', target]
      }[action]
      await git(repo, args)
    } else if (action === 'publish') {
      const remotes = (await git(repo, ['remote'])).trim().split('\n')
      if (!snapshot.branch || !snapshot.oid || snapshot.upstream || !input.target || !remotes.includes(input.target)) {
        throw new Error('Choose a configured remote for the current unpublished branch.')
      }
      const ref = 'refs/heads/' + snapshot.branch
      await git(repo, ['-c', 'push.followTags=false', 'push', '--recurse-submodules=no', '--set-upstream',
        '--', input.target, ref + ':' + ref])
    } else {
      throw new Error('Unsupported Git action.')
    }
    await refreshBar()
    return { done: true }
  }))

  function startJob(owner, folder, action, targets) {
    if (jobs.get(owner)?.pending) throw new Error('A sync is already running.')
    const job = { action, folder, remaining: targets.map(target => target.repo), results: [], pending: true }
    jobs.delete(owner)
    jobs.set(owner, job)
    if (jobs.size > 25) {
      const old = [...jobs].find(([id, previous]) => id !== owner && !previous.pending)
      if (old) jobs.delete(old[0])
    }
    // Git actions finish even if the user switches panels. Results can be picked up on reopening.
    const done = parallel(targets, 3, async target => {
      let result
      try {
        // A background fetch of the same repository holds its ref locks for a moment.
        await fetching.get(target.repo)
        // Worktrees of one repository share its refs, so their fetches take turns.
        const family = (await identity(target.repo)).commonDir || target.repo
        result = await inTurn(family, async () => useRepo(await validateRepo(target.repo), repo => sync(repo, target.branch, action)))
      } catch (error) {
        result = { outcome: 'error', message: message(error) }
      }
      job.results.push({ repo: target.repo, ...result })
      job.remaining = job.remaining.filter(repo => repo !== target.repo)
    }).finally(() => {
      job.pending = false
      void refreshBar()
      const stuck = job.results.filter(result => result.message?.startsWith('Conflicts while'))
      if (stuck.length) void notify('Git conflicts need you', stuck.map(result => path.basename(result.repo)).join(', ') + ': resolve them in Git Workspace.')
    })
    // Kept off the job itself, which is sent to panels as JSON.
    return { job, done }
  }

  orca.panels.handle('sync.start', async (input, { panel }) => {
    const scanned = await allowed(input)
    if (!Array.isArray(input.targets) || !input.targets.length || input.targets.length > scanned.paths.length ||
        !syncActions.includes(input.action) ||
        input.targets.some(target => !scanned.paths.includes(target?.repo) ||
          (typeof target.branch !== 'string' && input.action !== 'fetchAll')) ||
        new Set(input.targets.map(target => target.repo)).size !== input.targets.length) {
      throw new Error('Invalid sync targets.')
    }
    if (jobs.get(panel.id)?.pending) throw new Error('A sync is already running in this panel.')
    return startJob(panel.id, input.folder, input.action, input.targets).job
  })

  // The newest job of the folder, whoever started it: this panel, another one or a command.
  orca.panels.handle('sync.status', async input => [...jobs.values()].reverse().find(job => job.folder === input.folder) || null)
}

function urgency(repo) {
  return repo.error || repo.conflicts ? 3 : repo.changed ? 2 : repo.ahead || repo.behind ? 1 : 0
}

export function deactivate() {
  stop?.()
}
