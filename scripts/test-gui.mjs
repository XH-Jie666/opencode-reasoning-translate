// Offline tests for the GUI half (gui/init.js): grouping, group/block folding
// and live user-message sync. The OpenCode window APIs are mocked, so no
// Desktop instance or server is needed.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"

const initSource = readFileSync(new URL("../gui/init.js", import.meta.url), "utf8")
const locale = JSON.parse(readFileSync(new URL("../gui/locales/en.json", import.meta.url), "utf8"))

const realSettle = () => new Promise((resolve) => setTimeout(resolve, 0))

function createSignal() {
  let version = 0
  const listeners = []
  return {
    Fire(...args) {
      version++
      for (const listener of [...listeners]) listener(...args)
    },
    Connect(listener) {
      listeners.push(listener)
    },
    Version() {
      return version
    },
  }
}

function createVirtualTask() {
  let now = 0
  let seq = 0
  const timers = new Map()
  const errors = []
  return {
    errors,
    spawn(fn) {
      try {
        const result = fn()
        if (result && typeof result.catch === "function") result.catch((error) => errors.push(error))
        return result
      } catch (error) {
        errors.push(error)
      }
    },
    defer(fn) {
      queueMicrotask(() => {
        try {
          fn()
        } catch (error) {
          errors.push(error)
        }
      })
    },
    delay(seconds, fn) {
      const id = ++seq
      const at = now + Math.max(1, Math.round((seconds || 0) * 1000))
      const handle = {
        cancel() {
          timers.delete(id)
        },
      }
      timers.set(id, { at, seq: id, fn, handle })
      return handle
    },
    wait() {
      return Promise.resolve()
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let next = null
        for (const timer of timers.values()) {
          if (timer.at > target) continue
          if (!next || timer.at < next.at || (timer.at === next.at && timer.seq < next.seq)) next = timer
        }
        if (!next) break
        timers.delete(next.seq)
        now = next.at
        try {
          next.fn()
        } catch (error) {
          errors.push(error)
        }
      }
      now = target
      return now
    },
    pending() {
      return timers.size
    },
  }
}

function rawUser(user) {
  return {
    id: user.id,
    type: "user",
    metadata: {},
    time: { created: user.created },
    text: user.text || "",
  }
}

function rawAssistant(message) {
  return {
    id: message.id,
    type: "assistant",
    time: { created: message.created },
    content: (message.parts || []).map((part) => {
      if (part.type === "reasoning") {
        const out = { type: "reasoning", text: part.text }
        if (typeof part.created === "number") out.time = { created: part.created }
        return out
      }
      return part
    }),
  }
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
}

function decodeCursor(cursor) {
  return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
}

function createUi() {
  const node = (type) => (props, children) => {
    const list = Array.isArray(children) ? children : children === undefined || children === null ? [] : [children]
    return { type, props: props || {}, children: list.filter(Boolean) }
  }
  const ui = {
    row: node("row"),
    col: node("col"),
    box: node("box"),
    text(value, props) {
      return { type: "text", value, props: props || {}, children: [] }
    },
    spacer: (props) => ({ type: "spacer", props: props || {}, children: [] }),
    divider: (props) => ({ type: "divider", props: props || {}, children: [] }),
    loader: (props) => ({ type: "loader", props: props || {}, children: [] }),
    button: (props) => ({ type: "button", props: props || {}, children: [] }),
    iconButton: (props) => ({ type: "iconButton", props: props || {}, children: [] }),
    markdown: (props) => ({ type: "markdown", props: props || {}, children: [] }),
    virtualList: (props) => ({ type: "virtualList", props: props || {}, children: [] }),
    settingsList: node("settingsList"),
    settingsRow: (props, children) => ({ type: "settingsRow", props: props || {}, children: [children].flat().filter(Boolean) }),
    select: (props) => ({ type: "select", props: props || {}, children: [] }),
    switch: (props) => ({ type: "switch", props: props || {}, children: [] }),
  }
  return ui
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return
  visit(node)
  if (Array.isArray(node.children)) for (const child of node.children) walk(child, visit)
}

function findNode(root, predicate) {
  let found = null
  walk(root, (node) => {
    if (!found && predicate(node)) found = node
  })
  return found
}

function textValues(node) {
  const values = []
  walk(node, (item) => {
    if (item.type === "text") values.push(String(item.value))
  })
  return values
}

function iconButtons(node) {
  const out = []
  walk(node, (item) => {
    if (item.type === "iconButton") out.push(item)
  })
  return out
}

function buttons(node) {
  const out = []
  walk(node, (item) => {
    if (item.type === "button") out.push(item)
  })
  return out
}

function buttonByText(node, text) {
  return buttons(node).find((button) => button.props.text === text) || null
}

