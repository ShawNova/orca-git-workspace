import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir, rename, realpath, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { acceptConflictSide, addWorktree, applyPartialDiff, blameLines, branches, changeWorktree, commitDetails, completeMerge, conflictVersions, fileBaseline, fileBlame, fileDiff, fileHistory, findByContent, git, discover, history, mergeDocument, parseStatus, references, stageHunk, stashes, status, sync, withLineStats, worktreeIdentity, worktrees } from '../src/git.mjs'
import { joinLines, parseConflictMarkers, pickSides } from '../src/conflict.mjs'
import { blobOID, diffHunks, linesOf } from '../src/diff.mjs'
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
  assert.deepEqual((await history(dir, 'compare', 20)).commits, [])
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
  const [renameStats] = (await withLineStats(dir, actual.files)).filter(file => file.name === 'renamed name')
  assert.deepEqual(renameStats.stagedLines, { added: 0, deleted: 0 })
  assert.deepEqual(renameStats.workingLines, { added: 1, deleted: 0 })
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
  assert.match((await sync(first, 'main', 'push')).message, /Pushed ↑1/)
  await git(peer, ['pull', '--ff-only'])
  await commit(peer, 'incoming', 'remote')
  await git(peer, ['push'])
  await writeFile(path.join(first, 'dirty'), 'keep')
  assert.equal((await sync(first, 'main')).outcome, 'skipped')
  assert.equal((await status(first)).behind, 1)
  await rm(path.join(first, 'dirty'))
  assert.match((await sync(first, 'main', 'pull')).message, /Fast-forwarded ↓1/)
  await commit(first, 'local split', 'local')
  await commit(peer, 'remote split', 'remote')
  await git(peer, ['push'])
  const before = (await status(first)).oid
  assert.match((await sync(first, 'main')).message, /diverged/)
  assert.equal((await status(first)).oid, before)
  const comparison = await history(first, 'compare', 20)
  const upstreamOID = (await git(first, ['rev-parse', 'origin/main'])).trim()
  assert.equal(comparison.upstreamOID, upstreamOID)
  assert.deepEqual(new Set(comparison.commits.slice(0, 2).map(item => item.oid)), new Set([before, upstreamOID]))
  assert.ok(!(await history(first, 'HEAD', 20)).commits.some(item => item.oid === upstreamOID))
  assert.match((await sync(first, 'main', 'push')).message, /Pull or integrate/)
  assert.match((await sync(first, 'main', 'pull')).message, /diverged/)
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
  const checkpoint = (await git(dir, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Orca checkpoint'])).trim()
  await git(dir, ['update-ref', 'refs/orca/checkpoints/test', checkpoint])
  const result = await history(dir, 'all', 20)
  assert.equal(result.commits.length, 4)
  assert.deepEqual((await history(dir, 'compare', 20)).commits, result.commits)
  assert.equal(result.commits[0].parents.length, 2)
  assert.deepEqual(result.commits[0].refs, ['refs/heads/main', 'refs/tags/v1'])
  const rows = layoutGraph(result.commits)
  assert.notEqual(rows[0].edges[0].column, rows[0].edges[1].column)
  assert.equal(rows.at(-1).edges.length, 0)
  await git(dir, ['switch', '--detach', 'HEAD~1'])
  assert.equal((await status(dir)).branch, '')
  assert.equal((await history(dir, 'HEAD', 1)).more, true)
})

test('stages and unstages selected diff lines without changing the working file', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'partial')
  await commit(dir, 'sample.txt', 'alpha\nbeta\ngamma\ndelta\n')
  await writeFile(path.join(dir, 'sample.txt'), 'Alpha\nbeta\nGamma\ndelta\n')
  let working = await fileDiff(dir, 'working', 'sample.txt')
  let start = working.text.split('\n').indexOf('-alpha')
  await applyPartialDiff(dir, (await status(dir)).files[0], false, working.patchID, start, start + 1)
  assert.equal(await git(dir, ['show', ':sample.txt']), 'Alpha\nbeta\ngamma\ndelta\n')
  assert.equal(await readFile(path.join(dir, 'sample.txt'), 'utf8'), 'Alpha\nbeta\nGamma\ndelta\n')
  await assert.rejects(applyPartialDiff(dir, (await status(dir)).files[0], false, working.patchID, start, start + 1), /diff changed/)
  const staged = await fileDiff(dir, 'staged', 'sample.txt')
  start = staged.text.split('\n').indexOf('-alpha')
  await applyPartialDiff(dir, (await status(dir)).files[0], true, staged.patchID, start, start + 1)
  assert.equal(await git(dir, ['show', ':sample.txt']), 'alpha\nbeta\ngamma\ndelta\n')
})

