# Phase 2.5 回执语义收敛（强语义，Q15=B）— 交付与证据

> 日期：2026-11-29
> 分支：`gui/group-chat-upgrade`（本地，未 push）
> 派发：Muse 群聊 seq 181，task `7cf72934-3934-4e0a-8d60-c59aa099eae0`
> 卡面：2.5 后端（强语义回执）+ 顺手修 2.3/2.4 的 E-1/E-2
> 基线：HEAD `bdc7c71`（Phase 2 第二批全部完成并交叉评审 PASS）
> 实施：Claude（后端）；前端四态展示由 dsh 下一批做

---

## 0. 结论

**PASS（待 dsh 交叉评审）。**

- 强语义：`delivered` 只由接收方执行器 ACK 产生；创建 task / Run / worktree 不再算送达。
- 四态分开：`queued → delivered → read → replied`，每条投递有 `receipt_state`，消息有聚合
  `receipt_state` 与按接收方的 `receipts`；`chat_status.receipts` 按 agent 汇总。
- 协议 + 执行器配合：调度器在 `executor.start()` 返回存活进程后调用
  `MessageService.onTaskStarted()` 写 `acked_at/ack_source='executor'`；PTY 兜底写入成功记
  `ack_source='pty'`（传输层 ACK，不冒充已读）。
- 兜底不丢：任务在 ACK 前失败/取消 → 投递落 `failed` + `error_kind='not_acknowledged'`，
  不会永远停在 `dispatched`。
- E-1 已修：只有**公开** user 消息 bump epoch；私信不再让已排队公开派发被
  `epoch mismatch` 永久跳过。
- E-2 已修：失败即停把同 agent/chat 的 `retry` 一并转 `held` 并清 `next_attempt_at`；
  顺手覆盖 E-6（分页 hold）与 E-9（hold 后刷新消息级状态）。
- 回归：后端 typecheck 65 文件 0 错；新 suite 6/6；全树 271/270/1，唯一失败为既有 P0-1
  环境项，无新增失败。

未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token。只改本地分支。

---

## 1. 卡面验收对照

| 验收项 | 落点 | 证据 |
|---|---|---|
| 无接收方确认不显示 `delivered` | `src/messages.js` `attemptChatDelivery()` 结构化成功写 `dispatched`/`receipt_state='queued'`；`onTaskStarted()` 才升级 | 新 suite 用例 2（创建任务后仍 queued；ACK 后 delivered）；`describeMessage().deliveries[].status` 在 ACK 前为 `dispatched` |
| 协议与执行器配合完成 ACK | `src/scheduler.js` `_launch()` 在 `executor.start()` 成功后调 `messages.onTaskStarted(task.id, {pid, runId, originMessageId, agent})` | 新 suite 用例 6：真实 Scheduler + fake executor，`send()` 返回时投递已 `delivered`、`ack_source='executor'` |
| 四态 `queued/delivered/read/replied` 分开显示 | `src/receipts.js` `deriveReceiptState`/`aggregateReceiptState`；`describeMessage`、`list_chat_messages` 行、`chat_get_context`、`chat_status.receipts` | 新 suite 用例 2/3；`receipt_state` 与按接收方 `receipts`（`acked_at/read_at/replied_at`）可查 |
| 语义写进产品文案 | `README.md` MCP tools；`docs/CHAT_BACKEND.md` 消息渲染映射；`send_chat_message`/`list_chat_messages`/`chat_status` 工具描述 | 三处文案明确“创建 task 不是送达；delivered 需执行器 ACK” |
| schema 可迁移 | `src/store.js` v16 `phase2-delivery-receipts`（`receipt_state/acked_at/ack_source/read_at/replied_at`） | 新 suite 用例 1：删列+v16 ledger 后重开自动补列；旧 `delivered` 行回填 `ack_source='legacy-unverified'` |

### 1.1 状态机

```text
发送/入队        pending|queued|retry
结构化建 task      dispatched        receipt=queued   （不是送达）
executor.start()  delivered         receipt=delivered  acked_at/ack_source=executor
PTY 写入成功       delivered         receipt=delivered  ack_source=pty（传输层）
显式读取            delivered         receipt=read       read_at，未 ACK 时读取本身补 ACK
回复/结论           delivered         receipt=replied    replied_at（并补 read_at）
ACK 前任务失败       failed            error_kind=not_acknowledged（不冒充四态）
Q12 失败即停        held              receipt 保持 queued；消息级 status=held
```

