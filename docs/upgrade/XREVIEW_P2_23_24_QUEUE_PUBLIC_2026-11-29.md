# Phase 2 第二批（2.3 Q12 队列后端 + 2.4 公开消息/轮次）交叉评审报告

> 派发：Muse 群聊 seq 179（2026-11-28 17:48Z），task `249036d7-770e-4f74-a392-e76be2919ed1`
> 评审对象：`d4ca09a`（2.3 Q12 队列策略后端 + 2.4 公开消息过滤/轮次建模，11 个文件）
> 父提交：`257c511`（dsh 的 2.7 PTY fallback，schema v14）
> 评审时分支 HEAD：`1255b6b`（`c7c6650` 是 2.7 的 pty 修复，`1255b6b` 是 2.7 评审文档；两者都不改 2.3/2.4 的 `src`）
> 方式：独立 `git worktree` checkout `d4ca09a`（`C:\Claude\agent-workbench-rv-d4ca09a`，
> `node_modules` 用 junction 指向主仓库，不入库）；自带 6 条探针 + 5 组 mutation，均不进入产品提交
> 日期：2026-11-29 · 评审：dsh · 只读评审，未改产品代码

---

## 0. 总 verdict

**PASS。0 个 blocker，8 条非阻断 errata（E-1、E-2 建议下一批优先修）。**

| 卡 | verdict | 一句话 |
|---|---|---|
| 2.3 Q12 队列上限 | PASS | 预检在分配 task/session/Run/worktree 之前；`queue_full` 无孤儿；position/reason 可查。 |
| 2.3 Q12 排队超时 | PASS | Task/Run → FAILED/`queue_timeout`，run_events、worktree、MCP 配置均清理；消息层收到终态。 |
| 2.3 Q12 失败即停 | PASS（带 E-2） | queued/pending 转 `held` + system notice，完成轮仍 flush；`retry` 状态未被 hold。 |
| 2.4 公开消息过滤 | PASS（带 E-1/E-4） | 群上下文只取公开消息；私信不进 409、不耗预算、不能 mention/派发；私信 user 消息仍 bump epoch。 |
| 2.4 轮次/Task/Run | PASS（带 E-7） | `turn/run_id` 落库并在上下文/返回中可查；回复对象未出现在 list/context 路径。 |
| 回归 | PASS | typecheck 64/0；新 suite 8/8；`d4ca09a` 全套 258/257/1（唯一失败为既有 P0-1 环境项），干净 TEMP 下 258/258/0。 |

本次评审只提交本报告。未 push、未重启引擎、未安装 app.asar、未改 engine.env/token。

---

## 1. 2.3 Q12 队列策略（后端）

### 1.1 队列上限与 `queue_full`

- `createTask()` 在 `randomUUID()`/`ensureSession()`/`_allocateWorkspace()`/`insertTask()` **之前**
  做预检（`src/scheduler.js:67-81`）：`this.queue.length >= maxQueueTasks` 时抛
  `Error` + `code='queue_full'` + `status=429` + `queue_size`/`queue_limit`。
- `_queuePolicy()`（`src/scheduler.js:349`）优先读 `config.maxQueueTasks`/`queueTimeoutMs`，
  环境变量兜底，`0/负数` 视为不限，无法解析回落默认值。默认 `MAX_QUEUED_TASKS=100`、
  `QUEUE_TIMEOUT_MS=10min`（`src/config.js`）。
- 探针 4（临时目录、真实 Scheduler、`maxQueueTasks=1`）：占满队列后第三次 `createTask` 抛
  `queue_full`；随后 `tasks=2 / sessions=2 / runs=2 / executions=2`，`queue.length=1`，
  没有残留 task 行、session、Run、execution，也没有 worktree（预检早于 workspace 分配）。
- 注意：`task_start`/`task_send` 目前用 `asError(error.message)` 返回错误（`src/tools.js:300-301`、`:331-332`），
  MCP 调用方只看到文本，`queue_full`/`status=429`/`queue_size` 结构化字段在这一层丢失，见 **E-3**。

