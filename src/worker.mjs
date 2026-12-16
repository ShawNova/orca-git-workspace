import path from 'node:path'
import { realpath } from 'node:fs/promises'
import { branches, commitDetails, discover, fileDiff, git, history, operation, parallel, status, sync } from './git.mjs'

const message = error => String(error?.message || error).slice(0, 1500)
const branchText = repo => repo.branch || (repo.oid ? 'Detached · ' + repo.oid.slice(0, 8) : 'No branch')
const rootKey = 'manual-root'
const ttl = 30_000
let stop

export default function activate(orca) {
  const scans = new Map()
  const running = new Set()
  const jobs = new Map()
  let generation = 0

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

  function scan(folder, force = false) {
    const cached = scans.get(folder)
    if (cached && (!cached.ready || (!force && Date.now() - cached.ready < ttl))) return cached.result
    const next = { result: discover(folder) }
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
        text = branchText(repo)
        tooltip = `${active.name} · ${active.path}\n${text}${repo.upstream ? ' → ' + repo.upstream : ''}`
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
  stop = () => clearInterval(timer)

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
    const repos = await parallel(scanned.paths, 6, async repo => {
      const relative = path.relative(scanned.root, repo)
      const identity = { repo, name: path.basename(repo), relative: relative || '.' }
      try {
        const { files, ...summary } = await status(repo)
        return { ...identity, ...summary, busy: running.has(repo) }
      } catch (error) {
        return { ...identity, error: message(error) }
      }
    })
    repos.sort((a, b) => Number(b.relative === '.') - Number(a.relative === '.') ||
      urgency(b) - urgency(a) || a.relative.localeCompare(b.relative))
    return { ...current, repos, limited: scanned.limited, warnings: scanned.warnings }
  })

  orca.panels.handle('repo.status', async input => {
    const repo = await inclusion(input)
    const [snapshot, local, remotes, inProgress] = await Promise.all([
      status(repo), branches(repo), git(repo, ['remote']), operation(repo)
    ])
    return { ...snapshot, local: local.slice(0, 300), remotes: remotes.trim().split('\n').filter(Boolean), inProgress }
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
    if (!['all', 'HEAD'].includes(ref)) {
      const branch = (await branches(repo)).find(branch => 'refs/heads/' + branch.name === ref)
      if (!branch) throw new Error('That local branch is unavailable.')
    }
    const limit = Math.min(200, Math.max(40, Number(input.limit) || 40))
    return history(repo, ref, limit)
  })

  orca.panels.handle('repo.commitDetails', async input => commitDetails(await inclusion(input), input.oid))
  orca.panels.handle('repo.change', async input => useRepo(await inclusion(input), async repo => {
    const snapshot = await status(repo)
    if (snapshot.branch !== input.branch || snapshot.oid !== input.oid) {
      throw new Error('HEAD changed. Refresh before modifying the repository.')
    }

    const { action } = input
    if (action === 'stage' || action === 'unstage') {
      const file = snapshot.files.find(file => file.name === input.name)
      if (!file) throw new Error('This file’s status changed. Refresh the repository.')
      const args = file.previous ? [file.previous, file.name] : [file.name]
      if (action === 'stage') await git(repo, ['--literal-pathspecs', 'add', '--', ...args])
      else await git(repo, ['--literal-pathspecs', 'reset', '--quiet', '--', ...args])
    } else if (action === 'stageAll') {
      await git(repo, ['add', '--all', '--', '.'])
    } else if (action === 'unstageAll') {
      await git(repo, ['reset', '--quiet', '--', '.'])
    } else if (action === 'commit') {
      const text = typeof input.text === 'string' && input.text.trim()
      if (!text || text.length > 10_000) throw new Error('Enter a commit message of up to 10,000 characters.')
      if (!snapshot.staged || snapshot.conflicts) throw new Error('Stage changes and resolve conflicts before committing.')
      await git(repo, ['commit', '-m', text])
    } else if (action === 'switch' || action === 'create') {
      const target = typeof input.target === 'string' && input.target.trim()
      if (!target || target.startsWith('-') || target === 'HEAD' || target === '@' || target.includes('@{')) {
        throw new Error('Enter a valid branch name.')
      }
      await git(repo, ['check-ref-format', 'refs/heads/' + target])
      if (await operation(repo)) throw new Error('Finish the Git operation before switching branches.')
      if (action === 'switch' && !(await branches(repo)).some(branch => branch.name === target)) {
        throw new Error('This local branch is unavailable.')
      }
      await git(repo, action === 'switch' ? ['switch', '--no-guess', '--', target] : ['switch', '-c', target])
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

  orca.panels.handle('sync.start', async (input, { panel }) => {
    const scanned = await allowed(input)
    if (!Array.isArray(input.targets) || !input.targets.length || input.targets.length > scanned.paths.length ||
        !['fetch', 'sync'].includes(input.action) ||
        input.targets.some(target => !scanned.paths.includes(target?.repo) || typeof target.branch !== 'string') ||
        new Set(input.targets.map(target => target.repo)).size !== input.targets.length) {
      throw new Error('Invalid sync targets.')
    }
    if (jobs.get(panel.id)?.pending) throw new Error('A sync is already running in this panel.')
    const job = { folder: input.folder, remaining: input.targets.map(target => target.repo), results: [], pending: true }
    jobs.set(panel.id, job)
    if (jobs.size > 25) {
      const old = [...jobs].find(([id, previous]) => id !== panel.id && !previous.pending)
      if (old) jobs.delete(old[0])
    }
    // Git actions finish even if the user switches panels. Results can be picked up on reopening.
    void parallel(input.targets, 3, async target => {
      let result
      try {
        result = await useRepo(await validateRepo(target.repo), repo => sync(repo, target.branch, input.action))
      } catch (error) {
        result = { outcome: 'error', message: message(error) }
      }
      job.results.push({ repo: target.repo, ...result })
      job.remaining = job.remaining.filter(repo => repo !== target.repo)
    }).finally(() => {
      job.pending = false
      void refreshBar()
    })
    return job
  })

  orca.panels.handle('sync.status', async (input, { panel }) => {
    const latest = [...jobs.values()].reverse().find(job => job.folder === input.folder)
    const job = jobs.get(panel.id)
    return job?.folder === input.folder ? job : latest || null
  })
}

function urgency(repo) {
  return repo.error || repo.conflicts ? 3 : repo.changed ? 2 : repo.ahead || repo.behind ? 1 : 0
}

export function deactivate() {
  stop?.()
}
