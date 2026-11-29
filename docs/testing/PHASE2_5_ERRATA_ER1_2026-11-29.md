# Phase 2.5 收口 errata E-R1 修复 — 交付与证据

> 日期：2026-11-29
> 分支：`gui/group-chat-upgrade`（本地，未 push）
> 派发：Muse 群聊 seq 193，task `7001386d-d702-4446-bb1a-f80eb90a4ef2`
> 依据：dsh 交叉评审 `docs/upgrade/XREVIEW_P2_5_ERRATA_E1_E2_2026-11-29.md` §6 E-R1（中优先，非 blocker）
> 基线：HEAD `09ebeaa`（Phase 2 最后一批及交叉评审均已 PASS）
> 实施：Claude（后端）；只改 `src/receipts.js`、`test/phase2-5-receipts.test.js`、本文件

---

## 0. 结论

**PASS（待 dsh 交叉评审）。**

- **E-R1 已修**：`deriveReceiptState()` 现在先判 transport 失败/暂停态（`failed`/`held`/`skipped`、
  `dead_letter→failed`），再判 `read_at`/`acked_at`。E-1 之后“读取过的 queued 行”保留的 `read_at`
  不再能把随后的启动失败或 Q12 暂停压成“已读”。
- 验收用例 P3（读 queued → 同步启动失败）下：`describeMessage().receipt_state`、
  `deliveries[].receipt_state`、`receiptsForMessage()`、`aggregateMessageReceipt()`、
  `chat_status.receipts` 均返回 `failed`，不再返回 `read`。
- 其余四态不受影响：`queued/delivered/read/replied` 的正常路径仍按原顺序推导；`replied` 仍优先于失败
  （回复是接收方确实看到并作答的证明），`queued+read_at`（E-R4 口径）仍显示 `read`。
- 回归：后端 typecheck 65 文件 0 错；2.5 suite **10/10**（原 8 + 新增 2）；全树 **275/274/1**，
  唯一失败为既有 P0-1 环境项（根目录未跟踪 `workbench.env` 可读），无新增失败。

未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token。只改本地分支。

---

## 1. 根因（评审 E-R1）

`src/receipts.js` 的 `deriveReceiptState()` 原顺序为：

```js
replied -> read -> delivered -> visible -> failed/held/skipped -> dead_letter -> queued
```

`read_at` 与显式 `receipt_state='read'` 在失败态之前。E-1 修复后，读取仍 `queued` 的投递只写
`read_at`、不改 transport `status`；该行随后：

1. 被 flush 起 task，但 `executor.start()` 同步抛错 → `status=failed`、`error_kind='not_acknowledged'`（E-2）；
2. 或占用轮 FAILED，被 Q12 failure stop 暂停 → `status=held`、`error_kind='held'`。

两条路径都保留 `read_at`，于是公共回执面（`describeMessage().deliveries[].receipt_state`、
`receiptsForMessage()`、`chat_status.receipts`）把一条**投递失败/已暂停**的行显示成 `read`，
与 transport 状态和 2.3 的暂停/失败横幅自相矛盾。

---

## 2. 修复（`src/receipts.js`）

把失败/暂停判断提到 `read_at`/`acked_at` 之前：

```js
export function deriveReceiptState(delivery = {}) {
  if (!delivery) return 'queued';
  if (delivery.replied_at || delivery.receipt_state === 'replied') return 'replied';
  // E-R1: transport failure/park outranks read/ack milestones.
  if (FAILURE_STATES.has(delivery.status)) return delivery.status;
  if (delivery.status === 'dead_letter') return 'failed';
  if (delivery.read_at || delivery.receipt_state === 'read') return 'read';
  if (delivery.acked_at || delivery.receipt_state === 'delivered') return 'delivered';
  if (delivery.status === 'visible') return 'visible';
  return 'queued';
}
```

口径说明：

