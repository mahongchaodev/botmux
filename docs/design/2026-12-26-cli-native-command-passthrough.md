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
  子进程（`--session-dir <tmp>`，临时目录），`initialize` 应答后再 `session/new`
  （一次一个往返），读到命令表立即 `SIGKILL` 并清理；默认 30s 超时，无模型请求、
  不落 session 文件。`parseNativeCommandCatalog` 是纯函数。两条硬约束（都是"别把
  daemon 弄挂"）：二进制用 `resolveCommandAsync` 解析（同步版是 login shell
  `spawnSync`，会把入站消息路径冻住），子进程 stdin 必须挂 `error` 监听（CLI 先退出
  → EPIPE → uncaughtException → daemon 致命退出 + 重启循环），失败一律降级到兜底表。
- 缓存：`src/adapters/cli/native-commands.ts` —— `<dataDir>/native-commands/<slot>.json`
  （`resolveBotmuxDataDir()`，`0600`，schema+cliId 校验，旧 schema/坏文件按未命中处理），
  内存 Map 兜热路径。
  优先级：**内存 → 磁盘（probe）→ 静态兜底表**。TTL 12h，热路径读发现过期/缺失时
  后台刷新（每 CLI 单飞 + 失败 10min 退避）；进程内不阻塞任何入站消息。
- 兜底：`src/adapters/cli/native-command-tables.ts` —— 纯数据，`oh-my-pi` 的
  56 条非 skill 命令（19.6.1）。探测失败/首启尚未探测时仍能透传；探测成功后以
  自报名单为准（含 `skill:*`）。
- 合并：`resolvePassthroughCommands` 在 adapter defaults 之后、adapter exclusions
  之前并入 catalog，因此 adapter 可排除、bot 可 `disabledPassthroughCommands`
  精确禁用（deny-wins）。名字统一过 `normalizePassthroughCommand`：非法形状丢弃，
  **遮蔽 daemon 命令的丢弃**（`/retry` `/rename` 就属于这种）。
- 与插件命令的优先级：路由器 ④ 透传闸先于 ⑤½ 插件闸，因此 catalog 里的名字会
  **盖过**同名插件命令（与 `customPassthroughCommands` 的既有语义一致）。可观测差异是
  本 bot 被透传占用的插件名从"固定白名单"扩大到"CLI 自报名单"，且 `/help` 仍会列出
  被盖住的插件命令。daemon 启动时 `warnPluginCommandsShadowedByPassthrough` 改到探测
  落定后跑一次（此前只对兜底表判），日志 `shadowed by passthrough` 可查。
- 冷启动不变：catalog 只进 `passthrough` 集合，不进 `coldStartPassthrough`——
  空话题里单发 `/share` 不会凭空拉起会话。
- 触发时机：daemon 启动 `warmNativeCommandCatalogs(getAllBots())` 后台预热（不 await，
  落定后再跑插件遮蔽审计）；`/list-slash-command --refresh` 现场重探。
- 探测的二进制/env：与 adapter 同一口径（登录/交互 shell 查找，pm2/systemd 的 daemon
  PATH 常常找不到 CLI），但用 `resolveCommandAsync(cliPathOverride ?? 'omp')` **异步**解析
  ——同步版会冻住入站消息路径（见上条硬约束）。bot 的 `env` 一并注入（决定 profile 与
  `skill:*` 可见性）。提示只作用于**本 bot 自己的 CLI**
  （`cliId === bot.config.cliId`）：会话冻在别的 CLI 上时按 `sessionCliPathOverride`
  同一口径丢弃 override，绝不拿 codex 的二进制配着 ACP 参数去探 oh-my-pi。
  缓存**按 CLI + 二进制 + env 哈希分槽**
  （`<cliId>[.<binHash8>][@<e…-s…>].json`，内存、磁盘、单飞、退避全按槽；env 与
  `envUnset` 只落哈希、绝不落值，`envUnset` 仅参与槽身份不进探测环境），override 或
  profile 不同的 bot 各探各的，永不复用对方的名单；都没有的 bot 用无后缀槽。
  `--refresh` 与卡片展示用同一份 hint，冻结在别的 CLI 时不会刷到一个没人读的槽。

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
- local 表只列**跨 CLI 集合未覆盖**的项（`LOCAL_CLI_COMMANDS` 已有 `/model` `/fast`
  `/effort` `/advisor` `/export` `/context` `/usage` `/plugins`），由
  `test/native-command-catalog.test.ts` 的不变量守着，避免两边重复维护。
- 表按 CLI 版本人工维护（当前 19.6.1）：CLI 升级只刷新 catalog、不刷新 local 表。
  新命令落进"未标 local"分支 → 卡片按模型回合等待，由失败回合清扫兜底（宁可多等一次
  清扫也不丢真实回复）；反过来误标才会丢回复，所以新增项必须有 CLI 侧证据。

## 4. 配置与可见性

