# opencode-quota-retry

[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](./LICENSE)
[![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-black)](https://opencode.ai)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://www.typescriptlang.org)

Conversation-scoped automatic retry for GPT (ChatGPT / Codex subscription) **5-hour usage-limit** failures in OpenCode v2.
Flip the sidebar switch ON for the conversation you are viewing and the plugin takes over retries for that
conversation only — the target session plus its subagent children. Every other session is ignored.
It only arms when a session **explicitly failed on quota**, never on transient rate limits.

English | [简体中文](./README.zh-CN.md)

## What it does

When a conversation-scoped session hits a provider quota error (e.g. the Codex "5h usage limit" 429),
the plugin runs a retry loop:

- **Retry #1** resends the last user message verbatim — history untouched.
- **Retry #2 and onward** first undoes the trailing failed exchange (the reach-limit assistant messages
  and the plugin's earlier identical resends) via the server's `revert/stage` + `revert/commit` HTTP API,
  then resends the original message. The transcript never accumulates error messages.
- **Scheduling** is reset-time aware: if the error text, 429 response headers (`retry-after`,
  `x-ratelimit-reset*`) or the 429 body expose a quota reset timestamp, the retry fires at
  `resetAt + buffer` (default 60 s). Otherwise it falls back to a fixed interval (default 30 min).
  Each new failure re-reads the reset time.
- **Give-way**: the loop stands down the moment the user manually resumes the session, execution
  succeeds, the session is interrupted or deleted, or the last user message changes.
- **Restart recovery** resumes pending retries for the active conversation; out-of-scope leftovers
  are purged.

The sidebar switch is scoped to **one conversation**. ON means "retry quota failures, but only inside
this conversation (the target session plus its subagent children)." OFF — the default — leaves the
plugin fully inert. The switch position persists across restarts.

## UI

### Sidebar

The `sidebar.content` slot shows a panel with:

- **`⚡ Quota Retry [OFF/ON]`** — click to toggle. OFF by default. The bound conversation is
  persisted to `~/.local/state/opencode/quota-retry.json` (`{enabled, sessionID}`).
- When ON: `🎯 仅限「<title>」对话(含子会话)` scope label, plus a live waiting list
  `⏳ <title>:第N次 X分钟后 · reset HH:MM` — click any entry to jump to that session.
- When OFF: a prompt to click and enable retry for the current conversation.
- The enable moment inspects **only** the bound conversation: sessions whose transcript ends with
  an explicit quota failure are armed; sessions with a clean ending are not. No full-session scan
  ever happens.

### TUI toasts

In-OpenCode notification toasts (not desktop pop-ups) for every milestone:

| Event | Toast |
|-------|-------|
| Quota error detected | "配额达上限,X 分钟后自动重试 #N (配额 HH:MM 恢复)" |
| Retry sent | "第 N 次重试已发出 (原样重发 / undo+重发)" |
| Retry succeeded | "重试成功,会话已继续" |
| `maxAttempts` reached | error-level toast |
| Switch toggled | confirmation with conversation label and armed count |

## Retry behavior

1. **First retry** — resend the last user message verbatim (text + files + agents/skills). History
   is untouched.
2. **Second and later** — first undo the trailing region of reach-limit assistant messages and
   this plugin's identical-text resends via the server's `revert/stage` + `revert/commit` HTTP
   API, then resend the original message. The transcript never accumulates error messages.
3. **Scheduling**
   - If a **quota reset time** can be parsed from the error message (ISO timestamp, `resets at
     3:30 PM`, `in 2 hours`, etc.) or from the 429 response headers/body, the retry fires at
     `resetAt + resetBufferSeconds` (default 60 s).
   - Reset times beyond `maxResetWaitHours` (default 6 h) are rejected as implausible → falls back.
   - If no reset time is parseable, the plugin polls at a fixed interval (default 30 min).
   - Every fresh failure re-parses the reset time from the new error.
4. **Give-way rules** — the loop clears immediately when:
   - The user manually resumes the session (an `execution.started` not fired by this plugin).
   - Execution succeeds or is interrupted.
   - The session is deleted.
   - The last user message is modified by the user.
   - A non-quota failure occurs.
   - The session is busy at fire time → deferred by 5 min.
5. **Built-in retry veto** — the `retry` hook vetoes OpenCode's short-backoff retries for quota
   errors (pointless inside a 5 h window), but **only for sessions of the active conversation**.
   Every other session keeps OpenCode's own retry behavior untouched.
6. **Restart recovery** — pending retry state is persisted per-session via `ctx.storage`. After a
   server restart, only the active conversation's loops are resumed; out-of-scope leftovers are
   purged. A 15 s settle delay is built in so the server has time to initialise.

## Visibility

The background service's stdout goes to `/dev/null` — plugin logs do not appear in `opencode.log`.
Instead, use these channels:

1. **Sidebar panel** — switch status + live waiting list with countdown.
2. **TUI toasts** — every milestone pushes an in-OpenCode notification (see above).
3. **Log file** — `~/.local/state/opencode/quota-retry.log` (ISO-timestamped, append-only):
   ```sh
   tail -f ~/.local/state/opencode/quota-retry.log
   ```
4. **Status file** — `~/.local/state/opencode/quota-retry-status.json` — waiting entries for
   the active conversation + per-instance recent actions. Out-of-scope and historical leftovers
   are auto-cleaned so the sidebar never shows foreign sessions.

## Configuration

Options are passed through the plugin entry (`plugins[].options`):

| Option | Default | Description |
|--------|---------|-------------|
| `enabled` | `true` | Master switch for the whole plugin. Set to `false` to disable all retry logic entirely. |
| `intervalMinutes` | `30` | Fallback retry interval when no reset time can be parsed, in minutes. |
| `intervalMs` | — | Direct override in milliseconds; takes precedence over `intervalMinutes`. Minimum 10 000. |
| `resetBufferSeconds` | `60` | Seconds to wait after the parsed quota-reset time before firing. |
| `maxResetWaitHours` | `6` | Reset times further than this are rejected as implausible; falls back to polling. Minimum 1. |
| `maxAttempts` | `0` | Maximum retry attempts (`0` = unlimited). Once reached the plugin gives up with a toast. |
| `revertFiles` | `false` | Also revert file changes when undoing the failed exchange (`true` = files + messages). |
| `vetoInternalRetries` | `true` | Veto OpenCode's built-in short-backoff retries for quota errors in the active conversation. |
| `patterns` | (see below) | Custom array of regex strings; **replaces** the default quota fingerprints entirely. |
| `serviceUrl` | — | Override the background-service discovery URL (bypasses `service.json`). |
| `servicePassword` | `""` | Password for `serviceUrl` (used only when `serviceUrl` is set). |

## Quota fingerprint regexes

The default patterns are deliberately specific to long-window (5 h / usage-cap / quota) errors so
ordinary per-minute 429 rate limits keep using OpenCode's own fast internal retries:

| # | Pattern | Matches |
|---|---------|---------|
| 1 | `\b5\s*-?\s*h(ours?\|rs?)?\b` | "5h", "5 hours", "5-hour" |
| 2 | `usage\s+limit` | "You've hit your usage limit" |
| 3 | `limit[^\n]{0,60}reset` | "your usage limit will reset at …" |
| 4 | `quota\s+(exceeded\|exhausted)` | "quota exceeded" / "quota exhausted" |
| 5 | `insufficient[_\s-]*quota` | "insufficient quota" |
| 6 | `reached\s+(your\s+)?(usage\s+)?limit` | "reached your limit" / "reached your usage limit" |
| 7 | `usage\s+cap` | "usage cap" |

All patterns are case-insensitive. The bare string `rate limit` is deliberately excluded so that
per-minute transient throttling is never hijacked.

## Known platform limitations

- **Revert not bridged to plugins** ([anomalyco/opencode#51599](https://github.com/anomalyco/opencode/issues/51599)).
  The undo step reads the background service discovery file `~/.local/state/opencode/service.json`
  (`url` + `password`, HTTP Basic `opencode:<password>`, pid-gated) and self-calls the
  `revert/stage` + `revert/commit` HTTP API directly. When discovery is unavailable (e.g.
  `opencode serve` foreground mode without `service.json`), the retry still fires — just without
  the undo step.
- **`event.subscribe()` is server-wide**: every loaded location runs a plugin instance and sees
  every session event. Ownership is resolved via `session.get` (cached): only the instance
  hosting the session's location drives it, preventing duplicate sends.
- **Sub-session enumeration**: the active conversation's members are the target session + all
  descendants along `parentID` chains. Enable-time enumeration walks down via
  `GET /api/session?parentID=…` with cursor pagination (up to 10 pages, 64 hops deep). When the
  server endpoint is unreachable it degrades to inspecting only the target session itself.
  Full-session scans are never performed.
- **"Explicit quota failure" gating**: real-time arming only triggers when
  `session.execution.failed` carries an error matching the quota fingerprints; enable-time
  retro-arming only fires for sessions whose transcript **ends** with an assistant message
  carrying an explicit quota error. Sessions whose transcript ends clean (normal completion,
  different error) are never armed.

## Installation

### From GitHub

```bash
opencode plugin add github:itheamyvalgulious/opencode-quota-retry
opencode reload
```

### With options

`opencode plugin add` writes a plain string entry. To pass options, use the object form in
`~/.config/opencode/opencode.json` instead — and do not keep both entries:

```jsonc
{
  "plugins": [
    {
      "package": "github:itheamyvalgulious/opencode-quota-retry",
      "options": {
        "intervalMinutes": 30,
        "resetBufferSeconds": 60,
        "maxResetWaitHours": 6,
        "maxAttempts": 0,
        "vetoInternalRetries": true
      }
    }
  ]
}
```

After changing configuration, restart the background service: `opencode service restart`. The
sidebar panel loads with every new OpenCode TUI session.

The switch state lives at `~/.local/state/opencode/quota-retry.json` (`{enabled, sessionID}`) —
clicking the sidebar switch writes it; all plugin instances pick it up within 2 seconds. Default
is **OFF**.

## Files

| File | Role |
|------|------|
| `index.ts` | Server plugin: quota failure detection, retry scheduling with reset-time awareness, undo via HTTP self-call, `retry` hook veto, restart recovery, RPC. |
| `tui.ts` | TUI plugin: sidebar switch + waiting list (SSR-safe OpenTUI primitives, no JSX), in-OpenCode toast notifications via RPC `updated` event. |
| `rpc.ts` | Shared RPC contract (`status` / `toggle` + `updated` event). Plain JSON Schema, zero runtime imports. |
| `package.json` | Package metadata, entrypoints (`"."` / `"./tui"` / `"./rpc"`). |
| `tsconfig.json` | TypeScript configuration (`--noEmit`, bundler module resolution). |

## License

GPL-3.0-only. See [LICENSE](./LICENSE).