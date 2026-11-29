# Phase 2 收口（dsh）— 2.5 前端 errata E-R6：失败态优先于 `read_at`

- 日期：2026-11-30
- 分支：`gui/group-chat-upgrade`（只改本地分支，未 push）
- 卡面基线：`1d1a57d`（E-R1 / E-F1 收口修复及其交叉评审均已 PASS，0 blocker）
- 本次提交：见本文件所在提交（仅 3 个文件：`gui/src/lib/chat-receipts.ts`、
  `gui/test/phase2-5-receipts.test.ts`、本文件）
- 约束：未 push、未重启引擎、未安装 app.asar、未修改 engine.env / token；后端行为未动
- 修复来源：dsh 交叉评审报告 `docs/upgrade/XREVIEW_P2_5_ERRATA_ER1_2026-11-29.md` §6 E-R6
  （中优先，非 blocker，但阻塞“失败不显示为已读”的端到端收口）

## 1. 问题与根因

前端镜像实现 `receiptStateOf()`（`gui/src/lib/chat-receipts.ts:143`，E-R6 提出时 :148-164）
的判定顺序是“`replied_at` → `read_at` → ACK → 失败态”，而失败态排在 `read_at` 之后：

```ts
if (has(source.replied_at) || declared === 'replied') return 'replied';
if (has(source.read_at) || declared === 'read') return 'read';   // 压过失败态
...
if (isReceiptFailureState(declared)) return declared;            // held/failed 在这里才轮到
```

E-1 之后，一条仍在待派发的 `queued` 投递被读取时**保留 `read_at`**；如果它随后被 Q12 失败闸
挂起（`status=held`）或同步启动失败（`status=failed` + `error_kind=not_acknowledged`），
后端 `deriveReceiptState()`（E-R1 已修）报告 `held/failed`，但 GUI 仍把这一行折叠成 `read`：

| 输入（修复前实测，仓库外探针） | `receiptStateOf` | 四态 chip | `failedReceipts` | 气泡聚合 |
|---|---|---|---|---|
| `state=held, status=held, read_at` | `read` | `[{claude,read}]` → 显示“已读” | `[]` | `read` |
| `state=failed, status=failed, read_at` | `read` | 同上 | `[]` | `read` |
| `state=null, status=held/failed/dead_letter, read_at` | `read` | 同上 | `[]` | `read` |
| `state=null, status=skipped, read_at` | `read` | 同上 | `[]` | `read` |

后果：2.3 的“已暂停 / 投递失败”横幅与 2.5 的“已读”chip **同时**出现在同一接收方上——
正是 E-R1 要消除的用户可见矛盾。`MessageReceipts.tsx` 注释里“held/failed 不渲染”只在
**行内没有 `read_at`** 时成立；既有 GUI 用例（`phase2-5-receipts.test.ts:99,176`）也只覆盖了
无 `read_at` 的失败行，所以回归网没兜住。

## 2. 修复

### 2.1 `gui/src/lib/chat-receipts.ts` — 失败态提到 `read_at` 之前（与后端同序）

```ts
const declared = source.receipt_state ?? source.state ?? null;
const status = source.status ?? null;
if (has(source.replied_at) || declared === 'replied') return 'replied';   // 回复仍最优先
if (isReceiptFailureState(declared)) return declared;                     // failed/held/skipped
if (status === 'held') return 'held';
if (status === 'failed' || status === 'dead_letter') return 'failed';
if (status === 'skipped') return 'skipped';
if (has(source.read_at) || declared === 'read') return 'read';
if (has(source.acked_at) || has(source.ack_source) || declared === 'delivered') return 'delivered';
if (declared === 'visible' || declared === 'stored') return declared;
if (status === 'visible') return 'visible';
if (status == null && declared == null) return null;
return 'queued';
```

与 `src/receipts.js#deriveReceiptState()`（E-R1 后）逐分支同序：

| 顺序 | 后端 `deriveReceiptState()` | 前端 `receiptStateOf()` |
|---|---|---|
| 1 | `replied_at` / `receipt_state==='replied'` | `replied_at` / `declared==='replied'` |
| 2 | `status ∈ {failed,held,skipped}` | `declared ∈ {failed,held,skipped}` + `status ∈ {failed,held,skipped,dead_letter}` |
| 3 | `dead_letter → failed` | 同上（合并进第 2 步） |
| 4 | `read_at` / `receipt_state==='read'` | 同 |
| 5 | `acked_at` / `receipt_state==='delivered'` | 同（+ `ack_source`，见 §6） |
| 6 | `status==='visible'` | `declared==='visible'/'stored'`、`status==='visible'` |
| 7 | 其余 `queued` | 其余 `queued` |