test('lists saved stashes and reads file history, blame and individual commit diffs', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'history')
  const name = 'one tab\t file'
  await commit(dir, name, 'first\n')
  await commit(dir, name, 'second\n')
  const log = await fileHistory(dir, name)
  assert.equal(log.length, 2)
  assert.equal(log[0].author, 'Plugin test')
  assert.match((await fileBlame(dir, name)).text, /second/)
  assert.deepEqual((await commitDetails(dir, log[0].oid)).files, [name])
  assert.match((await commitDetails(dir, log[0].oid, name)).text, /\+second/)
  await writeFile(path.join(dir, name), 'stash me\n')
  await git(dir, ['stash', 'push', '-m', 'test stash'])
  const saved = await stashes(dir)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].ref, 'stash@{0}')
  assert.match(saved[0].subject, /test stash/)
})

test('reads the three merge stages and stages an explicitly accepted version', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'conflict')
  const name = 'conflict.txt'
  await commit(dir, name, 'base\n')
  await git(dir, ['switch', '-c', 'incoming'])
  await commit(dir, name, 'theirs\n')
  await git(dir, ['switch', 'main'])
  await commit(dir, name, 'ours\n')
  await assert.rejects(git(dir, ['merge', 'incoming']), /conflict/i)
  const conflict = await conflictVersions(dir, name)
  assert.equal(conflict.base.text, 'base\n')
  assert.equal(conflict.ours.text, 'ours\n')
  assert.equal(conflict.theirs.text, 'theirs\n')
  await writeFile(path.join(dir, name), 'manual edit\n')
  await assert.rejects(acceptConflictSide(dir, name, conflict.key, 'theirs'), /conflict changed/)
  const current = await conflictVersions(dir, name)
  await acceptConflictSide(dir, name, current.key, 'theirs')
  assert.equal((await status(dir)).conflicts, 0)
  assert.equal(await git(dir, ['show', ':conflict.txt']), 'theirs\n')
})

test('line diff finds additions, deletions and edits, and hashes blobs as Git does', async t => {
  const hunks = (a, b) => diffHunks(linesOf(a), linesOf(b))
  assert.deepEqual(hunks('a\nb\nc\n', 'a\nb\nc\n'), [])
  assert.deepEqual(hunks('a\nb\nc\n', 'a\nc\n'), [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 0 }])
  assert.deepEqual(hunks('a\nc\n', 'a\nb\nc\n'), [{ oldStart: 1, oldCount: 0, newStart: 1, newCount: 1 }])
  assert.deepEqual(hunks('a\nb\nc\nd\ne\n', 'a\nB\nc\nd\nE\nf\n'), [
    { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }, { oldStart: 4, oldCount: 1, newStart: 4, newCount: 2 }])
  assert.deepEqual(hunks('a\nb', 'a\nb\n'), [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }])
  // Replaying the hunks over the old lines must give the new lines, whatever the alignment.
  const old = linesOf('one\ntwo\nthree\nfour\nfive\nsix\nseven\n')
  const fresh = linesOf('zero\none\nthree\nFOUR\nfive\nfive\nseven\neight\n')
  const rebuilt = [...old]
  for (const hunk of diffHunks(old, fresh).reverse()) {
    rebuilt.splice(hunk.oldStart, hunk.oldCount, ...fresh.slice(hunk.newStart, hunk.newStart + hunk.newCount))
  }
  assert.deepEqual(rebuilt, fresh)
  const root = await fixture(t)
  const dir = await repo(root, 'hash')
  const text = 'héllo\nworld\n'
  assert.equal(blobOID(text), (await git(dir, ['hash-object', '--stdin'], { input: text })).trim())
  assert.equal(blobOID(''), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
})

