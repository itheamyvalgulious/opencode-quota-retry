/**
 * opencode-quota-retry — TUI plugin
 *
 * Sidebar panel for the server plugin (index.ts):
 *  - a clickable switch scoped to the CURRENT conversation: clicking it ON
 *    enables automatic retry only for the session being viewed plus its
 *    subagent child sessions (quota failures in other sessions are ignored);
 *    clicking it OFF stops the loop and clears its pending retries. The
 *    switch defaults to OFF and the chosen conversation is persisted.
 *  - live list of the conversation's sessions waiting for a quota retry,
 *    with countdown and parsed reset time
 *  - in-opencode toast notifications for every milestone (armed / retry sent /
 *    recovered / gave up / toggled), delivered through the RPC "updated" event
 *
 * Rendered with OpenTUI primitives (createElement/setProp/insert) so no JSX
 * transform is required.
 */

import type { Plugin as TuiPluginNS } from "@opencode/plugin/tui"
import { createElement, insert, setProp } from "@opentui/solid"
import { createSignal, onCleanup } from "solid-js"
import { QuotaRetryRpc } from "./rpc.ts"
import type { QuotaRetryStatusOutput, QuotaRetryToggleOutput, QuotaRetryUpdatedKind, QuotaRetryWaiting } from "./rpc.ts"

// ── Element helpers ───────────────────────────────────────────────────────

type ElementChild = string | number | boolean | null | undefined | object | (() => ElementChild)

const element = (tag: string, props: Record<string, unknown>, children: ElementChild[] = []) => {
  const node = createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value !== undefined) setProp(node, key, value)
  }
  insert(node, children)
  return node
}

const text = (props: Record<string, unknown>, children: ElementChild[] = []) =>
  element("text", props, children)

const box = (props: Record<string, unknown>, children: ElementChild[] = []) =>
  element("box", { shouldFill: false, flexGrow: 0, ...props }, children)

// ── Theme helpers ─────────────────────────────────────────────────────────
// (mirrors opencode-extended-subagent/tui.ts; kept in sync manually — the
// plugin loader may sandbox each plugin to its own directory, so no shared
// import. The host theme is a design-system map: text.base/muted and
// text.feedback.error/warning/success; only real color values may go to fg,
// never a sub-map.)

export const isColorLike = (value: unknown): boolean => {
  if (typeof value === "string" || typeof value === "number") return true
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>
    return typeof o.r === "number" && typeof o.g === "number" && typeof o.b === "number"
  }
  return false
}

const getPath = (root: Record<string, unknown>, path: readonly string[]): unknown => {
  let cur: unknown = root
  for (const key of path) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur
}

const resolveLeaf = (
  root: Record<string, unknown>,
  paths: readonly (readonly string[])[],
  mode: "dark" | "light",
): unknown => {
  for (const path of paths) {
    let v = getPath(root, path)
    if (v === undefined || v === null) continue
    if (typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>
      if ("dark" in o || "light" in o) {
        v = o[mode] ?? o.dark ?? o.light
        if (v === undefined || v === null) continue
      }
    }
    if (isColorLike(v)) return v
    // A sub-map, function, or anything else: not a color, keep looking.
  }
  return undefined
}

type Palette = {
  text: unknown
  textMuted: unknown
  success: unknown
  warning: unknown
}

export const paletteOf = (theme: unknown, mode: "dark" | "light"): Palette => {
  const root = (theme && typeof theme === "object" ? theme : {}) as Record<string, unknown>
  // Host API object shape: colors live under .current.
  const current = root.current
  const map = (
    current && typeof current === "object" ? (current as Record<string, unknown>) : root
  ) as Record<string, unknown>
  const pick = (paths: readonly (readonly string[])[]): unknown => resolveLeaf(map, paths, mode)
  const text = pick([[`text`, `base`], [`text`], [`text`, `default`]])
  return {
    text,
    textMuted: pick([[`text`, `muted`], [`textMuted`], [`text`, `subdued`]]) ?? text,
    success: pick([[`text`, `feedback`, `success`], [`success`], [`text`, `default`]]) ?? text,
    warning: pick([[`text`, `feedback`, `warning`], [`warning`], [`text`, `default`]]) ?? text,
  }
}

// ── Formatting ────────────────────────────────────────────────────────────

const clip = (value: unknown, max: number): string => {
  const s = String(value ?? "")
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
}

const fmtCountdown = (targetMs: number, now: number): string => {
  const diff = targetMs - now
  if (diff <= 0) return "即将重试"
  const min = Math.round(diff / 60_000)
  if (min < 60) return `${min}分钟后`
  return `${Math.floor(min / 60)}小时${min % 60}分后`
}

const fmtClock = (ms: number): string =>
  new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

// ── Slot registration (handles both host call conventions) ───────────────

type SlotProps = { sessionID: string }
type SlotRender = (props: SlotProps) => unknown
type SlotDispose = () => void
const noopDispose: SlotDispose = () => {}

function registerSlotV2(context: TuiPluginNS.Context, name: string, render: SlotRender): SlotDispose {
  const slot = context.ui.slot as unknown as (...args: unknown[]) => unknown
  const dispose = slot.length <= 1 ? slot({ append: name, render }) : slot(name, render)
  return typeof dispose === "function" ? (dispose as SlotDispose) : noopDispose
}

// ── Toast mapping ─────────────────────────────────────────────────────────

const TOAST_STYLE: Record<QuotaRetryUpdatedKind, { title: string; variant: "success" | "warning" | "error"; duration: number } | null> = {
  armed: { title: "GPT 配额限额", variant: "warning", duration: 8000 },
  "retry-sent": { title: "Quota Retry", variant: "warning", duration: 4000 },
  recovered: { title: "Quota Retry", variant: "success", duration: 5000 },
  "gave-up": { title: "Quota Retry", variant: "error", duration: 10000 },
  toggled: { title: "Quota Retry", variant: "success", duration: 3000 },
  cleared: null,
}

