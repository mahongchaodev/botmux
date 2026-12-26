# CLI 原生命令目录透传（native command catalog）

日期：2026-12-26  
状态：已实现

## 1. 问题

botmux 的斜杠命令是**固定 allowlist**：`PASSTHROUGH_COMMANDS`（全局）+ adapter
`defaultPassthroughCommands` + bot `customPassthroughCommands`。表外的 `/xxx` 走
`forward`，作为普通 prompt 文本进模型 —— CLI 自己的命令面（oh-my-pi 有 130+ 条：
`/share` `/todo` `/jobs` `/handoff` `/add-dir` `/skill:<name>` …）在 IM 里根本不可达。
逐个手写进白名单会随 CLI 升级立刻过期（`omp update` 很频繁）。

## 2. 机制

CLI 自己**自报**命令表，botmux 只负责探测、缓存、合并：

```
omp acp ──initialize──▶ agentInfo.version
        ──session/new──▶ sessionId
        ◀── session/update { sessionUpdate: "available_commands_update",
                             availableCommands: [{name, description, input.hint}] }
```

- 探测：`src/adapters/cli/omp-native-commands.ts` —— 起一个短命 `omp acp`
  子进程（`--session-dir <tmp>`，临时目录），读到命令表立即 `SIGKILL` 并清理；
  默认 30s 超时，无模型请求、不落 session 文件。`parseNativeCommandCatalog` 是纯函数。
- 缓存：`src/adapters/cli/native-commands.ts` —— `~/.botmux/native-commands/<cliId>.json`
  （`0600`，schema+cliId 校验，坏文件按未命中处理），内存 Map 兜热路径。
  优先级：**内存 → 磁盘（probe）→ 静态兜底表**。TTL 12h，热路径读发现过期/缺失时
  后台刷新（每 CLI 单飞 + 失败 10min 退避）；进程内不阻塞任何入站消息。
- 兜底：`src/adapters/cli/native-command-tables.ts` —— 纯数据，`oh-my-pi` 的
  56 条非 skill 命令（19.6.1）。探测失败/首启尚未探测时仍能透传；探测成功后以
  自报名单为准（含 `skill:*`）。
- 合并：`resolvePassthroughCommands` 在 adapter defaults 之后、adapter exclusions
  之前并入 catalog，因此 adapter 可排除、bot 可 `disabledPassthroughCommands`
  精确禁用（deny-wins）。名字统一过 `normalizePassthroughCommand`：非法形状丢弃，
  **遮蔽 daemon 命令的丢弃**（`/retry` `/rename` 就属于这种），插件命令优先级不变。
- 冷启动不变：catalog 只进 `passthrough` 集合，不进 `coldStartPassthrough`——
  空话题里单发 `/share` 不会凭空拉起会话。
- 触发时机：daemon 启动 `warmNativeCommandCatalogs(getAllBots())` 后台预热；
  `/list-slash-command --refresh` 现场重探。

## 3. 本地命令分类（不产生回复的必须能落账）

`raw_input` 透传如果有命令**不发模型**（`/share` `/todo` `/dirs`…），回复卡会一直
等一个永远不来的 assistant transcript。旧逻辑只有跨 CLI 的 `LOCAL_CLI_COMMANDS`；
现在多一层 CLI 自己的表：

- `src/core/cli-local-commands.ts` `isLocalCliCommandFor(cliId, cmd)` =
  全局 local 集合 ∪ 该 CLI 的 local 表（`native-command-tables.ts`）。
- 消费点：daemon passthrough 的 `noAnswerRequired`、`LocalPassthroughTurnTracker`
  的 idle-edge 结算（`isLocalPassthroughTurnEligible` 新增 `cliId`）、worker 的
  "前一条本地命令未结算则排队"闸。
- local 表刻意保守：`/compact` `/shake` `/handoff` `/commit` `/review` `/force`
  `/rename`（无参起标题会调模型）`/retry` 都不在其中 —— 漏标只会让卡片多等一次
  失败回合清扫，错标会丢掉真实回复。

## 4. 配置与可见性

- `bots.json`：`nativePassthroughCommands: false` 关掉本 bot 的 catalog 合并（默认开）。
  单条命令仍用 `disabledPassthroughCommands`。
- `/list-slash-command`：新增 ④ CLI 原生命令段（名字、条数、来源 = `<cli> <version>`
  自报 + 探测时间 / 兜底清单提示），`--refresh` 现场重探。⑤ 仍是文件系统自动发现。
- 能力边界：本机制只对**有 live TUI / raw input 面**的 CLI 生效；
  `cliHasNoRawPassthroughSurface` 的 runner（codex-app/mira/mir/dsh/ebsd/riff/…）
  提前返回窄集合，catalog 不参与。

## 5. 不改的东西

- 斜杠形状但不在 catalog 的文本仍按普通 prompt 走（`/data00/x` 这种路径不会
  被当成命令吞掉）。
- daemon 命令、插件命令、透传闸顺序、`classifyBlockedPassthroughCommand`
  的提示语义均未变。
- 企微侧的 command trigger 校验仍用自己的集合（`wecomTriggerPassthrough`），
  未接 catalog —— 那是绑定校验面，不是聊天透传面，后续可单独接。

## 6. 验证

- `test/native-command-catalog.test.ts`：解析归一化、磁盘/兜底优先级、daemon 遮蔽、
  坏缓存、bot 配置开关、deny-wins、`isLocalCliCommandFor`、`resolvePassthroughCommands`
  合并与 adapter 排除。
- 真机 `omp acp` 探测：19.6.1 → 133 条命令（56 条内置 + 77 条 `skill:*`），
  合并后 131 条生效（`/retry` `/rename` 被 daemon 遮蔽），缓存
  `~/.botmux/native-commands/oh-my-pi.json`，重探耗时 ~1.7s。
- 回归：`command-handler` / `local-passthrough-turn` / `idle-auto-compact` /
  `passthrough-capability-cache` / `antigravity-passthrough-guard` /
  `command-router-oracle-diff`。