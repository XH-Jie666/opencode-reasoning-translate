/**
 * Paragraph-buffered OpenAI-compatible SSE translation stream.
 *
 * Reasoning deltas are buffered until a complete Markdown paragraph boundary
 * (or the end of the reasoning block) is available. Each paragraph is
 * translated as a whole, so only complete sentences / Markdown blocks reach
 * the translator. Fenced code blocks and inline code stay verbatim; mixed
 * language paragraphs keep already-target sentences and only translate the
 * remaining ones. Content, tool calls, usage and finish markers pass through.
 */

export type TranslateText = (text: string, signal?: AbortSignal) => Promise<string>

const REASONING_FIELDS = ["reasoning_content", "reasoning"] as const
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/
const KANA = /[\u3040-\u30ff]/
const HANGUL = /[\uac00-\ud7af\u1100-\u11ff]/
const SIMPLIFIED_CHINESE = new Set(["zh-hans", "zh-cn", "zh", "zh-sg"])

function nonSpaceLength(text: string) {
  let count = 0
  for (const ch of text) {
    if (!/\s/.test(ch)) count++
  }
  return count
}

function scriptRatio(text: string, pattern: RegExp) {
  const total = nonSpaceLength(text)
  if (total === 0) return 0
  let matches = 0
  for (const ch of text) {
    if (!/\s/.test(ch) && pattern.test(ch)) matches++
  }
  return matches / total
}

function scriptCount(text: string, pattern: RegExp) {
  let count = 0
  for (const ch of text) {
    if (pattern.test(ch)) count++
  }
  return count
}

/**
 * Best-effort check that text is already written in the target language.
 * Returning true avoids a pointless translator round trip and keeps reasoning
 * fast when the model already thinks in the requested language.
 */
export function isAlreadyTarget(text: string, target: string): boolean {
  const normalized = target.trim().toLowerCase()
  if (!normalized || !text.trim()) return false

  if (SIMPLIFIED_CHINESE.has(normalized)) {
    return scriptRatio(text, CJK) > 0.3
  }
  // zh-Hant is intentionally not skipped: a Simplified source still needs to
  // be converted, and script detection alone cannot tell the variants apart.
  if (normalized === "zh-hant" || normalized === "zh-tw" || normalized === "zh-hk") return false

  if (normalized === "ja" || normalized.startsWith("ja-")) {
    return scriptRatio(text, KANA) > 0.1 && scriptRatio(text, KANA) + scriptRatio(text, CJK) > 0.5
  }
  if (normalized === "ko" || normalized.startsWith("ko-")) {
    return scriptRatio(text, HANGUL) > 0.3
  }
  return false
}

/**
 * Bounded set of texts that this plugin already produced as a translation.
 * The side panel sends reasoning blocks back through the `translate` RPC; when
 * "replace original" already translated them, a hit avoids a second translator
 * round trip for every target language.
 */
export function createTranslationMemo(limit = 1000) {
  const seen = new Map<string, true>()
  const key = (target: string, text: string) => `${target.trim().toLowerCase()}\u0000${text}`
  return {
    remember(target: string, text: string) {
      const value = text.trim()
      if (!value) return
      const entry = key(target, value)
      if (seen.has(entry)) seen.delete(entry)
      seen.set(entry, true)
      while (seen.size > limit) {
        const oldest = seen.keys().next().value
        if (oldest === undefined) break
        seen.delete(oldest)
      }
    },
    has(target: string, text: string) {
      const value = text.trim()
      return !!value && seen.has(key(target, value))
    },
  }
}

/** Languages where target-script text can be detected per sentence. */
function wantsUnitSplit(text: string, target: string) {
  const normalized = target.trim().toLowerCase()
  if (SIMPLIFIED_CHINESE.has(normalized)) return scriptCount(text, CJK) > 0
  if (normalized === "ja" || normalized.startsWith("ja-")) return scriptCount(text, KANA) > 0
  if (normalized === "ko" || normalized.startsWith("ko-")) return scriptCount(text, HANGUL) > 0
  return false
}

