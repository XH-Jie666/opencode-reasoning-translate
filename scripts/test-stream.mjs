import assert from "node:assert/strict"
import { createTranslationMemo, createTranslationStream } from "../src/stream.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function bodyFromText(text, sliceSize) {
  const bytes = encoder.encode(text)
  const size = sliceSize || bytes.length
  return new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += size) {
        controller.enqueue(bytes.slice(offset, offset + size))
      }
      controller.close()
    },
  })
}

async function readText(stream) {
  const reader = stream.getReader()
  let output = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    output += decoder.decode(value, { stream: true })
  }
  output += decoder.decode()
  return output
}

function sseData(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function parseEvents(raw) {
  const events = []
  let sawDone = false
  for (const block of raw.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim()
    if (!data) continue
    if (data === "[DONE]") {
      sawDone = true
      continue
    }
    events.push(JSON.parse(data))
  }
  return { events, sawDone }
}

function reasoningText(events) {
  let text = ""
  for (const event of events) {
    const delta = event.choices && event.choices[0] && event.choices[0].delta
    if (!delta) continue
    if (typeof delta.reasoning_content === "string") text += delta.reasoning_content
    else if (typeof delta.reasoning === "string") text += delta.reasoning
  }
  return text
}

function contentText(events) {
  let text = ""
  for (const event of events) {
    const delta = event.choices && event.choices[0] && event.choices[0].delta
    if (delta && typeof delta.content === "string") text += delta.content
  }
  return text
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

await test("translates reasoning_content and passes content, tools and finish chunks through", async () => {
  const source = "First let me understand the problem carefully and then write the answer."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: source.slice(0, 18) } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source.slice(18) } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "final answer" } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input, 7),
    async (text) => {
      calls.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), `译:${source}`)
  assert.equal(contentText(parsed.events), "final answer")
  assert.ok(parsed.sawDone)
  assert.equal(parsed.events.at(-1).choices[0].finish_reason, "stop")
  assert.equal(calls.length, 1)
})

await test("Chinese reasoning is passed through untouched when targeting zh-Hans", async () => {
  const source = "我先仔细分析一下这个问题，然后再给出最终答案。"
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source.slice(0, 8) } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source.slice(8) } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "答案" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  let calls = 0
  const stream = createTranslationStream(
    bodyFromText(input, 3),
    async (text) => {
      calls += 1
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), source)
  assert.equal(contentText(parsed.events), "答案")
  assert.equal(calls, 0)
})

await test("targeting another language translates Chinese reasoning instead of skipping it", async () => {
  const source = "我先仔细分析一下这个问题，然后再给出最终答案。"
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "Answer" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input),
    async (text) => {
      calls.push(text)
      return "Let me analyze this carefully first, then give the final answer."
    },
    { target: "en" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), "Let me analyze this carefully first, then give the final answer.")
  assert.equal(contentText(parsed.events), "Answer")
  assert.equal(calls.length, 1)
})

await test("falls back to the original reasoning when translation fails", async () => {
  const source = "Thinking in English about a difficult problem and failing the translator call."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "Answer" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const stream = createTranslationStream(
    bodyFromText(input),
    async () => {
      throw new Error("translator offline")
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), source)
  assert.equal(contentText(parsed.events), "Answer")
})

await test("paragraphs are translated whole without splitting on character thresholds", async () => {
  const first = "a".repeat(310)
  const second = "b".repeat(120)
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: first + "\n\n" } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: second } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "done" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input, 11),
    async (text) => {
      calls.push(text)
      return text.toUpperCase()
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), `${first}\n\n${second}`.toUpperCase())
  assert.equal(contentText(parsed.events), "done")
  assert.equal(calls.length, 2)
  assert.equal(calls[0], `${first}\n\n`)
  assert.equal(calls[1], second)
})