function createHarness(options = {}) {
  const sessionId = options.sessionId || "ses_test"
  const db = {
    users: (options.users || []).slice(),
    assistants: (options.assistants || []).slice(),
    revert: undefined,
  }
  const task = createVirtualTask()
  const ui = createUi()
  const session = { id: sessionId, messagesVersion: 1, busy: false }
  const sessionsChanged = createSignal()
  const eventSignals = new Map()
  const prefsSignal = createSignal()
  const prefs = Object.assign({ target: "zh-Hans", auto: false, limit: 30, replace: false }, options.prefs || {})
  let prefsVersion = 0
  const resourceWaiting = new Set()
  const resourceReady = new Set()
  let panel = null
  let rpcCalls = []
  let requestCalls = []
  const errors = []
  const behavior = { failTranslate: null, holdTranslate: false }
  const heldTranslations = []
  let translateCount = 0

  function messagePage(path) {
    const url = new URL(path, "http://localhost")
    const type = url.searchParams.get("type") || "all"
    const limit = Number(url.searchParams.get("limit") || 20)
    const order = url.searchParams.get("order") || "asc"
    const cursor = url.searchParams.get("cursor")
    // Mirrors the real server: a cursor already carries its order.
    if (cursor && url.searchParams.has("order")) throw new Error("Cursor cannot be combined with order")
    let rawList
    if (type === "user") rawList = db.users.map(rawUser)
    else if (type === "assistant") rawList = db.assistants.map(rawAssistant)
    else {
      rawList = [...db.users.map(rawUser), ...db.assistants.map(rawAssistant)].sort((a, b) => {
        if (a.time.created !== b.time.created) return a.time.created - b.time.created
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })
    }
    let items
    let next = null
    let previous = null
    if (!cursor) {
      if (order === "desc") {
        const end = rawList.length
        const begin = Math.max(0, end - limit)
        items = rawList.slice(begin, end).reverse()
        if (begin > 0) next = encodeCursor({ offset: begin, dir: "desc", type })
      } else {
        items = rawList.slice(0, limit)
        if (rawList.length > limit) next = encodeCursor({ offset: limit, dir: "asc", type })
      }
    } else {
      const state = decodeCursor(cursor)
      if (state.dir === "desc") {
        const end = state.offset
        const begin = Math.max(0, end - limit)
        items = rawList.slice(begin, end).reverse()
        if (begin > 0) next = encodeCursor({ offset: begin, dir: "desc", type })
      } else {
        const begin = state.offset
        items = rawList.slice(begin, begin + limit)
        if (begin + limit < rawList.length) next = encodeCursor({ offset: begin + limit, dir: "asc", type })
      }
    }
    return { data: items, cursor: { previous, next } }
  }

  function resource(path) {
    if (resourceReady.has(path)) {
      resourceReady.delete(path)
      const page = messagePage(path)
      return {
        status: "ok",
        items: page.data.map((raw) => ({ text: JSON.stringify(raw) })),
        json: { data: page.data, cursor: page.cursor },
      }
    }
    resourceWaiting.add(path)
    return { status: "loading" }
  }

  function onEvent(prefix) {
    if (!eventSignals.has(prefix)) eventSignals.set(prefix, createSignal())
    return eventSignals.get(prefix)
  }

  const Server = {
    EncodeUri: (text) => encodeURIComponent(text),
    Invalidate: () => {},
    Resource: (path) => resource(path),
    OnEvent: (prefix) => onEvent(prefix),
    RpcAsync: async (rpcId, method, input) => {
      rpcCalls.push({ rpcId, method, input })
      if (method === "configure") return { ok: true, status: 200, json: { target: input.target, replace: !!input.replace } }
      if (method === "translate") {
        translateCount += 1
        const count = translateCount
        if (behavior.failTranslate && behavior.failTranslate(input, count)) {
          return { ok: false, status: 500, json: { message: "boom" } }
        }
        if (behavior.holdTranslate) {
          return await new Promise((resolve) => {
            heldTranslations.push({
              input,
              resolve: () => resolve({ ok: true, status: 200, json: { text: `T${count}:${input.text}` } }),
            })
          })
        }
        return { ok: true, status: 200, json: { text: `T${count}:${input.text}` } }
      }
      return { ok: false, status: 404, json: { message: "not found" } }
    },
    RequestAsync: async (method, path) => {
      requestCalls.push({ method, path })
      const url = new URL(path, "http://localhost")
      if (url.pathname === `/api/session/${sessionId}`) {
        return { ok: true, status: 200, json: { data: db.revert ? { revert: db.revert } : {} } }
      }
      if (url.pathname === `/api/session/${sessionId}/message`) {
        return { ok: true, status: 200, json: messagePage(path) }
      }
      return { ok: false, status: 404, json: { message: "not found" } }
    },
  }

  const Sessions = {
    Get: (id) => (id === sessionId ? session : null),
    Routed: () => session,
    Changed: sessionsChanged,
  }
  const Layout = { PanelState: () => "visible", TogglePanel: () => {} }
  const I18n = {
    T(key, params) {
      let text = locale[key]
      if (text === undefined) text = key
      if (params) {
        text = text.replace(/\{\{(\w+)\}\}/g, (_, name) => (name in params ? String(params[name]) : ""))
      }
      return text
    },
    Locale: () => ({ id: "en", tag: "en-US", name: "English", direction: "ltr" }),
    Date: (ms) => `t${ms}`,
    Changed: createSignal(),
  }
  const Store = {
    Value(name, defaultValue) {
      if (name !== "prefs") return { Get: () => defaultValue, Set: () => {}, Changed: createSignal(), Version: () => 0 }
      return {
        Get: () => prefs,
        Set: (value) => {
          Object.assign(prefs, value)
          prefsVersion++
          prefsSignal.Fire()
        },
        Changed: prefsSignal,
        Version: () => prefsVersion,
      }
    },
    Memory(name, defaultValue) {
      return this.Value(name, defaultValue)
    },
    SessionValue(name, defaultValue) {
      return this.Value(name, defaultValue)
    },
  }
  const services = { Layout, Server, Sessions, Store, I18n }
  const ctx = {
    options: {},
    GetService(name) {
      return services[name] || null
    },
    CreateSignal: () => createSignal(),
    AddPanel(spec) {
      panel = spec
    },
    AddCommand() {},
    AddSettingsPage() {},
  }

  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    task,
    require(id) {
      if (id === "@opencode/plugin") return { defineWindow: (fn) => fn }
      if (id === "@opencode/ui") return ui
      throw new Error(`unexpected require: ${id}`)
    },
  }
  sandbox.module.exports = sandbox.exports
  vm.runInNewContext(initSource, sandbox, { filename: "gui/init.js" })
  const defineWindow = sandbox.module.exports
  defineWindow(ctx)
  assert.ok(panel && typeof panel.render === "function", "panel registered")

  const view = {
    Memo: (name, version, fn) => fn(),
    Handler: (fn) => fn,
  }

  function frame() {
    // Each frame lets resources that were loading in the previous frame resolve.
    for (const path of resourceWaiting) resourceReady.add(path)
    resourceWaiting.clear()
    const tree = panel.render(view, { sessionId, active: true, placement: "sidebar", height: 900 })
    return tree
  }

  function listOf(tree) {
    return findNode(tree, (node) => node.type === "virtualList")
  }

  function rowsOf(tree) {
    const list = listOf(tree)
    if (!list) return []
    const rows = []
    for (let index = 0; index < list.props.count; index++) {
      rows.push({ index, key: list.props.rowKey(index), node: list.props.renderRow(index) })
    }
    return rows
  }

  async function settle() {
    await realSettle()
    await realSettle()
    for (const error of task.errors.splice(0)) errors.push(error)
  }

  async function tick(ms) {
    task.advance(ms)
    await settle()
  }

  async function load() {
    for (let i = 0; i < 200; i++) {
      const tree = frame()
      if (listOf(tree) || findNode(tree, (node) => node.props && node.props.key === "ott-empty")) {
        await settle()
        return tree
      }
    }
    throw new Error("panel did not finish loading")
  }

  function emit(type, event) {
    for (const [prefix, signal] of eventSignals) {
      if (type === prefix || type.startsWith(`${prefix}.`)) signal.Fire(event)
    }
  }

  function editSession(patch) {
    Object.assign(session, patch)
    sessionsChanged.Fire(session)
  }

  return {
    sessionId,
    db,
    task,
    prefs,
    behavior,
    panel,
    frame,
    rowsOf,
    listOf,
    load,
    settle,
    tick,
    emit,
    view,
    editSession,
    get heldCount() {
      return heldTranslations.length
    },
    releaseOne() {
      const next = heldTranslations.shift()
      if (next) next.resolve()
    },
    get translateCalls() {
      return rpcCalls.filter((call) => call.method === "translate")
    },
    get rpcCalls() {
      return rpcCalls
    },
    get requestCalls() {
      return requestCalls
    },
    get errors() {
      return errors
    },
  }
}

