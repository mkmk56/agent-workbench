# Phase 2.5 后端 errata E-1/E-2 修复 — 交叉评审报告

> 日期：2026-11-29
> 分支：`gui/group-chat-upgrade`（本地，未 push）
> 评审对象：Claude 的 `47666a6`（`src/messages.js`、`test/phase2-5-receipts.test.js`、`docs/testing/PHASE2_5_ERRATA_E1_E2_2026-11-29.md`）
> 评审依据：交付证据 `docs/testing/PHASE2_5_ERRATA_E1_E2_2026-11-29.md`；本评审前序报告 `docs/upgrade/XREVIEW_P2_5_RECEIPTS_2026-11-29.md` §9（E-1/E-2 已用探针复现）
> 评审人：dsh（独立复核，不采信作者结论）
> 评审时 HEAD：开始时 `0cff266`；期间 Claude 提交了前端评审文档 `df08f23`（仅 docs，后端零差异）。
> `git diff 47666a6 HEAD -- src/messages.js test/phase2-5-receipts.test.js` 为空，评审代码即 `47666a6`。

---

## 0. 总 verdict

**PASS。0 个 blocker。E-1、E-2 两条验收均独立复现成立，回归无新增失败。**

- **E-1 PASS**：读取仍 `queued/pending/retry` 的投递只写 `read_at`，不写 `acked_at`、不改 transport
  `status`；该行仍在 Q12 待派发集合，占用轮结束后经真实 `onTaskFinished` 钩子正常 flush 起 task，
  执行器存活后由 `onTaskStarted` 写 `acked_at`/`ack_source='executor'` → `delivered`。
- **E-2 PASS**：真实 `Scheduler` + 同步抛错 executor 下，投递落 `failed + error_kind='not_acknowledged'`
  （带原因、`next_attempt_at=null`），task `FAILED`，不进 `listDeliveriesDue()`，后续 sweep 不复活；
  已 settled 行只补 `task_id`，不被改回 `dispatched`。
- 回归：独立 checkout `47666a6` 后端 typecheck 65 文件 0 错；2.5 suite **8/8**；全树 **273/273/0**。
  共享树 HEAD 上 273/272/1，唯一失败是既有 P0-1 环境项（根目录未跟踪 `workbench.env` 可读），无新增失败。
- 1 条中优先 errata（**E-R1**，显示口径，不影响本卡两条验收，建议下一批收口）+ 2 条 nit + 2 条 info。

---

## 1. 评审方法

1. **只读评审**：未改产品代码、未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token。
2. **独立 checkout**：`git worktree add --detach <tmp> 47666a6`，在该干净树跑 typecheck 与全量 `npm test`
   （node_modules 用 junction 指向主树，不复制依赖）。
3. **真实链路探针**：真实 `Scheduler` + 真实 `MessageService`/`ChatService`，临时 DB 在仓库外临时目录；
   探针脚本跑完删除，不入库。
4. **变异测试**：另开临时 worktree，分别断掉 E-1 的 queued 分支和 E-2 的 `launchSettled`，确认两条新用例
   会红（防止“测试永远绿”）。worktree 用后 `git worktree remove --force` 清理。

---

## 2. E-1：读一条仍排队的投递会丢掉这次派发

### 2.1 代码复核

`_advanceDeliveryRead()`（`src/messages.js:1532`）新增前置分支：

```js
if (['queued', 'pending', 'retry'].includes(delivery.status)) {
  this.store.updateDelivery(delivery.message_id, delivery.agent, { read_at: at });
  this._applyMessageStatus(delivery.message_id);
  return true;
}
...
if (delivery.status === 'dispatched') { ... status='delivered', acked_at ... }
```

- 只写 `read_at`，不写 `acked_at`、不改 `status`；`dispatched` 行保持原语义（显式读取即接收方确认）。
- `attemptChatDelivery()` 的 `ackedAtLaunch` 只认 `acked_at` 或 receipt 已升级；`read_at` 不参与判定，
  所以该行随后照常走 `dispatched` 分支，等执行器 ACK。
- 注意：`updateDelivery()` 白名单允许 `read_at` 且直接落列，`getDelivery().receipt_state` 仍是 DB 的
  `queued`（不是 derive 值），所以 `ackedAtLaunch` 不会被“读过的 queued 行”误判——与探针一致。

### 2.2 真实 Scheduler 复现（P1 / P7）

