import assert from "node:assert/strict"
import { createTranslator } from "../src/bing.ts"

const realFetch = globalThis.fetch
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pageHtml(key, token) {
  return `<html><script>IG:"IG_TEST"; data-iid="IID_TEST"; params_AbusePreventionHelper = [${key},"${token}",0,""]</script></html>`
}

/**
 * Install a fake Bing Translator endpoint. Every translator page request gets a
 * fresh token (`TOKEN_1`, `TOKEN_2`, ...); the fake POST drops literal "+" the
 * way Bing's web endpoint does, so the plugin's placeholder is exercised too.
 */
function mockBing(options = {}) {
  const state = {
    pageCalls: 0,
    postCalls: 0,
    received: [],
    refreshDelayMs: options.refreshDelayMs ?? 0,
    failToken: options.failToken ?? "",
    failDelays: [...(options.failDelays ?? [])],
  }

  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    if (href.endsWith("/translator")) {
      state.pageCalls += 1
      const generation = state.pageCalls
      if (state.refreshDelayMs) await sleep(state.refreshDelayMs)
      return new Response(pageHtml(1000 + generation, `TOKEN_${generation}`), {
        status: 200,
        headers: {
          "content-type": "text/html",
          "set-cookie": `SRCHHPGUSR=gen${generation}; Path=/`,
        },
      })
    }

    if (href.includes("/ttranslatev3")) {
      const body = new URLSearchParams(String(init.body ?? ""))
      const text = body.get("text") ?? ""
      const token = body.get("token") ?? ""
      state.postCalls += 1
      state.received.push({ text, token })

      if (state.failToken && token === state.failToken) {
        const delay = state.failDelays.shift() ?? 0
        if (delay) await sleep(delay)
        // Stale page token: HTTP 200, but no translation in the payload.
        return new Response(JSON.stringify([{}]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }

      // The real Bing web endpoint silently drops literal "+".
      const translated = text.replace(/\+/g, "")
      // varyByCall makes every backend response distinguishable, so cache hits
      // and cache bypassing can be told apart.
      const output = options.varyByCall ? `${translated}#${state.postCalls}` : translated
      return new Response(JSON.stringify([{ translations: [{ text: output }] }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    throw new Error(`unexpected fetch: ${href}`)
  }

  return state
}

let failed = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`ok - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`not ok - ${name}`)
    console.error(error)
  }
}

try {
  await test("long single line is chunked without inventing newlines and keeps '+'", async () => {
    const state = mockBing()
    const translator = createTranslator({ provider: "bing", hosts: ["mock.test"] })
    const source = "a".repeat(950) + "+" + "b".repeat(950)

    const result = await translator.translate(source, "zh-Hans")

    assert.equal(result, source)
    assert.equal(state.postCalls, 3)
    assert.ok(state.received.every((item) => !item.text.includes("+")))
    assert.ok(state.received.some((item) => item.text.includes("⟦P⟧")))
  })

  await test("blank lines across chunk boundaries are preserved", async () => {
    const state = mockBing()
    const translator = createTranslator({ provider: "bing", hosts: ["mock.test"] })
    const source = "x".repeat(500) + "\n\n" + "y".repeat(500) + "\n" + "1+1"

    const result = await translator.translate(source, "zh-Hans")

    assert.equal(result, source)
    assert.equal(state.postCalls, 2)
    assert.equal(state.received[0].text, "x".repeat(500))
    assert.equal(state.received[1].text, "y".repeat(500) + "\n1⟦P⟧1")
  })

  await test("fresh bypasses the translator cache and replaces the cached result", async () => {
    const state = mockBing({ varyByCall: true })
    const translator = createTranslator({ provider: "bing", hosts: ["mock.test"] })

    const first = await translator.translate("hello", "zh-Hans")
    assert.equal(first, "hello#1")
    assert.equal(state.postCalls, 1)

    const cached = await translator.translate("hello", "zh-Hans")
    assert.equal(cached, "hello#1")
    assert.equal(state.postCalls, 1, "repeated translation is served from cache")

    const fresh = await translator.translate("hello", "zh-Hans", undefined, true)
    assert.equal(fresh, "hello#2")
    assert.equal(state.postCalls, 2, "fresh skips the cached result")

    const after = await translator.translate("hello", "zh-Hans")
    assert.equal(after, "hello#2", "the fresh result replaces the cached one")
    assert.equal(state.postCalls, 2, "the replaced result is cached")
  })

  await test("failed chunks share a single Bing session refresh", async () => {
    const state = mockBing({
      refreshDelayMs: 8,
      failToken: "TOKEN_1",
      failDelays: [2, 20, 25, 30],
    })
    const translator = createTranslator({ provider: "bing", hosts: ["mock.test"] })
    const sources = ["chunk one", "chunk two", "chunk three", "chunk four"]

    const results = await Promise.all(sources.map((source) => translator.translate(source, "zh-Hans")))

    assert.deepEqual(results, sources)
    assert.equal(state.pageCalls, 2, "one initial session + one shared refresh")
    assert.equal(state.postCalls, 8, "four failed requests + four retries")
    assert.equal(state.received[4].token, "TOKEN_2")
  })
} finally {
  globalThis.fetch = realFetch
}

if (failed) process.exit(1)
