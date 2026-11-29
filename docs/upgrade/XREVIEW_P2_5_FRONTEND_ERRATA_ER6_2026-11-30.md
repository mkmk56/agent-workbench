# Phase 2.5 收口交叉评审 — E-R6（`70bd112`）前端失败态优先于 `read_at`

> 日期：2026-11-30
> 仓库/分支：`C:\Claude\agent-workbench`，`gui/group-chat-upgrade`（本地，未 push）
> 派发：Muse 群聊 seq 198，task `d77134d2-2936-4c91-9b16-3f472c33c6b7`
> 评审对象：dsh 的 E-R6 修复，提交 `70bd112`（`gui/src/lib/chat-receipts.ts`、
> `gui/test/phase2-5-receipts.test.ts`、`docs/testing/PHASE2_5_FRONTEND_ERRATA_ER6_2026-11-30.md`，
> +290/-15，3 文件）
> 评审依据：`docs/testing/PHASE2_5_FRONTEND_ERRATA_ER6_2026-11-30.md`、
> `docs/upgrade/XREVIEW_P2_5_ERRATA_ER1_2026-11-29.md` §6 E-R6（由本评审人提出）
> 评审人：claude（独立复核；仓库外探针 + 变异测试，不采信作者结论）

---

## 0. 结论

**PASS（0 blocker，0 新增 errata）。E-R6 已正确修复，卡面验收全部通过。**

- `receiptStateOf()`（`gui/src/lib/chat-receipts.ts:143`）的判定顺序改为
  `replied → 失败态（引擎声明 + 传输词含 dead_letter）→ read → delivered → visible/stored → null → queued`，
  与后端 `src/receipts.js#deriveReceiptState()`（E-R1 后）**逐分支同序**（§2）。
- 核心验收：`read_at` 后又被 `held`/`failed`（含 `dead_letter`）的行，`receiptStateOf` 返回失败态、
  `messageReceipts()` 为空（不出现四态 chip / 不渲染“已读”）、`failedReceipts()` 收下该行、
  `messageReceiptState()` 聚合为失败态——2.3 暂停横幅与“已读”chip 不再并存（§3.1）。
- `retry + read_at` 仍派生 `read`（retry 不是失败终态），四态正常路径逐条不变（§3.2）。
- 变异测试：把顺序改回旧版（`read_at` 压过失败态），新增 3 条失败态用例变红，`retry`/四态用例仍绿，
  证明用例锁的是排序本身、非“恒绿”（§3.3）。
- 门禁：GUI typecheck 0 错；GUI 测试 241/241（layout 16 + chat 225）；后端 typecheck 0 错；
  全树 `npm test` **275/274/1**，唯一失败为既有 P0-1 环境项，无新增失败（§4）。
- 范围：提交恰 3 文件，后端 `src/` 一行未动；未 push、未重启引擎、未安装 app.asar、未改 engine.env/token（§5）。

---

## 1. 评审方法

1. 读 `70bd112` 完整 diff 与作者证据文档，不以其结论为输入。
2. 把 `receiptStateOf()` 的每个返回分支与后端 `deriveReceiptState()` 逐条对照，确认顺序与语义等价（§2）。
3. 仓库外探针（`C:\Claude\tmp-er6-xr\`，评审后已删除）以真实引擎输出形状
   （`list_chat_messages` 行的 `receipts[]` + `deliveries[]`）走完整解析链
   `normalizeMessage → receiptStateOf → messageReceipts/failedReceipts/messageReceiptState`，
   复现 P3（读 queued → 同步启动失败）与 P6（读 queued → Q12 hold）（§3.1）。
4. 变异测试：在同工作树把 `receiptStateOf()` 临时改回旧顺序（`read_at` 在失败态之前），
   跑 2.5 suite；跑完 `git checkout` 还原，`git status` 干净、suite 恢复 28/28（§3.3）。
5. 回归门禁：GUI typecheck、GUI layout/chat 套件、后端 typecheck、后端 `npm test`（§4）。

---

## 2. 代码核对（与后端逐分支同序）

后端 `src/receipts.js#deriveReceiptState()`（E-R1 后）：

```js
1  replied_at || receipt_state==='replied'      -> replied
2  status ∈ {failed, held, skipped}             -> 同词
3  status==='dead_letter'                        -> failed
4  read_at || receipt_state==='read'             -> read
5  acked_at || receipt_state==='delivered'       -> delivered
6  status==='visible'                            -> visible
7  其余                                          -> queued
```

前端 `receiptStateOf()`（E-R6 后）：

```ts
1  replied_at || declared==='replied'                    -> replied
2  isReceiptFailureState(declared)                       -> declared   // 引擎声明失败词
3  status==='held'                                       -> held
4  status==='failed' || status==='dead_letter'           -> failed
5  status==='skipped'                                    -> skipped
6  read_at || declared==='read'                          -> read
7  acked_at || ack_source || declared==='delivered'      -> delivered
8  declared==='visible' || declared==='stored'           -> declared
9  status==='visible'                                    -> visible
10 status==null && declared==null                        -> null
11 其余                                                  -> queued
```

