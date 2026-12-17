import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir, realpath, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { git, status } from '../src/git.mjs'
import { useRunner } from '../src/github.mjs'
import activate, { deactivate } from '../src/worker.mjs'

async function fixture(t) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'git-workspace-worker-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  return temp
}

async function identity(dir) {
  await git(dir, ['config', 'user.name', 'Plugin test'])
  await git(dir, ['config', 'user.email', 'test@example.invalid'])
  await git(dir, ['config', 'commit.gpgsign', 'false'])
}

async function commit(dir, name, content) {
  await writeFile(path.join(dir, name), content)
  await git(dir, ['add', '--', name])
  await git(dir, ['commit', '-m', name])
}

/** The worker as Orca runs it, with a folder workspace at `root`; `extra` adds granted access and host answers. */
function host(t, root, extra = {}) {
  const handlers = new Map()
  const storage = new Map()
  const hooks = new Map()
  const events = new Map()
  const commands = new Map()
  const calls = []
  const posts = []
  const workspaces = extra.workspaces || [{ id: 'w1', kind: 'folder', name: 'demo', path: root, hostId: 'local' }]
  const answers = {
    'workspace.readContext': () => ({ workspaceId: extra.focus || 'w1' }),
    'workspace.list': () => ({ workspaces }),
    'statusBar.update': () => ({ ok: true }),
    ...extra.answers
  }
  activate({
    grantedCapabilities: ['workspace:read', 'storage:own', ...(extra.capabilities || [])],
    log() {},
    events: { on: (name, handler) => void events.set(name, handler) },
    hooks: { on: (name, handler) => void hooks.set(name, handler) },
    commands: { register: (name, handler) => void commands.set(name, handler) },
    panels: { handle: (name, handler) => handlers.set(name, handler), post: (name, data) => void posts.push({ name, ...data }) },
    storage: {
      get: async key => storage.get(key) ?? null,
      set: async (key, value) => void storage.set(key, value),
      delete: async key => void storage.delete(key)
    },
    host: {
      has: method => method in answers,
      async call(method, params) {
        calls.push({ method, ...params })
        return answers[method](params)
      }
    }
  })
  t.after(deactivate)
  const ask = (name, input) => handlers.get(name)(input, { panel: { id: 'panel', surface: 'panel' } })
  const row = async repo => (await ask('repos.list', {})).repos.find(item => item.repo === repo)
  /** One Git action, sent with the HEAD the panel would have seen. */
  const change = async (repo, action, extras = {}) => {
    const { branch, oid } = await row(repo)
    return ask('repo.change', { folder: root, repo, branch, oid, action, ...extras })
  }
  const settle = async () => {
    for (let tries = 0; tries < 400; tries++) {
      const job = await ask('sync.status', { folder: root })
      if (job && !job.pending) return job.results
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('The sync did not finish.')
  }
  const run = async (repos, action) => {
    const targets = await Promise.all(repos.map(async repo => ({ repo, branch: (await row(repo)).branch })))
    await ask('sync.start', { folder: root, action, targets })
    return settle()
  }
  const called = method => calls.filter(call => call.method === method)
  return { ask, row, change, run, settle, storage, calls, called, posts,
    fire: (name, event) => hooks.get(name)(event, value => value), emit: (name, event) => events.get(name)(event),
    command: name => commands.get(name)({}, {}) }
}

/** A bare remote with one commit, and a clone of it inside `root`. */
async function cloned(root, name = 'app') {
  const remote = path.join(root, '..', path.basename(root) + '-' + name + '.git')
  await git(root, ['init', '--bare', '--initial-branch=main', remote])
  const seed = path.join(root, '..', path.basename(root) + '-' + name + '-seed')
  await git(root, ['clone', remote, seed])
  await identity(seed)
  await commit(seed, 'README.md', 'one\n')
  await git(seed, ['push', 'origin', 'HEAD:refs/heads/main'])
  const dir = path.join(root, name)
  await git(root, ['clone', remote, dir])
  await identity(dir)
  return { dir, remote: await realpath(remote), seed }
}

test('branch, tag and remote actions go through the worker', async t => {
  const root = await fixture(t)
  const { dir, seed } = await cloned(root)
  t.after(() => Promise.all([rm(seed, { recursive: true, force: true }), rm(seed.replace(/-seed$/, '.git'), { recursive: true, force: true })]))
  await git(seed, ['push', 'origin', 'HEAD:refs/heads/feature/login'])
  await git(dir, ['fetch', 'origin'])
  const { ask, row, change } = host(t, root)
  const scope = { folder: root, repo: dir }

  assert.deepEqual((await ask('repo.refs', scope)).remote, ['origin/feature/login', 'origin/main'])
  await change(dir, 'checkoutRemote', { target: 'origin/feature/login', name: 'feature/login' })
  assert.equal((await row(dir)).branch, 'feature/login')
  assert.equal((await row(dir)).upstream, 'origin/feature/login')
  await assert.rejects(change(dir, 'checkoutRemote', { target: 'origin/feature/login', name: 'feature/login' }), /already exists/)

  await change(dir, 'renameBranch', { target: 'main', name: 'trunk' })
  assert.deepEqual((await ask('repo.refs', scope)).local.map(branch => branch.name), ['feature/login', 'trunk'])
  await assert.rejects(change(dir, 'renameBranch', { target: 'trunk', name: '-x' }), /valid name/)

  const { oid } = await row(dir)
  await change(dir, 'createTag', { name: 'v1.0.0', target: oid, text: 'First release' })
  await change(dir, 'createAt', { name: 'hotfix', target: oid })
  assert.deepEqual((await ask('repo.refs', scope)).tags, ['v1.0.0'])
  assert.equal((await git(dir, ['cat-file', '-t', 'v1.0.0'])).trim(), 'tag')
  assert.equal((await row(dir)).branch, 'feature/login')
  await change(dir, 'pushTags', { target: 'origin' })
  assert.match(await git(dir, ['ls-remote', '--tags', 'origin']), /refs\/tags\/v1\.0\.0/)
  await change(dir, 'deleteTag', { name: 'v1.0.0' })
  assert.deepEqual((await ask('repo.refs', scope)).tags, [])

  await commit(dir, 'unmerged.txt', 'x\n')
  await change(dir, 'switch', { target: 'trunk' })
  await assert.rejects(change(dir, 'deleteBranch', { target: 'feature/login' }), /not fully merged/)
  await change(dir, 'forceDeleteBranch', { target: 'feature/login' })
  await change(dir, 'deleteRemoteBranch', { target: 'origin/feature/login' })
  assert.deepEqual((await ask('repo.refs', scope)).remote, ['origin/main'])
  assert.doesNotMatch(await git(dir, ['ls-remote', '--heads', 'origin']), /feature\/login/)

  await change(dir, 'remoteAdd', { name: 'backup', url: 'https://user:secret@example.invalid/team/app.git' })
  assert.deepEqual((await ask('repo.remotes', scope)).find(remote => remote.name === 'backup'),
    { name: 'backup', fetch: 'https://user:***@example.invalid/team/app.git', push: 'https://user:***@example.invalid/team/app.git' })
  await assert.rejects(change(dir, 'remoteAdd', { name: 'backup', url: 'https://example.invalid/x.git' }), /already exists/)
  await assert.rejects(change(dir, 'remoteAdd', { name: 'evil', url: 'ext::sh -c touch%20/tmp/x' }), /URL or path/)
  await assert.rejects(change(dir, 'remoteAdd', { name: 'evil', url: '--upload-pack=x' }), /URL or path/)
  await change(dir, 'remoteRemove', { name: 'backup' })
  assert.deepEqual((await ask('repo.remotes', scope)).map(remote => remote.name), ['origin'])
})

test('commit variants, gitignore and stash clearing', async t => {
  const root = await fixture(t)
  const dir = path.join(root, 'app')
  await mkdir(dir)
  await git(dir, ['init', '--initial-branch=main'])
  await identity(dir)
  await commit(dir, 'a.txt', 'a\n')
  const { ask, change } = host(t, root)

  await writeFile(path.join(dir, 'a.txt'), 'a\nb\n')
  await git(dir, ['add', 'a.txt'])
  await assert.rejects(change(dir, 'commitEmpty', { text: 'empty' }), /no staged changes/)
  await change(dir, 'commit', { text: 'Signed change', signoff: true })
  assert.match(await git(dir, ['log', '-1', '--format=%B']), /^Signed change\n\nSigned-off-by: Plugin test <test@example\.invalid>/)
  await change(dir, 'commitEmpty', { text: 'Trigger build' })
  assert.equal((await git(dir, ['log', '-1', '--format=%s'])).trim(), 'Trigger build')
  assert.equal((await git(dir, ['diff', '--stat', 'HEAD~1', 'HEAD'])).trim(), '')

  await mkdir(path.join(dir, 'out'))
  await writeFile(path.join(dir, 'out', 'build [1].log'), 'x')
  await writeFile(path.join(dir, 'notes.txt'), 'x')
  await writeFile(path.join(dir, '.gitignore'), 'node_modules')
  await git(dir, ['add', '.gitignore'])
  await git(dir, ['commit', '-m', 'ignore'])
  await change(dir, 'ignore', { names: ['out/build [1].log', 'notes.txt'] })
  assert.equal(await readFile(path.join(dir, '.gitignore'), 'utf8'), 'node_modules\n/out/build \\[1\\].log\n/notes.txt\n')
  assert.deepEqual((await status(dir)).files.map(file => file.name), ['.gitignore'])
  await assert.rejects(change(dir, 'ignore', { names: ['.gitignore'] }), /Only untracked/)

  await change(dir, 'stash', { mode: 'tracked', text: 'one' })
  await writeFile(path.join(dir, 'a.txt'), 'changed\n')
  await change(dir, 'stash', { mode: 'tracked', text: 'two' })
  assert.equal((await ask('repo.stashes', { folder: root, repo: dir })).length, 2)
  await assert.rejects(change(dir, 'stashClear', { expected: 1 }), /stashes changed/)
  await change(dir, 'stashClear', { expected: 2 })
  assert.deepEqual(await ask('repo.stashes', { folder: root, repo: dir }), [])
})

test('diverged branches pull by rebase or merge, and force push replaces the upstream commits', async t => {
  const root = await fixture(t)
  const { dir, seed, remote } = await cloned(root)
  t.after(() => Promise.all([rm(seed, { recursive: true, force: true }), rm(remote, { recursive: true, force: true })]))
  const { ask, run, row } = host(t, root)
  const diverge = async tag => {
    await commit(seed, `remote-${tag}.txt`, tag)
    await git(seed, ['push', 'origin', 'HEAD:refs/heads/main'])
    await commit(dir, `local-${tag}.txt`, tag)
  }

  await diverge('one')
  assert.match((await run([dir], 'sync'))[0].message, /diverged/)
  assert.match((await run([dir], 'pull'))[0].message, /Pull \(Rebase\) or Pull \(Merge\)/)
  assert.deepEqual((await run([dir], 'pullRebase'))[0], { repo: dir, outcome: 'success', message: 'Rebased ↑1 onto origin/main.' })
  assert.deepEqual([(await row(dir)).ahead, (await row(dir)).behind], [1, 0])
  assert.equal((await git(dir, ['rev-list', '--merges', '--count', 'HEAD'])).trim(), '0')
  assert.match((await run([dir], 'push'))[0].message, /Pushed ↑1/)

  await git(seed, ['pull', '--ff-only', 'origin', 'main'])
  await diverge('two')
  assert.deepEqual((await run([dir], 'pullMerge'))[0], { repo: dir, outcome: 'success', message: 'Merged ↓1 from origin/main.' })
  assert.equal((await git(dir, ['rev-list', '--merges', '--count', 'HEAD'])).trim(), '1')
  await run([dir], 'push')

  // Conflicting histories stop in the operation, for the panel to resolve.
  await git(seed, ['pull', '--no-rebase', 'origin', 'main'])
  await commit(seed, 'README.md', 'theirs\n')
  await git(seed, ['push', 'origin', 'HEAD:refs/heads/main'])
  await commit(dir, 'README.md', 'ours\n')
  const stopped = (await run([dir], 'pullRebase'))[0]
  assert.equal(stopped.outcome, 'error')
  assert.match(stopped.message, /Conflicts while rebasing onto origin\/main/)
  assert.equal((await row(dir)).conflicts, 1)
  await git(dir, ['rebase', '--abort'])

  // Force push replaces the upstream commit, but not one that arrived after the last fetch.
  assert.match((await run([dir], 'push'))[0].message, /Pull or integrate/)
  assert.match((await run([dir], 'forcePush'))[0].message, /Force-pushed to origin\/main, replacing 1 upstream commit\./)
  assert.equal((await git(dir, ['rev-parse', 'HEAD'])).trim(), (await git(remote, ['rev-parse', 'refs/heads/main'])).trim())
  assert.match((await run([dir], 'forcePush'))[0].message, /Nothing to overwrite/)

  // A linked worktree shares the refs of its repository; fetching both at once must not collide.
  const linked = path.join(root, 'linked')
  await git(dir, ['worktree', 'add', '-b', 'side', linked])
  await ask('repos.list', { rescan: true })
  const both = await run([dir, linked], 'fetchAll')
  assert.deepEqual(both.map(result => result.outcome), ['success', 'success'])
  assert.match(both[0].message, /Fetched origin and pruned/)
})

test('initialises and clones repositories into the scanned folder', async t => {
  const root = await fixture(t)
  const { dir, remote, seed } = await cloned(root)
  t.after(() => Promise.all([rm(seed, { recursive: true, force: true }), rm(remote, { recursive: true, force: true })]))
  const { ask, row, storage } = host(t, root)
  assert.deepEqual((await ask('repos.list', {})).repos.map(repo => repo.name), ['app'])

  const made = await ask('folder.init', { folder: root, name: 'fresh' })
  assert.equal(made.repo, path.join(root, 'fresh'))
  await assert.rejects(ask('folder.init', { folder: root, name: 'fresh' }), /already exists/)
  await assert.rejects(ask('folder.init', { folder: root, name: '../escape' }), /without slashes/)
  await assert.rejects(ask('folder.init', { folder: '/tmp', name: 'x' }), /workspace changed/)

  await assert.rejects(ask('clone.start', { folder: root, url: 'ext::sh -c id', name: '' }), /URL or path/)
  await assert.rejects(ask('clone.start', { folder: root, url: remote, name: 'app' }), /already exists/)
  const job = await ask('clone.start', { folder: root, url: remote, name: '' })
  assert.equal(job.name, path.basename(remote).replace(/\.git$/, ''))
  let result = job
  for (let tries = 0; tries < 400 && result.pending; tries++) {
    await new Promise(resolve => setTimeout(resolve, 25))
    result = await ask('clone.status', { folder: root })
  }
  assert.equal(result.error, '')
  assert.equal(result.repo, path.join(root, job.name))
  assert.deepEqual((await ask('repos.list', {})).repos.map(repo => repo.name).sort(), ['app', 'fresh', job.name].sort())
  assert.equal((await git(result.repo, ['log', '-1', '--format=%s'])).trim(), 'README.md')

  const failed = await ask('clone.start', { folder: root, url: path.join(root, 'missing.git'), name: 'broken' })
  result = failed
  for (let tries = 0; tries < 400 && result.pending; tries++) {
    await new Promise(resolve => setTimeout(resolve, 25))
    result = await ask('clone.status', { folder: root })
  }
  assert.match(result.error, /does not exist|not appear to be a git repository/)

  // Turning Auto Fetch on fetches at once: the incoming commit shows up without any sync request.
  await commit(seed, 'incoming.txt', 'incoming\n')
  await git(seed, ['push', 'origin', 'HEAD:refs/heads/main'])
  assert.equal((await ask('repos.list', {})).autoFetch, false)
  assert.equal((await row(dir)).behind, 0)
  assert.deepEqual(await ask('settings.set', { autoFetch: true }), { autoFetch: true })
  assert.equal(storage.get('auto-fetch'), true)
  let behind = 0
  for (let tries = 0; tries < 400 && !behind; tries++) {
    await new Promise(resolve => setTimeout(resolve, 25))
    behind = (await row(dir)).behind
  }
  assert.equal(behind, 1)
  assert.equal((await ask('repos.list', {})).autoFetch, true)
})

const orcaAccess = ['workspace:write', 'workspace:create', 'agent:read', 'agent:launch', 'notifications:show']

test('repositories carry agent status, and agents start in the workspace that holds them', async t => {
  const root = await fixture(t)
  const dir = path.join(root, 'app')
  await mkdir(dir)
  await git(dir, ['init', '--initial-branch=main'])
  await identity(dir)
  await commit(dir, 'a.txt', 'a\n')
  const feature = path.join(root, 'feature')
  await git(dir, ['worktree', 'add', '-b', 'feature', feature])
  const workspaces = [
    { id: 'local:w1', kind: 'folder', name: 'demo', path: root, hostId: 'local', status: { state: 'active', unread: false } },
    { id: 'local:w2', kind: 'worktree', name: 'feature', path: feature, hostId: 'local', projectId: 'p1', status: { state: 'permission', unread: true } },
    { id: 'ssh:w3', kind: 'worktree', name: 'remote', path: feature, hostId: 'ssh:box', status: { state: 'working', unread: false } }
  ]
  const answers = {
    'agents.list': () => ({ agents: [{ terminalId: 't1', title: 'Fix login', agent: 'claude', state: 'working', stateStartedAt: 5 }] }),
    'agent.launch': () => ({ terminalId: 't9' }),
    'terminal.focus': () => ({ focused: true }),
    'workspace.open': () => ({ opened: true }),
    // As Orca's window does: it knows a worktree workspace by project and folder only, and takes relative paths.
    'editor.open': ({ workspaceId, path: file }) => {
      if (path.isAbsolute(file)) throw Object.assign(new Error('path must be relative'), { code: 'invalid_params' })
      if (workspaceId.startsWith('local:w2')) throw Object.assign(new Error('This window does not list ' + workspaceId), { code: 'action_failed' })
      return { opened: true }
    },
    'project.list': () => ({ projects: [{ id: 'p1', name: 'app', kind: 'git', hostId: 'local', path: dir }] }),
    'workspace.create': () => ({ workspaceId: 'local:w4', terminalId: 't10' }),
    'notifications.show': () => ({ delivered: true })
  }
  const { ask, called } = host(t, root, { workspaces, focus: 'w1', capabilities: orcaAccess, answers })
  const list = await ask('repos.list', {})
  assert.deepEqual(list.agents, [{ terminal: 't1', title: 'Fix login', agent: 'claude', state: 'working', since: 5 }])
  assert.deepEqual(list.host, { openFile: true, openWorkspace: true, createWorkspace: true, launchAgent: true, focusTerminal: true, guard: true })
  assert.deepEqual(list.repos.find(repo => repo.repo === feature).workspace, { id: 'local:w2', name: 'feature', state: 'permission', unread: true })
  assert.equal(list.repos.find(repo => repo.repo === dir).workspace, undefined)
  assert.deepEqual(called('workspace.list').at(-1), { method: 'workspace.list', includeStatus: true })

  // `app` is not a workspace itself, so its agent starts in the folder workspace; `feature` has its own.
  const started = await ask('agent.start', { folder: root, repo: dir, agent: 'claude', prompt: ' Review the changes ', show: true })
  assert.deepEqual(started, { terminal: 't9', workspace: 'demo', focused: true })
  assert.deepEqual(called('agent.launch').at(-1), { method: 'agent.launch', workspaceId: 'local:w1', agent: 'claude', prompt: 'Review the changes' })
  await ask('agent.start', { folder: root, repo: feature, agent: 'codex', prompt: 'x' })
  assert.equal(called('agent.launch').at(-1).workspaceId, 'local:w2')
  assert.equal(called('terminal.focus').length, 1)
  await assert.rejects(ask('agent.start', { folder: root, repo: dir, agent: 'rm -rf', prompt: 'x' }), /Choose an agent/)
  await assert.rejects(ask('agent.start', { folder: root, repo: dir, agent: 'claude', prompt: '  ' }), /Choose an agent/)
  assert.deepEqual(await ask('agent.focus', { terminal: 't1' }), { focused: true })

  const trees = await ask('repo.worktrees', { folder: root, repo: dir })
  assert.deepEqual(trees.project, { id: 'p1', name: 'app' })
  assert.equal(trees.list.find(tree => tree.path === feature).workspace, 'local:w2')
  assert.deepEqual(await ask('workspace.createWorktree', { folder: root, repo: dir, project: 'p1', name: 'fix-login', base: 'main', agent: 'claude', prompt: 'Fix the login bug' }),
    { workspace: 'local:w4', terminal: 't10' })
  assert.deepEqual(called('workspace.create').at(-1),
    { method: 'workspace.create', projectId: 'p1', name: 'fix-login', baseBranch: 'main', agent: 'claude', prompt: 'Fix the login bug', open: false })
  await assert.rejects(ask('workspace.createWorktree', { folder: root, repo: dir, project: 'p1', name: 'x', agent: 'nope' }), /cannot be started/)
  assert.deepEqual(await ask('workspace.show', { folder: root, workspace: 'local:w2' }), { opened: true })

  await writeFile(path.join(feature, 'new.txt'), 'x')
  await mkdir(path.join(dir, 'src'))
  await writeFile(path.join(dir, 'src', 'b.txt'), 'x')
  await ask('repos.list', { rescan: true })
  assert.deepEqual(await ask('file.open', { folder: root, repo: dir, name: 'src/b.txt' }), { opened: true })
  assert.deepEqual(called('editor.open').at(-1), { method: 'editor.open', workspaceId: 'local:w1', path: 'app/src/b.txt' })
  assert.deepEqual(await ask('file.open', { folder: root, repo: feature, name: 'new.txt' }), { opened: true })
  assert.deepEqual(called('editor.open').slice(-2).map(call => call.workspaceId), ['local:w2', 'p1::' + feature])
})

test('without the extra access the Orca controls stay off and nothing is called', async t => {
  const root = await fixture(t)
  const dir = path.join(root, 'app')
  await mkdir(dir)
  await git(dir, ['init', '--initial-branch=main'])
  const answers = { 'agents.list': () => ({ agents: [] }), 'agent.launch': () => ({ terminalId: 't' }), 'notifications.show': () => ({ delivered: true }) }
  const { ask, called } = host(t, root, { answers })
  const list = await ask('repos.list', {})
  assert.equal(list.agents, null)
  assert.equal(list.host.launchAgent, false)
  await assert.rejects(ask('agent.start', { folder: root, repo: dir, agent: 'claude', prompt: 'x' }), /no access/)
  assert.deepEqual([called('agents.list').length, called('agent.launch').length], [0, 0])
})

test('the guardrail refuses risky agent Git commands and follows the saved rules', async t => {
  const root = await fixture(t)
  const dir = path.join(root, 'app')
  await mkdir(dir)
  await git(dir, ['init', '--initial-branch=main'])
  await identity(dir)
  await commit(dir, 'a.txt', 'a\n')
  const { ask, fire, called, posts } = host(t, root, { capabilities: orcaAccess, answers: { 'notifications.show': () => ({ delivered: true }) } })
  await ask('repos.list', {})
  const bash = command => fire('agent.tool.before', { agent: 'claude', workspaceId: 'w1', tool: 'Bash', input: { command } })

  const refused = await bash('cd app && git push --force origin main')
  assert.match(refused.deny, /^Blocked by the Git Workspace guardrail: force push/)
  assert.match((await bash('git -C app reset --hard HEAD~1')).deny, /reset --hard/)
  assert.equal(await bash('git status && git push origin feature'), undefined)
  assert.equal(await bash('echo "git push --force"'), undefined)
  assert.equal(await fire('agent.tool.before', { agent: 'claude', workspaceId: 'w1', tool: 'Read', input: { file_path: '/x/git' } }), undefined)
  assert.equal(await bash('cd app && git commit -m wip'), undefined)

  const state = await ask('guard.get', {})
  assert.equal(state.rules.protect, false)
  assert.deepEqual(state.blocked.map(item => item.command), ['git -C app reset --hard HEAD~1', 'cd app && git push --force origin main'])
  assert.equal(called('notifications.show').length, 2)
  assert.match(called('notifications.show')[0].body, /force push/)

  // Protected branches: the checked-out branch of the directory the command runs in decides.
  await ask('guard.set', { rules: { ...state.rules, protect: true, forcePush: false } })
  assert.match((await bash('cd app && git commit -m wip')).deny, /may not commit on the protected branch main/)
  assert.match((await bash('git -C app push')).deny, /may not push to the protected branch main/)
  assert.match((await bash('git -C app push origin topic:main')).deny, /protected branch main/)
  // Orca names the workspace of a hook by project and folder, which no listing has to know.
  const named = id => fire('agent.tool.before', { agent: 'claude', workspaceId: id, tool: 'Bash', input: { command: 'git commit -m wip' } })
  assert.match((await named('p9::' + dir)).deny, /commit on the protected branch main/)
  assert.match((await named(`p9::${dir}::workspace:abc`)).deny, /commit on the protected branch main/)
  assert.equal(await named('unknown-id'), undefined)
  assert.equal(await bash('git -C app push --force origin topic'), undefined)
  await git(dir, ['switch', '-c', 'topic'])
  assert.equal(await bash('cd app && git commit -m wip'), undefined)
  assert.equal(await bash('git -C app push'), undefined)

  await ask('guard.set', { rules: { enabled: false } })
  assert.equal(await bash('git push --force'), undefined)
  await new Promise(resolve => setTimeout(resolve, 450))
  assert.ok(posts.some(post => post.name === 'changed' && post.reason === 'guard'))
})

test('a saved file is found by its path, and saves and agent edits refresh open panels', async t => {
  const root = await fixture(t)
  const dir = path.join(root, 'app')
  await mkdir(path.join(dir, 'a'), { recursive: true })
  await mkdir(path.join(dir, 'b'))
  await git(dir, ['init', '--initial-branch=main'])
  await identity(dir)
  await writeFile(path.join(dir, 'a', 'index.js'), 'same\n')
  await writeFile(path.join(dir, 'b', 'index.js'), 'same\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'twins'])
  const { ask, fire, emit, posts } = host(t, root)
  await ask('repos.list', {})
  const { blobOID } = await import('../src/diff.mjs')

  // Two files with the same content cannot be told apart by content alone.
  assert.equal((await ask('view.identify', { oid: blobOID('same\n') })).matches.length, 2)
  assert.equal(await fire('editor.save.before', { workspaceId: 'w1', path: 'app/b/index.js', text: 'edited\n' }), undefined)
  await writeFile(path.join(dir, 'b', 'index.js'), 'edited\n')
  assert.deepEqual((await ask('view.identify', { oid: blobOID('edited\n') })).matches.map(match => match.name), ['b/index.js'])
  fire('editor.save.before', { workspaceId: null, path: path.join(dir, 'a', 'index.js'), text: 'same\n' })
  assert.deepEqual((await ask('view.identify', { oid: blobOID('same\n') })).matches.map(match => match.name), ['a/index.js'])

  fire('agent.tool.after', { agent: 'claude', workspaceId: 'w1', tool: 'Edit', input: {} })
  fire('agent.tool.after', { agent: 'claude', workspaceId: 'w1', tool: 'Bash', input: {} })
  emit('agent.status.changed', { state: 'done' })
  emit('workspace.created', { workspaceId: 'w5', kind: 'worktree', path: root, branch: 'x' })
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(posts.filter(post => post.name === 'changed').length, 1)
})

test('commands sync without the panel and report through notifications', async t => {
  const root = await fixture(t)
  const { dir, seed, remote } = await cloned(root)
  t.after(() => Promise.all([rm(seed, { recursive: true, force: true }), rm(remote, { recursive: true, force: true })]))
  await commit(seed, 'incoming.txt', 'incoming\n')
  await git(seed, ['push', 'origin', 'HEAD:refs/heads/main'])
  const { ask, row, command, settle, called } = host(t, root, { capabilities: orcaAccess, answers: { 'notifications.show': () => ({ delivered: true }) } })
  await ask('repos.list', {})
  const notified = async count => {
    for (let tries = 0; tries < 200 && called('notifications.show').length < count; tries++) await new Promise(resolve => setTimeout(resolve, 25))
    return called('notifications.show').at(-1)
  }

  assert.equal(await command('fetchAll'), 'Fetch all repositories: 1 repository')
  await settle()
  assert.deepEqual(await notified(1), { method: 'notifications.show', title: 'Fetch all repositories', body: 'Fetched origin.' })
  assert.equal((await row(dir)).behind, 1)
  assert.equal(await command('pullAll'), 'Pull all repositories: 1 repository')
  await settle()
  assert.match((await notified(2)).body, /Fast-forwarded ↓1/)
  assert.equal(await command('pullAll'), 'No repository needs it.')
  assert.equal((await notified(3)).body, 'No repository needs it.')
  // The focused workspace is the folder of repositories, not one of them.
  assert.match(await command('syncActive'), /not a single repository/)
})

test('linked worktrees outside the scanned folder are listed and usable', async t => {
  const root = await fixture(t)
  const dir = path.join(root, 'app')
  await mkdir(dir)
  await git(dir, ['init', '--initial-branch=main'])
  await identity(dir)
  await commit(dir, 'a.txt', 'a\n')
  const elsewhere = await fixture(t)
  const far = path.join(elsewhere, 'far-feature')
  await git(dir, ['worktree', 'add', '-b', 'far', far])
  await git(dir, ['worktree', 'add', '-b', 'near', path.join(root, 'near')])
  await writeFile(path.join(far, 'new.txt'), 'x')
  const { ask, change } = host(t, root)
  const list = await ask('repos.list', {})
  assert.deepEqual(list.repos.map(repo => [repo.name, repo.linked, repo.outside === true, repo.changed]),
    [['far-feature', true, true, 1], ['app', false, false, 0], ['near', true, false, 0]])
  const status = await ask('repo.status', { folder: root, repo: far })
  assert.deepEqual(status.files.map(file => file.name), ['new.txt'])
  await change(far, 'stage', { name: 'new.txt' })
  await change(far, 'commit', { text: 'From a worktree elsewhere' })
  assert.equal((await git(dir, ['log', '-1', '--format=%s', 'far'])).trim(), 'From a worktree elsewhere')
  // A folder that merely sits beside the repository is still out of reach.
  await assert.rejects(ask('repo.status', { folder: root, repo: elsewhere }), /outside the current scan/)
})

test('pull requests: push before opening, status caching, and review in a plain worktree', async t => {
  const root = await fixture(t)
  const { dir, remote: server, seed } = await cloned(root)
  t.after(() => Promise.all([rm(seed, { recursive: true, force: true }), rm(server, { recursive: true, force: true })]))
  // The clone looks like a GitHub checkout, while Git still reaches the local bare remote.
  await git(dir, ['remote', 'set-url', 'origin', 'https://github.com/acme/app.git'])
  await git(dir, ['config', `url.${server}.insteadOf`, 'https://github.com/acme/app.git'])
  const calls = []
  useRunner(async args => {
    calls.push(args)
    if (args[1] === 'create') return 'https://github.com/acme/app/pull/12\n'
    if (args[1] === 'list') return JSON.stringify([{ number: 12, title: 'Feature', state: 'OPEN', headRefName: 'feature', baseRefName: 'main', statusCheckRollup: [] }])
    return ''
  })
  t.after(() => useRunner(null))
  const { ask, row } = host(t, root)
  await git(dir, ['switch', '-c', 'feature'])
  await commit(dir, 'feature.txt', 'f\n')
  const { branch, oid } = await row(dir)
  const created = await ask('pr.create', { folder: root, repo: dir, branch, oid, base: 'main', title: 'Feature', body: '' })
  assert.equal(created.number, 12)
  assert.equal((await git(dir, ['ls-remote', 'origin', 'refs/heads/feature'])).split('\t')[0], oid)
  assert.equal((await row(dir)).upstream, 'origin/feature')

  const targets = [{ repo: dir, branch: 'feature' }]
  const first = await ask('pr.statuses', { folder: root, targets })
  assert.equal(first.results[dir].pull.number, 12)
  const asked = calls.length
  await ask('pr.statuses', { folder: root, targets })
  assert.equal(calls.length, asked, 'a second look within a minute is answered from memory')
  await ask('pr.statuses', { folder: root, targets, force: true })
  assert.equal(calls.length, asked + 1)
  await assert.rejects(ask('pr.statuses', { folder: root, targets: [{ repo: '/elsewhere', branch: 'x' }] }), /Invalid/)

  await git(server, ['update-ref', 'refs/pull/12/head', oid])
  const review = await ask('pr.review', { folder: root, repo: dir, number: 12 })
  assert.equal(review.branch, 'pr/12')
  assert.equal(review.path, path.join(root, 'app-pr-12'))
  assert.equal((await status(review.path)).branch, 'pr/12')
  assert.deepEqual(await ask('pr.review', { folder: root, repo: dir, number: 12 }), { existing: review.path })
})
