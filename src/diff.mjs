// Line diff shared by the worker, the panel and the Git editor view.

/** Lines keep their terminator, so a missing final newline is a real difference. */
export function linesOf(text) {
  return text ? text.match(/[^\n]*\n|[^\n]+$/g) || [] : []
}

/**
 * Myers diff with zero context. Each hunk replaces `oldCount` lines at `oldStart` (0-based)
 * with `newCount` lines at `newStart`. Very different inputs fall back to one whole-file hunk.
 */
export function diffHunks(a, b, limit = 2000) {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const n = endA - start
  const m = endB - start
  if (!n && !m) return []
  const whole = [{ oldStart: start, oldCount: n, newStart: start, newCount: m }]
  if (!n || !m) return whole

  const max = Math.min(n + m, limit)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace = []
  let found = -1
  search: for (let d = 0; d <= max; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
      let x = down ? v[offset + k + 1] : v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = d
        break search
      }
    }
  }
  if (found === -1) return whole

  const removed = new Uint8Array(n)
  const added = new Uint8Array(m)
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    // trace[d] holds diagonals -d-1..d+1 of the previous round, so k maps to k + d + 1.
    const previous = trace[d]
    const k = x - y
    const down = k === -d || (k !== d && previous[k + d] < previous[k + d + 2])
    const fromK = down ? k + 1 : k - 1
    const fromX = previous[fromK + d + 1]
    const fromY = fromX - fromK
    if (down) added[fromY] = 1
    else removed[fromX] = 1
    x = fromX
    y = fromY
  }

  const hunks = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && !removed[i] && !added[j]) {
      i++
      j++
      continue
    }
    const oldStart = i
    const newStart = j
    while ((i < n && removed[i]) || (j < m && added[j])) {
      if (i < n && removed[i]) i++
      else j++
    }
    if (i === oldStart && j === newStart) break
    hunks.push({ oldStart: start + oldStart, oldCount: i - oldStart, newStart: start + newStart, newCount: j - newStart })
  }
  return hunks
}

export function hunkKind(hunk) {
  return !hunk.oldCount ? 'add' : !hunk.newCount ? 'delete' : 'modify'
}

/** Marks each line of `b` that a diff against `a` adds or changes. */
export function changedLines(a, b) {
  const marks = new Uint8Array(b.length)
  for (const hunk of diffHunks(a, b)) marks.fill(1, hunk.newStart, hunk.newStart + hunk.newCount)
  return marks
}

/** Git's object id for a text blob (SHA-1 repositories), computed without Node or Web Crypto. */
export function blobOID(text) {
  const body = new TextEncoder().encode(text)
  const header = new TextEncoder().encode(`blob ${body.length}\0`)
  const length = header.length + body.length
  const padded = new Uint8Array(((length + 8) >> 6 << 6) + 64)
  padded.set(header)
  padded.set(body, header.length)
  padded[length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000))
  view.setUint32(padded.length - 4, (length << 3) >>> 0)
  const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0])
  const w = new Uint32Array(80)
  for (let block = 0; block < padded.length; block += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(block + t * 4)
    for (let t = 16; t < 80; t++) {
      const value = w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16]
      w[t] = (value << 1) | (value >>> 31)
    }
    let [a, b, c, d, e] = h
    for (let t = 0; t < 80; t++) {
      const f = t < 20 ? (b & c) | (~b & d) : t < 40 ? b ^ c ^ d : t < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d
      const k = t < 20 ? 0x5a827999 : t < 40 ? 0x6ed9eba1 : t < 60 ? 0x8f1bbcdc : 0xca62c1d6
      const next = (((a << 5) | (a >>> 27)) + f + e + k + w[t]) >>> 0
      e = d
      d = c
      c = ((b << 30) | (b >>> 2)) >>> 0
      b = a
      a = next
    }
    h[0] += a
    h[1] += b
    h[2] += c
    h[3] += d
    h[4] += e
  }
  return [...h].map(word => word.toString(16).padStart(8, '0')).join('')
}