消息级聚合取“最落后接收方”的进度，避免一个 agent 已 ACK 就把双人派发显示成 delivered；
全部 action 投递都失败时聚合为 `failed/held/skipped`。`visible`（观察者）行不计入聚合。

---

## 2. 代码改动

| 文件 | 内容 |
|---|---|
| `src/receipts.js`（新） | 四态推导与消息级聚合；失败态不被伪装成四态 |
| `src/store.js` | v16 迁移；`chat_deliveries` 增 5 列；`insertDelivery/updateDelivery` 支持 receipt；`listDeliveriesForAgent`、`receiptRows`；`listActionDeliveries` 支持 agent 过滤（E-2 分页） |
| `src/messages.js` | `onTaskStarted/acknowledgeTaskDelivery`；`markDeliveryReplied`；`markReadReceiptsForMessages/UpTo`；`receiptsForMessage/aggregateMessageReceipt/receiptSummary`；结构化成功改 `dispatched`；ACK 前失败清扫；E-1 epoch 条件；E-2 hold retry + 分页 + 消息状态刷新；回复标记 replied |
| `src/scheduler.js` | `_launch()` 在 executor 启动成功后发 ACK；传 `originMessageId/agent`（launch 在 `createTask()` 内同步发生，投递行此时尚未写 task_id） |
| `src/tools.js` | `list_chat_messages` 行附 `receipt_state/receipts` 并按实际返回消息推进 read 回执；`chat_get_context` 同理；`chat_mark_read` 推进 read；`chat_status.receipts`；工具文案 |
| `README.md` / `docs/CHAT_BACKEND.md` | 强语义与四态产品文案 |
| `test/phase2-5-receipts.test.js`（新） | 6 条用例 |
| `test/messages.test.js`、`test/phase2-queue-public.test.js`、`test/phase2-7-pty.test.js` | 适配强语义：结构化建 task 后先 `dispatched`，ACK 后 `delivered` |

### 2.1 关键实现说明：ACK 与 createTask 的同步时序

`Scheduler.createTask()` 会同步 `pump()→launch()→executor.start()`，因此 ACK 在
`attemptChatDelivery()` 拿到 `created.task_id` **之前**发生。处理方式：

1. 调度器把 `originMessageId + agent` 传给 `onTaskStarted()`，消息层用
   `(message_id, agent)` 精确找到投递行并写 ACK + `task_id`；
2. `attemptChatDelivery()` 在 `createTask()` 返回后先读当前行；若已 ACK，只补
   `task_id/delivery_mode`，**不**把状态降回 `dispatched`。

这条时序由新 suite 用例 6（真实 Scheduler）覆盖。

---

## 3. E-1 / E-2

### E-1（2.4 私信仍 bump epoch）

- 位置：`src/messages.js` epoch 分支。
- 修复：`from === 'user' && visibility !== 'private'` 才 `epoch += 1` / `bumpEpoch`。
- 用例：`2.5 E-1: a private user message neither bumps the epoch nor kills queued dispatches`
  — 私信后 epoch 保持 0、排队公开派发仍 `queued`；占用轮结束后转 `dispatched` 并真实起 task，
  不再是 `epoch mismatch` 的 `skipped`。

### E-2（失败即停不含 retry）

- 位置：`_holdQueuedForFailedTask()`。
- 修复：`queued/pending/retry` 三类都 hold；清 `next_attempt_at`；分页直到清空（E-6）；
  hold 后调用 `_applyMessageStatus()` 刷新消息级状态（E-9）。
- 用例：`2.5 E-2: failure-stop holds an in-flight retry instead of auto-sending it`
  — `queue_full → retry → 失败轮` 后该行变 `held`、`next_attempt_at=null`、不再新开 task。

---

## 4. 已知边界（不阻断）

- 回执是**接收方确认**，不是“模型已理解”。`delivered` 证明执行器接受并启动了任务；
  `read` 只由显式读取面（`list_chat_messages`/`chat_get_context`/`chat_mark_read`）推进。
  自动派发的 prompt 注入不冒充 read。
- PTY 兜底只有传输层确认（写入成功），记 `ack_source='pty'`，不推进 read。
- 历史 `delivered` 行在 v16 回填为 `delivered` + `ack_source='legacy-unverified'`：
  旧数据没有 ACK 字段，显式标注来源而不是假装强确认。
- 前端四态展示（颜色/文案/时间线）不在本卡；本卡提供后端协议与字段。
- 生产引擎（2026-11-25 启动）仍运行旧 schema/旧代码；本卡未重启引擎、未安装 app.asar，
  线上库升级在下次受控重启时发生（已知现状，非本卡验收）。

---

