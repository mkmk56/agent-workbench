# Phase 2 第三批（2.5 强语义回执 + 2.3/2.4 E-1/E-2）交叉评审报告

> 派发：Muse 群聊 seq 183（2026-11-28 18:59Z），task `144261c1-1cdb-448c-b3a9-5be86d8f0ec3`
> 复派复核：2026-11-29，task `5749f689-db7f-44f7-880a-ca005c5e15fd`（同一评审对象；首轮结论未送达群聊，
> 本轮在新干净 worktree @`5acdb48` 重跑全部证据后结论不变，见 §11）
> 评审对象：`0e3c201`（2.5 强语义回执后端 + E-1/E-2）+ `96fd1da` / `aa79913`（证据文档）
> + `5acdb48`（fix：回执里程碑不写 delivery_attempts、E-1 注释）
> 父提交：`bdc7c71`（Phase 2 第二批全部交叉评审 PASS）
> 评审时本地 HEAD：`d1ac356`（`9f18a90` 是 dsh 的 2.3 前端 + 2.6 E-1/E-2，`d1ac356` 是复派复核文档；
> 两个提交都不在评审对象内，也未改动 2.5 的 `src/messages.js`、`src/store.js`、`src/tools.js`、`src/receipts.js`）
> 方式：独立 `git worktree` checkout `5acdb48`（`C:\Claude\agent-workbench-rv-p25`，
> `node_modules` 用 junction 指向主仓库、不入库）；另外跑了 10 组临时探针场景（6 个临时脚本，不进入任何提交），
> 覆盖同步失败、排队超时、取消、读路径、双接收方聚合、tool 层返回
> 日期：2026-11-29 · 评审：dsh · 只读评审，未改产品代码
> 本会话没有 `send_chat_message` 工具，也没有任务 summary 工具；完整 verdict 以本报告为准。

---

## 0. 总 verdict

**PASS。0 个 blocker，2 条高优先 errata（E-1、E-2，下一批必须修）+ 8 条低优先 errata / nit。**

| 卡面要点 | verdict | 一句话 |
|---|---|---|
| 强语义：创建 task 不再算送达 | PASS | 结构化成功只落 `dispatched`/receipt `queued`，`onTaskStarted()` 才写 `delivered` + `ack_source='executor'`。 |
| 四态 queued→delivered→read→replied | PASS | `deriveReceiptState`/`aggregateReceiptState` 落地；消息级取最落后接收方；tool 层每行带 `receipt_state`/`receipts`。 |
| read 只由显式读取面推进 | PASS（带 E-1） | 只有 `list_chat_messages`/`chat_get_context`/`chat_mark_read` 推进；但读一条仍 `queued` 的投递会把它改成 `delivered` 并**丢掉排队派发**（E-1）。 |
| replied 由 reply_to / 任务结论推进 | PASS | `send()` 回复路径与 `_routeFinishedTask` 两条都写 `replied_at`。 |
| ACK 前失败/取消落 failed | PASS（带 E-2） | 排队超时、取消都收敛到 `failed`；但 `executor.start()` **同步抛错**时投递会永久卡在 `dispatched`（E-2）。 |
| schema v16 | PASS | 5 列落地、迁移可重入、旧 `delivered` 行回填 `ack_source='legacy-unverified'`。 |
| E-1 / E-2 修复 | PASS | 只有公开 user 消息 bump epoch；失败即停把 `retry` 一起 hold、清 backoff、分页、刷新消息态。 |
| 回归 | PASS | 干净 checkout：typecheck 65/0，新 suite 6/6，全树 267/267/0；共享树 HEAD 271/270/1（唯一失败为既有 P0-1）。 |
| 提交范围 | PASS | `0e3c201` 只含 2.5 文件；未混入 dsh 的 GUI/2.3/2.6 hunk；`scheduler.js` 只有 ACK 一段。 |

一句话结论：**2.5 的强语义协议本身成立、可交付**；两条高优先 errata 都是“失败/边界路径上的静默错误状态”，
建议与前端四态展示同批修掉（E-1 若按“排队派发零静默丢失”的口径，可升级为 blocker——见 §9）。

