const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const DEBOUNCE = 600
const PARALLEL = 2
const CACHE_MAX = 400
const CACHE_MAX_CHARS = 2000000
// Keep each page small: messages can contain large tool results (base64 images),
// and the GUI plugin runs in a VM with a fixed 64 MiB heap.
const PAGE_LIMIT = 5
const MAX_PAGES = 2000
// Each session state keeps its compact reasoning messages; keep only a few
// recent sessions in the 64 MiB GUI heap and reload old ones from the server.
const MAX_STATES = 6

const HEADER_HEIGHT = 40
const LIST_TOP = HEADER_HEIGHT + 1
const SCROLLBAR_WIDTH = 10
const SCROLLBAR_THUMB_WIDTH = 6
const SCROLLBAR_MIN_THUMB = 28
const ROW_ESTIMATE = 84
const ROW_GAP = 14
const FOLLOW_SLACK = 28

const TARGETS = [
  { value: "zh-Hans", label: "简体中文 (zh-Hans)" },
  { value: "zh-Hant", label: "繁體中文 (zh-Hant)" },
  { value: "en", label: "English (en)" },
  { value: "ja", label: "日本語 (ja)" },
  { value: "ko", label: "한국어 (ko)" },
  { value: "fr", label: "Français (fr)" },
  { value: "de", label: "Deutsch (de)" },
  { value: "es", label: "Español (es)" },
  { value: "ru", label: "Русский (ru)" },
]

const LIMITS = [
  { value: "10", label: "10" },
  { value: "30", label: "30" },
  { value: "60", label: "60" },
  { value: "0", label: "0" },
]

function contentKey(source, target) {
  return `${target}\u0000${source}`
}

function segmentKey(segment, target) {
  return `${target}\u0000${segment.trimmed}`
}

/** Keep only the reasoning text of an assistant message; drop tool results and other parts. */
function reasoningParts(content) {
  const parts = []
  if (!Array.isArray(content)) return parts
  for (const part of content) {
    if (!part || part.type !== "reasoning") continue
    const text = typeof part.text === "string" ? part.text : ""
    if (!text.trim()) continue
    const kept = { type: "reasoning", text }
    if (part.time && typeof part.time.created === "number") kept.time = { created: part.time.created }
    parts.push(kept)
  }
  return parts
}

/**
 * Keep only compact assistant messages that actually carry reasoning text.
 * Assistant messages with just tool calls or text would otherwise stay in the
 * 64 MiB GUI heap for nothing.
 */
function compactMessage(raw) {
  if (!raw || typeof raw !== "object" || raw.type !== "assistant" || typeof raw.id !== "string") return null
  const content = reasoningParts(raw.content)
  if (!content.length) return null
  const message = {
    id: raw.id,
    type: "assistant",
    content,
  }
  if (raw.time && typeof raw.time.created === "number") message.time = { created: raw.time.created }
  return message
}

function sameReasoning(left, right) {
  const a = Array.isArray(left) ? left : []
  const b = Array.isArray(right) ? right : []
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    const x = a[index]
    const y = b[index]
    if (!x || !y || x.type !== y.type || x.text !== y.text) return false
    const xt = x.time && typeof x.time.created === "number" ? x.time.created : undefined
    const yt = y.time && typeof y.time.created === "number" ? y.time.created : undefined
    if (xt !== yt) return false
  }
  return true
}

function clock(created) {
  if (!created || typeof created !== "number") return ""
  const date = new Date(created)
  if (!isFinite(date.getTime())) return ""
  const hours = date.getHours()
  const minutes = date.getMinutes()
  return (hours < 10 ? "0" : "") + hours + ":" + (minutes < 10 ? "0" : "") + minutes
}

function reason(error) {
  if (error instanceof Error) return error.message
  if (error && typeof error === "object" && "message" in error) return String(error.message)
  return String(error)
}

function clamp(value, min, max) {
  if (!isFinite(value)) return min
  return value < min ? min : value > max ? max : value
}

function cancelHandle(handle) {
  if (!handle) return
  try {
    if (typeof handle.cancel === "function") handle.cancel()
    else if (typeof task !== "undefined" && task && typeof task.cancel === "function") task.cancel(handle)
  } catch {}
}