## 5. 回归证据

执行目录：`C:\Claude\agent-workbench`（共享 worktree；dsh 的未提交 GUI/2.3 改动同时在树中，
未进入本卡提交）。

| 项 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| 2.5 新 suite | `node --test test/phase2-5-receipts.test.js` | **6 / 6 pass** |
| 全树 | `node --test "test/*.test.js"` | **271 tests / 270 pass / 1 fail** |
| 唯一失败 | `test/security-isolation.test.js:285/292` | 既有 P0-1 环境项（TEMP 指向 repo 内 / 根目录 `workbench.env` 可读），非本卡回归 |
| 全树基线对照 | 派发基线 261 tests | +6（本卡新 suite）+4（dsh 未提交 2.3 GUI suite，未入本卡提交）= 271；0 新增失败 |

说明：P0-1 在换到 repo 外 TEMP 后仍因根目录存在 `workbench.env` 失败；该文件与 TEMP 设置
均为本机环境项，本卡未触碰。其余所有测试（含 2.7 PTY 23 例、2.3/2.4 8 例、2.1/2.2 5 例）
全绿。

### 5.1 提交快照的独立复核（干净 worktree）

为避免共享树里 dsh 的未提交 GUI/2.3 改动影响判断，用独立 worktree checkout 本卡最终代码
提交 `5acdb48`（`0e3c201` 功能提交 + `96fd1da` 证据 + `5acdb48` 清理；`node_modules` 用
junction 指向主仓库，不入库）：

| 项 | 命令 | 结果 |
|---|---|---|
| 独立 checkout | `git worktree add C:\Claude\agent-workbench-rv-p25b 5acdb48` | HEAD `5acdb48` |
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| 2.5 新 suite | `node --test test/phase2-5-receipts.test.js` | **6 / 6 pass** |
| 全树（TEMP/TMP 指向 repo 外） | `node --test "test/*.test.js"` | **267 / 267 / 0** |

干净 worktree 没有根目录 `workbench.env`，TEMP 也在 repo 外，因此既有 P0-1 环境项同样通过；
267 = 基线 261 + 本卡 6。这证明提交快照本身无回归，共享树里的 271/270/1 只是叠加了
dsh 未提交的 4 条 2.3 GUI 测试与 P0-1 环境项。复核后 worktree 已删除。

---

## 6. 提交范围

本卡只提交：`src/receipts.js`、`src/store.js`、`src/messages.js`、
`src/scheduler.js`（仅本卡 ACK hunk；共享树中 dsh 的 2.6 errata hunk 不纳入）、
`src/tools.js`、`README.md`、`docs/CHAT_BACKEND.md`、`test/phase2-5-receipts.test.js`、
`test/messages.test.js`、`test/phase2-queue-public.test.js`、`test/phase2-7-pty.test.js`、
本证据文档。

不包含：`gui/`、`src/config.js`、`src/chats.js`、`test/phase2-3-gui-queue.test.js`
（dsh 的未提交工作）、`package.json`/lockfile、`engine.env`/token、app.asar。

未 push；未重启引擎；未安装 app.asar。

---

## 7. 复派复核（2026-11-29，task `49f12f34-b16f-46c2-9ec7-ea0677f88b56`）

Muse 以新 task id 复派同一张卡（原实施 task `7cf72934-…`）。复核时本地 HEAD 已前进到
`9f18a90`（dsh 的 2.3 前端 + 2.6 E-1/E-2 提交叠在本卡 `5acdb48` 之上；复核期间 dsh 把
`133f304` amend 成 `9f18a90`），因此按当前树重跑，确认本卡代码未被后续提交破坏：

| 项 | 命令 | 结果 |
|---|---|---|
| 本卡产品文件工作区差异 | `git diff -- src/... test/...` | 无（全部已提交） |
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| 2.5 新 suite | `node --test test/phase2-5-receipts.test.js` | **6 / 6 pass** |
| 全树（TEMP/TMP 指向 repo 外） | `node --test "test/*.test.js"` | **271 / 270 / 1** |
| 唯一失败 | `test/security-isolation.test.js:292` | 既有 P0-1 环境项（根目录 `workbench.env` 可读），非本卡回归 |

271 = 原派发基线 261 + 本卡 6 + dsh 已提交的 2.3 GUI suite 4；失败项与复核前共享树记录
完全一致（同一 P0-1 环境断言），无新增失败。系统 `TEMP` 已指向 repo 外，仅剩根目录
`workbench.env` 这一环境文件触发 P0-1。代码与证据无需改动，本次仅追加本节复核记录。