本次评审只提交本报告。未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token。

---

## 1. 强语义：创建 task 不是送达

### 1.1 落点

- `attemptChatDelivery()`（`src/messages.js:1716`）在 `scheduler.createTask()` 返回后先读投递行：
  - 若已被 ACK（`acked_at` 或 receipt 已是 delivered/read/replied），只补 `task_id`/`delivery_mode`，不降级；
  - 否则写 `status='dispatched'`、`receipt_state='queued'`，返回 `{status:'dispatched'}`（`:1796-1830`）。
- `Scheduler._launch()` 在 `executor.start()` 返回后才调 `messages.onTaskStarted(task.id, {source:'executor', originMessageId, agent})`
  （`src/scheduler.js:705-722`）。`onTaskStarted()`（`src/messages.js:1449`）把 `dispatched/pending/queued/retry`
  推进到 `status='delivered'`、`receipt_state='delivered'`、`acked_at/ack_source='executor'`，并清理 error/backoff。
- 幂等：已 `acked_at` 的行直接跳过（`:1470`）；重复 ACK 不重写时间戳（新 suite 用例 2 覆盖）。

### 1.2 createTask 同步 launch 的时序

`createTask()` 在 `queue.push(id)` 后同步 `pump()→_launch()→executor.start()`（`src/scheduler.js:242-243`、`555`、`564`），
所以 ACK 发生在 `attemptChatDelivery()` 拿到 `task_id` 之前。`onTaskStarted()` 用
`getTaskThread(taskId).origin_message_id + agent` 精确定位投递行（`:1459-1470`），`attemptChatDelivery()` 随后只补
`task_id`。我用真实 `Scheduler` + fake executor 复跑：`send()` 返回时投递已是 `delivered`、`ack_source='executor'`、
`task_id` 已补——与证据文档 §2.1 一致。

### 1.3 PTY

`_tryPtyFallback()` 成功写入后写 `status='delivered'`、`receipt_state='delivered'`、`acked_at`、`ack_source='pty'`，
**不写 read_at**（`src/messages.js:1696-1704`）。读码确认：PTY 的 ACK 是传输层，不冒充已读，符合卡面。

### 1.4 正常路径复现

探针（真实 Scheduler，fake executor 返回 pid）：
```
send() 后: status=delivered  receipt=delivered  ack_source=executor
```
`describeMessage().deliveries[]` 同时给出 `status/receipt_state/acked_at/ack_source/read_at/replied_at`（`src/messages.js:382-408`）。

---

## 2. 四态（queued / delivered / read / replied）

- `src/receipts.js`（新，58 行）：`RECEIPT_STATES`、`deriveReceiptState`（replied > read > delivered > visible > 失败词 > queued）、
  `aggregateReceiptState`（取最落后接收方；全部失败时聚合为 failed/held/skipped；`visible` 行不计入）。
- 消息级：`describeMessage` 在 `deliveries` 之外也返回 `receipt_state`（`:404-410`）。
- `list_chat_messages` / `chat_get_context` 每行注入 `receipt_state` + 按接收方 `receipts`
  （`src/tools.js:735-741`、`906-910`）；`chat_status.receipts` 按 agent 汇总四态（`:712`，`messages.receiptSummary`）。
- tool 层实测（探针 S8，真实 tool handler + authClaude/authMaster）：
  ```json
  {"list": {"receipt_state":"delivered",
            "receipt":{"agent":"claude","state":"delivered","status":"delivered",
                       "acked_at":"…","ack_source":"executor","read_at":null,"replied_at":null}}}
  {"chat_status.receipts": {"claude":{"read":1}}}
  ```
  即：卡面要求的五个字段在**逐消息**返回里齐全；`chat_status` 只有按状态的计数（见 E-5）。

---

## 3. read / replied 是否只由显式读取面推进

- read：`markReadReceiptsForMessages` / `markReadReceiptsUpTo`（`src/messages.js:1557/1572`）的调用点只有
  `src/tools.js` 的三处读取面（`:766`、`:829`、`:926`）。`grep` 全树确认没有第二条调用链；
  派发 prompt 注入走的是 `buildChatContext()`（`src/messages.js:1782`），**不**推进 read 回执。
  探针 S4 复现：派发完成后 inbox cursor 已被 R5 推进，但 `read_at=null`、receipt 仍 `delivered`——与文档一致。
