// Renderer-only Find in Page. Searches rendered DOM text, not application data.
// No IPC, API calls, filtering, checkbox changes, or publication operations.

const UI_ATTR = 'data-wifran-find-ui'
const READY_SCOPE = '[data-wifran-find-scope="ready-subset"]'
const ALL_HIGHLIGHTS = 'wifran-find-matches'
const ACTIVE_HIGHLIGHT = 'wifran-find-active'
const EXCLUDED = `[${UI_ATTR}],script,style,noscript,template,textarea,select,[hidden],[inert],[aria-hidden="true"]`

type Chunk = { node: Text; start: number; end: number }
type HighlightLike = { add: (range: Range) => unknown; priority: number }
type HighlightRuntime = {
  Highlight?: new () => HighlightLike
  CSS?: { highlights?: { set: (name: string, value: HighlightLike) => unknown; delete: (name: string) => unknown } }
}

// Join inline text within the same rendered block, so a phrase can span React text nodes.
export function findTextRanges(root: Element, term: string): Range[] {
  const query = term.trim()
  if (!query) return []
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  const pattern = new RegExp(escaped, 'giu')
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const styleCache = new Map<Element, CSSStyleDeclaration>()
  const styleOf = (el: Element): CSSStyleDeclaration => {
    let value = styleCache.get(el)
    if (!value) {
      value = window.getComputedStyle(el)
      styleCache.set(el, value)
    }
    return value
  }
  const visible = (el: Element): boolean => {
    if (el.closest(EXCLUDED) || styleOf(el).visibility !== 'visible') return false
    for (let ancestor: Element | null = el; ancestor; ancestor = ancestor.parentElement) {
      if (styleOf(ancestor).display === 'none' || styleOf(ancestor).contentVisibility === 'hidden') return false
      if (ancestor.tagName === 'DETAILS' && !(ancestor as HTMLDetailsElement).open) {
        const summary = Array.from(ancestor.children).find((child) => child.tagName === 'SUMMARY')
        if (!summary || !summary.contains(el)) return false
      }
      if (ancestor === root) break
    }
    return true
  }
  const blockOf = (el: Element): Element => {
    let block = el
    while (block !== root && block.parentElement) {
      const display = styleOf(block).display
      if (display !== 'inline' && display !== 'contents') break
      block = block.parentElement
    }
    return block
  }
  let currentBlock: Element | null = null
  let text = ''
  let chunks: Chunk[] = []
  const matches: Range[] = []
  const flush = (): void => {
    if (!chunks.length) return
    pattern.lastIndex = 0
    for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) {
      const start = hit.index
      const end = start + hit[0].length
      const first = chunks.find((c) => start >= c.start && start < c.end)
      const last = chunks.find((c) => end > c.start && end <= c.end)
      if (!first || !last) continue
      const range = document.createRange()
      range.setStart(first.node, start - first.start)
      range.setEnd(last.node, end - last.start)
      // Off-screen rows in an overflow list still have layout rectangles.
      // Hidden content (including closed accordions) does not qualify.
      if (Array.from(range.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0)) {
        matches.push(range)
      }
    }
    text = ''
    chunks = []
  }
  for (let item = walker.nextNode(); item; item = walker.nextNode()) {
    const node = item as Text
    const parent = node.parentElement
    if (!parent || !node.data || !visible(parent)) {
      flush()
      currentBlock = null
      continue
    }
    const block = blockOf(parent)
    if (block !== currentBlock) {
      flush()
      currentBlock = block
    }
    const start = text.length
    text += node.data
    chunks.push({ node, start, end: text.length })
  }
  flush()
  return matches
}

function firstRect(range: Range): DOMRect | undefined {
  return Array.from(range.getClientRects()).find((rect) => rect.width > 0 && rect.height > 0)
}