function groupRows(rows) {
  return rows.filter((row) => row.key.startsWith("group:"))
}

function segmentRows(rows) {
  return rows.filter((row) => !row.key.startsWith("group:"))
}

function groupInfo(row) {
  const icon = iconButtons(row.node)[0]
  const groupButtons = buttons(row.node)
  const translate = groupButtons.find((button) => button.props.help === locale["group.translateBlocksHelp"])
  const blocks = groupButtons.find(
    (button) =>
      button.props.help === locale["group.collapseBlocksHelp"] ||
      button.props.help === locale["group.expandBlocksHelp"],
  )
  assert.ok(icon, "group chevron exists")
  assert.ok(translate, "group translate button exists")
  assert.ok(blocks, "group blocks button exists")
  return {
    folded: icon.props.icon === "chevron-right",
    blocksButton: blocks.props.text,
    translateDisabled: !!translate.props.disabled,
    texts: textValues(row.node),
    toggle: () => icon.props.onPress(),
    pressBlocks: () => blocks.props.onPress(),
    pressTranslate: () => translate.props.onPress(),
  }
}

function segmentInfo(row) {
  const icon = iconButtons(row.node)[0]
  const blockButtons = buttons(row.node)
  const find = (text) => blockButtons.find((button) => button.props.text === text) || null
  const markdown = findNode(row.node, (node) => node.type === "markdown")
  return {
    folded: icon && icon.props.icon === "chevron-right",
    texts: textValues(row.node),
    translation: markdown ? markdown.props.source : "",
    translateButton: find(locale["block.translate"]),
    retryButton: find(locale["block.retry"]),
    retranslateButton: find(locale["block.retranslate"]),
    toggle: () => icon.props.onPress(),
  }
}

function groupKeys(rows) {
  return groupRows(rows).map((row) => row.key)
}