/**
 * Decide whether a sentence is already target-language and should stay
 * verbatim. Plain character ratios are misleading for Chinese mixed with
 * English identifiers ("逐行审查 stream.ts:", "使用 React 构建 UI") and for
 * English sentences that quote a longer Chinese phrase. Use word counts plus
 * Chinese sentence punctuation as a conservative signal for Simplified
 * Chinese; Bing's auto-detect can otherwise turn Chinese text into English.
 */
function isTargetUnit(unit: string, target: string) {
  const normalized = target.trim().toLowerCase()
  if (SIMPLIFIED_CHINESE.has(normalized)) {
    const cjk = scriptCount(unit, CJK)
    if (cjk === 0) return false
    const latinWords = unit.match(/[A-Za-z]+/g)?.length ?? 0
    if (cjk > latinWords * 1.5) return true
    const trimmed = unit.trim()
    const endsWithChinesePunctuation = /[。！？；，、：][”’」』）】"']*$/.test(trimmed)
    return endsWithChinesePunctuation && cjk >= latinWords * 0.5
  }
  return isAlreadyTarget(unit, target)
}

/* -------------------------------------------------------------------------- */
/* Markdown helpers                                                           */
/* -------------------------------------------------------------------------- */

export type Range = { start: number; end: number }

export type MarkdownSegment = { type: "text" | "code"; text: string }

/** Locate fenced code blocks (``` / ~~~). An unfinished fence runs to the end. */
export function scanFences(text: string): Range[] {
  const ranges: Range[] = []
  let open: { char: string; len: number; start: number } | null = null

  let pos = 0
  for (;;) {
    const nl = text.indexOf("\n", pos)
    const rawEnd = nl === -1 ? text.length : nl + 1
    let contentEnd = nl === -1 ? text.length : nl
    if (contentEnd > pos && text[contentEnd - 1] === "\r") contentEnd--
    const content = text.slice(pos, contentEnd)

    if (open) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(content)
      if (close && close[1][0] === open.char && close[1].length >= open.len) {
        ranges.push({ start: open.start, end: rawEnd })
        open = null
      }
    } else {
      const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content)
      if (opener) {
        const run = opener[1]
        const rest = opener[2] ?? ""
        // CommonMark: the info string of a backtick fence may not contain backticks.
        if (!(run[0] === "`" && rest.includes("`"))) {
          open = { char: run[0], len: run.length, start: pos }
        }
      }
    }

    if (nl === -1) break
    pos = rawEnd
    if (pos >= text.length) break
  }

  if (open) ranges.push({ start: open.start, end: text.length })
  return ranges
}

/**
 * Earliest paragraph boundary that is outside every fenced code block.
 * A blank line inside an unfinished fence is skipped; null means wait for
 * more text (or the end of the reasoning block).
 */
export function findParagraphCut(text: string): number | null {
  const fences = scanFences(text)
  const paragraph = /\r?\n[ \t]*\r?\n/g
  let match: RegExpExecArray | null
  while ((match = paragraph.exec(text))) {
    const cut = match.index + match[0].length
    let insideFence = false
    for (const range of fences) {
      if (cut > range.start && cut < range.end) {
        insideFence = true
        break
      }
    }
    if (!insideFence) return cut
  }
  return null
}

/** Split text into verbatim fenced-code segments and translatable prose. */
export function splitMarkdownSegments(text: string): MarkdownSegment[] {
  const ranges = scanFences(text)
  if (!ranges.length) return text ? [{ type: "text", text }] : []
  const segments: MarkdownSegment[] = []
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) {
      segments.push({ type: "text", text: text.slice(cursor, range.start) })
    }
    segments.push({ type: "code", text: text.slice(range.start, range.end) })
    cursor = Math.max(cursor, range.end)
  }
  if (cursor < text.length) segments.push({ type: "text", text: text.slice(cursor) })
  return segments
}