占用轮场景：claude 有 WORKING task；muse 派发 → delivery `queued`；读取该消息；占用轮结束后分别
调用队列 flush（直接入口）与真实 `messages.onTaskFinished()`（完整钩子）。真实 Scheduler 的 executor
`start()` 返回存活进程 `{pid, cancel, images}`。

| 观测点 | 结果 |
|---|---|
| 读取前 | `status=queued` |
| `markReadReceiptsForMessages()` 返回 | `1` |
| 读取后 | `status=queued`、`acked_at=null`、DB `receipt_state=queued`、`read_at` 有值 |
| 占用轮 COMPLETED → `onTaskFinished` 后 | `status=delivered`、`acked_at` 有值、`ack_source='executor'`、`task_id` 指向新 task |
| executor `start()` 次数 | `1`（只起一个 task，无静默丢失、无重复派发） |
| 消息聚合 status | `delivered` |

结论：**验收“读取后仍在待派发队列、最终能启动、不再静默丢失”成立**，且 ACK 仍来自执行器存活事件，
不是读取面冒充。

### 2.3 `pending` / `retry` 分支（P4）

把同一投递分别置于 `pending`、`retry`（`next_attempt_at=+60s`）后调用读取面：

| status | 读取后 status | `acked_at` | DB `receipt_state` | `read_at` | `next_attempt_at` |
|---|---|---|---|---|---|
| `pending` | `pending`（不变） | `null` | `queued` | 有值 | 不变 |
| `retry` | `retry`（不变） | `null` | `queued` | 有值 | 保留原退避时间 |

结论：排队/退避语义未被读取破坏，符合 E-1 口径。

### 2.4 变异测试

临时 worktree 中把守卫改成 `if (false && [...])`（等价回退到 2.5 旧行为）后：

- `2.5 errata E-1: a queued delivery read while the agent is busy still dispatches` **失败**（8 条中 7 过 1 挂），
  失败点正是“读取后不再派发”。用例对本次修复是敏感的。

### 2.5 小结

E-1 验收通过。唯一工序差异：提交的 E-1 用例用 `StubScheduler`（`makeServices` 默认），不是卡面写的
“真实 Scheduler”；消息层回归本身覆盖到位，评审方另行用真实 Scheduler 复现了完整链路（见 E-R3）。

---

## 3. E-2：`executor.start()` 同步抛错 → 投递永久卡在 `dispatched`

### 3.1 代码复核

`attemptChatDelivery()`（`src/messages.js:1831`）在 `createTask()` 返回后：

1. 重读 `current` 投递行与 `launchedTask = getTask(created.task_id)`；
2. `launchSettled = launchedTask.state ∈ {FAILED, CANCELLED}`；
3. 已 ACK → 只补 `task_id/delivery_mode`（原行为）；
4. `launchSettled` 且未 ACK → `status='failed'`、`task_id`、`error_kind='not_acknowledged'`、
   `error='task … ended FAILED before the executor acknowledged the delivery'`、清 `next_attempt_at`；
5. 其它路径已 settled（`failed/dead_letter/skipped/held`）→ 只补 `task_id/delivery_mode`，绝不复活 `dispatched`；
6. 其余 → 照常 `dispatched`。

时序上与真实 Scheduler 一致：`executor.start()` 同步 throw → `_launch()` catch → `finish()`
→ `onTaskFinished()`（失败 sweep 找不到未 stamp 的行、Q12 先把行 hold）→ 返回 `createTask()` →
本修复用 `launchedTask` 终态给出显式失败终态。

### 3.2 真实 Scheduler + 同步抛错 executor（P2）

| 观测点 | 结果 |
|---|---|
| delivery `status` | `failed` |
| `error_kind` | `not_acknowledged` |
| `error` | `task <id> ended FAILED before the executor acknowledged the delivery` |
| `acked_at` / `next_attempt_at` | `null` / `null` |
| task `state` | `FAILED` |
| 失败后 `listDeliveriesDue()` 命中数 | `0` |
| 再跑 `processQueuedChatDeliveries()` + `sweepDeliveries()` 后 | 仍 `failed`、`task_id` 保留、executor 启动次数仍为 `1`（无复活/无无限重试） |
| 消息聚合 status / receipt | `failed` / `failed` |
| delivery_attempts 轨迹 | `pending → held → failed`（Q12 hold 在前，随后收敛为显式失败，符合预期） |

