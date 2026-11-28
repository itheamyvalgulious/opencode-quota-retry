// ── opencode-quota-retry: conversation-scoped retry for GPT 5h usage-limit errors ──
//
// The sidebar switch is scoped to ONE conversation. When the user clicks it
// ON, only the session they were viewing plus that conversation's subagent
// (child) sessions become eligible for retry — quota failures in every other
// session are ignored (no server-wide arming, no global session scan). The
// switch defaults to OFF and persists across restarts
// (~/.local/state/opencode/quota-retry.json: {enabled, sessionID}).
//
// Retries are armed only on EXPLICIT quota failures, in two ways, both
// restricted to the active conversation:
//   • live: a session.execution.failed event whose error matches the quota
//     fingerprints, for a session inside the active conversation;
//   • on enable: the conversation's sessions are inspected once — a session
//     is armed only if its transcript ends with an assistant message that
//     carries a quota error.
//
// When an in-scope session's execution fails with a provider quota error
// (e.g. the ChatGPT/Codex "5h usage limit" 429), this plugin takes over the
// retry loop:
//
//   • Retry #1: resend the last user message verbatim (history untouched).
//   • Retry #2+: first undo the trailing failed exchange(s) — the reach-limit
//     assistant message(s) plus this plugin's earlier identical resends — via
//     the server's revert stage/commit HTTP API, then send the original
//     message again. The transcript never accumulates error messages.
//   • Scheduling: if the error text or the 429 response headers/body expose a
//     quota reset timestamp, the retry is scheduled at resetAt + buffer
//     (default 60s). Otherwise it falls back to a fixed interval (default
//     30min). Each new failure re-reads the reset time.
//
// Platform notes (opencode 2.0.x):
//   • session.revert is not bridged into the plugin context
//     (anomalyco/opencode#51599), so the undo step self-calls the HTTP API
//     using the background-service discovery file
//     (~/.local/state/opencode/service.json: url + password, basic auth).
//     When discovery is unavailable the retry still happens, just without
//     the undo step.
//   • ctx.event.subscribe() is server-wide: every loaded location runs a
//     plugin instance and sees every session event, so each session is only
//     handled by the instance whose ctx.location matches the session's
//     location (ownership resolved via session.get and cached).
//   • The `retry` hook vetoes OpenCode's built-in short-backoff retries for
//     quota errors, but only for sessions of the active conversation (inside
//     a 5h window the short backoffs are pointless); every other session
//     keeps OpenCode's own retry behavior untouched.
//   • Pending retry state is persisted via ctx.storage (per-session keys) so
//     a server restart resumes the active conversation's loop instead of
//     dropping it; out-of-scope leftovers are purged on resume.

