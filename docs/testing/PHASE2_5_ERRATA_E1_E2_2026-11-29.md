# Phase 2.5 后端 errata E-1/E-2 修复 — 交付与证据

> 日期：2026-11-29
> 分支：`gui/group-chat-upgrade`（本地，未 push）
> 派发：Muse 群聊 seq 185，task `0206108c-3980-4233-8a06-3ca5d4075764`
> 依据：dsh 交叉评审 `docs/upgrade/XREVIEW_P2_5_RECEIPTS_2026-11-29.md` §9（E-1/E-2 高优先 errata，均已探针复现）
> 基线：HEAD `29de307`（Phase 2 前三批全部完成并交叉评审 PASS；2.5 = `0e3c201` + `5acdb48`）
> 实施：Claude（后端）；只改 `src/messages.js` 与 2.5 测试文件

---

## 0. 结论

**PASS（待 dsh 交叉评审）。**

- **E-1 已修**：读取一条仍 `queued/pending/retry` 的投递只记录 `read_at`，不再写 `acked_at`、
  不再改 transport `status`；该行仍留在 Q12 待派发集合，占用轮结束后照常 flush 起 task，不再静默丢失。
- **E-2 已修**：`executor.start()` 同步抛错时，`createTask()` 返回后重新读取 task 终态；
  未 ACK 的投递收敛为 `failed + error_kind='not_acknowledged'`（带原因），不再永久停在 `dispatched`，
  也不会把 Q12 的 `held/failed` 覆盖回 `dispatched`。
- 回归：后端 typecheck 65 文件 0 错；2.5 新 suite 8/8（原 6 + 新增 2）；全树 **273/272/1**，
  唯一失败为既有 P0-1 环境项（根目录未跟踪 `workbench.env` 可读），无新增失败。

未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token。只改本地分支。

---

## 1. E-1：读一条仍排队的投递会丢掉这次派发

### 1.1 根因（评审 §9）

`MessageService._advanceDeliveryRead()` 对 `dispatched/pending/queued/retry` 一律把
transport `status` 改成 `delivered` 并写 `acked_at`。Q12 的待派发集合
（`processQueuedChatDeliveries()` / `listDeliveriesDue()`）正是按 `status` 识别 `queued/pending/retry`，
所以忙碌 agent 因 409 拉一次消息后，待派发 dispatch 被摘掉：`task_id=null`、不再起 task。

### 1.2 修复（`src/messages.js` `_advanceDeliveryRead()`）

```js
// 未派发：只记录读取事实，不 ACK、不改 transport 状态
if (['queued', 'pending', 'retry'].includes(delivery.status)) {
  this.store.updateDelivery(delivery.message_id, delivery.agent, { read_at: at });
  this._applyMessageStatus(delivery.message_id);
  return true;
}
// dispatched：已有 task，读取可作为接收方存活确认，照旧 ACK -> delivered
if (delivery.status === 'dispatched') { ... patch.status = 'delivered' ... }
```

- 未派发行：`read_at` 落了库（读取事实可查），但 `acked_at=null`、`status` 不变、
  DB `receipt_state` 仍是 `queued`。
- `attemptChatDelivery()` 的 `ackedAtLaunch` 判定只认 `acked_at` 或
  `receipt_state ∈ {delivered,read,replied}`，所以该行随后正常走 `dispatched` 分支，
  等执行器 ACK 后才升 `delivered`。
- `dispatched` 行（已有 task）保持原语义：显式读取就是接收方确认，补 ACK。

### 1.3 回归用例（`test/phase2-5-receipts.test.js`）

`2.5 errata E-1: a queued delivery read while the agent is busy still dispatches`

1. claude 有 WORKING task；muse 派发 → 投递 `queued`；
2. `markReadReceiptsForMessages()` 读该消息 → 断言 `status` 仍 `queued`、`acked_at=null`、
   `receipt_state='queued'`、`read_at` 有值；
3. 占用轮 COMPLETED → `processQueuedChatDeliveries()` → 断言 `status='dispatched'`、
   `scheduler.calls.length===1`（派发未丢，且只起一个 task）。

---

## 2. E-2：`executor.start()` 同步抛错 → 投递永久卡在 `dispatched`

### 2.1 根因（评审 §9）

`_launch()` 里 `executor.start()` 同步 throw（真实触发：CLI 找不到，
`src/executors/claude.js:108` / `dsh.js:233`）→ 同一次 `createTask()` 内 `finish()`
→ `onTaskFinished()`：
- `_failUnacknowledgedDeliveries()` 按 `task_id` 查不到行（`attemptChatDelivery()` 还没 stamp）；
- `_holdQueuedForFailedTask()` 先把行 hold 成 `held`；
- `createTask()` 返回后，`attemptChatDelivery()` 看到“未 ACK”，原逻辑写回 `dispatched`。
- `dispatched` 不在 `listDeliveriesDue()` 扫描范围 → 永久卡住，无 `not_acknowledged`、无 PTY 兜底。

### 2.2 修复（`src/messages.js` `attemptChatDelivery()`）

`createTask()` 返回后重新读 `current` 投递行与 `launchedTask`：

