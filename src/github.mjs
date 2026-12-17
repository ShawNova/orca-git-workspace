// Pull requests through the GitHub CLI (`gh`), which keeps its own sign-in: the plugin holds no token.
import { execFile } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { git } from './git.mjs'

const exec = promisify(execFile)
const chunkSize = 48_000
const checkFields = 'statusCheckRollup'
const summaryFields = 'number,title,state,isDraft,url,baseRefName,headRefName,reviewDecision,' + checkFields
const listFields = 'number,title,author,state,isDraft,url,baseRefName,headRefName,reviewDecision,updatedAt,' + checkFields
const detailFields = 'number,title,body,author,state,isDraft,url,baseRefName,headRefName,headRefOid,isCrossRepository,' +
  'mergeable,mergeStateStatus,reviewDecision,files,reviews,comments,additions,deletions,changedFiles,createdAt,labels,' + checkFields

let located
let runner = run

/** Lets tests stand in for `gh`. */
export function useRunner(next) {
  runner = next || run
  located = undefined
}

async function locate() {
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh'
  // Orca started from the Dock gets a short PATH, so the usual install folders are tried as well.
  const folders = [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin',
    path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), 'bin'), 'C:\\Program Files\\GitHub CLI']
  for (const folder of folders.filter(Boolean)) {
    try {
      await access(path.join(folder, name), constants.X_OK)
      return path.join(folder, name)
    } catch {
      // Not in this folder.
    }
  }
  return ''
}

async function run(args, { cwd, input, timeout = 30_000 } = {}) {
  located ??= await locate()
  if (!located) throw Object.assign(new Error('Install the GitHub CLI (gh) and run `gh auth login` to work with pull requests.'), { code: 'missing' })
  try {
    const command = exec(located, args, {
      cwd, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', NO_COLOR: '1', CLICOLOR: '0', GIT_TERMINAL_PROMPT: '0' }
    })
    command.child.stdin.on('error', () => {})
    command.child.stdin.end(input ?? '')
    return (await command).stdout
  } catch (error) {
    if (error.killed) throw new Error('GitHub did not answer in time. Try again.')
    const text = String(error.stderr || error.stdout || error.message).trim()
    if (/gh auth login|not logged in|authentication required|HTTP 401/i.test(text)) {
      throw Object.assign(new Error('Sign in to GitHub: run `gh auth login` in a terminal.'), { code: 'auth' })
    }
    throw new Error(text.slice(0, 1500))
  }
}

const gh = (args, options) => runner(args, options)
const json = async (args, options) => JSON.parse(await gh(args, options) || 'null')

/** Whether `gh` is installed. Sign-in is reported by the first call that needs it. */
export async function available() {
  if (runner !== run) return true
  located ??= await locate()
  return Boolean(located)
}

/** `host/owner/name` of a GitHub remote URL, or null for another kind of server. */
export function parseRemote(url) {
  const text = String(url || '').trim()
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(text)
  if (!match || /^(?:file|ext|fd)$/i.test(text.split(':')[0])) return null
  const host = match[1].toLowerCase().replace(/^ssh\./, '')
  // GitHub Enterprise hosts usually name themselves; others are left to `gh`, which refuses unknown hosts.
  if (host !== 'github.com' && !/github/i.test(host)) return null
  return { host, owner: match[2], name: match[3] }
}

/**
 * The GitHub repository pull requests of this checkout go to: the remote named `upstream` for a
 * fork, else the one its branch tracks, else `origin`. `push` is where its branch is published.
 */
export async function target(cwd, branch = '') {
  // The URLs as configured: `remote -v` shows them after `insteadOf` rewrites, which may hide GitHub.
  let lines = []
  try {
    lines = (await git(cwd, ['config', '--get-regexp', '^remote\\..*\\.url$'])).split('\n')
  } catch {
    // No remote at all.
  }
  const remotes = new Map()
  for (const line of lines) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line)
    const parsed = match && parseRemote(match[2])
    if (parsed && !remotes.has(match[1])) remotes.set(match[1], parsed)
  }
  let tracked = ''
  if (branch) {
    try {
      tracked = (await git(cwd, ['config', '--get', `branch.${branch}.remote`])).trim()
    } catch {
      // Not published yet.
    }
  }
  const pushName = [tracked, 'origin', ...remotes.keys()].find(name => remotes.has(name))
  if (!pushName) return null
  const baseName = remotes.has('upstream') ? 'upstream' : pushName
  const base = remotes.get(baseName)
  const push = remotes.get(pushName)
  return { repo: `${base.host}/${base.owner}/${base.name}`, slug: `${base.owner}/${base.name}`, host: base.host, remote: baseName,
    pushRemote: pushName, pushOwner: push.owner, fork: base.owner !== push.owner || base.name !== push.name }
}

