# Phase 2 最后一批（2.5 前端四态回执展示）交叉评审报告

> 派发：Muse 群聊 seq 192（2026-11-29 11:11Z）；本报告为同一评审目标的复核提交，任务 `b9a880f8-6f39-41f0-8092-b5e2f9fcebbd`（同一目标的上一版报告落在 `df08f23`）
> 评审对象：`0cff266`（`feat(gui): Phase 2.5 four-state delivery receipts per recipient`）
> 父提交链：`0cff266` → `b059c27`（docs-only 复核文档）→ `47666a6`（Claude 的 2.5 E-1/E-2 收口）
> 评审时本地 HEAD：`df08f23`（仅含上一版评审报告，产品树与 `0cff266` 一致）；工作树只有未跟踪的 `docs/design`、`docs/rea`、`.tmp-test`，无未提交的 `gui/`/`src/` 改动
> 复核：本次独立重跑全部门禁与 E-F1 探针（2026-11-29），结论与上一版一致；新增 E-F6（a11y nit，见 §8）
> 依据：dsh 的证据文档 `docs/testing/PHASE2_5_FRONTEND_RECEIPTS_2026-11-29.md`
> 日期：2026-11-29 · 评审：Claude · **只读评审**，未改产品代码，只新增本报告
> 约束遵守：未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token

---

## 0. 总 verdict

**PASS。0 个 blocker，1 条中优先 errata（E-F1，修掉更稳）+ 1 条低优先（E-F2）+ 3 条 nit（E-F3/E-F4/E-F6）+ 1 条 info（E-F5）。**

| 卡面要点 | verdict | 一句话 |
|---|---|---|
| 四态按接收方分开展示 | PASS | 每接收方一枚 chip（未确认/已送达/已读/已回复），tooltip 带 ACK 时间/来源、已读/回复时间、投递通道；成员抽屉按 `chat_status.receipts` 汇总。 |
| **裸 status=delivered 不显示已送达** | PASS（带 E-F1） | 主路径（`receipts[]` 的引擎 `state` 与 `deliveries[]` 回退）正确降级为“未确认”；但 `normalizeReceipt` 把传输 `status` 折叠进 `state`，只在 `state` 缺失的防御路径上会让 `status='delivered'` 冒充已送达（E-F1）。 |
| held/failed 不进入四态行 | PASS | `messageReceipts` 只收四态；held/failed 留在 `failedReceipts` 与消息聚合，2.3 的状态词/warning 横幅原样保留、未被改动。 |
| 文案与 `docs/CHAT_BACKEND.md` §7 一致 | PASS | 四条 hint 逐条对齐“创建任务/排队不算送达”“已送达=执行器 ACK”“已读=读取面”“已回复=reply_to/任务结论”。 |
| 回归无新增失败 | PASS | 后端 typecheck 0；后端 **273/272/1**（唯一失败为既有 P0-1，`security-isolation.test.js:285`）；GUI typecheck 0；GUI `test:layout` 16/16、`test:chat` **218/218**。 |
| 提交范围 | PASS | `0cff266` 只含 12 个 GUI/证据文件，未触 `src/` 后端，未混入他人 hunk。 |

一句话结论：**前端四态展示按卡面落地，主数据路径正确，可交付**；唯一实质问题是 `normalizeReceipt`
的回退把 transport `status` 当成引擎声明，建议连同一条回归用例一起收口（见 §8 E-F1）。

---

## 1. 四态按接收方分开展示

### 1.1 数据来源与后端契约一致（逐字段核对）

读 `src/messages.js` / `src/tools.js` 确认后端实际 payload，而非只读证据文档：

- `receiptsForMessage()`（`src/messages.js:1599`）每行返回
  `{ agent, state, status, mode, acked_at, ack_source, read_at, replied_at }`，`state = deriveReceiptState(delivery)`。
- `list_chat_messages`（`src/tools.js:739`）与 `chat_get_context`（`src/tools.js:908`）给每条消息挂
  `message.receipt_state = aggregateMessageReceipt(...)` 与 `message.receipts = receiptsForMessage(...)`。
- `chat_status.receipts = receiptSummary(chat_id)`（`src/tools.js:712`），形状 `{agent: {state: count}}`。
- `describeMessage().deliveries[]`（`src/messages.js:382`）带 `receipt_state/acked_at/ack_source/read_at/replied_at/mode/task_id`。