/** Find complete inline code spans in a prose paragraph. */
function findInlineCodeRanges(text: string): Range[] {
  const ranges: Range[] = []
  let i = 0
  while (i < text.length) {
    if (text[i] !== "`") {
      i++
      continue
    }
    let openEnd = i
    while (openEnd < text.length && text[openEnd] === "`") openEnd++
    const len = openEnd - i

    let j = openEnd
    let closeEnd = -1
    while (j < text.length) {
      if (text[j] === "`") {
        let runEnd = j
        while (runEnd < text.length && text[runEnd] === "`") runEnd++
        if (runEnd - j === len) {
          closeEnd = runEnd
          break
        }
        j = runEnd
        continue
      }
      j++
    }

    if (closeEnd === -1) {
      i = openEnd
      continue
    }
    ranges.push({ start: i, end: closeEnd })
    i = closeEnd
  }
  return ranges
}

/**
 * Replace complete inline code spans in prose with unique placeholder tokens
 * that survive translation, and return helpers to restore or ignore them.
 */
export function protectInlineCode(text: string) {
  const ranges = findInlineCodeRanges(text)
  if (!ranges.length) {
    return {
      masked: text,
      restore: (value: string) => value,
      strip: (value: string) => value,
    }
  }

  let prefix = "⟦C"
  while (text.includes(prefix)) prefix += "C"
  const tokens: string[] = []
  const codes: string[] = []
  let masked = ""
  let cursor = 0
  for (const range of ranges) {
    masked += text.slice(cursor, range.start)
    const token = `${prefix}${tokens.length}⟧`
    tokens.push(token)
    codes.push(text.slice(range.start, range.end))
    masked += token
    cursor = range.end
  }
  masked += text.slice(cursor)

  const restore = (value: string) => {
    let out = value
    for (let i = 0; i < tokens.length; i++) out = out.split(tokens[i]).join(codes[i])
    return out
  }
  const strip = (value: string) => {
    let out = value
    for (const token of tokens) out = out.split(token).join("")
    return out
  }
  return { masked, restore, strip }
}

/**
 * Split into sentence-ish units while preserving every character. Used to keep
 * already-translated sentences verbatim and only send other sentences to the
 * translator (e.g. mixed Chinese/English reasoning with target zh-Hans).
 */
export function splitSentenceUnits(text: string): string[] {
  const units: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    let boundary =
      ch === "\n" || ch === "\r" || ch === "。" || ch === "！" || ch === "？" || ch === "；" || ch === "，"
    if (!boundary && (ch === "." || ch === "!" || ch === "?" || ch === ";")) {
      const next = text[i + 1]
      boundary = next === undefined || /\s/.test(next)
    }
    if (boundary) {
      units.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) units.push(text.slice(start))
  return units
}

/** True when the text contains anything besides whitespace, digits or punctuation. */
export function hasTranslatableText(text: string): boolean {
  return /[^\s\d\p{P}\p{S}]/u.test(text)
}

/* -------------------------------------------------------------------------- */
/* SSE rewriting                                                              */
/* -------------------------------------------------------------------------- */

function eventData(raw: string): string | null {
  const parts: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("data:")) parts.push(line.slice(5).trimStart())
  }
  if (!parts.length) return null
  return parts.join("\n").trim()
}

function deltaEvent(template: unknown, field: string, text: string) {
  const base = template && typeof template === "object" ? (template as Record<string, any>) : {}
  const choices = Array.isArray(base.choices) ? base.choices : []
  const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, any>) : {}
  const delta = first.delta && typeof first.delta === "object" ? (first.delta as Record<string, any>) : {}
  const nextDelta: Record<string, any> = {}
  if (typeof delta.role === "string") nextDelta.role = delta.role
  nextDelta[field] = text
  const chunk: Record<string, any> = {
    ...base,
    choices: [{ ...first, delta: nextDelta, finish_reason: null }, ...choices.slice(1)],
  }
  // Usage belongs to the final chunk; never duplicate it on synthesized
  // reasoning chunks when the source chunk also carried usage.
  if (chunk.usage != null) chunk.usage = null
  return `data: ${JSON.stringify(chunk)}\n\n`
}

function isMeaningful(value: unknown) {
  if (value === null || value === undefined || value === "") return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === "object") return Object.keys(value as object).length > 0
  return true
}

/**
 * Keep everything a reasoning chunk carried besides the reasoning text itself:
 * content deltas, tool calls, finish_reason, usage. Those must never be dropped
 * even if a provider sends reasoning and content (or finish_reason) together.
 */