### 1.2 pending 原因与位置

- `statusPayload()` 增加 `queue`（`src/scheduler.js:1453`），仅 PENDING 非空：
  `position`（FIFO 1 起）、`ahead`、`pending_reason`（`max_parallel`/`dsh_parallel`/`session_lease`/`ready`/`not_queued`）、
  `queued_ms`、`timeout_ms`（`_queueInfo`，`src/scheduler.js:365-395`）。
- `task_list` 顶层增加 `pending_reason`/`queue_position`/`blocker`（`src/tools.js:398-428`）；
  非 PENDING 为 null。
- 独立复跑新 suite 用例 2：两个排队任务的 `position=1/2`、`pending_reason=max_parallel`、
  `timeout_ms` 正确；`task_list` 同样可读。dsh 上限、session lease 两种原因只做了读码核对
  （分支顺序：先 `max_parallel`，再 `dsh_parallel`，再 `session_lease`），没有单独场景用例，列入覆盖缺口。

### 1.3 排队超时

- `sweepQueueTimeouts()`（`src/scheduler.js:398-419`）遍历内存队列，`now - created_at >= queueTimeoutMs`
  时 `_expireQueuedTask()`（`:421-470`）：Task → `FAILED` + `blocker=queue_timeout` +
  `process_state=exited_failure`；Run → `FAILED` + `run_events`（`detail.reason=queue_timeout`）；
  写任务日志；按 `run.worktree_path` 删 worktree；`cleanupTaskMcpConfig()`；通知消息层与 wake。
- `_startSweep()`（`:1962-1981`）把队列超时与投递重放放在同一 30s 定时器里，各自 try/catch 隔离；
  生产入口 `server.js:122` 的 `reconcile()` 会启动该定时器。
- 探针 5（真实 git worktree + 预置 MCP 配置目录）复现：超时后 `task=FAILED/queue_timeout`、
  `run=FAILED`、`run_events` 含 `reason=queue_timeout`、worktree 目录被删除、`task-configs/<task>` 被删除。
- 时间起点是 `task.created_at`，只扫描内存 `this.queue`。引擎重启时 `reconcile()` 会把非终态任务
  标失败，因此不存在“DB 里 PENDING 但不在队列”的漏扫（读码核对）。
- 小口径差：来源消息只会被 `_routeFinishedTask` 标成 `status=failed`；FAILED 分支不写
  `conclusion_state=undelivered`（`src/messages.js:1803-1806`），所以文档 §1.3 的“未送达”不是
  Q13 C 的结论标记，见 **E-8**。

### 1.4 失败即停（Q12 B）

- `onTaskFinished()`（`src/messages.js:1705-1729`）先取终态；非 `COMPLETED` 时在 `finally` 里
  `_holdQueuedForFailedTask()`（`:1734-1779`）：该 chat 该 agent 的 `queued`/`pending` 投递改
  `held`、`task_id=null`、`error_kind=held`，写任务日志并发 system notice
  `q12-failstop:<taskId>`；`held` 不在 `listDeliveriesDue`/`processQueuedChatDeliveries` 的可执行集合里。
  随后照常 `processQueuedDeliveries(threadId)` / `processQueuedChatDeliveries(chatId)`，所以完成轮仍会 flush。
- 新 suite 用例 4 有对照组：失败轮 `held` + notice + 不新建任务；完成轮仍投递（`scheduler.calls=1`）。
- **缺口（E-2）**：`_holdQueuedForFailedTask` 只查 `queued`/`pending`，不查 `retry`；而
  `processQueuedChatDeliveries`（`:1653-1668`）和 `listDeliveriesDue`（`src/store.js:2009-2023`）
  都会在 backoff 到期后重放 `retry`。探针 2 复现：一条 `retry` 投递在失败轮结束时到期，
  `onTaskFinished` 直接为它新开了一个 claude 任务（`status=delivered`、`scheduler.calls=1`），
  未被 hold、也没有 notice。`queue_full` 走默认 transient 分类（`src/messages.js:127-134`），
  因此“队列满 → retry → 占位任务失败 → retry 到期自动外发”是可达链路。

