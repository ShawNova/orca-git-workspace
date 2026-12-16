import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdir, realpath, stat, readFile, lstat, readlink, mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { markerSize, parseMergeOutput } from './conflict.mjs'
import { patchLines } from './patch.mjs'

const exec = promisify(execFile)
const ignore = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage', 'Library'])
const repoLimit = 200
const fileLimit = 150
const chunkSize = 48_000

export async function git(cwd, args, { timeout = 25_000, env: extra = {}, input, okExit } = {}) {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) delete env[key]
  try {
    const command = exec('git', ['--no-pager', '-c', 'color.ui=false', ...args], {
      cwd, env: { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', ...extra },
      maxBuffer: 16 * 1024 * 1024, timeout, windowsHide: true
    })
    if (input !== undefined) {
      command.child.stdin.on('error', () => {})
      command.child.stdin.end(input)
    }
    return (await command).stdout
  } catch (error) {
    if (error.killed) throw new Error('Git timed out. Refresh to check the current state.')
    // Some commands report a count through their exit status, as `git merge-file` does.
    if (okExit && typeof error.code === 'number' && okExit(error.code)) return error.stdout
    if (error.code === 'ENOENT') throw new Error('Git is unavailable. Check that Git is installed on the Orca host.')
    throw new Error(error.stderr?.trim() || error.stdout?.trim() || error.message)
  }
}

