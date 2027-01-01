import { Rpc } from "@opencode/plugin/rpc"

/**
 * The server side does the actual network call to the translator, so the
 * window never talks to bing.com directly (no CORS / CSP issues there) and
 * results are cached across windows and panels.
 */
export const ThinkingTranslate = Rpc.define({
  id: "reasoning-translate",
  methods: {
    translate: {
      input: {
        type: "object",
        properties: {
          text: { type: "string" },
          target: { type: "string" },
          fresh: { type: "boolean" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          text: { type: "string" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      errors: {
        failed: {
          type: "object",
          properties: {
            message: { type: "string" },
          },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    configure: {
      input: {
        type: "object",
        properties: {
          target: { type: "string" },
          replace: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          target: { type: "string" },
          replace: { type: "boolean" },
        },
        required: ["target", "replace"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})

export type TranslateInput = { text: string; target?: string; fresh?: boolean }
export type TranslateOutput = { text: string }
export type ConfigureInput = { target?: string; replace?: boolean }
export type ConfigureOutput = { target: string; replace: boolean }