结论：**验收“不卡 dispatched、有明确终态（failed + 原因）”成立**。

### 3.3 已 settled 行不复活（P5）

构造 `createTask()` 在内部把投递 settle 成 `held`、而 task 仍为 `WORKING` 的情形（真实并发 Q12 的形状），
调用 `attemptChatDelivery()`：

| 观测点 | 结果 |
|---|---|
| 返回 status | `held` |
| 行 status | `held`（未变 `dispatched`） |
| `task_id` | 已补 `external-task` |
| `error_kind` | `held` |

结论：第三分支行为与卡面一致——只补 `task_id`，不复活、不降级。

### 3.4 变异测试

临时 worktree 中把 `launchSettled` 强制为 `false`（回退修复）：

- `2.5 errata E-2: a synchronous executor start failure never leaves dispatched` **失败**（8 条中 7 过 1 挂）。
  用例敏感。

### 3.5 小结

E-2 验收通过。同步抛错后的终态、sweep 不复活、已 settled 行不复活三条独立复现均成立。

---

## 4. 回归证据（独立 checkout `47666a6`）

环境：Windows 10，`TEMP/TMP` 指向仓库外 `C:\Claude\tmp-p25-review`。

| 项 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| 2.5 suite | `node --test test/phase2-5-receipts.test.js` | **8 / 8 pass** |
| 全树（干净 checkout） | `node --test "test/*.test.js"` | **273 tests / 273 pass / 0 fail** |
| 全树（共享树 HEAD） | `npm test` | **273 / 272 / 1**，唯一失败 P0-1：`AssertionError: the repository workbench.env is still readable`（既有环境项，根目录未跟踪文件；干净 checkout 中该用例 PASS） |

- 卡面基线 **273/272/1** 与共享树实测完全一致；干净 checkout 273/273/0 进一步证明该失败纯属环境，
  与 `47666a6` 代码无关。
- 未新增失败；2.5 suite 由 6 增至 8（E-1/E-2 各 1）。

---

## 5. 提交范围与共享树核实

- `git show --stat 47666a6` → 恰好 3 个文件：`src/messages.js`（+71/-5）、`test/phase2-5-receipts.test.js`（+104）、
  `docs/testing/PHASE2_5_ERRATA_E1_E2_2026-11-29.md`（+150）。
- 未触及 `src/scheduler.js`、`src/store.js`、schema、GUI、config；本卡 ACK 链路依赖的 scheduler 代码原本已在基线中。
- `git branch -r --contains 47666a6` 为空 → 该提交**未 push**。
- 评审期间共享树无 tracked 修改；HEAD 由 `0cff266` 前移到 `df08f23`（Claude 并行的前端评审文档提交，仅 docs），
  `src/messages.js` 与 2.5 测试在两提交间 `git diff` 为空，评审结论不受影响。

---

## 6. errata / 建议（均不阻塞本卡）

### E-R1（中优先，非 blocker）`read_at` 压过失败态：held/failed 投递仍被算成 `read`

`deriveReceiptState()`（`src/receipts.js:23`）先判 `read_at` 再判传输状态，且 `FAILURE_STATES` 在其后。
E-1 之后“读取过的 queued 行”可以保留 `read_at` 进入后续状态，于是：

- P3（读 queued → 随后同步启动失败）：transport `status=failed`、`error_kind=not_acknowledged`，
  但 `describeMessage`/`receiptsForMessage` 的 `receipt_state='read'`，`chat_status.receipts` 计成 `{claude:{read:1}}`，
  消息聚合 status 却是 `failed`。
- P6（读 queued → 占用轮 FAILED → Q12 hold）：`status=held`、`error_kind=held`、executor 启动 0 次，
  但 derived receipt 仍是 `read`，`messageStatus='held'`、`messageReceipt='read'`，
  2.3 的暂停横幅与 2.5 的“已读”回执会同时出现。

定性：这是 `deriveReceiptState()` 的**既有排序问题**（`held+read_at` 在 2.5 就有），但 E-1 让
“queued→读取→hold/failed”这条更常见的路径变得可达（修复前读取会直接把行摘出队列，反而不会进入 hold）。
它不影响 E-1/E-2 的 transport 验收：`status`、`error_kind`、`error`、`task_id` 都正确可查，
只是公共回执面（`chat_status.receipts`、`describeMessage().deliveries[].receipt_state`、
`list_chat_messages.receipt_state`）会先把失败/暂停说成“已读”。