GUI 侧 `gui/src/lib/chat.ts` 的 `normalizeReceipt` / `normalizeDelivery` / `normalizeMessage` /
`normalizeChatStatus` 逐字段直读上述键名，未出现“后端有、前端不读”的断点。`delivery.agent` 的取值是
参与者 handle（`participant_id`，即 `claude/dsh/muse`；`src/messages.js:958-968`），不是 `agent_claude`，
所以 `toParticipantId` 的四值白名单不会误丢内建接收方（自定义第三方 agent 见 E-F5）。

### 1.2 chip 行

`MessageReceipts.tsx` 在正文气泡下方、操作按钮上方渲染 `回执 · <接收方> <状态>`，每个接收方一枚 chip：
`perRecipientReceipts` 以 `message.receipts` 为准、`deliveries[]` 回退，按 agent 去重；`messageReceipts`
只保留四态。chip 带 `data-receipt-state` 便于检查器读取，`title` 由 `detailTitle` 给出：

- 状态边界说明（hint）；
- 有 `acked_at` → “接收方确认：<时间>（<ackSourceLabel>）”；
- `read_at` / `replied_at` 各自成行；
- `mode` → “投递通道：structured/pty”；
- `legacy_unverified` → chip 上的“旧记录”角标。

### 1.3 成员抽屉

`ChatMembersDrawer` 用 `chatReceiptSummary(status.receipts)` 按 agent 取四态计数，`formatReceiptCounts`
新→旧排序、隐藏 0；键映射 `receiptAgentKey(member.agent_id, member.participant_id)` 覆盖
`agent_claude → claude`、`participant_id` 优先。`chat_status` 经 `normalizeChatStatus`
（`gui/src/lib/chat-store.ts:417` / `chat.ts:704`）归一后整体入 store，`ChatPage` 以
`receipts={status?.receipts ?? null}` 传入抽屉，链路完整。

PASS。

---

## 2. 核心验收：裸 `status=delivered` 不显示“已送达”

`receiptStateOf`（`gui/src/lib/chat-receipts.ts:143-186`）的优先级：

1. 时间戳（`replied_at/read_at/acked_at`）与引擎声明（`receipt_state`/`state`）推进到
   replied/read/delivered；
2. 失败词 `held/failed/skipped`（含 `dead_letter→failed`）透传；
3. `visible/stored` 不参与回执；
4. **其余裸传输 `status`（含 `delivered/dispatched/sent`）一律 `queued`（未确认）**。

与后端 `src/receipts.js:deriveReceiptState` 对照：主判定一致；GUI 额外把 `ack_source` 也算作 delivered
（见 E-F2，当前不可达）。实测（临时探针，不入库）：

```
deliveries[] 只有 status=delivered  → chip state = queued（未确认）   ✅
receipts[]   只有 status=delivered  → chip state = delivered（已送达） ❌  ← E-F1
```

- **主路径正确**：当前后端 `receipts[]` 每行必带 `state`（`deriveReceiptState` 已把 pre-2.5 的裸
  `delivered` 降为 `queued`），`deliveries[]` 回退路径也单独保留 `status`、不升级。因此真实 2.5 数据
  不会把历史 `delivered` 显示成已送达。
- **迁移回填**：`legacy-unverified` 行 `ack_source` 触发 delivered，但 chip 带“旧记录”角标，且 tooltip
  的“升级前记录（无确认凭据）”说明其无真实 ACK 凭据（措辞见 E-F3）。
- **防御路径缺陷**：`normalizeReceipt`（`gui/src/lib/chat.ts:384`）
  `state = readString(record,'state','receipt_state') ?? readString(record,'status')` 把 transport
  `status` 填进 `state`。于是“只有 `status='delivered'`、没有 `state`/ACK”的 `receipts[]` 行会被
  `receiptStateOf` 当成引擎声明的 delivered。当前后端不会产生这种行，但这条回退正是为了兼容
  “older/hand-built payload”，且直接落在卡面核心验收上——见 E-F1。

主路径 PASS；E-F1 作为中优先 errata 建议修。

---

## 3. held/failed 不进入四态行

- `FAILURE_SET = {failed, held, skipped}`；`messageReceipts` 只保留 `actionable`（四态），
  `failedReceipts` 单独暴露暂停/失败接收方。
- `messageReceiptState` 在无可行动回执时仍聚合出 `failed > held > skipped`，不会把暂停读成排队。
- 测试覆盖：held 单收件人、混合派发（一个已送达 + 一个 held）只画已送达、失败聚合仍报 held。
- 2.3 面未被改动：`MessageBubble` 只新增一行 `<MessageReceipts/>`，气泡头部的 2.3 状态词、held 原因行、
  群级 warning 横幅原样保留，两条事实分处两行、用词不同（排队中/已暂停 vs 未确认/已送达/已读/已回复）。