- replied：`send()` 的 `reply_to` 路径（`:1070-1074`）与 `_routeFinishedTask()`（`:2081`、`:2110`）写 `replied_at`，
  并补 `read_at`；`markDeliveryReplied()`（`:1505`）在无 ACK 时以 `ack_source='reply'` 补 ACK。新 suite 用例 3 覆盖。
- **但是**：读一条尚未派发的 `queued` 投递会把 transport `status` 改成 `delivered`，从而让该投递**离开排队派发集合**。
  这是本卡新引入的行为副作用，见 **E-1**。

---

## 4. ACK 前失败 / 取消

| 场景 | 结果 | 证据 |
|---|---|---|
| 建 task 后、启动前排队超时 | Task/Run FAILED；投递 `failed/not_acknowledged`；消息 `failed` | 探针 S5（真实 Scheduler，`queueTimeoutMs=30`） |
| PENDING 任务被 cancel | 投递 `failed/error_kind='cancelled'`（既有 R3 `_failTaskDeliveries`，`src/scheduler.js:1316`）；消息 `failed` | 探针 S6 |
| ACK 后任务失败 | 投递保持 `delivered`（ACK 不被回滚） | 探针 S2 |
| `executor.start()` **同步抛错** | 投递永久停在 `dispatched/queued`，Q12 的 `held` 被覆盖，消息状态从 `failed` 被改回 `queued` | 探针 S1，见 **E-2** |

`_failUnacknowledgedDeliveries()`（`:1972`）逻辑本身正确（跳过 visible/已 ACK/已是终态的行，写 `failed + not_acknowledged`），
问题在调用时机：它在 `finish()` 内执行时投递行还没带上 `task_id`，`deliveriesForTask()` 查不到。

---

## 5. schema v16

- `src/store.js:440-445` 建表列 + `_migrate(16, 'phase2-delivery-receipts', …)`（`:1068-1085`）：
  前向加 5 列，反向 drop；旧 `status='delivered' AND receipt_state='queued'` 的行回填
  `receipt_state='delivered'`、`acked_at=COALESCE(acked_at, updated_at)`、`ack_source='legacy-unverified'`。
- 迁移可重入：`_addColumnIfMissing` 幂等，`schema_version` 记录 16；新 suite 用例 1 真删列 + 删 ledger 后重开，断言
  `schemaVersion()=16`、`ack_source='legacy-unverified'`。我在干净 worktree 复跑该 suite：6/6 通过。
- 历史断言：`rea-phase2/3/4/5`、`refactor-p1` 用 `>= 11`，`phase2-7` 用 `>= 14`，本次未被破坏。
  只有新 suite 第 84 行用精确 `=== 16`（E-7，未来 v17 会误报）。

---

## 6. E-1 / E-2 修复

### E-1（私信 user 消息仍 bump epoch）

- `src/messages.js:849`：`if (from === 'user' && visibility !== 'private')` 才 `epoch += 1`/`bumpEpoch`；
  私信沿用当前 epoch，不再让已排队公开派发被判 `epoch mismatch` 永久 `skipped`。
- 新 suite 用例 4 复现：私信后 `epoch` 仍 0、排队投递仍 `queued`；占用轮结束后转 `dispatched` 并真实起 task。

### E-2（失败即停不含 retry）

- `_holdQueuedForFailedTask()`（`:2004-2041`）：`queued/pending/retry` 三类都 hold，清 `next_attempt_at`；
  按状态桶分页（每页 500、最多 20 页），每行 hold 后 `_applyMessageStatus()`；`listActionDeliveries` 新增 `agent` 过滤
  （`src/store.js:2974`）。
- 新 suite 用例 5 复现：`queue_full → retry → 失败轮` 后该行 `held`、`next_attempt_at=null`、不再新开 task，
  并产生 `q12-failstop` system notice。