const failing = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'])

/** Counts of passing, failing and pending checks, plus each check for the details view. */
export function summarizeChecks(rollup) {
  const list = (Array.isArray(rollup) ? rollup : []).map(item => {
    const name = item.name || item.context || 'Check'
    const result = item.__typename === 'StatusContext' ? item.state : item.status !== 'COMPLETED' ? 'PENDING' : item.conclusion
    const outcome = failing.has(result) ? 'fail' : ['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED', null, undefined, ''].includes(result) ? 'pending' : 'pass'
    return { name: String(name).slice(0, 120), outcome, url: item.detailsUrl || item.targetUrl || '' }
  })
  const count = outcome => list.filter(item => item.outcome === outcome).length
  return { pass: count('pass'), fail: count('fail'), pending: count('pending'), list: list.slice(0, 60) }
}

function summary(pull) {
  const { statusCheckRollup, author, ...rest } = pull
  return { ...rest, ...(author ? { author: author.login || '' } : {}), checks: summarizeChecks(statusCheckRollup) }
}

/** The newest pull request whose head is this branch, open or not, or null. */
export async function branchPull(cwd, branch) {
  const where = await target(cwd, branch)
  if (!where) return { github: false }
  // A long-lived branch has had many; an open one matters more than the newest merged one.
  const found = await json(['pr', 'list', '-R', where.repo, '--head', branch, '--state', 'all', '--limit', '5', '--json', summaryFields], { cwd })
  const pull = found.find(item => item.state === 'OPEN') || found[0]
  return { github: true, slug: where.slug, pull: pull ? summary(pull) : null }
}

export async function listPulls(cwd) {
  const where = await target(cwd)
  if (!where) return { github: false, pulls: [] }
  const pulls = await json(['pr', 'list', '-R', where.repo, '--state', 'open', '--limit', '40', '--json', listFields], { cwd })
  return { github: true, slug: where.slug, pulls: pulls.map(summary) }
}

function number(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid pull request number.')
  return String(value)
}

const short = (text, size) => String(text || '').slice(0, size)

export async function pullDetails(cwd, id) {
  const where = await target(cwd)
  if (!where) throw new Error('This repository has no GitHub remote.')
  const pull = await json(['pr', 'view', number(id), '-R', where.repo, '--json', detailFields], { cwd })
  // Only the newest review of each reviewer counts, as on GitHub.
  const reviews = new Map()
  for (const review of pull.reviews || []) if (review.state !== 'COMMENTED' || !reviews.has(review.author?.login)) reviews.set(review.author?.login, review.state)
  return {
    ...summary({ ...pull, body: short(pull.body, 6000), files: undefined, reviews: undefined, comments: undefined, labels: undefined }),
    slug: where.slug,
    labels: (pull.labels || []).map(label => label.name).slice(0, 20),
    files: (pull.files || []).slice(0, 300).map(file => ({ name: file.path, additions: file.additions, deletions: file.deletions })),
    reviews: [...reviews].filter(([login]) => login).map(([login, state]) => ({ login, state })).slice(0, 30),
    comments: (pull.comments || []).slice(-8).map(comment => ({ author: comment.author?.login || '', body: short(comment.body, 1200), createdAt: comment.createdAt })),
    commentCount: (pull.comments || []).length
  }
}

/** The pull request's diff split by file, so the panel can show one at a time. */
export function splitDiff(text) {
  const files = []
  for (const part of text.split(/^(?=diff --git )/m)) {
    const match = /^diff --git a\/(.*?) b\/(.*)$/m.exec(part)
    if (match) files.push({ name: match[2], text: part })
  }
  return files
}

export async function pullDiff(cwd, id, name) {
  const where = await target(cwd)
  if (!where) throw new Error('This repository has no GitHub remote.')
  const text = await gh(['pr', 'diff', number(id), '-R', where.repo, '--color=never'], { cwd, timeout: 60_000 })
  const files = splitDiff(text)
  const chosen = name ? files.find(file => file.name === name)?.text ?? '' : text
  return { text: chosen.slice(0, chunkSize), truncated: chosen.length > chunkSize, files: name ? [] : files.map(file => file.name).slice(0, 300) }
}

function refName(value, label) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || name.startsWith('-') || name.includes('..') || /[\0-\x20~^:?*[\\]/.test(name) || name.endsWith('.lock') || name.endsWith('/')) {
    throw new Error(`Choose a valid ${label}.`)
  }
  return name
}

