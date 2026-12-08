# Antigravity（agy）平权成员与执行器接入方案

> **2026-12-08 平权架构修订注记（依据 [`ADR-0001`](../decisions/ADR-0001-peer-conversation-architecture.md)）**：本方案原按旧的“Muse 派单 → 执行器接单”模型起草。按 v2 升级计划（Phase P.1 / P.3），**Antigravity（`agy`）不再作为 Muse 下属执行器接入，而是通过统一 `Member` 注册表作为平权群聊成员接入**：可平等参与 `parallel` / `discussion` / `exchange` 三模式对话、自由互相 `@`、提出 `PlanDraft` 确认卡，以及在双通道机制下直接领取单点 `@` 任务或 DAG 子任务。下文保留对 MOG 环境与 `agy` CLI 进程层的实测事实，涉及 `act_recipients` / Muse 派发的旧表述已按平权口径对齐。
>
> **性质：调研 + 方案，未改产品代码，未重启引擎，未动 engine.env/token。**
> 起草日期：2026-12-08。代码基线：`0916f42`（schema v22）。
> 证据等级：`[源码]` = 本仓库代码/行号；`[实测]` = 本次在 MOG 上实际执行命令的结果；`[文档]` = 已核实的事实；`[推测]` = 尚未验证，必须探测后再定。

---

## 0. 结论（TL;DR）

1. **可做，推荐宿主方案 A（MOG 本地跑 agy）**，但**当前 MOG 不满足前置条件**：agy 未安装、没有 OAuth 凭证、MOG 出口是台湾 HiNet、没有任何日本住宅代理/节点配置。方案 A 不是“改代码就能上”，而是“代码 7–10 人日 + 老大在 MOG 上完成 3 项运维前置”。
2. **一期只接实现类任务**（写代码/改文件/跑测试），**不接评审类任务**。原因是评审必须通过 `task_review`（MCP）或 `run_review_submit`（Run 桥）提交结构化 verdict；agy 的 MCP 客户端能力尚未核实，没有 MCP 的评审任务会以 “reviewer finished without a verdict” 结束并把依赖方卡住。
3. **权限用 `--dangerously-skip-permissions`（YOLO）**，与 Claude 的 `--dangerously-skip-permissions`、dsh 的 `danger-full-access` 保持同一口径；但必须配套“只在任务 worktree 内运行、不把 shared workspace 交给 agy”的硬约束。
4. **失败不自动重试**：执行器只负责把 quota / region / auth / permission / timeout / protocol 六类失败**区分清楚并如实上报**；重试交给操作员或现有消息投递层（仅在启动前失败时生效）。
5. **预估工作量：A 方案 7–10 人日**（单人、含测试与 GUI 身份面），外加 0.5–1 人日运维；**B 方案（老大机器远程执行器）20 人日以上**，不建议一期做。
6. **需要老大提供/确认**：在 MOG 的 `——` 用户下安装 agy 并交互 OAuth 一次；为 MOG 提供日本住宅出口（并确认 agy 走代理的方式）；确认账号多设备/并发与 TOS；确认 YOLO 权限与一期范围。

---

## 1. 任务边界与已核实事实

### 1.1 agy 侧事实（Muse 已核实，本方案直接采用）

| 事实 | 对执行器设计的影响 |
|---|---|
| headless = print 模式：`agy -p "<prompt>"`，跑完退出；响应 stdout，诊断 stderr | 与 claude/dsh 一样用子进程 + stdout 解析；不需要 PTY |
| `--output-format json` 返回单个 JSON：`conversation_id`、`status`、`response`、`duration_seconds`、`num_turns`、`usage`（input/output/thinking/cache-read/total）、`denied_actions` | 成败看 `status` / `denied_actions` / 退出码，**绝不只看文字**；usage 可结构化落库 |
| **额度耗尽时退出码仍为 0、stdout 为空** | 空 stdout + exit 0 必须判失败，不能当成功；日志写明“疑似额度耗尽”，但不要把“疑似”写成确定 |
| headless 默认拒绝需要确认的工具；要真正读写文件/跑命令需 `--dangerously-skip-permissions` 或 settings.json 的 `permissions.allow` 规则 `action(target)` | 一期用 YOLO；白名单方案作为备选（见 §4.2） |
| `--print-timeout` 默认 5m，可调；`--model` 可指定；`--output-format stream-json` 是 NDJSON 事件流 | 必须显式传 `--print-timeout`，否则 5 分钟就断；stream-json 事件 schema 未核实 |
| 没有 `-C` 标志，必须先 cd 到目标仓库或用 `--add-dir` | 直接用 `spawnProcess({ cwd: task.cwd })`，不需要 `-C` |
| 认证只有个人账号 OAuth，凭证进 OS 安全密钥环（Windows Credential Manager）；未登录 headless 直接报 authentication required，不会挂起 | 必须在 **MOG 的引擎运行用户** 下完成一次交互登录；执行器无法代做 |
| 安装路径 `%LOCALAPPDATA%\agy\bin\agy.exe`；安装命令 `irm https://antigravity.google/cli/install.ps1 \| iex` | 引擎子进程默认拿不到 `LOCALAPPDATA`（见 §2.2），解析路径要特殊处理 |

### 1.2 MOG 侧实测（2026-12-08）