- 完成轮仍 flush：`onTaskFinished()` 的 `finally` 在 hold 之后照常 `processQueuedDeliveries/processQueuedChatDeliveries`
  （`:1967-1968`），新 suite 用例 5 的对照组覆盖。

---

## 7. 回归证据（独立 checkout）

独立 worktree `C:\Claude\agent-workbench-rv-p25` @ `5acdb48`（detached），`node_modules` 为 junction，不入库；
`TEMP/TMP` 指向 `C:\Claude\tmp-rv-p25`（repo 外）。

| 项 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| 2.5 新 suite | `node --test test/phase2-5-receipts.test.js` | **6 / 6 pass** |
| 全树 | `node --test "test/*.test.js"` | **267 tests / 267 pass / 0 fail**（20.9s） |
| 共享树 HEAD `d1ac356` 对照 | 同上 | **271 / 270 / 1**；唯一失败 `test/security-isolation.test.js:292`（既有 P0-1：根目录 `workbench.env` 可读） |

数据核对：派发基线 261 + 本卡 6 = 267（干净 worktree 无根目录 `workbench.env`，P0-1 也通过）；
共享树 271 = 267 + dsh 已提交的 2.3 GUI suite 4（`9f18a90`），失败项与复核前记录完全一致，无新增失败。
与证据文档 §5/§7 的数字一致。

---

## 8. 提交范围与共享树核实

- `0e3c201` 的 12 个文件：`README.md`、`docs/CHAT_BACKEND.md`、证据文档、`src/{messages,receipts,scheduler,store,tools}.js`、
  `test/{messages,phase2-5-receipts,phase2-7-pty,phase2-queue-public}.test.js`。
- `git diff --stat bdc7c71 0e3c201 -- src/config.js src/chats.js gui test/phase2-3-gui-queue.test.js` **为空**：
  dsh 的 GUI/2.3 未混入。
- `scheduler.js` 在该提交只有 `_launch()` 里的一段 ACK hunk；`_providerFor()` 仍是旧值
  `this.config.dshProvider || 'deepseek'`——2.6 的 E-1/E-2 修复确实不在本提交，后来落在 `9f18a90`。
- `96fd1da`、`aa79913` 只改证据文档；`5acdb48` 只改 `src/messages.js`、`src/store.js`（把 receipt 里程碑移出
  `delivery_attempts` 的 changed 判定，并补 E-1 注释）。
- 评审时共享树 tracked 文件干净（`git status --porcelain -uno` 为空）；56 个未跟踪文件均为既有文档/证据，与本卡无关。

---

## 9. errata 清单

### E-1（高优先，**必须下一批修**）读一条仍排队的投递会丢掉这次派发

- 复现（探针 S9，真实 Scheduler + 真实 tool handler）：
  1. claude 已有一个运行中的 task；
  2. muse 再派发一条（`act_recipients=['claude']`）→ 投递 `status=queued`、`receipt=queued`（正确，等占用轮结束）；
  3. claude 调 `list_chat_messages`（真实场景：它被 409 `new_messages` 要求先拉消息）→ 该投递被写成
     `status=delivered`、`receipt=read`、`ack_source='read-tool'`；
  4. 占用轮结束后 `processQueuedChatDeliveries()` 不再看到它（只扫 `queued/pending/retry`），
     `task_id=null`、`executor.start()` 次数保持 1——**这条派发永远不会起 task**。
- 根因：`_advanceDeliveryRead()` 对 `dispatched/pending/queued/retry` 一律改写 `status='delivered'`
  （`src/messages.js:1544-1549`），而 Q12 队列靠 transport status 识别待派发行（`processQueuedChatDeliveries`、`listDeliveriesDue`）。
- 影响：Q12“打满后新任务 pending、完成后自动 flush”的承诺在被读一次后失效；消息显示 `delivered/read` 但没有任何执行器接手。
- 这是 2.5 引入的回归（父提交 `bdc7c71` 的读取面只推进 cursor，不改投递状态）。
- 修复提示：不能只删掉 `patch.status='delivered'`——`acked_at` 会让 `attemptChatDelivery()` 的 `ackedAtLaunch`
  命中而不再写 `dispatched`（`:1799-1800`），`onTaskStarted()` 又会因 `acked_at` 跳过该行。建议：
  未派发的行（`queued/pending/retry`）读取时只记录 `read_at`，不写 `acked_at`、不改 transport status；
  `onTaskStarted()` 的 receipt 只升级不降级；并补一条“占用中读消息后仍会 flush”的回归用例。