// ── Sidebar view ──────────────────────────────────────────────────────────

function QuotaRetrySidebar(
  context: TuiPluginNS.Context,
  props: { sessionID: string },
): ReturnType<typeof box> {
  const rpc = context.client.rpc(QuotaRetryRpc)

  const [status, setStatus] = createSignal<QuotaRetryStatusOutput | null>(null)
  const [now, setNow] = createSignal(Date.now())
  let alive = true
  let fetching = false

  const fetchStatus = async () => {
    if (!alive || fetching) return
    fetching = true
    try {
      const out = (await rpc.status({})) as QuotaRetryStatusOutput
      if (alive && out) setStatus(out)
    } catch {
      // server plugin not reachable — keep last known state
    } finally {
      fetching = false
    }
  }

  void fetchStatus()

  // Keep the countdown fresh.
  const tick = setInterval(() => {
    if (alive) setNow(Date.now())
  }, 30_000)

  // Server-pushed milestones → refresh + in-opencode toast.
  const offRpcEvent = rpc.events.on("updated", (ev: { data?: { kind?: string; message?: string } }) => {
    void fetchStatus()
    const kind = ev?.data?.kind as QuotaRetryUpdatedKind | undefined
    const message = String(ev?.data?.message ?? "")
    const style = kind ? TOAST_STYLE[kind] : null
    if (style && message) {
      context.ui.toast.show({ title: style.title, message, variant: style.variant, duration: style.duration })
    }
  })

  // Refresh around execution lifecycle so the panel tracks reality even if an
  // RPC event was missed (TUI started late, reconnect, ...).
  const eventCleanups: Array<() => void> = []
  if (context.data?.on) {
    const onEvent = () => void fetchStatus()
    const on = context.data.on.bind(context.data) as (
      type: "session.execution.failed",
      cb: () => void,
    ) => () => void
    for (const t of [
      "session.execution.failed",
      "session.execution.succeeded",
      "session.execution.interrupted",
      "session.execution.started",
    ] as const) {
      eventCleanups.push(on(t as "session.execution.failed", onEvent))
    }
  }

  onCleanup(() => {
    alive = false
    clearInterval(tick)
    offRpcEvent()
    for (const dispose of eventCleanups) dispose()
  })

  const doToggle = () => {
    void (async () => {
      try {
        const out = (await rpc.toggle({ sessionID: props.sessionID })) as QuotaRetryToggleOutput
        context.ui.toast.show({
          title: "Quota Retry",
          message: out.message,
          variant: out.enabled ? "success" : "warning",
          duration: 4000,
        })
        await fetchStatus()
      } catch (e) {
        context.ui.toast.show({
          title: "Quota Retry",
          message: `切换失败:${String((e as Error)?.message ?? e)}`,
          variant: "error",
          duration: 4000,
        })
      }
    })()
  }

  const navigateToSession = (sessionID: string) => {
    try {
      context.ui.router.navigate({ type: "session", sessionID })
    } catch {
      // ignore
    }
  }

  const modeOf = (): "dark" | "light" => (context.themeMode === "light" ? "light" : "dark")
  const livePalette = (): Palette => paletteOf(context.theme, modeOf())

  const waitingRow = (w: QuotaRetryWaiting, pal: Palette) => {
    const label = clip(w.title || w.sessionID, 26)
    const reset = w.resetAt ? ` · reset ${fmtClock(w.resetAt)}` : ""
    return box(
      { width: "100%", overflow: "hidden", onMouseDown: () => navigateToSession(w.sessionID) },
      [text({ fg: pal.warning }, [`  ⏳ ${label}:第${w.attempt + 1}次 ${fmtCountdown(w.nextRetryAt, now())}${reset}`])],
    )
  }

  return box({}, [
    () => {
      const pal = livePalette()
      const st = status()
      const known = st !== null
      const enabled = st?.enabled ?? false
      const headColor = !known ? pal.textMuted : enabled ? pal.success : pal.textMuted
      const head = !known ? "⚡ Quota Retry [?]" : enabled ? "⚡ Quota Retry [ON]" : "⚡ Quota Retry [OFF]"
      const rows: ElementChild[] = [
        text(
          {
            fg: headColor,
            bold: known && enabled,
            onMouseDown: () => doToggle(),
          },
          [head],
        ),
      ]
      if (known && enabled) {
        const scopeLabel = clip(st.title || st.sessionID || "当前会话", 24)
        rows.push(text({ fg: pal.textMuted }, [`  🎯 仅限「${scopeLabel}」对话(含子会话)`]))
        for (const w of st.waiting ?? []) rows.push(waitingRow(w, pal))
        if ((st.waiting ?? []).length === 0) {
          rows.push(text({ fg: pal.textMuted }, ["  待命中(该对话限额报错时自动接管)"]))
        }
      }
      if (known && !enabled) {
        rows.push(text({ fg: pal.textMuted }, ["  已关闭:点击为当前对话启用重试"]))
      }
      if (!known) {
        rows.push(text({ fg: pal.textMuted }, ["  服务端插件不可达"]))
      }
      return box({ width: "100%", overflow: "hidden", flexDirection: "column" }, rows)
    },
  ])
}

// ── Plugin definition ─────────────────────────────────────────────────────

export default {
  id: "quota-retry.tui",
  setup(context) {
    const offSidebar = registerSlotV2(context, "sidebar.content", (props: { sessionID: string }) =>
      QuotaRetrySidebar(context, props),
    )
    return () => {
      offSidebar()
    }
  },
} satisfies TuiPluginNS.Definition