- `bots.json` / `/botconfig`：`nativePassthroughCommands: false` 关掉本 bot 的 catalog 合并（默认开）。
  Dashboard 不暴露这个开关（默认集芯片只列 `includeCustom: false` 的投影，原生命令另有
  ④ 段）。
  单条命令仍用 `disabledPassthroughCommands`，支持一个尾部通配（`/skill:*` 关掉整族
  skill 命令；只认尾部 `*`）。口径一致性由同一组 `normalizeDisabledPassthroughCommand`
  （写：`parseDisabledPassthroughCommandsInput` 挂在字段 `parseList` 上，`/botconfig`、
  Dashboard API、Dashboard 芯片编辑器共用）与 `isPassthroughDenied`（读：路由、
  冷启动集合、`/list-slash-command` 五段展示）保证；`/help` 的"另有 N 条原生命令"
  只数真正生效的，和卡片 ④ 相等。
- `/list-slash-command`：新增 ④ CLI 原生命令段（名字、条数、来源 = `<cli> <version>`
  自报 + 探测时间 / 兜底清单提示），`--refresh` 现场重探。⑤ 仍是文件系统自动发现。
- 能力边界：本机制只对**有 live TUI / raw input 面**的 CLI 生效；
  `cliHasNoRawPassthroughSurface` 的 runner（codex-app/mira/mir/dsh/ebsd/riff/…）
  提前返回窄集合，catalog 不参与。
- `/help` 的透传行**不再展开** catalog（几十上百条会刷屏），改为一行指路
  `/list-slash-command`；完整清单只在该卡片上。

## 5. 不改的东西

- 斜杠形状但不在 catalog 的文本仍按普通 prompt 走（`/data00/x` 这种路径不会
  被当成命令吞掉）。
- daemon 命令、插件命令、透传闸顺序、`classifyBlockedPassthroughCommand`
  的提示语义均未变。
- 企微侧的 command trigger 校验仍用自己的集合（`wecomTriggerPassthrough`），
  未接 catalog —— 那是绑定校验面，不是聊天透传面，后续可单独接。

## 5.1 已知边界

- **面板输出不回 IM，但不再静默**：`/share` `/dump` `/todo` `/jobs` `/stats` `/context`
  `/usage` … 用 `output()` 面板回显、不写 transcript（19.6.1 的 bundle 里核对了 `/dump`
  `/share`）。这些命令在 `native-command-tables.ts` 的 `outputs` 里登记，daemon 投递成功
  后回一句 `daemon.passthrough_output_only`（"输出只画在终端，/term 可截图"），
  toggle 类命令仍保持静默。真正把尾屏内容回帖（`utils/terminal-renderer` → 一条文本）
  仍未做：那需要 worker→daemon 回传，且屏幕可能带密钥。
- **探测 argv 与会话 argv 不完全一致**：探测只 spawn `<bin> --session-dir <tmp> acp`，不带
  会话启动时的 `--plugin-dir`（botmux 内建 plugin 目录 + 每 bot 的 `skillPluginDir`）与
  会话 cwd。所以只存在于 plugin 目录里的 `skill:*`（含 botmux 自己的 `botmux-send` /
  `botmux-ask`）不会进 ④ 段，也不参与透传；这类名字仍可作为 prompt 文本交给模型。
  补齐需要把 plugin 目录沿 hint 传进探测（该 helper 有建目录/刷新副作用），本期按
  "探测自报的 profile 级命令表"定位，未做。
- **持久模态（picker）命令**：`/session` `/switch` `/modelpreset` `/plugins`
  `/marketplace` 可能长期占住 composer，`prompt_ready` 不再发生 → 后续入站排队，直到
  用户关掉模态或重启 CLI（`/model` 裸发在跨 CLI local 集合里早就有同样风险）。daemon
  命令（如 `/term`）仍可用，截图后 Esc 退出。是否把这些命令放进 oh-my-pi 的
  `excludedPassthroughCommands` 是"透传能力 vs 卡住风险"的取舍，本期按前者优先。
## 6. 验证

- `test/native-command-catalog.test.ts`：解析归一化、磁盘/兜底优先级、daemon 遮蔽、
  坏缓存（含旧 schema 忽略）、bot 配置开关、deny-wins、`isLocalCliCommandFor`、
  `resolvePassthroughCommands` 合并与 adapter 排除，以及探测接线：probe 注册表与兜底表
  同步、`binHint` 变化触发重探、并发单飞、`warm` 透传 bin/env 并等落定。
- 真机 `omp acp` 探测：19.6.1 → 133 条命令（56 条内置 + 77 条 `skill:*`），
  合并后 131 条生效（`/retry` `/rename` 被 daemon 遮蔽），缓存
  `<dataDir>/native-commands/oh-my-pi.json`，重探耗时 ~1.7s。
- 回归：`command-handler` / `local-passthrough-turn` / `idle-auto-compact` /
  `passthrough-capability-cache` / `antigravity-passthrough-guard` /
  `command-router-oracle-diff`。