### E-2（高优先，**必须下一批修**）`executor.start()` 同步抛错 → 投递永久卡在 `dispatched`

- 真实触发：`src/executors/claude.js:108`、`src/executors/dsh.js:233`——可执行文件找不到时 `start()` **同步 throw**。
- 复现（探针 S1，对 `updateDelivery` 打点）：
  ```
  pending/queued --(Q12 失败即停)--> held/queued
  held/queued    --(attemptChatDelivery 覆盖)--> dispatched/queued   task_id=<FAILED 的 task>
  最终: task=FAILED/blocker=tooling, delivery=dispatched/queued, error_kind=null, message=queued
  可被 listDeliveriesDue 捞到? 否（due=0）
  ```
- 机理：`finish()` 在 `createTask()` 内同步执行 `onTaskFinished()` 时，投递行还没 stamp `task_id`，
  `_failUnacknowledgedDeliveries()` 查不到；`_holdQueuedForFailedTask()` 先把行 hold 成 `held`，
  随后 `attemptChatDelivery()` 从 `createTask()` 返回，看到“未 ACK”就把 `held` 覆盖回 `dispatched`。
  `dispatched` 不在 `listDeliveriesDue`（`src/store.js:2067-2081`）里，后续 sweep 永远救不回来。
- 影响：直接违反评审点 2 的“ACK 前任务失败不卡在 dispatched”。消息永久显示 `queued`，没有 `not_acknowledged`
  失败态、不进 dead-letter、也不会触发 2.7 的 PTY 兜底（PTY 只在 `createTask` 抛错并 dead-letter 后触发）。
  环境里 CLI 缺失/PATH 配错时，每条派发都会静默卡住。
- 修复提示：`createTask()` 返回后重新读 task 状态，若已终态且投递未 ACK → `failed + not_acknowledged`；
  或把 `task_id` stamp + 失败清扫挪到 pump 之后；至少不要把 `held/failed` 覆盖回 `dispatched`。

### E-3（低）ACK 不校验 pid/存活

`_launch()` 不检查 `started.pid` 就 ACK；`start()` 返回后子进程异步失败（探针 S7：`ctx.exit` 带 error）时投递已是
`delivered`、task 却是 FAILED。文档写的是“返回存活进程后”，建议要么校验 pid，要么把这条边界写进文档（当前至少
不会把 ACK 回滚，属可接受边界）。

### E-4（低）消息 `status` 与 receipt 可能背离

`_routeFinishedTask()` 对失败 task 直接把 origin 消息写成 `status='failed'`（`src/messages.js:2088`），
即使该投递已 ACK（receipt=`delivered`）。`list_chat_messages` 行会出现 `status=failed + receipt_state=delivered`。
四态前端上线前需要定一条优先级规则（建议 receipt 显示投递事实，message status 显示结论事实，UI 分两处展示）。

### E-5（低）`chat_status.receipts` 只有计数

卡面写的是各返回“都带 `receipt_state/acked_at/ack_source/read_at/replied_at`”。逐消息的 `list_chat_messages`/
`chat_get_context`/`describeMessage` 都带；`chat_status.receipts` 只有 `{agent:{state:count}}`，无时间戳/来源。
证据文档也这么写，属口径差异，建议在文档点明“需要逐条时间戳走 list_chat_messages”。

### E-6（低）`markReadReceiptsUpTo` 无分页

`listDeliveriesForAgent(..., limit: 2000)`（`src/messages.js:1572-1580`）超过 2000 条时老投递不会被推进 read
（与上一批 E-6 同类）。另：`includeVisible: true` 会给观察者行也写 `acked_at/receipt_state='read'`，
聚合会过滤 visible，但单看该行会出现“visible + read”（E-6b）。