function carryEvent(template: unknown) {
  if (!template || typeof template !== "object") return null
  const base = template as Record<string, any>
  const choices = Array.isArray(base.choices) ? base.choices : []
  const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, any>) : null
  if (!first) return null

  const delta = first.delta && typeof first.delta === "object" ? (first.delta as Record<string, any>) : null
  const restDelta: Record<string, any> = {}
  let hasDelta = false
  let hasMeaningful = false
  if (delta) {
    for (const [key, value] of Object.entries(delta)) {
      if (key === "role" || (REASONING_FIELDS as readonly string[]).includes(key)) continue
      restDelta[key] = value
      hasDelta = true
      if (isMeaningful(value)) hasMeaningful = true
    }
  }

  const hasFinish = first.finish_reason !== null && first.finish_reason !== undefined
  const hasUsage = base.usage !== null && base.usage !== undefined
  if (!hasMeaningful && !hasFinish && !hasUsage) return null

  const nextFirst: Record<string, any> = { ...first }
  if (hasDelta) nextFirst.delta = restDelta
  else delete nextFirst.delta
  const chunk: Record<string, any> = { ...base, choices: [nextFirst, ...choices.slice(1)] }
  return `data: ${JSON.stringify(chunk)}\n\n`
}

export type TranslationStreamOptions = {
  /** Target language code; used to skip text already in the target script. */
  target?: string
  /** Called once for each processed reasoning block with its final emitted text. */
  onBlock?: (text: string, info: { translated: boolean; failed: boolean }) => void
}

