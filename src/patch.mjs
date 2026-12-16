export function patchLines(text, untracked = false, limit = 1800) {
  const records = text.split('\n')
  if (records.at(-1) === '') records.pop()
  const rows = []
  let oldNumber = 0
  let newNumber = 1
  let inHunk = untracked
  let combined = 0
  for (const [index, line] of records.slice(0, limit).entries()) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (header) {
      oldNumber = Number(header[1])
      newNumber = Number(header[2])
      inHunk = true
      combined = 0
      rows.push({ index, tone: 'hunk', text: line })
      continue
    }
    if (line.startsWith('diff --')) {
      inHunk = false
      combined = 0
    }
    const combinedHeader = /^(@{3,}) /u.exec(line)
    if (combinedHeader) {
      combined = combinedHeader[1].length - 1
      rows.push({ index, tone: 'hunk', text: line })
    } else if (combined) {
      const prefix = line.slice(0, combined)
      const tone = prefix.includes('+') ? 'add' : prefix.includes('-') ? 'delete' : 'context'
      rows.push({ index, tone, text: line })
    } else if (!inHunk) {
      rows.push({ index, tone: 'meta', text: line })
    } else if (line.startsWith('+')) {
      rows.push({ index, tone: 'add', newNumber: newNumber++, text: line })
    } else if (line.startsWith('-')) {
      rows.push({ index, tone: 'delete', oldNumber: oldNumber++, text: line })
    } else if (line.startsWith(' ')) {
      rows.push({ index, tone: 'context', oldNumber: oldNumber++, newNumber: newNumber++, text: line })
    } else {
      rows.push({ index, tone: 'meta', text: line })
    }
  }
  return { rows, truncated: records.length > limit }
}

export function sideBySideRows(rows) {
  const paired = []
  for (let index = 0; index < rows.length;) {
    const line = rows[index]
    if (line.tone === 'context') {
      paired.push({ old: line, fresh: line })
      index++
    } else if (line.tone === 'add' || line.tone === 'delete') {
      const old = []
      const fresh = []
      while (rows[index]?.tone === 'add' || rows[index]?.tone === 'delete') {
        const changed = rows[index++]
        if (changed.tone === 'add') fresh.push(changed)
        else old.push(changed)
      }
      for (let row = 0; row < Math.max(old.length, fresh.length); row++) {
        paired.push({ old: old[row] || null, fresh: fresh[row] || null })
      }
    } else {
      paired.push({ header: line })
      index++
    }
  }
  return paired
}