### E-7（nit）精确 schema 断言

`test/phase2-5-receipts.test.js:84` 用 `assert.equal(store.schemaVersion(), 16)`；v17 落地时会误报。
同一测试第 51 行已是 `>= 16`，建议统一。

### E-8（nit）`receiptRows` 的 GROUP BY

`src/store.js:3027-3037` 按 `acked_at IS NOT NULL` 等表达式分组，却 SELECT 原始 `acked_at/read_at/replied_at`；
同一组内具体值由 SQLite 任选。只用于判断“有没有”，当前无害，但建议 SELECT 布尔表达式本身。

### E-9（nit）读取返回的 receipt 比实际慢一拍

`list_chat_messages`/`chat_get_context` 先给行算 `receipt_state`、再推进 read（`src/tools.js:735-741` vs `:766`），
所以本次返回显示 `delivered`，落库随后才变 `read`。GUI 需要轮询/刷新才能看到 read，建议注释或返回里提示。

### E-10（info）取消路径的 error_kind 用词

卡面期望 `not_acknowledged`；取消路径是既有 R3 `_failTaskDeliveries()` 写的 `error_kind='cancelled'`，
排队超时才是 `not_acknowledged`。两者都收敛到 `failed`，属可接受，但建议在文档/前端词表里统一。

### 测试覆盖缺口（建议补）

1. 占用中读取排队投递后仍应 flush（E-1 回归用例）；
2. `executor.start()` 同步抛错 → 投递 `failed + not_acknowledged`（E-2 回归用例）；
3. tool 层四个返回的 receipt 字段（本次由评审探针覆盖，未入 suite）；
4. `markReadReceiptsUpTo` 分页（E-6）。

---

## 11. 复派复核记录（2026-11-29）

首轮评审结论未能送达群聊（本会话无 `send_chat_message`），Muse 复派同一评审对象。本轮在**新的**
干净 worktree（`C:\Claude\agent-workbench-rv-p25` @ `5acdb48`，`node_modules` junction，`TEMP/TMP`
指向 repo 外）重跑全部证据，不引用首轮结论直接下判断：

| 复跑项 | 结果 |
|---|---|
| `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| `node --test test/phase2-5-receipts.test.js` | 6/6 pass |
| `node --test "test/*.test.js"`（干净 worktree） | 267/267/0 |
| 共享树 HEAD `cf9c16e` 全量 | 271/270/1，唯一失败 `security-isolation.test.js` P0-1 环境项 |
| `git diff --stat bdc7c71 0e3c201 -- gui src/config.js src/chats.js src/executors` | 空（dsh 的 GUI/2.3 未混入） |
| `5acdb48` 的 `delivery_attempts` 判定 | 只保留 status/error/error_kind/delivery_mode/task_id；receipt 里程碑不再记为 attempt |
| `_providerFor('dsh')` @`5acdb48` | 仍是 `this.config.dshProvider || 'deepseek'`（2.6 E-1 修复确不在本评审对象内） |

**E-1 / E-2 用独立探针重新复现**（临时脚本在 repo 外，未入库）：

```
E-1 读一条仍 queued 的投递：
 before read : status=queued receipt=queued task_id=null createTaskCalls=0
 after read  : status=delivered receipt=read ack_source=read-tool task_id=null
 after flush : status=delivered task_id=null createTaskCalls=0 due=0   ← 派发丢失
E-2 executor.start() 同步抛错：
 task=FAILED/blocker=tooling
 delivery=dispatched/queued acked=false error_kind=null
 due=0  messageStatus=queued                                          ← 永久卡在 dispatched
```

结论与首轮一致：**PASS，0 blocker，2 条高优先 errata（E-1、E-2）必须下一批修。**
另核对证据文档 §0“ACK 前失败/取消不会永远停在 dispatched”的表述在 E-2 路径上**过于绝对**，
建议随 E-2 修复一并修正文案。

## 10. 声明

- 只读评审：未修改任何产品代码；仅在 `docs/upgrade/` 新增本报告并提交到本地分支。
- 未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token。
- 评审 worktree 与全部临时探针在本次评审结束后删除，不进入任何提交。