async function test(name, fn) {
  try {
    await fn()
    console.log(`ok - ${name}`)
  } catch (error) {
    failed++
    console.error(`not ok - ${name}`)
    console.error(error)
  }
}

let failed = 0

const baseUsers = [
  { id: "msg_u0", created: 1000, text: "First question: please fix the login bug\nsecond line" },
  { id: "msg_u1", created: 3000, text: "Second question" },
  { id: "msg_u2", created: 6000, text: "Third question without any thinking" },
]

const baseAssistants = [
  // Before the first user message: belongs to the "Session start" group.
  { id: "msg_a0", created: 500, parts: [{ type: "reasoning", text: "Opening thought", created: 501 }] },
  // First user turn: two assistant messages (tool loop) with three blocks.
  {
    id: "msg_a1",
    created: 1100,
    parts: [
      { type: "reasoning", text: "Thought one", created: 1101 },
      { type: "reasoning", text: "Thought two", created: 1102 },
    ],
  },
  { id: "msg_a2", created: 2000, parts: [{ type: "reasoning", text: "Thought three", created: 2001 }] },
  // Second user turn: two blocks across two assistant messages.
  { id: "msg_a3", created: 3100, parts: [{ type: "reasoning", text: "Thought four", created: 3101 }] },
  { id: "msg_a4", created: 5000, parts: [{ type: "reasoning", text: "Thought five", created: 5001 }] },
]

await test("groups reasoning blocks by user message and keeps block order", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  const tree = await h.load()
  const rows = h.rowsOf(tree)
  assert.equal(h.errors.length, 0)
  assert.equal(rows.length, 9, "3 group headers + 6 blocks")

  const groups = groupRows(rows)
  assert.deepEqual(
    groups.map((row) => row.key),
    ["group:start:ses_test", "group:msg_u0", "group:msg_u1"],
  )
  assert.deepEqual(
    segmentRows(rows).map((row) => row.key),
    [
      "msg_a0:0",
      "msg_a1:0",
      "msg_a1:1",
      "msg_a2:0",
      "msg_a3:0",
      "msg_a4:0",
    ],
  )
  // Rows are ordered group header followed by its blocks; the user message with
  // no reasoning does not get a group.
  assert.deepEqual(
    rows.map((row) => row.key),
    [
      "group:start:ses_test",
      "msg_a0:0",
      "group:msg_u0",
      "msg_a1:0",
      "msg_a1:1",
      "msg_a2:0",
      "group:msg_u1",
      "msg_a3:0",
      "msg_a4:0",
    ],
  )

  const [start, first, second] = groups.map(groupInfo)
  assert.deepEqual(start.texts, ["Session start", "1 blocks"])
  assert.deepEqual(first.texts, ["Round 1", "First question: please fix the login bug second line", "3 blocks"])
  assert.deepEqual(second.texts, ["Round 2", "Second question", "2 blocks"])
  assert.ok(first.texts.includes("First question: please fix the login bug second line"))
  // The preview is flattened to a single short line.
  assert.ok(first.texts.every((text) => !text.includes("\n")))
  assert.equal(first.blocksButton, "Collapse")
  assert.equal(first.folded, false)
  // Blocks are numbered across the whole session, not per group.
  assert.deepEqual(
    segmentRows(rows).map((row) => segmentInfo(row).texts[0]),
    ["1", "2", "3", "4", "5", "6"],
  )
  // Block fold chevrons are visible and blocks start expanded.
  assert.ok(segmentRows(rows).every((row) => !segmentInfo(row).folded))
})

await test("group chevron folds only its own group; block fold state is preserved", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()

  // Fold the third block (msg_a2:0) on its own first.
  const third = segmentRows(h.rowsOf(tree))[3]
  segmentInfo(third).toggle()
  tree = h.frame()
  assert.equal(segmentInfo(segmentRows(h.rowsOf(tree))[3]).folded, true)
  assert.equal(groupInfo(groupRows(h.rowsOf(tree))[1]).blocksButton, "Collapse", "not all blocks folded")

  // Left chevron of the first user group collapses the whole group.
  groupInfo(groupRows(h.rowsOf(tree))[1]).toggle()
  tree = h.frame()
  let rows = h.rowsOf(tree)
  assert.deepEqual(
    rows.map((row) => row.key),
    [
      "group:start:ses_test",
      "msg_a0:0",
      "group:msg_u0",
      "group:msg_u1",
      "msg_a3:0",
      "msg_a4:0",
    ],
  )
  assert.equal(groupInfo(groupRows(rows)[1]).folded, true)
  assert.equal(groupInfo(groupRows(rows)[2]).folded, false, "the other group stays open")

  // Expanding the group again restores its blocks with their earlier fold state.
  groupInfo(groupRows(rows)[1]).toggle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(rows.length, 9)
  assert.equal(segmentInfo(segmentRows(rows)[3]).folded, true, "per-block fold state survives")
  assert.equal(segmentInfo(segmentRows(rows)[1]).folded, false)
})