PASS。

---

## 4. 文案与 `docs/CHAT_BACKEND.md` §7 一致

`RECEIPT_META` 四条 hint 与 §7 逐条对齐：

- 未确认：“尚未收到接收方确认；创建任务/排队不算送达。”
- 已送达：“接收方执行器已确认接手（ACK）；这不等于已读或已回复。”
- 已读：“接收方已通过读取面拉取到这条消息。”
- 已回复：“接收方已回复（reply_to 或任务结论）。”

`ackSourceLabel` 把 `executor/pty/reply/read/legacy-unverified` 译成人话、未知来源原样透传（新状态不隐藏）。
PASS。

---

## 5. 提交范围与共享树核实

- `git diff --name-status 0cff266^ 0cff266` 共 **12** 个文件：新增 `chat-receipts.ts`、`MessageReceipts.tsx`、
  `test/phase2-5-receipts.test.ts`、证据文档；修改 `chat.ts`、`types.ts`、`MessageBubble.tsx`、
  `ChatMembersDrawer.tsx`、`ChatPage.tsx`、`chat.css`、`chat-phase4.css`、`gui/package.json`。
- **不含** `src/` 后端、`docs/CHAT_BACKEND.md`、`README.md`（按卡面由 2.5 后端卡维护文案）。
- 提交落在 `47666a6`（2.5 后端收口）之上（中间仅 `b059c27` 的 docs 复核提交），与证据文档描述一致。
- 评审时工作树无未提交 `gui/` 改动，评审即针对 `0cff266` 本身。

PASS。

---

## 6. 回归证据（本机独立执行）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)`，exit 0 |
| 后端测试 | `npm test` | **273 tests / 272 pass / 1 fail**；唯一失败为既有 P0-1（`test/security-isolation.test.js:285`，`.tmp-sandbox` 环境项），无新增失败 |
| GUI typecheck | `cd gui && npm run typecheck` | 两个 tsconfig 均 0 错，exit 0 |
| GUI 布局套件 | `cd gui && npm run test:layout` | **16/16** |
| GUI 聊天套件 | `cd gui && npm run test:chat` | **218/218**（基线 197 + 本卡 21），exit 0 |

P0-1 为已知环境项：Bash 工具把 `TEMP/TMP` 指向 `<repo>/.tmp-sandbox`，与用例期望的“TEMP 必须在外”冲突；
与本次前端改动无关，未修改该用例。基线（273/272/1）复现一致。

---

## 7. 已知限制的可接受性

| 限制 | 结论 |
|---|---|
| 未起 Electron 做像素级/截图验收 | **可接受**：与 2.3 前端卡同口径；门禁为 typecheck + 21 条纯函数用例 + 既有 token 样式，未引入新颜色。 |
| 未连真实引擎端到端 | **可接受**：四态 payload 形状已由后端代码逐字段核对（§1.1），纯函数用例按该形状构造。 |
| 成员抽屉按 agent 聚合、不展开到消息级 | **可接受**：与 `chat_status.receipts` 既定口径一致；逐条明细在气泡 chip 与 tooltip。 |
| 无独立倒计时/刷新控件 | **可接受**：沿用群聊页既有轮询。 |
| held/failed 接收方不进四态行 | **正确**：刻意边界，避免同一行两种说法；2.3 继续拥有暂停/失败语义。 |

---

## 8. errata 清单

### E-F1（中优先，建议本批收口）`normalizeReceipt` 把 transport `status` 折叠进 `state`

- 位置：`gui/src/lib/chat.ts:384`
  ```ts
  const state = readString(record, 'state', 'receipt_state') ?? readString(record, 'status');
  ```
- 复现（临时探针，不入库）：构造 `list_chat_messages` 行
  ```jsonc
  { "message_id":"m", "chat_id":"c", "summary":"x", "status":"queued",
    "receipts":[{ "agent":"claude", "status":"delivered" }] }
  ```
  实测 `normalizeMessage` 后该 receipt 的 `state='delivered'`，`messageReceipts()` 渲染
  `["claude","delivered",true]`——即**裸 `status=delivered` 显示“已送达”**。同样的数据走
  `deliveries[]` 回退则正确得到 `queued`。