await test("preserves content, finish_reason and usage sent together with reasoning", async () => {
  const source = "Let me work through the problem carefully and produce the final answer."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source.slice(0, 20) } }] }),
    sseData({
      id: "msg",
      choices: [
        {
          index: 0,
          delta: { reasoning_content: source.slice(20), content: "final" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    "data: [DONE]\n\n",
  ].join("")

  const stream = createTranslationStream(
    bodyFromText(input, 9),
    async (text) => `译:${text}`,
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), `译:${source}`)
  assert.equal(contentText(parsed.events), "final")
  const finished = parsed.events.filter((event) => event.choices?.[0]?.finish_reason)
  assert.equal(finished.length, 1)
  assert.equal(finished[0].choices[0].finish_reason, "stop")
  const usage = parsed.events.filter((event) => event.usage)
  assert.equal(usage.length, 1)
  assert.equal(usage[0].usage.total_tokens, 15)
  const reasoningChunks = parsed.events.filter(
    (event) => typeof event.choices?.[0]?.delta?.reasoning_content === "string",
  )
  assert.ok(reasoningChunks.every((event) => event.usage === null || event.usage === undefined))
  assert.ok(parsed.sawDone)
})

await test("finish_reason survives a final reasoning chunk when target language is already used", async () => {
  const source = "我先仔细分析一下这个问题，然后再给出最终答案。"
  const input = [
    sseData({
      id: "msg",
      choices: [{ index: 0, delta: { reasoning_content: source }, finish_reason: "stop" }],
    }),
    "data: [DONE]\n\n",
  ].join("")

  const stream = createTranslationStream(
    bodyFromText(input, 5),
    async (text) => `译:${text}`,
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), source)
  const finished = parsed.events.filter((event) => event.choices?.[0]?.finish_reason)
  assert.equal(finished.length, 1)
  assert.equal(finished[0].choices[0].finish_reason, "stop")
  assert.ok(parsed.sawDone)
})

await test("SSE comments between reasoning chunks do not split or drop the block", async () => {
  const source =
    "Let me think through the whole problem carefully before writing the final answer down."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source.slice(0, 45) } }] }),
    ": keep-alive\n\n",
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source.slice(45) } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "answer" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const blocks = []
  const stream = createTranslationStream(
    bodyFromText(input, 5),
    async (text) => {
      calls.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans", onBlock: (text, info) => blocks.push({ text, info }) },
  )

  const raw = await readText(stream)
  const parsed = parseEvents(raw)
  assert.equal(reasoningText(parsed.events), `译:${source}`)
  assert.equal(contentText(parsed.events), "answer")
  assert.ok(raw.includes(": keep-alive"))
  assert.ok(parsed.sawDone)
  assert.equal(calls.length, 1)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, `译:${source}`)
  assert.deepEqual(blocks[0].info, { translated: true, failed: false })
})

await test("an empty translator result falls back to the original and marks the block failed", async () => {
  const source = "Thinking in English about a problem while the translator returns nothing."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "Answer" } }] }),
    "data: [DONE]\n\n",
  ].join("")
  const blocks = []
  const stream = createTranslationStream(bodyFromText(input), async () => "", {
    target: "zh-Hans",
    onBlock: (text, info) => blocks.push({ text, info }),
  })
  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), source)
  assert.equal(contentText(parsed.events), "Answer")
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, source)
  assert.deepEqual(blocks[0].info, { translated: false, failed: true })
})

await test("translated reasoning keeps interleaved tool call chunks in order", async () => {
  const source = "I should call the weather tool before answering the user."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source.slice(0, 30) } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source.slice(30) } }] }),
    sseData({
      id: "msg",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "weather", arguments: "{\"city\":\"Paris\"}" },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    }),
    "data: [DONE]\n\n",
  ].join("")

  const stream = createTranslationStream(
    bodyFromText(input, 7),
    async (text) => `译:${text}`,
    { target: "zh-Hans" },
  )
  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), `译:${source}`)
  const reasoningIndex = parsed.events.findIndex(
    (event) => event.choices?.[0]?.delta?.reasoning_content === `译:${source}`,
  )
  const toolIndex = parsed.events.findIndex(
    (event) => event.choices?.[0]?.delta?.tool_calls?.[0]?.id === "call_1",
  )
  assert.ok(reasoningIndex >= 0 && toolIndex > reasoningIndex)
  assert.equal(parsed.events[toolIndex].choices[0].finish_reason, "tool_calls")
  assert.ok(parsed.sawDone)
})