await test("group right button folds/unfolds every block inside that group only", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()

  const first = groupInfo(groupRows(h.rowsOf(tree))[1])
  first.pressBlocks()
  tree = h.frame()
  let rows = h.rowsOf(tree)
  assert.equal(rows.length, 9, "folding blocks does not hide them")
  let segments = segmentRows(rows)
  assert.deepEqual([segments[1], segments[2], segments[3]].map((row) => segmentInfo(row).folded), [true, true, true])
  assert.deepEqual([segments[0], segments[4], segments[5]].map((row) => segmentInfo(row).folded), [false, false, false])
  assert.equal(groupInfo(groupRows(rows)[1]).blocksButton, "Expand")
  assert.equal(groupInfo(groupRows(rows)[2]).blocksButton, "Collapse")
  assert.equal(groupInfo(groupRows(rows)[0]).blocksButton, "Collapse")

  groupInfo(groupRows(rows)[1]).pressBlocks()
  tree = h.frame()
  rows = h.rowsOf(tree)
  segments = segmentRows(rows)
  assert.deepEqual(segments.map((row) => segmentInfo(row).folded), [false, false, false, false, false, false])
  assert.equal(groupInfo(groupRows(rows)[1]).blocksButton, "Collapse")
})

await test("right button on a folded group unfolds the blocks and reveals the group", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()

  groupInfo(groupRows(h.rowsOf(tree))[1]).toggle()
  tree = h.frame()
  assert.equal(h.rowsOf(tree).length, 6)

  // Blocks were not folded, so the button offers "Collapse"; pressing it
  // folds all of them and opens the group so the change can be seen.
  groupInfo(groupRows(h.rowsOf(tree))[1]).pressBlocks()
  tree = h.frame()
  let rows = h.rowsOf(tree)
  assert.equal(rows.length, 9)
  assert.equal(groupInfo(groupRows(rows)[1]).folded, false, "group was opened")
  let segments = segmentRows(rows)
  assert.deepEqual([segments[1], segments[2], segments[3]].map((row) => segmentInfo(row).folded), [true, true, true])
  assert.equal(groupInfo(groupRows(rows)[1]).blocksButton, "Expand")

  // Pressing it again expands every block.
  groupInfo(groupRows(rows)[1]).pressBlocks()
  tree = h.frame()
  segments = segmentRows(h.rowsOf(tree))
  assert.deepEqual([segments[1], segments[2], segments[3]].map((row) => segmentInfo(row).folded), [false, false, false])
})

await test("global header button folds/unfolds groups only, not individual blocks", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()

  // Fold one block on its own so we can tell block and group state apart.
  segmentInfo(segmentRows(h.rowsOf(tree))[5]).toggle()
  tree = h.frame()
  assert.equal(segmentInfo(segmentRows(h.rowsOf(tree))[5]).folded, true)

  // Global "Collapse": every group collapses.
  buttonByText(tree, "Collapse").props.onPress()
  tree = h.frame()
  let rows = h.rowsOf(tree)
  assert.equal(rows.length, 3, "only the three group headers remain")
  assert.deepEqual(rows.map((row) => row.key), ["group:start:ses_test", "group:msg_u0", "group:msg_u1"])
  assert.ok(groupRows(rows).every((row) => groupInfo(row).folded))
  assert.ok(buttonByText(tree, "Expand"), "header now offers Expand")

  // Global "Expand": every group opens again and the block folded earlier is still folded.
  buttonByText(tree, "Expand").props.onPress()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(rows.length, 9)
  assert.ok(groupRows(rows).every((row) => !groupInfo(row).folded))
  const segments = segmentRows(rows)
  assert.equal(segmentInfo(segments[5]).folded, true, "global toggle must not change block fold state")
  assert.equal(segmentInfo(segments[1]).folded, false)
  assert.ok(buttonByText(tree, "Collapse"))

  // A second global collapse works even though one block is folded and others are not.
  buttonByText(tree, "Collapse").props.onPress()
  tree = h.frame()
  assert.equal(h.rowsOf(tree).length, 3)
})

await test("partial group collapse still lets the global button collapse everything first", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()

  groupInfo(groupRows(h.rowsOf(tree))[2]).toggle()
  tree = h.frame()
  assert.equal(h.rowsOf(tree).length, 7)
  buttonByText(tree, "Collapse").props.onPress()
  tree = h.frame()
  assert.equal(h.rowsOf(tree).length, 3)
  buttonByText(tree, "Expand").props.onPress()
  tree = h.frame()
  assert.equal(h.rowsOf(tree).length, 9)
})

await test("session with no user messages puts reasoning in the session-start group", async () => {
  const h = createHarness({
    users: [],
    assistants: [{ id: "msg_a0", created: 500, parts: [{ type: "reasoning", text: "Only thought", created: 501 }] }],
  })
  const tree = await h.load()
  const rows = h.rowsOf(tree)
  assert.deepEqual(rows.map((row) => row.key), ["group:start:ses_test", "msg_a0:0"])
  const group = groupInfo(groupRows(rows)[0])
  assert.equal(group.texts[0], "Session start")
  assert.equal(group.texts[1], "1 blocks")
})