module.exports = plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Store = ctx.GetService("Store")
  const I18n = ctx.GetService("I18n")
  /** Format a timestamp the way the app writes times (local time zone and locale). */
  function formatTime(created) {
    if (!created || typeof created !== "number" || !isFinite(created)) return ""
    if (typeof I18n.Date === "function") {
      try {
        return I18n.Date(created, "time")
      } catch {}
    }
    return clock(created)
  }
  const changed = ctx.CreateSignal()
  const scrolled = ctx.CreateSignal()
  const scrollCommand = ctx.CreateSignal()
  let redrawDeferred = false

  function requestRedraw() {
    if (redrawDeferred) return
    redrawDeferred = true
    const run = () => {
      redrawDeferred = false
      changed.Fire()
    }
    try {
      task.defer(run)
    } catch {
      run()
    }
  }

  const optionTarget = typeof ctx.options.target === "string" && ctx.options.target.trim() ? ctx.options.target.trim() : "zh-Hans"
  const defaultPrefs = { target: optionTarget, auto: true, limit: 30 }
  const prefsStore = Store.Value("prefs", defaultPrefs)

  function getPrefs() {
    const raw = prefsStore.Get()
    const storedTarget = raw && typeof raw.target === "string" ? raw.target.trim() : ""
    return {
      target: storedTarget || defaultPrefs.target,
      auto: raw && typeof raw.auto === "boolean" ? raw.auto : defaultPrefs.auto,
      limit: raw && typeof raw.limit === "number" && isFinite(raw.limit) ? Math.max(0, Math.floor(raw.limit)) : defaultPrefs.limit,
    }
  }

  function updatePrefs(patch) {
    // prefsStore.Changed fires `changed` once; firing here too would redraw twice.
    prefsStore.Set(Object.assign({}, getPrefs(), patch))
  }

  prefsStore.Changed.Connect(() => changed.Fire())

  /** Translation results shared by every panel in this window, keyed by target + source text. */
  const translations = new Map()
  let cacheChars = 0
  const queue = []
  const queuedKeys = new Set()
  const runningKeys = new Set()
  // Keys evicted from the translation cache; automatic translation must not
  // immediately re-request them and spin the cache forever. Keep this bounded
  // by both count and characters so it cannot defeat the cache's memory cap.
  const evictedKeys = new Map()
  const EVICTED_MAX = 2000
  const EVICTED_MAX_CHARS = 500000
  let evictedChars = 0
  let running = 0

  function evictKey(key) {
    if (evictedKeys.has(key)) return
    evictedKeys.set(key, key.length)
    evictedChars += key.length
    while (evictedKeys.size > EVICTED_MAX || evictedChars > EVICTED_MAX_CHARS) {
      const oldest = evictedKeys.keys().next().value
      if (oldest === undefined) break
      evictedKeys.delete(oldest)
      evictedChars -= oldest.length
    }
    if (evictedChars < 0) evictedChars = 0
  }

  function forgetEvicted(key) {
    const cost = evictedKeys.get(key)
    if (cost === undefined) return
    evictedKeys.delete(key)
    evictedChars -= cost
  }

  function cacheCost(key, entry) {
    let cost = key.length
    if (entry) {
      if (typeof entry.source === "string") cost += entry.source.length
      if (typeof entry.text === "string") cost += entry.text.length
      if (typeof entry.error === "string") cost += entry.error.length
    }
    return cost
  }

  function setTranslation(key, entry) {
    const old = translations.get(key)
    if (old) cacheChars -= cacheCost(key, old)
    translations.set(key, entry)
    cacheChars += cacheCost(key, entry)
    pruneTranslations()
  }

  /** Per-segment debounce timers and the auto-translate keys for the visible panel. */
  const timers = new Map()
  const autoKeys = new Map()
  // The panel that currently owns autoKeys (and its local debounce timers).
  // Two sessions can have identical autoVersion strings, so comparing
  // state.autoVersion alone misses a switch back to an earlier session.
  let autoOwner = ""

  /** Message state per session. Only compact assistant reasoning is kept. */
  const states = new Map()

  /** Blocks the user folded, kept for the lifetime of the window. */
  const collapsed = new Set()
  let collapsedVersion = 0
  let useTick = 0

  function touchState(state) {
    state.used = ++useTick
  }

  function getState(sessionId) {
    let state = states.get(sessionId)
    if (!state) {
      state = {
        started: false,
        loading: false,
        loaded: false,
        error: "",
        messages: [],
        messageIndex: new Map(),
        nextCursor: null,
        revertMessageID: undefined,
        live: new Map(),
        liveRevision: 0,
        attempt: 0,
        pendingPath: null,
        pagesLoaded: 0,
        load: null,
        reloadQueued: false,
        reloadFullQueued: false,
        refreshTimer: null,
        refreshFull: false,
        refreshWhenIdle: false,
        lastMessagesVersion: undefined,
        revision: 0,
        segmentsCache: null,
        segmentsRevision: -1,
        segmentsLive: -1,
        autoVersion: "",
        used: 0,
        visibleRows: { first: 0, last: 0, known: false },
        scroll: {
          y: 0,
          maxY: 0,
          count: 0,
          known: false,
          detached: false,
          dragging: false,
          grabOffset: 0,
          dragFrac: 0,
          targetIndex: null,
          targetTimer: null,
        },
      }
      states.set(sessionId, state)
    }
    touchState(state)
    return state
  }

  function dropState(sessionId) {
    const state = states.get(sessionId)
    if (!state) return
    cancelSessionTimers(sessionId)
    if (autoOwner === sessionId) {
      autoOwner = ""
      autoKeys.clear()
    }
    cancelHandle(state.refreshTimer)
    state.refreshTimer = null
    cancelHandle(state.scroll.targetTimer)
    state.scroll.targetTimer = null
    if (Array.isArray(state.segmentsCache)) {
      const target = getPrefs().target
      for (const segment of state.segmentsCache) {
        if (segment && segment.trimmed) forgetEvicted(segmentKey(segment, target))
      }
    }
    states.delete(sessionId)
    invalidateSessionMessages(sessionId)
  }

  function pruneStates(activeSessionId) {
    if (states.size <= MAX_STATES) return
    const candidates = []
    for (const [sessionId, state] of states) {
      if (sessionId !== activeSessionId) candidates.push([sessionId, state])
    }
    candidates.sort((left, right) => left[1].used - right[1].used)
    for (const [sessionId] of candidates) {
      if (states.size <= MAX_STATES) break
      dropState(sessionId)
    }
  }

  function pruneTranslations() {
    if (translations.size <= CACHE_MAX && cacheChars <= CACHE_MAX_CHARS) return
    for (const [key, entry] of translations) {
      if (translations.size <= CACHE_MAX && cacheChars <= CACHE_MAX_CHARS) break
      if (entry.status === "translating" || runningKeys.has(key) || queuedKeys.has(key)) continue
      translations.delete(key)
      evictKey(key)
      cacheChars -= cacheCost(key, entry)
    }
    if (cacheChars < 0) cacheChars = 0
  }

  function messageBase(sessionId) {
    return `/api/session/${Server.EncodeUri(sessionId)}/message`
  }

  function messagePath(sessionId, cursor) {
    const base = messageBase(sessionId)
    // Cursor pages omit `order`; the cursor carries it.
    if (cursor) return `${base}?type=assistant&limit=${PAGE_LIMIT}&cursor=${Server.EncodeUri(cursor)}`
    return `${base}?type=assistant&order=asc&limit=${PAGE_LIMIT}`
  }

  function invalidateSessionMessages(sessionId) {
    try {
      Server.Invalidate(messageBase(sessionId))
    } catch {}
  }

  /** Drop a processed page's cached answer after the current render slice. */
  function releasePage(path) {
    if (!path) return
    const run = () => {
      try {
        Server.Invalidate(path)
      } catch {}
    }
    try {
      task.defer(run)
    } catch {
      run()
    }
  }

  /** Apply one compact message to the session state, returning whether anything changed. */
  function applyMessage(state, raw) {
    const message = compactMessage(raw)
    if (!message) return false
    const load = state.load
    if (load && load.reset && !load.seen.has(message.id)) {
      load.seen.add(message.id)
      load.order.push(message.id)
    }
    const existing = state.messageIndex.get(message.id)
    if (!existing) {
      state.messages.push(message)
      state.messageIndex.set(message.id, message)
      return true
    }
    const oldCreated = existing.time && typeof existing.time.created === "number" ? existing.time.created : undefined
    const newCreated = message.time ? message.time.created : undefined
    if (oldCreated === newCreated && sameReasoning(existing.content, message.content)) return false
    existing.time = message.time
    existing.content = message.content
    return true
  }

  /** Parse one page of split items, keeping only compact reasoning messages. */
  function applyPage(state, res) {
    let count = 0
    let changedAny = false
    if (Array.isArray(res.items)) {
      count = res.items.length
      for (const item of res.items) {
        if (!item || typeof item.text !== "string") continue
        let raw
        try {
          raw = JSON.parse(item.text)
        } catch {
          continue
        }
        if (applyMessage(state, raw)) changedAny = true
        raw = null
      }
    } else {
      // Fallback for hosts that do not split list answers.
      const json = res.json
      const data = Array.isArray(json && json.data) ? json.data : Array.isArray(json) ? json : []
      count = data.length
      for (const raw of data) {
        if (applyMessage(state, raw)) changedAny = true
      }
    }
    const json = res.json && typeof res.json === "object" ? res.json : null
    const cursor = json && json.cursor && typeof json.cursor === "object" ? json.cursor : null
    const next = cursor && typeof cursor.next === "string" && cursor.next ? cursor.next : null
    if (changedAny) {
      state.revision++
      state.segmentsCache = null
    }
    return { count, next }
  }

  /** Finish a full refresh: drop messages that no longer exist and restore API order. */
  function finalizeLoad(state) {
    const load = state.load
    state.load = null
    if (!load || !load.reset) return
    for (const message of state.messages) {
      if (!load.seen.has(message.id)) state.messageIndex.delete(message.id)
    }
    const ordered = []
    for (const id of load.order) {
      const message = state.messageIndex.get(id)
      if (message) ordered.push(message)
    }
    const previous = state.messages
    let orderChanged = ordered.length !== previous.length
    if (!orderChanged) {
      for (let index = 0; index < ordered.length; index++) {
        if (ordered[index] !== previous[index]) {
          orderChanged = true
          break
        }
      }
    }
    if (orderChanged) {
      state.messages = ordered
      state.revision++
      state.segmentsCache = null
    }
  }

  function dropSettledLive(state) {
    let dropped = false
    for (const [key, live] of state.live) {
      if (!live.ended) continue
      const message = state.messageIndex.get(live.messageID)
      if (!message) continue
      const liveText = live.text.trim()
      const found = (Array.isArray(message.content) ? message.content : []).some((part) => {
        if (!part || part.type !== "reasoning" || typeof part.text !== "string") return false
        const text = part.text.trim()
        return text === liveText || text.startsWith(liveText)
      })
      if (found) {
        state.live.delete(key)
        dropped = true
      }
    }
    if (dropped) state.liveRevision++
  }

  function beginLoad(sessionId, full) {
    const state = getState(sessionId)
    if (state.loading || state.pendingPath) {
      state.reloadQueued = true
      if (full) state.reloadFullQueued = true
      requestRedraw()
      return
    }

    // Refresh when already loaded; resume an interrupted first load from its cursor.
    const reset = !!full || state.loaded || state.messages.length === 0
    state.attempt++
    const attempt = state.attempt
    state.loading = true
    state.error = ""
    state.pagesLoaded = 0
    state.load = reset ? { reset: true, seen: new Set(), order: [] } : { reset: false, seen: null, order: null }
    if (reset) {
      state.nextCursor = null
      invalidateSessionMessages(sessionId)
    }
    state.pendingPath = messagePath(sessionId, reset ? null : state.nextCursor)

    task.spawn(async () => {
      try {
        const sessionResult = await Server.RequestAsync("GET", `/api/session/${Server.EncodeUri(sessionId)}`)
        if (attempt !== state.attempt) return
        if (sessionResult && sessionResult.ok && sessionResult.json && sessionResult.json.data) {
          const revert = sessionResult.json.data.revert
          const next = revert && typeof revert.messageID === "string" ? revert.messageID : undefined
          if (next !== state.revertMessageID) {
            state.revertMessageID = next
            state.revision++
            requestRedraw()
          }
        }
      } catch {}
    })

    requestRedraw()
  }

  /** Drive the paginated Server.Resource reads during render, one small page at a time. */
  function pumpLoad(sessionId) {
    const state = states.get(sessionId)
    if (!state || !state.pendingPath) return
    for (let guard = 0; guard < 8 && state.pendingPath; guard++) {
      const path = state.pendingPath
      const res = Server.Resource(path, state.attempt, true)
      if (!res || res.status === "loading") return
      if (res.status === "error") {
        const retryFull = state.reloadFullQueued
        const retry = state.reloadQueued
        state.pendingPath = null
        state.loading = false
        state.load = null
        state.reloadQueued = false
        state.reloadFullQueued = false
        if (!state.loaded) state.error = res.error || "Request failed"
        else state.nextCursor = null
        releasePage(path)
        if (retry) scheduleRefresh(sessionId, 500, retryFull)
        return
      }

      const page = applyPage(state, res)
      state.pagesLoaded++
      state.nextCursor = page.count > 0 ? page.next : null
      releasePage(path)

      const done = page.count === 0 || !page.next || state.pagesLoaded >= MAX_PAGES
      if (done) {
        finalizeLoad(state)
        state.pendingPath = null
        state.loading = false
        state.loaded = true
        state.error = ""
        dropSettledLive(state)
        if (state.reloadQueued) {
          const nextFull = state.reloadFullQueued
          state.reloadQueued = false
          state.reloadFullQueued = false
          scheduleRefresh(sessionId, 80, nextFull)
        }
        return
      }
      state.pendingPath = messagePath(sessionId, page.next)
    }
    if (state.pendingPath) requestRedraw()
  }

  function loadSession(sessionId, full) {
    beginLoad(sessionId, !!full)
  }

  function scheduleRefresh(sessionId, delayMs, full) {
    const state = states.get(sessionId)
    if (!state) return
    if (full) state.refreshFull = true
    if (state.refreshTimer) return
    state.refreshTimer = task.delay(Math.max(0.01, delayMs / 1000), () => {
      const pendingFull = !!state.refreshFull
      state.refreshFull = false
      state.refreshTimer = null
      task.spawn(() => {
        loadSession(sessionId, pendingFull)
      })
    })
  }

  function ensureLoaded(sessionId, messagesVersion, busy) {
    const state = getState(sessionId)
    if (!state.started) {
      state.started = true
      state.lastMessagesVersion = messagesVersion
      loadSession(sessionId, true)
      return
    }
    if (messagesVersion !== undefined && messagesVersion !== state.lastMessagesVersion) {
      state.lastMessagesVersion = messagesVersion
      if (!busy) {
        state.refreshWhenIdle = false
        scheduleRefresh(sessionId, 350)
      } else {
        state.refreshWhenIdle = true
      }
    } else if (!busy && state.refreshWhenIdle) {
      state.refreshWhenIdle = false
      scheduleRefresh(sessionId, 350)
    }
  }

  function liveKey(messageID, ordinal) {
    return `${messageID}:${ordinal}`
  }

  function buildSegments(sessionId) {
    const state = states.get(sessionId)
    if (!state) return []
    const revert = state.revertMessageID
    const segments = []
    const byMessage = new Map()

    for (const message of state.messages) {
      if (!message || typeof message.id !== "string") continue
      if (revert && !(message.id < revert)) continue
      if (message.type !== "assistant") continue
      const content = Array.isArray(message.content) ? message.content : []
      const messageSegments = []
      for (let index = 0; index < content.length; index++) {
        const part = content[index]
        if (!part || part.type !== "reasoning") continue
        const text = typeof part.text === "string" ? part.text : ""
        const segmentId = `${message.id}:${index}`
        const trimmed = text.trim()
        if (!trimmed) continue
        const created =
          (part.time && typeof part.time.created === "number" && part.time.created) ||
          (message.time && typeof message.time.created === "number" && message.time.created) ||
          0
        const segment = { id: segmentId, text, trimmed, created }
        segments.push(segment)
        messageSegments.push(segment)
      }
      if (messageSegments.length) byMessage.set(message.id, messageSegments)
    }

    const extras = []
    for (const live of state.live.values()) {
      if (!live.text || !live.text.trim()) continue
      if (revert && !(live.messageID < revert)) continue
      const liveText = live.text
      const liveTrim = liveText.trim()
      const candidates = byMessage.get(live.messageID) || []
      let best = null
      let bestScore = -1
      for (const segment of candidates) {
        const text = segment.text.trim()
        if (text === liveTrim) {
          best = segment
          bestScore = Infinity
          break
        }
        if (text.startsWith(liveTrim) || liveTrim.startsWith(text)) {
          const score = Math.min(text.length, liveTrim.length)
          if (score > bestScore) {
            best = segment
            bestScore = score
          }
        }
      }
      if (best) {
        if (liveText.length > best.text.length) {
          best.text = liveText
          best.trimmed = liveTrim
        }
        continue
      }
      extras.push({
        id: `live:${liveKey(live.messageID, live.ordinal)}`,
        text: liveText,
        trimmed: liveTrim,
        created: live.created,
      })
    }
    extras.sort((left, right) => left.created - right.created)
    for (const extra of extras) segments.push(extra)
    return segments
  }

  function cancelSessionTimers(sessionId) {
    for (const [segmentId, timer] of timers) {
      if (timer.sessionId !== sessionId) continue
      cancelHandle(timer.handle)
      timers.delete(segmentId)
    }
  }

  function scheduleScrollTargetClear(sessionId, delayMs) {
    const state = states.get(sessionId)
    if (!state) return
    const sc = state.scroll
    cancelHandle(sc.targetTimer)
    sc.targetTimer = null
    sc.targetTimer = task.delay(Math.max(0.01, delayMs / 1000), () => {
      sc.targetTimer = null
      if (sc.dragging) return
      if (sc.targetIndex !== null) {
        sc.targetIndex = null
        scrollCommand.Fire()
      }
    })
  }

  function setScrollTarget(sessionId, index) {
    const state = states.get(sessionId)
    if (!state) return
    const sc = state.scroll
    const count = sc.count || 0
    if (count <= 0) return
    const next = clamp(Math.round(index), 0, count - 1)
    if (sc.targetIndex === next) {
      scrolled.Fire()
      return
    }
    sc.targetIndex = next
    scrollCommand.Fire()
  }

  function estimateContentHeight(segments, target) {
    let height = 20
    for (const segment of segments) {
      height += 28
      if (!collapsed.has(segment.id)) {
        const entry = translations.get(segment.trimmed ? segmentKey(segment, target) : "")
        if (entry && entry.status === "done" && typeof entry.text === "string" && entry.text) {
          height += 4 + Math.max(1, Math.ceil(entry.text.length / 34)) * 18
        } else if (entry && entry.status === "translating") {
          height += 24
        } else if (entry && entry.status === "error") {
          height += 20
        }
      }
      height += ROW_GAP
    }
    return height
  }

  function scrollMetrics(state, panelHeight, segments, target) {
    const sc = state.scroll
    const viewportH = Math.max(40, panelHeight - LIST_TOP)
    const trackH = Math.max(SCROLLBAR_MIN_THUMB, viewportH - 16)
    let maxY = sc.known ? sc.maxY : 0
    if (!sc.known) {
      const estimated = estimateContentHeight(segments, target)
      maxY = Math.max(0, estimated - viewportH)
    }
    const contentH = viewportH + maxY
    const thumbH =
      maxY <= 0 ? trackH : clamp((trackH * viewportH) / contentH, SCROLLBAR_MIN_THUMB, trackH)
    const actualFrac = maxY <= 0 ? 0 : clamp(sc.y / maxY, 0, 1)
    const frac = sc.dragging ? clamp(sc.dragFrac, 0, 1) : actualFrac
    const thumbTop = (trackH - thumbH) * frac
    return { viewportH, trackH, maxY, thumbH, frac, thumbTop, maxTop: Math.max(1, trackH - thumbH) }
  }

  function applyScrollDrag(sessionId, frac, direction, target) {
    const state = states.get(sessionId)
    if (!state) return
    const sc = state.scroll
    const count = sc.count || 0
    if (count <= 0) return
    const visibleCount = Math.max(1, state.visibleRows.known ? state.visibleRows.last - state.visibleRows.first + 1 : 6)
    const topIndex = clamp(Math.round(frac * (count - 1)), 0, count - 1)
    const targetIndex =
      direction > 0 ? Math.min(count - 1, topIndex + visibleCount - 1) : topIndex
    setScrollTarget(sessionId, targetIndex)
  }

  function pump() {
    while (running < PARALLEL && queue.length > 0) {
      const job = queue.shift()
      queuedKeys.delete(job.key)
      if (runningKeys.has(job.key)) continue
      const existing = translations.get(job.key)
      if (existing && (existing.status === "done" || existing.status === "translating")) continue

      runningKeys.add(job.key)
      running++
      task.spawn(async () => {
        try {
          await runJob(job)
        } finally {
          runningKeys.delete(job.key)
          running--
          // Yield before starting the next job so a burst of completions never
          // piles several synchronous UI rebuilds into one VM slice.
          task.spawn(async () => {
            await task.wait()
            pump()
          })
        }
      })
    }
  }

  function enqueue(job) {
    const existing = translations.get(job.key)
    if (existing && (existing.status === "done" || existing.status === "translating")) return
    if (queuedKeys.has(job.key) || runningKeys.has(job.key)) return
    forgetEvicted(job.key)
    queue.push(job)
    queuedKeys.add(job.key)
    pump()
  }

  function responseError(res) {
    const json = res && res.json
    if (json && typeof json === "object") {
      if (typeof json.message === "string" && json.message) return json.message
      if (json.error && typeof json.error === "object" && typeof json.error.message === "string" && json.error.message) return json.error.message
      if (typeof json.error === "string" && json.error) return json.error
      if (json.data && typeof json.data.message === "string" && json.data.message) return json.data.message
    }
    if (res && typeof res.error === "string" && res.error) return res.error
    if (res && typeof res.status === "number" && res.status) return `HTTP ${res.status}`
    return "Translation failed"
  }

  async function runJob(job) {
    setTranslation(job.key, { status: "translating", source: job.source, target: job.target })
    changed.Fire()

    try {
      const res = await Server.RpcAsync("reasoning-translate", "translate", { text: job.source, target: job.target })
      const json = res && res.json
      const unwrapped = json && typeof json === "object" && json.output && typeof json.output === "object" ? json.output : json
      if (res && res.ok && unwrapped && typeof unwrapped.text === "string") {
        setTranslation(job.key, {
          status: "done",
          source: job.source,
          target: job.target,
          text: unwrapped.text,
        })
      } else {
        setTranslation(job.key, {
          status: "error",
          source: job.source,
          target: job.target,
          error: responseError(res),
        })
      }
    } catch (error) {
      setTranslation(job.key, { status: "error", source: job.source, target: job.target, error: reason(error) })
    }

    changed.Fire()
  }

  function scheduleTranslation(segmentId, sessionId, key, source, target, immediate, force) {
    const existing = translations.get(key)
    if (existing && (existing.status === "done" || existing.status === "translating")) return
    if (existing && existing.status === "error" && !force) return
    if (queuedKeys.has(key) || runningKeys.has(key)) return
    if (!immediate && !force && evictedKeys.has(key)) return

    const current = timers.get(segmentId)
    if (current) {
      if (!immediate && current.key === key) return
      cancelHandle(current.handle)
      timers.delete(segmentId)
    }

    if (immediate) {
      enqueue({ key, source, target })
      return
    }

    const handle = task.delay(DEBOUNCE / 1000, () => {
      const active = timers.get(segmentId)
      if (active && active.key !== key) return
      timers.delete(segmentId)
      if (autoKeys.get(segmentId) !== key) return
      if (!getPrefs().auto || getPrefs().target !== target) return
      enqueue({ key, source, target })
    })
    timers.set(segmentId, { key, handle, sessionId })
  }

  function toggleCollapsed(segmentId) {
    if (collapsed.has(segmentId)) collapsed.delete(segmentId)
    else collapsed.add(segmentId)
    collapsedVersion++
    changed.Fire()
  }

  function toggleCollapseAll(sessionId) {
    const state = states.get(sessionId)
    if (!state) return
    const segments = state.segmentsCache || buildSegments(sessionId)
    if (!segments.length) return
    const allCollapsed = segments.every((segment) => collapsed.has(segment.id))
    if (allCollapsed) {
      for (const segment of segments) collapsed.delete(segment.id)
    } else {
      for (const segment of segments) collapsed.add(segment.id)
    }
    collapsedVersion++
    changed.Fire()
  }

  function translateAll(sessionId) {
    const target = getPrefs().target
    for (const segment of buildSegments(sessionId)) {
      const source = segment.trimmed
      if (!source) continue
      const key = contentKey(source, target)
      scheduleTranslation(segment.id, sessionId, key, source, target, true, true)
    }
  }

  function retrySegment(sessionId, segment) {
    const source = segment.trimmed
    if (!source) return
    const target = getPrefs().target
    const key = contentKey(source, target)
    scheduleTranslation(segment.id, sessionId, key, source, target, true, true)
  }

  // Events -----------------------------------------------------------------

  Server.OnEvent("session.reasoning").Connect((event) => {
    if (!event || !event.data) return
    const data = event.data
    const sessionId = data.sessionID
    if (typeof sessionId !== "string") return
    const state = states.get(sessionId)
    if (!state) return
    const messageID = data.assistantMessageID
    if (typeof messageID !== "string") return
    const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0
    const key = liveKey(messageID, ordinal)
    let live = state.live.get(key)

    if (event.type === "session.reasoning.started") {
      if (!live) {
        state.live.set(key, {
          messageID,
          ordinal,
          text: "",
          created: typeof event.created === "number" ? event.created : Date.now(),
          ended: false,
        })
      }
      return
    }

    if (event.type === "session.reasoning.delta") {
      if (!live) {
        live = {
          messageID,
          ordinal,
          text: "",
          created: typeof event.created === "number" ? event.created : Date.now(),
          ended: false,
        }
        state.live.set(key, live)
      }
      if (typeof data.delta === "string" && data.delta) {
        live.text += data.delta
        state.liveRevision++
        requestRedraw()
      }
      return
    }

    if (event.type === "session.reasoning.ended") {
      if (!live) {
        live = {
          messageID,
          ordinal,
          text: "",
          created: typeof event.created === "number" ? event.created : Date.now(),
          ended: false,
        }
        state.live.set(key, live)
      }
      if (typeof data.text === "string" && live.text !== data.text) {
        live.text = data.text
        state.liveRevision++
      }
      live.ended = true
      requestRedraw()
      const session = Sessions.Get(sessionId)
      if (session && session.busy) state.refreshWhenIdle = true
      else scheduleRefresh(sessionId, 250)
    }
  })

  Server.OnEvent("session.message.content.updated").Connect((event) => {
    if (!event || !event.data) return
    const data = event.data
    const sessionId = data.sessionID
    if (typeof sessionId !== "string") return
    const state = states.get(sessionId)
    if (!state) return
    const messageID = data.messageID
    if (typeof messageID !== "string" || !Array.isArray(data.content)) return
    // Never keep the raw content: it can include large tool results (base64 images).
    const content = reasoningParts(data.content)
    const existing = state.messageIndex.get(messageID)
    if (existing) {
      if (content.length && !sameReasoning(existing.content, content)) {
        existing.content = content
        state.revision++
        state.segmentsCache = null
        requestRedraw()
      }
      return
    }
    if (!content.length) return
    const partTime = content.find((part) => part.time && typeof part.time.created === "number")
    const created =
      partTime && partTime.time && typeof partTime.time.created === "number"
        ? partTime.time.created
        : typeof event.created === "number"
          ? event.created
          : Date.now()
    const message = {
      id: messageID,
      type: "assistant",
      content,
      time: { created },
    }
    state.messages.push(message)
    state.messageIndex.set(messageID, message)
    state.revision++
    state.segmentsCache = null
    requestRedraw()
  })

  Server.OnEvent("session.revert").Connect((event) => {
    if (!event || !event.data) return
    const data = event.data
    const sessionId = data.sessionID
    if (typeof sessionId !== "string") return
    const state = states.get(sessionId)
    if (!state) return
    if (event.type === "session.revert.staged") {
      const revert = data.revert
      const next = revert && typeof revert.messageID === "string" ? revert.messageID : undefined
      if (next !== state.revertMessageID) {
        state.revertMessageID = next
        state.revision++
        state.segmentsCache = null
        changed.Fire()
      }
    } else if (event.type === "session.revert.cleared") {
      if (state.revertMessageID !== undefined) {
        state.revertMessageID = undefined
        state.revision++
        state.segmentsCache = null
        changed.Fire()
      }
    } else if (event.type === "session.revert.committed") {
      if (state.revertMessageID !== undefined) {
        state.revertMessageID = undefined
        state.revision++
        state.segmentsCache = null
        changed.Fire()
      }
      scheduleRefresh(sessionId, 100, true)
    }
  })

  Server.OnEvent("session.deleted").Connect((event) => {
    if (!event || !event.data) return
    const data = event.data
    const sessionId = data.sessionID || data.id
    if (typeof sessionId !== "string") return
    if (!states.has(sessionId)) return
    dropState(sessionId)
    changed.Fire()
  })

  Sessions.Changed.Connect((session) => {
    if (!session || typeof session.id !== "string") return
    const state = states.get(session.id)
    if (!state) return
    if (session.messagesVersion !== undefined && session.messagesVersion !== state.lastMessagesVersion) {
      state.lastMessagesVersion = session.messagesVersion
      // While a turn streams, reasoning events keep blocks current; refresh once it settles.
      if (session.busy) {
        state.refreshWhenIdle = true
      } else {
        state.refreshWhenIdle = false
        scheduleRefresh(session.id, 350)
      }
    } else if (!session.busy && state.refreshWhenIdle) {
      state.refreshWhenIdle = false
      scheduleRefresh(session.id, 350)
    }
  })

  I18n.Changed.Connect(() => changed.Fire())

  // Panel ------------------------------------------------------------------

  function renderPanel(view, props) {
    const sessionId = props.sessionId
    const session = Sessions.Get(sessionId)
    const panelState = props.placement === "mobile" ? (props.active ? "visible" : "closed") : Layout.PanelState("translate", sessionId)
    const visible = !!props.active && panelState === "visible"
    const messagesVersion = session ? session.messagesVersion : undefined
    const busy = !!(session && session.busy)
    const localeId = I18n.Locale().id
    const panelHeight = typeof props.height === "number" && isFinite(props.height) ? props.height : 0

    ensureLoaded(sessionId, messagesVersion, busy)

    const prefs = getPrefs()
    const target = prefs.target
    const state = getState(sessionId)
    pruneStates(sessionId)
    pumpLoad(sessionId)
    const sc = state.scroll
    const contentVersion = changed.Version()
    let segments = []
    if (state.loaded) {
      if (!state.segmentsCache || state.segmentsRevision !== state.revision || state.segmentsLive !== state.liveRevision) {
        segments = buildSegments(sessionId)
        state.segmentsCache = segments
        state.segmentsRevision = state.revision
        state.segmentsLive = state.liveRevision
      } else {
        segments = state.segmentsCache
      }
    }
    sc.count = segments.length

    // Keep the last measured scroll metrics across layout changes. The host reports
    // fresh maxY/y on scroll (including stickBottom changes) via onScroll; falling
    // back to the rough height estimate here makes the thumb jump while a row is
    // toggled or a translation is still settling.

    // Update what each segment currently wants, and schedule auto translations.
    // Translation status updates redraw the panel but must not rebuild this list,
    // otherwise completions would re-queue entries the cache just evicted.
    // autoKeys/timers belong to the one visible panel; taking ownership (or
    // changing anything this pass depends on) rebuilds them, so switching back to
    // an earlier session never keeps the other session's keys.
    const autoVersion = `${state.revision}|${state.liveRevision}|${state.loaded ? 1 : 0}|${prefsStore.Version()}|${localeId}`
    if (visible) {
      if (autoOwner !== sessionId || state.autoVersion !== autoVersion) {
        autoOwner = sessionId
        state.autoVersion = autoVersion
        autoKeys.clear()
        if (prefs.auto) {
          const limit = Math.max(0, Math.floor(prefs.limit))
          const start = limit === 0 ? 0 : Math.max(0, segments.length - limit)
          for (let index = start; index < segments.length; index++) {
            const segment = segments[index]
            if (!segment || !segment.trimmed) continue
            const key = segmentKey(segment, target)
            autoKeys.set(segment.id, key)
            scheduleTranslation(segment.id, sessionId, key, segment.trimmed, target, false, false)
          }
        }
      }
    } else if (autoOwner === sessionId) {
      autoOwner = ""
      autoKeys.clear()
      state.autoVersion = ""
    }

    const panelVersion = [
      contentVersion,
      state.revision,
      state.liveRevision,
      collapsedVersion,
      scrollCommand.Version(),
      prefsStore.Version(),
      localeId,
      sessionId,
      props.active,
      panelState,
      state.loaded ? 1 : 0,
      state.loading ? 1 : 0,
      state.error || "",
    ].join("|")

    const scrollVersion = [
      scrolled.Version(),
      scrollCommand.Version(),
      contentVersion,
      state.revision,
      state.liveRevision,
      collapsedVersion,
      prefsStore.Version(),
      localeId,
      sessionId,
      panelHeight,
      segments.length,
      sc.dragging ? 1 : 0,
      sc.detached ? 1 : 0,
    ].join("|")

    const buildPanel = () => {
      const currentSegments = segments
      const currentTarget = target
      let done = 0
      for (const segment of currentSegments) {
        if (!segment.trimmed) continue
        const entry = translations.get(segmentKey(segment, currentTarget))
        if (entry && entry.status === "done") done++
      }

      const allCollapsed =
        currentSegments.length > 0 && currentSegments.every((segment) => collapsed.has(segment.id))
      const header = ui.row(
        { key: "ott-header", w: "full", h: HEADER_HEIGHT, px: 12, gap: 8, align: "center" },
        [
          ui.text(I18n.T("panel.title"), { weight: "semibold" }),
          ui.text(I18n.T("panel.count", { done, total: currentSegments.length }), { size: 12, color: "text-weak" }),
          ui.spacer({}),
          ui.button({
            text: I18n.T(allCollapsed ? "panel.expandAll" : "panel.collapseAll"),
            variant: "ghost-muted",
            size: "small",
            disabled: currentSegments.length === 0,
            onPress: view.Handler(() => toggleCollapseAll(sessionId)),
          }),
          ui.button({
            text: I18n.T("panel.all"),
            variant: "ghost-muted",
            size: "small",
            disabled: currentSegments.length === 0,
            onPress: view.Handler(() => translateAll(sessionId)),
          }),
        ],
      )

      let body
      if (!state.loaded && state.loading) {
        body = ui.col({ key: "ott-loading", w: "full", py: 24, align: "center", gap: 8 }, [
          ui.loader({ size: 16 }),
          ui.text(I18n.T("panel.loading"), { size: 12, color: "text-weak" }),
        ])
      } else if (!state.loaded && state.error) {
        body = ui.col({ key: "ott-error", w: "full", py: 24, px: 12, align: "center", gap: 8 }, [
          ui.text(I18n.T("panel.loadError", { error: state.error }), { size: 12, color: "status-danger", textAlign: "center" }),
          ui.button({
            text: I18n.T("block.retry"),
            variant: "outline",
            size: "small",
            onPress: view.Handler(() => {
              task.spawn(() => {
                loadSession(sessionId)
              })
            }),
          }),
        ])
      } else if (currentSegments.length === 0) {
        body = ui.col({ key: "ott-empty", w: "full", py: 24, align: "center" }, [
          ui.text(I18n.T("panel.empty"), { color: "text-weak", textAlign: "center" }),
        ])
      } else {
        const listProps = {
          key: `ott-list:${sessionId}`,
          w: "full",
          scrollY: false,
          count: currentSegments.length,
          estimatedRowHeight: ROW_ESTIMATE,
          version: `${localeId}|${currentTarget}|${changed.Version()}|${state.revision}|${state.liveRevision}`,
          gap: ROW_GAP,
          rowKey: (index) => currentSegments[index].id,
          onVisibleRows: view.Handler((event) => {
            if (typeof event.first === "number" && typeof event.last === "number") {
              state.visibleRows.first = event.first
              state.visibleRows.last = event.last
              state.visibleRows.known = true
            }
          }),
          renderRow: (index) => {
            const segment = currentSegments[index]
            if (!segment) return ui.box({})
            const key = segment.trimmed ? segmentKey(segment, currentTarget) : ""
            const entry = key ? translations.get(key) : undefined
            return renderBlock(view, {
              segment,
              index,
              entry,
              folded: collapsed.has(segment.id),
              onToggle: () => toggleCollapsed(segment.id),
              onTranslate: () => retrySegment(sessionId, segment),
            })
          },
        }
        if (sc.targetIndex !== null && currentSegments.length > 0) {
          listProps.scrollToIndex = clamp(sc.targetIndex, 0, currentSegments.length - 1)
        }
        body = ui.virtualList(listProps)
      }

      const scroller = ui.col(
        {
          key: "ott-scroller",
          w: "full",
          grow: 1,
          minH: 0,
          scrollY: true,
          stickBottom: !sc.detached,
          px: 12,
          py: 10,
          onScroll: view.Handler((event) => {
            const currentState = states.get(sessionId)
            if (!currentState) return
            const current = currentState.scroll
            if (typeof event.maxY === "number" && isFinite(event.maxY)) {
              current.maxY = Math.max(0, event.maxY)
              current.known = true
            }
            if (typeof event.y === "number" && isFinite(event.y)) current.y = Math.max(0, event.y)
            else if (typeof event.fy === "number" && current.maxY > 0) current.y = clamp(event.fy, 0, 1) * current.maxY
            const pinned = current.maxY <= 0 || current.maxY - current.y <= FOLLOW_SLACK
            if (!current.dragging) {
              // Re-attach bottom following once the reader returns to the end. Detaching
              // upward is left to the native stick-bottom latch (or to a scrollbar drag).
              if (current.detached && pinned) {
                current.detached = false
                scrollCommand.Fire()
              } else if (!current.detached && !pinned) {
                current.detached = true
                scrollCommand.Fire()
              }
              if (current.targetIndex !== null) scheduleScrollTargetClear(sessionId, 140)
            }
            scrolled.Fire()
          }),
        },
        [body],
      )

      return ui.col({ key: "ott-panel", w: "full", h: "full", fill: "bg-base" }, [
        header,
        ui.divider({}),
        scroller,
      ])
    }

    return ui.box({ key: "ott-root", w: "full", h: "full", fill: "bg-base" }, [
      view.Memo("panel", panelVersion, buildPanel),
      view.Memo("scrollbar", scrollVersion, () => renderScrollbar(view, sessionId, panelHeight, segments, target)),
    ])
  }

  function renderScrollbar(view, sessionId, panelHeight, segments, target) {
    if (segments.length === 0) return null
    const state = states.get(sessionId)
    if (!state) return null
    const sc = state.scroll
    const metrics = scrollMetrics(state, panelHeight, segments, target)
    if (metrics.maxY < 1) return null

    const onDrag = view.Handler((event) => {
      if (!event || typeof event.phase !== "string") return
      const currentState = states.get(sessionId)
      if (!currentState) return
      const current = currentState.scroll
      const cur = scrollMetrics(currentState, panelHeight, segments, target)
      const rawY = typeof event.y === "number" && isFinite(event.y) ? event.y : undefined
      const localY =
        rawY !== undefined && rawY >= -24 && rawY <= cur.trackH + 24
          ? clamp(rawY, 0, cur.trackH)
          : typeof event.fy === "number" && isFinite(event.fy)
            ? clamp(event.fy, 0, 1) * cur.trackH
            : 0

      if (event.phase === "down") {
        current.dragging = true
        if (!current.detached) current.detached = true
        const thumbTopNow = (cur.trackH - cur.thumbH) * cur.frac
        if (localY >= thumbTopNow && localY <= thumbTopNow + cur.thumbH) {
          current.grabOffset = localY - thumbTopNow
          current.dragFrac = cur.frac
        } else {
          current.grabOffset = cur.thumbH / 2
          current.dragFrac = clamp((localY - current.grabOffset) / cur.maxTop, 0, 1)
        }
        cancelHandle(current.targetTimer)
        current.targetTimer = null
        const frac = current.dragFrac
        const direction = frac > cur.frac ? 1 : frac < cur.frac ? -1 : 0
        scrollCommand.Fire()
        // Pressing the thumb itself (direction 0) must not jump the list: the
        // linear thumb-to-row estimate is only applied once the pointer moves
        // or the track is clicked.
        if (direction !== 0) applyScrollDrag(sessionId, frac, direction, target)
        return
      }

      if (event.phase === "move") {
        if (!current.dragging) return
        const prev = clamp(current.dragFrac, 0, 1)
        const next = clamp((localY - current.grabOffset) / cur.maxTop, 0, 1)
        current.dragFrac = next
        const direction = next > prev ? 1 : next < prev ? -1 : 0
        if (direction !== 0) applyScrollDrag(sessionId, next, direction, target)
        else scrolled.Fire()
        return
      }

      if (event.phase === "up") {
        if (!current.dragging) return
        current.dragging = false
        const atBottom = current.dragFrac >= 0.995
        if (atBottom && current.detached) {
          current.detached = false
          scrollCommand.Fire()
        } else if (!atBottom && !current.detached) {
          current.detached = true
          scrollCommand.Fire()
        }
        scheduleScrollTargetClear(sessionId, 160)
        scrolled.Fire()
      }
    })

    const frac = sc.dragging ? clamp(sc.dragFrac, 0, 1) : metrics.frac
    const thumbTop = (metrics.trackH - metrics.thumbH) * frac

    return ui.box(
      {
        key: "ott-scrollbar",
        w: SCROLLBAR_WIDTH,
        h: metrics.trackH,
        pin: { right: 3, top: LIST_TOP + 8 },
        radius: SCROLLBAR_WIDTH / 2,
        fill: sc.dragging ? "surface-press" : "surface-2",
        hover: "surface-hover",
        raise: true,
        onDrag,
      },
      [
        ui.box({
          key: "ott-scroll-thumb",
          w: SCROLLBAR_THUMB_WIDTH,
          h: metrics.thumbH,
          pin: { left: 2, top: thumbTop },
          radius: SCROLLBAR_THUMB_WIDTH / 2,
          fill: sc.dragging ? "text-weak" : "border-strong",
          hover: "text-weak",
          disabled: true,
        }),
      ],
    )
  }

  function renderBlock(view, props) {
    const { segment, index, entry, folded, onToggle, onTranslate } = props
    const entryStatus = entry ? entry.status : undefined

    const metaChildren = [
      ui.iconButton({
        icon: folded ? "chevron-right" : "chevron-down",
        label: I18n.T(folded ? "block.expand" : "block.collapse"),
        variant: "ghost-muted",
        size: "small",
        expanded: !folded,
        onPress: view.Handler(onToggle),
      }),
      ui.text(index + 1, { size: 11, color: "text-weak", weight: "semibold" }),
      ui.text(formatTime(segment.created), { size: 11, color: "text-weak" }),
      ui.spacer({}),
    ]

    if (!entry) {
      metaChildren.push(
        ui.button({
          text: I18n.T("block.translate"),
          variant: "ghost-muted",
          size: "small",
          onPress: view.Handler(onTranslate),
        }),
      )
    } else if (entryStatus === "error") {
      metaChildren.push(
        ui.button({
          text: I18n.T("block.retry"),
          variant: "ghost-muted",
          size: "small",
          onPress: view.Handler(onTranslate),
        }),
      )
    }

    const content = []
    if (!folded) {
      if (entryStatus === "error") {
        content.push(
          ui.text(entry.error || I18n.T("block.failed"), { size: 12, color: "status-danger" }),
        )
      }
      if (entry && entry.status === "done" && typeof entry.text === "string") {
        content.push(ui.markdown({ source: entry.text, size: "small", selectable: true }))
      }
      if (entryStatus === "translating") {
        content.push(
          ui.row({ gap: 6, align: "center" }, [
            ui.loader({ size: 14 }),
            ui.text(I18n.T("block.translating"), { size: 12, color: "text-weak" }),
          ]),
        )
      }
    }

    return ui.row({ w: "full", gap: 10 }, [
      ui.box({ w: 2, fill: "border-base" }),
      ui.col({ grow: 1, minW: 0, gap: 4 }, [
        ui.row({ w: "full", gap: 6, align: "center" }, metaChildren),
        content.length ? ui.col({ w: "full", gap: 4 }, content) : null,
      ]),
    ].filter(Boolean))
  }

  // Settings ---------------------------------------------------------------

  function renderSettings(view) {
    const version = `${changed.Version()}|${prefsStore.Version()}|${I18n.Locale().id}`
    return view.Memo("settings", version, () => {
      const prefs = getPrefs()
      const targetOptions = TARGETS.some((item) => item.value === prefs.target)
        ? TARGETS
        : [{ value: prefs.target, label: prefs.target }, ...TARGETS]
      return ui.col({ w: "full", gap: 16, pb: 24 }, [
        ui.settingsList({ title: I18n.T("settings.section") }, [
          ui.settingsRow(
            {
              id: "reasoning-translate.target",
              title: I18n.T("settings.target"),
              description: I18n.T("settings.target.description"),
            },
            ui.select({
              value: prefs.target,
              options: targetOptions,
              onChange: view.Handler((event) => {
                if (typeof event.value === "string" && event.value) updatePrefs({ target: event.value })
              }),
            }),
          ),
          ui.settingsRow(
            {
              id: "reasoning-translate.auto",
              title: I18n.T("settings.auto"),
              description: I18n.T("settings.auto.description"),
            },
            ui.switch({
              checked: prefs.auto,
              onChange: view.Handler((event) => {
                updatePrefs({ auto: !!event.checked })
              }),
            }),
          ),
          ui.settingsRow(
            {
              id: "reasoning-translate.limit",
              title: I18n.T("settings.limit"),
              description: I18n.T("settings.limit.description"),
            },
            ui.select({
              value: String(prefs.limit),
              options: LIMITS,
              onChange: view.Handler((event) => {
                if (typeof event.value !== "string") return
                const value = Number(event.value)
                if (isFinite(value)) updatePrefs({ limit: Math.max(0, Math.floor(value)) })
              }),
            }),
          ),
        ]),
      ])
    })
  }

  // Contributions ----------------------------------------------------------

  ctx.AddPanel({
    id: "translate",
    title: I18n.T("panel.title"),
    description: I18n.T("panel.description"),
    order: 60,
    width: 440,
    launcher: true,
    fallback: true,
    mobile: {
      title: I18n.T("panel.title"),
      order: 60,
      kind: "menu",
    },
    onClose: (props) => {
      const closedId = props && props.sessionId ? props.sessionId : ""
      const state = closedId ? states.get(closedId) : undefined
      if (state) {
        cancelSessionTimers(closedId)
        cancelHandle(state.scroll.targetTimer)
        state.scroll.targetTimer = null
        state.scroll.dragging = false
        if (state.scroll.targetIndex !== null) {
          state.scroll.targetIndex = null
          scrollCommand.Fire()
        }
        // Force the auto-translate pass to run again when the panel reopens.
        state.autoVersion = ""
        touchState(state)
      }
      // Only drop the shared auto keys when this panel actually owned them;
      // another open panel may own them (e.g. split view switching sessions).
      if (!closedId || autoOwner === closedId) {
        autoOwner = ""
        autoKeys.clear()
      }
      changed.Fire()
    },
    render: renderPanel,
  })

  ctx.AddCommand({
    id: "toggle",
    title: I18n.T("command.toggle"),
    bind: "mod+alt+shift+t",
    requiresSession: true,
    enabled: () => !!Sessions.Routed(),
    run: () => {
      const session = Sessions.Routed()
      if (!session) return false
      Layout.TogglePanel("translate", { sessionId: session.id })
      return true
    },
  })

  ctx.AddSettingsPage({
    id: "reasoning-translate",
    title: I18n.T("settings.title"),
    description: I18n.T("settings.description"),
    entries: [
      {
        id: "reasoning-translate.target",
        title: I18n.T("settings.target"),
        description: I18n.T("settings.target.description"),
      },
      {
        id: "reasoning-translate.auto",
        title: I18n.T("settings.auto"),
        description: I18n.T("settings.auto.description"),
      },
      {
        id: "reasoning-translate.limit",
        title: I18n.T("settings.limit"),
        description: I18n.T("settings.limit.description"),
      },
    ],
    render: renderSettings,
  })
})