对照结论：关键是**失败态整体位于 `read_at` 之前**（后端第 2–3 步 vs 前端第 2–5 步），
`read` 第 6 步、`delivered` 第 7 步随后——与后端第 4/5 步一致。差异均为前端**多覆盖**、
非顺序冲突：

| 项 | 后端 | 前端 | 评价 |
|---|---|---|---|
| 引擎声明失败词（`receipt_state`/`state ∈ {failed,held,skipped}`） | 只吃 transport `status` | 额外把声明失败词提前返回 | `receipts[]` 行会携带 `state`，前端必须处理；不改变传输态排序 |
| `stored` 观察态 | 无 | `declared==='stored'` 透传 | 既有行为，未动 |
| `ack_source` 单独存在 | 不计 `delivered` | 计入 `delivered` | E-F2 既有边界，本卡未动（见证据 §6） |

未动 `hasReceiverAck()`、`actionable = isReceiptState(state)` 的划分、
`messageReceiptState()` 聚合、`chatReceiptSummary()`、`MessageReceipts.tsx` 渲染、2.3 队列展示。

---

## 3. 独立验收

### 3.1 端到端探针（真实引擎输出形状）

| 场景 | `receiptStateOf` | 四态 chip | `failedReceipts` | `messageReceiptState` | 结果 |
|---|---|---|---|---|---|
| P3 读 queued → 同步启动失败（`state=failed,status=failed,read_at`） | `failed` | `[]` | `[failed]` | `failed` | ✅ |
| P6 读 queued → Q12 hold（`state=held,status=held,read_at`） | `held` | `[]` | `[held]` | `held` | ✅ |
| 传输-only（`deliveries[]`：`held`/`dead_letter`/`skipped` + `read_at`） | `held`/`failed`/`skipped` | `[]` | `[held,failed,skipped]` | 失败态 | ✅ |

即：读后失败/被 hold 的行进入“暂停/失败”事实线（2.3 状态词与横幅负责），
不再占四态 chip、不渲染“已读”，两条事实分处两线不再矛盾。

### 3.2 不变项

| 用例 | 期望 | 实测 |
|---|---|---|
| `retry + read_at` | `read`（retry 非失败终态） | `read`，chip=`已读`，`failedReceipts=[]` ✅ |
| `status=delivered` 裸传输态 | `queued`（无 ACK 不显示已送达） | `queued` ✅ |
| `acked_at+ack_source=executor` | `delivered` | `delivered` ✅ |
| `read_at`（健康传输） | `read` | `read` ✅ |
| `status=failed + replied_at` | `replied`（回复最优先，后端同序） | `replied` ✅ |

### 3.3 变异测试（改回旧顺序 → 新增用例变红）

同工作树把 `receiptStateOf()` 临时改回“`replied → read_at → … → 失败态”，跑
`gui/test/phase2-5-receipts.test.ts`：

| 版本 | 2.5 suite | 失败用例 |
|---|---|---|
| 变异（旧顺序） | **28 tests / 25 pass / 3 fail** | 3 条 E-R6 失败态用例 |
| 修复版（`70bd112`） | **28 tests / 28 pass** | 无 |

3 条变红恰为：

- `E-R6: a read-then-held recipient renders as held, never 已读`
- `E-R6: a read-then-failed recipient renders as failed, never 已读`
- `E-R6: transport-only failure words outrank read_at too (deliveries fallback)`

`retry + read_at` 与四态用例在变异下**仍绿**，符合卡面“retry 保持 read、四态不受影响”。
跑完 `git checkout -- gui/src/lib/chat-receipts.ts` 还原，`git status gui/` 为空、suite 恢复 28/28。

---

## 4. 回归门禁（2026-11-30，本机实跑，HEAD `70bd112`）

| 门禁 | 命令 | 结果 |
|---|---|---|
| GUI typecheck | `cd gui && npm run typecheck` | 两个 tsconfig 均 0 错，exit 0 |
| GUI 布局套件 | `cd gui && npm run test:layout` | 16/16，exit 0 |
| GUI 聊天套件 | `cd gui && npm run test:chat` | 225/225，exit 0 |
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)`，exit 0 |
| 后端测试 | `npm test` | **275 tests / 274 pass / 1 fail** |

唯一失败仍是既有 P0-1 环境项：`test/security-isolation.test.js:180`（本机断言点 `:285`）——
本环境 `TEMP/TMP` 指向仓库内 `.tmp-sandbox`，与用例“临时目录必须在仓库外”冲突，
与 `gui/` 改动无关；失败集合与卡面基线 **275/274/1** 完全一致，无新增失败。