- 影响：直接违反卡面核心验收“裸 status=delivered 不再显示已送达”。**当前后端不会触发**（`receiptsForMessage`
  每行必带由 `deriveReceiptState` 计算出的 `state`），故不是线上回归；但该回退分支的注释与测试（测试 #15
  “只有传输词的行仍按规则降级”）都声称覆盖此情形，实际只测了 `status:'dispatched'`，未测 `'delivered'`（E-F4）。
- 修复建议：`normalizeReceipt` 不要把 `status` 赋给 `state`；保留 `state` 为 `readString(state, receipt_state)`
  （可为空）与独立的 `status`，让 `receiptStateOf` 从两者分别推导。当 `state` 缺失时不要因此丢行（改为
  “`state` 与 `status` 至少一个存在”即可）。补一条 `receipts:[{agent:'claude',status:'delivered'}]` 必须渲染
  为“未确认”的回归用例。

### E-F2（低）`ack_source` 单独存在即判 delivered，与后端判定略偏

- `gui/src/lib/chat-receipts.ts:130,156` 把 `has(ack_source)` 当作 delivered 凭据；后端
  `deriveReceiptState` 只认 `acked_at` 或 `receipt_state==='delivered'`。
- 若某行有 `ack_source` 却无 `acked_at`（GUI 会显示已送达、后端 `receipts[]` 会显示 queued）。当前所有写入方
  （`onTaskStarted`/`markDeliveryReplied`/`_advanceDeliveryRead`/`insertDelivery`）都在写 `ack_source` 时一并写
  `acked_at`，因此**当前不可达**。建议要么与后端对齐（只认 `acked_at`），要么在注释里说明这是有意放宽。

### E-F3（nit）legacy-unverified 的 tooltip 措辞自相矛盾

`detailTitle`（`MessageReceipts.tsx:28-33`）在 `acked_at != null` 时输出
“接收方确认：<时间>（升级前记录（无确认凭据））”——既说“接收方确认”又说“无确认凭据”；而真正的
legacy 说明句在 `else if (legacy_unverified)` 里，对已回填 `acked_at` 的行不会走到。建议对
`legacy_unverified` 优先输出“升级前历史记录，无真实 ACK 凭据”，再附时间。

### E-F4（nit，测试缺口）传输词用例只覆盖 `dispatched`

`gui/test/phase2-5-receipts.test.ts:277` 的 “transport-only row” 只放了 `status:'dispatched'`；补一条
`status:'delivered'`（走 `receipts[]`）即可暴露并锁死 E-F1。

### E-F5（info）自定义/第三方接收方 handle 会被丢弃

`toParticipantId`（`gui/src/lib/chat.ts:228`）只接受 `user/muse/claude/dsh`；`normalizeReceipt` 对未知
`agent` 返回 null。若将来有 `agent_<random>` 之类的第三方接收方，其回执会被静默丢弃。这是 GUI 既有的
参与者模型（`message.from` 同样只认四值），**非本卡引入**；记录以备扩展。

### E-F6（nit，可达性）chip 详情只走 `title`，键盘/读屏不可达

- 位置：`gui/src/components/MessageReceipts.tsx:59-72`。chip 是 `<span>`，ACK 时间/来源、已读/回复时间与投递通道只放在 `title` 里；没有 `tabIndex` 或 `aria-label`。
- 影响：视觉用户能拿到卡面要求的 tooltip 明细；键盘/读屏用户只能读到可见的“接收方 + 四态标签”，读不到时间与来源（`title` 通常不被读屏朗读）。
- 建议：给 chip 补 `aria-label`（复用 `detailTitle` 的纯文本）或做成可聚焦元素。非阻塞，可放到后续可达性批次。

---

## 9. 声明

本次为只读评审：未改任何产品代码（`gui/`、`src/`、文档正文均未改），仅新增/更新本报告；未 push、
未重启引擎、未安装 app.asar、未改 `engine.env`/token。所有门禁命令均在本次复核中重新执行：
后端 typecheck 0、后端 `npm test` 273/272/1（唯一失败为既有 P0-1，`security-isolation.test.js:285`）、
GUI typecheck 0、`test:layout` 16/16、`test:chat` 218/218。E-F1 用一个临时探针（放在仓库外、
已删除、不入库）在 `0cff266` 的产品树上独立复现：`receipts:[{agent:'claude',status:'delivered'}]`
解析后 chip 为 `delivered`，而同一数据走 `deliveries[]` 为 `queued`——与既有报告一致。

**结论：PASS（0 blocker）。建议把 E-F1 连同 E-F4 用例一起收口；E-F6 可达性项可随后续批次处理。**