test('conflict markers parse in merge and diff3 styles', () => {
  const merged = 'top\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\nend\n'
  const [top, conflict, end] = parseConflictMarkers(merged)
  assert.deepEqual(top.lines, ['top\n'])
  assert.deepEqual([conflict.ours, conflict.base, conflict.theirs, conflict.oursLabel, conflict.theirsLabel],
    [['ours\n'], null, ['theirs\n'], 'HEAD', 'feature'])
  assert.deepEqual(end.lines, ['end\n'])
  assert.equal(joinLines(pickSides(conflict, ['theirs', 'ours'])), 'theirs\nours\n')
  const three = parseConflictMarkers('<<<<<<< a\n1\n||||||| base\n0\n=======\n2\n>>>>>>> b\n')[0]
  assert.deepEqual(three.base, ['0\n'])
  assert.equal(parseConflictMarkers('<<<<<<< a\nnot closed\n')[0].type, 'text')
})

test('merge editor document splits conflicts and completes with an edited result', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'merge')
  const name = 'notes.txt'
  await commit(dir, name, 'title\nalpha\nmiddle\nomega\nend\n')
  await git(dir, ['switch', '-c', 'incoming'])
  await commit(dir, name, 'title\nalpha theirs\nmiddle\nomega theirs\nend\ntail theirs\n')
  await git(dir, ['switch', 'main'])
  await commit(dir, name, 'title\nalpha ours\nmiddle\nomega ours\nend\n')
  await assert.rejects(git(dir, ['merge', 'incoming']), /conflict/i)
  const document = await mergeDocument(dir, name)
  assert.equal(document.conflicts, 2)
  assert.deepEqual(document.chunks.map(chunk => chunk.type), ['common', 'conflict', 'common', 'conflict', 'common'])
  assert.deepEqual(document.chunks[1], { type: 'conflict', ours: ['alpha ours\n'], base: ['alpha\n'], theirs: ['alpha theirs\n'] })
  assert.deepEqual(document.chunks[4].lines, ['end\n', 'tail theirs\n'])
  assert.match(document.labels.theirs, /incoming · merge/)
  assert.equal(document.labels.ours, 'main')
  const result = 'title\nalpha ours\nmiddle\nomega merged by hand\nend\ntail theirs\n'
  await writeFile(path.join(dir, name), 'edited elsewhere\n')
  await assert.rejects(completeMerge(dir, name, document.key, result), /conflict changed/)
  await completeMerge(dir, name, (await mergeDocument(dir, name)).key, result)
  assert.equal((await status(dir)).conflicts, 0)
  assert.equal(await git(dir, ['show', ':' + name]), result)
  assert.equal(await readFile(path.join(dir, name), 'utf8'), result)
})

test('a file deleted on one side resolves by keeping or deleting it', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'deleted')
  await commit(dir, 'keep.txt', 'base\n')
  await git(dir, ['switch', '-c', 'incoming'])
  await commit(dir, 'keep.txt', 'changed\n')
  await git(dir, ['switch', 'main'])
  await git(dir, ['rm', '--quiet', 'keep.txt'])
  await git(dir, ['commit', '-m', 'delete'])
  await assert.rejects(git(dir, ['merge', 'incoming']), /conflict/i)
  const document = await mergeDocument(dir, 'keep.txt')
  assert.equal(document.deleted, 'ours')
  await acceptConflictSide(dir, 'keep.txt', document.key, 'delete')
  assert.equal((await status(dir)).conflicts, 0)
  await assert.rejects(readFile(path.join(dir, 'keep.txt')), /ENOENT/)
})

