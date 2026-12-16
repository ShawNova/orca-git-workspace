// Fuzzy matching of changed-file paths, as an editor's quick filter does it.

/** Where `term` matches `text`: one unbroken run if there is one, else its letters in order; null when it does not match. */
function positions(text, term) {
  // The last run is preferred: it is nearest the file name.
  const run = text.lastIndexOf(term)
  if (run !== -1) return Array.from(term, (_, index) => run + index)
  // Letters in order, tried from the file name first and then from the start of the path.
  for (const from of new Set([text.lastIndexOf('/') + 1, 0])) {
    const found = []
    let at = from
    for (const letter of term) {
      at = text.indexOf(letter, at)
      if (at === -1) break
      found.push(at++)
    }
    if (found.length === term.length) return found
  }
  return null
}

/**
 * The positions in `text` matched by `query`, sorted, or null when it does not match. Words
 * separated by spaces must all match, in any order; case is ignored.
 */
export function fuzzyMatch(text, query) {
  const hay = text.toLowerCase()
  const marks = new Set()
  for (const term of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const found = positions(hay, term)
    if (!found) return null
    for (const index of found) marks.add(index)
  }
  return [...marks].sort((a, b) => a - b)
}