| 项 | 实测结果 | 证据 |
|---|---|---|
| 主机 / 引擎用户 | `DESKTOP-MOGQKNK`，当前任务进程用户 `——`（`HOME=C:\Users\——`） | `[实测]` `hostname` / `whoami` |
| MOG 公网出口 | `61.224.87.158`，城市 Tianzhong，地区 **Taiwan**，AS3462 HiNet | `[实测]` `curl https://ipinfo.io/json` |
| 代理环境变量 | 无 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY` | `[实测]` `env` |
| Windows 系统代理 | IE/WinINET `ProxyEnable=0`；`netsh winhttp show proxy` = 直接访问（无代理） | `[实测]` PowerShell + `netsh` |
| 代理客户端/服务 | 未发现 clash / v2ray / xray / mihomo / sing-box / verge 等进程、服务、计划任务或安装目录 | `[实测]` `Get-Process` / `Get-Service` / `Get-ScheduledTask` / 目录检查 |
| Google 可达性 | `https://antigravity.google` → HTTP 200（约 1.0s）；`generativelanguage.googleapis.com` 根路径 404（可达） | `[实测]` `curl` |
| agy 是否安装 | **未安装**：用户 `——` / `mkmk5` / `muse` 下均无 `AppData\Local\agy`、无 `.gemini`；Program Files 无 agy；`where agy` 找不到 | `[实测]` |
| 执行器子进程环境 | `LOCALAPPDATA` 为空（被引擎 allow-list 剥离）；`USERPROFILE` 由 Node 重新合成，仍存在 | `[实测]` 当前 shell；`[源码]` `src/executors/process.js:24-42` |

**结论（网络）**：MOG **目前不能走日本住宅节点**。出口是台湾 HiNet，系统/环境均无代理。能不能“以后能走”取决于老大是否在 MOG 上装一个日本住宅节点（TUN 或可被 agy 识别的代理），以及 agy 是否尊重 `HTTPS_PROXY`；这两点本次都**未验证**，不能写成已具备。

**结论（安装/登录）**：MOG 上没有 agy，也没有 OAuth 凭证。方案 A 的“MOG 本地跑”必须先完成安装与交互登录；登录必须在 `——` 用户下做，因为引擎进程就是这个用户，Windows Credential Manager 的凭证按用户隔离。

---

## 2. 引擎侧审计结论

### 2.1 执行器注册与调度

| 位置 | 现状 | 新加 antigravity 要改什么 |
|---|---|---|
| `src/scheduler.js:23` | `const EXECUTORS = { claude: claudeExecutor, dsh: dshExecutor }` | 加 `agy: agyExecutor`；构造函数允许注入，测试可替换 |
| `src/scheduler.js:88-89` | `createTask` 查 `this.executors[agent]`，不存在就 `unknown agent` | 注册后自动通过；还需决定 agent id 用 `agy` 还是 `antigravity`（本方案推荐 `agy`，显示名 `Antigravity`） |
| `src/tools.js:300` | `task_start.agent` 是 `z.enum(['claude','dsh'])` | 加 `'agy'`；`task_send` 通过已有 task/session 反查 agent，不额外枚举 |
| `src/tools.js:909` | `send_chat_message.act_recipients` 是 `z.enum(['claude','dsh']).max(2)` | 在 P.1 统一 `Member` 注册表后移除硬编码枚举，改为按群聊成员动态解析 `@` 提及与三模式轮转目标（不再依赖 Muse 专属派发） |
| `src/tools.js:1992` | 另一个 `agent: z.enum(['claude','dsh'])`（日志/查询面） | 同步加 `'agy'` |
| `src/scheduler.js:1450-1454` | 只有 `dsh` 有独立并发上限，其余走全局 `maxParallel` | 建议加 `agyParallel`（默认 1），保护额度与住宅带宽；不改则 agy 会和 claude 抢全局 4 个槽 |
| `src/scheduler.js:3702-3727` | `agentInfo` 硬编码 claude/dsh 两条 | 加 agy 条目：version / available / capabilities / resume_supported=false / model 字段；版本探测用 `agy --version` |
| `src/plans.js:360` | 计划校验用 `Object.keys(scheduler.executors)` | 注册后自动识别；无需改 plans，但要确认 plan 的 agent 字符串没有另一份枚举 |
| `src/auth.js:33` | `AGENT_PARTICIPANTS = ['claude','dsh']` | **必须加 `'agy'`**，否则 `issueAgentToken` 抛 `unknown agent`，任务在启动前就失败 |
| `src/models.js:30-68` | provider/model 只处理 claude/dsh | 加 agy：provider 建议 `'google-antigravity'`（或 `'antigravity'`）；model 取 `config.agentModels.agy` / `--model`，**没有 CLI 回报时不要编造**，source 记 `engine-config` 或 `cli-default` |

### 2.2 进程模型、日志、环境

`src/executors/process.js:82-128` 是所有执行器共用的进程层：

- `cross-spawn` 启动，`cwd = task.cwd`，`stdio = ['ignore','pipe','pipe']`；stdout/stderr 按行切分，`close` 事件后再 `onExit`（避免 Windows 上 `exit` 截断最后一段输出）。
- 环境是**显式 allow-list**，不是 `process.env` 拷贝（`process.js:24-42`）。`APPDATA` / `LOCALAPPDATA` / `USERPROFILE` / `USERNAME` 被刻意排除，防止执行器拼出 `%APPDATA%\agent-workbench\credentials\engine.env` 读 master token；但注释也承认 Windows 上 Node 会重新合成 `USERPROFILE/HOMEDRIVE/HOMEPATH/USERNAME`，这是纵深防御而非硬边界。
- 对 agy 的直接后果：`%LOCALAPPDATA%\agy\bin\agy.exe` 的默认定位在子进程里不可靠。**建议**：
  - 配置项 `WORKBENCH_AGY_ENTRY`（绝对路径）优先；
  - 解析器在引擎启动时用引擎自己的 `process.env.LOCALAPPDATA` 生成默认候选；
  - 确需时只给 agy 额外注入 `LOCALAPPDATA`（安装/缓存路径），不要注入 `APPDATA`（凭证目录）；
  - `USERPROFILE` 已由 Node 合成，agy 的 `~/.gemini/.../settings.json` 大概率能找到，但要在 MOG 实测确认。

Claude 与 dsh 的差异，给 agy 的借鉴：