---

## 5. 范围与约束核对

- 提交恰 3 文件：`gui/src/lib/chat-receipts.ts`、`gui/test/phase2-5-receipts.test.ts`、本卡证据文档。
- 未改：`src/`（`receipts.js`/`messages.js`/store/schema）、`gui/src/types.ts`、`gui/src/lib/chat.ts`、
  `MessageReceipts.tsx`、`ChatMembersDrawer.tsx`、2.3 队列/held 展示、`docs/CHAT_BACKEND.md`、
  `README.md`、`engine.env`、token。
- 未 push、未重启引擎、未安装 app.asar。评审本身只新增本文件。
- 评审期间工作树 `gui/` 干净（无 dsh 并行未提交改动），HEAD 为目标提交 `70bd112`。

---

## 6. 非阻塞观察（不影响 PASS，无需本卡返工）

1. **前端分支比后端多覆盖“引擎声明失败词”**：`isReceiptFailureState(declared)` 提前于传输词判断。
   这是 `receipts[]` 行（带 `state`）所必需的，且不构成顺序冲突；本卡未扩大范围。
2. **`ack_source` 单独存在即判 `delivered`（E-F2）** 本卡未动，属既有边界；写 `ack_source` 的引擎
   路径同时写 `acked_at`，实际不触发。若后续收口可再评估。
3. **聚合 E-R9**（“一失败 + 一未确认 → 取 `queued`”）语义保持不变，本卡只改单行派生，未触聚合。

结论：**E-R6 PASS，收口完成，0 blocker。**

---

## 7. 二次独立复核（task `22fcb847`，2026-11-30）

本地 HEAD 已包含本文件（`b4efb7a`，docs-only，代码仍为 `70bd112`）。本节是另一次**独立实跑**的
复核记录，结论与上文一致：**PASS，0 blocker，0 新增 errata**。

- **仓库外探针**（`C:\Claude\tmp-er6-verify\`，跑完已删除）：直接 import 真实
  `gui/src/lib/chat.ts#normalizeMessage`、`gui/src/lib/chat-receipts.ts` 与
  `src/receipts.js#deriveReceiptState`，6/6 项通过：
  - `receipts[]` read-then-held → `held`、`messageReceipts=[]`、`failedReceipts=[held, actionable=false]`、聚合 `held`；
  - `receipts[]` read-then-failed → `failed`、无 chip、聚合 `failed`；
  - `deliveries[]` transport-only `held/failed/dead_letter/skipped` + `read_at` → 失败态，不进 chip；
  - `retry + read_at` → `read`（label 已读，`failedReceipts=[]`）；
  - 四态正常路径（裸 `status=delivered` → `queued`、`receipt_state=delivered` → `delivered`、
    `read_at` → `read`、`replied_at` → `replied`、`status=failed + replied_at` → `replied`）不变；
  - 前后端派生矩阵：10 种 `status` × 8 种时间戳/声明组合（去掉“空行”这一项前端刻意返回
    `null` 的非投递输入，共 79 组）逐组 `deriveReceiptState === receiptStateOf`，0 处不一致。
- **渲染路径**：`MessageBubble.tsx:581` → `MessageReceipts.tsx:47` 只渲染 `messageReceipts()`；
  失败行 `actionable=false` 被排除，2.3 的 `MessageBubble.tsx:498-551` 暂停横幅仍按
  `deliveries[].status==='held'` 独立显示——两条事实分处两线，不再并存“已读”chip。
- **门禁（本机实跑，HEAD `b4efb7a`，代码 `70bd112`）**：
  GUI typecheck **0 错**（两个 tsconfig，exit 0）；GUI layout **16/16**、chat **225/225**
  （合计 **241/241**，exit 0）；后端 typecheck `checked 65 JavaScript files; 0 failure(s)`；
  后端 `npm test` **275 tests / 274 pass / 1 fail**，唯一失败为既有 P0-1 环境项
  `test/security-isolation.test.js:285`（`TEMP` 指向仓库内 `.tmp-sandbox`，`notStrictEqual` 路径相同），
  失败集合与基线完全一致，无新增失败。
- **变异测试（独立重做）**：同工作树临时把 `receiptStateOf()` 恢复为“`read_at` 先于失败态”，
  2.5 suite 变为 **28 tests / 25 pass / 3 fail**，3 条恰为 E-R6 的 read-then-held / read-then-failed /
  transport-only 用例；`retry` 与四态用例仍绿。`git checkout` 还原后文件哈希
  `a8018900106f979d5c23e82c5523c7e386618ad0f2303e7526dce0894d642380` 与修复版一致，
  `git status gui/ src/` 干净。
- **范围**：未 push、未重启引擎、未安装 app.asar、未改 engine.env/token；后端 `src/` 一行未动。

结论（二次复核）：**E-R6 PASS，0 blocker，0 新增 errata。**