/** What a new pull request of this branch starts from: its base, commits, and a title and text made from them. */
export async function pullDraft(cwd, branch) {
  const where = await target(cwd, branch)
  if (!where) return { github: false }
  let base = ''
  try {
    base = (await git(cwd, ['symbolic-ref', '--short', `refs/remotes/${where.remote}/HEAD`])).trim().slice(where.remote.length + 1)
  } catch {
    try {
      base = (await json(['repo', 'view', where.repo, '--json', 'defaultBranchRef'], { cwd }))?.defaultBranchRef?.name || ''
    } catch {
      // Left for the person to choose.
    }
  }
  const remoteBranches = (await git(cwd, ['for-each-ref', '--format=%(refname:strip=3)', `refs/remotes/${where.remote}`]))
    .split('\n').filter(name => name && name !== 'HEAD').slice(0, 400)
  let commits = []
  if (base) {
    try {
      commits = (await git(cwd, ['log', '--no-merges', '--format=%s', '-n', '50', `refs/remotes/${where.remote}/${base}..HEAD`]))
        .split('\n').filter(Boolean)
    } catch {
      // The base is not fetched: the title falls back to the branch.
    }
  }
  const title = commits.length === 1 ? commits[0] : branch.replace(/^[\w-]+\//, '').replace(/[-_]+/g, ' ').replace(/^./, letter => letter.toUpperCase())
  const body = commits.length > 1 ? commits.reverse().map(line => '- ' + line).join('\n') : ''
  return { github: true, slug: where.slug, base, bases: remoteBranches, commits: commits.length, title, body, fork: where.fork, pushRemote: where.pushRemote }
}

/** Opens a pull request of `branch`, which must already be on its remote. */
export async function createPull(cwd, { branch, base, title, body = '', draft = false }) {
  const where = await target(cwd, branch)
  if (!where) throw new Error('This repository has no GitHub remote.')
  const heading = typeof title === 'string' ? title.trim() : ''
  if (!heading || heading.length > 256) throw new Error('Enter a title of up to 256 characters.')
  if (typeof body !== 'string' || body.length > 30_000) throw new Error('The description is too long.')
  const head = where.fork ? `${where.pushOwner}:${branch}` : branch
  const output = await gh(['pr', 'create', '-R', where.repo, `--base=${refName(base, 'base branch')}`, `--head=${head}`,
    `--title=${heading}`, '--body-file=-', ...(draft ? ['--draft'] : [])], { cwd, input: body, timeout: 60_000 })
  const url = output.trim().split('\n').filter(line => /^https?:\/\//.test(line)).at(-1) || ''
  return { url, number: Number(/\/pull\/(\d+)/.exec(url)?.[1]) || 0, slug: where.slug }
}

export async function editBody(cwd, id, body) {
  const where = await target(cwd)
  if (!where) throw new Error('This repository has no GitHub remote.')
  if (typeof body !== 'string' || body.length > 40_000) throw new Error('The description is too long.')
  await gh(['pr', 'edit', number(id), '-R', where.repo, '--body-file=-'], { cwd, input: body })
}

/**
 * Merges a pull request if its head is still the commit the person saw. The remote branch is
 * deleted through the API, so no local branch or worktree is touched.
 */
export async function mergePull(cwd, id, { method, head, deleteBranch = false }) {
  const where = await target(cwd)
  if (!where) throw new Error('This repository has no GitHub remote.')
  if (!['merge', 'squash', 'rebase'].includes(method)) throw new Error('Choose how to merge.')
  if (typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head)) throw new Error('The pull request changed. Reopen it.')
  await gh(['pr', 'merge', number(id), '-R', where.repo, '--' + method, `--match-head-commit=${head}`], { cwd, timeout: 60_000 })
  let deleted = false
  if (deleteBranch) {
    const pull = await json(['pr', 'view', number(id), '-R', where.repo, '--json', 'headRefName,isCrossRepository,state'], { cwd })
    if (pull.state === 'MERGED' && !pull.isCrossRepository) {
      await gh(['api', '--method', 'DELETE', `repos/${where.slug}/git/refs/heads/${encodeURIComponent(pull.headRefName).replace(/%2F/g, '/')}`], { cwd })
      deleted = true
    }
  }
  return { merged: true, deleted }
}

/**
 * Fetches the head of a pull request into the local branch `pr/<number>`, which a worktree can then
 * check out. Works for pull requests from forks too, since GitHub keeps every head under `refs/pull`.
 */
export async function fetchPull(cwd, id, checkedOut = []) {
  const where = await target(cwd)
  if (!where) throw new Error('This repository has no GitHub remote.')
  const branch = 'pr/' + number(id)
  const place = checkedOut.find(item => item.name === branch)?.worktree
  if (place) throw Object.assign(new Error(`${branch} is already checked out at ${place}.`), { worktree: place })
  await git(cwd, ['fetch', '--no-tags', '--no-recurse-submodules', '--', where.remote, `+refs/pull/${number(id)}/head:refs/heads/${branch}`], { timeout: 120_000 })
  return { branch, slug: where.slug }
}