await test("live reasoning for a new user prompt lands in a new group without waiting for a full refresh", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()
  assert.equal(groupRows(h.rowsOf(tree)).length, 3)

  // The server stores the new prompt and starts streaming reasoning for it.
  h.db.users.push({ id: "msg_u3", created: 8000, text: "Fourth question streaming now" })
  const userRequestsBefore = h.requestCalls.length
  h.emit("session.inbox.delivered", {
    type: "session.inbox.delivered",
    created: 8001,
    data: { sessionID: h.sessionId, inboxID: "msg_u3" },
  })
  await h.tick(80)
  h.emit("session.reasoning.started", {
    type: "session.reasoning.started",
    created: 8101,
    data: { sessionID: h.sessionId, assistantMessageID: "msg_a5", ordinal: 0 },
  })
  h.emit("session.reasoning.delta", {
    type: "session.reasoning.delta",
    created: 8102,
    data: { sessionID: h.sessionId, assistantMessageID: "msg_a5", ordinal: 0, delta: "Streaming thought" },
  })
  await h.tick(200)
  tree = h.frame()
  let rows = h.rowsOf(tree)
  assert.equal(groupRows(rows).length, 4, "new user group appeared")
  assert.equal(segmentRows(rows).length, 7, "live streaming block added")
  assert.equal(segmentRows(rows)[6].key, "live:msg_a5:0")
  const newest = groupInfo(groupRows(rows)[3])
  assert.equal(newest.texts[0], "Round 3")
  assert.ok(newest.texts.includes("Fourth question streaming now"))
  assert.ok(textValues(segmentRows(rows)[6].node).includes("7"))
  assert.ok(
    h.requestCalls.slice(userRequestsBefore).some((call) => call.path.includes("type=user") && call.path.includes("order=desc")),
    "only the newest user page was fetched",
  )
  assert.equal(h.errors.length, 0)

  // While the same assistant message keeps streaming nothing else changes.
  h.emit("session.reasoning.delta", {
    type: "session.reasoning.delta",
    created: 8103,
    data: { sessionID: h.sessionId, assistantMessageID: "msg_a5", ordinal: 0, delta: " continues" },
  })
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(groupRows(rows).length, 4)
  assert.equal(segmentRows(rows)[6].key, "live:msg_a5:0")

  // Once the assistant message is stored, a regular refresh keeps it in the same group.
  h.db.assistants.push({
    id: "msg_a5",
    created: 8100,
    parts: [{ type: "reasoning", text: "Streaming thought continues", created: 8102 }],
  })
  h.emit("session.reasoning.ended", {
    type: "session.reasoning.ended",
    created: 8200,
    data: { sessionID: h.sessionId, assistantMessageID: "msg_a5", ordinal: 0, text: "Streaming thought continues" },
  })
  h.editSession({ messagesVersion: 2, busy: false })
  await h.tick(400)
  // Let the scheduled full refresh page through the server resources.
  for (let i = 0; i < 40; i++) {
    tree = h.frame()
    const currentRows = h.rowsOf(tree)
    const segments = segmentRows(currentRows)
    if (h.listOf(tree) && segments.length === 7 && segments[6].key === "msg_a5:0") break
  }
  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(groupRows(rows).length, 4)
  assert.equal(segmentRows(rows).length, 7)
  assert.equal(segmentRows(rows)[6].key, "msg_a5:0")
  const refreshed = groupInfo(groupRows(rows)[3])
  assert.equal(refreshed.texts[0], "Round 3")
  assert.ok(refreshed.texts.includes("Fourth question streaming now"))
  assert.equal(h.errors.length, 0)
})

await test("paging loads every user and assistant page", async () => {
  const users = []
  const assistants = []
  for (let index = 0; index < 13; index++) {
    const base = 1000 + index * 1000
    users.push({ id: `msg_u${String(index).padStart(2, "0")}`, created: base, text: `Prompt ${index}` })
    assistants.push({
      id: `msg_a${String(index).padStart(2, "0")}`,
      created: base + 500,
      parts: [{ type: "reasoning", text: `Thinking ${index}`, created: base + 501 }],
    })
  }
  const h = createHarness({ users, assistants })
  const tree = await h.load()
  const rows = h.rowsOf(tree)
  assert.equal(groupRows(rows).length, 13)
  assert.equal(segmentRows(rows).length, 13)
  assert.equal(rows.length, 26)
  assert.ok(groupRows(rows).every((row) => !groupInfo(row).folded))
  assert.equal(h.errors.length, 0)
})

await test("same-millisecond messages use message ids to pick the owning prompt", async () => {
  const h = createHarness({
    users: [
      { id: "msg_000uA", created: 5000, text: "Prompt A" },
      { id: "msg_000uB", created: 5000, text: "Prompt B" },
    ],
    assistants: [
      // Sorts before both prompts: session start.
      { id: "msg_000t", created: 5000, parts: [{ type: "reasoning", text: "Before prompts", created: 5000 }] },
      // Between the two prompts: prompt A.
      { id: "msg_000uA5", created: 5000, parts: [{ type: "reasoning", text: "Prompt A thought", created: 5000 }] },
      // After both prompts: prompt B.
      { id: "msg_000v", created: 5000, parts: [{ type: "reasoning", text: "Prompt B thought", created: 5000 }] },
    ],
  })
  const tree = await h.load()
  const rows = h.rowsOf(tree)
  assert.deepEqual(
    rows.map((row) => row.key),
    [
      "group:start:ses_test",
      "msg_000t:0",
      "group:msg_000uA",
      "msg_000uA5:0",
      "group:msg_000uB",
      "msg_000v:0",
    ],
  )
  const groups = groupRows(rows).map(groupInfo)
  assert.equal(groups[0].texts[0], "Session start")
  assert.equal(groups[1].texts[0], "Round 1")
  assert.equal(groups[2].texts[0], "Round 2")
})