await test("Markdown fenced code blocks stay verbatim and are never translated", async () => {
  const prose1 = "Let me inspect the code before answering."
  const fenced =
    "```ts\nconst result = computeSomething()\n\n// check this comment\nconsole.log(\"hello\")\n```"
  const prose2 = "Then I will continue reasoning after the code block."
  const source = `${prose1}\n\n${fenced}\n\n${prose2}`
  const deltas = []
  for (let i = 0; i < source.length; i += 9) deltas.push(source.slice(i, i + 9))
  const input = [
    ...deltas.map((text) =>
      sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: text } }] }),
    ),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "answer" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const blocks = []
  const stream = createTranslationStream(
    bodyFromText(input, 11),
    async (text) => {
      calls.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans", onBlock: (text, info) => blocks.push({ text, info }) },
  )

  const parsed = parseEvents(await readText(stream))
  const expected = `译:${prose1}\n\n${fenced}\n\n译:${prose2}`
  assert.equal(reasoningText(parsed.events), expected)
  assert.equal(contentText(parsed.events), "answer")
  assert.ok(calls.length >= 1)
  assert.ok(
    calls.every(
      (text) =>
        !text.includes("computeSomething") && !text.includes("```") && !text.includes("console.log"),
    ),
  )
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, expected)
  assert.deepEqual(blocks[0].info, { translated: true, failed: false })
})

await test("inline code spans stay verbatim while surrounding English is translated", async () => {
  const source = "Check the `splitPending()` helper and then fix the `stream.ts` bug."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "OK" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input, 4),
    async (text) => {
      calls.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(
    reasoningText(parsed.events),
    "译:Check the `splitPending()` helper and then fix the `stream.ts` bug.",
  )
  assert.equal(contentText(parsed.events), "OK")
  assert.equal(calls.length, 1)
  assert.ok(!calls[0].includes("splitPending"))
  assert.ok(!calls[0].includes("stream.ts"))
})

await test("Chinese prose with inline code is kept without calling the translator", async () => {
  const source = "我需要检查 `splitPending` 函数的逻辑是否正确。然后修复 `stream.ts` 文件里的 bug。"
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "OK" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  let calls = 0
  const stream = createTranslationStream(
    bodyFromText(input, 6),
    async (text) => {
      calls += 1
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), source)
  assert.equal(contentText(parsed.events), "OK")
  assert.equal(calls, 0)
})

await test("mixed Chinese and English reasoning only translates the English paragraphs", async () => {
  const source =
    "我需要仔细找 bug。逐行审查 stream.ts:\n\n" +
    "Bug candidate A: splitPending cut logic.\n\n" +
    "Wait, let me check whether `finish_reason` is preserved."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "OK" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input, 7),
    async (text) => {
      calls.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(
    reasoningText(parsed.events),
    "我需要仔细找 bug。逐行审查 stream.ts:\n\n" +
      "译:Bug candidate A: splitPending cut logic.\n\n" +
      "译:Wait, let me check whether `finish_reason` is preserved.",
  )
  assert.equal(contentText(parsed.events), "OK")
  assert.equal(calls.length, 2)
  assert.ok(calls.every((text) => !text.includes("我需要") && !text.includes("逐行审查")))
  assert.ok(calls.every((text) => !text.includes("finish_reason")))
})

await test("Chinese sentences with several English tech terms stay untouched", async () => {
  const source = "使用 React 和 TypeScript 构建 UI。检查 stream.ts 里的 bug。"
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "OK" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  let calls = 0
  const stream = createTranslationStream(
    bodyFromText(input, 5),
    async (text) => {
      calls += 1
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), source)
  assert.equal(contentText(parsed.events), "OK")
  assert.equal(calls, 0)
})

await test("English sentences with a brief Chinese quote are still translated", async () => {
  const source = "The user said 你好 and left."
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "OK" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input, 6),
    async (text) => {
      calls.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), `译:${source}`)
  assert.equal(contentText(parsed.events), "OK")
  assert.equal(calls.length, 1)
})

await test("an English-only result for a Chinese-heavy sentence falls back to the source", async () => {
  const source = "使用 React、Vue、Angular、Svelte 构建界面"
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "OK" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input, 6),
    async (text) => {
      calls.push(text)
      return "Build the interface with React, Vue, Angular, Svelte, Solid, Ember, Preact and Next."
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), source)
  assert.equal(contentText(parsed.events), "OK")
  assert.equal(calls.length, 1)
})

await test("English sentences with a long Chinese quote are still translated", async () => {
  const source =
    'Now, does the user\'s current session "顺便看看修复后的效果" show correct behavior?'
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "OK" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input, 6),
    async (text) => {
      calls.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), `译:${source}`)
  assert.equal(contentText(parsed.events), "OK")
  assert.equal(calls.length, 1)
})