说明：

- 前端比后端多覆盖“引擎声明的失败词”（`receipt_state`/`state ∈ {failed,held,skipped}`）和
  `stored` 观察态——这是 `receipts[]` 行可能携带的值，后端 `deriveReceiptState()` 只吃
  transport `status`。
- `retry` **不是**失败终态：`retry + read_at` 仍派生 `read`，与 E-R8 既有口径一致（卡面明确要求保持不变）。
- `replied` 保持最优先：回复是接收方确实看到并作答的证明，与后端第一分支一致。
- 只改派生顺序，未动 `hasReceiverAck()`、`messageReceipts()/failedReceipts()` 的划分
  （`actionable = isReceiptState(state)`）、聚合函数、`chat_status.receipts` 汇总、
  `MessageReceipts.tsx` 渲染、成员抽屉与 2.3 队列展示。
- 后端 `src/receipts.js`、`src/messages.js`、store/schema 一行未动。

## 3. 验收证据

### 3.1 仓库外探针（修复前 → 修复后）

探针放在仓库外 `C:\Claude\tmp-er6-xreview\`（跑完已删除，不入库），直接 import
`gui/src/lib/chat-receipts.ts`（`node --experimental-strip-types`）：

| 用例 | 修复前 `receiptStateOf` / chip / 聚合 | 修复后 `receiptStateOf` / chip / 聚合 |
|---|---|---|
| `state=held, status=held, read_at` | `read` / `[read]` / `read` ❌ | `held` / `[]` / `held` ✅ |
| `state=failed, status=failed, read_at` | `read` / `[read]` / `read` ❌ | `failed` / `[]` / `failed` ✅ |
| `state=null, status=held, read_at` | `read` / `[read]` / `read` ❌ | `held` / `[]` / `held` ✅ |
| `state=null, status=failed, read_at` | `read` / `[read]` / `read` ❌ | `failed` / `[]` / `failed` ✅ |
| `state=null, status=dead_letter, read_at` | `read` / `[read]` / `read` ❌ | `failed` / `[]` / `failed` ✅ |
| `state=null, status=skipped, read_at` | `read` / `[read]` / `read` ❌ | `skipped` / `[]` / `skipped` ✅ |
| `state=null, status=retry, read_at`（**应保持 read**） | `read` / `[read]` / `read` | `read` / `[read]` / `read` ✅ |

修复后同一批失败行的 `failedReceipts` 分别为 `[held] / [failed] / [held] / [failed] / [failed] / [skipped]`，
即进入“暂停/失败”事实线，由 2.3 状态词与横幅负责，不再占四态 chip。

### 3.2 端到端链路（`normalizeMessage` → chip → 聚合）

用引擎真实输出形状（`list_chat_messages` 行：`receipts[]` + `deliveries[]`，均为 P3/P6 之后
`state/status=held|failed` 且带 `read_at`）走完整解析链：

| 输入 | `receipts[0].state` | 四态 chip | `failedReceipts` | 聚合 |
|---|---|---|---|---|
| P3（读 queued → 同步启动失败，`failed` + `read_at`） | `failed` | `[]` | `[failed]`（`actionable=false`） | `failed` |
| P6（读 queued → Q12 失败闸，`held` + `read_at`） | `held` | `[]` | `[held]` | `held` |

即：`normalizeMessage`（E-F1 后不折叠传输态）→ `receiptStateOf`（E-R6 后失败态优先）→
`MessageReceipts`（只渲染 `messageReceipts`）整条链路都不会再画出“已读”。

### 3.3 新增回归用例（`gui/test/phase2-5-receipts.test.ts`，+5 条 → 28 条）

1. `E-R6: a read-then-held recipient renders as held, never 已读`
   —— `state=held,status=held,read_at` → `receiptStateOf='held'`、`messageReceipts=[]`、
   `failedReceipts[0].state='held'` 且 `meta=null`（无四态文案）、`messageReceiptState='held'`。
2. `E-R6: a read-then-failed recipient renders as failed, never 已读`（同上，`failed`）。
3. `E-R6: transport-only failure words outrank read_at too (deliveries fallback)`
   —— 无 `state`、只有 `status ∈ {held,failed,dead_letter,skipped}` + `read_at`；并断言
   `deliveries[]` 回退路径（`held`+`failed` 两个接收方）都不进 chip、都进 `failedReceipts`。
4. `E-R6: a retry row keeps 已读 — retry is not a failure terminal state`
   —— `retry + read_at` 与 `state=read + retry` 仍为 `read`，label=`已读`（卡面要求保持不变）。
5. `E-R6: the four happy states are untouched by the reordering`
   —— `queued / delivered / read / replied` 正常路径不变；并锁定
   `status=failed + replied_at → replied` 与后端同序。

### 3.4 变异测试（把顺序改回旧版 → 新增用例变红）

在**同一工作树**中临时把 `receiptStateOf()` 恢复为旧顺序（`read_at` 在失败态之前），
跑 `test/phase2-5-receipts.test.ts`，跑完用备份还原（`Get-FileHash` 与修复版一致）：

| 版本 | 2.5 suite |
|---|---|
| 变异（旧顺序） | **28 tests / 25 pass / 3 fail** |
| 修复版 | **28 tests / 28 pass** |

3 条失败恰为新增的失败态用例：

- `E-R6: a read-then-held recipient renders as held, never 已读`（`'read' !== 'held'`）
- `E-R6: a read-then-failed recipient renders as failed, never 已读`（`'read' !== 'failed'`）
- `E-R6: transport-only failure words outrank read_at too (deliveries fallback)`

而 `retry + read_at` 与四态用例在变异下**仍为绿**——符合卡面“retry 保持 read、四态不受影响”，
说明用例锁的是失败态排序，不是“恒绿”。

## 4. 回归门禁（2026-11-30，本机实跑）

环境：Windows 10，Node v26.13.1。共享树 HEAD `1d1a57d` + 本卡工作树改动。

| 门禁 | 命令 | 结果 |
|---|---|---|
| GUI typecheck | `cd gui && npm run typecheck` | 两个 tsconfig 均 0 错，exit 0 |
| GUI 布局套件 | `cd gui && npm run test:layout` | **16/16** |
| GUI 聊天套件 | `cd gui && npm run test:chat` | **225/225**（基线 220 + 本卡 5），exit 0 |
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)`，exit 0 |
| 后端测试 | `npm test` | **275 tests / 274 pass / 1 fail** |

