# Phase 2.5 收口交叉评审 — E-R1（`e862fe6`）回执失败态优先

> 日期：2026-11-29
> 仓库/分支：`C:\Claude\agent-workbench`，`gui/group-chat-upgrade`（本地，未 push）
> 派发：Muse 群聊 seq 195，task `a486e3e1-fc9f-43ed-897b-1705ba712f17`
> 评审对象：Claude 的 E-R1 修复，提交 `e862fe6`（`src/receipts.js`、`test/phase2-5-receipts.test.js`、
> `docs/testing/PHASE2_5_ERRATA_ER1_2026-11-29.md`，+256/-2）
> 评审依据：`docs/testing/PHASE2_5_ERRATA_ER1_2026-11-29.md`、
> `docs/upgrade/XREVIEW_P2_5_ERRATA_E1_E2_2026-11-29.md` §6 E-R1（本评审提出）
> 评审人：dsh（只读复核；独立探针 + 变异测试，不采信作者结论）

---

## 0. 结论

**PASS（0 blocker）。E-R1 在后端派生口径上已正确修复，卡面验收全部通过。**
另发现 **1 条中优先 errata（E-R6）**：前端镜像实现 `receiptStateOf()` 仍是旧顺序，
`read_at` 依旧压过引擎声明的失败态，导致 GUI 端到端仍把“已读后失败/被 hold”的行显示成
**已读**；这不在 `e862fe6` 的改动范围内（提交本身正确），但会让 E-R1 的“显示口径”目标
只完成一半，建议在下一批（前端）收口时一并修掉。另有 1 nit + 1 info，均不阻塞。

- E-R1 代码：`deriveReceiptState()` 把 `failed/held/skipped` 与 `dead_letter→failed` 提到
  `read_at/acked_at` 之前，`replied` 仍最优先——与建议方向一致，无副作用（§2）。
- 独立验收：真实 `Scheduler` + 同步抛错 executor 走 P3（读 queued → 启动失败）、真实
  `onTaskFinished()` 走 P6（读 queued → Q12 hold），四类公共回执面全部返回失败态，
  `chat_status.receipts` 不再计 `read`（§3.1/§3.2）。
- 变异测试：在 HEAD 的临时 worktree 中把顺序改回旧版，2.5 suite 由 10/10 变为 **8 pass / 2 fail**，
  失败恰为两条新增 E-R1 用例（`read` vs `failed` / `held`），证明用例对该排序敏感（§3.3）。
- 门禁：后端 typecheck 0 错；2.5 suite 10/10；全树 **275/274/1**，唯一失败为既有 P0-1
  环境项，无新增失败（§4）。
- 范围：提交恰 3 文件；未 push；评审期间 HEAD 由 `850d117` 前移到 `37893b3`（Claude 并行的
  E-F1 评审文档，仅 docs），`src/receipts.js` 与 2.5 测试在两提交间 `git diff` 为空（§5）。

---

## 1. 评审方法

1. 读 `e862fe6` 的完整 diff 与作者证据文档，不以其结论为输入。
2. 对 `deriveReceiptState()` 做**穷举矩阵**对照（旧顺序 vs 新顺序，440 组状态/时间戳组合），
   验证差异只在“失败态 + 读/ACK 凭据”上，其余四态逐组不变（探针 A）。
3. 用仓库外探针（不写仓库）以真实 `Store`/`Scheduler`/`MessageService`/`ChatService` 复现
   P3、P6，并核对 `describeMessage`、`receiptsForMessage`、`aggregateMessageReceipt`、
   `receiptSummary`、以及 `list_chat_messages` 行组装所用的同两个函数（探针 B/C/D）。
4. 变异测试：`git worktree add` 到 HEAD（`850d117`）副本，`node_modules` 用 junction，
   把 `deriveReceiptState()` 改回旧顺序后跑 2.5 suite；跑完 `git worktree remove`。
5. 回归：后端 typecheck、2.5 suite、全树 `npm test`。
6. 额外核对前端消费链（`MessageReceipts.tsx` → `chat-receipts.ts`），因为作者证据 §2 断言
   “前端无需改动；`MessageReceipts.tsx` 已把 held/failed 排除”。