export function createTranslationStream(
  body: ReadableStream<Uint8Array>,
  translate: TranslateText,
  options: TranslationStreamOptions = {},
): ReadableStream<Uint8Array> {
  const target = options.target ?? "zh-Hans"
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const abort = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let closed = false

  return new ReadableStream<Uint8Array>({
    start(controller) {
      reader = body.getReader()

      const state = {
        pending: "",
        template: null as unknown,
        field: "reasoning_content",
        carry: [] as string[],
        out: "",
        translated: false,
        failed: false,
      }

      const emit = (text: string) => {
        if (closed || !text) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          closed = true
        }
      }

      const finish = () => {
        if (closed) return
        closed = true
        try {
          controller.close()
        } catch {}
      }

      const emitCarry = () => {
        if (!state.carry.length) return
        const items = state.carry
        state.carry = []
        for (const item of items) emit(item)
      }

      const reset = () => {
        state.pending = ""
        state.template = null
        state.carry = []
        state.out = ""
        state.translated = false
        state.failed = false
      }

      const translateRange = async (text: string) => {
        if (!text.trim() || abort.signal.aborted) return text
        try {
          const next = await translate(text, abort.signal)
          if (next) {
            // Safety net: Bing's auto-detect sometimes answers Chinese-targeted
            // Chinese text in English. Never accept an English-only result for
            // a sentence that contains a meaningful amount of Chinese.
            if (
              SIMPLIFIED_CHINESE.has(target.trim().toLowerCase()) &&
              scriptCount(text, CJK) >= 3 &&
              scriptCount(next, CJK) === 0
            ) {
              state.failed = true
              return text
            }
            state.translated = true
            return next
          }
        } catch {
          if (abort.signal.aborted) return text
        }
        state.failed = true
        return text
      }

      const translateUnits = async (masked: string, stripTokens: (text: string) => string) => {
        const units = splitSentenceUnits(masked)
        let result = ""
        let buffer = ""
        let pendingSpace = ""

        const flush = async () => {
          if (!buffer) return
          const source = buffer
          buffer = ""
          result += await translateRange(source)
        }

        for (const unit of units) {
          if (!unit) continue
          if (!unit.trim()) {
            if (buffer) pendingSpace += unit
            else result += unit
            continue
          }
          const significant = stripTokens(unit)
          const keep = !hasTranslatableText(significant) || isTargetUnit(significant, target)
          if (keep) {
            await flush()
            result += pendingSpace + unit
            pendingSpace = ""
          } else {
            buffer += pendingSpace + unit
            pendingSpace = ""
          }
        }
        await flush()
        result += pendingSpace
        return result
      }

      const translateProse = async (text: string) => {
        if (!text.trim()) return text
        const { masked, restore, strip } = protectInlineCode(text)
        const significant = strip(masked)
        if (!hasTranslatableText(significant)) return text

        let translated: string
        if (wantsUnitSplit(masked, target)) {
          translated = await translateUnits(masked, strip)
        } else if (isAlreadyTarget(significant, target)) {
          translated = masked
        } else {
          translated = await translateRange(masked)
        }
        return restore(translated)
      }

      const translateParagraph = async (source: string) => {
        const segments = splitMarkdownSegments(source)
        let result = ""
        for (const segment of segments) {
          if (segment.type === "code") {
            result += segment.text
          } else {
            result += await translateProse(segment.text)
          }
          if (abort.signal.aborted || closed) break
        }
        return result
      }

      const emitTranslated = async (source: string) => {
        if (!source || !state.template) return
        let text = source
        if (source.trim() && !abort.signal.aborted) {
          text = await translateParagraph(source)
        }
        if (abort.signal.aborted || closed) return
        emit(deltaEvent(state.template, state.field, text))
        state.out += text
      }

      const flushPending = async () => {
        if (!state.pending) return
        const source = state.pending
        state.pending = ""
        await emitTranslated(source)
      }

      const splitParagraphs = async () => {
        for (;;) {
          if (!state.pending || abort.signal.aborted || closed) return
          const cut = findParagraphCut(state.pending)
          if (cut === null) return
          const head = state.pending.slice(0, cut)
          state.pending = state.pending.slice(cut)
          await emitTranslated(head)
        }
      }

      const flushBlock = async () => {
        await flushPending()
        const output = state.out
        const translated = state.translated
        const failed = state.failed
        emitCarry()
        reset()
        if (options.onBlock && output.trim()) {
          try {
            options.onBlock(output, { translated, failed })
          } catch {}
        }
      }

      const onReasoning = async (base: unknown, field: string, text: string) => {
        state.template = base
        state.field = field
        // Remember non-reasoning payload (content, finish_reason, usage, ...)
        // from this chunk so it is emitted after the translated reasoning.
        const carry = carryEvent(base)
        if (carry) state.carry.push(carry)
        state.pending += text
        await splitParagraphs()
      }

      const handle = async (raw: string) => {
        const data = eventData(raw)
        if (data === null || data === "") {
          // Comments / keep-alive events carry no data; pass them through
          // without splitting the paragraph being buffered.
          emit(raw)
          return
        }
        if (data === "[DONE]") {
          await flushBlock()
          emit(raw)
          return
        }
        let json: any
        try {
          json = JSON.parse(data)
        } catch {
          await flushBlock()
          emit(raw)
          return
        }
        const first = Array.isArray(json?.choices) ? json.choices[0] : undefined
        const delta = first && typeof first === "object" ? first.delta : undefined
        let field = ""
        if (delta && typeof delta === "object") {
          for (const name of REASONING_FIELDS) {
            if (typeof delta[name] === "string" && delta[name].length > 0) {
              field = name
              break
            }
          }
        }
        if (field) {
          await onReasoning(json, field, delta[field])
          return
        }
        await flushBlock()
        emit(raw)
      }

      ;(async () => {
        let buffer = ""
        try {
          for (;;) {
            const { value, done } = await reader!.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            for (;;) {
              const match = /\r?\n\r?\n/.exec(buffer)
              if (!match) break
              const raw = buffer.slice(0, match.index + match[0].length)
              buffer = buffer.slice(match.index + match[0].length)
              await handle(raw)
            }
          }
          buffer += decoder.decode()
          if (buffer) await handle(buffer)
          await flushBlock()
          finish()
        } catch {
          // Upstream aborted or the consumer went away: close quietly.
          finish()
        }
      })()
    },
    cancel(reason) {
      closed = true
      abort.abort(reason instanceof Error ? reason : new Error("The stream was cancelled"))
      reader?.cancel(reason).catch(() => {})
    },
  })
}