await test("an unclosed code fence at the end of a block is preserved verbatim", async () => {
  const prose = "Intro paragraph."
  const fenced = "```ts\nconst a = 1\n\nconst b = 2"
  const source = `${prose}\n\n${fenced}`
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "done" } }] }),
    "data: [DONE]\n\n",
  ].join("")

  const calls = []
  const stream = createTranslationStream(
    bodyFromText(input, 7),
    async (text) => {
      calls.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )

  const parsed = parseEvents(await readText(stream))
  assert.equal(reasoningText(parsed.events), `译:${prose}\n\n${fenced}`)
  assert.equal(contentText(parsed.events), "done")
  assert.equal(calls.length, 1)
  assert.ok(calls.every((text) => !text.includes("const a") && !text.includes("```")))
})

await test("a completed paragraph is emitted before the reasoning block ends", async () => {
  let controller
  const upstream = new ReadableStream({
    start(next) {
      controller = next
    },
  })
  const translations = []
  const stream = createTranslationStream(
    upstream,
    async (text) => {
      translations.push(text)
      return `译:${text}`
    },
    { target: "zh-Hans" },
  )
  const reader = stream.getReader()
  let finished = false
  try {
    controller.enqueue(
      encoder.encode(
        sseData({
          id: "msg",
          choices: [{ index: 0, delta: { reasoning_content: "First paragraph.\n\n" } }],
        }),
      ),
    )
    let timer
    const first = await Promise.race([
      reader.read().then((result) => ({ result })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out waiting for paragraph output")), 1000)
      }),
    ]).finally(() => clearTimeout(timer))
    const firstParsed = parseEvents(decoder.decode(first.result.value))
    assert.equal(reasoningText(firstParsed.events), "译:First paragraph.\n\n")
    assert.equal(translations.length, 1)

    controller.enqueue(
      encoder.encode(
        sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: "Second paragraph." } }] }),
      ),
    )
    controller.enqueue(
      encoder.encode(sseData({ id: "msg", choices: [{ index: 0, delta: { content: "done" } }] })),
    )
    controller.enqueue(encoder.encode("data: [DONE]\n\n"))
    controller.close()

    let rest = ""
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      rest += decoder.decode(value, { stream: true })
    }
    rest += decoder.decode()
    finished = true
    assert.equal(reasoningText(parseEvents(rest).events), "译:Second paragraph.")
    assert.equal(contentText(parseEvents(rest).events), "done")
    assert.equal(translations.length, 2)
  } finally {
    if (!finished) await reader.cancel().catch(() => {})
  }
})

await test("translation memo matches produced translations per target with eviction", async () => {
  const memo = createTranslationMemo(2)
  memo.remember("en", " hello ")
  assert.equal(memo.has("en", "hello"), true)
  assert.equal(memo.has("EN", "hello"), true)
  assert.equal(memo.has("zh-Hans", "hello"), false)
  assert.equal(memo.has("en", "   "), false)
  memo.remember("en", "two")
  memo.remember("en", "three")
  assert.equal(memo.has("en", "hello"), false)
  assert.equal(memo.has("en", "two"), true)
  assert.equal(memo.has("en", "three"), true)
})

await test("onBlock reports the final translated text and failure state", async () => {
  const first = "a".repeat(310)
  const second = "b".repeat(120)
  const input = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: first } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: second } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "done" } }] }),
    "data: [DONE]\n\n",
  ].join("")
  const blocks = []
  const stream = createTranslationStream(
    bodyFromText(input, 11),
    async (text) => text.toUpperCase(),
    {
      target: "zh-Hans",
      onBlock: (text, info) => blocks.push({ text, info }),
    },
  )
  await readText(stream)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, (first + second).toUpperCase())
  assert.deepEqual(blocks[0].info, { translated: true, failed: false })

  const source = "Thinking in English about a difficult problem and failing the translator call."
  const failing = [
    sseData({ id: "msg", choices: [{ index: 0, delta: { reasoning_content: source } }] }),
    sseData({ id: "msg", choices: [{ index: 0, delta: { content: "Answer" } }] }),
    "data: [DONE]\n\n",
  ].join("")
  const failedBlocks = []
  const failedStream = createTranslationStream(
    bodyFromText(failing),
    async () => {
      throw new Error("translator offline")
    },
    {
      target: "zh-Hans",
      onBlock: (text, info) => failedBlocks.push({ text, info }),
    },
  )
  await readText(failedStream)
  assert.equal(failedBlocks.length, 1)
  assert.equal(failedBlocks[0].text, source)
  assert.deepEqual(failedBlocks[0].info, { translated: false, failed: true })
})

if (failed) process.exit(1)
