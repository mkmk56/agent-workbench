# Phase 2 最后一批（dsh）— 2.5 前端：四态回执展示

- 日期：2026-11-29
- 分支：`gui/group-chat-upgrade`
- 基线：`47666a6`（Claude 的 2.5 后端 E-1/E-2 收口提交；2.1+2.2、2.6、2.3+2.4、2.7、2.5 后端、2.3 前端均已完成并交叉评审 PASS）
- 本次提交：见本文件所在提交
- 约束：未 push、未重启引擎、未安装 app.asar、未修改 engine.env / token
- 卡面：2.5 前端（四态回执展示）；产品文案按后端已更新的口径

## 1. 验收目标与结论

| 验收项 | 结论 | 证据 |
|---|---|---|
| queued/delivered/read/replied 四态在界面上分开显示 | PASS | 气泡下新增按接收方排列的四个独立回执 chip（未确认/已送达/已读/已回复），不再是一个笼统状态词 |
| 按接收方展示 | PASS | 每个 recipient 一枚 chip（`回执 · Claude 已送达 · dsh 未确认`）；两个 agent 不会合并成一句 |
| **无接收方确认不显示 delivered** | PASS | `receiptStateOf` 只认 `acked_at`/`ack_source`/引擎声明的里程碑；裸 `status='delivered'` 的历史行降级为“未确认” |
| 每条消息的回执状态可查 | PASS | chip 的 `title` 给出确认时间/来源、已读时间、回复时间、投递通道；`data-receipt-state` 便于检查器读取；成员抽屉另有 `chat_status.receipts` 四态汇总 |
| 四态可区分 | PASS | 四态各自 label/颜色/说明；`receiptRank` 固定推进顺序，聚合取“最不先进”的接收方 |
| 与 2.3 的队列/held 展示不冲突 | PASS | held/failed/skipped 不进入四态 chip（2.3 的“已暂停 + 原因”与群级 warning 横幅继续拥有该语义）；回执事实与消息结论事实分两处显示 |
| 产品文案按后端口径 | PASS | 用词与 `docs/CHAT_BACKEND.md` §7 一致：“创建任务/排队不算送达”“已送达 = 接收方执行器 ACK”“已读 = 通过读取面拉取”“已回复 = reply_to 或任务结论” |
| 后端/GUI 回归无新增失败 | PASS | 后端 typecheck 0；后端 273/272/1（唯一失败为既有 P0-1 环境项）；GUI typecheck 0；GUI `test:chat` 218/218（基线 197 + 本卡 21） |

## 2. 实现

### 2.1 数据来源（全部是 2.5 后端已返回的字段，前端不推导）

- `list_chat_messages` / `chat_get_context`：每行 `receipt_state`（消息级聚合）与
  `receipts[]`（按接收方的 `agent/state/status/mode/acked_at/ack_source/read_at/replied_at`）。
- `chat_status.receipts`：`{ agent: { state: count } }` 四态汇总。
- `describeMessage().deliveries[]`：带 `receipt_state/acked_at/ack_source/read_at/replied_at`
  的传输行（旧引擎或旧 payload 的回退路径）。

`gui/src/lib/chat.ts` 做了逐字段直读，不做任何“看起来像送达就填 delivered”的推断：

- `normalizeDelivery` 增加 `receipt_state/acked_at/ack_source/read_at/replied_at/task_id`。
- 新增 `normalizeReceipt`：引擎的 `state` 为准；若 payload 只带传输 `status`，保留它但
  不把它当四态（交给 helper 降级/透传）。未知 agent 或缺字段的行直接丢弃，不猜。
- `normalizeMessage` 增加消息级 `receipt_state` 与 `receipts[]`。
- `normalizeChatStatus` 增加 `receipts`；新增 `normalizeReceiptCounts`。
- 类型：`ChatReceipt`、`ChatMessage.receipt_state/receipts`、`ChatDelivery` 的回执字段、
  `ChatStatusPayload.receipts`。

### 2.2 纯函数模型 `gui/src/lib/chat-receipts.ts`（无 React / DOM，可单测）

核心规则（对应卡面“无接收方确认不显示 delivered”）：