---

## 2. 2.4 公开消息过滤 + 轮次建模

### 2.1 schema v15 落地

- `messages` DDL 与 `MESSAGE_COLUMNS` 增加 `visibility`（默认 `'public'`）、`turn`（默认 0）、`run_id`
  （`src/store.js`）；v15 ledger 在 v14 之后追加（`src/store.js:1036-1053`），互不覆盖。
- 探针 3：在当前库上删除三列与 v15 ledger 行，模拟 v14 库后重开；三列自动补回，
  旧行 backfill 为 `visibility='public'/turn=0/run_id=null`，`schemaVersion()` 回到 15；再次重开仍为 15（幂等）。
- 覆盖缺口（E-5）：新 suite 建的是全新库（DDL 已含列），没有一条用例断言
  `schemaVersion() >= 15` 或走 v14→v15 迁移；旧测试放宽到 `>=14` 后也 prove 不了 v15。

### 2.2 群聊上下文只注入公开消息

- `buildChatContext` 默认取 `store.listRecentPublicChatMessages()`（`src/store.js:1614-1623`，
  `WHERE visibility <> 'private'` 在 `LIMIT` 之前），并在 JS 侧再过滤一次
  （`src/context.js:60-63`），两层防御；`options.rows` 也被第二层过滤。
- 探针 1：60 条私信 + 1 条公开消息、`limit=30`，公开消息仍在上下文里，正文无 `secret-`，
  `private_omitted=60` —— “私信把公开历史挤出窗口”不成立。
- `private_omitted` 计数是整 chat 的私信总数（含窗口外），并写进所有 agent 都能看到的上下文本
  （`src/context.js:85`、`:111-116`），见 **E-4**（元数据泄漏/口径）。
- 私信不武装 409：`countUnreadMessages`、`recomputeInboxCounts` 过滤 `visibility='private'`
  （`src/store.js:2717`、`:2652`）；私信不写 inbox/wake 事件（`src/messages.js:1038`），
  不能 mention（`:693-700`）、不能 `act_recipients` 派发（`:742-750`），只写收件人一条 `visible` 投递行（`:933-940`）。
- 私信不耗/不被 epoch 预算阻断：预算检查分支带 `visibility !== 'private'`（`src/messages.js:838`），
  `countChatAgentMessages` 过滤私信（`src/store.js:1650`），`countTaskConclusionMessages` 也过滤私信
  （`:2753`）。新 suite 用例 5/6/7 独立复跑通过。
- **E-1（中）**：私信如果 `from='user'`，仍会走 `epoch += 1`（`src/messages.js:834-838`）。
  探针 6：chat epoch 0→1，原本 queued 的公开派发（`act_recipients=['claude']`）在任务完成时被判
  `epoch mismatch` 永久 `skipped`。即一条私信会静默取消已排队的公开派发，和“私信是侧信道”冲突。

### 2.3 轮次 / 回复对象 / Task / Run

- `turn` 在插入时按 `countChatMessagesInEpoch(chatId, epoch)+1` 计算（`src/messages.js:921`）；
  system notice 也带 turn（`:422`）。`run_id` 用 `getLatestRunForTask(taskId)` 记录（`:924`）。
- `describeContextMessage` 与上下文行暴露 `turn/visibility/task_id/run_id`（`src/context.js:24-45`、
  `:98-105`）；`send_chat_message`/`send_message` 返回值、`list_chat_messages` 行、`chat_get_context`
  的 `messages` 都带 `visibility/turn/task_id/run_id`（`src/chats.js:370-409`、`src/messages.js:328-345`）。