- `replied` 保持在最前：回复证明接收方确实收到并作答，不应被之后的失败态回退。
- `queued/pending/retry + read_at` 仍显示 `read`（评审 E-R4 已声明的既有口径），本卡不改。
- `visible` 行不参与 action delivery 聚合，行为不变。
- `aggregateReceiptState()` 未改：当某个接收方失败、另一接收方正常时，聚合仍取“最不先进”的可达态；
  评审 E-R1 指向的是单个失败行被显示成 `read`，本修复已覆盖。

前端无需改动：`gui/src/components/MessageReceipts.tsx` 已明确把 `held`/`failed` 接收方排除在四态
chip 之外，交由 2.3 的状态词与 warning 横幅显示；本修复让后端口径与该前端约定一致。

---

## 3. 回归用例（`test/phase2-5-receipts.test.js`）

新增 2 条，均使用真实 `MessageService`/`ChatService`；P3 用例使用真实 `Scheduler` + 同步抛错
executor（`start()` 抛 `spawn claude ENOENT`），与 E-2 的真实触发一致：

| 用例 | 场景 | 断言 |
|---|---|---|
| `2.5 errata E-R1: a read queued delivery that fails to launch reports failed, not read` | busy agent → 投递 `queued` → 读取（`read_at` 落库、仍 `queued`）→ 占用轮 COMPLETED → flush 起 task → `executor.start()` 同步抛错 | `status=failed`、`error_kind=not_acknowledged`、`read_at` 保留；`describeMessage` 聚合与每接收方均 `failed`；`aggregateMessageReceipt='failed'`；`receiptsForMessage=[failed]`；`receiptSummary.claude={failed:1}`（无 `read`） |
| `2.5 errata E-R1: a read queued delivery parked by the Q12 failure stop reports held` | busy agent → 投递 `queued` → 读取 → 占用轮 FAILED → `onTaskFinished()` 触发 Q12 failure stop | `status=held`、`error_kind=held`、`read_at` 保留；四类公共回执面均 `held`；`receiptSummary.claude={held:1}`（无 `read`） |

### 3.1 变异验证

临时 detached worktree（HEAD `09ebeaa`，`node_modules` 用 junction）中只放入新测试文件、
保留修复前的 `receipts.js`：

- 2.5 suite **8 pass / 2 fail**，失败恰为上述两条 E-R1 用例。
- 主树应用修复后 **10/10 pass**。

说明用例对本次排序修复敏感，不是“永远绿”。

---

## 4. 回归证据

环境：Windows 10；`TEMP`/`TMP` 指向仓库外 `C:\Claude\tmp-er1-tests`（避开 Bash 工具的
`.tmp-sandbox` 环境干扰）。

| 项 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `node scripts/check-syntax.mjs` | `checked 65 JavaScript files; 0 failure(s)` |
| 2.5 suite | `node --test test/phase2-5-receipts.test.js` | **10 / 10 pass** |
| 全树 | `npm test` | **275 tests / 274 pass / 1 fail** |

- 全树唯一失败为既有 P0-1：`AssertionError: the repository workbench.env is still readable`
  （根目录未跟踪 `workbench.env` 的环境项；与本卡无关）。
- 卡面基线 **273/272/1** → 本卡新增 2 条用例且均通过，得到 **275/274/1**，无新增失败。

---

## 5. 改动范围与约束

- `git status` 相关改动恰为 3 个文件：`src/receipts.js`、`test/phase2-5-receipts.test.js`、
  `docs/testing/PHASE2_5_ERRATA_ER1_2026-11-29.md`（提交为本文件所在提交）。
- 未触及 `src/messages.js`、`src/scheduler.js`、store/schema、GUI、config。
- 未 push（仅为本地分支提交）；未重启引擎、未安装 app.asar、未改 `engine.env`/token。
- 提交时按共享 worktree 约定显式 stage 上述后端/文档路径，未使用 `git add -A`。

---

## 6. 已知限制

- 本卡只修后端派生口径，未起 Electron 做像素级验收；前端已有 `MessageReceipts.tsx`
  的 held/failed 排除规则，本修复不改变需要展示的集合，仅修正后端返回值。
- P6（读取后 Q12 hold）用例覆盖了暂停横幅所依赖的 `held` 回执；2.3 队列横幅本身未改动。