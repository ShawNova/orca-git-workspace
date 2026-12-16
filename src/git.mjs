import { execFile } from 'node:child_process'
import { readdir, realpath, stat, readFile, lstat, readlink } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ignore = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage', 'Library'])
const repoLimit = 200
const fileLimit = 150
const chunkSize = 48_000

export async function git(cwd, args, { timeout = 25_000, env: extra = {} } = {}) {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) delete env[key]
  try {
    const { stdout } = await exec('git', ['--no-pager', '-c', 'color.ui=false', ...args], {
      cwd, env: { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', ...extra },
      maxBuffer: 16 * 1024 * 1024, timeout, windowsHide: true
    })
    return stdout
  } catch (error) {
    if (error.killed) throw new Error('Git timed out. Refresh to check the current state.')
    if (error.code === 'ENOENT') throw new Error('Git is unavailable. Check that Git is installed on the Orca host.')
    throw new Error(error.stderr?.trim() || error.message)
  }
}

async function rev(cwd, ...args) {
  try {
    return (await git(cwd, ['rev-parse', ...args])).replace(/\r?\n$/, '')
  } catch (error) {
    if (/not a git repository|Needed a single revision|unknown revision|ambiguous argument/i.test(error.message)) return ''
    throw error
  }
}

export async function parallel(items, limit, run) {
  let next = 0
  const results = new Array(items.length)
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await run(items[index], index)
    }
  }))
  return results
}

export async function discover(root, { depth = 5, directoryLimit = 3500 } = {}) {
  root = await realpath(root)
  if (!(await stat(root)).isDirectory()) throw new Error('Choose a directory.')
  const repos = new Set()
  const warnings = []
  const parent = await rev(root, '--show-toplevel')
  if (parent) repos.add(await realpath(parent))
  let pending = [root]
  let visited = 0
  let limited = false
  for (let level = 0; level <= depth && pending.length; level++) {
    if (visited + pending.length > directoryLimit) limited = true
    const layer = pending.slice(0, directoryLimit - visited)
    visited += layer.length
    pending = []
    for (let start = 0; start < layer.length; start += 64) {
      const dirs = await parallel(layer.slice(start, start + 64), 12, async directory => {
        try {
          return [directory, await readdir(directory, { withFileTypes: true })]
        } catch (error) {
          if (warnings.length < 3) warnings.push(`${directory}: ${error.code || error.message}`)
          return [directory, []]
        }
      })
      for (const [directory, entries] of dirs) {
        if (entries.some(entry => entry.name === '.git')) repos.add(directory)
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.') && !ignore.has(entry.name) &&
            pending.length < directoryLimit + 1 && level < depth) pending.push(path.join(directory, entry.name))
        }
      }
      if (repos.size >= repoLimit) {
        limited = true
        break
      }
    }
    if (visited >= directoryLimit || repos.size >= repoLimit) break
    pending.sort((a, b) => a.localeCompare(b))
  }
  return {
    root, limited, warnings,
    paths: [...repos].slice(0, repoLimit).sort((a, b) => a.localeCompare(b))
  }
}

function fields(record, fixed) {
  const result = []
  let start = 0
  for (let i = 0; i < fixed; i++) {
    const space = record.indexOf(' ', start)
    result.push(record.slice(start, space))
    start = space + 1
  }
  result.push(record.slice(start))
  return result
}