建议（下一批收口，一行排序 + 用例）：
1. `deriveReceiptState()` 把 `FAILURE_STATES`（及 `dead_letter→failed`）判断提到 `read_at/acked_at` 之前，
   让失败/暂停优先于“已读”；
2. 或在本卡失败/暂停落地处显式清 `receipt_state` 并约定前端以 transport 失败词优先；
3. 补 P3/P6 两条回归用例（读取后再失败、读取后 Q12 hold），并与 2.5 前端评审
   `XREVIEW_P2_5_FRONTEND_RECEIPTS_2026-11-29.md` 的 failure-set 口径对齐。

### E-R2（nit）settled 分支日志用词不准

第三分支把 `attemptStatus` 设为 `current.status`（如 `held`），但后续日志三元只区分
`delivered` / `failed` / 其它，`held/skipped/dead_letter` 会落到 “dispatched … receipt=queued” 文案。
仅日志可读性问题，不影响状态。

### E-R3（nit）E-1 新用例用 StubScheduler，不是卡面要求的真实 Scheduler

提交的 E-1 用例走 `makeServices` 默认 `StubScheduler`（只断言 `calls.length`、无 task 行），
覆盖了“读取后不丢队列”的核心回归，但没有走真实 `onTaskStarted` ACK 链路。本评审已用真实 Scheduler
复现（P1/P7），建议把该用例升级为真实 Scheduler，顺带锁死 `ack_source='executor'`。

### E-R4（info）读后未派发的展示口径（作者已在证据 §3.1 声明）

queued 行读取后 transport 仍 `queued`，但公共回执因 `read_at` 显示 `read`；派发并 ACK 后也不会
从 `read` 回落。读取事实为真，属“读取事实 vs 投递事实”的口径选择；2.5 前端做强调展示时需知道这一点。

### E-R5（info）同步失败提示的 N 与实际 hold 数差 1（作者已在证据 §3.2 声明）

`_holdQueuedForFailedTask()` 先把触发行也计入系统提示的 N，随后本修复把触发行改成 `failed`，
hold 计数可能比提示少 1。纯展示性偏差，不影响投递状态。

---

## 7. 验收对照

| 卡面验收 | 结论 | 证据 |
|---|---|---|
| E-1 读取 queued 后仍在待派发集合、最终能启动、不静默丢失 | **PASS** | 代码 + P1/P7 真实 Scheduler/真实钩子 + 变异 |
| E-1 不写 `acked_at`、不改 transport status、只记 `read_at` | **PASS** | P1/P4 |
| E-1 `pending`/`retry` 同口径 | **PASS** | P4 |
| E-2 同步 `executor.start()` 抛错不卡 `dispatched` | **PASS** | P2，真实 Scheduler + 抛错 executor |
| E-2 有明确终态（`failed` + 原因） | **PASS** | P2：`failed/not_acknowledged` + `error` |
| E-2 失败行不被 sweep/队列误复活 | **PASS** | P2：due=0、sweep 后仍 failed、启动次数不变 |
| E-2 已 settled 行只补 `task_id` 不复活 | **PASS** | P5 |
| 回归：typecheck 0 错 | **PASS** | 65 文件 0 错（干净 checkout） |
| 回归：npm test 无新增失败 | **PASS** | 共享树 273/272/1（仅既有 P0-1）；干净 checkout 273/273/0 |
| 新 suite 8/8 | **PASS** | 8/8（干净 checkout 与共享树） |
| 提交范围仅 3 文件、未 push | **PASS** | `git show --stat`；`git branch -r --contains` 空 |

补充观察（非缺陷）：执行器 ACK 仍由 `onTaskStarted()` 在 `executor.start()` 返回存活进程后写入
`acked_at`/`ack_source='executor'`；P1/P7 中该顺序成立，创建 task 本身没有被当成送达。

---

## 8. 声明

本次评审为只读复核：未改产品代码，未 push，未重启引擎，未安装 app.asar，未改 `engine.env`/token；
探针脚本放在仓库外临时目录并在跑完后删除，干净 checkout 用的临时 worktree 已移除。
本报告的提交仅新增 `docs/upgrade/XREVIEW_P2_5_ERRATA_E1_E2_2026-11-29.md`。

**结论：PASS（0 blocker）。E-R1 建议下一批随 2.5 回执展示口径一起收口，E-R2/E-R3 为 nit。**