async function rev(cwd, ...args) {
  try {
    return (await git(cwd, ['rev-parse', ...args])).replace(/\r?\n$/, '')
  } catch (error) {
    if (/not a git repository|Needed a single revision|unknown revision|ambiguous argument|no upstream configured|HEAD does not point/i.test(error.message)) return ''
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

function parseNumstat(output) {
  const records = output.split('\0')
  const stats = new Map()
  for (let index = 0; index < records.length && records[index]; index++) {
    const record = records[index]
    const first = record.indexOf('\t')
    const second = record.indexOf('\t', first + 1)
    if (first < 0 || second < 0) continue
    const added = record.slice(0, first)
    const deleted = record.slice(first + 1, second)
    const name = record.slice(second + 1)
    const rename = name === ''
    const file = rename ? records[index + 2] : name
    if (rename) index += 2
    if (!file) continue
    stats.set(file, added === '-' || deleted === '-'
      ? { binary: true }
      : { added: Number(added), deleted: Number(deleted) })
  }
  return stats
}

export async function withLineStats(cwd, files) {
  const definitions = [
    { args: ['--cached'], files: files.filter(file => file.staged) },
    { args: [], files: files.filter(file => file.unstaged && file.xy !== '??') }
  ]
  const stats = await Promise.all(definitions.map(async group => {
    if (!group.files.length) return new Map()
    const paths = [...new Set(group.files.flatMap(file => file.previous ? [file.previous, file.name] : [file.name]))]
    try {
      const output = await git(cwd, ['--literal-pathspecs', 'diff', '--numstat', '-z', '--no-ext-diff',
        '--no-textconv', '--find-renames', ...group.args, '--', ...paths])
      return parseNumstat(output)
    } catch {
      // Line counts are supplementary. The status and Git actions remain available.
      return new Map()
    }
  }))
  return files.map(file => ({ ...file, stagedLines: stats[0].get(file.name) ?? null,
    workingLines: stats[1].get(file.name) ?? null }))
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

export async function conflictVersions(cwd, name) {
  filePath(cwd, name)
  const output = await git(cwd, ['--literal-pathspecs', 'ls-files', '--unmerged', '-z', '--', name])
  const stages = new Map()
  for (const entry of output.split('\0').filter(Boolean)) {
    const record = /^(\d+) ([a-f0-9]+) ([123])\t/u.exec(entry)
    if (record) stages.set(Number(record[3]), { oid: record[2], mode: record[1] })
  }
  if (!stages.size) throw new Error('This file no longer has an unresolved merge conflict.')
  const versions = await Promise.all([1, 2, 3].map(async stage => {
    const entry = stages.get(stage)
    if (!entry) return null
    if (!['100644', '100755'].includes(entry.mode)) return { ...entry, text: '', binary: true }
    const bytes = Number((await git(cwd, ['cat-file', '-s', entry.oid])).trim())
    if (bytes > 512_000) return { ...entry, text: '', truncated: true }
    const text = await git(cwd, ['cat-file', 'blob', entry.oid])
    return text.includes('\0') ? { ...entry, text: '', binary: true } : { ...entry, ...clip(text) }
  }))
  const working = await git(cwd, ['--literal-pathspecs', 'diff', '--cc', '--no-ext-diff', '--no-textconv', '--', name])
  const key = patchID(JSON.stringify([...stages]) + '\0' + working)
  return { key, base: versions[0], ours: versions[1], theirs: versions[2] }
}

export async function acceptConflictSide(cwd, file, key, side) {
  if (!['ours', 'theirs', 'delete'].includes(side)) throw new Error('Choose the current or incoming version.')
  const options = await conflictVersions(cwd, file)
  if (options.key !== key) throw new Error('The conflict changed. Reopen it and choose again.')
  if (side === 'delete') {
    await git(cwd, ['--literal-pathspecs', 'rm', '--quiet', '--force', '--', file])
    return
  }
  if (!options[side]) throw new Error('The conflict changed or that version is absent.')
  await git(cwd, ['--literal-pathspecs', 'checkout', '--' + side, '--', file])
  await git(cwd, ['--literal-pathspecs', 'add', '--', file])
}

const mergeLimit = 300_000

async function stageText(cwd, entry) {
  if (!entry) return ''
  if (entry.binary || !['100644', '100755'].includes(entry.mode)) throw new Error('The merge editor supports regular text files.')
  const bytes = Number((await git(cwd, ['cat-file', '-s', entry.oid])).trim())
  if (bytes > mergeLimit) throw new Error('This file is too large for the merge editor. Resolve it in the editor and stage it.')
  const text = await git(cwd, ['cat-file', 'blob', entry.oid])
  if (text.includes('\0') || text.includes('\uFFFD')) throw new Error('The merge editor supports UTF-8 text files.')
  return text
}

async function incomingLabel(cwd) {
  for (const [ref, label] of [['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['REBASE_HEAD', 'rebase']]) {
    const oid = await rev(cwd, '--verify', ref + '^{commit}')
    if (!oid) continue
    let name = ''
    try {
      name = (await git(cwd, ['name-rev', '--name-only', '--no-undefined', '--refs=refs/heads/*', '--refs=refs/remotes/*', oid])).trim()
    } catch {
      // A commit that no branch reaches is named by its id.
    }
    return `${name && !/[~^]/.test(name) ? name : oid.slice(0, 8)} · ${label}`
  }
  return ''
}

/** The three merge stages of a conflicted file as Git's own three-way merge splits them. */
export async function mergeDocument(cwd, name) {
  const versions = await conflictVersions(cwd, name)
  if (!versions.ours || !versions.theirs) {
    return { key: versions.key, name, deleted: versions.ours ? 'theirs' : 'ours', chunks: [], conflicts: 0 }
  }
  const [base, ours, theirs] = await Promise.all(['base', 'ours', 'theirs'].map(side => stageText(cwd, versions[side])))
  const size = markerSize(base, ours, theirs)
  const directory = await mkdtemp(path.join(os.tmpdir(), 'git-workspace-merge-'))
  try {
    const files = { ours, base, theirs }
    for (const [side, text] of Object.entries(files)) await writeFile(path.join(directory, side), text)
    const merged = await git(directory, ['merge-file', '-p', '--diff3', '--marker-size=' + size,
      '-L', 'ours', '-L', 'base', '-L', 'theirs', 'ours', 'base', 'theirs'], { okExit: code => code > 0 && code < 128 })
    const chunks = parseMergeOutput(merged, size)
    const head = await status(cwd)
    return {
      key: versions.key, name, chunks, conflicts: chunks.filter(chunk => chunk.type === 'conflict').length,
      hasBase: Boolean(versions.base), executable: versions.ours.mode === '100755',
      labels: { ours: head.branch || head.oid.slice(0, 8), theirs: await incomingLabel(cwd) }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** A working-tree path that neither leaves the repository nor passes through a symbolic link. */
async function writablePath(cwd, name) {
  const absolute = filePath(cwd, name)
  let directory = path.dirname(absolute)
  await mkdir(directory, { recursive: true })
  directory = await realpath(directory)
  const relative = path.relative(cwd, directory)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('File is outside the repository.')
  const target = path.join(directory, path.basename(absolute))
  try {
    if (!(await lstat(target)).isFile()) throw new Error('Only regular files can be written.')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return target
}

/** Writes the resolved text over the conflicted working file and stages it. */
export async function completeMerge(cwd, name, key, text) {
  if (typeof text !== 'string' || text.length > 4 * mergeLimit) throw new Error('The merge result is too large.')
  const versions = await conflictVersions(cwd, name)
  if (versions.key !== key) throw new Error('The conflict changed while you were resolving it. Reopen the merge editor.')
  await writeFile(await writablePath(cwd, name), text)
  await git(cwd, ['--literal-pathspecs', 'add', '--', name])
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
    const lines = data.toString('utf8').split('\n')
    if (lines.at(-1) === '') lines.pop()
    return clip(lines.map(line => '+' + line).join('\n'))
  }
  if (previous) filePath(cwd, previous)
  const paths = previous && mode === 'staged' ? [previous, name] : [name]
  const diff = clip(await git(cwd, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv',
    '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--output-indicator-new=+',
    '--output-indicator-old=-', '--output-indicator-context= ',
    ...(mode === 'staged' ? ['--cached'] : []), '--', ...paths]))
  return { ...diff, patchID: !diff.truncated && !previous && /^@@ /m.test(diff.text) ? patchID(diff.text) : null }
}

function patchID(text) {
  return createHash('sha256').update(text).digest('hex')
}

export async function applyPartialDiff(cwd, file, staged, expected, first, last) {
  const flag = file?.xy?.[staged ? 0 : 1]
  if (flag !== 'M' || file.conflict || file.previous) {
    throw new Error('Partial staging is available for modified text files.')
  }
  const diff = await fileDiff(cwd, staged ? 'staged' : 'working', file.name)
  if (!diff.patchID || diff.patchID !== expected) throw new Error('The diff changed. Reopen it before staging lines.')
  const lines = diff.text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first || last >= lines.length) {
    throw new Error('Choose a valid patch range.')
  }
  const hunkStart = lines.findIndex(line => line.startsWith('@@ '))
  const patch = lines.slice(0, hunkStart)
  for (let start = hunkStart; start < lines.length;) {
    let end = start + 1
    while (end < lines.length && !lines[end].startsWith('@@ ')) end++
    const edits = []
    let chosen = false
    let keptPrevious = false
    for (let index = start + 1; index < end; index++) {
      const line = lines[index]
      const prefix = line[0]
      const change = prefix === '+' || prefix === '-'
      const take = change && index >= first && index <= last
      if (prefix === '\\') {
        if (keptPrevious) edits.push(line)
        continue
      }
      keptPrevious = take || prefix === ' ' || prefix === (staged ? '+' : '-')
      if (take || prefix === ' ') edits.push(line)
      else if (keptPrevious) edits.push(' ' + line.slice(1))
      chosen ||= take
    }
    if (chosen) patch.push(lines[start], ...edits)
    start = end
  }
  if (patch.length === hunkStart) throw new Error('Select at least one changed line.')
  await git(cwd, ['apply', '--cached', '--recount', '--unidiff-zero', '--whitespace=nowarn',
    ...(staged ? ['--reverse'] : []), '-'], { input: patch.join('\n') + '\n' })
}

const logFormat = '%H%x00%P%x00%an%x00%at%x00%s%x00'

export async function history(cwd, ref, limit) {
  const head = ['all', 'HEAD', 'compare'].includes(ref) ? await rev(cwd, '--verify', 'HEAD') : ''
  const upstreamOID = ref === 'compare' && head ? await rev(cwd, '--verify', '@{upstream}^{commit}') : ''
  const args = ref === 'all' ? ['--branches', '--remotes', '--tags', ...(head ? [head] : [])]
    : ref === 'compare' ? [...new Set([head, upstreamOID].filter(Boolean))]
    : ref === 'HEAD' ? (head ? [head] : []) : [ref]
  if (!args.length) return { commits: [], more: false, upstreamOID: '' }
  const output = await git(cwd, ['log', '--topo-order', '--no-show-signature', '-z', `--max-count=${limit + 1}`, `--format=${logFormat}`, ...args, '--'])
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
  return { commits: commits.slice(0, limit), more: commits.length > limit, upstreamOID }
}

function validOID(oid) {
  if (typeof oid !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error('Invalid commit.')
  return oid
}

export async function commitDetails(cwd, oid, file) {
  validOID(oid)
  if (file) filePath(cwd, file)
  const common = ['--literal-pathspecs', 'show', '--first-parent', '--no-ext-diff', '--no-textconv']
  const paths = file ? [file] : []
  const [output, files] = await Promise.all([
    git(cwd, [...common, '--find-renames', '--format=fuller', '--stat', '--patch', oid, '--', ...paths]),
    file ? '' : git(cwd, [...common, '--format=', '--name-only', '-z', oid, '--'])
  ])
  return { ...clip(output), files: files.split('\0').filter(Boolean).slice(0, 150) }
}

export async function fileHistory(cwd, file) {
  filePath(cwd, file)
  const output = await git(cwd, ['--literal-pathspecs', 'log', '--follow', '--no-show-signature',
    '--max-count=40', '-z', '--format=%H%x00%an%x00%at%x00%s', '--', file])
  const parts = output.split('\0')
  const commits = []
  for (let index = 0; index + 3 < parts.length; index += 4) {
    const [oid, author, seconds, subject] = parts.slice(index, index + 4)
    commits.push({ oid, author, time: Number(seconds) * 1000, subject })
  }
  return commits
}

export async function fileBlame(cwd, file) {
  filePath(cwd, file)
  return clip(await git(cwd, ['blame', '--date=short', '-L', '1,300', '--', file]))
}

export async function stashes(cwd) {
  const output = await git(cwd, ['stash', 'list', '-z', '--format=%gd%x00%H%x00%gs', '--max-count=100'])
  const records = output.split('\0')
  const list = []
  for (let index = 0; index + 2 < records.length && records[index]; index += 3) {
    const [ref, oid, subject] = records.slice(index, index + 3)
    list.push({ ref, oid, subject })
  }
  return list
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
  const network = { timeout: 25_000 }
  if (action === 'fetchAll') {
    const names = (await git(cwd, ['remote'])).split('\n').filter(Boolean)
    if (!names.length) return skip('No remote is configured.')
    await git(cwd, ['fetch', '--all', '--prune', '--no-recurse-submodules'], { timeout: 60_000 })
    return { outcome: 'success', message: `Fetched ${names.join(', ')} and pruned deleted remote branches.` }
  }
  if (!start.branch || !start.oid) return skip('Check out a branch with a commit first.')
  if (start.branch !== expectedBranch) return skip('The checked-out branch changed. Refresh and try again.')
  if (start.conflicts || await operation(cwd)) return skip('Finish the Git operation or resolve conflicts first.')
  const [upstream, remote, remoteRef] = (await tracking(cwd, start.branch)) || []
  if (!upstream || !remote || remote === '.' || !remoteRef?.startsWith('refs/heads/') ||
      !upstream.startsWith('refs/remotes/')) {
    return skip('Configure a remote upstream for this branch.')
  }
  await git(cwd, ['fetch', '--no-tags', '--no-recurse-submodules', '--refmap=', '--', remote, '+' + remoteRef + ':' + upstream], network)
  if (action === 'fetch') return { outcome: 'success', message: `Fetched ${remote}.` }
  const current = await status(cwd)
  if (current.branch !== start.branch || current.oid !== start.oid ||
      (await tracking(cwd, current.branch))?.join('\0') !== [upstream, remote, remoteRef].join('\0')) {
    return skip('HEAD or the upstream changed during fetch. Refresh and try again.')
  }
  if ((current.changed && !['push', 'forcePush'].includes(action)) || await operation(cwd)) return skip('Commit or stash changes before integrating upstream changes.')
  const upstreamOID = await rev(cwd, '--verify', upstream + '^{commit}')
  if (!upstreamOID) return skip(`Upstream ${current.upstream || upstream} no longer exists.`)
  const [ahead, behind] = (await git(cwd, ['rev-list', '--left-right', '--count', current.oid + '...' + upstreamOID]))
    .trim().split(/\s+/).map(Number)
  if (behind && action === 'push') return skip('Pull or integrate upstream commits before pushing.')
  if (action === 'forcePush') {
    if (!behind) return skip('Nothing to overwrite upstream. Use Push.')
    // The lease is the upstream commit just fetched: a push by someone else since then is refused.
    await git(cwd, ['-c', 'push.followTags=false', 'push', '--recurse-submodules=no',
      `--force-with-lease=${remoteRef}:${upstreamOID}`, '--', remote, current.oid + ':' + remoteRef], network)
    return { outcome: 'success', message: `Force-pushed to ${current.upstream}, replacing ${behind} upstream ${behind === 1 ? 'commit' : 'commits'}.` }
  }
  const pulling = ['pull', 'pullRebase', 'pullMerge'].includes(action)
  if (ahead && behind) {
    if (action !== 'pullRebase' && action !== 'pullMerge') {
      return skip('Branches diverged. Use Pull (Rebase) or Pull (Merge) on this repository.')
    }
    const rebase = action === 'pullRebase'
    try {
      await git(cwd, rebase ? ['rebase', upstreamOID] : ['merge', '--no-edit', upstreamOID], { env: { GIT_EDITOR: 'true' } })
    } catch (error) {
      if (!await operation(cwd)) throw error
      return { outcome: 'error', message: `Conflicts while ${rebase ? 'rebasing onto' : 'merging'} ${current.upstream}. Resolve them in Changes, then continue or abort the operation.` }
    }
    return { outcome: 'success', message: rebase ? `Rebased ↑${ahead} onto ${current.upstream}.` : `Merged ↓${behind} from ${current.upstream}.` }
  }
  if (behind) {
    await git(cwd, ['merge', '--ff-only', upstreamOID])
    return { outcome: 'success', message: `Fast-forwarded ↓${behind} from ${current.upstream}.` }
  }
  if (ahead && !pulling) {
    await git(cwd, ['-c', 'push.followTags=false', 'push', '--recurse-submodules=no', '--', remote, current.oid + ':' + remoteRef], network)
    return { outcome: 'success', message: `Pushed ↑${ahead} to ${current.upstream}.` }
  }
  if (ahead) return { outcome: 'success', message: 'No incoming commits. Outgoing commits are still local.' }
  return { outcome: 'success', message: `Up to date with ${current.upstream}.` }
}

/** Local branches, remote-tracking branches and tags, for the branch picker. */
export async function references(cwd) {
  const [local, output] = await Promise.all([
    branches(cwd),
    git(cwd, ['for-each-ref', '--sort=refname', '--format=%(refname)', 'refs/remotes', 'refs/tags'])
  ])
  const names = output.trimEnd().split('\n').filter(Boolean)
  return {
    local,
    remote: names.filter(ref => ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD'))
      .map(ref => ref.slice('refs/remotes/'.length)).slice(0, 500),
    tags: names.filter(ref => ref.startsWith('refs/tags/')).map(ref => ref.slice('refs/tags/'.length)).slice(-300)
  }
}

/** Whether a directory is a linked worktree, and the main working tree it belongs to. */
export async function worktreeIdentity(cwd) {
  const [gitDir, commonDir] = (await git(cwd, ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir']))
    .trimEnd().split('\n')
  return { linked: gitDir !== commonDir, commonDir }
}

export async function worktrees(cwd) {
  const output = await git(cwd, ['worktree', 'list', '--porcelain', '-z'])
  const list = []
  let item = null
  for (const field of output.split('\0')) {
    if (!field) {
      item = null
      continue
    }
    const space = field.indexOf(' ')
    const key = space === -1 ? field : field.slice(0, space)
    const value = space === -1 ? '' : field.slice(space + 1)
    if (key === 'worktree') {
      item = { path: value, oid: '', branch: '', detached: false, bare: false, locked: null, prunable: null,
        main: !list.length, current: false }
      list.push(item)
    } else if (!item) continue
    else if (key === 'HEAD') item.oid = value
    else if (key === 'branch') item.branch = value.replace(/^refs\/heads\//, '')
    else if (key === 'detached' || key === 'bare') item[key] = true
    else if (key === 'locked' || key === 'prunable') item[key] = value || true
  }
  const here = await realpath(cwd)
  for (const entry of list) {
    try {
      entry.current = await realpath(entry.path) === here
    } catch {
      // A prunable worktree's directory is gone.
    }
  }
  const main = list.find(entry => entry.main && !entry.bare)
  return { list: list.slice(0, 200), root: main ? main.path + '.worktrees' : path.join(path.dirname(here), path.basename(here) + '.worktrees') }
}

/** Adds a worktree for an existing local branch, a new branch, or a detached commit. */
export async function addWorktree(cwd, { target, branch, base, detach }) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || target.includes('\0')) throw new Error('Enter an absolute folder path for the worktree.')
  const destination = path.resolve(target)
  try {
    if ((await readdir(destination)).length) throw new Error('That folder already exists and is not empty.')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const local = await branches(cwd)
  const args = ['worktree', 'add']
  const start = typeof base === 'string' && base.trim() ? base.trim() : ''
  if (start && (start.startsWith('-') || !await rev(cwd, '--verify', start + '^{commit}'))) throw new Error('The starting point is not a commit.')
  if (detach) args.push('--detach', '--', destination, start || 'HEAD')
  else {
    const name = typeof branch === 'string' ? branch.trim() : ''
    if (!name || name.startsWith('-')) throw new Error('Enter a branch name.')
    await git(cwd, ['check-ref-format', 'refs/heads/' + name])
    const existing = local.find(item => item.name === name)
    if (existing?.worktree) throw new Error(`${name} is already checked out at ${existing.worktree}.`)
    if (existing) args.push('--', destination, name)
    else args.push('-b', name, '--', destination, ...(start ? [start] : []))
  }
  await git(cwd, args, { timeout: 120_000 })
  return { path: await realpath(destination) }
}

export async function changeWorktree(cwd, action, target, { force = false, reason = '' } = {}) {
  if (action === 'prune') {
    await git(cwd, ['worktree', 'prune'])
    return
  }
  const entry = (await worktrees(cwd)).list.find(item => item.path === target)
  if (!entry) throw new Error('That worktree is no longer registered. Refresh the list.')
  if (entry.main) throw new Error('The main working tree cannot be changed here.')
  if (action === 'remove') {
    if (entry.current) throw new Error('Select another working tree of this repository before removing this one.')
    await git(cwd, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', entry.path], { timeout: 120_000 })
  } else if (action === 'lock') {
    const text = typeof reason === 'string' ? reason.trim().slice(0, 200) : ''
    await git(cwd, ['worktree', 'lock', ...(text ? ['--reason', text] : []), '--', entry.path])
  } else if (action === 'unlock') {
    await git(cwd, ['worktree', 'unlock', '--', entry.path])
  } else throw new Error('Unsupported worktree action.')
}

/** Who last changed each line of the working file: a commit table and one index per line. */
export async function blameLines(cwd, file) {
  const absolute = filePath(cwd, file)
  if ((await stat(absolute)).size > 1_500_000) throw new Error('This file is too large to blame here.')
  const output = await git(cwd, ['--literal-pathspecs', 'blame', '--porcelain', '--', file], { timeout: 60_000 })
  const commits = []
  const seen = new Map()
  const lines = []
  let current = null
  for (const line of output.split('\n')) {
    if (line.startsWith('\t')) {
      lines.push(seen.get(current.oid))
      continue
    }
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ \d+/.exec(line)
    if (header) {
      if (!seen.has(header[1])) {
        seen.set(header[1], commits.length)
        commits.push({ oid: header[1], author: '', time: 0, summary: '' })
      }
      current = commits[seen.get(header[1])]
    } else if (!current) continue
    else if (line.startsWith('author ')) current.author = line.slice(7, 107)
    else if (line.startsWith('author-time ')) current.time = Number(line.slice(12)) * 1000
    else if (line.startsWith('summary ')) current.summary = line.slice(8, 208)
  }
  return { commits, lines }
}

async function indexEntry(cwd, name) {
  const output = await git(cwd, ['--literal-pathspecs', 'ls-files', '-s', '-z', '--', name])
  const record = /^(\d+) ([a-f0-9]+) 0\t/u.exec(output.split('\0').find(entry => entry.endsWith('\t' + name)) || '')
  return record ? { mode: record[1], oid: record[2] } : null
}

async function diskOID(cwd, names) {
  const usable = names.filter(name => !name.includes('\n'))
  if (!usable.length) return new Map()
  const output = await git(cwd, ['hash-object', '--no-filters', '--stdin-paths'], { input: usable.join('\n') + '\n' })
  return new Map(output.trimEnd().split('\n').map((oid, index) => [usable[index], oid]))
}

/** Files of this repository whose content on disk is exactly the blob `oid`. */
export async function findByContent(cwd, oid, snapshot) {
  if (!/^[a-f0-9]{40}$/.test(oid)) return []
  const candidates = new Set(snapshot.files.filter(file => file.xy[1] !== 'D').map(file => file.name))
  let index = ''
  try {
    index = await git(cwd, ['ls-files', '-s', '-z'])
  } catch {
    // An index too large to list still leaves the changed files to compare.
  }
  const needle = ' ' + oid + ' '
  for (let at = index.indexOf(needle); at !== -1 && candidates.size < 60; at = index.indexOf(needle, at + 1)) {
    const tab = index.indexOf('\t', at)
    const end = index.indexOf('\0', tab)
    if (tab !== -1 && end !== -1) candidates.add(index.slice(tab + 1, end))
  }
  const found = []
  try {
    for (const [name, value] of await diskOID(cwd, [...candidates])) if (value === oid) found.push(name)
  } catch {
    // A path that vanished since the status fails the whole batch; compare one by one.
    for (const name of candidates) {
      try {
        if ((await diskOID(cwd, [name])).get(name) === oid) found.push(name)
      } catch {
        // Deleted or unreadable.
      }
    }
  }
  return found
}

/** What the Git editor view needs for one file: its status and the text it is compared with. */
export async function fileBaseline(cwd, name, snapshot) {
  filePath(cwd, name)
  const file = snapshot.files.find(item => item.name === name) || null
  const entry = await indexEntry(cwd, name)
  const result = { name, branch: snapshot.branch, oid: snapshot.oid, upstream: snapshot.upstream, file,
    tracked: Boolean(entry) || Boolean(file?.conflict), base: null, baseKind: '', disk: null }
  try {
    result.disk = (await diskOID(cwd, [name])).get(name) || null
  } catch {
    // The file is not on disk.
  }
  if (entry && ['100644', '100755'].includes(entry.mode)) {
    const bytes = Number((await git(cwd, ['cat-file', '-s', entry.oid])).trim())
    if (bytes <= 600_000) {
      const text = await git(cwd, ['cat-file', 'blob', entry.oid])
      if (!text.includes('\0')) {
        result.base = text
        result.baseKind = 'index'
      }
    }
  }
  return result
}

/**
 * Stages the changed lines of the saved file inside one hunk the editor view shows. The hunk is
 * given in file line numbers; Git's own diff supplies the patch, so filters and renames are kept.
 */
export async function stageHunk(cwd, file, oid, hunk) {
  if (!file || file.conflict) throw new Error('This file has no unstaged changes to stage.')
  if (file.xy === '??' || file.xy[1] !== 'M') {
    throw new Error('Stage the whole file: it is new, deleted or renamed.')
  }
  if ((await diskOID(cwd, [file.name])).get(file.name) !== oid) throw new Error('Save the file before staging this change.')
  const ranges = [hunk?.oldStart, hunk?.oldCount, hunk?.newStart, hunk?.newCount]
  if (!ranges.every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Choose a valid change.')
  const diff = await fileDiff(cwd, 'working', file.name)
  if (!diff.patchID) throw new Error('This diff is too large to stage in parts. Stage the whole file.')
  const rows = patchLines(diff.text, false, Infinity).rows.filter(row =>
    (row.tone === 'add' && row.newNumber > hunk.newStart && row.newNumber <= hunk.newStart + hunk.newCount) ||
    (row.tone === 'delete' && row.oldNumber > hunk.oldStart && row.oldNumber <= hunk.oldStart + hunk.oldCount))
  if (!rows.length) throw new Error('That change is no longer in the saved file. Refresh and try again.')
  await applyPartialDiff(cwd, file, false, diff.patchID, rows[0].index, rows.at(-1).index)
}

const hidden = url => url.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/@:]+):[^/@]*@/i, '$1:***@')

/** Configured remotes. Passwords embedded in a URL are not sent to the panel. */
export async function remotes(cwd) {
  const rows = new Map()
  for (const line of (await git(cwd, ['remote', '--verbose'])).split('\n')) {
    const match = /^([^\t]+)\t(.*) \((fetch|push)\)$/.exec(line)
    if (!match) continue
    const row = rows.get(match[1]) || { name: match[1], fetch: '', push: '' }
    row[match[3]] = hidden(match[2])
    rows.set(match[1], row)
  }
  return [...rows.values()]
}

function remoteURL(value) {
  const url = typeof value === 'string' ? value.trim() : ''
  // `ext::` and `fd::` run commands; a leading dash would be read as an option.
  if (!url || url.length > 2000 || url.startsWith('-') || /[\0-\x1f]/.test(url) || /^[a-z0-9+.-]+::/i.test(url)) {
    throw new Error('Enter the URL or path of a Git repository.')
  }
  return url
}

export async function changeRemote(cwd, action, name, url) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][\w.-]{0,99}$/.test(name)) throw new Error('Enter a remote name made of letters, digits, dots, dashes or underscores.')
  const names = (await git(cwd, ['remote'])).split('\n').filter(Boolean)
  if (action === 'add') {
    if (names.includes(name)) throw new Error(`A remote named ${name} already exists.`)
    await git(cwd, ['remote', 'add', '--', name, remoteURL(url)])
  } else if (action === 'remove') {
    if (!names.includes(name)) throw new Error('That remote is unavailable.')
    await git(cwd, ['remote', 'remove', '--', name])
  } else throw new Error('Unsupported remote action.')
}

/** A direct child of `parent` that a new repository can be created in. */
async function newFolder(parent, name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\0-\x1f/\\]/.test(name) ||
      name.startsWith('-') || ['.', '..', '.git'].includes(name.trim())) {
    throw new Error('Enter a folder name without slashes.')
  }
  const target = path.join(await realpath(parent), name.trim())
  try {
    await lstat(target)
  } catch (error) {
    if (error.code === 'ENOENT') return target
    throw error
  }
  throw new Error(`${name.trim()} already exists in this folder.`)
}

export async function initRepository(parent, name) {
  const target = await newFolder(parent, name)
  await git(parent, ['init', '--', target])
  return realpath(target)
}

export function cloneName(url) {
  const last = String(url).trim().replace(/[/\\]+$/, '').split(/[/\\:]/).pop() || ''
  return last.replace(/\.git$/i, '').replace(/\.bundle$/i, '')
}

/** Checks a clone request before the long download starts. */
export async function clonePlan(parent, url, name) {
  const source = remoteURL(url)
  return { source, target: await newFolder(parent, typeof name === 'string' && name.trim() ? name : cloneName(source)) }
}

export async function cloneRepository(parent, { source, target }) {
  await git(parent, ['clone', '--no-recurse-submodules', '--', source, target], { timeout: 900_000 })
  return realpath(target)
}

/** Adds untracked files to the repository's root `.gitignore`, as exact anchored paths. */
export async function ignoreFiles(cwd, names) {
  if (!Array.isArray(names) || !names.length || names.length > 200 ||
      names.some(name => typeof name !== 'string' || /[\n\r\0]/.test(name) || !filePath(cwd, name))) {
    throw new Error('These files cannot be written to .gitignore.')
  }
  const target = await writablePath(cwd, '.gitignore')
  let text = ''
  try {
    text = await readFile(target, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const present = new Set(text.split(/\r?\n/))
  const lines = names.map(name => '/' + name.replace(/[\\*?[\]]/g, '\\$&').replace(/ $/, '\\ '))
    .filter(line => !present.has(line))
  if (!lines.length) return
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  await writeFile(target, text + (text && !/\n$/.test(text) ? eol : '') + lines.join(eol) + eol)
}