探针脚本放在仓库外 `C:\Claude\tmp-er1-xreview\`，评审结束已删除；变异 worktree 已移除。

---

## 2. 代码核对

`src/receipts.js` 当前顺序：

```js
replied -> failed/held/skipped -> dead_letter(failed) -> read -> delivered -> visible -> queued
```

- 与 E-R1 的建议修复一致（“失败/暂停态不被 read_at 压过”）。
- `replied` 仍第一位：回复是接收方确实看到并作答的证明；`markDeliveryReplied()` 本身也会把
  `status` 拉回 `delivered` 并清 `error_kind`，所以“先回复后失败”的残留态不会出现。
- `queued/pending/retry + read_at` 仍显示 `read`（E-R4 已声明的既有口径），本卡未改，符合卡面。
- `visible` 行不进入 action 聚合，未受影响。
- 顺序调整后 `acked_at` 不再压过失败态：一条 ACK 后又被标成 `failed/held/skipped` 的行会显示
  失败态。实际链路中 `_failUnacknowledgedDeliveries()` 会跳过 `acked_at` 行、Q12 hold 只处理
  `queued/pending/retry`，因此不存在“已 ACK 的正常投递被误显示为失败”的路径（穷举矩阵也只
  在失败 `status` 上出现差异，见 §3.4）。

---

## 3. 独立验收

### 3.1 P3（卡面验收用例）：读 queued → 同步启动失败

真实 `Scheduler` + `executor.start()` 抛 `spawn claude ENOENT`，与 E-2 的真实触发一致：

| 断言 | 实测 |
|---|---|
| 投递后忙碌 → `status` | `queued` |
| 读取后 transport / ack | `status=queued`、`acked_at=null`、`read_at` 有值（E-1 口径） |
| 占用轮结束 → flush → 启动抛错 | `status=failed`、`error_kind=not_acknowledged`、`error` 非空、`read_at` 保留 |
| `describeMessage().receipt_state` / `deliveries[0].receipt_state` | `failed` / `failed`（transport 也是 `failed`） |
| `aggregateMessageReceipt()` | `failed` |
| `receiptsForMessage()[0].state` | `failed` |
| `chat_status.receipts`（`receiptSummary`） | `{"claude":{"failed":1}}`，无 `read` |
| `list_chat_messages` 行组装（同一对函数覆写） | `receipt_state=failed`、`receipts[0].state=failed` |

结论：卡面 P3 验收（失败态而非 read、四个公共回执面一致）**PASS**。

### 3.2 P6：读 queued → 占用轮 FAILED → Q12 failure stop

| 断言 | 实测 |
|---|---|
| 读取后 → 占用轮 `FAILED` → `onTaskFinished()` | `status=held`、`error_kind=held`、`read_at` 保留 |
| `describeMessage` 聚合 / 每接收方 | `held` / `held` |
| `receiptsForMessage()[0].state` | `held` |
| `chat_status.receipts` | `{"claude":{"held":1}}`，无 `read` |

结论：**PASS**。后端不再出现“2.3 暂停横幅 + 2.5 已读回执同时出现”的口径矛盾。

### 3.3 变异测试（改回旧顺序 → 新用例变红）

HEAD `850d117` 临时 worktree，仅把 `deriveReceiptState()` 恢复旧顺序：

| 版本 | 2.5 suite |
|---|---|
| 旧顺序（变异） | **10 tests / 8 pass / 2 fail** |
| 新顺序（`e862fe6`） | **10 tests / 10 pass** |

两条失败恰为新增用例，实际/期望：

- `E-R1: a read queued delivery that fails to launch reports failed, not read` → `'read' !== 'failed'`
- `E-R1: a read queued delivery parked by the Q12 failure stop reports held` → `'read' !== 'held'`

说明用例锁的是本次排序，不是“恒绿”。

### 3.4 穷举矩阵（440 组合）与四态回归

对 `status ∈ {pending,queued,retry,dispatched,delivered,visible,failed,held,skipped,dead_letter,weird}`、
`receipt_state ∈ {∅,queued,delivered,read,replied}`、`read_at/acked_at/replied_at ∈ {∅,值}` 全组合，
比较旧/新顺序：

- 差异 **56 组**，全部满足：`status` 属失败态、存在读/ACK 凭据、`replied_at` 为空；
  新结果全部落在 `failed/held/skipped`。
- 其余 384 组逐组不变；`replied` 在 264 组中始终最优先。
- 四态正常路径对照（`queued`、`queued+read`、`dispatched`、`dispatched+ACK`、`delivered`、
  `read`、`replied`、`visible`、`null`）全部与旧口径一致。
- `aggregateReceiptState()` 未改：全失败聚合为失败态；`failed+read` 混合仍取可达态 `read`
  （既有设计，见 info E-R8 相关说明），本卡未动。

---

## 4. 门禁回归

环境：Windows 10，Node v26.13.1，`npm 11.20.0`，共享树 HEAD `37893b3`（评审期间由 `850d117`
前移，仅新增 docs 提交）。

| 项 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)`，exit 0 |
| 2.5 suite | `node --test test/phase2-5-receipts.test.js` | **10 / 10 pass** |
| 全树 | `npm test` | **275 tests / 274 pass / 1 fail** |