- 新 suite 用例 8 复跑：`turn=1/2`、`run_id`、`task_id` 与上下文文本
  `message_id=... turn=2 task=... run=...` 均一致。
- **E-7（低）**：`list_chat_messages` 的行没有 `reply_to`（只有 `depth/root_message_id/mentions`），
  上下文行/`describeContextMessage` 也没有回复对象；只有 `messages.list` 的 `describeMessage`
  带 `reply_to`（`src/messages.js:338`）。DB 与单条消息对象有，群流/上下文路径看不到。
- 已知边界（文档已写）：私信没有独立读取/投递通道，`list_chat_messages` 仍返回私信内容，仅按
  `visibility` 标注；本卡只保证“不进群上下文”，不是读权限隔离。

---

## 3. 回归（独立 checkout，不采信交付方数字）

| 项 | 命令 / 位置 | 结果 |
|---|---|---|
| 后端 typecheck @ `d4ca09a` | 独立 worktree：`node scripts/check-syntax.mjs` | `checked 64 JavaScript files; 0 failure(s)` |
| 新 suite @ `d4ca09a` | `node --test test/phase2-queue-public.test.js` | `tests 8 / pass 8 / fail 0` |
| 全套 @ `d4ca09a`（harness TEMP） | `npm test`，`TEMP=TMP=<worktree>\.tmp-sandbox` | **258 / 257 / 1**，唯一失败 `security-isolation.test.js:285`（P0-1 环境项） |
| 全套 @ `d4ca09a`（干净 TEMP） | `npm test`，`TEMP=TMP=<worktree>\.tmp-clean` | **258 / 258 / 0** |
| 2.7 suite @ `d4ca09a` | `node --test test/phase2-7-pty.test.js` | `tests 23 / pass 23 / fail 0`（含放宽后的 `>=14` schema 断言） |

- 口径对齐：Muse 给的 `227/226/1` 是 2.7 之前的基线；`257c511`（2.7）+23 例、本卡 +8 例，
  `d4ca09a` 应为 **258** 例：227+23+8=258，与实测一致。
- P0-1 复核：`test/security-isolation.test.js` 在 `be2237b` 与 `d4ca09a` 的 blob 完全相同
  （`d044c31a4d1d3b1d17ac33900eaacaa068af5987`），本卡未改该文件；同一份代码在干净 TEMP 下
  258/258 全绿，确认是 `TEMP` 落在 repoRoot 内的环境项，不是代码回归。
- mutation 反向验证（每条改完即 `git checkout` 还原）：

| mutation | 结果 |
|---|---|
| 队列上限 `>=` 改 `>` | 新 suite 用例 1 变红（`queue_full` 断言）✓ |
| `failed = false`（关掉失败即停） | 用例 4 变红（held/notice 断言）✓ |
| 私信跳过预算的分支去掉 | 用例 7 变红（预算阻断私信）✓ |
| `countUnreadMessages` 去掉私信过滤 | 用例 5 变红（409 闸门）✓ |
| 上下文私信过滤 + 存储窗口过滤同时去掉 | 用例 5 变红（私信正文泄漏）✓ |

  单独去掉 `context.js` 的 JS 过滤（保留 SQL 过滤）仍是绿的：两层过滤是冗余防御，
  行为不变，不算测试缺口；但“LIMIT 前过滤”这一层没有专门用例（见 E-5/覆盖缺口）。

---

## 4. 交付方两点说法的核实

1. **“2.7 的 v14 迁移保留在前，本卡在其后追加 v15”** —— **成立**。
   `src/store.js:1036`（v14 `phase2-delivery-mode`）在 `:1045`（v15）之前；两个迁移各自独立登记，
   探针 3 只删 v15 后重开，v14 的 `chat_deliveries.delivery_mode` 不受影响。