- **已 ACK**（`acked_at` 或 receipt 已升级）：只补 `task_id/delivery_mode`，不降级（原逻辑）。
- **`launchSettled`**（task 已 `FAILED`/`CANCELLED` 且未 ACK）：写
  `status='failed'`、`task_id=<failed task>`、`error_kind='not_acknowledged'`、
  `error='task … ended … before the executor acknowledged the delivery'`、清 `next_attempt_at`。
  `held` 只用于“排在失败轮之后的其他消息”；触发本轮失败的这一条必须有明确失败终态。
- **已被其他路径 settled**（`failed/dead_letter/skipped/held` 且 task 未终态）：只 stamp
  `task_id/delivery_mode`，绝不复活成 `dispatched`。
- 其余：照常 `dispatched`（receipt `queued`，等执行器 ACK）。

日志同步区分：`delivered` / `failed: … ended before the executor ACK` / `dispatched`。

### 2.3 回归用例

`2.5 errata E-2: a synchronous executor start failure never leaves dispatched`

- 真实 `Scheduler` + `executors.claude.start()` 直接 `throw new Error('spawn claude ENOENT')`；
- 断言：投递有 `task_id`、`status='failed'`、`error_kind='not_acknowledged'`、
  `error` 含 `before the executor acknowledged`、`acked_at=null`；
- task `FAILED`；消息级 `aggregateMessageStatus='failed'`、`aggregateMessageReceipt='failed'`；
- 该行不在 `listDeliveriesDue()`（不会被 sweep 误复活）。

### 2.4 关于 2.7 PTY

同步 start 失败不是 `createTask()` 抛错，不进入 2.7 的 retry → dead-letter → PTY 链路；
CLI 不存在时 PTY 兜底也无法工作。本卡按 E-2 验收给明确 `failed/not_acknowledged` 终态，
PTY 的触发面保持 2.7 原样（结构化 `createTask` 抛错并最终 dead-letter）。

---

## 3. 已知边界（不在本卡范围）

1. 未派发投递被读取后 `read_at` 有值，`deriveReceiptState()` 会显示为 `read`，
   而 transport 仍是 `queued`——这是“读取事实”与“投递事实”的展示口径差异；
   四态前端由 dsh 下一批做时可据此决定展示优先级（评审 E-4 同类）。
2. 同步启动失败时，`_holdQueuedForFailedTask()` 在 `createTask()` 内部已先发出
   “N 条排队消息已暂停”的系统提示；触发失败的这一条随后被本卡改成 `failed`，
   `held` 计数因此可能比提示里的 N 少 1。这是同一同步失败路径的展示性偏差，
   不影响任何投递的可查状态与重试/终态。
3. 本轮未做 live CLI 缺失的端到端引擎验证（不重启引擎约束）；用真实 `Scheduler` +
   抛错 executor 在测试进程内复现了同一调用链。

---

## 4. 回归证据

环境：Windows 10，`TEMP/TMP` 指向仓库外 `C:\Claude\tmp-p25-errata`（避开 Bash 沙箱目录）。

| 项 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| 2.5 suite | `node --test test/phase2-5-receipts.test.js` | **8 / 8 pass**（原 6 + E-1/E-2 各 1） |
| 全树 | `node --test "test/*.test.js"` | **273 tests / 272 pass / 1 fail** |
| 唯一失败 | `test/security-isolation.test.js:292` | 既有 P0-1 环境项：根目录未跟踪 `workbench.env` 可读 |
| 基线对照 | 派发卡面 271/270/1 | +2 新用例 = 273/272/1，**无新增失败** |

---

## 5. 改动范围

```text
src/messages.js                | 71 ++++++++++++++++++++++++++--
test/phase2-5-receipts.test.js | 104 +++++++++++++++++++++++++++++++++++++++++
```

- 只改消息层与 2.5 测试；未改 schema、store、scheduler、GUI、config。
- 未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token。

---

## 6. 复核（re-dispatch task `f27b94a8`，2026-11-29）

本卡被重派时，修复已作为本地提交 `47666a6` 位于 `gui/group-chat-upgrade` 分支 HEAD
（仅含 `src/messages.js`、`test/phase2-5-receipts.test.js`、本证据文档 3 个文件；
共享树中 dsh 的 GUI 未提交改动未被带入）。本轮未改产品代码，独立复核结果：

| 项 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| 2.5 suite | `node --test test/phase2-5-receipts.test.js` | **8 / 8 pass**（含 errata E-1、E-2 用例） |
| 全树 | `node --test "test/*.test.js"` | **273 tests / 272 pass / 1 fail** |
| 唯一失败 | `test/security-isolation.test.js:292` | 既有 P0-1 环境项（根目录 `workbench.env` 可读），与基线一致 |

代码复核：`_advanceDeliveryRead()` 对 `queued/pending/retry` 只写 `read_at`、不改 transport
状态；`attemptChatDelivery()` 在 `createTask()` 返回后重读 task 与 delivery，`FAILED/CANCELLED`
且未 ACK 时落 `failed + not_acknowledged`，已 settled 行不被复活。验收条件满足，无新增失败、
无新增改动、未 push。