| 维度 | Claude（`src/executors/claude.js`） | dsh（`src/executors/dsh.js`） | agy 建议 |
|---|---|---|---|
| 启动参数 | `-p <prompt> --output-format stream-json --verbose --dangerously-skip-permissions` | `--profile headless <prompt>` | `-p <prompt> --output-format json --dangerously-skip-permissions --print-timeout <…>`（格式需 `agy --help` 确认） |
| 结果来源 | stdout NDJSON 的 `result` 事件 | stdout 末尾 `WORKBENCH_RESULT` 文本契约 | agy JSON 的 `status` + `response` + `denied_actions`；**不要再套一层文本契约** |
| 结构化程度 | 高（usage/model/session 都在事件里） | 中（结果契约 + 全局 usage ledger） | 中高（usage/num_turns/duration/conversation_id 都有） |
| MCP | 原生 `--mcp-config` | 无内置 MCP 客户端 | 未核实；一期按“无 MCP”设计 |
| resume | 原生 `--resume` | 不支持，靠 12k 字符历史拼接 | 一期不支持；历史拼接可复用 dsh 的做法 |

### 2.3 超时、取消与生命周期

- 任务超时：`src/scheduler.js:2090-2100` 的 `setTimeout(task.timeout_ms)` → `_failTimeout`（`:2187`）→ `terminateTree`。
- 取消/杀进程树：`src/executors/process.js:213-240`，Windows 用 `taskkill /PID <pid> /T /F`，先校验 PID 镜像名（`expectedImages`），失败重试一次，仍失败则冻结为 `stop_unverified`（`scheduler.js:2906` 起）。`expectedImages` 来自执行器返回（claude `:158`；dsh `:379`），agy 必须返回 `[resolved.command, resolved.entry, 'agy', 'cmd']` 这类列表，否则 PID 复用校验会拒绝杀。
- `finish()`（`scheduler.js:2454`）统一收口：撤销 Run 桥 → 判定状态 → worktree harvest → 写 task/run/execution → 消息与 wake 回调 → 清理 MCP 配置。任何新的失败分类都应在这里落成 `blocker` / `run.error`，而不是只写日志。

### 2.4 会话模型

- `createTask` 的 `resume` 只看是否传了已有 `sessionId`（`scheduler.js:199-208`）；dsh 虽然 `resumeSupported: false`，`task_send` 仍会新建任务并传同一 session，执行器用 `stitchPrompt` 把最近 20 条历史（最多 12k 字符）拼进 prompt。
- agy 一期按“一次性”做：`resumeSupported: false`；`task_send` 走历史拼接；`conversation_id` 记录为 `provider_request_id`（审计用），**不要**直接当引擎 session id，除非后续验证 agy 真的能按 conversation_id resume。
- 如果未来 agy 支持 `--resume <conversation_id>`，再升级为原生 resume；这属于二期。

### 2.5 群聊身份、@ 提及与结论卡

群聊身份不是一个地方，而是一组硬编码集合。加一个内置执行器至少要同步以下位置：

| 文件 | 行 | 现状 |
|---|---|---|
| `src/agents.js` | `24-40` | `BUILTIN_AGENTS` 只有 muse/claude/dsh |
| `src/agents.js` | `71-73` | `isAgentParticipant` 只认 claude/dsh/第三方 |
| `src/agents.js` | `92-95` | `isKnownParticipant` 只认 user/muse/claude/dsh/第三方 |
| `src/messages.js` | `30` | `AGENTS = Set(['claude','dsh'])` |
| `src/messages.js` | `90-99` | `normalizeActRecipients` 的错误文案写死“claude or dsh” |
| `src/messages.js` | `205` | 群聊 prompt 写死 “user, Muse, Claude and dsh” |
| `src/messages.js` | `876` | epoch 预算的默认 agent 列表 |
| `src/messages.js` | `925` | `isBuiltinHandle` 列表 |
| `src/chats.js` | `17` | `AGENTS` 集合 |
| `src/chats.js` | `198-204` | `agentStates` 只返回 muse/claude/dsh |
| `src/wake.js` | `46` | `LOCAL_EXECUTORS` 决定 @ 提及是否转成本地任务 |
| `src/approvals.js` | `75` | `AGENTS` 集合 |
| `src/store.js` | `1909` | `countChatAgentMessages` 默认 agent 列表 |
| `src/store.js` | `2132` | 消息排序 CASE 写死 claude=2、dsh=3、其他=4 |
| `src/auth.js` | `33` | token 参与者列表 |
| `src/run-bridge.js` | `388` | Run 桥只允许 claude/dsh |
| `src/mcp-config.js` | `38`、`100` | 每任务 MCP 配置只允许 claude/dsh |
| `src/tools.js` | `293`、`300`、`676`、`679`、`902`、`909`、`912`、`1992` | 工具描述与枚举 |
| `src/scheduler.js` | `3691` | `chat_protocol.senders` |

**结论卡不需要 MCP**：`messages.onTaskFinished`（`src/messages.js:2105` 起）会解析 `task.summary` 并作为结论卡发回群聊；所以 agy 只要能产出非空 summary，就能回结论卡。真正需要 MCP 的是：`task_review` / `run_review_submit`、Artifact 工具、审批工具、以及跨任务工具面。

**评审的硬限制**：`task_review`（`src/tools.js:343-374`）要求 reviewer 的 agent token 调 MCP；`run_review_submit`（`src/run-bridge.js:186`）要求 Run 桥。agy 一期没有 MCP，就没有提交 verdict 的路径，评审任务会以 `_noteReviewerWithoutVerdict` 结束（`scheduler.js:717-730`）。所以一期不接评审。

### 2.6 MCP、Run 桥与审批