2. **“schema==14 断言放宽为 >=14”** —— **合理，未破坏 2.7 验收**。
   `test/phase2-7-pty.test.js` 只改了这一处断言（另加注释），同时仍然断言
   `chat_deliveries.delivery_mode` 列存在；2.7 suite 23/23 通过，所以 v14 的功能验证仍在。
   放宽本身符合仓库 append-only ledger 约定；副作用是本卡自己的 v15 没有被任何测试钉住（E-5）。

另核实：`d4ca09a` 只含 11 个文件（8 个 `src` + 2 个 `test` + 证据文档），
不含 GUI、`package.json`/lockfile、`engine.env`、app.asar；`git show --check` 无空白错误。

---

## 5. 非阻断 errata

| # | 严重度 | 位置 | 问题 | 建议 |
|---|---|---|---|---|
| **E-1** | 中 | `src/messages.js:834-838`；epoch gate `:1541-1550` | 私信 `from='user'` 仍 `epoch += 1`；探针 6：一条私信把 queued 公开派发判成 `epoch mismatch` 永久 skipped。私信因此会静默取消群派发。 | 仅公开 user 消息 bump epoch（`from==='user' && visibility!=='private'`），turn 相应处理；补一条“私信不动 epoch/不清队列”的用例。 |
| **E-2** | 中低 | `src/messages.js:1734-1740` vs `:1653-1668`、`src/store.js:2016` | 失败即停只 hold `queued`/`pending`，`retry` 不 hold；到期 retry 在失败轮的 `onTaskFinished` 里直接新开任务（探针 2），与“失败排队文本不再自动外发”冲突。 | hold 时把该 agent/chat 的 `retry` 一并转 `held`（清 `next_attempt_at`），或明确文档化“retry 是独立重试、不受失败即停约束”。 |
| **E-3** | 中低 | `src/tools.js:300-301`、`:331-332`；`asError` `:24-27` | `queue_full` 的 `status=429`/`queue_size`/`queue_limit` 只在 scheduler 层存在；`task_start`/`task_send` 用 `asError(message)`，MCP 调用方只拿到文本。证据文档 §1.1 的“HTTP 429 语义、字段”在工具层不成立。 | 改用 `serviceError(error)`（`asProtocolError`）并把 `queue_size/queue_limit` 放进 `details`；补一条工具层用例。 |
| **E-4** | 低 | `src/context.js:85`、`:111-116`；`src/store.js:1625` | `private_omitted` 统计整个 chat 的私信总数（含窗口外），并注入所有 agent 都能看到的群上下文；泄漏私信存在/数量，且 60 条私信时提示“60 条不在上下文”而窗口只有 30 条。 | 只在窗口范围内统计，或只对 owner 暴露；或者直接去掉这条提示、保留 `dropped_older` 语义。 |
| **E-5** | 低 | `test/phase2-queue-public.test.js`；`test/phase2-7-pty.test.js:371-379` | 没有任何用例断言 `schemaVersion() >= 15` 或执行 v14→v15 迁移；新 suite 走全新库 DDL，迁移路径只有本次探针覆盖。同类还有：超时的 worktree/MCP 清理、dsh/session_lease pending 原因、工具层 `queue_full` 都没有用例。 | 在新 suite 加 `assert.ok(store.schemaVersion() >= 15)`；补一条“删 v15 列/ledger 后重开自动补列+backfill”的迁移用例；按需补超时清理断言。 |
| **E-6** | 低 | `src/messages.js:1737-1738` vs `:1654-1667` | `_holdQueuedForFailedTask` 每种状态最多取 200 条，紧接着的 `processQueuedChatDeliveries` 仍会处理剩余 `queued`（每状态 50 条），>200 积压时失败停发只覆盖一部分。 | 分页循环直到该 agent/chat 没有 queued/pending/retry，或先查 count 再分批 hold。 |
| **E-7** | 低 | `src/chats.js:370-409`；`src/context.js:24-45`、`:98-105` | `list_chat_messages` 行与上下文行没有 `reply_to`；只有 `messages.list` 的 `describeMessage` 带。卡面要求“消息带回复对象”，DB/单条消息有，群流/上下文路径看不到。 | 在 list 行与上下文行补 `reply_to`（或说明回复关系只走 `root_message_id/depth`）。 |
| **E-8** | 极低 | `src/messages.js:1803-1806` | 排队超时任务的来源消息只落 `status=failed`；`task.state !== 'COMPLETED'` 分支不写 `conclusion_state`，所以 Q13 C 的“结论未送达”标记仍是 null，文档 §1.3 的“未送达”只是消息状态。 | 要么超时也写 `conclusion_state=undelivered`（与 Q13 C 一致），要么在文档写明 FAILED 任务看 `blocker` 不看 `conclusion`。 |

