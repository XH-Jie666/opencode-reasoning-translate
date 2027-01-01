/**
 * Translation backends.
 *
 * `bing` uses the same endpoint the Bing Translator web page calls
 * (`ttranslatev3`). It is not an official API: the page token is scraped and
 * refreshed, and requests are split so a single call stays under the endpoint's
 * limit. `www.bing.com` often answers with an empty body outside its region, so
 * `cn.bing.com` is tried first.
 *
 * `azure` talks to the official Azure AI Translator endpoint and needs a key.
 */

export type TranslatorOptions = {
  provider?: "bing" | "azure"
  hosts?: string[]
  azureKey?: string
  azureRegion?: string
}

export interface Translator {
  /** `fresh` bypasses the in-memory cache, so an explicit "translate again" reaches the backend. */
  translate(text: string, target: string, signal?: AbortSignal, fresh?: boolean): Promise<string>
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const DEFAULT_HOSTS = ["cn.bing.com", "www.bing.com"]
const CHUNK = 900
const CACHE_MAX = 400
const CACHE_MAX_CHARS = 2_000_000
const CACHE_TTL = 30 * 60_000
const CONCURRENCY = 4
const REQUEST_TIMEOUT = 20_000
const PAGE_TIMEOUT = 10_000

/** Bump when the text handling changes, so older cached results are not reused. */
const VERSION = 3

/** Stands in for `+`, which the translator drops; the engine leaves it untouched. */
const PLUS = "⟦P⟧"

type BingSession = {
  host: string
  cookie: string
  ig: string
  iid: string
  key: string
  token: string
  counter: number
  expires: number
}

type CacheEntry = { text: string; at: number }

type Waiter = {
  resolve: () => void
  reject: (error: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
}

function abortError(signal?: AbortSignal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? "The operation was aborted" : String(reason))
  error.name = "AbortError"
  return error
}

function hostList(hosts: string[] | undefined) {
  const list = (hosts ?? []).map((host) => host.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "")).filter(Boolean)
  return list.length ? list : DEFAULT_HOSTS
}

/** Settle with `promise`, unless the caller aborts first. The shared promise keeps running. */
function waitAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Fetch a URL with a deadline and an optional caller signal. The timeout is
 * reported as a readable error so a stuck upstream does not hang a job forever.
 */
async function fetchText(url: string, init: RequestInit, signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetch(url, { ...init, signal: combined })
    const body = await response.text()
    return { response, body }
  } catch (error) {
    if (timeout.aborted && !signal?.aborted) throw new Error("Translator request timed out")
    throw error
  }
}

async function openSession(hosts: string[]): Promise<BingSession> {
  let failure: unknown

  for (const host of hosts) {
    try {
      const { response, body: html } = await fetchText(
        `https://${host}/translator`,
        { headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" } },
        undefined,
        PAGE_TIMEOUT,
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)

      const ig = /IG:"([^"]+)"/.exec(html)?.[1]
      const iid = /data-iid="([^"]+)"/.exec(html)?.[1]
      const abuse = /params_AbusePreventionHelper\s*=\s*\[([^\]]+)\]/.exec(html)?.[1]
      if (!ig || !iid || !abuse) throw new Error("could not read the translator page")

      const [key, token] = abuse.split(",").map((value) => value.trim().replace(/^"|"$/g, ""))
      if (!key || !token) throw new Error("could not read the translator token")

      const cookie = (response.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).join("; ")

      return { host, cookie, ig, iid, key, token, counter: 0, expires: Date.now() + 40 * 60_000 }
    } catch (error) {
      failure = error
    }
  }

  throw failure instanceof Error ? failure : new Error("Bing Translator is unreachable")
}

type Chunk = { text: string; sep: string }

/**
 * Split on line boundaries so the translated text keeps its line structure.
 * `sep` is the original whitespace that follows the chunk (the newline run
 * before the next chunk), so joining translated pieces never invents or drops
 * line breaks. A line longer than `CHUNK` is hard-split with an empty `sep`,
 * so a single long line is re-joined without newlines.
 */