- 每个 Run 在 `_launch` 里都会尝试启动 Run 桥（`scheduler.js:1988-2014`），桥管理器 `RunBridgeManager.start` 在 `src/run-bridge.js:388` **只允许 claude/dsh**。如果新 agent 不加入白名单，桥启动会抛错，`_launch` 按 fail-closed 把整个 Run 判 FAILED。**这是新执行器最容易踩的坑。**
- 两种处理：
  1. 若 agy 确认支持 MCP：把 `'agy'` 加进 `run-bridge.js` 与 `mcp-config.js`，按现有方式注入 `workbench-run` 第二服务器；
  2. 若 agy 不支持 MCP（一期默认）：给执行器加 `bridgeSupported: false`，scheduler 只对支持的执行器启动桥，避免“起了监听器但没人用”以及现有 fail-closed 误杀。推荐 2，代码更诚实。
- 审批门：`src/approvals.js:147` 对非 claude 的执行器注入“本运行时没有 MCP，不要做 merge/delete/dependency 操作”的 prompt。agy 一期自动落到这个分支，和 dsh 一样，不需要改；如果二期接 MCP，再把 `task.agent !== 'claude'` 改成“是否支持审批工具”。

### 2.7 额度与 usage 上报

- Claude 从 stream-json `result` 事件取 usage/model/cost；dsh 从全局 usage ledger 取增量；两者都写 `executions` / `model_calls`（`scheduler.js:2647-2712`）。
- 工作台**没有**代码级的“每日 10% 额度 cap”。`DAILY_LOG.md` 里的 10% 是人工策略，且明确说“额度不可直接观测”。Antigravity 额度属于老大的 Google 账号（免费周刷 / Pro 5 小时刷），与百炼完全分开；**不要把百炼的 10% 口径套到 agy 上，也不要在代码里假装能算出剩余额度**。
- agy 每次调用能拿到 `usage`（input/output/thinking/cache-read/total）与 `num_turns`；这足够做“本次任务消耗”上报，但**拿不到账户剩余额度**。`cost_usd` 对订阅账号没有可靠美元值，应写 `null`，不要编造。
- 空 stdout + exit 0 是“疑似额度耗尽”，不是确定结论；日志/task_status 用 `quota_exhausted`（建议新增 blocker）并注明依据，操作员可据此暂停派单。

---

## 3. agy 执行器适配设计（一期）

### 3.1 启动参数

```text
agy
  -p <task.prompt>
  --output-format json
  --dangerously-skip-permissions
  --print-timeout <printTimeout>
  [--model <task.model>]        # 仅在模型/格式确认后传
```

- `cwd = task.cwd`（任务 worktree 或显式 cwd），不传 `-C`。
- `printTimeout` 取 `max(60s, task.timeout_ms - 10s)` 并设上限；引擎的 `task.timeout_ms` 仍是硬超时。具体单位/格式以 `agy --help` 为准（`[推测]` 可能是 Go duration，如 `10m`）。
- 不传 `--add-dir`：cwd 已经是目标目录。
- 一期不传 `--mcp-config`（agy 无 MCP）；不启动 Run 桥（见 §2.6）。

### 3.2 输出解析与状态映射

| agy 输出 | 执行器处理 |
|---|---|
| stdout 为空且 exit 0 | **失败**。`isError: true`，日志“empty stdout, exit 0; suspected quota exhaustion (agy print-mode known behavior)”，建议 blocker `quota_exhausted` |
| stdout 不是合法 JSON | 失败，`blocker = no_result` 或 `tooling`；保留 stderr 摘要，日志写 `agy output is not valid JSON` |
| `status === 'SUCCESS'` 且 `response` 非空、`denied_actions` 为空 | 成功；`text = response`，`isError: false` |
| `status !== 'SUCCESS'` | 失败；`text = response || stderr 摘要`，`isError: true` |
| `denied_actions` 非空 | 即使 status=SUCCESS 也判失败/部分失败；`blocker = permission`，summary 列出被拒绝的动作 |
| `response` 为空 | 失败/`no_result`（exit 0 也不能算成功） |
| exit code !== 0 | 失败；exit code 覆盖 status 的“成功”表述（与现有 R2 一致：进程结果不能被文本升级） |

注意：不要要求 agy 额外输出 `WORKBENCH_RESULT` 文本块。agy 自带的 JSON 已经给出 status/response/denied_actions；再套一层契约只会增加模型不遵守契约的失败面。`files_modified` 建议从 worktree harvest 结果回填（见 §5），而不是让模型自报。

### 3.3 失败分类（建议）

| 类别 | 判定依据 | 建议 blocker | 自动重试 | 操作员动作 |
|---|---|---|---|---|
| 额度耗尽 | exit 0 + stdout 空；或 stderr/status 明示 quota | `quota_exhausted`（新增） | 否 | 等额度刷新或改用 claude/dsh |
| 地区限制 | stderr/status 含 region/country/not available 等 | `region_blocked`（新增）或 `auth` | 否 | 修 MOG 出口/住宅节点 |
| 未登录 | stderr 含 authentication required / login | `auth`（已有） | 否 | 在 MOG 的 `——` 用户下重新 OAuth |
| 权限拒绝 | `denied_actions` 非空 | `permission`（已有） | 否 | 检查 YOLO/allow-rules |
| 超时 | 引擎 `_failTimeout` | `null` + Run `TIMED_OUT` | 否 | 拆分任务或调大 timeout |
| 协议错误 | JSON 解析失败/字段缺失 | `no_result` / `tooling` | 否 | 先跑协议探针，修解析 |
| 启动失败 | 二进制找不到/路径错 | `tooling`，fail-closed | 否 | 修 `WORKBENCH_AGY_ENTRY` |
| 瞬时网络 | stderr 含 ECONNRESET/ETIMEDOUT/5xx | `tooling` | 否（本期） | 手动 rerun；消息层只对“启动前”失败重试 |

**重试建议**：不在执行器内部重试。原因：agy 已经跑过，重跑会产生重复副作用；任务 worktree 虽然隔离，但外部服务/包安装/网络写不可假定幂等。真正需要“瞬时重试”的场景主要是启动前的网络错误，那由现有消息投递层（`DELIVERY_MAX_ATTEMPTS=3`）覆盖。

### 3.4 usage / model 上报