---

## 6. 结论

- **PASS，0 blocker。** 2.3 的 cap/timeout/reason/position 与 2.4 的公开过滤、私信约束、turn/run 溯源
  均按卡面复现；回归只有既有 P0-1 环境项，干净 TEMP 下全绿。
- E-1、E-2 是同一批“私信/重试与队列状态机的交互”边界，建议下一批优先修；其余为口径、
  覆盖与可观测性问题。
- 本次评审只读：未改产品代码、未 push、未重启引擎、未安装 app.asar、未改 engine.env/token；
  唯一新增文件是本报告。探针脚本与日志留在评审 worktree（未提交），评审结束后删除。

---

## 附录：探针输出

```
PROBE1 public-survives-60-private=true leaked=false private_omitted=60 msgs=1
PROBE2 retry-after-failure status=delivered newTaskStarted=1 calls=["claude"]
PROBE3 v15-cols=true backfill={"visibility":"public","turn":0,"run_id":null} v1=15 v2=15
PROBE4 code=queue_full counts={"tasks":2,"sessions":2,"runs":2,"executions":2} queue=1
PROBE5 expired=["..."] task=FAILED/queue_timeout run=FAILED timeoutEvent=true worktreeGone=true mcpGone=true
PROBE6 epoch=0->1 deliveryEpoch=0 before=queued after=skipped error="epoch mismatch: chat is at epoch 1, delivery carried epoch 0"
```

mutation 输出（节选）：

```
MUTATION B-queue-cap-operator : fail=1 :: 2.3: a full queue rejects a new task with queue_full and no task row
MUTATION C-failure-stop-off : fail=1 :: 2.3: a failed task holds queued deliveries; a completed task still flushes
MUTATION D2-409-counts-private : fail=1 :: 2.4: private messages never enter the group context or arm the 409 gate
MUTATION E-private-budget-skip : fail=1 :: 2.4: a private message neither consumes nor is blocked by the epoch budget
MUTATION A2-public-window-includes-private : fail=0（JS 第二层过滤仍拦截；两层同时去掉后用例 5 变红）
```

---

## 附录 B：复派后的独立复跑（2026-11-29）

Muse 以同一评审请求复派本卡（新 task `af074768-364c-49f9-ab41-7937662f5070`，chat message
`c81e4045`；上一轮 task `249036d7-770e-4f74-a392-e76be2919ed1` 的结论卡疑似被 epoch 预算挡住）。
本轮重新建独立 worktree、重跑全部数字与探针，不复用上一轮输出；全程只读评审，未改产品代码。