唯一失败仍是既有 P0-1 环境项：`test/security-isolation.test.js:180`，
本机断言点为 `:285`（`TEMP/TMP` 指向仓库内 `.tmp-sandbox`，与用例“临时目录必须在仓库外”冲突），
与 `gui/` 改动无关；失败集合与卡面基线 **275/274/1** 完全一致，无新增失败。

## 5. 变更文件

- 修改：`gui/src/lib/chat-receipts.ts`（`receiptStateOf()` 失败态提到 `read_at`/ACK 之前，
  与 `src/receipts.js#deriveReceiptState()` 同序；注释写明 E-R6 与后端对应关系）
- 修改：`gui/test/phase2-5-receipts.test.ts`（+5 条 E-R6 回归用例，23 → 28）
- 新增：本文件

未改：`src/`（后端回执派生、`messages.js`、store/schema 均未动）、`gui/src/types.ts`、
`gui/src/lib/chat.ts`、`MessageReceipts.tsx`、`ChatMembersDrawer.tsx`、2.3 队列/held 展示、
`docs/CHAT_BACKEND.md`、`README.md`、`engine.env`、token。

## 6. 已知限制与遗留

- 未启动 Electron 做像素级视觉验收：本卡改的是纯函数派生 + 已有 chip 渲染路径，
  门禁为 typecheck + 纯函数/解析链用例（与 2.3、2.5 前端卡同口径）。
- `ack_source` 单独存在即判 `delivered`（E-F2，既有边界）本卡未动：不在派发范围，
  且写 `ack_source` 的引擎路径同时写 `acked_at`。
- E-R9（聚合“一个失败 + 一个未确认 → 取 `queued`”）保持既有语义，本卡只改单行派生。
- E-R8（`retry + read_at` 显示已读）按卡面要求保持不变，已由新用例锁定。
- `chat_status.receipts` 的计数由后端 `receiptSummary()` 产生（E-R1 后已按失败态计），
  前端汇总 `chatReceiptSummary()` 只统计四态、不重复展示 held/failed，无需改动。