import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir, rename, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { branches, fileDiff, git, discover, history, parseStatus, status, sync } from '../src/git.mjs'
import { layoutGraph } from '../src/graph.mjs'

async function fixture(t) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'git-workspace-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  return temp
}

async function repo(root, name) {
  const dir = path.join(root, name)
  await mkdir(dir, { recursive: true })
  await git(dir, ['init', '--initial-branch=main'])
  await identity(dir)
  return dir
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

test('discovers nested repos, duplicate names and linked worktrees', async t => {
  const root = await fixture(t)
  const first = await repo(root, 'api')
  const second = await repo(root, 'group/api')
  await repo(root, 'node_modules/ignored')
  await commit(first, 'init', 'hello')
  const linked = path.join(root, 'feature')
  await git(first, ['worktree', 'add', '-b', 'feature', linked])
  assert.deepEqual(new Set((await discover(root)).paths), new Set([first, second, linked]))
  assert.deepEqual((await branches(first)).find(branch => branch.name === 'feature'), { name: 'feature', worktree: linked })
  assert.deepEqual((await discover(path.join(root, 'group'))).paths, [second])
})

test('porcelain status preserves staged and working changes, renames and unusual filenames', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'status')
  assert.equal((await status(dir)).branch, 'main')
  assert.deepEqual((await history(dir, 'all', 20)).commits, [])
  await commit(dir, 'old name', 'line\n')
  await rename(path.join(dir, 'old name'), path.join(dir, 'renamed name'))
  await git(dir, ['add', '-A'])
  await writeFile(path.join(dir, 'renamed name'), 'line\nsecond\n')
  const odd = 'colon:two\nwords'
  await writeFile(path.join(dir, odd), 'literal\n')
  const actual = await status(dir)
  assert.deepEqual(actual.files.find(file => file.name === 'renamed name'),
    { name: 'renamed name', previous: 'old name', xy: 'RM', staged: true, unstaged: true, conflict: false })
  assert.equal(actual.changed, 2)
  assert.equal(actual.staged, 1)
  assert.equal(actual.unstaged, 2)
  assert.match((await fileDiff(dir, 'staged', 'renamed name', 'old name')).text, /rename from old name/)
  assert.match((await fileDiff(dir, 'working', 'renamed name', 'old name')).text, /\+second/)
  assert.match((await fileDiff(dir, 'untracked', odd)).text, /\+literal/)
  await assert.rejects(fileDiff(dir, 'untracked', '../outside'), /outside the repository/)
  assert.equal(parseStatus('u UU N... 100644 100644 100644 100644 a b c merge.txt\0').conflicts, 1)
})

test('fetches and fast-forwards, pushes outgoing commits, skips dirty or divergent trees', async t => {
  const root = await fixture(t)
  const first = await repo(root, 'local')
  const remote = path.join(root, 'origin.git')
  const peer = path.join(root, 'peer')
  await git(root, ['init', '--initial-branch=main', '--bare', remote])
  await commit(first, 'init', 'one')
  await git(first, ['remote', 'add', 'origin', remote])
  await git(first, ['push', '--set-upstream', 'origin', 'main'])
  await git(root, ['clone', remote, peer])
  await identity(peer)
  await commit(first, 'outgoing', 'local')
  assert.match((await sync(first, 'main')).message, /Pushed ↑1/)
  await git(peer, ['pull', '--ff-only'])
  await commit(peer, 'incoming', 'remote')
  await git(peer, ['push'])
  await writeFile(path.join(first, 'dirty'), 'keep')
  assert.equal((await sync(first, 'main')).outcome, 'skipped')
  assert.equal((await status(first)).behind, 1)
  await rm(path.join(first, 'dirty'))
  assert.match((await sync(first, 'main')).message, /Fast-forwarded ↓1/)
  await commit(first, 'local split', 'local')
  await commit(peer, 'remote split', 'remote')
  await git(peer, ['push'])
  const before = (await status(first)).oid
  assert.match((await sync(first, 'main')).message, /diverged/)
  assert.equal((await status(first)).oid, before)
})

test('history preserves all merge parents, detached HEAD and branch and tag labels', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'history')
  await commit(dir, 'base', 'base')
  await git(dir, ['switch', '-c', 'feature'])
  await commit(dir, 'feature', 'feature')
  await git(dir, ['switch', 'main'])
  await commit(dir, 'main', 'main')
  await git(dir, ['merge', '--no-ff', '--no-edit', 'feature'])
  await git(dir, ['tag', '-a', 'v1', '-m', 'test'])
  const result = await history(dir, 'all', 20)
  assert.equal(result.commits.length, 4)
  assert.equal(result.commits[0].parents.length, 2)
  assert.deepEqual(result.commits[0].refs, ['refs/heads/main', 'refs/tags/v1'])
  const rows = layoutGraph(result.commits)
  assert.notEqual(rows[0].edges[0].column, rows[0].edges[1].column)
  assert.equal(rows.at(-1).edges.length, 0)
  await git(dir, ['switch', '--detach', 'HEAD~1'])
  assert.equal((await status(dir)).branch, '')
  assert.equal((await history(dir, 'HEAD', 1)).more, true)
})