- `token_usage`：按探测到的 `usage` 键名映射为 `{input, output, thinking, cache_read, total_tokens}`；未知键保留原样或忽略，不补 0。
- `usage_source: 'agy-json'`。
- `provider: 'google-antigravity'`（或 `antigravity`，团队统一即可）。
- `model`：`task.model`（`--model`）> `config.agentModels.agy.model` > `null` + `source='cli-default'`。agy JSON 不含模型名，不要从 response 文本猜。
- `cost_usd: null`（订阅制，没有可靠单次美元成本）。
- `num_turns`、`duration_seconds` 可写入 `token_usage_json` 的扩展字段或 execution 备注；`conversation_id` 记 `provider_request_id`。
- `session_id` 保持引擎生成的 UUID；一期不把 agy 的 conversation_id 当 session。

### 3.5 环境与凭证

- 安装/登录必须发生在 **MOG 的 `——` 用户**下：Windows Credential Manager 按用户隔离，换用户 RDP 登录不会让引擎进程看到凭证。
- 子进程环境：`USERPROFILE` 已由 Node 合成；`LOCALAPPDATA` 被 allow-list 剥离。建议：
  - 优先 `WORKBENCH_AGY_ENTRY=C:\Users\——\AppData\Local\agy\bin\agy.exe`；
  - 或在 `config.js` 用引擎自己的 `process.env.LOCALAPPDATA` 生成候选；
  - 只给 agy 额外注入 `LOCALAPPDATA`，不要注入 `APPDATA`。
- `agy` 的 settings.json 默认在 `~/.gemini/antigravity-cli/settings.json`；`USERPROFILE` 存在时大概率可读，但需要在 MOG 实测一次（settings 是否被读取、allow-rules 是否生效）。
- 网络：一期若要 YOLO + 日本出口，最稳的是 **MOG 系统级 TUN/透明代理**，只让 agy 走日本节点（或整机走）；`HTTPS_PROXY` 是否被 agy 尊重未知，必须先探测。不要假设“设了环境变量就一定走”。

### 3.6 会话与跟进

- 一期 `resumeSupported: false`。
- `task_send` 同一 session 时，用 dsh 的 `stitchPrompt` 方案把最近 20 条/12k 字符历史拼到新 prompt 前面；不依赖 agy 原生 resume。
- 二期如果确认 agy 支持按 `conversation_id` 续跑，再切原生 resume，并把 `resume_supported` 改 true。

### 3.7 安全姿态

- YOLO 意味着 agy 拥有当前 Windows 用户的全部权限；任务 worktree 只保护仓库，不保护用户目录/网络/凭证。
- 与 claude/dsh 同一风险等级：`process.js` 的 allow-list 是纵深防御，但 `USERPROFILE` 会被 Node 合成，理论上可拼出 `%APPDATA%\agent-workbench\credentials\engine.env`。一期接受这个既有姿态，但要在文档里写明；二期可考虑“独立 Windows 用户/ACL + 只读凭证目录”做硬隔离。
- 不要把 `shared` workspace 或用户显式 cwd（仓库外路径）交给 agy；一期建议只允许 worktree 模式，或在执行器里拒绝 `workspace.mode !== 'worktree'`（可配置开关）。

---

## 4. 四个选择题

### 4.1 宿主放哪

| 选项 | 做法 | 优点 | 缺点 | 改动量 | 结论 |
|---|---|---|---|---|---|
| **A. MOG 本地跑 agy** | 在 MOG 安装 agy，`——` 用户交互 OAuth 一次；MOG 提供日本住宅出口；引擎按 claude/dsh 模式拉起 `agy.exe` | 引擎改动最小；worktree/DB/日志/取消/结论卡全部本地；无仓库同步；延迟低 | 依赖 3 项运维前置；地区检查可能按 IP 每次校验；住宅节点稳定性/带宽；MOG 必须常开 | 7–10 人日 + 0.5–1 人日运维 | **推荐（条件式）** |
| **B. 老大机器远程执行器** | 老大机器跑一个受控 runner，引擎把任务发过去，回收日志/结果/usage，支持远程取消 | 登录/节点已通，不需要动 MOG 网络 | 远程协议、认证、仓库/worktree 同步、日志流、取消、断线重连、安全暴露；任务产物要回传；老大机器必须在线 | 20 人日以上 | 仅当 A 的日本出口无法满足时再做 |
| **B'. 配对为外部 agent（现有 REA 通道）** | 老大机器用 `pachat_` token 配对，收 wake/@ 提及，自己在本地跑 agy，用 `send_chat_message` 回结论卡 | 不改 scheduler/执行器；今天就能让 agy 进群聊；登录/节点沿用老大机器 | **不是执行器**：没有 Run/worktree/review/artifact/task_start；任务只以群消息存在；无法被 `task_start` 选中 | 3–5 人日（runner 侧） | 可作为“先让 agy 进群”的过渡，不满足“完整执行器” |

**推荐：A。** 但必须先把三个前置写死为验收条件：
1. 老大在 MOG 的 `——` 用户下安装 agy；
2. 老大在 MOG 上交互完成一次 Google OAuth（凭证进该用户的 Credential Manager）；
3. MOG 有一个**可用的日本住宅出口**，且验证 agy 真的走它（TUN 或确认 agy 尊重代理环境变量）。

若第 3 条做不到：短期用 B'（群聊可用，但不是调度器执行器）；长期若要“完整执行器”，才投入 B。

**MOG 网络现状的明确回答**：现在不能走日本节点。出口是台湾 HiNet，系统/环境无代理，也没有代理客户端。能走的前提是老大在 MOG 上装一个日本住宅节点；这不是代码能解决的。

### 4.2 权限模式