1. `receiptStateOf`：`replied_at/read_at/acked_at` 与引擎声明的 `receipt_state/state`
   优先；裸传输 `status` **只能**说明“仍在等待/失败/可见”，**永远不能**把行升级成
   `delivered`。历史 `status='delivered'` 且无 ACK 凭据 → “未确认”。
2. 失败词 `held/failed/skipped` 原样透传，`visible/stored` 不参与回执；
   `held` 绝不显示成“排队中”或“已送达”。
3. `perRecipientReceipts`：`message.receipts` 优先，`deliveries[]` 回退；同一 agent 去重。
4. `messageReceipts`（气泡四态 chip）只含四态；`failedReceipts` 单独暴露暂停/失败的接收方。
5. `messageReceiptState`：聚合取最不先进的接收方，两个接收方不会因一个 ACK 就整条显示已送达；
   全部失败时返回失败词。
6. `chatReceiptSummary`：`chat_status.receipts` 只统计四态（held/failed 留给 2.3 横幅），
   空 agent 隐藏，totals 汇总。
7. `receiptMeta`：`未确认 / 已送达 / 已读 / 已回复` + 一句边界说明；
   `ackSourceLabel` 把 `executor/pty/reply/read/legacy-unverified` 译成人话，
   未知来源原样透传（新状态不会被隐藏）。
8. `legacy_unverified`：迁移回填的 `ack_source='legacy-unverified'` 行显示“旧记录”角标，
   不把历史数据冒充成真实 ACK。

### 2.3 界面接线

- 气泡（`MessageBubble` → 新组件 `MessageReceipts`）：在正文气泡下方、操作按钮上方渲染
  `回执 · <接收方> <状态>` chip 行；tooltip 给出确认时间/来源、已读、回复、投递通道。
  无四态回执（用户消息、observer 行、只有暂停/失败）时整行不渲染。
- 成员抽屉（`ChatMembersDrawer`）：每条成员行加 `回执 · 已回复 2 · 已读 1 · …`
  （`chat_status.receipts` 按 agent 汇总，隐藏 0）。群级汇总放在抽屉，是因为消息流已按
  接收方展示逐条事实，避免同一数字在聊天头部再占一条横幅。
- 群聊页（`ChatPage`）：把 `status.receipts` 传入抽屉。
- 样式：`chat.css` 新增 `.chat-receipts/.chat-receipt--{queued,delivered,read,replied}`
  （四态各自的边框/底色用既有 success/info/neutral token，兼容明暗两套主题）；
  `chat-phase4.css` 新增 `.members-drawer__receipts`。

### 2.4 与 2.3 的边界（不冲突的根据）

2.3 已经拥有“投递/队列”事实：`排队中/已暂停/投递失败`、队列横幅、暂停原因行。
2.5 只增加“回执”事实，二者在 UI 上分处两行、用词不同：

| 事实 | 载体 | 用词 |
|---|---|---|
| 传输状态（2.3） | 气泡头部状态词 + held 原因行 + 群级横幅 | 排队中 / 已暂停 / 投递失败 |
| 强回执（2.5） | 气泡下方“回执”chip 行 + 成员抽屉计数 | 未确认 / 已送达 / 已读 / 已回复 |

特别地：held/failed 的接收方**不**出现在四态 chip 行里，因此不会出现“已暂停”同时又
“未确认/排队中”的双重表述；消息级 held 仍然由 2.3 的 warning 行/横幅表达。

### 2.5 产品文案

`README.md`、`docs/CHAT_BACKEND.md`、工具描述（`src/tools.js`）已由 2.5 后端卡更新为
强回执口径，本卡不改后端文档，只保证 GUI 用词逐条对齐：

- “未确认”的说明明确写“创建任务/排队不算送达”；
- “已送达”的说明明确写“接收方执行器已确认接手（ACK）；不等于已读或已回复”；
- “已读/已回复”分别对应读取面与 `reply_to`/任务结论；
- 旧数据角标“旧记录”对应 `legacy-unverified`。

## 3. 测试

新增 `gui/test/phase2-5-receipts.test.ts`（21 条，已加入 `gui/package.json` 的 `test:chat`）：