export function parseStatus(output) {
  const status = { branch: '', oid: '', upstream: '', ahead: null, behind: null,
    files: [], staged: 0, unstaged: 0, conflicts: 0, changed: 0 }
  const records = output.split('\0')
  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (record.startsWith('# branch.')) {
      const [key, value] = fields(record, 2).slice(1)
      if (key === 'branch.head') status.branch = value === '(detached)' ? '' : value
      if (key === 'branch.oid') status.oid = value === '(initial)' ? '' : value
      if (key === 'branch.upstream') status.upstream = value
      if (key === 'branch.ab') {
        const [ahead, behind] = value.split(' ')
        status.ahead = Number(ahead.slice(1))
        status.behind = Number(behind.slice(1))
      }
      continue
    }
    const type = record[0]
    const count = { '1': 8, '2': 9, u: 10 }
    if (!Object.hasOwn(count, type) && type !== '?') continue
    const [, xy, name] = type === '?'
      ? ['?', '??', record.slice(2)]
      : [type, record.slice(2, 4), fields(record, count[type]).at(-1)]
    const previous = type === '2' ? records[++i] : null
    const conflict = type === 'u'
    const staged = !conflict && xy[0] !== '.' && xy[0] !== '?'
    const unstaged = !conflict && xy[1] !== '.'
    status.staged += Number(staged)
    status.unstaged += Number(unstaged)
    status.conflicts += Number(conflict)
    status.changed++
    if (status.files.length < fileLimit) status.files.push({ name, previous, xy, staged, unstaged, conflict })
  }
  return status
}

