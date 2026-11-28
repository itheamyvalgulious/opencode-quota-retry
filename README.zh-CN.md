# opencode-quota-retry

[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](./LICENSE)
[![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-black)](https://opencode.ai)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://www.typescriptlang.org)

GPT（ChatGPT / Codex 订阅）触发 **5h 限额** 报错后的自动重试插件，适配 OpenCode v2（2.0.x）。
**重试开关按"对话"生效**：开启后只有当前对话（该会话本身 + 其 subagent 子会话）会被接管重试，
其他会话的限额报错一概忽略；且只在**明确因限额失败**时才重试。

[English](./README.md) | 简体中文

## 功能概述

当开关绑定的对话内某个会话因 provider 配额错误（例如 Codex "5h usage limit" 429）而终止时，
插件接管重试循环：

- **第 1 次重试**：把最后一条用户消息**原样重发**（text + files + agents/skills 附件，历史不动）。
- **第 2 次及以后**：先 **undo 掉尾部那段 reach-limit 消息**（带错误的 assistant 消息 + 本插件此前重发
  的同文 user 消息，通过服务端 `revert/stage` + `revert/commit` HTTP API 删除），再重发原消息
  —— 转录里不会堆积报错消息。
- **调度时间**：
  - 若能解析出配额 **reset 时间点**（错误消息里的 ISO 时间戳 / `resets at 3:30 PM` / `in 2 hours`，
    或 429 响应的 `retry-after`、`x-ratelimit-reset*` 头与响应体），则在 `resetAt + 缓冲（默认 60s）`
    精准重试；
  - 解析不到或时间离谱（超过 `maxResetWaitHours`，防误匹配周限额）→ 退回固定间隔（默认 **30min**）轮询；
  - 每次重试再失败都会用新错误里的新 reset 时间重新调度，直到成功。
- **让路机制**：期间用户手动继续会话（`execution.started` 非本插件触发）、执行成功、被中断、会话删除、
  最后一条用户消息被用户改掉 → 立即清除重试状态。重试定时器触发时若会话忙则顺延 5min。
- **重启续命**：待重试状态按会话持久化在 `ctx.storage`，服务端重启后自动恢复**当前绑定对话**的计时；
  已过期范围（开关关闭或绑定到别的对话）的残留状态会被清除而不是复活。

侧边栏开关按**一条对话**生效：ON 代表"只对这条对话内（目标会话 + subagent 子会话）的限额报错自动重试"；
OFF（默认）状态下插件完全不动作。开关状态跨重启持久化。

## 界面

### 右侧栏

侧边栏 `sidebar.content` 插槽显示面板：

- **`⚡ Quota Retry [OFF/ON]`** —— 点击即切换，**默认 OFF**。作用范围与目标对话跨重启记忆，
  存于 `~/.local/state/opencode/quota-retry.json`（内容为 `{enabled, sessionID}`）。
- **点击开启（在某个会话页面里）**：把开关绑定到**该对话**——该会话及其 subagent 子会话的限额报错会被
  自动接管；面板显示 `🎯 仅限「<标题>」对话(含子会话)` 与等待重试列表
  `⏳ <标题>:第N次 X分钟后 · reset HH:MM`（点击可跳转到该会话）。开启的瞬间只检查这一条对话：
  转录**以限额报错结尾**的会话才会被立即接管，没有报错的会话不会被重试；**不会扫描全体 session**。
- **再次点击（同一对话内）**：关闭，并清除该对话等待中的重试计划。在**另一条对话**里点击开启，
  则把开关重定向到新对话（旧对话的循环被清除）。
- **OFF / 未绑定会话**：面板提示点击为当前对话启用重试。

### TUI toasts（opencode 内部通知，不弹桌面）

| 事件 | 通知内容 |
|------|----------|
| 检测到限额 | "配额达上限,X 分钟后自动重试 #N（配额 HH:MM 恢复）" |
| 每次重试发出 | "第 N 次重试已发出（原样重发 / undo+重发）" |
| 重试成功 | "重试成功,会话已继续" |
| 达到 `maxAttempts` 放弃 | error 级 toast |
| 开关切换 | 确认 toast（含绑定的对话与接管数量） |

## 重试行为

1. **第 1 次重试**：把最后一条用户消息**原样重发**（text + files + agents/skills 附件，历史不动）。
2. **第 2 次及以后**：先 **undo 掉尾部那段 reach-limit 消息**（带错误的 assistant 消息 + 本插件此前
   重发的同文 user 消息，通过服务端 `revert/stage` + `revert/commit` HTTP API 删除），再重发原消息
   —— 转录里不会堆积报错消息。
3. **调度时间**：
   - 若能解析出配额 **reset 时间点**（错误消息里的 ISO 时间戳 / `resets at 3:30 PM` / `in 2 hours`，
     或 429 响应的 `retry-after`、`x-ratelimit-reset*` 头与响应体），则在 `resetAt + resetBufferSeconds`
     （默认 60s）精准重试；
   - reset 时间超过 `maxResetWaitHours`（默认 6h）视为不可信，退回轮询；
   - 解析不到或时间离谱 → 退回固定间隔（默认 **30min**）轮询；
   - 每次重试再失败都会用新错误里的新 reset 时间重新调度，直到成功。
4. **让路机制**：期间用户手动继续会话（`execution.started` 非本插件触发）、执行成功、被中断、
   会话删除、最后一条用户消息被用户改掉、非限额报错 → 立即清除重试状态。重试定时器触发时若会话忙
   则顺延 5min。
5. **接管节奏**：通过 `retry` hook 否决 OpenCode 内置的短退避重试（对 5h 窗口无意义），让失败立刻
   落到本插件的调度器 —— **仅对开关绑定对话内的会话生效**，其他会话的内置重试行为不受影响。
6. **重启续命**：待重试状态按会话持久化在 `ctx.storage`，服务端重启后自动恢复**当前绑定对话**的计时；
   内置 15s 沉降延迟确保服务端有足够时间初始化。已过期范围（开关关闭或绑定到别的对话）的残留状态
   会被清除而不是复活。

## 可见性

后台服务的 stdout 指向 `/dev/null`，插件日志不会进 `opencode.log`。可见通道：

1. **右侧栏面板**：开关状态 + 等待中的重试（含倒计时，见上）。
2. **TUI toast**：每个里程碑在 opencode 内部弹通知（见上）。
3. **独立日志**：`~/.local/state/opencode/quota-retry.log`（带 ISO 时间戳，追加写）：
   ```sh
   tail -f ~/.local/state/opencode/quota-retry.log
   ```
4. **状态文件**：`~/.local/state/opencode/quota-retry-status.json` —— 当前绑定对话中等待重试的会话
   + 各实例最近动作（范围外 / 历史遗留条目会自动清除，侧边栏不会显示无关会话）。

## 配置项

选项通过插件配置传入（`plugins[].options`）：

| 选项 | 默认值 | 说明 |
|------|--------|------|
| `enabled` | `true` | 插件总开关。设为 `false` 则完全禁用所有重试逻辑。 |
| `intervalMinutes` | `30` | 解析不到 reset 时间时的轮询间隔（分钟）。 |
| `intervalMs` | — | 直接用毫秒数覆写间隔；优先于 `intervalMinutes`。最小 10 000。 |
| `resetBufferSeconds` | `60` | 在 resetAt 之后多久发起重试（秒）。 |
| `maxResetWaitHours` | `6` | reset 时间超过此值视为不可信，退回轮询。最小 1。 |
| `maxAttempts` | `0` | 最大重试次数（`0` = 无限重试）。达到后放弃并弹出 error toast。 |
| `revertFiles` | `false` | undo 时是否一并回滚文件改动（`true` = 消息 + 文件）。 |
| `vetoInternalRetries` | `true` | 否决开关绑定对话内会话的内置短退避重试。 |
| `patterns` | （见下方） | 自定义限额错误正则数组；**替换**默认指纹。 |
| `serviceUrl` | — | 手动指定服务端 HTTP API（覆盖 `service.json` 自动发现）。 |
| `servicePassword` | `""` | `serviceUrl` 的密码（仅在设置了 `serviceUrl` 时使用）。 |

## 限额指纹（正则）

默认指纹刻意只匹配长窗口（5h / usage cap / quota）错误，确保每分钟的瞬时限流 429 仍走 OpenCode 内置的快速重试：

| # | 正则 | 匹配例 |
|---|------|--------|
| 1 | `\b5\s*-?\s*h(ours?\|rs?)?\b` | "5h", "5 hours", "5-hour" |
| 2 | `usage\s+limit` | "You've hit your usage limit" |
| 3 | `limit[^\n]{0,60}reset` | "your usage limit will reset at …" |
| 4 | `quota\s+(exceeded\|exhausted)` | "quota exceeded" / "quota exhausted" |
| 5 | `insufficient[_\s-]*quota` | "insufficient quota" |
| 6 | `reached\s+(your\s+)?(usage\s+)?limit` | "reached your limit" / "reached your usage limit" |
| 7 | `usage\s+cap` | "usage cap" |

全部忽略大小写。刻意不含裸 `rate limit`，以免劫持每分钟级瞬时限流的内置快速重试。

## 已知平台限制

- 插件 ctx 未桥接 `session.revert`（[anomalyco/opencode#51599](https://github.com/anomalyco/opencode/issues/51599)），
  undo 一步通过读取后台服务发现文件 `~/.local/state/opencode/service.json`（`url` + `password`，
  HTTP Basic `opencode:<password>`，校验 pid 为本进程）自调 HTTP API 完成。**发现失败时仍会重试，
  只是跳过 undo**。`opencode serve` 手动前台模式（不写 `service.json`）下同理。
- **`event.subscribe()` 是全服务端的**，每个 location 都加载一份插件实例；通过 `session.get` 解析
  会话 location 做归属判定（带缓存），只有属主实例驱动重试，避免重复发送。
- **子会话判定**：开关绑定对话的成员 = 目标会话 + 沿 `parentID` 链向上的根相同的全部后代。
  开启时的枚举走 HTTP `GET /api/session?parentID=…`（仅向下遍历、带 cursor 分页，最多 10 页、
  64 层深）；服务端端点不可发现时退化为只检查目标会话本身。**绝不会扫描全体 session。**
- **"明确因限额失败"的判定**：实时路径 = `session.execution.failed` 的 error 命中限额指纹；
  开启时的补接管 = 该会话转录**最后一条**消息是带限额 error 的 assistant 消息。
  转录结尾不是限额报错（比如正常结束、或被别的错误打断）的会话不会被重试。

## 安装

### 从 GitHub 安装

```bash
opencode plugin add github:itheamyvalgulious/opencode-quota-retry
opencode reload
```

### 带选项安装

`opencode plugin add` 写入的是纯字符串条目。要传递选项，在 `~/.config/opencode/opencode.json`
中使用对象格式 —— 不要同时保留两种格式：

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

改配置后需重启后台服务：`opencode service restart`。右侧栏面板随新开的 opencode TUI 加载。

开关状态存于 `~/.local/state/opencode/quota-retry.json`（`{enabled, sessionID}`，点击侧边栏即改此文件，
2 秒内所有插件实例生效），**默认 OFF**。

## 文件

| 文件 | 作用 |
|------|------|
| `index.ts` | 服务端插件：限额检测、reset 时间感知的重试调度、HTTP 自调 undo、`retry` hook 否决、重启恢复、RPC。 |
| `tui.ts` | TUI 插件：侧边栏开关 + 等待列表（SSR 安全的 OpenTUI 原语，无 JSX）、TUI toast 通知。 |
| `rpc.ts` | 共享 RPC 协议（`status` / `toggle` + `updated` 事件）。纯 JSON Schema，零运行时依赖。 |
| `package.json` | 包元数据、入口（`"."` / `"./tui"` / `"./rpc"`）。 |
| `tsconfig.json` | TypeScript 配置（`--noEmit`、bundler module resolution）。 |

## 许可

GPL-3.0-only。详见 [LICENSE](./LICENSE)。