唯一失败：`test/security-isolation.test.js:180` 的既有 P0-1 环境项（本机在 `:285`
`TEMP/TMP` 断言处失败，因为评审 shell 的 `TEMP` 就是仓库内 `.tmp-sandbox`；与 `src/receipts.js`
无关，该测试不引用回执模块）。卡面基线 273/272/1 + 本卡新增 2 条 = **275/274/1**，无新增失败。

---

## 5. 提交范围与共享树核实

- `git show --stat e862fe6` → 恰 3 个文件：
  `src/receipts.js`（+8/-2）、`test/phase2-5-receipts.test.js`（+113）、
  `docs/testing/PHASE2_5_ERRATA_ER1_2026-11-29.md`（+135）。
- `git branch -r --contains e862fe6` 为空 → 未 push。
- 未触及 `src/messages.js`、`src/scheduler.js`、store/schema、GUI、config。
- 评审期间 HEAD `850d117` → `37893b3`（Claude 并行提交的 `XREVIEW_P2_5_FRONTEND_ERRATA_EF1_2026-11-29.md`）；
  `git diff e862fe6..HEAD -- src/receipts.js test/phase2-5-receipts.test.js` 为空，评审结论不受影响。

---

## 6. errata / 建议

### E-R6（中优先，本轮非 blocker，但阻塞“显示口径”端到端收口）前端镜像实现仍是旧顺序

作者证据 §2 断言“前端无需改动：`MessageReceipts.tsx` 已明确把 held/failed 接收方排除在四态
chip 之外”。实测不成立：排除发生在 `receiptStateOf()` **之后**，而该函数中 `read_at` 的判断
仍在“引擎声明的失败态”之前。

`gui/src/lib/chat-receipts.ts:143-186`：

```js
if (has(source.replied_at) || declared === 'replied') return 'replied';
if (has(source.read_at) || declared === 'read') return 'read';      // <-- 仍压过失败态
...
if (isReceiptFailureState(declared)) return declared;               // held/failed 在这里才轮到
```

用真实前端模块（`node --test --experimental-strip-types`，在临时 worktree 中执行）喂入
`e862fe6` 之后的引擎输出（`state='held'|'failed'`、`read_at` 有值）：

| 输入（`receipts[]` 行） | `receiptStateOf` | `messageReceipts`（四态 chip） | `failedReceipts` |
|---|---|---|---|
| `state=held, status=held, read_at=...` | `read` | `[{claude, state:'read'}]` → 显示“已读” | `[]` |
| `state=failed, status=failed, read_at=...` | `read` | `[{claude, state:'read'}]` → 显示“已读” | `[]` |
| `deliveries[]` 回退路径 `receipt_state=held, read_at=...` | `read` | 同上 | `[]` |

后果：E-R1 修好后，`list_chat_messages`/`describeMessage` 已经说 `held/failed`，但气泡下方
仍渲染“已读”chip，2.3 的“已暂停”横幅同时存在——正是 E-R1 要消除的用户可见矛盾；
`MessageReceipts.tsx` 注释里的“held/failed 不渲染”只在**没有 `read_at`** 时成立，现有 GUI 用例
（`gui/test/phase2-5-receipts.test.ts:99,176`）也只覆盖了无 `read_at` 的失败行。

