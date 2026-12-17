import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { git } from '../src/git.mjs'
import { branchPull, createPull, fetchPull, mergePull, parseRemote, pullDiff, pullDraft, splitDiff, summarizeChecks, target, useRunner } from '../src/github.mjs'

async function fixture(t) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'git-workspace-gh-')))
  t.after(() => {
    useRunner(null)
    return rm(temp, { recursive: true, force: true })
  })
  return temp
}

async function checkout(root, remotes = { origin: 'git@github.com:acme/app.git' }) {
  const dir = path.join(root, 'app')
  await git(root, ['init', '--initial-branch=main', dir])
  for (const [key, value] of [['user.name', 'Plugin test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false']]) await git(dir, ['config', key, value])
  for (const [name, url] of Object.entries(remotes)) await git(dir, ['remote', 'add', name, url])
  await writeFile(path.join(dir, 'a.txt'), 'a\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'First'])
  return dir
}

function recorder(answers = {}) {
  const calls = []
  useRunner(async (args, options = {}) => {
    calls.push({ args, input: options.input })
    const key = Object.keys(answers).find(prefix => args.join(' ').startsWith(prefix))
    const answer = key ? answers[key] : ''
    if (answer instanceof Error) throw answer
    return typeof answer === 'string' ? answer : JSON.stringify(answer)
  })
  return calls
}

test('reads GitHub remotes and leaves other servers alone', () => {
  assert.deepEqual(parseRemote('git@github.com:acme/app.git'), { host: 'github.com', owner: 'acme', name: 'app' })
  assert.deepEqual(parseRemote('https://user:secret@github.com/acme/app'), { host: 'github.com', owner: 'acme', name: 'app' })
  assert.deepEqual(parseRemote('ssh://git@ssh.github.com:443/acme/app.git'), { host: 'github.com', owner: 'acme', name: 'app' })
  assert.deepEqual(parseRemote('https://github.example.com/team/tool.git'), { host: 'github.example.com', owner: 'team', name: 'tool' })
  assert.equal(parseRemote('https://gitlab.com/acme/app.git'), null)
  assert.equal(parseRemote('/srv/git/app.git'), null)
})

test('sums up checks of either kind', () => {
  const checks = summarizeChecks([
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://x' },
    { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: '' },
    { __typename: 'StatusContext', context: 'ci/legacy', state: 'PENDING' },
    { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED' }
  ])
  assert.deepEqual([checks.pass, checks.fail, checks.pending], [2, 1, 2])
  assert.equal(checks.list[1].url, 'https://x')
  assert.deepEqual(summarizeChecks(null), { pass: 0, fail: 0, pending: 0, list: [] })
})

test('splits a pull request diff by file', () => {
  const text = 'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/old.md b/docs/new.md\nsimilarity index 90%\n'
  assert.deepEqual(splitDiff(text).map(file => file.name), ['x.js', 'docs/new.md'])
})

test('a fork asks the upstream repository and names its own branch as head', async t => {
  const dir = await checkout(await fixture(t), { origin: 'git@github.com:me/app.git', upstream: 'https://github.com/acme/app.git' })
  const where = await target(dir, 'main')
  assert.equal(where.repo, 'github.com/acme/app')
  assert.equal(where.pushRemote, 'origin')
  assert.equal(where.fork, true)
  const calls = recorder({ 'pr create': 'Creating…\nhttps://github.com/acme/app/pull/7\n' })
  const created = await createPull(dir, { branch: 'feature', base: 'main', title: '--draft is a title', body: 'Body' })
  assert.deepEqual(created, { url: 'https://github.com/acme/app/pull/7', number: 7, slug: 'acme/app' })
  assert.deepEqual(calls[0].args, ['pr', 'create', '-R', 'github.com/acme/app', '--base=main', '--head=me:feature', '--title=--draft is a title', '--body-file=-'])
  assert.equal(calls[0].input, 'Body')
  await assert.rejects(createPull(dir, { branch: 'feature', base: '--help', title: 'x' }), /valid base/)
})

test('a repository without a GitHub remote has no pull requests', async t => {
  const dir = await checkout(await fixture(t), { origin: 'https://gitlab.com/acme/app.git' })
  const calls = recorder()
  assert.deepEqual(await branchPull(dir, 'main'), { github: false })
  assert.deepEqual((await pullDraft(dir, 'main')), { github: false })
  assert.equal(calls.length, 0)
})

test('reads the pull request of a branch and drafts a new one from its commits', async t => {
  const dir = await checkout(await fixture(t))
  recorder({ 'pr list': [{ number: 3, title: 'Add a', state: 'OPEN', isDraft: false, url: 'u', baseRefName: 'main', headRefName: 'feature/add-a', reviewDecision: '',
    statusCheckRollup: [{ __typename: 'CheckRun', name: 't', status: 'COMPLETED', conclusion: 'SUCCESS' }] }] })
  const found = await branchPull(dir, 'feature/add-a')
  assert.equal(found.pull.number, 3)
  assert.equal(found.pull.checks.pass, 1)
  assert.equal(found.pull.statusCheckRollup, undefined)

  // A remote-tracking main to compare against, as after a fetch.
  await git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  await git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
  await git(dir, ['switch', '-c', 'feature/add-b'])
  await writeFile(path.join(dir, 'b.txt'), 'b\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'Add b'])
  let draft = await pullDraft(dir, 'feature/add-b')
  assert.equal(draft.base, 'main')
  assert.deepEqual([draft.title, draft.body, draft.commits], ['Add b', '', 1])
  assert.ok(draft.bases.includes('main'))
  await writeFile(path.join(dir, 'c.txt'), 'c\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-m', 'Add c'])
  draft = await pullDraft(dir, 'feature/add-b')
  assert.deepEqual([draft.title, draft.body], ['Add b', '- Add b\n- Add c'])
})

test('shows one file of a pull request diff, and merges only the commit seen', async t => {
  const dir = await checkout(await fixture(t))
  const calls = recorder({
    'pr diff': 'diff --git a/x.js b/x.js\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/y.js b/y.js\n@@ -1 +1 @@\n-c\n+d\n',
    'pr merge': '', 'pr view': { headRefName: 'feature/x', isCrossRepository: false, state: 'MERGED' }, 'api': ''
  })
  const all = await pullDiff(dir, 4)
  assert.deepEqual(all.files, ['x.js', 'y.js'])
  assert.match((await pullDiff(dir, 4, 'y.js')).text, /^diff --git a\/y.js[\s\S]*\+d\n$/)
  await assert.rejects(mergePull(dir, 4, { method: 'squash', head: 'HEAD' }), /changed/)
  const head = 'a'.repeat(40)
  assert.deepEqual(await mergePull(dir, 4, { method: 'squash', head, deleteBranch: true }), { merged: true, deleted: true })
  const merge = calls.find(call => call.args[1] === 'merge')
  assert.deepEqual(merge.args.slice(-2), ['--squash', '--match-head-commit=' + head])
  assert.deepEqual(calls.at(-1).args, ['api', '--method', 'DELETE', 'repos/acme/app/git/refs/heads/feature/x'])
})

test('fetches a pull request head into a local branch', async t => {
  const root = await fixture(t)
  const server = path.join(root, 'server.git')
  await git(root, ['init', '--bare', '--initial-branch=main', server])
  const dir = await checkout(root, { origin: 'https://github.com/acme/app.git' })
  // Git reaches the "GitHub" remote in a local folder, as `insteadOf` rewrites its URL.
  await git(dir, ['config', `url.${server}.insteadOf`, 'https://github.com/acme/app.git'])
  await git(dir, ['push', 'origin', 'HEAD:refs/pull/9/head'])
  assert.equal((await target(dir)).repo, 'github.com/acme/app')
  const fetched = await fetchPull(dir, 9, [])
  assert.equal(fetched.branch, 'pr/9')
  assert.equal(await git(dir, ['rev-parse', 'pr/9']), await git(dir, ['rev-parse', 'HEAD']))
  await assert.rejects(fetchPull(dir, 9, [{ name: 'pr/9', worktree: '/elsewhere' }]), /already checked out at \/elsewhere/)
})