export async function status(cwd) {
  const output = await git(cwd, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'])
  return parseStatus(output)
}

export async function operation(cwd) {
  const dirs = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_START']
  const gitDir = await rev(cwd, '--absolute-git-dir')
  for (const entry of dirs) {
    try {
      await lstat(path.join(gitDir, entry))
      return entry
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return ''
}

export function filePath(cwd, name) {
  if (typeof name !== 'string' || !name || name.includes('\0') || path.isAbsolute(name)) throw new Error('Invalid file path.')
  const absolute = path.resolve(cwd, name)
  const relative = path.relative(cwd, absolute)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('File is outside the repository.')
  }
  return absolute
}

function clip(text) {
  return { text: text.slice(0, chunkSize), truncated: text.length > chunkSize }
}

export async function fileDiff(cwd, mode, name, previous) {
  const absolute = filePath(cwd, name)
  if (mode === 'untracked') {
    const base = await realpath(path.dirname(absolute))
    filePath(cwd, path.relative(cwd, path.join(base, path.basename(absolute))))
    const info = await lstat(absolute)
    if (info.isSymbolicLink()) return clip('+ ' + await readlink(absolute))
    if (!info.isFile()) return clip('Diff preview is available for regular files and symbolic links.')
    if (info.size > 512_000) return clip('This untracked file is too large to preview.')
    const data = await readFile(absolute)
    if (data.includes(0)) return clip('Binary file')
    return clip(data.toString('utf8').split('\n').map(line => '+' + line).join('\n'))
  }
  if (previous) filePath(cwd, previous)
  const paths = previous && mode === 'staged' ? [previous, name] : [name]
  return clip(await git(cwd, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv',
    ...(mode === 'staged' ? ['--cached'] : []), '--', ...paths]))
}

const logFormat = '%H%x00%P%x00%an%x00%at%x00%s%x00'

export async function history(cwd, ref, limit) {
  const args = ref === 'all' ? ['--all'] : [ref]
  if (ref === 'all' && await rev(cwd, '--verify', 'HEAD')) args.push('HEAD')
  if (ref === 'HEAD' && !await rev(cwd, '--verify', 'HEAD')) return { commits: [], more: false }
  const output = await git(cwd, ['log', '--topo-order', '-z', `--max-count=${limit + 1}`, `--format=${logFormat}`, ...args, '--'])
  const refs = await git(cwd, ['for-each-ref', '--format=%(objectname)%00%(*objectname)%00%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])
  const names = new Map()
  for (const line of refs.trimEnd().split('\n').filter(Boolean)) {
    const [object, peeled, name] = line.split('\0')
    if (name.startsWith('refs/remotes/') && name.endsWith('/HEAD')) continue
    const oid = peeled || object
    if (!names.has(oid)) names.set(oid, [])
    names.get(oid).push(name)
  }
  const commits = []
  const records = output.split('\0')
  for (let i = 0; i + 4 < records.length && records[i]; i += 6) {
    const [oid, parents, author, seconds, subject] = records.slice(i, i + 5)
    commits.push({ oid, parents: parents ? parents.split(' ') : [], author: author.slice(0, 100),
      time: Number(seconds) * 1000, subject: subject.slice(0, 300), refs: (names.get(oid) || []).slice(0, 20) })
  }
  return { commits: commits.slice(0, limit), more: commits.length > limit }
}

export async function commitDetails(cwd, oid) {
  if (typeof oid !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error('Invalid commit.')
  return clip(await git(cwd, ['show', '--first-parent', '--find-renames', '--no-ext-diff', '--no-textconv',
    '--format=fuller', '--stat', '--patch', oid, '--']))
}

export async function branches(cwd) {
  const [refs, checkouts] = await Promise.all([
    git(cwd, ['for-each-ref', '--sort=refname', '--format=%(refname)', 'refs/heads']),
    git(cwd, ['worktree', 'list', '--porcelain', '-z'])
  ])
  const locations = new Map()
  let worktree = ''
  for (const field of checkouts.split('\0')) {
    if (field.startsWith('worktree ')) worktree = field.slice(9)
    if (field.startsWith('branch ')) locations.set(field.slice(7), worktree)
  }
  return refs.trimEnd().split('\n').filter(Boolean).map(ref => ({
    name: ref.slice('refs/heads/'.length), worktree: locations.get(ref) || ''
  }))
}

async function tracking(cwd, branch) {
  const output = await git(cwd, ['for-each-ref', '--format=%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)', 'refs/heads'])
  return output.split('\n').map(line => line.split('\0'))
    .find(([ref]) => ref === 'refs/heads/' + branch)?.slice(1)
}

export async function sync(cwd, expectedBranch, action = 'sync') {
  const start = await status(cwd)
  const skip = message => ({ outcome: 'skipped', message })
  if (!start.branch || !start.oid) return skip('Check out a branch with a commit first.')
  if (start.branch !== expectedBranch) return skip('The checked-out branch changed. Refresh and try again.')
  if (start.conflicts || await operation(cwd)) return skip('Finish the Git operation or resolve conflicts first.')
  const [upstream, remote, remoteRef] = (await tracking(cwd, start.branch)) || []
  if (!upstream || !remote || remote === '.' || !remoteRef?.startsWith('refs/heads/') ||
      !upstream.startsWith('refs/remotes/')) {
    return skip('Configure a remote upstream for this branch.')
  }
  const network = { timeout: 25_000 }
  await git(cwd, ['fetch', '--no-tags', '--no-recurse-submodules', '--refmap=', '--', remote, '+' + remoteRef + ':' + upstream], network)
  if (action === 'fetch') return { outcome: 'success', message: `Fetched ${remote}.` }
  const current = await status(cwd)
  if (current.branch !== start.branch || current.oid !== start.oid ||
      (await tracking(cwd, current.branch))?.join('\0') !== [upstream, remote, remoteRef].join('\0')) {
    return skip('HEAD or the upstream changed during fetch. Refresh and try again.')
  }
  if (current.changed || await operation(cwd)) return skip('Commit or stash changes before syncing.')
  const upstreamOID = await rev(cwd, '--verify', upstream + '^{commit}')
  if (!upstreamOID) return skip(`Upstream ${current.upstream || upstream} no longer exists.`)
  const [ahead, behind] = (await git(cwd, ['rev-list', '--left-right', '--count', current.oid + '...' + upstreamOID]))
    .trim().split(/\s+/).map(Number)
  if (ahead && behind) return skip('Branches diverged. Merge or rebase explicitly before syncing.')
  if (behind) {
    await git(cwd, ['merge', '--ff-only', upstreamOID])
    return { outcome: 'success', message: `Fast-forwarded ↓${behind} from ${current.upstream}.` }
  }
  if (ahead) {
    await git(cwd, ['-c', 'push.followTags=false', 'push', '--recurse-submodules=no', '--', remote, current.oid + ':' + remoteRef], network)
    return { outcome: 'success', message: `Pushed ↑${ahead} to ${current.upstream}.` }
  }
  return { outcome: 'success', message: `Up to date with ${current.upstream}.` }
}
