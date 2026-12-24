import { Plugin } from "@opencode/plugin"
import { ThinkingTranslate } from "./rpc.js"
import type { TranslateInput } from "./rpc.js"
import { createTranslator } from "./bing.js"

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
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
    const fallbackTarget = text(options.target) ?? "zh-Hans"

    await ctx.rpc.register(ThinkingTranslate, {
      async translate(value, context) {
        const input = value as TranslateInput
        const source = typeof input.text === "string" ? input.text.trim() : ""
        if (!source) return { text: "" }

        try {
          return { text: await translator.translate(source, text(input.target) ?? fallbackTarget, context.signal) }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return context.error("failed", message, { message })
        }
      },
    })
  },
})
