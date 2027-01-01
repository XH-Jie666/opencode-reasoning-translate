import { Plugin } from "@opencode/plugin"
import { ThinkingTranslate } from "./rpc.js"
import type { ConfigureInput, TranslateInput } from "./rpc.js"
import { createTranslator } from "./bing.js"
import { createTranslationMemo, createTranslationStream, isAlreadyTarget } from "./stream.js"

const STREAM_TIMEOUT = 10_000

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function bool(value: unknown) {
  return typeof value === "boolean" ? value : undefined
}

function splitSpace(value: string) {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(value)
  if (!match) return { lead: "", core: value, trail: "" }
  return { lead: match[1], core: match[2], trail: match[3] }
}

export default Plugin.define({
  id: "reasoning-translate",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Record<string, unknown>
    const requested = typeof options.provider === "string" ? options.provider.trim().toLowerCase() : ""
    const provider = requested === "azure" || requested === "bing" ? requested : undefined
    const hosts = Array.isArray(options.hosts) ? options.hosts.filter((host): host is string => typeof host === "string") : undefined
    const azureKey = text(options.azureKey)

    const translator = createTranslator({
      provider,
      hosts,
      azureKey,
      azureRegion: text(options.azureRegion),
    })
    const defaultTarget = text(options.target) ?? "zh-Hans"
    const state = {
      target: defaultTarget,
      replace: bool(options.replace) ?? false,
    }
    const produced = createTranslationMemo(2000)

    /**
     * Merge persisted settings into this instance's state. OpenCode loads a
     * separate plugin instance per workspace location, so the HTTP hook calls
     * this to pick up settings configured from another window/location.
     */
    async function refreshSettings() {
      try {
        const stored = await ctx.storage.get("settings")
        if (stored && typeof stored === "object" && !Array.isArray(stored)) {
          const record = stored as Record<string, unknown>
          const storedTarget = text(record.target)
          if (storedTarget) state.target = storedTarget
          const storedReplace = bool(record.replace)
          if (storedReplace !== undefined) state.replace = storedReplace
        }
      } catch {}
      return state
    }

    await refreshSettings()

    async function persist() {
      try {
        await ctx.storage.set("settings", { target: state.target, replace: state.replace })
      } catch {}
    }

    async function translatePreservingSpace(source: string, target: string, signal?: AbortSignal) {
      const { lead, core, trail } = splitSpace(source)
      if (!core) return source
      if (isAlreadyTarget(core, target)) return source
      const timeout = AbortSignal.timeout(STREAM_TIMEOUT)
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
      const translated = await translator.translate(core, target, combined)
      if (!translated) throw new Error("Translator returned an empty result")
      return `${lead}${translated}${trail}`
    }

    // When "replace original" is enabled, rewrite the provider's SSE stream
    // before OpenCode stores or displays it, so the reasoning in the main
    // transcript (and new history entries) is the translation itself.
    await ctx.session.hook("http.response", async (event) => {
      if (event.kind !== "primary") return
      const contentType = event.response.headers.get("content-type") ?? ""
      if (!contentType.includes("text/event-stream") || !event.response.body) return
      const current = await refreshSettings()
      if (!current.replace) return

      const target = current.target
      const headers = new Headers(event.response.headers)
      headers.delete("content-length")
      // The rewritten body is plain UTF-8 SSE; the original stream may have
      // been decompressed while keeping its Content-Encoding header.
      headers.delete("content-encoding")
      const stream = createTranslationStream(
        event.response.body,
        (source, signal) => translatePreservingSpace(source, target, signal),
        {
          target,
          onBlock: (output, info) => {
            if (!info.failed) produced.remember(target, output)
          },
        },
      )
      event.response = new Response(stream, {
        status: event.response.status,
        statusText: event.response.statusText,
        headers,
      })
    })

    await ctx.rpc.register(ThinkingTranslate, {
      async translate(value, context) {
        const input = value as TranslateInput
        const source = typeof input.text === "string" ? input.text.trim() : ""
        if (!source) return { text: "" }

        const target = text(input.target) ?? (await refreshSettings()).target
        // The side panel translates every visible reasoning block. When
        // "replace original" is on, those blocks already hold translations:
        // skip text already in the target script, or text this plugin just
        // produced for that target (covers Latin targets and zh-Hant too).
        if (isAlreadyTarget(source, target) || produced.has(target, source)) {
          return { text: source }
        }

        try {
          // "Translate again" passes fresh: true so the server cache is bypassed and the backend is asked anew.
          return { text: await translator.translate(source, target, context.signal, input.fresh === true) }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return context.error("failed", message, { message })
        }
      },
      async configure(value) {
        const input = value as ConfigureInput
        // Start from the last persisted settings so an instance for another
        // workspace location does not compare against stale local state and
        // skip persisting a real change.
        await refreshSettings()
        const nextTarget = text(input.target)
        const nextReplace = bool(input.replace)
        let changed = false
        if (nextTarget && nextTarget !== state.target) {
          state.target = nextTarget
          changed = true
        }
        if (nextReplace !== undefined && nextReplace !== state.replace) {
          state.replace = nextReplace
          changed = true
        }
        if (changed) await persist()
        return { target: state.target, replace: state.replace }
      },
    })
  },
})