function chunk(text: string): Chunk[] {
  const chunks: Chunk[] = []
  const tokens = text.split(/(\n+)/)
  let current = ""
  let after = ""

  const flush = (sep: string) => {
    if (current.trim()) chunks.push({ text: current, sep })
    current = ""
    after = ""
  }

  for (let index = 0; index < tokens.length; index += 2) {
    const line = tokens[index]
    const gap = tokens[index + 1] ?? ""
    if (!line) continue

    if (line.length > CHUNK) {
      flush(after)
      for (let start = 0; start < line.length; start += CHUNK) {
        const piece = line.slice(start, start + CHUNK)
        const last = start + CHUNK >= line.length
        chunks.push({ text: piece, sep: last ? gap : "" })
      }
      continue
    }

    if (current && current.length + after.length + line.length > CHUNK) {
      flush(after)
      current = line
      after = gap
      continue
    }

    current = current ? `${current}${after}${line}` : line
    after = gap
  }

  flush(after)
  return chunks
}

export function createTranslator(options: TranslatorOptions = {}): Translator {
  const provider = options.provider ?? (options.azureKey ? "azure" : "bing")
  const hosts = hostList(options.hosts)
  const cache = new Map<string, CacheEntry>()
  let cacheChars = 0

  let session: BingSession | undefined
  let opening: Promise<BingSession> | undefined
  let active = 0
  const waiting: Waiter[] = []

  /** Take a concurrency slot, or wait for one while honouring the caller's signal. */
  function acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal))
    if (active < CONCURRENCY) {
      active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal }
      waiter.onAbort = () => {
        const index = waiting.indexOf(waiter)
        if (index === -1) return
        waiting.splice(index, 1)
        reject(abortError(signal))
      }
      signal?.addEventListener("abort", waiter.onAbort, { once: true })
      waiting.push(waiter)
    })
  }

  function release() {
    while (waiting.length > 0) {
      const waiter = waiting.shift()!
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort)
      if (waiter.signal?.aborted) {
        waiter.reject(abortError(waiter.signal))
        continue
      }
      // Hand the slot straight to the waiter (active stays unchanged), so a new
      // caller cannot slip in first and push the pool over CONCURRENCY.
      waiter.resolve()
      return
    }
    active = Math.max(0, active - 1)
  }

  async function ensure(force = false, signal?: AbortSignal) {
    if (signal?.aborted) throw abortError(signal)
    if (!force && session && session.expires > Date.now()) return session
    if (!opening) {
      opening = openSession(hosts)
        .then((next) => {
          session = next
          return next
        })
        .finally(() => {
          opening = undefined
        })
    }
    return waitAbortable(opening, signal)
  }

  async function bing(current: BingSession, text: string, target: string, signal?: AbortSignal) {
    current.counter += 1
    const url =
      `https://${current.host}/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(current.ig)}` +
      `&IID=${encodeURIComponent(`${current.iid}.${current.counter}`)}`

    const { response, body } = await fetchText(
      url,
      {
        method: "POST",
        headers: {
          "user-agent": UA,
          "accept-language": "en-US,en;q=0.9",
          "content-type": "application/x-www-form-urlencoded",
          cookie: current.cookie,
          referer: `https://${current.host}/translator`,
          origin: `https://${current.host}`,
        },
        body: new URLSearchParams({
          fromLang: "auto-detect",
          to: target,
          text,
          token: current.token,
          key: current.key,
        }),
      },
      signal,
    )

    let payload: unknown
    try {
      payload = JSON.parse(body)
    } catch {
      throw new Error(`Bing returned no translation (HTTP ${response.status})`)
    }

    const translated = (payload as Array<{ translations?: Array<{ text?: string }> }> | undefined)?.[0]?.translations?.[0]?.text
    if (typeof translated !== "string" || !translated) {
      throw new Error(`Bing returned no translation (HTTP ${response.status})`)
    }

    return translated
  }

  async function azure(text: string, target: string, signal?: AbortSignal) {
    if (!options.azureKey) throw new Error("azureKey is not configured")

    const url = `https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${encodeURIComponent(target)}`
    const { response, body } = await fetchText(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Ocp-Apim-Subscription-Key": options.azureKey,
          ...(options.azureRegion ? { "Ocp-Apim-Subscription-Region": options.azureRegion } : {}),
        },
        body: JSON.stringify([{ text }]),
      },
      signal,
    )

    if (!response.ok) throw new Error(`Azure Translator failed (HTTP ${response.status})`)
    let payload: Array<{ translations?: Array<{ text?: string }> }>
    try {
      payload = JSON.parse(body) as Array<{ translations?: Array<{ text?: string }> }>
    } catch {
      throw new Error("Azure Translator returned an invalid response")
    }
    const translated = payload?.[0]?.translations?.[0]?.text
    if (!translated) throw new Error("Azure Translator returned no translation")
    return translated
  }

  async function translateChunk(text: string, target: string, signal?: AbortSignal) {
    await acquire(signal)
    try {
      if (provider === "azure") return await azure(text, target, signal)

      const current = await ensure(false, signal)
      if (signal?.aborted) throw abortError(signal)
      try {
        return await bing(current, text, target, signal)
      } catch (error) {
        if (signal?.aborted) throw error
        // Concurrent chunks share one page session: if another chunk already
        // replaced it, retry with that session instead of forcing another refresh.
        const refreshed = session === current ? await ensure(true, signal) : await ensure(false, signal)
        if (signal?.aborted) throw abortError(signal)
        return await bing(refreshed, text, target, signal)
      }
    } finally {
      release()
    }
  }

  function cacheCost(key: string, entry: CacheEntry) {
    return key.length + entry.text.length
  }

  function getCached(key: string) {
    const entry = cache.get(key)
    if (!entry) return undefined
    if (Date.now() - entry.at >= CACHE_TTL) {
      cache.delete(key)
      cacheChars = Math.max(0, cacheChars - cacheCost(key, entry))
      return undefined
    }
    return entry.text
  }

  function remember(key: string, text: string) {
    const previous = cache.get(key)
    if (previous) {
      cache.delete(key)
      cacheChars = Math.max(0, cacheChars - cacheCost(key, previous))
    }

    const entry: CacheEntry = { text, at: Date.now() }
    const cost = cacheCost(key, entry)
    if (cost <= CACHE_MAX_CHARS) {
      cache.set(key, entry)
      cacheChars += cost
    }

    while (cache.size > CACHE_MAX || cacheChars > CACHE_MAX_CHARS) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      const removed = cache.get(oldest)
      cache.delete(oldest)
      if (removed) cacheChars = Math.max(0, cacheChars - cacheCost(oldest, removed))
    }
  }

  return {
    async translate(text, target, signal, fresh = false) {
      const source = text.trim()
      if (!source) return ""
      if (signal?.aborted) throw abortError(signal)

      const key = `${VERSION}\u0000${target}\u0000${source}`
      if (!fresh) {
        const cached = getCached(key)
        if (cached !== undefined) return cached
      }

      const pieces = chunk(source)
      // Azure keeps "+" intact, so only Bing needs the placeholder.
      const guardPlus = provider === "bing"
      let result = ""

      for (let index = 0; index < pieces.length; index++) {
        const piece = pieces[index]
        if (signal?.aborted) throw abortError(signal)
        // The Bing web translator silently drops "+", which breaks `1+1` and
        // diffs. Send a marker instead and put the plus back afterwards.
        const guarded = guardPlus ? piece.text.replace(/\+/g, PLUS) : piece.text
        const translated = await translateChunk(guarded, target, signal)
        const text = guardPlus ? translated.split(PLUS).join("+") : translated
        result += (index > 0 ? pieces[index - 1].sep : "") + text
      }

      if (signal?.aborted) throw abortError(signal)
      result = result.trim()
      remember(key, result)
      return result
    },
  }
}