| 选项 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **A. `--dangerously-skip-permissions`（YOLO）** | 与 Phase 1 全自动口径、Claude/dsh 现状一致；不会因 headless 确认而挂起/半途失败 | 权限最大；可读用户目录/凭证/网络；worktree 只保护仓库 | **一期推荐**，配套“只跑 worktree”硬约束 |
| **B. `permissions.allow` 白名单** | 最小权限；可禁止 merge/delete/dependency 类命令 | 规则是用户级 settings，不是每任务；target 通配符跨 worktree 难维护；漏一条就 headless 拒绝；实现类任务需要大量命令，白名单很快退化成“允许 shell”，保护有限 | 二期可选；一期不作为主路径 |
| **C. YOLO + OS 隔离** | 兼顾自动化与安全（独立 Windows 用户/ACL、凭证目录只读） | 运维复杂；OAuth 凭证在另一个用户下要重新处理；一期成本高 | 二期安全加固项 |

**推荐：A（一期）**。理由：这是工作台现有的全自动口径，且白名单在“实现类任务需要任意构建/测试命令”的前提下并不能提供真正的边界。真正的边界应放到二期 C（OS 用户/ACL），而不是靠 CLI 规则。

### 4.3 一期范围

| 选项 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **A. 只接实现类任务** | 与 agy 的能力匹配；不需要 MCP；结论卡可自动回群；风险可控 | 不能评审；不能做 artifact/审批/跨任务工具 | **一期推荐** |
| **B. 实现 + 评审** | 更接近“完整执行器” | 评审 verdict 必须走 `task_review`/`run_review_submit`；agy 无 MCP 就没有提交路径，reviewer 会 “finished without a verdict”，依赖方被卡住 | 二期，先验证 agy MCP |
| **C. 实现 + 评审，但评审用文本 verdict 解析** | 不依赖 MCP | 需要改 scheduler 的 verdict 来源，扩大攻击面；与现有结构化评审不一致 | 不推荐 |

**推荐：A。** 评审继续由 claude/dsh 承担；等 agy 的 MCP 客户端能力被实测确认后，再按 B 接入。

### 4.4 失败与重试

| 选项 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **A. 执行器内部自动重试** | 对瞬时错误几乎无感 | agy 已运行，重跑可能重复副作用；额度/地区/未登录重试只会浪费时间和额度 | 不推荐 |
| **B. 不自动重试，分类上报，人工/消息层处理** | 失败原因清楚；不会重复执行；与现有 R2/失败停止一致 | 需要操作员介入 | **推荐** |
| **C. 只对瞬时网络错误重试一次** | 折中 | 难以可靠区分“启动前网络错误”和“执行中网络错误”；收益低 | 二期可选 |

**推荐：B。** 三类关键失败必须区分：
- **额度耗尽**：exit 0 + 空 stdout（agy 已知行为）→ `quota_exhausted`，不重试，提示等额度刷新/换执行器；
- **地区检查失败**：stderr/status 含 region/country → `region_blocked`，不重试，提示修 MOG 出口；
- **未登录**：stderr 含 authentication required → `auth`，不重试，提示在 `——` 用户下重新 OAuth。
另外把 permission / timeout / protocol 也分开；具体映射见 §3.3。

---

## 5. 改动清单

### 5.1 后端

| # | 文件 | 改动 | 预估 |
|---|---|---|---|
| 1 | `src/executors/agy.js`（新增） | `buildAgyArgs`、`parseAgyOutput`、`agyExecutor.start`、usage/失败映射、`expectedImages`、cancel | 2–3 d |
| 2 | `src/config.js` | `agyBin` / `agyEntry` 解析（含 `%LOCALAPPDATA%` 默认）、`agentModels.agy`、`agyParallel`（默认 1）、`agyPrintTimeout`、`agyVision:false` | 0.5–1 d |
| 3 | `src/scheduler.js` | 注册 `agy`；`_providerFor`；`_limits` / `agyParallel` 门；`agentInfo` 条目；`finish` 的新 blocker 映射；`bridgeSupported` 判断 | 1–1.5 d |
| 4 | `src/models.js` | agy 的 provider/model 解析（不编造） | 0.25 d |
| 5 | `src/auth.js` | `AGENT_PARTICIPANTS` 加 `'agy'`（否则 token 发不出） | 0.1 d |
| 6 | `src/run-bridge.js` | 二选一：加 `'agy'` 白名单，或按 `bridgeSupported` 跳过（推荐后者） | 0.25 d |
| 7 | `src/mcp-config.js` | 仅当 agy 支持 MCP 时加 `'agy'`；否则不改 | 0–0.5 d |
| 8 | `src/agents.js` | `BUILTIN_AGENTS` 加 `agent_agy`（participant `agy`，platform `antigravity`，display_name `Antigravity`，颜色从现有调色板取一个）；更新 `isAgentParticipant` / `isKnownParticipant` | 0.5 d |
| 9 | `src/messages.js` | `AGENTS`、`normalizeActRecipients` 文案、`buildChatTaskPrompt` 成员文案、epoch 预算默认列表、`isBuiltinHandle`、display_name 回退 | 0.5 d |
| 10 | `src/chats.js` | `AGENTS`、`agentStates` 加 agy、sender 文案 | 0.25 d |
| 11 | `src/wake.js` | `LOCAL_EXECUTORS` 加 `'agy'`，让 @agy 的 wake 能建本地任务 | 0.1 d |
| 12 | `src/approvals.js` | `AGENTS` 加 `'agy'`；一期沿用“非 claude = 无 MCP”分支 | 0.1 d |
| 13 | `src/store.js` | `countChatAgentMessages` 默认列表、排序 CASE（agy 放在 claude/dsh 之后） | 0.25 d |
| 14 | `src/tools.js` | `task_start` / `act_recipients` / 其它 agent 枚举、`agent_info` 描述 | 0.25 d |
| 15 | `src/scheduler.js` `finish` | 将 harvest 的 `mergeResult.files` 回填 `files_modified_json`（所有执行器受益；agy 无需模型自报文件） | 0.25 d |
| 16 | `src/state.js` | 新增 `QUOTA_EXHAUSTED` / `REGION_BLOCKED` blocker（或复用 `AUTH`/`TOOLING`，但要能区分） | 0.1 d |

