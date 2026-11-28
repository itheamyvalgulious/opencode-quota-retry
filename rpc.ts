/**
 * Shared RPC contract between the server plugin (index.ts) and the TUI plugin
 * (tui.ts) of opencode-quota-retry.
 *
 * Plain JSON-Schema data only: this module must stay free of runtime package
 * imports so both entrypoints can load it under the plugin host runtimes.
 */

export type QuotaRetryWaiting = {
  sessionID: string
  title?: string
  /** Retries already sent (next retry is attempt+1). */
  attempt: number
  /** Epoch ms of the next scheduled retry. */
  nextRetryAt: number
  /** Epoch ms of the parsed quota reset time, when known. */
  resetAt?: number
  lastError?: string
}

export type QuotaRetryStatusOutput = {
  enabled: boolean
  /** Target session of the switch when ON (the conversation root). */
  sessionID?: string
  /** Title of the target session, when known. */
  title?: string
  waiting: QuotaRetryWaiting[]
}

export type QuotaRetryToggleOutput = {
  enabled: boolean
  /** Conversation the switch was enabled for (present when enabled). */
  sessionID?: string
  /** Human-readable result (toast text). */
  message: string
}

export type QuotaRetryUpdatedKind =
  | "armed"
  | "retry-sent"
  | "recovered"
  | "gave-up"
  | "cleared"
  | "toggled"

export type QuotaRetryUpdatedEvent = {
  kind: QuotaRetryUpdatedKind
  enabled: boolean
  message: string
}

/**
 * Portable RPC definition (JSON Schema flavor). The server registers it with
 * `ctx.rpc.register(QuotaRetryRpc, handlers)`; the TUI calls it through
 * `context.client.rpc(QuotaRetryRpc)`.
 */
export const QuotaRetryRpc = {
  id: "quota-retry",
  methods: {
    status: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          sessionID: { type: "string" },
          title: { type: "string" },
          waiting: {
            type: "array",
            items: {
              type: "object",
              properties: {
                sessionID: { type: "string" },
                title: { type: "string" },
                attempt: { type: "number" },
                nextRetryAt: { type: "number" },
                resetAt: { type: "number" },
                lastError: { type: "string" },
              },
              required: ["sessionID", "attempt", "nextRetryAt"],
              additionalProperties: false,
            },
          },
        },
        required: ["enabled", "waiting"],
        additionalProperties: false,
      },
    },
    toggle: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          sessionID: { type: "string" },
          message: { type: "string" },
        },
        required: ["enabled", "message"],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: {
          kind: { type: "string" },
          enabled: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["kind", "enabled", "message"],
        additionalProperties: false,
      },
    },
  },
} as const
