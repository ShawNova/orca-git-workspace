// DOM helpers shared by the panel, the merge editor and the Git editor view.
export const byId = id => document.getElementById(id)
export const errorText = error => error?.message || String(error)

export function make(tag, cls = '', value = '') {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (value !== '') node.textContent = value
  return node
}

export function button(label, click, options = {}) {
  const node = make('button', options.cls, label)
  node.type = 'button'
  if (options.title) {
    node.title = options.title
    node.setAttribute('aria-label', options.title)
  }
  node.disabled = Boolean(options.disabled)
  node.addEventListener('click', click)
  return node
}

/**
 * Shows an element's `title` beside it once the pointer has rested there for `delay` ms. The
 * browser's own tooltip cannot be timed, so the title moves to `data-tip` when first met.
 */
export function hoverTips(delay = 2000) {
  const tip = make('div', 'tip')
  tip.setAttribute('role', 'tooltip')
  tip.hidden = true
  let timer
  let target = null
  function adopt(node) {
    for (let item = node; item instanceof Element && item !== document.body; item = item.parentElement) {
      if (item.title) {
        item.dataset.tip = item.title
        if (!item.getAttribute('aria-label') && !item.textContent.trim()) item.setAttribute('aria-label', item.title)
        item.removeAttribute('title')
      }
      if (item.dataset.tip) return item
    }
    return null
  }
  function hide() {
    clearTimeout(timer)
    tip.hidden = true
    target = null
  }
  function show(item) {
    if (!item.isConnected) return
    tip.textContent = item.dataset.tip
    // A modal dialog covers everything outside it, so the tip joins the dialog it describes.
    ;(item.closest('dialog') || document.body).append(tip)
    tip.hidden = false
    const box = item.getBoundingClientRect()
    const size = tip.getBoundingClientRect()
    const left = Math.max(4, Math.min(box.left + box.width / 2 - size.width / 2, window.innerWidth - size.width - 4))
    const below = box.bottom + 6 + size.height <= window.innerHeight
    tip.style.left = left + 'px'
    tip.style.top = (below ? box.bottom + 6 : Math.max(4, box.top - size.height - 6)) + 'px'
  }
  function rest(node) {
    const item = adopt(node)
    if (item === target) return
    hide()
    if (!item) return
    target = item
    timer = setTimeout(() => show(item), delay)
  }
  document.addEventListener('mouseover', event => rest(event.target))
  document.addEventListener('focusin', event => { if (event.target.matches?.(':focus-visible')) rest(event.target) })
  for (const name of ['mousedown', 'keydown', 'wheel', 'scroll', 'focusout']) document.addEventListener(name, hide, true)
  document.documentElement.addEventListener('mouseleave', hide)
}

/** Sends text of any size to the worker in parts and returns the id an action then names. */
export async function upload(request, text, size = 40_000) {
  const id = Math.random().toString(36).slice(2) + Date.now().toString(36)
  // Never split a surrogate pair across two parts.
  const parts = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + size)
    const code = text.charCodeAt(end - 1)
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end--
    parts.push(text.slice(start, end))
    start = end
  }
  if (!parts.length) parts.push('')
  for (const [seq, part] of parts.entries()) {
    await request('upload.put', { id, seq, text: part, last: seq === parts.length - 1 })
  }
  return id
}