定义：这是前端既有的镜像排序问题（E-F1 只修了“transport status 顶替回执态”，未覆盖
“read_at 顶替失败态”），**不是 `e862fe6` 引入的**；`e862fe6` 的后端验收因此仍判 PASS。

建议（下一批前端收口）：
1. `receiptStateOf()` 把 `isReceiptFailureState(declared)`（以及 `status` 的
   `held/failed/dead_letter/skipped`）提到 `read_at`/`acked_at` 之前，与后端 `deriveReceiptState()`
   同序；`replied` 保持最优先。
2. 补 GUI 回归：`read_at` + 引擎声明 `held`/`failed` 的行应进 `failedReceipts`、不进
   `messageReceipts`，`messageReceiptState` 返回失败态。
3. 更正证据文档 §2 的“前端无需改动”表述（或在该批修完后重述）。

### E-R7（nit）P0-1 失败断言位置随环境变化，证据文档描述需备注

作者证据 §4 记录 P0-1 失败为 `the repository workbench.env is still readable`；本评审环境
`TEMP` 已指向仓库内 `.tmp-sandbox`，同一测试在 `:285` 的 `TEMP/TMP` 断言先失败。二者是同一个
既有环境项、同一测试，计数与结论一致（275/274/1），仅失败文案不同，建议文档标注“断言点随
shell 环境而变”。

### E-R8（info）`retry + read_at` 仍显示 `read`

瞬时失败重试中的行（`status=retry`）保留 `read_at` 时仍派生 `read`。它不是失败终态，
“读到了但正在重试”显示已读可以接受，也与 E-R4 口径一致；本卡无需改，记录以备 2.5 前端
强调展示时口径统一。

### E-R9（info）聚合的“失败 + 其他可达态”混合

`aggregateReceiptState()` 在“一个接收方失败、另一个未确认”时仍取 `queued`（既有语义：
聚合=最不先进的可达态，全部失败才返回失败词）。E-R1 只改单行派生，未改聚合，符合卡面范围；
前端 `messageReceiptState()` 的同类逻辑保持平行，无需本卡处理。

---

## 7. 验收对照

| 卡面验收 | 结论 | 证据 |
|---|---|---|
| `deriveReceiptState()` 失败态优先于 `read_at` | **PASS** | §2、探针 A（440 组合，56 差异全部为失败态+读/ACK） |
| describeMessage / receiptsForMessage 不再把失败行算已读 | **PASS** | §3.1 P3 真实 Scheduler；§3.2 P6 真实钩子 |
| `chat_status.receipts` 的 read 计数不含失败行 | **PASS** | `{"claude":{"failed":1}}` / `{"claude":{"held":1}}`，无 `read` |
| P3 验收用例：read-queued → 同步启动失败显示失败态 | **PASS** | 探针 B + 作者用例（独立复跑） |
| 变异测试：改回旧顺序，新增用例应变红 | **PASS** | §3.3：8/2，失败恰为 2 条新用例 |
| 其余四态不受影响 | **PASS** | 探针 A2/A4：正常路径逐组不变 |
| 后端 typecheck 0 错 | **PASS** | 65 文件 0 错 |
| `npm test` 无新增失败 | **PASS** | 275/274/1，唯一失败为既有 P0-1 环境项 |
| 只改本地分支、未 push、未重启/安装/改 env | **PASS** | `git show --stat` 3 文件；`git branch -r --contains` 空 |

---

## 8. 声明

本次评审为只读复核：未改产品代码（探针在仓库外，变异测试在一次性 worktree 中完成后移除），
未 push，未重启引擎，未安装 app.asar，未改 `engine.env`/token。本报告的提交仅新增
`docs/upgrade/XREVIEW_P2_5_ERRATA_ER1_2026-11-29.md`。

**结论：PASS（0 blocker）。`e862fe6` 的 E-R1 后端修复正确且被独立验证；E-R6（前端
`receiptStateOf()` 镜像顺序）需在下一批前端收口修掉后，2.5 回执“失败不显示为已读”才算端到端完成。**