### 5.2 GUI

| # | 文件 | 改动 |
|---|---|---|
| 1 | `gui/src/types.ts:372` | `ChatAgentId` 加 `'agy'`；`Executor` 加 `'agy'` |
| 2 | `gui/src/lib/mention-menu.ts:16` | `MENTION_HANDLES` 加 `agy` |
| 3 | `gui/src/components/AgentMentionMenu.tsx:14-26` | `MARKS` / `NAMES` 加 agy（需要一张 mark 图或首字母占位） |
| 4 | `gui/src/components/Composer.tsx:46` | `MENTIONABLES` 加 agy |
| 5 | `gui/src/components/ChatHeader.tsx:28` | `AGENT_NAMES` 加 agy |
| 6 | `gui/src/components/ChatMembersDrawer.tsx:20` | `BUILTIN_HANDLES` / labels 加 agy |
| 7 | `gui/src/components/AgentPresence.tsx:47,77,144-154` | builtin 判断、`ALL_AGENTS` 列表、MARKS |
| 8 | `gui/src/lib/agent-status.ts:21-23,63-64` | `AgentId` / `AGENT_IDS` / 状态映射加 agy |
| 9 | `gui/src/lib/hud-counters.ts:27-47` | HUD 只有三槽；一期可先不加，或加第四个槽（工作量大，非阻塞） |
| 10 | `gui/src/lib/labels.ts:252` | `executorLabel` 加 agy |
| 11 | `gui/electron/main.ts:1370,1525,1554` | `task-start` / 收件人 / @ 提及白名单加 agy |
| 12 | `gui/electron/preload.ts:323` | `agent` 类型加 agy |
| 13 | `gui/src/styles/chat.css` + `brand.css` | 气泡/提及/引用/资料卡/头像的颜色变量与 `data-sender="agy"` 规则；深色主题 |
| 14 | 头像资源 | `gui/src/assets/sidebar/agy-mark.png`（或首字母占位）；需要设计确认 |
| 15 | `gui/electron/attachment-verify.ts:204` | 验证脚本的 mentions 样例加 agy（如果它要覆盖新身份） |

### 5.3 测试与文档

| 类型 | 内容 |
|---|---|
| 单元 | `buildAgyArgs`、`parseAgyOutput` 的 success/empty/denied/region/auth/invalid-json 矩阵 |
| 集成 | 用 fake `agy`（Node 脚本）跑真实 Scheduler：成功/空输出/超时/取消/启动失败；断言 task/run/execution 行与 blocker |
| 身份 | `ensureBuiltins` 插入 `agent_agy`；`task_start agent=agy`；@agy 提及与 `act_recipients`；auth token issue/verify |
| 桥 | `bridgeSupported:false` 时 Run 不失败、不建监听器；若二期接 MCP，再测 `workbench-run` |
| GUI | mention menu / labels / presence / types 的 254 用例全绿（预期新增 agy 用例） |
| 文档 | 本方案 + 运维 runbook（安装、OAuth、日本节点、`WORKBENCH_AGY_ENTRY`、探针命令） |

---

## 6. 工作量估算

| 阶段 | 内容 | 人日 |
|---|---|---|
| 0. 协议探针（MOG 上） | 安装后跑 `agy --version` / `--help`；一次成功调用；一次空输出；一次 denied_actions；一次 stream-json；确认 JSON 键名/`--print-timeout` 格式/`--model` | 0.5–1 |
| 1. 执行器核心 | `agy.js` + config + scheduler 注册 + 失败分类 | 2.5–4 |
| 2. 身份/调度/桥 | auth、agents、messages、chats、wake、store、run-bridge 门控 | 2–2.5 |
| 3. GUI 身份面 | 类型、提及、presence、颜色、头像 | 1–1.5 |
| 4. 测试 | fake CLI 矩阵 + Scheduler 集成 + GUI | 2–3 |
| 5. 文档/运维 | runbook + 验收记录 | 0.5 |
| **合计（A）** | | **7–10 人日** + 0.5–1 人日运维 |
| B 方案增量 | 远程 runner、认证、仓库/worktree 同步、日志流、远程取消、重连 | +15–20 人日 |

---

## 7. 风险与缓解

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | MOG 出口是台湾，Antigravity 地区检查可能直接失败 | 方案 A 不可用 | 先做前置验证：MOG 上日本住宅节点 + agy 实跑；不可行则转 B/B' |
| R2 | agy 可能不尊重 `HTTPS_PROXY` | 只设环境变量无效 | 优先系统级 TUN/透明代理；用出口 IP 实测验证 |
| R3 | 住宅节点并发/设备限制 | 老大和 MOG 不能同时用 | 老大确认供应商规则；必要时给 MOG 单独节点 |
| R4 | 额度不可观测，空输出原因不唯一 | 误判 quota/网络/协议 | 空输出只报“疑似额度耗尽”；保留 stderr/exit code；操作员可换执行器 |
| R5 | YOLO + 用户级凭证 | 可读 engine.env/用户目录 | 一期接受（与 claude/dsh 同级）；二期独立 OS 用户/ACL |
| R6 | `%LOCALAPPDATA%` 不继承，agy 找不到 | 启动失败 | `WORKBENCH_AGY_ENTRY` 绝对路径；只注入 LOCALAPPDATA |
| R7 | 5m 默认 `--print-timeout` 截断长任务 | 实现类任务大量失败 | 显式传 print-timeout，略小于引擎 timeout |
| R8 | 单 JSON 输出无进度 | 30 分钟任务期间日志空白 | 先用 json 保证可解析；二期评估 stream-json（事件 schema 未核实） |
| R9 | agy CLI 快速迭代，参数/JSON 变化 | 执行器失效 | 每次启动解析命令；`agent_info` 报版本；协议探针纳入回归 |
| R10 | 群聊身份散落 20+ 处硬编码 | 漏改导致 @agy 不触发/不显示/投递失败 | 按 §2.5 清单逐项改；加“新内置 agent 注册表”测试，防止再散落 |
| R11 | Run 桥对新 agent fail-closed | 新执行器一启动就 FAILED | 显式 `bridgeSupported:false` + scheduler 门控；测试覆盖 |
| R12 | 评审无 MCP | reviewer 卡住依赖方 | 一期不接评审；二期先验证 MCP |