// Scroll the text range itself into view, including nested overflow containers.
export function revealFindRange(range: Range): void {
  const node = range.startContainer
  const parent = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
  if (!parent || !parent.isConnected) return
  parent.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' as ScrollBehavior })
  for (let el: Element | null = parent; el; el = el.parentElement) {
    if (el === document.scrollingElement) continue
    const style = window.getComputedStyle(el)
    const rect = firstRect(range)
    if (!rect) return
    const bounds = el.getBoundingClientRect()
    const left = bounds.left + el.clientLeft
    const top = bounds.top + el.clientTop
    if (/(auto|scroll|hidden|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) {
      if (rect.top < top + 4 || rect.bottom > top + el.clientHeight - 4) {
        el.scrollTop += rect.top + rect.height / 2 - top - el.clientHeight / 2
      }
    }
    if (/(auto|scroll|hidden|overlay)/.test(style.overflowX) && el.scrollWidth > el.clientWidth) {
      if (rect.left < left + 4 || rect.right > left + el.clientWidth - 4) {
        el.scrollLeft += rect.left + rect.width / 2 - left - el.clientWidth / 2
      }
    }
  }
  const rect = firstRect(range)
  const scrolling = document.scrollingElement
  if (rect && scrolling) {
    // Keep a match out from under the floating toolbar when space permits.
    if (rect.top < 120 || rect.bottom > window.innerHeight - 12) {
      scrolling.scrollTop += rect.top + rect.height / 2 - window.innerHeight / 2
    }
    if (rect.left < 0 || rect.right > window.innerWidth) {
      scrolling.scrollLeft += rect.left + rect.width / 2 - window.innerWidth / 2
    }
  }
}

// Mount once from App's effect. All listeners, timers and highlights are cleaned up.
export function installFindInPage(): () => void {
  const runtime = globalThis as unknown as HighlightRuntime
  const registry = runtime.CSS?.highlights
  const HighlightCtor = runtime.Highlight
  const supportsHighlights = Boolean(registry && HighlightCtor)
  const appRoot = document.getElementById('root') || document.body
  const host = document.createElement('div')
  host.setAttribute(UI_ATTR, '')
  host.innerHTML = `
    <style>
      ::highlight(wifran-find-matches) { background-color: #fde68a; color: #111827; }
      ::highlight(wifran-find-active) { background-color: #fb923c; color: #111827; }
      #wifran-find-panel[hidden], #wifran-find-fallback[hidden] { display: none !important; }
      #wifran-find-panel { position: fixed; top: 12px; right: 16px; z-index: 2147483000;
        width: min(530px, calc(100vw - 32px)); box-sizing: border-box; padding: 11px;
        background: #1e293b; color: #f1f5f9; border: 1px solid #64748b; border-radius: 9px;
        box-shadow: 0 8px 30px rgba(0,0,0,.4); font: 13px/1.35 system-ui,sans-serif; }
      #wifran-find-panel .wf-find-row { display:flex; gap:7px; align-items:center; }
      #wifran-find-panel .wf-find-title { font-weight:700; flex:1; }
      #wifran-find-panel form { margin: 7px 0 0; }
      #wifran-find-panel input, #wifran-find-panel select, #wifran-find-panel button {
        font: inherit; box-sizing: border-box; border:1px solid #64748b; border-radius:5px;
        color:#f1f5f9; background:#0f172a; padding:7px 9px; min-height:32px; }
      #wifran-find-panel input { flex:1; min-width:0; }
      #wifran-find-panel select { max-width: 48%; }
      #wifran-find-panel button { cursor:pointer; white-space:nowrap; }
      #wifran-find-panel button[type=submit] { background:#4f46e5; border-color:#818cf8; font-weight:700; }
      #wifran-find-panel button:disabled { opacity:.45; cursor:default; }
      #wifran-find-panel button:not(:disabled):hover { filter:brightness(1.2); }
      #wifran-find-panel :focus-visible { outline:2px solid #93c5fd; outline-offset:2px; }
      #wifran-find-panel .wf-find-bottom { margin-top:8px; flex-wrap:wrap; }
      #wifran-find-panel .wf-find-status { flex:1; min-width:105px; color:#cbd5e1; }
      #wifran-find-panel .wf-find-hint { margin-top:7px; font-size:11px; color:#94a3b8; }
      #wifran-find-fallback { position:fixed; pointer-events:none; z-index:2147482999;
        box-sizing:border-box; border:2px solid #fb923c; background:rgba(251,146,60,.25); border-radius:2px; }
    </style>
    <section id="wifran-find-panel" role="dialog" aria-label="Find in page" aria-modal="false" hidden>
      <div class="wf-find-row"><span class="wf-find-title">Find in page</span>
        <button type="button" data-find-close aria-label="Close Find (Escape)" title="Close (Esc)">&#215;</button></div>
      <form data-find-form><div class="wf-find-row">
        <input type="text" data-find-input aria-label="Search text" placeholder="Find text or offer ID" autocomplete="off" spellcheck="false" dir="auto" />
        <button type="submit">Search</button>
      </div></form>
      <div class="wf-find-row wf-find-bottom">
        <select data-find-scope aria-label="Search scope"><option value="screen">Current screen</option><option value="ready">Ready Subset</option></select>
        <span class="wf-find-status" data-find-status role="status" aria-live="polite">Enter text to find</span>
        <button type="button" data-find-prev title="Previous (Shift+Enter / Shift+F3)" disabled>Prev</button>
        <button type="button" data-find-next title="Next (Enter / F3)" disabled>Next</button>
      </div>
      <div class="wf-find-hint">Enter: search / next &nbsp; Shift+Enter: previous &nbsp; Esc: close</div>
    </section><div id="wifran-find-fallback" hidden aria-hidden="true"></div>`
  document.body.appendChild(host)
  const panel = host.querySelector<HTMLElement>('#wifran-find-panel')!
  const fallback = host.querySelector<HTMLElement>('#wifran-find-fallback')!
  const input = host.querySelector<HTMLInputElement>('[data-find-input]')!
  const scope = host.querySelector<HTMLSelectElement>('[data-find-scope]')!
  const form = host.querySelector<HTMLFormElement>('[data-find-form]')!
  const status = host.querySelector<HTMLElement>('[data-find-status]')!
  const prev = host.querySelector<HTMLButtonElement>('[data-find-prev]')!
  const next = host.querySelector<HTMLButtonElement>('[data-find-next]')!
  const closeButton = host.querySelector<HTMLButtonElement>('[data-find-close]')!
  let open = false
  let submitted = ''
  let matches: Range[] = []
  let active = -1
  let previousFocus: HTMLElement | null = null
  let refreshTimer: number | undefined
  let dirty = false

  const getReadyRoot = (): Element | null => {
    const el = appRoot.querySelector(READY_SCOPE)
    return el && el.getClientRects().length > 0 ? el : null
  }
  const clearHighlights = (): void => {
    registry?.delete(ALL_HIGHLIGHTS)
    registry?.delete(ACTIVE_HIGHLIGHT)
    fallback.hidden = true
  }
  const paintFallback = (): void => {
    if (supportsHighlights || !open || active < 0 || !matches[active]) return
    const range = matches[active]
    const rect = firstRect(range)
    if (!rect) { fallback.hidden = true; return }
    let left = Math.max(0, rect.left), top = Math.max(0, rect.top)
    let right = Math.min(window.innerWidth, rect.right), bottom = Math.min(window.innerHeight, rect.bottom)
    for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
      const style = window.getComputedStyle(el)
      const bounds = el.getBoundingClientRect()
      if (style.overflowX !== 'visible') { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right) }
      if (style.overflowY !== 'visible') { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom) }
    }
    fallback.hidden = right <= left || bottom <= top
    if (!fallback.hidden) Object.assign(fallback.style, { left: `${left}px`, top: `${top}px`, width: `${right-left}px`, height: `${bottom-top}px` })
  }
  const paint = (): void => {
    clearHighlights()
    if (supportsHighlights && registry && HighlightCtor) {
      const all = new HighlightCtor()
      const current = new HighlightCtor()
      all.priority = 0
      current.priority = 1
      for (let i = 0; i < matches.length; i++) {
        if (i === active) current.add(matches[i])
        else all.add(matches[i])
      }
      registry.set(ALL_HIGHLIGHTS, all)
      registry.set(ACTIVE_HIGHLIGHT, current)
    } else paintFallback()
    prev.disabled = next.disabled = matches.length === 0
    status.textContent = matches.length ? `${active + 1} of ${matches.length}` : 'No matches'
  }
  const cancelRefresh = (): void => {
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
    refreshTimer = undefined
    dirty = false
  }
  const resetResults = (message: string): void => {
    cancelRefresh()
    submitted = ''
    matches = []
    active = -1
    clearHighlights()
    prev.disabled = next.disabled = true
    status.textContent = message
  }
  const refresh = (first: boolean, reveal: boolean): void => {
    cancelRefresh()
    if (!open || !submitted) return
    const root = scope.value === 'ready' ? getReadyRoot() : appRoot
    if (!root) { resetResults('Open Ready Subset first'); return }
    const old = matches[active]
    const oldIndex = active
    matches = findTextRanges(root, submitted)
    const retained = !first && old ? matches.findIndex((r) => r.startContainer === old.startContainer && r.startOffset === old.startOffset && r.endContainer === old.endContainer && r.endOffset === old.endOffset) : -1
    active = !matches.length ? -1 : first ? 0 : retained >= 0 ? retained : Math.max(0, Math.min(oldIndex, matches.length - 1))
    if (reveal && active >= 0) revealFindRange(matches[active])
    paint()
  }
  const search = (): void => {
    submitted = input.value.trim()
    if (!submitted) { resetResults('Enter text to find'); return }
    refresh(true, true)
  }
  const move = (direction: number): void => {
    if (!submitted || input.value.trim() !== submitted) { search(); return }
    if (dirty) refresh(false, false)
    if (!matches.length) return
    active = (active + direction + matches.length) % matches.length
    revealFindRange(matches[active])
    paint()
  }
  const observer = new MutationObserver((records) => {
    if (!open || !submitted) return
    const root = scope.value === 'ready' ? getReadyRoot() : appRoot
    if (root && !records.some((record) => root.contains(record.target) || (record.target instanceof Element && record.target.contains(root)))) return
    dirty = true
    // Coalesce UI updates without searching on each keystroke or stealing scroll/focus.
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
    refreshTimer = window.setTimeout(() => refresh(false, false), 120)
  })
  const show = (): void => {
    if (!open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      open = true
      panel.hidden = false
      scope.value = getReadyRoot() ? 'ready' : 'screen'
      resetResults(input.value ? 'Press Search or Enter' : 'Enter text to find')
      observer.observe(appRoot, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'open', 'hidden', 'inert', 'aria-hidden'] })
    }
    input.focus({ preventScroll: true })
    input.select()
  }
  const hide = (restoreFocus: boolean): void => {
    if (!open) return
    observer.disconnect()
    open = false
    panel.hidden = true
    resetResults('Enter text to find')
    if (restoreFocus && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    previousFocus = null
  }
  const onKey = (event: KeyboardEvent): void => {
    if (event.isComposing) return
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault(); event.stopImmediatePropagation(); show(); return
    }
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopImmediatePropagation(); hide(true); return
    }
    if (event.key === 'F3' || (event.key === 'Enter' && event.target === input)) {
      event.preventDefault(); event.stopImmediatePropagation()
      if (!submitted || input.value.trim() !== submitted) search()
      else move(event.shiftKey ? -1 : 1)
    }
  }
  const onSubmit = (event: Event): void => { event.preventDefault(); search() }
  const onEdit = (): void => resetResults(input.value.trim() ? 'Press Search or Enter' : 'Enter text to find')
  form.addEventListener('submit', onSubmit)
  input.addEventListener('input', onEdit)
  scope.addEventListener('change', onEdit)
  prev.addEventListener('click', () => move(-1))
  next.addEventListener('click', () => move(1))
  closeButton.addEventListener('click', () => hide(true))
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('scroll', paintFallback, true)
  window.addEventListener('resize', paintFallback)
  return () => {
    hide(false)
    observer.disconnect()
    cancelRefresh()
    clearHighlights()
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('scroll', paintFallback, true)
    window.removeEventListener('resize', paintFallback)
    host.remove()
  }
}