import type { Plugin as NS } from "@opencode/plugin"
import { appendFile, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { QuotaRetryRpc } from "./rpc.ts"
import type { QuotaRetryStatusOutput, QuotaRetryWaiting } from "./rpc.ts"

// ── Types ──────────────────────────────────────────────────────────────────

type StructuredError = { type?: string; message?: string; status?: number }

type FileAttachment = {
  uri: string
  name?: string
  description?: string
  mention?: { start: number; end: number; text: string }
}

type AgentAttachment = { name: string; mention?: unknown }
type SkillAttachment = { id: string; mention?: unknown }

type MessageInfo = {
  id: string
  type: string
  text?: string
  files?: FileAttachment[]
  agents?: AgentAttachment[]
  skills?: SkillAttachment[]
  error?: StructuredError
}

type PendingState = {
  sessionID: string
  /** Original user message text to resend. */
  text: string
  files?: FileAttachment[]
  agents?: AgentAttachment[]
  skills?: SkillAttachment[]
  /** Number of retries already sent (next retry is attempt+1). */
  attempt: number
  /** Epoch ms of the next scheduled retry. */
  nextAttemptAt: number
  /** Assistant message that carried the quota error (undo anchor). */
  lastAssistantID?: string
  lastError?: string
  /** Parsed quota reset time (epoch ms), when known. */
  resetAt?: number
}

type Cached429 = { at: number; resetAt?: number; body?: string }

type Entry = { state: PendingState; timer: ReturnType<typeof setTimeout> | null }

// ── Defaults ───────────────────────────────────────────────────────────────

// Quota-error fingerprints. Deliberately specific to long-window (5h / usage
// cap / quota) errors so ordinary per-minute 429s keep using OpenCode's own
// fast internal retries.
const DEFAULT_PATTERNS: readonly string[] = [
  "\\b5\\s*-?\\s*h(ours?|rs?)?\\b", // "5h", "5 hours", "5-hour"
  "usage\\s+limit", // "You've hit your usage limit"
  "limit[^\\n]{0,60}reset", // "your usage limit will reset at ..."
  "quota\\s+(exceeded|exhausted)",
  "insufficient[_\\s-]*quota",
  "reached\\s+(your\\s+)?(usage\\s+)?limit",
  "usage\\s+cap",
]

const STORAGE_PREFIX = "pending/"
const RESET_CACHE_TTL_MS = 15 * 60_000 // 429 header/body capture freshness
const DEFER_BUSY_MS = 5 * 60_000 // session busy at fire time → check again soon
const MIN_RESUME_DELAY_MS = 15_000 // let the server settle after a restart

// ── Plugin ─────────────────────────────────────────────────────────────────

export default {
  id: "quota-retry",

  async setup(ctx: NS.Context) {
    // Loose alias: the plugin context shape drifts between 2.0.x releases and
    // some calls (revert) are plain HTTP anyway.
    const c = ctx as unknown as {
      session: {
        get(input: { sessionID: string }): Promise<unknown>
        context(input: { sessionID: string }): Promise<unknown>
        prompt(input: Record<string, unknown>): Promise<unknown>
        hook(name: string, cb: (event: never) => unknown): Promise<unknown>
      }
      storage: {
        get(key: string): Promise<unknown>
        set(key: string, value: unknown): Promise<void>
        remove(key: string): Promise<void>
        scan(input: { prefix: string; limit?: number }): Promise<unknown>
      }
      event: {
        subscribe(input: { signal?: AbortSignal }): AsyncIterable<unknown>
      }
      rpc: {
        register(
          definition: unknown,
          handlers: Record<string, unknown>,
        ): Promise<{
          dispose(): Promise<void>
          events: { emit(name: string, data: unknown): Promise<void> }
        }>
      }
      options?: Record<string, unknown>
      location?: { directory?: string; workspaceID?: string | null }
    }

    // ── Options ──────────────────────────────────────────────────────────

    const rawOpts = (c.options ?? {}) as Record<string, unknown>
    const num = (v: unknown, fallback: number): number =>
      typeof v === "number" && Number.isFinite(v) ? v : fallback

    const enabled = rawOpts.enabled !== false
    if (!enabled) return

    const intervalMs = Math.max(
      10_000,
      typeof rawOpts.intervalMs === "number"
        ? rawOpts.intervalMs
        : num(rawOpts.intervalMinutes, 30) * 60_000,
    )
    const resetBufferMs = Math.max(0, num(rawOpts.resetBufferSeconds, 60) * 1000)
    const maxResetWaitMs = Math.max(60_000, num(rawOpts.maxResetWaitHours, 6) * 3_600_000)
    const maxAttempts = Math.max(0, num(rawOpts.maxAttempts, 0)) // 0 = unlimited
    const revertFiles = rawOpts.revertFiles === true
    const vetoInternalRetries = rawOpts.vetoInternalRetries !== false
    const patternSources = Array.isArray(rawOpts.patterns)
      ? (rawOpts.patterns as unknown[]).map(String)
      : [...DEFAULT_PATTERNS]
    const patterns: RegExp[] = []
    for (const src of patternSources) {
      try {
        patterns.push(new RegExp(src, "i"))
      } catch {
        // ignore invalid user pattern
      }
    }
    const serviceUrlOverride =
      typeof rawOpts.serviceUrl === "string" ? rawOpts.serviceUrl.replace(/\/+$/, "") : undefined
    const servicePasswordOverride =
      typeof rawOpts.servicePassword === "string" ? rawOpts.servicePassword : ""

    // ── Visibility: in-TUI toasts (via RPC events) + own log/status files ──
    // The background service's stdout goes to /dev/null, so console.log is
    // invisible to the user. Milestones are pushed to connected TUIs through
    // the RPC "updated" event (the TUI plugin renders them as toasts), and
    // mirrored into a dedicated log file + JSON status file.

    const ocStateDir = join(
      process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
      "opencode",
    )
    const logFile = join(ocStateDir, "quota-retry.log")
    const statusFile = join(ocStateDir, "quota-retry-status.json")

    let rpcReg:
      | {
          dispose(): Promise<void>
          events: { emit(name: string, data: unknown): Promise<void> }
        }
      | undefined

    /** Push a milestone to every connected TUI (rendered as a toast there). */
    async function emitUpdated(kind: string, message: string): Promise<void> {
      if (!rpcReg) return
      try {
        await rpcReg.events.emit("updated", { kind, enabled: await isEnabled(), message })
      } catch {
        // no TUI connected / event undeliverable — ignore
      }
    }

    const safeStringify = (v: unknown): string => {
      if (typeof v === "string") return v
      try {
        return JSON.stringify(v)
      } catch {
        return String(v)
      }
    }

    type WaitingEntry = {
      sessionID: string
      title?: string
      attempt: number
      nextRetryAt: string
      resetAt?: string
      lastError?: string
    }
    const recent: { at: string; level: string; msg: string }[] = []
    const instanceKey = String(c.location?.directory ?? "unknown")

    /**
     * Rewrite the shared status file. Multiple location instances share it,
     * so entries this instance owns (or has cleared) are replaced/dropped
     * while sibling instances' entries are preserved — but ONLY entries that
     * still belong to the ACTIVE conversation; out-of-scope leftovers
     * (pre-scope-era arming, re-scoped switch, switch OFF) are dropped so
     * the file self-cleans and the sidebar never shows foreign sessions.
     */
    async function writeStatus(): Promise<void> {
      try {
        const mine: WaitingEntry[] = []
        for (const { state } of pending.values()) {
          mine.push({
            sessionID: state.sessionID,
            title: titles.get(state.sessionID),
            attempt: state.attempt,
            nextRetryAt: new Date(state.nextAttemptAt).toISOString(),
            resetAt: state.resetAt ? new Date(state.resetAt).toISOString() : undefined,
            lastError: state.lastError,
          })
        }
        const mineIDs = new Set(mine.map((e) => e.sessionID))
        let prevWaiting: WaitingEntry[] = []
        let prevRecent: Record<string, unknown> = {}
        try {
          const prev = JSON.parse(await readFile(statusFile, "utf8")) as {
            waiting?: WaitingEntry[]
            recentByInstance?: Record<string, unknown>
          }
          if (Array.isArray(prev.waiting)) prevWaiting = prev.waiting
          if (prev.recentByInstance && typeof prev.recentByInstance === "object")
            prevRecent = prev.recentByInstance
        } catch {
          // fresh file
        }
        const ctl = await getControl()
        const kept: WaitingEntry[] = []
        for (const e of prevWaiting) {
          if (!e || typeof e.sessionID !== "string") continue
          if (mineIDs.has(e.sessionID)) continue
          if (gateCache.get(e.sessionID)?.owned === true) continue
          if (!ctl.enabled || !ctl.sessionID || !(await inScope(e.sessionID))) continue
          kept.push(e)
        }
        await writeFile(
          statusFile,
          JSON.stringify(
            {
              updatedAt: new Date().toISOString(),
              waiting: [...kept, ...mine],
              recentByInstance: { ...prevRecent, [instanceKey]: recent.slice(-15) },
            },
            null,
            2,
          ) + "\n",
        )
      } catch {
        // status file is best-effort
      }
    }

    const log = (level: "info" | "warn" | "error", msg: string, extra?: unknown): void => {
      const line = `[quota-retry] ${msg}${extra !== undefined ? ` ${safeStringify(extra)}` : ""}`
      if (level === "error") console.error(line)
      else console.log(line)
      const at = new Date().toISOString()
      recent.push({ at, level, msg: line })
      if (recent.length > 30) recent.shift()
      void appendFile(logFile, `${at} ${level.toUpperCase()} ${line}\n`).catch(() => {})
      void writeStatus()
    }

    // ── Manual switch, scoped to ONE conversation (shared across instances, ──
    //    survives restarts)
    // Persisted next to service.json so every plugin instance (one per loaded
    // location) and every restart sees the same switch position: ON means
    // "retry quota failures, but only inside the stored conversation (the
    // sessionID plus its subagent child sessions)". OFF — the default, and
    // also the effective state when no sessionID is stored — leaves the
    // plugin fully inert: no arming, no firing, no internal-retry veto.

    type Control = { enabled: boolean; sessionID?: string }

    const controlFile = join(ocStateDir, "quota-retry.json")
    let controlCache: { value: Control; at: number } | null = null

    async function readControl(): Promise<Control> {
      try {
        const parsed = JSON.parse(await readFile(controlFile, "utf8")) as {
          enabled?: unknown
          sessionID?: unknown
        }
        return {
          enabled: parsed?.enabled === true,
          sessionID:
            typeof parsed?.sessionID === "string" && parsed.sessionID ? parsed.sessionID : undefined,
        }
      } catch {
        return { enabled: false } // default OFF until the user clicks enable
      }
    }

    async function getControl(): Promise<Control> {
      const now = Date.now()
      if (controlCache && now - controlCache.at < 2_000) return controlCache.value
      const value = await readControl()
      controlCache = { value, at: now }
      return value
    }

    async function setControl(value: Control): Promise<void> {
      controlCache = { value, at: Date.now() }
      try {
        await writeFile(
          controlFile,
          JSON.stringify({ ...value, updatedAt: new Date().toISOString() }, null, 2) + "\n",
        )
      } catch (e) {
        log("warn", `failed to persist switch state: ${String(e)}`)
      }
    }

    async function isEnabled(): Promise<boolean> {
      const ctl = await getControl()
      return ctl.enabled && typeof ctl.sessionID === "string"
    }

    // ── Runtime state ────────────────────────────────────────────────────

    const pending = new Map<string, Entry>()
    /** Sessions whose execution was started by our own prompt. */
    const selfStarted = new Set<string>()
    /** Sessions currently executing. */
    const busy = new Set<string>()
    /** Per-session ownership/parent resolution cache. */
    const gateCache = new Map<string, { owned: boolean; child: boolean; parentID?: string }>()
    /** Resolved parentID per session (conversation-scope walks). */
    const parentCache = new Map<string, string | undefined>()
    /** Session titles for friendlier notifications. */
    const titles = new Map<string, string>()
    /** Last 429 response capture per session (headers/body reset hints). */
    const last429 = new Map<string, Cached429>()

    // ── Error classification ─────────────────────────────────────────────

    const isQuotaError = (err: unknown): boolean => {
      if (!err || typeof err !== "object") return false
      const e = err as StructuredError
      const text = `${e.type ?? ""} ${e.message ?? ""}`
      return patterns.some((re) => re.test(text))
    }

    // ── Reset-time parsing ───────────────────────────────────────────────

    /** Extract a quota reset timestamp (epoch ms) from error text. */
    function parseResetAt(text: string, now: number): number | undefined {
      if (!text) return undefined

      // ISO-ish: "2026-10-05T03:30:00(.000)?(Z|±hh:mm)?" or "2026-10-05 03:30:00 UTC"
      const iso = text.match(
        /(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})?/i,
      )
      if (iso) {
        const end = (iso.index ?? 0) + iso[0].length
        const zone = iso[3] ?? (/^\s*UTC\b/i.test(text.slice(end, end + 6)) ? "Z" : "")
        const ms = Date.parse(`${iso[1]}T${iso[2]}${zone}`)
        if (!Number.isNaN(ms)) return ms
      }

      // Wall time without a date: "resets at 3:30 PM (UTC)"
      const wall = text.match(/\bat\s+(\d{1,2}):(\d{2})\s*(AM|PM)?\b(?:[^\d\n]{0,12}(UTC))?/i)
      if (wall) {
        let h = Number(wall[1])
        const min = Number(wall[2])
        const meridiem = wall[3]?.toUpperCase()
        if (meridiem === "PM" && h < 12) h += 12
        if (meridiem === "AM" && h === 12) h = 0
        if (h <= 23 && min <= 59) {
          const d = new Date(now)
          const ms = wall[4]
            ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, min)
            : new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, min).getTime()
          // A past wall time without a date means tomorrow.
          return ms < now - 5 * 60_000 ? ms + 24 * 3_600_000 : ms
        }
      }

      // Relative: "in 2 hours", "in 1 hour 23 minutes", "in 45 minutes"
      const relH = text.match(/\bin\s+(\d+)\s*(?:hours?|hrs?|h)\s*(?:(\d+)\s*(?:minutes?|mins?|m))?\b/i)
      if (relH) return now + (Number(relH[1]) * 60 + Number(relH[2] ?? 0)) * 60_000
      const relM = text.match(/\bin\s+(\d+)\s*(?:minutes?|mins?|m)\b/i)
      if (relM) return now + Number(relM[1]) * 60_000

      return undefined
    }

    /** Extract a reset timestamp from 429 response headers. */
    function parseHeaderReset(headers: Record<string, string>, now: number): number | undefined {
      const retryAfter = headers["retry-after"]?.trim()
      if (retryAfter) {
        if (/^\d+$/.test(retryAfter)) return now + Number(retryAfter) * 1000
        const t = Date.parse(retryAfter)
        if (!Number.isNaN(t)) return t
      }
      for (const k of ["x-ratelimit-reset", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
        const v = headers[k]?.trim()
        if (!v) continue
        if (/^\d+$/.test(v)) {
          const n = Number(v)
          if (n > 1e12) return n // epoch ms
          if (n > 1e9) return n * 1000 // epoch s
          if (n <= 86_400) return now + n * 1000 // seconds from now
          continue
        }
        const t = Date.parse(v)
        if (!Number.isNaN(t)) return t
      }
      return undefined
    }

    /** Best-known reset time for a session: error text + cached 429 capture. */
    function resolveResetAt(sessionID: string, messageText?: string): number | undefined {
      const now = Date.now()
      const candidates: number[] = []
      const fromMsg = parseResetAt(messageText ?? "", now)
      if (fromMsg !== undefined) candidates.push(fromMsg)
      const cached = last429.get(sessionID)
      if (cached && now - cached.at <= RESET_CACHE_TTL_MS) {
        if (cached.resetAt !== undefined) candidates.push(cached.resetAt)
        const fromBody = parseResetAt(cached.body ?? "", now)
        if (fromBody !== undefined) candidates.push(fromBody)
      }
      last429.delete(sessionID)
      // Reject implausible values (already long past, or beyond a 5h-class window).
      const valid = candidates.filter((t) => t > now - 2 * 60_000 && t - now <= maxResetWaitMs)
      return valid.length ? Math.min(...valid) : undefined
    }

    function nextDelayMs(resetAt: number | undefined): number {
      const now = Date.now()
      if (resetAt !== undefined) {
        let target = resetAt + resetBufferMs
        if (target <= now) target = now + Math.min(60_000, intervalMs) // reset imminent → probe soon
        const delta = target - now
        if (delta <= maxResetWaitMs + resetBufferMs) return Math.max(5_000, delta)
      }
      return intervalMs
    }

    // ── Session helpers ──────────────────────────────────────────────────

    function unwrap<T>(res: unknown): T {
      return (res && typeof res === "object" && "data" in res ? (res as { data: unknown }).data : res) as T
    }

    function locationRefMatches(
      observed: { directory?: unknown; workspaceID?: unknown } | null | undefined,
      own: { directory?: unknown; workspaceID?: unknown } | null | undefined,
    ): boolean {
      if (!observed || !own) return false
      if (typeof observed.directory !== "string" || observed.directory !== own.directory) return false
      const observedWorkspace = typeof observed.workspaceID === "string" ? observed.workspaceID : null
      const ownWorkspace = typeof own.workspaceID === "string" ? own.workspaceID : null
      return observedWorkspace === ownWorkspace
    }

    /**
     * Only the plugin instance hosting the session's location may drive it:
     * event.subscribe() is server-wide and every location loads its own copy
     * of this plugin. Also resolves + caches the session's parentID for the
     * conversation-scope checks below.
     */
    async function gate(
      sessionID: string,
    ): Promise<{ owned: boolean; child: boolean; parentID?: string }> {
      const cached = gateCache.get(sessionID)
      if (cached) return cached
      try {
        const info = unwrap<{ location?: unknown; parentID?: unknown; title?: unknown }>(
          await c.session.get({ sessionID }),
        )
        if (typeof info?.title === "string" && info.title) titles.set(sessionID, info.title)
        const owned = !c.location
          ? true
          : locationRefMatches(
              info?.location as { directory?: unknown; workspaceID?: unknown } | null | undefined,
              c.location,
            )
        const parentID =
          typeof info?.parentID === "string" && info.parentID.length > 0 ? info.parentID : undefined
        parentCache.set(sessionID, parentID)
        const result = { owned, child: parentID !== undefined, parentID }
        gateCache.set(sessionID, result)
        return result
      } catch {
        // Transient lookup failure: treat as foreign without caching.
        return { owned: false, child: false }
      }
    }

    // ── Conversation scope ──────────────────────────────────────────────
    // The active conversation = the stored target session plus every session
    // descending from it (subagent child sessions). Membership is resolved by
    // walking parentID chains, never by scanning all sessions.

    async function parentOf(sessionID: string): Promise<string | undefined> {
      if (parentCache.has(sessionID)) return parentCache.get(sessionID)
      try {
        const info = unwrap<{ parentID?: unknown }>(await c.session.get({ sessionID }))
        const parentID =
          typeof info?.parentID === "string" && info.parentID.length > 0 ? info.parentID : undefined
        parentCache.set(sessionID, parentID)
        return parentID
      } catch {
        return undefined
      }
    }

    /** Topmost ancestor of a session (its conversation root). */
    async function rootOf(sessionID: string): Promise<string> {
      let cur = sessionID
      const seen = new Set<string>()
      while (!seen.has(cur) && seen.size < 32) {
        seen.add(cur)
        const parent = await parentOf(cur)
        if (!parent) return cur
        cur = parent
      }
      return cur
    }

    let scopeRootCache: { sessionID: string; root: string } | undefined

    async function scopeRootOf(target: string): Promise<string> {
      if (scopeRootCache?.sessionID === target) return scopeRootCache.root
      const root = await rootOf(target)
      scopeRootCache = { sessionID: target, root }
      return root
    }

    /** True when sessionID belongs to the active (enabled) conversation. */
    async function inScope(sessionID: string): Promise<boolean> {
      const ctl = await getControl()
      if (!ctl.enabled || !ctl.sessionID) return false
      if (sessionID === ctl.sessionID) return true
      try {
        return (await rootOf(sessionID)) === (await scopeRootOf(ctl.sessionID))
      } catch {
        return false
      }
    }

    async function getMessages(sessionID: string): Promise<MessageInfo[]> {
      const arr = unwrap<unknown>(await c.session.context({ sessionID }))
      if (!Array.isArray(arr)) return []
      return arr.filter((m): m is MessageInfo => Boolean(m) && typeof m === "object" && typeof (m as MessageInfo).id === "string")
    }

    function findLast<T>(items: readonly T[], pred: (item: T) => boolean): T | undefined {
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]
        if (item !== undefined && pred(item)) return item
      }
      return undefined
    }

    // ── Undo via HTTP self-call (revert is not bridged to plugins) ──────

    async function serviceEndpoint(): Promise<{ url: string; password: string } | undefined> {
      if (serviceUrlOverride) return { url: serviceUrlOverride, password: servicePasswordOverride }
      try {
        const raw = await readFile(join(ocStateDir, "service.json"), "utf8")
        const info = JSON.parse(raw) as { url?: unknown; pid?: unknown; password?: unknown }
        if (typeof info.url !== "string") return undefined
        // Guard against multi-instance machines: only use the discovery file
        // when it describes this very server process.
        if (typeof info.pid === "number" && info.pid !== process.pid) return undefined
        return {
          url: info.url.replace(/\/+$/, ""),
          password: typeof info.password === "string" ? info.password : "",
        }
      } catch {
        return undefined
      }
    }

    /**
     * Revert the session to `boundaryMessageID`: the boundary message is kept
     * and every message after it is deleted (server semantics of
     * revert/stage + revert/commit). Returns false when the undo could not be
     * performed; the caller then retries without undoing.
     */
    async function revertTo(sessionID: string, boundaryMessageID: string): Promise<boolean> {
      const ep = await serviceEndpoint()
      if (!ep) {
        log("warn", `${sessionID}: server endpoint not discoverable; retrying without undo`)
        return false
      }
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (ep.password) {
        headers.authorization = "Basic " + Buffer.from(`opencode:${ep.password}`).toString("base64")
      }
      try {
        const stage = await fetch(`${ep.url}/api/session/${sessionID}/revert/stage`, {
          method: "POST",
          headers,
          body: JSON.stringify({ messageID: boundaryMessageID, files: revertFiles }),
        })
        if (!stage.ok) {
          const detail = await stage.text().catch(() => "")
          log("warn", `${sessionID}: revert stage failed (${stage.status}) ${detail.slice(0, 300)}`)
          return false
        }
        const commit = await fetch(`${ep.url}/api/session/${sessionID}/revert/commit`, {
          method: "POST",
          headers,
        })
        if (!commit.ok) {
          const detail = await commit.text().catch(() => "")
          log("warn", `${sessionID}: revert commit failed (${commit.status}) ${detail.slice(0, 300)}`)
          return false
        }
        return true
      } catch (e) {
        log("warn", `${sessionID}: revert call failed: ${String(e)}`)
        return false
      }
    }

    /**
     * Undo the trailing failed exchange(s): walk back over assistant messages
     * carrying the quota error (or the recorded failure anchor) and this
     * plugin's identical-text resends, then revert to the message before that
     * region. When the region spans the whole transcript, the original user
     * message is kept as the boundary so the session is never emptied.
     */
    async function undoFailedExchange(
      sessionID: string,
      messages: MessageInfo[],
      state: PendingState,
    ): Promise<void> {
      let i = messages.length - 1
      while (i >= 0) {
        const m = messages[i]
        if (!m) break
        const quotaAssistant =
          m.type === "assistant" &&
          ((m.error !== undefined && isQuotaError(m.error)) || m.id === state.lastAssistantID)
        const ownResend = m.type === "user" && m.text === state.text
        if (!quotaAssistant && !ownResend) break
        i--
      }
      const region = messages.length - 1 - i
      if (region <= 0) {
        log("info", `${sessionID}: nothing to undo`)
        return
      }
      const boundaryID =
        i >= 0
          ? messages[i]?.id
          : messages.find((m) => m.type === "user" && m.text === state.text)?.id
      if (!boundaryID) return
      const ok = await revertTo(sessionID, boundaryID)
      if (ok) log("info", `${sessionID}: undid ${region} failed message(s) up to ${boundaryID}`)
    }

    // ── Scheduling + persistence ─────────────────────────────────────────

    async function saveState(sessionID: string, state: PendingState): Promise<void> {
      try {
        await c.storage.set(STORAGE_PREFIX + sessionID, state as unknown as never)
      } catch (e) {
        log("warn", `${sessionID}: state persist failed: ${String(e)}`)
      }
    }

    function schedule(sessionID: string, state: PendingState): void {
      const prev = pending.get(sessionID)
      if (prev?.timer) clearTimeout(prev.timer)
      const delay = Math.max(1_000, state.nextAttemptAt - Date.now())
      const timer = setTimeout(() => {
        const e = pending.get(sessionID)
        if (e) e.timer = null
        void fire(sessionID)
      }, delay)
      pending.set(sessionID, { state, timer })
      void saveState(sessionID, state)
    }

    function clearState(sessionID: string, reason: string): void {
      const e = pending.get(sessionID)
      if (e?.timer) clearTimeout(e.timer)
      const had = pending.delete(sessionID)
      selfStarted.delete(sessionID)
      void c.storage.remove(STORAGE_PREFIX + sessionID).catch(() => {})
      if (had) log("info", `${sessionID}: retry loop ended (${reason})`)
    }

    // ── Arm on quota failure ─────────────────────────────────────────────

    async function armRetry(sessionID: string, error: StructuredError): Promise<void> {
      const g = await gate(sessionID)
      if (!g.owned) return
      if (!(await inScope(sessionID))) {
        log("info", `${sessionID}: quota error outside the active conversation; ignoring`)
        return
      }
      const messages = await getMessages(sessionID)
      const lastUser = findLast(
        messages,
        (m) => m.type === "user" && typeof m.text === "string" && m.text.trim().length > 0,
      )
      if (!lastUser || typeof lastUser.text !== "string") {
        log("warn", `${sessionID}: quota error but no user message found to resend`)
        return
      }
      const existing = pending.get(sessionID)
      const attempt = existing?.state.attempt ?? 0
      if (maxAttempts > 0 && attempt >= maxAttempts) {
        log("warn", `${sessionID}: maxAttempts (${maxAttempts}) reached; giving up`)
        clearState(sessionID, "max attempts reached")
        void emitUpdated(
          "gave-up",
          `${titles.get(sessionID) ?? sessionID}:连续 ${maxAttempts} 次重试仍撞限额,已放弃自动重试`,
        )
        return
      }
      const lastMsg = messages[messages.length - 1]
      const lastAssistantID =
        lastMsg?.type === "assistant" ? lastMsg.id : existing?.state.lastAssistantID
      const resetAt = resolveResetAt(sessionID, error.message)
      const delay = nextDelayMs(resetAt)
      schedule(sessionID, {
        sessionID,
        text: lastUser.text,
        files: lastUser.files,
        agents: lastUser.agents,
        skills: lastUser.skills,
        attempt,
        nextAttemptAt: Date.now() + delay,
        lastAssistantID,
        lastError: String(error.message ?? error.type ?? "").slice(0, 400),
        resetAt,
      })
      log(
        "info",
        `${sessionID}: quota error (${error.type ?? "?"}${error.status ? `, status ${error.status}` : ""}); ` +
          `retry #${attempt + 1} in ${Math.round(delay / 60_000)}min` +
          (resetAt ? ` (reset at ${new Date(resetAt).toISOString()})` : ""),
      )
      void emitUpdated(
        "armed",
        `${titles.get(sessionID) ?? sessionID}:配额达上限,${Math.round(delay / 60_000)} 分钟后自动重试 #${attempt + 1}` +
          (resetAt ? `(配额 ${new Date(resetAt).toLocaleTimeString()} 恢复)` : ""),
      )
    }

    // ── Retro-arming when the switch is turned ON (click) ───────────────

    /**
     * Arm a session retro-actively: only when its transcript ends with an
     * assistant message that carries an explicit quota error. Returns true
     * when a retry loop is now pending for the session.
     */
    async function armFromTranscript(sessionID: string): Promise<boolean> {
      try {
        const messages = await getMessages(sessionID)
        const last = messages[messages.length - 1]
        if (!last || last.type !== "assistant" || !last.error || !isQuotaError(last.error)) {
          return false
        }
        await armRetry(sessionID, last.error)
        return pending.has(sessionID)
      } catch {
        return false
      }
    }

    /**
     * Direct children of a session, via the HTTP session list with the
     * parentID filter. Best-effort: returns [] when the endpoint is not
     * discoverable (then only the target session itself gets inspected).
     */
    async function listChildSessions(sessionID: string): Promise<string[]> {
      const ep = await serviceEndpoint()
      if (!ep) return []
      const headers: Record<string, string> = {}
      if (ep.password) {
        headers.authorization = "Basic " + Buffer.from(`opencode:${ep.password}`).toString("base64")
      }
      const ids: string[] = []
      let cursor: string | undefined
      try {
        for (let page = 0; page < 10; page++) {
          const url = new URL(`${ep.url}/api/session`)
          url.searchParams.set("parentID", sessionID)
          if (cursor) url.searchParams.set("cursor", cursor)
          const res = await fetch(url, { headers })
          if (!res.ok) {
            log("warn", `${sessionID}: child-session list failed (${res.status})`)
            return ids
          }
          const json = (await res.json()) as {
            data?: { id?: unknown }[]
            cursor?: { next?: unknown }
          }
          for (const s of json.data ?? []) {
            if (typeof s?.id === "string") ids.push(s.id)
          }
          const next = json.cursor?.next
          cursor = typeof next === "string" && next ? next : undefined
          if (!cursor) break
        }
      } catch (e) {
        log("warn", `${sessionID}: child-session list failed: ${String(e)}`)
      }
      return ids
    }

    /**
     * Collect the target session plus its descendants (subagent child
     * sessions, nested included). Enumeration only walks DOWN from the
     * target — never a scan of all sessions — and every collected session is
     * still ancestry-checked by inScope() before anything is armed.
     */
    async function collectConversation(target: string): Promise<string[]> {
      const out = [target]
      const queue = [target]
      let hops = 0
      while (queue.length > 0 && hops++ < 64) {
        const sid = queue.shift()
        if (!sid) break
        for (const child of await listChildSessions(sid)) {
          if (!out.includes(child)) {
            out.push(child)
            queue.push(child)
          }
        }
      }
      return out
    }

    /**
     * One-shot arming when the switch is turned ON: inspect only the active
     * conversation's sessions and arm those whose transcript ends with an
     * explicit quota failure. Returns the number of sessions now waiting.
     */
    async function armConversation(target: string): Promise<number> {
      const g = await gate(target)
      if (!g.owned) {
        log(
          "warn",
          `${target}: active conversation is owned by another plugin instance; it will not be armed here`,
        )
        return 0
      }
      const sessionIDs = await collectConversation(target)
      let armed = 0
      for (const sid of sessionIDs) {
        if (busy.has(sid)) continue // mid-execution; its failure event will arm it
        if (pending.has(sid)) {
          armed++
          continue
        }
        if (await armFromTranscript(sid)) armed++
      }
      return armed
    }

    // ── Fire a scheduled retry ───────────────────────────────────────────

    async function fire(sessionID: string): Promise<void> {
      const entry = pending.get(sessionID)
      if (!entry) return
      const state = entry.state
      try {
        if (!(await inScope(sessionID))) {
          clearState(sessionID, "outside the active conversation (switch off or re-scoped)")
          return
        }
        const g = await gate(sessionID)
        if (!g.owned) {
          // Foreign instance (resolved after a restart): drop the local copy
          // only; storage belongs to the owning instance.
          pending.delete(sessionID)
          return
        }
        if (busy.has(sessionID)) {
          log("info", `${sessionID}: session busy; deferring retry`)
          state.nextAttemptAt = Date.now() + DEFER_BUSY_MS
          schedule(sessionID, state)
          return
        }
        try {
          await c.session.get({ sessionID })
        } catch {
          clearState(sessionID, "session no longer resolvable")
          return
        }
        const messages = await getMessages(sessionID)
        const lastUser = findLast(messages, (m) => m.type === "user")
        if (!lastUser || lastUser.text !== state.text) {
          clearState(sessionID, "last user message changed (user took over)")
          return
        }
        const attempt = state.attempt + 1
        if (attempt >= 2) {
          // Spec: from the second retry on, undo the reach-limit message(s)
          // before resending the original message.
          await undoFailedExchange(sessionID, messages, state)
        }
        selfStarted.add(sessionID)
        state.attempt = attempt
        try {
          await c.session.prompt({
            sessionID,
            text: state.text,
            ...(state.files?.length ? { files: state.files } : {}),
            ...(state.agents?.length ? { agents: state.agents } : {}),
            ...(state.skills?.length ? { skills: state.skills } : {}),
          })
        } catch (e) {
          selfStarted.delete(sessionID)
          state.attempt = attempt - 1
          log("error", `${sessionID}: retry #${attempt} prompt failed (${String(e)}); retrying in 5min`)
          state.nextAttemptAt = Date.now() + DEFER_BUSY_MS
          schedule(sessionID, state)
          return
        }
        log(
          "info",
          `${sessionID}: retry #${attempt} sent (${attempt === 1 ? "plain resend" : "undo + resend"})`,
        )
        void emitUpdated(
          "retry-sent",
          `${titles.get(sessionID) ?? sessionID}:第 ${attempt} 次重试已发出(${attempt === 1 ? "原样重发" : "undo+重发"})`,
        )
        // Safety net in case no terminal execution event ever arrives; the
        // event handlers below normally replace or clear this timer.
        state.nextAttemptAt = Date.now() + intervalMs + 60_000
        schedule(sessionID, state)
      } catch (e) {
        selfStarted.delete(sessionID)
        log("error", `${sessionID}: retry cycle error (${String(e)}); rescheduling`)
        state.nextAttemptAt = Date.now() + intervalMs
        schedule(sessionID, state)
      }
    }

    // ── Hooks ────────────────────────────────────────────────────────────

    // Quota windows are hours long: stop OpenCode's built-in short-backoff
    // retries so the failure surfaces immediately and the 30min/reset-time
    // scheduler below owns the cadence — but ONLY for sessions of the active
    // conversation; every other session keeps OpenCode's own retry behavior.
    if (vetoInternalRetries) {
      await c.session.hook(
        "retry",
        (async (event: { sessionID?: unknown; error?: unknown; decision?: unknown }) => {
          if (!isQuotaError(event?.error)) return
          const sessionID =
            typeof event.sessionID === "string" && event.sessionID ? event.sessionID : undefined
          if (!sessionID || !(await inScope(sessionID))) return
          event.decision = { retry: false }
        }) as never,
      )
    }

    // Capture the richest reset-time source: the raw 429 response. Reading a
    // clone leaves the original body stream untouched.
    await c.session.hook(
      "http.response",
      (async (event: {
        sessionID?: string
        response?: { status?: number; headers?: { get?(k: string): string | null }; clone?(): { text(): Promise<string> } }
      }) => {
        try {
          if (event?.response?.status !== 429) return
          const sessionID = typeof event.sessionID === "string" ? event.sessionID : ""
          const headers: Record<string, string> = {}
          for (const k of [
            "retry-after",
            "x-ratelimit-reset",
            "x-ratelimit-reset-requests",
            "x-ratelimit-reset-tokens",
          ]) {
            const v = event.response.headers?.get?.(k)
            if (typeof v === "string") headers[k] = v
          }
          let body = ""
          try {
            const cloned = event.response.clone?.()
            if (cloned) body = (await cloned.text()).slice(0, 20_000)
          } catch {
            // body already consumed; headers may still carry the reset time
          }
          const now = Date.now()
          const resetAt = parseHeaderReset(headers, now) ?? parseResetAt(body, now)
          if (sessionID) last429.set(sessionID, { at: now, resetAt, body: body || undefined })
        } catch (e) {
          log("warn", `429 capture failed: ${String(e)}`)
        }
      }) as never,
    )

    // ── RPC surface for the TUI plugin (sidebar switch + toasts) ─────────

    async function buildStatusOutput(): Promise<QuotaRetryStatusOutput> {
      const ctl = await getControl()
      const out: QuotaRetryStatusOutput = {
        enabled: ctl.enabled && typeof ctl.sessionID === "string",
        waiting: [],
      }
      if (ctl.sessionID) {
        out.sessionID = ctl.sessionID
        if (!titles.has(ctl.sessionID)) await gate(ctl.sessionID)
        const title = titles.get(ctl.sessionID)
        if (title) out.title = title
      }
      const waiting: QuotaRetryWaiting[] = []
      const mineIDs = new Set<string>()
      for (const { state } of pending.values()) {
        mineIDs.add(state.sessionID)
        const entry: QuotaRetryWaiting = {
          sessionID: state.sessionID,
          attempt: state.attempt,
          nextRetryAt: state.nextAttemptAt,
        }
        const title = titles.get(state.sessionID)
        if (title) entry.title = title
        if (state.resetAt) entry.resetAt = state.resetAt
        if (state.lastError) entry.lastError = state.lastError
        waiting.push(entry)
      }
      // Merge entries owned by sibling instances from the shared status file
      // — only sessions of the ACTIVE conversation are ever displayed.
      try {
        const prev = JSON.parse(await readFile(statusFile, "utf8")) as {
          waiting?: {
            sessionID?: string
            title?: string
            attempt?: number
            nextRetryAt?: string
            resetAt?: string
            lastError?: string
          }[]
        }
        for (const e of prev.waiting ?? []) {
          if (!e || typeof e.sessionID !== "string" || mineIDs.has(e.sessionID)) continue
          if (!ctl.enabled || !ctl.sessionID || !(await inScope(e.sessionID))) continue
          const at = Date.parse(String(e.nextRetryAt ?? ""))
          if (Number.isNaN(at)) continue
          const entry: QuotaRetryWaiting = {
            sessionID: e.sessionID,
            attempt: Number(e.attempt ?? 0),
            nextRetryAt: at,
          }
          if (e.title) entry.title = e.title
          if (e.resetAt) {
            const r = Date.parse(e.resetAt)
            if (!Number.isNaN(r)) entry.resetAt = r
          }
          if (e.lastError) entry.lastError = e.lastError
          waiting.push(entry)
        }
      } catch {
        // no status file yet
      }
      out.waiting = waiting
      return out
    }

    try {
      rpcReg = await c.rpc.register(QuotaRetryRpc, {
        status: async () => buildStatusOutput(),
        toggle: async (input: { sessionID?: unknown } | undefined) => {
          const clicked =
            typeof input?.sessionID === "string" && input.sessionID.trim()
              ? input.sessionID.trim()
              : undefined
          const ctl = await getControl()

          // Clicking while viewing a session of the active conversation →
          // turn the switch OFF.
          if (ctl.enabled && ctl.sessionID && clicked && (await inScope(clicked))) {
            await setControl({ enabled: false, sessionID: undefined })
            for (const sid of [...pending.keys()]) clearState(sid, "switch turned off")
            const message = "自动重试已关闭,等待中的重试已清除"
            log("info", "switch toggled → OFF")
            void emitUpdated("toggled", message)
            return { enabled: false, message }
          }

          // Otherwise: enable (or re-scope) for the clicked conversation.
          const target = clicked ?? ctl.sessionID
          if (!target) {
            // No session context (switch clicked outside a session view):
            // enabling is meaningless — stay OFF and tell the user.
            const message = "未识别到当前会话:请进入某个会话页面后再点击开关"
            log("info", "toggle ignored (no session context)")
            void emitUpdated("toggled", message)
            return { enabled: false, message }
          }
          await setControl({ enabled: true, sessionID: target })
          // Drop loops that belong to a previous conversation.
          for (const sid of [...pending.keys()]) {
            if (!(await inScope(sid))) clearState(sid, "switch re-scoped to another conversation")
          }
          // Arm only the target conversation, and only sessions whose
          // transcript ends with an explicit quota failure.
          const armed = await armConversation(target)
          const label = (titles.get(target) ?? target).slice(0, 40)
          const message =
            `已开启:仅「${label}」对话(含其 subagent 子会话)的限额报错会自动重试` +
            (armed > 0 ? `;已接管 ${armed} 个会话` : "")
          log(
            "info",
            `switch toggled → ON (conversation ${target}${armed ? `, ${armed} armed` : ""})`,
          )
          void emitUpdated("toggled", message)
          return { enabled: true, sessionID: target, message }
        },
      })
    } catch (e) {
      log("warn", `rpc registration failed (sidebar switch unavailable): ${String(e)}`)
    }

    // ── Event loop ───────────────────────────────────────────────────────

    async function handleEvent(ev: unknown): Promise<void> {
      if (!ev || typeof ev !== "object") return
      const e = ev as { type?: unknown; data?: unknown }
      const type = typeof e.type === "string" ? e.type : ""
      const data = (e.data ?? {}) as Record<string, unknown>
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (!sessionID) return

      switch (type) {
        case "session.execution.started": {
          busy.add(sessionID)
          if (!selfStarted.has(sessionID) && pending.has(sessionID) && (await gate(sessionID)).owned) {
            clearState(sessionID, "user resumed the session; standing down")
          }
          return
        }
        case "session.execution.succeeded":
        case "session.execution.interrupted": {
          busy.delete(sessionID)
          selfStarted.delete(sessionID)
          if (pending.has(sessionID) && (await gate(sessionID)).owned) {
            const succeeded = type === "session.execution.succeeded"
            clearState(sessionID, succeeded ? "execution succeeded" : "execution interrupted")
            if (succeeded) {
              void emitUpdated(
                "recovered",
                `${titles.get(sessionID) ?? sessionID}:重试成功,会话已继续`,
              )
            }
          }
          return
        }
        case "session.execution.failed": {
          busy.delete(sessionID)
          selfStarted.delete(sessionID)
          const error = data.error as StructuredError | undefined
          if (error && isQuotaError(error)) {
            await armRetry(sessionID, error)
          } else if (pending.has(sessionID) && (await gate(sessionID)).owned) {
            clearState(sessionID, `non-quota failure (${error?.type ?? "unknown error"})`)
          }
          return
        }
        case "session.deleted": {
          busy.delete(sessionID)
          selfStarted.delete(sessionID)
          gateCache.delete(sessionID)
          parentCache.delete(sessionID)
          clearState(sessionID, "session deleted")
          return
        }
      }
    }

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const raw of c.event.subscribe({ signal: controller.signal })) {
          try {
            const ev = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw
            await handleEvent(ev)
          } catch (e) {
            log("warn", `event handler error: ${String(e)}`)
          }
        }
      } catch {
        // Subscription aborted (plugin unload / server shutdown).
      }
    })()

    // ── Resume persisted loops after a server restart ────────────────────
    // Only the ACTIVE conversation's loops are resumed; stale entries from a
    // disabled switch or a previous scope are purged, never re-armed.

    try {
      const ctl = await readControl()
      const page = unwrap<{ entries?: { key?: string; value?: unknown }[] }>(
        await c.storage.scan({ prefix: STORAGE_PREFIX, limit: 500 }),
      )
      for (const entry of page?.entries ?? []) {
        const st = entry?.value as PendingState | undefined
        if (!st || typeof st.sessionID !== "string" || typeof st.text !== "string") continue
        if (pending.has(st.sessionID)) continue
        if (!ctl.enabled || !ctl.sessionID || !(await inScope(st.sessionID))) {
          void c.storage.remove(STORAGE_PREFIX + st.sessionID).catch(() => {})
          log("info", `${st.sessionID}: dropped persisted retry (out of scope / switch OFF)`)
          continue
        }
        const delay = Math.max(MIN_RESUME_DELAY_MS, (st.nextAttemptAt ?? Date.now()) - Date.now())
        const timer = setTimeout(() => {
          const e = pending.get(st.sessionID)
          if (e) e.timer = null
          void fire(st.sessionID)
        }, delay)
        pending.set(st.sessionID, { state: st, timer })
        log(
          "info",
          `resumed pending retry for ${st.sessionID} (attempt ${st.attempt}) in ~${Math.round(delay / 1000)}s`,
        )
      }
    } catch (e) {
      log("warn", `resume scan failed: ${String(e)}`)
    }

    const ctlLoaded = await readControl()
    log(
      "info",
      `loaded (switch=${ctlLoaded.enabled && ctlLoaded.sessionID ? `ON, conversation ${ctlLoaded.sessionID}` : "OFF"}, ` +
        `interval ${Math.round(intervalMs / 60_000)}min, reset-time aware, ` +
        `vetoInternalRetries=${vetoInternalRetries}, ` +
        `maxAttempts=${maxAttempts === 0 ? "unlimited" : maxAttempts})`,
    )

    // ── Cleanup ──────────────────────────────────────────────────────────

    return () => {
      controller.abort()
      for (const e of pending.values()) if (e.timer) clearTimeout(e.timer)
      pending.clear()
      selfStarted.clear()
      busy.clear()
      gateCache.clear()
      parentCache.clear()
      titles.clear()
      last429.clear()
      void rpcReg?.dispose().catch(() => {})
    }
  },
} satisfies NS.Plugin
