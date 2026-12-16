// Decides whether a shell command an agent is about to run contains a Git action the person
// asked to keep for themselves. Pure: the worker supplies the rules and the checked-out branch.

export const defaultRules = Object.freeze({
  enabled: true,
  forcePush: true,
  hardReset: true,
  clean: true,
  deleteBranch: false,
  protect: false,
  branches: 'main, master'
})

export function normalizeRules(value) {
  const rules = { ...defaultRules }
  if (!value || typeof value !== 'object') return rules
  for (const key of ['enabled', 'forcePush', 'hardReset', 'clean', 'deleteBranch', 'protect']) {
    if (typeof value[key] === 'boolean') rules[key] = value[key]
  }
  if (typeof value.branches === 'string') rules.branches = value.branches.slice(0, 400)
  return rules
}

/** Whether `branch` matches one of the comma-separated names; `*` stands for any characters. */
export function protects(rules, branch) {
  if (!branch) return false
  return rules.branches.split(',').map(name => name.trim()).filter(Boolean).some(name =>
    new RegExp('^' + name.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(branch))
}

/** Splits a command line into simple commands of words. Quotes group; nothing is expanded. */
export function shellCommands(text) {
  const commands = []
  let words = []
  let word = ''
  let started = false
  let quote = ''
  const endWord = () => {
    if (started) words.push(word)
    word = ''
    started = false
  }
  const endCommand = () => {
    endWord()
    if (words.length) commands.push(words)
    words = []
  }
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote === "'") {
      if (char === "'") quote = ''
      else word += char
    } else if (quote === '"') {
      if (char === '"') quote = ''
      else if (char === '\\' && '"\\$`'.includes(text[index + 1])) word += text[++index]
      else word += char
    } else if (char === "'" || char === '"') {
      quote = char
      started = true
    } else if (char === '\\' && index + 1 < text.length) {
      if (text[index + 1] !== '\n') word += text[index + 1]
      started = true
      index++
    } else if (/\s/.test(char)) {
      if (char === '\n') endCommand()
      else endWord()
    } else if (';&|(){}`'.includes(char)) {
      endCommand()
    } else if (char === '$' && text[index + 1] === '(') {
      endCommand()
      index++
    } else {
      word += char
      started = true
    }
  }
  endCommand()
  return commands
}

const wrappers = new Set(['sudo', 'command', 'env', 'time', 'nohup', 'exec', 'builtin', 'noglob'])
const shells = new Set(['sh', 'bash', 'zsh', 'dash', 'fish'])
const valued = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'])
const base = word => word.slice(word.lastIndexOf('/') + 1)

/** The Git invocations in a command line: subcommand, its arguments, and the directory hints before it. */
export function gitCalls(text, depth = 0) {
  const calls = []
  let cd = ''
  for (const command of shellCommands(String(text))) {
    let at = 0
    while (at < command.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command[at]) || wrappers.has(base(command[at])))) at++
    const name = base(command[at] || '')
    if (name === 'cd' && command[at + 1]) {
      cd = command[at + 1]
    } else if (shells.has(name) && depth < 3) {
      const flag = command.findIndex((word, index) => index > at && /^-[a-z]*c$/.test(word))
      if (flag !== -1 && command[flag + 1]) calls.push(...gitCalls(command[flag + 1], depth + 1).map(call => ({ ...call, cd: call.cd || cd })))
    } else if (name === 'eval' && depth < 3) {
      calls.push(...gitCalls(command.slice(at + 1).join(' '), depth + 1).map(call => ({ ...call, cd: call.cd || cd })))
    } else if (name === 'git') {
      const dirs = []
      at++
      while (at < command.length && command[at].startsWith('-')) {
        if (command[at] === '-C' && command[at + 1]) dirs.push(command[at + 1])
        at += valued.has(command[at]) ? 2 : 1
      }
      if (at < command.length) calls.push({ sub: command[at], args: command.slice(at + 1), dirs, cd })
    }
  }
  return calls
}

const short = (arg, letter) => new RegExp(`^-[A-Za-z]*${letter}[A-Za-z]*$`).test(arg)
const pushValued = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec'])

/**
 * What the rules say about one command line: `deny` names the first rule broken outright;
 * `checks` are actions that break the protected-branch rule only on some branches, each with the
 * branches it names (`names`) or a flag to look up the checked-out one (`current`).
 */
export function review(command, rules) {
  const result = { deny: '', checks: [] }
  if (!rules?.enabled) return result
  for (const call of gitCalls(command)) {
    const { sub, args } = call
    const options = args.slice(0, args.includes('--') ? args.indexOf('--') : args.length)
    if (sub === 'push') {
      const forced = options.some(arg => arg === '--force' || arg === '--mirror' || short(arg, 'f'))
      const positional = []
      for (let index = 0; index < args.length; index++) {
        if (args[index] === '--') {
          positional.push(...args.slice(index + 1))
          break
        }
        if (pushValued.has(args[index])) index++
        else if (!args[index].startsWith('-')) positional.push(args[index])
      }
      const refspecs = positional.slice(1)
      if (rules.forcePush && (forced || refspecs.some(spec => spec.startsWith('+')))) {
        result.deny ||= 'force push (git push --force) is reserved for the person'
      }
      if (rules.protect) {
        const names = refspecs.map(spec => spec.replace(/^\+/, '')).map(spec => (spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec))
          .map(name => name.replace(/^refs\/heads\//, '')).filter(name => name && name !== 'HEAD')
        const implicit = !refspecs.length || refspecs.some(spec => /^\+?(HEAD|@)$/.test(spec))
        if (!options.some(arg => arg === '--tags' && !refspecs.length)) result.checks.push({ action: 'push to', names, current: implicit, call })
      }
    } else if (sub === 'reset') {
      if (rules.hardReset && options.includes('--hard')) result.deny ||= 'git reset --hard discards uncommitted work and is reserved for the person'
    } else if (sub === 'clean') {
      const dry = options.some(arg => arg === '--dry-run' || short(arg, 'n'))
      if (rules.clean && !dry && options.some(arg => arg === '--force' || short(arg, 'f'))) {
        result.deny ||= 'git clean --force deletes untracked files and is reserved for the person'
      }
    } else if (sub === 'branch') {
      const remove = options.some(arg => arg === '--delete' || short(arg, 'd') || short(arg, 'D'))
      if (rules.deleteBranch && (options.some(arg => short(arg, 'D')) || (remove && options.includes('--force')))) {
        result.deny ||= 'force-deleting a branch (git branch -D) is reserved for the person'
      }
    } else if (sub === 'commit' && rules.protect) {
      if (!options.includes('--dry-run')) result.checks.push({ action: 'commit on', names: [], current: true, call })
    }
  }
  return result
}

export function denial(reason) {
  return `Blocked by the Git Workspace guardrail: ${reason}. Do not work around it. Tell the person what you wanted to run; they can run it themselves or change the rule under Git Workspace → ⋯ → Agent Guardrails.`
}
