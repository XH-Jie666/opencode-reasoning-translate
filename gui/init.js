const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const DEBOUNCE = 600
const PARALLEL = 2
const CACHE_MAX = 400
const CACHE_MAX_CHARS = 2000000
// Keep each page small: messages can contain large tool results (base64 images),
// and the GUI plugin runs in a VM with a fixed 64 MiB heap.
const PAGE_LIMIT = 5
// User prompts may carry base64 file attachments, so their pages are smaller.
const USER_PAGE_LIMIT = 3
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
const GROUP_HEADER_ESTIMATE = 36
const FOLLOW_SLACK = 28
// Keep a short single-line preview of each user message so a group header can
// tell the reader which prompt its reasoning blocks answer.
const USER_PREVIEW = 80
// Incremental user-message sync only looks at the newest prompts; small pages
// keep the request light even when a prompt carries a large attachment body.
const SYNC_PAGE_LIMIT = 3
const SYNC_MAX_PAGES = 5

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

function previewText(text) {
  if (typeof text !== "string") return ""
  const limit = USER_PREVIEW * 5
  const head = text.length > limit ? text.slice(0, limit) : text
  const flat = head.replace(/\s+/g, " ").trim()
  if (!flat) return ""
  if (flat.length > USER_PREVIEW) return `${flat.slice(0, USER_PREVIEW)}…`
  return text.length > limit ? `${flat}…` : flat
}