---

## 8. 验收标准

### 8.1 不依赖真实 agy 的门禁（实现阶段）

- fake `agy` 脚本覆盖：success / 空 stdout + exit 0 / denied_actions / region / auth / invalid JSON / exit != 0 / 超时 / 取消。
- 断言：
  - `task_start agent=agy` 能建任务、跑 worktree、harvest、写 `task.summary`；
  - `task_status` 的 blocker 与 §3.3 一致；
  - `model_calls` 有 `usage_source='agy-json'`（成功时），`cost_usd=null`；
  - 取消走 `terminateTree`，`stop_unverified` 语义不变；
  - Run 桥未启动且 Run 不失败（`bridgeSupported:false`）；
  - `agent_agy` 出现在 agents 表，`@agy` 可提及、可建任务、结论卡可回群；
  - 全量后端/GUI 测试无新增失败（除既有 P0-1）。

### 8.2 真实 agy E2E（前置条件满足后）

1. 在 MOG 以 `——` 用户跑通 `agy -p "..." --output-format json` 的登录态调用。
2. `task_start agent=agy` 跑一个真实小任务（例如改一个文件 + 跑一条测试），确认：
   - 进程 cwd 是任务 worktree；
   - 产物被 harvest 到主工作区；
   - 结论卡以 agy 身份回到群聊；
   - `task_status` 显示 usage/num_turns/conversation_id（provider_request_id）；
   - 空输出场景（额度耗尽模拟或真实）判失败而非成功。
3. @agy 在群聊中被提及 → wake/delivery 建任务 → 结论卡回群。
4. 跨 Run/错误 token 等负向路径沿用 3.5 的桥测试；agy 一期不走桥，不需要重复。

---

## 9. 需要老大提供/确认

1. **MOG 安装**：在 MOG 的 `——` 用户下安装 agy（`%LOCALAPPDATA%\agy\bin\agy.exe`），并确认版本。
2. **MOG OAuth**：在同一个 `——` 用户下交互登录一次（RDP/本地控制台均可）；凭证进该用户的 Credential Manager。
3. **日本住宅出口**：为 MOG 提供可用的日本住宅节点；确认是 TUN/系统代理还是进程级；确认 agy 是否走它；确认节点允许多设备/并发。
4. **账号与 TOS**：确认同一 Google 账号在老大机器与 MOG 同时使用的规则；确认 Antigravity 订阅/免费额度是否允许这种用法。
5. **权限模式**：确认一期用 YOLO。
6. **范围**：确认一期只接实现类任务，评审继续由 claude/dsh 承担。
7. **命名**：确认聊天 handle 用 `@agy`、显示名 `Antigravity`、platform `antigravity`。

---

## 10. 明确未验证 / 本期不做

- **未安装 agy、未登录、未跑真实调用**：受任务约束（不改机器、不装软件）。因此地区检查、Credential Manager 读取、settings.json 路径、`--print-timeout` 格式、`--model` 可用性、stream-json 事件 schema 均未验证。
- **未验证 agy 的 MCP 客户端能力**：如果它支持，二期可接 `task_review` / Artifact / 审批；如果不支持，维持“只实现类任务”。
- **未实现任何代码**：本文件只是方案；所有行号是审计基线 `0916f42` 的现状。
- **不做远程执行器**：B 方案只做可行性判断，不进入一期。
- **不做 GUI HUD 第四槽**：一期允许 agy 不出现在三槽 HUD 动画里；是否扩展由老大定。
- **不套用百炼 10% 额度 cap**：Antigravity 额度归属老大 Google 账号，工作台只上报本次 usage，不计算剩余额度。
- **不 push**：本地分支操作，方案文件留在工作区等待 harvest。

---

## 11. 建议的落地顺序

1. **先做协议探针**（0.5–1 人日）：老大完成安装/OAuth/日本节点后，在 MOG 上跑 5 条命令，把真实 JSON/错误原文贴回来；确认 `--print-timeout`、`--model`、空输出、denied_actions、settings.json。
2. **再写执行器与身份面**：按 §5 清单，先 auth/scheduler/executor，后 GUI。
3. **fake CLI 测试先绿**，再上真实 E2E。
4. **最后接群聊 @agy**，用一个真实小任务验收结论卡与 harvest。
5. 评审、MCP、远程执行器全部留到二期，不在一期混入。

---

### 附：本次审计的关键证据行

- 执行器注册：`src/scheduler.js:23`、`:88-89`、`:2038`
- 进程层/环境：`src/executors/process.js:24-42`、`:82-128`、`:213-240`
- Claude/dsh 实现：`src/executors/claude.js:5-26,100-167`；`src/executors/dsh.js:224-389`
- token 参与者：`src/auth.js:33,103-158`
- 群聊调度：`src/messages.js:30,90-99,191-251,1807-2035`
- 身份内置表：`src/agents.js:24-40,71-95`
- Run 桥：`src/run-bridge.js:388`；`src/scheduler.js:1988-2014`
- MCP 配置：`src/mcp-config.js:35-70`
- 审批门：`src/approvals.js:75,147-160`
- 完成收口：`src/scheduler.js:2454-2636`
- 现有额度/指标：`src/scheduler.js:2647-2712`；`src/models.js:30-68`
- GUI 身份面：`gui/src/types.ts:372`；`gui/src/lib/mention-menu.ts:16`；`gui/src/components/AgentPresence.tsx:144-154`；`gui/electron/main.ts:1370,1525,1554`