1. 裸传输状态不升级为 delivered（`delivered/dispatched/sent` → 未确认）。
2. `acked_at/ack_source` 或引擎声明才产生 delivered。
3. 四态推进顺序与 `receiptRank` 单调。
4. held/failed/dead_letter/skipped/visible 透传，空行返回 null。
5. 四态中文 label 与边界说明（含“创建任务”“ACK”字样）。
6. 两个接收方各一枚 chip，聚合取最不先进（一个 ACK 不等于整条已送达）。
7. 旧引擎 `status='delivered'` 无凭据 → 未确认。
8. `receipts[]` 优先于 `deliveries[]`。
9. 同一接收方去重。
10. held 接收方不进入四态行，但 `failedReceipts` 与消息聚合仍报暂停。
11. 混合派发（一个已送达、一个 held）四态行只显示已送达。
12. `legacy-unverified` 回填被标记，详情字段完整。
13. 无有效回执（visible/stored）时 chip 与聚合都为 null。
14. `list_chat_messages` 行解析：`receipt_state`、`receipts[]`、ACK 字段、`task_id` 全保留。
15. 未知接收方被丢弃；只有传输词的行仍按规则降级（不猜成 delivered）。
16. `chat_status.receipts` 归一化（失败词原样透传）。
17. 汇总隐藏空 agent，不把 held/failed 计入四态。
18. `formatReceiptCounts` 新→旧排序、隐藏 0。
19. 成员行到回执键的映射（`agent_claude → claude`、`participant_id` 优先）。
20. 四态顺序常量与 chip 渲染顺序一致。
21. `ackSourceLabel` 翻译已知来源、原样透传未知来源。

## 4. 回归证据（2026-11-29，本机）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)`，exit 0 |
| 后端测试 | `npm test` | **273 / 272 pass / 1 fail**，唯一失败为既有 P0-1（`test/security-isolation.test.js:285`，`.tmp-sandbox` 环境项），无新增失败 |
| GUI typecheck | `cd gui && npm run typecheck` | 两个 tsconfig 均 0 错，exit 0 |
| GUI 测试 | `cd gui && npm test` | `test:layout` 16/16；`test:chat` **218/218**（基线 197 + 本卡 21），exit 0 |
| 渲染构建 | `cd gui && npm run build:renderer` | vite 构建成功（CSS 461.67 kB 正常产出），exit 0 |

基线说明：本卡开工时 HEAD 已是 `47666a6`（Claude 的 2.5 E-1/E-2 收口，含 2 条新回归用例），
因此后端基线从卡面的 `271/270/1` 变为 `273/272/1`；失败集合仍只有既有 P0-1，未新增。

注：P0-1 是已知环境项（安全隔离用例要求沙箱路径与仓库路径不同，本机
`C:\Claude\agent-workbench` 下该断言失败），与本次前端改动无关，未修改该用例。

## 5. 已知限制

- 未启动 Electron 做像素级/截图验收（与 2.3 前端卡一致的做法）：本次门禁是
  typecheck + 21 条纯函数用例 + 渲染构建；样式使用既有 token，未引入新颜色。
- 未连真实引擎做端到端演示：GUI 不重启、不安装 app.asar。四态数据均按 2.5 后端
  已固定的 payload 形状构造用例覆盖。
- 成员抽屉的群级计数按 agent 聚合（`chat_status.receipts` 的既定口径），不在抽屉里
  展开到消息级；消息级明细在气泡 chip 与其 tooltip。
- 没有为回执行增加独立倒计时/刷新控件：沿用群聊页既有轮询刷新。
- 回执 chip 只画四态；暂停/失败接收方继续由 2.3 的 surface 表达（这是刻意的边界，
  避免同一行两种说法）。

## 6. 变更文件

- 新增：`gui/src/lib/chat-receipts.ts`、`gui/src/components/MessageReceipts.tsx`、
  `gui/test/phase2-5-receipts.test.ts`、本文件。
- 修改：`gui/src/types.ts`、`gui/src/lib/chat.ts`、`gui/src/components/MessageBubble.tsx`、
  `gui/src/components/ChatMembersDrawer.tsx`、`gui/src/pages/ChatPage.tsx`、
  `gui/src/styles/chat.css`、`gui/src/styles/chat-phase4.css`、`gui/package.json`。
- 未改：`src/` 后端、`docs/CHAT_BACKEND.md`、`README.md`（2.5 后端卡已更新文案）。