function compareUsers(left, right) {
  if (left.created !== right.created) return left.created - right.created
  if (left.id === right.id) return 0
  return left.id < right.id ? -1 : 1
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
  const optionReplace = typeof ctx.options.replace === "boolean" ? ctx.options.replace : false
  const defaultPrefs = { target: optionTarget, auto: true, limit: 30, replace: optionReplace }
  const prefsStore = Store.Value("prefs", defaultPrefs)

  function getPrefs() {
    const raw = prefsStore.Get()
    const storedTarget = raw && typeof raw.target === "string" ? raw.target.trim() : ""
    return {
      target: storedTarget || defaultPrefs.target,
      auto: raw && typeof raw.auto === "boolean" ? raw.auto : defaultPrefs.auto,
      limit: raw && typeof raw.limit === "number" && isFinite(raw.limit) ? Math.max(0, Math.floor(raw.limit)) : defaultPrefs.limit,
      replace: raw && typeof raw.replace === "boolean" ? raw.replace : defaultPrefs.replace,
    }
  }

  function updatePrefs(patch) {
    // prefsStore.Changed fires `changed` once; firing here too would redraw twice.
    prefsStore.Set(Object.assign({}, getPrefs(), patch))
  }

  // Keep the server half's stream replacement setting in sync with the GUI
  // prefs. The server also persists it, so a server-only reload keeps working.
  let syncedServerKey = ""
  let syncingServer = false

  function serverPrefsKey(prefs) {
    return `${prefs.target}\u0000${prefs.replace ? "1" : "0"}`
  }

  function syncServerPrefs() {
    if (syncingServer) return
    const prefs = getPrefs()
    const key = serverPrefsKey(prefs)
    if (key === syncedServerKey) return
    syncingServer = true
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync("reasoning-translate", "configure", {
          target: prefs.target,
          replace: prefs.replace,
        })
        if (res && res.ok) syncedServerKey = key
      } catch {
      } finally {
        syncingServer = false
      }
      // If the prefs changed while the request was in flight, send the latest
      // values now instead of leaving the server on the older ones until the
      // next UI event.
      if (serverPrefsKey(getPrefs()) !== key) syncServerPrefs()
    })
  }

  prefsStore.Changed.Connect(() => {
    changed.Fire()
    syncServerPrefs()
  })
  syncServerPrefs()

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
  /** Groups (one per user message) the user folded, kept for the lifetime of the window. */
  const collapsedGroups = new Set()
  let groupCollapsedVersion = 0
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
        // User messages anchor the groups. Only their id/time/preview is kept.
        users: [],
        userIndex: new Map(),
        userNextCursor: null,
        userPendingPath: null,
        userPagesLoaded: 0,
        userSyncTimer: null,
        userSyncRunning: false,
        userSyncQueued: false,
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
        groupsCache: null,
        rowsCache: null,
        rowsRevision: -1,
        rowsLive: -1,
        rowsGroupVersion: -1,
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
    cancelHandle(state.userSyncTimer)
    state.userSyncTimer = null
    cancelHandle(state.scroll.targetTimer)
    state.scroll.targetTimer = null
    state.groupsCache = null
    state.rowsCache = null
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

  /** Same pagination as messagePath, for the user messages that delimit the groups. */
  function userMessagePath(sessionId, cursor) {
    const base = messageBase(sessionId)
    if (cursor) return `${base}?type=user&limit=${USER_PAGE_LIMIT}&cursor=${Server.EncodeUri(cursor)}`
    return `${base}?type=user&order=asc&limit=${USER_PAGE_LIMIT}`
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

  /** Apply one user message to the session state, keeping only its id, time and a short preview. */
  function applyUser(state, raw) {
    if (!raw || typeof raw !== "object" || raw.type !== "user" || typeof raw.id !== "string") return false
    const load = state.load
    if (load && load.reset && !load.userSeen.has(raw.id)) {
      load.userSeen.add(raw.id)
      load.userOrder.push(raw.id)
    }
    const created = raw.time && typeof raw.time.created === "number" ? raw.time.created : 0
    const preview = previewText(raw.text)
    const existing = state.userIndex.get(raw.id)
    if (!existing) {
      const user = { id: raw.id, created, preview }
      state.users.push(user)
      state.userIndex.set(raw.id, user)
      return true
    }
    if (existing.created !== created || existing.preview !== preview) {
      existing.created = created
      existing.preview = preview
      return true
    }
    return false
  }

  function pageCursor(res) {
    const json = res.json && typeof res.json === "object" ? res.json : null
    const cursor = json && json.cursor && typeof json.cursor === "object" ? json.cursor : null
    return cursor && typeof cursor.next === "string" && cursor.next ? cursor.next : null
  }

  /** Parse one page of split items (or a plain JSON list), calling `apply` for every item. */
  function applyPaged(res, apply) {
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
        if (apply(raw)) changedAny = true
        raw = null
      }
    } else {
      // Fallback for hosts that do not split list answers.
      const json = res.json
      const data = Array.isArray(json && json.data) ? json.data : Array.isArray(json) ? json : []
      count = data.length
      for (const raw of data) {
        if (apply(raw)) changedAny = true
      }
    }
    return { count, changedAny, next: pageCursor(res) }
  }

  /** Parse one page of split items, keeping only compact reasoning messages. */
  function applyPage(state, res) {
    const page = applyPaged(res, (raw) => applyMessage(state, raw))
    if (page.changedAny) {
      state.revision++
      state.segmentsCache = null
    }
    return { count: page.count, next: page.next }
  }

  /** Parse one page of split items, keeping only compact user message anchors. */
  function applyUserPage(state, res) {
    const page = applyPaged(res, (raw) => applyUser(state, raw))
    if (page.changedAny) {
      state.revision++
      state.segmentsCache = null
    }
    return { count: page.count, next: page.next }
  }

  /** Finish a full refresh: drop messages that no longer exist and restore API order. */
  function finalizeLoad(state) {
    const load = state.load
    state.load = null
    if (!load || !load.reset) return
    let changedAny = false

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
      changedAny = true
    }

    for (const user of state.users) {
      if (!load.userSeen.has(user.id)) state.userIndex.delete(user.id)
    }
    const orderedUsers = []
    for (const id of load.userOrder) {
      const user = state.userIndex.get(id)
      if (user) orderedUsers.push(user)
    }
    // Group ownership is resolved by (created, id), so keep the anchors in that order.
    orderedUsers.sort(compareUsers)
    const previousUsers = state.users
    let usersChanged = orderedUsers.length !== previousUsers.length
    if (!usersChanged) {
      for (let index = 0; index < orderedUsers.length; index++) {
        if (orderedUsers[index] !== previousUsers[index]) {
          usersChanged = true
          break
        }
      }
    }
    if (usersChanged) {
      state.users = orderedUsers
      changedAny = true
    }

    if (changedAny) {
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
    if (state.loading || state.pendingPath || state.userPendingPath) {
      state.reloadQueued = true
      if (full) state.reloadFullQueued = true
      requestRedraw()
      return
    }

    // Refresh when already loaded; resume an interrupted first load from its cursor.
    const reset = !!full || state.loaded || (state.messages.length === 0 && state.users.length === 0)
    state.attempt++
    const attempt = state.attempt
    state.loading = true
    state.error = ""
    state.pagesLoaded = 0
    state.userPagesLoaded = 0
    state.load = reset
      ? { reset: true, seen: new Set(), order: [], userSeen: new Set(), userOrder: [] }
      : { reset: false, seen: null, order: null, userSeen: null, userOrder: null }
    if (reset) {
      state.nextCursor = null
      state.userNextCursor = null
      invalidateSessionMessages(sessionId)
    }
    // A user-message sync scheduled while this load runs is replayed once it settles.
    if (state.userSyncTimer) {
      cancelHandle(state.userSyncTimer)
      state.userSyncTimer = null
      state.userSyncQueued = true
    }
    state.pendingPath = messagePath(sessionId, reset ? null : state.nextCursor)
    state.userPendingPath = userMessagePath(sessionId, reset ? null : state.userNextCursor)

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

  /**
   * Drive the paginated Server.Resource reads during render, one small page at a
   * time. Assistant reasoning and user message anchors are paged alternately so
   * neither list is stuck waiting behind the other.
   */
  function pumpLoad(sessionId) {
    const state = states.get(sessionId)
    if (!state || (!state.pendingPath && !state.userPendingPath)) return
    for (let guard = 0; guard < 12 && (state.pendingPath || state.userPendingPath); guard++) {
      const takeUser =
        !!state.userPendingPath && (!state.pendingPath || state.userPagesLoaded <= state.pagesLoaded)
      const path = takeUser ? state.userPendingPath : state.pendingPath
      const res = Server.Resource(path, state.attempt, true)
      if (!res || res.status === "loading") return
      if (res.status === "error") {
        const retryFull = state.reloadFullQueued
        const retry = state.reloadQueued
        state.pendingPath = null
        state.userPendingPath = null
        state.loading = false
        state.load = null
        state.reloadQueued = false
        state.reloadFullQueued = false
        if (!state.loaded) state.error = res.error || "Request failed"
        else {
          state.nextCursor = null
          state.userNextCursor = null
        }
        releasePage(path)
        if (retry) scheduleRefresh(sessionId, 500, retryFull)
        return
      }

      if (takeUser) {
        const page = applyUserPage(state, res)
        state.userPagesLoaded++
        state.userNextCursor = page.count > 0 ? page.next : null
        releasePage(path)
        const done = page.count === 0 || !page.next || state.userPagesLoaded >= MAX_PAGES
        state.userPendingPath = done ? null : userMessagePath(sessionId, page.next)
      } else {
        const page = applyPage(state, res)
        state.pagesLoaded++
        state.nextCursor = page.count > 0 ? page.next : null
        releasePage(path)
        const done = page.count === 0 || !page.next || state.pagesLoaded >= MAX_PAGES
        state.pendingPath = done ? null : messagePath(sessionId, page.next)
      }

      if (!state.pendingPath && !state.userPendingPath) {
        finalizeLoad(state)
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
        flushQueuedUserSync(sessionId, state)
        return
      }
    }
    if (state.pendingPath || state.userPendingPath) requestRedraw()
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
        const messageCreated =
          (message.time && typeof message.time.created === "number" && message.time.created) || created
        const segment = { id: segmentId, text, trimmed, created, messageID: message.id, messageCreated }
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
        messageID: live.messageID,
        messageCreated: live.created,
        live: true,
      })
    }
    extras.sort((left, right) => left.created - right.created)
    for (const extra of extras) segments.push(extra)
    return segments
  }

  /**
   * Index of the last user message created before `segment`'s assistant message,
   * or -1 when the segment predates every loaded user message. Message ids are
   * time ordered, so they break ties within the same millisecond.
   */
  function groupOwnerIndex(users, segment) {
    const at = segment.messageCreated || segment.created || 0
    const id = typeof segment.messageID === "string" ? segment.messageID : ""
    let lo = 0
    let hi = users.length - 1
    let found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const user = users[mid]
      const before = user.created < at || (user.created === at && (!id || user.id < id))
      if (before) {
        found = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return found
  }

  /** Split reasoning segments into one group per user message that has reasoning. */
  function buildGroups(sessionId, state, segments) {
    const groups = []
    if (!segments.length) return groups
    const users = state.users
    let current = null
    let turn = 0
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index]
      const ownerIndex = users.length ? groupOwnerIndex(users, segment) : -1
      const owner = ownerIndex >= 0 ? users[ownerIndex] : null
      const key = owner ? owner.id : `start:${sessionId}`
      if (!current || current.key !== key) {
        if (owner) turn++
        current = {
          key,
          turn: owner ? turn : 0,
          created: owner ? owner.created : 0,
          preview: owner ? owner.preview : "",
          segments: [],
          firstIndex: index,
        }
        groups.push(current)
      }
      current.segments.push(segment)
    }
    return groups
  }

  /** Flatten groups and their visible segments into virtual list rows. */
  function buildRows(groups) {
    const rows = []
    for (const group of groups) {
      const folded = collapsedGroups.has(group.key)
      rows.push({ kind: "group", key: `group:${group.key}`, group })
      if (folded) continue
      for (let offset = 0; offset < group.segments.length; offset++) {
        const segment = group.segments[offset]
        rows.push({ kind: "segment", key: segment.id, segment, index: group.firstIndex + offset, group })
      }
    }
    return rows
  }

  /** Rebuild segments and their groups when messages, user anchors or live text changed. */
  function ensureDerived(state, sessionId) {
    if (!state.segmentsCache || state.segmentsRevision !== state.revision || state.segmentsLive !== state.liveRevision) {
      state.segmentsCache = buildSegments(sessionId)
      state.groupsCache = buildGroups(sessionId, state, state.segmentsCache)
      state.segmentsRevision = state.revision
      state.segmentsLive = state.liveRevision
    }
    return state.segmentsCache
  }

  function currentGroups(state, sessionId) {
    ensureDerived(state, sessionId)
    return state.groupsCache || []
  }

  function getRows(state, groups) {
    if (
      !state.rowsCache ||
      state.rowsRevision !== state.revision ||
      state.rowsLive !== state.liveRevision ||
      state.rowsGroupVersion !== groupCollapsedVersion
    ) {
      state.rowsCache = buildRows(groups)
      state.rowsRevision = state.revision
      state.rowsLive = state.liveRevision
      state.rowsGroupVersion = groupCollapsedVersion
    }
    return state.rowsCache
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

  function estimateContentHeight(rows, target) {
    let height = 20
    for (const row of rows) {
      if (row.kind === "group") {
        height += GROUP_HEADER_ESTIMATE + ROW_GAP
        continue
      }
      const segment = row.segment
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

  function scrollMetrics(state, panelHeight, rows, target) {
    const sc = state.scroll
    const viewportH = Math.max(40, panelHeight - LIST_TOP)
    const trackH = Math.max(SCROLLBAR_MIN_THUMB, viewportH - 16)
    let maxY = sc.known ? sc.maxY : 0
    if (!sc.known) {
      const estimated = estimateContentHeight(rows, target)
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
      if (existing && existing.status === "translating") continue
      if (!job.retranslate && existing && existing.status === "done") continue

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

  /**
   * Queue a translation job. `retranslate` lets an explicit "translate again"
   * replace an existing translation and asks the server to skip its cache; a
   * normal job leaves done blocks alone.
   */
  function enqueue(job, retranslate) {
    const existing = translations.get(job.key)
    if (existing && existing.status === "translating") return
    if (!retranslate && existing && existing.status === "done") return
    if (queuedKeys.has(job.key) || runningKeys.has(job.key)) return
    forgetEvicted(job.key)
    queue.push(retranslate ? { key: job.key, source: job.source, target: job.target, retranslate: true } : job)
    queuedKeys.add(job.key)
    pump()
    // A job still waiting for a concurrency slot has no entry yet; redraw so it
    // shows as translating instead of still offering its Translate button.
    if (queuedKeys.has(job.key)) changed.Fire()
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
      const input = { text: job.source, target: job.target }
      if (job.retranslate) input.fresh = true
      const res = await Server.RpcAsync("reasoning-translate", "translate", input)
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

  function cancelSegmentTimer(segmentId) {
    const current = timers.get(segmentId)
    if (!current) return
    cancelHandle(current.handle)
    timers.delete(segmentId)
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
      cancelSegmentTimer(segmentId)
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

  /** Left chevron of a group: folds or unfolds the whole group. */
  function toggleGroupCollapsed(groupKey) {
    if (collapsedGroups.has(groupKey)) collapsedGroups.delete(groupKey)
    else collapsedGroups.add(groupKey)
    groupCollapsedVersion++
    changed.Fire()
  }

  /** Look up the current version of a group when one of its header buttons is pressed. */
  function findGroup(sessionId, groupKey) {
    const state = states.get(sessionId)
    if (!state) return undefined
    return currentGroups(state, sessionId).find((item) => item.key === groupKey)
  }

  /** Right button of a group: folds or unfolds every block inside it. */
  function toggleGroupBlocks(sessionId, groupKey) {
    const group = findGroup(sessionId, groupKey)
    if (!group || !group.segments.length) return
    const allCollapsed = group.segments.every((segment) => collapsed.has(segment.id))
    if (allCollapsed) {
      for (const segment of group.segments) collapsed.delete(segment.id)
    } else {
      for (const segment of group.segments) collapsed.add(segment.id)
    }
    collapsedVersion++
    // Toggling the blocks of a folded group also opens the group so the result is visible.
    if (collapsedGroups.delete(groupKey)) groupCollapsedVersion++
    changed.Fire()
  }

  /** Global button: folds or unfolds every group, leaving each block's own fold state alone. */
  function toggleCollapseAllGroups(sessionId) {
    const state = states.get(sessionId)
    if (!state) return
    const groups = currentGroups(state, sessionId)
    if (!groups.length) return
    const allCollapsed = groups.every((group) => collapsedGroups.has(group.key))
    if (allCollapsed) {
      for (const group of groups) collapsedGroups.delete(group.key)
    } else {
      for (const group of groups) collapsedGroups.add(group.key)
    }
    groupCollapsedVersion++
    changed.Fire()
  }

  function flushQueuedUserSync(sessionId, state) {
    if (!state.userSyncQueued) return
    state.userSyncQueued = false
    scheduleUserSync(sessionId, 120)
  }

  /**
   * When the inbox delivers a new prompt (or a fresh turn starts streaming
   * reasoning) read the newest user messages in small pages until an already
   * known one is reached. This only makes the new group header appear as soon
   * as the answer starts streaming; the regular full refresh still runs on its
   * own schedule.
   */
  function scheduleUserSync(sessionId, delayMs) {
    const state = states.get(sessionId)
    if (!state) return
    if (!state.loaded || state.loading || state.pendingPath || state.userPendingPath) {
      if (state.started) state.userSyncQueued = true
      return
    }
    if (state.userSyncTimer) return
    state.userSyncTimer = task.delay(Math.max(0.01, (delayMs || 0) / 1000), () => {
      state.userSyncTimer = null
      syncUsers(sessionId)
    })
  }

  function syncUsers(sessionId) {
    const state = states.get(sessionId)
    if (!state || !state.loaded) return
    if (state.loading || state.pendingPath || state.userPendingPath) {
      state.userSyncQueued = true
      return
    }
    if (state.userSyncRunning) {
      state.userSyncQueued = true
      return
    }
    state.userSyncRunning = true
    const attempt = state.attempt
    task.spawn(async () => {
      let changedAny = false
      try {
        const base = messageBase(sessionId)
        let cursor = null
        const fresh = []
        for (let page = 0; page < SYNC_MAX_PAGES; page++) {
          // Cursor pages omit `order`; the cursor carries the direction.
          const path = cursor
            ? `${base}?type=user&limit=${SYNC_PAGE_LIMIT}&cursor=${Server.EncodeUri(cursor)}`
            : `${base}?type=user&order=desc&limit=${SYNC_PAGE_LIMIT}`
          const res = await Server.RequestAsync("GET", path)
          if (states.get(sessionId) !== state || state.attempt !== attempt || !state.loaded) return
          if (state.loading || state.pendingPath || state.userPendingPath) {
            state.userSyncQueued = true
            return
          }
          if (!res || !res.ok) break
          const json = res.json && typeof res.json === "object" ? res.json : null
          const data = json && Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : []
          let known = false
          for (const raw of data) {
            if (!raw || raw.type !== "user" || typeof raw.id !== "string") continue
            if (state.userIndex.has(raw.id)) {
              known = true
              continue
            }
            const created = raw.time && typeof raw.time.created === "number" ? raw.time.created : 0
            fresh.push({ id: raw.id, created, preview: previewText(raw.text) })
          }
          const next =
            json && json.cursor && typeof json.cursor.next === "string" && json.cursor.next ? json.cursor.next : null
          if (known || !next || data.length === 0) break
          cursor = next
        }
        for (const user of fresh) {
          if (state.userIndex.has(user.id)) continue
          state.users.push(user)
          state.userIndex.set(user.id, user)
          changedAny = true
        }
        if (changedAny) {
          state.users.sort(compareUsers)
          state.revision++
          state.segmentsCache = null
        }
      } catch {
      } finally {
        state.userSyncRunning = false
        if (states.get(sessionId) === state && state.userSyncQueued) {
          state.userSyncQueued = false
          scheduleUserSync(sessionId, 120)
        }
      }
      if (changedAny) requestRedraw()
    })
  }

  /** Translate or retry one block now; blocks that already have a translation are skipped. */
  function translateSegment(sessionId, segment) {
    const source = segment.trimmed
    if (!source) return
    const target = getPrefs().target
    const key = contentKey(source, target)
    scheduleTranslation(segment.id, sessionId, key, source, target, true, true)
  }

  function translateAll(sessionId) {
    for (const segment of buildSegments(sessionId)) translateSegment(sessionId, segment)
  }

  /** Group button: translate every block in the group that has no translation yet (or failed). */
  function translateGroup(sessionId, groupKey) {
    const group = findGroup(sessionId, groupKey)
    if (!group) return
    for (const segment of group.segments) translateSegment(sessionId, segment)
  }

  function retrySegment(sessionId, segment) {
    translateSegment(sessionId, segment)
  }

  /** Block button for a translated block: request a fresh translation and replace the old result. */
  function retranslateSegment(sessionId, segment) {
    const source = segment.trimmed
    if (!source) return
    const target = getPrefs().target
    const key = contentKey(source, target)
    const existing = translations.get(key)
    if (existing && existing.status === "translating") return
    // An explicit retranslation wins over a pending automatic debounce for this block.
    cancelSegmentTimer(segment.id)
    enqueue({ key, source, target }, true)
  }

  /** Whether a group still has a block with no finished translation for `target`. */
  function groupCanTranslate(group, target) {
    for (const segment of group.segments) {
      const key = segment.trimmed ? segmentKey(segment, target) : ""
      if (!key) continue
      const entry = translations.get(key)
      if (!entry) {
        // A queued or running job already covers this block even before its entry appears.
        if (queuedKeys.has(key) || runningKeys.has(key)) continue
        return true
      }
      if (entry.status === "error") return true
    }
    return false
  }

  // Events -----------------------------------------------------------------

  // A user prompt delivered from the inbox starts a new group; pick it up before
  // the first reasoning event so the streaming block already lands in it.
  Server.OnEvent("session.inbox.delivered").Connect((event) => {
    if (!event || !event.data) return
    const sessionId = event.data.sessionID
    if (typeof sessionId !== "string") return
    scheduleUserSync(sessionId, 60)
  })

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

    // The first live block of a turn (no other live blocks around) means a new
    // answer has started: its user prompt may be new too. Further tool calls in
    // the same turn reuse the same user group and need no extra user request.
    const beginLive = (target) => {
      if (target.live.size === 0) scheduleUserSync(sessionId, 120)
      target.live.set(key, {
        messageID,
        ordinal,
        text: "",
        created: typeof event.created === "number" ? event.created : Date.now(),
        ended: false,
      })
    }

    if (event.type === "session.reasoning.started") {
      if (!live) beginLive(state)
      return
    }

    if (event.type === "session.reasoning.delta") {
      if (!live) {
        beginLive(state)
        live = state.live.get(key)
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
        beginLive(state)
        live = state.live.get(key)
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
    let groups = []
    let rows = []
    if (state.loaded) {
      segments = ensureDerived(state, sessionId)
      groups = state.groupsCache || []
      rows = getRows(state, groups)
    }
    sc.count = rows.length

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
      groupCollapsedVersion,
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
      groupCollapsedVersion,
      prefsStore.Version(),
      localeId,
      sessionId,
      panelHeight,
      rows.length,
      sc.dragging ? 1 : 0,
      sc.detached ? 1 : 0,
    ].join("|")

    const buildPanel = () => {
      const currentSegments = segments
      const currentGroups = groups
      const currentRows = rows
      const currentTarget = target
      let done = 0
      for (const segment of currentSegments) {
        if (!segment.trimmed) continue
        const entry = translations.get(segmentKey(segment, currentTarget))
        if (entry && entry.status === "done") done++
      }

      // The header button folds/unfolds whole groups only; each block keeps its own fold state.
      const allCollapsed =
        currentGroups.length > 0 && currentGroups.every((group) => collapsedGroups.has(group.key))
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
            disabled: currentGroups.length === 0,
            onPress: view.Handler(() => toggleCollapseAllGroups(sessionId)),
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
          count: currentRows.length,
          estimatedRowHeight: ROW_ESTIMATE,
          version: `${localeId}|${currentTarget}|${changed.Version()}|${state.revision}|${state.liveRevision}|${collapsedVersion}|${groupCollapsedVersion}`,
          gap: ROW_GAP,
          rowKey: (index) => {
            const row = currentRows[index]
            return row ? row.key : String(index)
          },
          onVisibleRows: view.Handler((event) => {
            if (typeof event.first === "number" && typeof event.last === "number") {
              state.visibleRows.first = event.first
              state.visibleRows.last = event.last
              state.visibleRows.known = true
            }
          }),
          renderRow: (index) => {
            const row = currentRows[index]
            if (!row) return ui.box({})
            if (row.kind === "group") {
              const group = row.group
              const folded = collapsedGroups.has(group.key)
              const blocksCollapsed =
                group.segments.length > 0 && group.segments.every((segment) => collapsed.has(segment.id))
              return renderGroup(view, {
                group,
                folded,
                blocksCollapsed,
                canTranslate: groupCanTranslate(group, currentTarget),
                onToggle: () => toggleGroupCollapsed(group.key),
                onToggleBlocks: () => toggleGroupBlocks(sessionId, group.key),
                onTranslate: () => translateGroup(sessionId, group.key),
              })
            }
            const segment = row.segment
            const key = segment.trimmed ? segmentKey(segment, currentTarget) : ""
            const entry = key ? translations.get(key) : undefined
            return renderBlock(view, {
              segment,
              index: row.index,
              entry,
              // A job waiting for a concurrency slot has no entry yet; show it as translating.
              pending: !!key && (queuedKeys.has(key) || runningKeys.has(key)),
              folded: collapsed.has(segment.id),
              onToggle: () => toggleCollapsed(segment.id),
              onTranslate: () => retrySegment(sessionId, segment),
              onRetranslate: () => retranslateSegment(sessionId, segment),
            })
          },
        }
        if (sc.targetIndex !== null && currentRows.length > 0) {
          listProps.scrollToIndex = clamp(sc.targetIndex, 0, currentRows.length - 1)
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
      view.Memo("scrollbar", scrollVersion, () => renderScrollbar(view, sessionId, panelHeight, rows, target)),
    ])
  }

  function renderScrollbar(view, sessionId, panelHeight, rows, target) {
    if (rows.length === 0) return null
    const state = states.get(sessionId)
    if (!state) return null
    const sc = state.scroll
    const metrics = scrollMetrics(state, panelHeight, rows, target)
    if (metrics.maxY < 1) return null

    const onDrag = view.Handler((event) => {
      if (!event || typeof event.phase !== "string") return
      const currentState = states.get(sessionId)
      if (!currentState) return
      const current = currentState.scroll
      const cur = scrollMetrics(currentState, panelHeight, rows, target)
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

  /**
   * A group header: the left chevron folds/unfolds the whole group; the right
   * buttons translate the blocks of the group and fold/unfold every block in it.
   */
  function renderGroup(view, props) {
    const { group, folded, blocksCollapsed, canTranslate, onToggle, onToggleBlocks, onTranslate } = props
    const title = group.turn > 0 ? I18n.T("group.title", { index: group.turn }) : I18n.T("group.start")
    return ui.row(
      { w: "full", gap: 6, align: "center", px: 8, py: 4, fill: "surface-2", radius: 6 },
      [
        ui.iconButton({
          icon: folded ? "chevron-right" : "chevron-down",
          label: I18n.T(folded ? "group.expand" : "group.collapse"),
          variant: "ghost-muted",
          size: "small",
          expanded: !folded,
          onPress: view.Handler(onToggle),
        }),
        ui.text(title, { size: 12, weight: "semibold", noWrap: true }),
        group.preview
          ? ui.text(group.preview, { size: 11, color: "text-weak", noWrap: true, truncate: true, grow: 1, minW: 0 })
          : ui.spacer({}),
        ui.text(I18n.T("group.count", { n: group.segments.length }), { size: 11, color: "text-weak", noWrap: true }),
        ui.button({
          text: I18n.T("group.translateBlocks"),
          help: I18n.T("group.translateBlocksHelp"),
          variant: "ghost-muted",
          size: "small",
          disabled: !canTranslate,
          onPress: view.Handler(onTranslate),
        }),
        ui.button({
          text: I18n.T(blocksCollapsed ? "group.expandBlocks" : "group.collapseBlocks"),
          help: I18n.T(blocksCollapsed ? "group.expandBlocksHelp" : "group.collapseBlocksHelp"),
          variant: "ghost-muted",
          size: "small",
          onPress: view.Handler(onToggleBlocks),
        }),
      ],
    )
  }

  function renderBlock(view, props) {
    const { segment, index, entry, folded, pending, onToggle, onTranslate, onRetranslate } = props
    // Queued jobs have no translation entry yet but are already on their way.
    const entryStatus = entry ? entry.status : pending ? "translating" : undefined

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

    if (!entry && entryStatus !== "translating") {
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
    } else if (entryStatus === "done") {
      metaChildren.push(
        ui.button({
          text: I18n.T("block.retranslate"),
          variant: "ghost-muted",
          size: "small",
          onPress: view.Handler(onRetranslate),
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

    return ui.row({ w: "full", gap: 10, pl: 8 }, [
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
              id: "reasoning-translate.replace",
              title: I18n.T("settings.replace"),
              description: I18n.T("settings.replace.description"),
            },
            ui.switch({
              checked: prefs.replace,
              onChange: view.Handler((event) => {
                updatePrefs({ replace: !!event.checked })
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
        cancelHandle(state.userSyncTimer)
        state.userSyncTimer = null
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
        id: "reasoning-translate.replace",
        title: I18n.T("settings.replace"),
        description: I18n.T("settings.replace.description"),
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