await test("long user prompts are shortened to a single-line preview", async () => {
  const longText = `${"word ".repeat(120)}\nsecond line`
  const h = createHarness({
    users: [{ id: "msg_u0", created: 1000, text: longText }],
    assistants: [{ id: "msg_a0", created: 1100, parts: [{ type: "reasoning", text: "Thought", created: 1101 }] }],
  })
  const tree = await h.load()
  const group = groupInfo(groupRows(h.rowsOf(tree))[0])
  const preview = group.texts.find((text) => text.startsWith("word"))
  assert.ok(preview, "preview shown")
  assert.ok(preview.length <= 81, `preview length ${preview.length}`)
  assert.ok(preview.endsWith("…"))
  assert.ok(!preview.includes("\n"))
})

await test("group Translate button translates only that group's unfinished blocks", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()
  let rows = h.rowsOf(tree)
  for (const row of groupRows(rows)) assert.equal(groupInfo(row).translateDisabled, false)
  for (const row of segmentRows(rows)) {
    const info = segmentInfo(row)
    assert.ok(info.translateButton, "untranslated block offers Translate")
    assert.equal(info.retranslateButton, null)
    assert.equal(info.retryButton, null)
  }
  assert.equal(h.translateCalls.length, 0)

  // Translate the first user group (3 blocks).
  groupInfo(groupRows(rows)[1]).pressTranslate()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(groupInfo(groupRows(rows)[1]).translateDisabled, true, "no work left once all are translating or queued")
  for (const index of [1, 2, 3]) {
    const info = segmentInfo(segmentRows(rows)[index])
    assert.equal(info.translateButton, null)
    assert.equal(info.retryButton, null)
    assert.equal(info.retranslateButton, null)
    assert.equal(info.translation, "")
  }
  // Other groups still have their own button enabled.
  assert.equal(groupInfo(groupRows(rows)[0]).translateDisabled, false)
  assert.equal(groupInfo(groupRows(rows)[2]).translateDisabled, false)

  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(h.translateCalls.length, 3, "one translate RPC per block in the group")
  assert.deepEqual(h.translateCalls.map((call) => call.input.text), ["Thought one", "Thought two", "Thought three"])
  assert.ok(h.translateCalls.every((call) => call.input.fresh === undefined), "normal translation does not bypass the server cache")
  assert.ok(h.translateCalls.every((call) => call.input.target === "zh-Hans"))

  const segments = segmentRows(rows)
  for (const index of [1, 2, 3]) {
    const info = segmentInfo(segments[index])
    assert.ok(info.translation.startsWith("T"), `block ${index} has a translation`)
    assert.ok(info.retranslateButton, "translated block offers Translate again")
    assert.equal(info.translateButton, null)
    assert.equal(info.retryButton, null)
  }
  assert.ok(segmentInfo(segments[0]).translateButton, "session-start group untouched")
  assert.ok(segmentInfo(segments[4]).translateButton, "second group untouched")
  assert.ok(segmentInfo(segments[5]).translateButton)
  assert.equal(groupInfo(groupRows(rows)[1]).translateDisabled, true, "group is fully translated")
  assert.equal(groupInfo(groupRows(rows)[2]).translateDisabled, false)

  // Pressing the (disabled) group button again does not request finished blocks.
  groupInfo(groupRows(rows)[1]).pressTranslate()
  await h.settle()
  assert.equal(h.translateCalls.length, 3)

  // The second group can be translated on its own.
  groupInfo(groupRows(rows)[2]).pressTranslate()
  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(h.translateCalls.length, 5)
  assert.deepEqual(h.translateCalls.slice(3).map((call) => call.input.text), ["Thought four", "Thought five"])
  assert.ok(segmentInfo(segmentRows(rows)[4]).retranslateButton)
  assert.ok(segmentInfo(segmentRows(rows)[5]).retranslateButton)
  assert.ok(segmentInfo(segmentRows(rows)[0]).translateButton, "session-start group still untouched")
  assert.equal(groupInfo(groupRows(rows)[2]).translateDisabled, true)
})

await test("translated block offers Translate again, which requests a fresh translation and replaces the old one", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()
  groupInfo(groupRows(h.rowsOf(tree))[1]).pressTranslate()
  await h.settle()
  tree = h.frame()
  let rows = h.rowsOf(tree)
  const first = segmentInfo(segmentRows(rows)[1])
  assert.equal(first.translation, "T1:Thought one")
  assert.ok(first.retranslateButton)

  // Translate again on that block only.
  first.retranslateButton.props.onPress()
  tree = h.frame()
  rows = h.rowsOf(tree)
  let info = segmentInfo(segmentRows(rows)[1])
  assert.equal(info.retranslateButton, null, "no Translate again while in flight")
  assert.equal(info.translation, "", "old result is replaced by the loading state")
  assert.ok(info.texts.includes(locale["block.translating"]))
  // The other translated blocks keep their result and button.
  assert.equal(segmentInfo(segmentRows(rows)[2]).translation, "T2:Thought two")
  assert.ok(segmentInfo(segmentRows(rows)[2]).retranslateButton)

  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  info = segmentInfo(segmentRows(rows)[1])
  assert.equal(h.translateCalls.length, 4)
  const retranslate = h.translateCalls[3]
  assert.equal(retranslate.input.text, "Thought one")
  assert.equal(retranslate.input.fresh, true, "server cache is bypassed")
  assert.equal(info.translation, "T4:Thought one", "new result replaces the old one")
  assert.ok(info.retranslateButton, "can translate again repeatedly")
  assert.equal(info.translateButton, null)
  assert.equal(segmentInfo(segmentRows(rows)[2]).translation, "T2:Thought two", "other blocks untouched")
  // The group stays fully translated.
  assert.equal(groupInfo(groupRows(rows)[1]).translateDisabled, true)
})