test('adds, lists, locks and removes worktrees', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'app')
  await commit(dir, 'file', 'one\n')
  await git(dir, ['branch', 'existing'])
  const start = await worktrees(dir)
  assert.equal(start.root, dir + '.worktrees')
  assert.deepEqual(start.list.map(item => [item.path, item.branch, item.main, item.current]), [[dir, 'main', true, true]])
  const fresh = (await addWorktree(dir, { target: path.join(start.root, 'feature-x'), branch: 'feature/x', base: 'main' })).path
  const second = (await addWorktree(dir, { target: path.join(start.root, 'existing'), branch: 'existing' })).path
  const detached = (await addWorktree(dir, { target: path.join(start.root, 'detached'), detach: true })).path
  await assert.rejects(addWorktree(dir, { target: path.join(start.root, 'again'), branch: 'existing' }), /already checked out/)
  await assert.rejects(addWorktree(dir, { target: fresh, branch: 'other' }), /not empty/)
  await assert.rejects(addWorktree(dir, { target: 'relative', branch: 'other' }), /absolute/)
  assert.deepEqual(await worktreeIdentity(fresh), { linked: true, commonDir: path.join(dir, '.git') })
  assert.equal((await worktreeIdentity(dir)).linked, false)
  const listed = (await worktrees(fresh)).list
  assert.deepEqual(listed.map(item => [item.branch, item.detached, item.current]),
    [['main', false, false], ['', true, false], ['existing', false, false], ['feature/x', false, true]])
  await changeWorktree(dir, 'lock', second, { reason: 'in use' })
  assert.equal((await worktrees(dir)).list.find(item => item.path === second).locked, 'in use')
  await assert.rejects(changeWorktree(dir, 'remove', second), /locked/i)
  await changeWorktree(dir, 'unlock', second)
  await writeFile(path.join(fresh, 'dirty'), 'x')
  await assert.rejects(changeWorktree(dir, 'remove', fresh), /untracked|modified|force/i)
  await changeWorktree(dir, 'remove', fresh, { force: true })
  await assert.rejects(changeWorktree(dir, 'remove', dir), /no longer registered|main working tree/)
  await assert.rejects(changeWorktree(detached, 'remove', detached), /Select another/)
  await rm(second, { recursive: true, force: true })
  assert.ok((await worktrees(dir)).list.find(item => item.path === second).prunable)
  await changeWorktree(dir, 'prune')
  assert.deepEqual((await worktrees(dir)).list.map(item => item.path), [dir, detached])
  const refs = await references(dir)
  assert.deepEqual(refs.local.map(branch => branch.name), ['existing', 'feature/x', 'main'])
})

test('editor view finds a file by content, blames it and stages one change', async t => {
  const root = await fixture(t)
  const dir = await repo(root, 'view')
  const name = 'src/sample file.txt'
  await mkdir(path.join(dir, 'src'))
  const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n'
  await commit(dir, name, base)
  await commit(dir, 'copy.txt', 'same\n')
  await commit(dir, 'copy2.txt', 'same\n')
  assert.deepEqual(await findByContent(dir, blobOID(base), await status(dir)), [name])
  assert.deepEqual((await findByContent(dir, blobOID('same\n'), await status(dir))).sort(), ['copy.txt', 'copy2.txt'])
  const edited = 'one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\n'
  await writeFile(path.join(dir, name), edited)
  await writeFile(path.join(dir, 'new.txt'), 'brand new\n')
  const snapshot = await status(dir)
  assert.deepEqual(await findByContent(dir, blobOID(edited), snapshot), [name])
  assert.deepEqual(await findByContent(dir, blobOID('brand new\n'), snapshot), ['new.txt'])
  assert.deepEqual(await findByContent(dir, blobOID('nowhere\n'), snapshot), [])
  const state = await fileBaseline(dir, name, snapshot)
  assert.equal(state.base, base)
  assert.equal(state.disk, blobOID(edited))
  assert.equal((await fileBaseline(dir, 'new.txt', snapshot)).base, null)
  const hunks = diffHunks(linesOf(state.base), linesOf(edited))
  assert.equal(hunks.length, 2)
  const file = snapshot.files.find(item => item.name === name)
  await assert.rejects(stageHunk(dir, file, blobOID(base), hunks[1]), /Save the file/)
  await stageHunk(dir, file, state.disk, hunks[1])
  assert.equal(await git(dir, ['show', ':' + name]), base + 'eleven\n')
  assert.equal(await readFile(path.join(dir, name), 'utf8'), edited)
  const blame = await blameLines(dir, name)
  assert.equal(blame.lines.length, 11)
  assert.equal(blame.commits[blame.lines[0]].author, 'Plugin test')
  assert.match(blame.commits[blame.lines[1]].oid, /^0+$/)
})