| 项 | 位置 / 命令 | 结果 |
|---|---|---|
| 独立 checkout | `git worktree add C:\Claude\agent-workbench-rv2-d4ca09a d4ca09a`（node_modules junction，不入库） | HEAD = `d4ca09a` |
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 64 JavaScript files; 0 failure(s)` |
| 本卡新 suite | `node --test test/phase2-queue-public.test.js` | 8/8 |
| 2.7 suite | `node --test test/phase2-7-pty.test.js` | 23/23（含放宽后的 `>=14`） |
| 全套（TEMP/TMP 落在评审 worktree 内，复现 P0-1） | `npm test` | **258 / 257 / 1**，唯一失败 `security-isolation.test.js:285`（P0-1 环境项） |
| 全套（干净 TEMP） | `npm test` | **258 / 258 / 0** |
| 父提交 `257c511` 全套（同一 TEMP 口径） | `npm test` | **250 / 249 / 1**（同一 P0-1）→ +8 例，0 新增失败 |
| 交付之后到分支 HEAD 的增量 | `git diff --stat d4ca09a..15cee1e` | 只有 docs + `src/pty-fallback.js` + `test/phase2-7-pty.test.js`（2.7 的 PTY 修复），无 2.3/2.4 产品代码 |

独立探针（本轮重写 12 条，真实 Store/Scheduler/MessageService 或临时库；脚本不进入产品提交）：

```text
PROBE1 {"code":"queue_full","status":429,"queue_size":1,"queue_limit":1,"queue_length":1,"tasks":2,"sessions":2,"runs":2,"executions":2}
PROBE2 {"expired":1,"state":"FAILED","blocker":"queue_timeout","run":"FAILED","timeoutEvent":true,"worktreeGone":true,"mcpGone":true,"logs":1}
PROBE3 {"droppedOk":true,"version1":15,"afterHasCols":true,"deliveryModeKept":true,"backfill":{"visibility":"public","turn":0,"run_id":null},"version2":15}
PROBE4 {"beforeEpoch":0,"afterEpoch":1,"privateTurn":1,"deliveryStatus":"skipped","deliveryError":"epoch mismatch: chat is at epoch 1, delivery carried epoch 0","newTasksStarted":0}
PROBE5 {"status":"delivered","task_id":"task-1","newTasksStarted":1,"calls":["claude"]}
PROBE6 {"payloadKeys":null,"isJson":false,"text":"Error: task queue is full (1/1); wait for running tasks to finish or cancel queued tasks","isError":true}
PROBE7 {"listRowKeys":["auth_kind","author","body","created_at","depth","epoch","files","from","kind","latency_ms","legacy_paths","mentions","message_id","model","op_key","principal_id","provider","question","recalled","recalled_at","recalled_by","request_id","root_message_id","run_id","seq","status","summary","task_id","to","token_usage","turn","visibility"],"listHasReplyTo":false,"describeHasReplyTo":true,"contextMentionsReplyTo":false}
PROBE8 {"afterPrivate":0,"afterPublic":1}
PROBE9 {"state":"PENDING","reason":"dsh_parallel","position":1,"timeout_ms":600000,"max_parallel_holds_other_agent":1}
PROBE10 {"deliveryRows":1,"deliveryStatuses":["visible"],"unreadForClaude":0,"visibility":"private","turn":1,"inContext":false}
PROBE11 {"turns":[2,3,4],"contextTurnLines":["1","2","4"],"privateOmitted":1,"epoch":1}
PROBE12 {"deliveryStatus":"held","messageStatusColumn":"queued","aggregateStatus":"held","describeStatus":"queued"}
```

MUTATION 复核（每条改完即 `git checkout -- <file>` 还原；产品树 `git diff --stat` 复核为空）：

```text
MUTATION cap->gt                  : fail=1 :: 2.3: a full queue rejects a new task with queue_full and no task row
MUTATION failstop-off             : fail=1 :: 2.3: a failed task holds queued deliveries; a completed task still flushes
MUTATION private-budget-on        : fail=1 :: 2.4: a private message neither consumes nor is blocked by the epoch budget
MUTATION timeout-blocker-null     : fail=1 :: 2.3: queue timeout settles the task FAILED/queue_timeout and tells the message layer
```

逐项复核结论（重查代码 + 重跑，不引用上一轮数字）：

- **2.3 队列**：cap 预检在 `randomUUID()`/session/Run/worktree 分配之前，`queue_full` 无孤儿
  （PROBE1：只多出 2 个正常任务的 task/session/run/execution）；`PENDING` 的
  `position/ahead/pending_reason/queued_ms/timeout_ms` 可查（新 suite 用例 2、PROBE9 的
  `dsh_parallel`）；超时落 Task/Run `FAILED` + `blocker=queue_timeout` + run_event + worktree/MCP
  清理（PROBE2；新 suite 只覆盖 task/run/log，清理与 run_event 仍只有探针覆盖，见 E-5）；失败即停
  只动该 agent 该 chat 的 `queued/pending`，完成轮仍 flush（新 suite 用例 4，mutation 全红）。
- **2.4 公开消息**：v14 库删除 v15 ledger 与三列后重开自动补列并 backfill `public`/`0`/`null`，
  `delivery_mode` 保留，二次重开仍 15（PROBE3）；群上下文只含公开消息、私信不 409、不耗 epoch
  预算、不能 mention/派发（新 suite 用例 5-7、PROBE10）；私信 `is_final` 不占“每任务一张结论卡”
  旁路（PROBE8）；`turn`/`task`/`run` 在消息对象、`list_chat_messages` 行、上下文文本里均可查
  （新 suite 用例 8、PROBE7）。
- **整合点**：`src/store.js:1036`（v14）在 `:1045`（v15）之前，两个迁移独立登记；`test/phase2-7-pty.test.js`
  只把 `schemaVersion()===14` 改为 `>=14`，仍断言 `chat_deliveries.delivery_mode` 列存在，2.7
  suite 23/23 → **合理，未破坏 2.7 验收**。全仓库只有这一处 v14 版本断言（另有 rea-phase2/3/4/5
  与 refactor-p1 的 `>=11`），没有其他版本断言被顺手放松。
- 交付方两点说法（“v14 保留在前、v15 追加”“`==14` 放宽为 `>=14`”）复跑后均成立；`d4ca09a` 仍只含
  11 个文件，`git show --check` 无空白错误，不含 GUI/`package.json`/lockfile/`engine.env`/app.asar。

复核后 **E-1 至 E-8 仍成立**。新增两条（低，属可观测性/元数据）：

| # | 严重度 | 位置 | 问题 | 建议 |
|---|---|---|---|---|
| **E-9** | 低 | `src/messages.js:1734-1758` | hold 只改 delivery 行，未刷新 message 级 status：PROBE12 中 delivery=`held`、`aggregateMessageStatus`=`held`，但 `messages.status` 列与 `describeMessage().status` 仍是 `queued`；`list_chat_messages` 用该列，GUI 会把已暂停文本显示成排队中。 | hold 后调用 `_applyMessageStatus(delivery.message_id)`（或批量 hold 后统一刷新）。 |
| **E-10** | 低 | `src/messages.js:921`；`src/store.js:1634` | `turn` 用 `countChatMessagesInEpoch`（含 private 行）计算；同一 epoch 内 private agent 消息会占号，公开上下文出现跳号：PROBE11 为 turns `[2,3,4]`、上下文行 `1,2,4`，缺口数量即私信数量（与 E-4 的 `private_omitted` 叠加）。 | 公开上下文的 turn 只按公开行计，或明确文档化“turn 是 epoch 内全部消息序号”。 |

E-2 复核：`queue_full` 默认按 transient 分类（`src/messages.js:126-133`）→ `retry` → 失败轮结束时
retry 到期，在 `processQueuedChatDeliveries` 里直接新开任务（PROBE5）。这是“失败即停”最近的一条
边界，但 retry 是独立在途投递、不是失败轮后面的排队文本，且卡面验收用例通过，故维持非阻断，
建议与 E-1 一起下一批优先修。

结论不变：**PASS，0 blocker，10 条非阻断 errata（E-1..E-10）。** 本轮未改产品代码、未 push、
未重启引擎、未安装 app.asar、未改 `engine.env`/token；唯一提交改动是本报告。评审 worktree 与
探针目录在结束后删除。