await test("group Translate retries failed blocks and a failed Translate again can be retried", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()

  // Let the first block of the first user group fail once.
  h.behavior.failTranslate = (input, count) => input.text === "Thought one" && count === 1
  groupInfo(groupRows(h.rowsOf(tree))[1]).pressTranslate()
  await h.settle()
  tree = h.frame()
  let rows = h.rowsOf(tree)
  const failed = segmentInfo(segmentRows(rows)[1])
  assert.ok(failed.retryButton, "failed block offers Retry")
  assert.equal(failed.retranslateButton, null)
  assert.equal(failed.translation, "")
  assert.ok(failed.texts.includes("boom"))
  assert.ok(segmentInfo(segmentRows(rows)[2]).retranslateButton, "other blocks succeeded")
  assert.ok(segmentInfo(segmentRows(rows)[3]).retranslateButton)
  assert.equal(groupInfo(groupRows(rows)[1]).translateDisabled, false, "failed block still needs work")

  const callsBefore = h.translateCalls.length
  assert.equal(callsBefore, 3)
  groupInfo(groupRows(rows)[1]).pressTranslate()
  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(h.translateCalls.length, callsBefore + 1, "only the failed block is requested again")
  assert.equal(h.translateCalls[callsBefore].input.text, "Thought one")
  assert.equal(h.translateCalls[callsBefore].input.fresh, undefined)
  const fixed = segmentInfo(segmentRows(rows)[1])
  assert.ok(fixed.retranslateButton)
  assert.equal(fixed.retryButton, null)
  assert.ok(fixed.translation.startsWith("T"))
  assert.equal(groupInfo(groupRows(rows)[1]).translateDisabled, true)

  // A failed "Translate again" shows the error; Retry recovers.
  h.behavior.failTranslate = () => true
  fixed.retranslateButton.props.onPress()
  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  const errored = segmentInfo(segmentRows(rows)[1])
  assert.ok(errored.retryButton, "failed retranslation offers Retry")
  assert.equal(errored.retranslateButton, null)
  assert.equal(errored.translation, "")
  assert.equal(h.translateCalls[h.translateCalls.length - 1].input.fresh, true)
  assert.equal(groupInfo(groupRows(rows)[1]).translateDisabled, false)

  h.behavior.failTranslate = null
  errored.retryButton.props.onPress()
  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.ok(segmentInfo(segmentRows(rows)[1]).retranslateButton)
  assert.equal(groupInfo(groupRows(rows)[1]).translateDisabled, true)
})

await test("blocks waiting for a concurrency slot show as translating and the group button is disabled", async () => {
  const h = createHarness({ users: baseUsers, assistants: baseAssistants })
  let tree = await h.load()
  h.behavior.holdTranslate = true
  groupInfo(groupRows(h.rowsOf(tree))[1]).pressTranslate()
  tree = h.frame()
  let rows = h.rowsOf(tree)
  for (const index of [1, 2, 3]) {
    const info = segmentInfo(segmentRows(rows)[index])
    assert.equal(info.translateButton, null, `block ${index} does not offer Translate while queued/running`)
    assert.ok(info.texts.includes(locale["block.translating"]), `block ${index} shows as translating`)
  }
  assert.equal(h.heldCount, 2, "two jobs run in parallel")
  assert.equal(groupInfo(groupRows(rows)[1]).translateDisabled, true, "group has no block left to start")

  // Releasing one job lets the queued third block take the freed slot.
  h.releaseOne()
  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  assert.equal(h.heldCount, 2, "third job took the freed slot")
  assert.ok(segmentInfo(segmentRows(rows)[1]).retranslateButton, "finished block offers Translate again")
  assert.ok(segmentInfo(segmentRows(rows)[3]).texts.includes(locale["block.translating"]), "queued block is now running")
  assert.equal(segmentInfo(segmentRows(rows)[3]).translateButton, null)

  h.releaseOne()
  await h.settle()
  h.releaseOne()
  await h.settle()
  tree = h.frame()
  rows = h.rowsOf(tree)
  for (const index of [1, 2, 3]) assert.ok(segmentInfo(segmentRows(rows)[index]).retranslateButton)
  assert.equal(h.heldCount, 0)
  assert.equal(h.errors.length, 0)
})

if (failed > 0) {
  console.error(`${failed} GUI test(s) failed`)
  process.exit(1)
}
