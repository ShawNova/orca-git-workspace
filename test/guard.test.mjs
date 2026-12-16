import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultRules, gitCalls, normalizeRules, protects, review, shellCommands } from '../src/guard.mjs'

const all = { ...defaultRules, deleteBranch: true, protect: true, branches: 'main, release/*' }
const denied = (command, rules = all) => review(command, rules).deny
const checks = (command, rules = all) => review(command, rules).checks.map(({ action, names, current }) => ({ action, names, current }))

test('splits command lines the way a shell groups them', () => {
  assert.deepEqual(shellCommands(`cd "my repo" && git commit -m 'a; b' | cat\necho $(git status)`),
    [['cd', 'my repo'], ['git', 'commit', '-m', 'a; b'], ['cat'], ['echo'], ['git', 'status']])
  assert.deepEqual(shellCommands('git\\ x "" a\\\nb'), [['git x', '', 'ab']])
  assert.deepEqual(gitCalls('GIT_PAGER=cat sudo /usr/bin/git -C ../api -c user.name=x push -f origin'),
    [{ sub: 'push', args: ['-f', 'origin'], dirs: ['../api'], cd: '' }])
  assert.deepEqual(gitCalls('cd web; bash -lc "git reset --hard HEAD~1"'), [{ sub: 'reset', args: ['--hard', 'HEAD~1'], dirs: [], cd: 'web' }])
})

test('force push, hard reset, clean and branch deletion are refused when their rule is on', () => {
  for (const command of ['git push --force', 'git push -f origin main', 'git push -uf origin x', 'git push origin +main',
    'git push --mirror backup', 'echo hi && git push --force-with-lease --force', 'eval "git push -f"']) {
    assert.match(denied(command), /force push/, command)
  }
  for (const command of ['git push', 'git push --force-with-lease origin x', 'git push --force-if-includes --force-with-lease',
    'echo "git push --force"', 'git log --grep="push --force"', 'git push origin feature', 'git commit -m "push -f later"']) {
    assert.equal(denied(command, defaultRules), '', command)
  }
  assert.match(denied('git stash && git reset --hard origin/main'), /reset --hard/)
  assert.equal(denied('git reset --soft HEAD~1'), '')
  assert.equal(denied('git reset -- --hard'), '')
  assert.match(denied('git clean -fdx'), /clean --force/)
  assert.equal(denied('git clean -nfd'), '')
  assert.equal(denied('git clean --dry-run -f'), '')
  assert.match(denied('git branch -D old'), /branch -D/)
  assert.match(denied('git branch --delete --force old'), /branch -D/)
  assert.equal(denied('git branch -d merged'), '')
  assert.equal(denied('git branch -D old', defaultRules), '')
  assert.equal(denied('git push -f', { ...all, forcePush: false }), '')
  assert.equal(denied('git push -f', { ...all, enabled: false }), '')
})

test('protected branches: pushes name their target, commits depend on the checked-out branch', () => {
  assert.deepEqual(checks('git push origin main'), [{ action: 'push to', names: ['main'], current: false }])
  assert.deepEqual(checks('git push origin feature:refs/heads/release/2.0 +x'), [{ action: 'push to', names: ['release/2.0', 'x'], current: false }])
  assert.deepEqual(checks('git push'), [{ action: 'push to', names: [], current: true }])
  assert.deepEqual(checks('git push -u origin HEAD'), [{ action: 'push to', names: [], current: true }])
  assert.deepEqual(checks('git push origin --tags'), [])
  assert.deepEqual(checks('git -C api commit -am wip'), [{ action: 'commit on', names: [], current: true }])
  assert.deepEqual(checks('git commit --dry-run'), [])
  assert.deepEqual(checks('git commit -m x', defaultRules), [])
  assert.equal(protects(all, 'main'), true)
  assert.equal(protects(all, 'release/2.0'), true)
  assert.equal(protects(all, 'maintenance'), false)
  assert.equal(protects(all, null), false)
})

test('stored rules are read defensively', () => {
  assert.deepEqual(normalizeRules(null), { ...defaultRules })
  assert.deepEqual(normalizeRules({ enabled: 'yes', clean: false, branches: 'trunk', extra: 1 }), { ...defaultRules, clean: false, branches: 'trunk' })
})
