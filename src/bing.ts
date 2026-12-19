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
  translate(text: string, target: string, signal?: AbortSignal): Promise<string>
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const DEFAULT_HOSTS = ["cn.bing.com", "www.bing.com"]
const CHUNK = 900
const CACHE_MAX = 400
const CACHE_TTL = 30 * 60_000
const CONCURRENCY = 4

/** Bump when the text handling changes, so older cached results are not reused. */
const VERSION = 2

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

function hostList(hosts: string[] | undefined) {
  const list = (hosts ?? []).map((host) => host.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "")).filter(Boolean)
  return list.length ? list : DEFAULT_HOSTS
}

async function openSession(hosts: string[]): Promise<BingSession> {
  let failure: unknown

  for (const host of hosts) {
    try {
      const response = await fetch(`https://${host}/translator`, {
        headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)

      const html = await response.text()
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

/** Split on line boundaries so the translated text keeps its line structure. */
function chunk(text: string) {
  const chunks: string[] = []
  let current = ""

  const flush = () => {
    if (current.trim()) chunks.push(current)
    current = ""
  }

  for (const line of text.split("\n")) {
    if (line.length > CHUNK) {
      flush()
      for (let index = 0; index < line.length; index += CHUNK) chunks.push(line.slice(index, index + CHUNK))
      continue
    }

    if (current.length + line.length + 1 > CHUNK) flush()
    current = current ? `${current}\n${line}` : line
  }

  flush()
  return chunks
}

export function createTranslator(options: TranslatorOptions = {}): Translator {
  const provider = options.provider ?? (options.azureKey ? "azure" : "bing")
  const hosts = hostList(options.hosts)
  const cache = new Map<string, { text: string; at: number }>()

  let session: BingSession | undefined
  let opening: Promise<BingSession> | undefined
  let active = 0
  const waiting: Array<() => void> = []

  async function acquire() {
    if (active < CONCURRENCY) {
      active += 1
      return
    }
    await new Promise<void>((resolve) => waiting.push(resolve))
    active += 1
  }

  function release() {
    active -= 1
    waiting.shift()?.()
  }

  async function ensure(force = false) {
    if (!force && session && session.expires > Date.now()) return session
    if (opening) return opening
    opening = openSession(hosts)
      .then((next) => {
        session = next
        return next
      })
      .finally(() => {
        opening = undefined
      })
    return opening
  }

  async function bing(current: BingSession, text: string, target: string, signal?: AbortSignal) {
    current.counter += 1
    const url =
      `https://${current.host}/ttranslatev3?isVertical=1&&IG=${encodeURIComponent(current.ig)}` +
      `&IID=${encodeURIComponent(`${current.iid}.${current.counter}`)}`

    const response = await fetch(url, {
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
      signal,
    })

    const body = await response.text()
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
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Ocp-Apim-Subscription-Key": options.azureKey,
        ...(options.azureRegion ? { "Ocp-Apim-Subscription-Region": options.azureRegion } : {}),
      },
      body: JSON.stringify([{ text }]),
      signal,
    })

    if (!response.ok) throw new Error(`Azure Translator failed (HTTP ${response.status})`)
    const payload = (await response.json()) as Array<{ translations?: Array<{ text?: string }> }>
    const translated = payload?.[0]?.translations?.[0]?.text
    if (!translated) throw new Error("Azure Translator returned no translation")
    return translated
  }

  async function translateChunk(text: string, target: string, signal?: AbortSignal) {
    await acquire()
    try {
      if (provider === "azure") return await azure(text, target, signal)

      const current = await ensure()
      try {
        return await bing(current, text, target, signal)
      } catch (error) {
        if (signal?.aborted) throw error
        const refreshed = await ensure(true)
        return await bing(refreshed, text, target, signal)
      }
    } finally {
      release()
    }
  }

  function remember(key: string, text: string) {
    cache.delete(key)
    cache.set(key, { text, at: Date.now() })

    while (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  return {
    async translate(text, target, signal) {
      const source = text.trim()
      if (!source) return ""

      const key = `${VERSION}\u0000${target}\u0000${source}`
      const hit = cache.get(key)
      if (hit && Date.now() - hit.at < CACHE_TTL) return hit.text

      const parts: string[] = []

      for (const piece of chunk(source)) {
        // The Bing web translator silently drops "+", which breaks `1+1` and
        // diffs. Send a marker instead and put the plus back afterwards.
        const guarded = piece.replace(/\+/g, PLUS)
        const translated = await translateChunk(guarded, target, signal)
        parts.push(guarded === piece ? translated : translated.split(PLUS).join("+"))
      }

      const result = parts.join("\n").trim()
      remember(key, result)
      return result
    },
  }
}
