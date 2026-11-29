# Phase 2 收口（dsh）— 2.5 前端 errata E-F1：回执归一化口径

- 日期：2026-11-29
- 分支：`gui/group-chat-upgrade`（只改本地分支）
- 卡面基线：`09ebeaa`（Phase 2 最后一批及交叉评审均已 PASS）
- 实际父提交：`e862fe6`（同批收口的 E-R1 修复，由 Claude 在本次开工期间提交；本卡提交落在它之上，避免覆盖他人改动）
- 本次提交：见本文件所在提交（仅 4 个文件：`gui/src/lib/chat.ts`、`gui/src/types.ts`、`gui/test/phase2-5-receipts.test.ts`、本文件）
- 约束：未 push、未重启引擎、未安装 app.asar、未修改 engine.env / token
- 修复来源：Claude 交叉评审报告 `docs/upgrade/XREVIEW_P2_5_FRONTEND_RECEIPTS_2026-11-29.md` §8 E-F1（中优先，非 blocker）

## 1. 问题与根因

`normalizeReceipt()`（`gui/src/lib/chat.ts:375`）把 transport `status` 折叠进回执 `state`：

```ts
const state = readString(record, 'state', 'receipt_state') ?? readString(record, 'status');
```

于是 `list_chat_messages` / `chat_get_context` 的 `receipts[]` 行只要**没有显式 `receipt_state`/`state`**，
它的传输词就会冒充引擎声明的回执态：`{ agent: 'claude', status: 'delivered' }` 被解析成
`state = 'delivered'`，`receiptStateOf()` 据此显示“已送达”。这违反卡面核心验收
“无接收方确认不显示 delivered”；同样的数据走 `deliveries[]` 回退路径则正确降级为“未确认”，
两条路径口径不一致。

当前后端 `receiptsForMessage()` 每行必带 `deriveReceiptState()` 算出的 `state`，所以**线上主路径不会触发**；
但这条回退正是为兼容 older/hand-built payload 而写的，且落在核心验收上，故按卡面收口。

## 2. 修复

### 2.1 `gui/src/lib/chat.ts` — 不拿传输态顶替回执态

```ts
// 引擎发 `state`（已由 ACK 凭据派生）；transport `status` 是另一件事，单独保留。
// 折叠进 `state` 会让裸 `status='delivered'` 冒充接收方 ACK（E-F1）。
const state = readString(record, 'state', 'receipt_state');
const status = readString(record, 'status');
if (state == null && status == null) {
  return null;            // 只有两者都缺才丢行（不再因 state 缺失丢行）
}
return {
  agent,
  state,                  // 可为 null：不伪造引擎声明
  status: status ?? state ?? '',
  ...
};
```

- 只有 `state`、没有 `status` 的行仍然保留（修复前的 `if (state == null) return null` 会把它误丢）；
- 只有 `status` 的行保留 `status`，`state` 保持 `null`，由 `receiptStateOf()` 按既有规则处理
  （裸 `delivered/dispatched/sent` → 未确认；`held/failed/skipped` 透传）；
- `receiptStateOf()`、`MessageReceipts`、成员抽屉聚合、2.3 队列展示均未改动逻辑。

### 2.2 `gui/src/types.ts` — 类型如实表达

`ChatReceipt.state` 由 `string` 改为 `string | null`，注释写明：缺失即“无显式引擎声明”，
传输 `status` 是另一事实，**永远不折回 `state`**。

### 2.3 与 E-F2 的边界（本卡不扩大范围）

E-F2（`ack_source` 单独存在即判 delivered，与后端只认 `acked_at` 略偏）本次不改：卡面只派发 E-F1，
且该分支当前不可达（所有写 `ack_source` 的路径都同时写 `acked_at`）。已记录，留待后续批次。

## 3. 验收证据

### 3.1 临时探针（仓库外临时目录，两份 `gui/src` 副本，跑完已删除、不入库）

同一份 payload：`{ message_id:'m', chat_id:'c', summary:'x', status:'queued', receipts:[{ agent:'claude', status:'delivered' }] }`

| 代码版本 | `receipts[0].state` | chip（agent / state / status / label） |
|---|---|---|
| 修复前（`09ebeaa` 的 `chat.ts`） | `"delivered"` | `claude / delivered / delivered / 已送达` ❌ |
| 修复后（本次工作树） | `null` | `claude / queued / delivered / 未确认` ✅ |

即：无显式 `state` 时不再把 `status` 当回执态；chip 显示“未确认”，而传输词仍可在详情里查到。

### 3.2 回归用例（`gui/test/phase2-5-receipts.test.ts`，+2 条，共 23 条）

1. `a receipts[] row with only a transport status renders 未确认, not 已送达`
   - 断言 `normalizeMessage` 后 `receipts[0].state === null`、`receipts[0].status === 'delivered'`；
   - `messageReceipts()` 得到 `state='queued'`、label=`未确认`；
   - 同一数据走 `deliveries[]` 回退也必须得到 `queued`（两条路径口径一致）。
   - 修复前该用例会在 `state === null` 处失败（旧代码赋值为 `'delivered'`），即锁死 E-F1。
2. `an engine-declared state without a transport status still renders`
   - 只有 `state:'read'`、没有 `status` 的行不被丢弃，chip 仍为“已读”。

其余 21 条既有用例（四态推进、按接收方、held/failed 不进四态行、legacy-unverified、聚合取最不先进、
`chat_status.receipts` 汇总、文案对齐 §7 等）全部保持通过，证明四态与 2.3 队列展示不受影响。

## 4. 回归门禁（2026-11-29，本机实跑）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)`，exit 0 |
| 后端测试 | `npm test` | **275 tests / 274 pass / 1 fail**，唯一失败为既有 P0-1（`test/security-isolation.test.js:285`，`.tmp-sandbox` 环境项），无新增失败 |
| GUI typecheck | `cd gui && npm run typecheck` | 两个 tsconfig 均 0 错，exit 0 |
| GUI 布局套件 | `cd gui && npm run test:layout` | **16/16** |
| GUI 聊天套件 | `cd gui && npm run test:chat` | **220/220**（基线 218 + 本卡 2），exit 0 |

基线说明：卡面写的后端基线是 `273/272/1`（对应 `09ebeaa`）。本次开工期间同批收口的 E-R1
（`e862fe6`，Claude）向后端 `test/phase2-5-receipts.test.js` 追加了 2 条用例，故实测基线为
**275/274/1**；失败集合仍只有既有 P0-1，未新增失败。本卡只改 `gui/`，未触 `src/` 与后端测试。

P0-1 为已知环境项（`TEMP/TMP` 指向 `<repo>/.tmp-sandbox`，与用例“临时目录必须在仓库外”的断言冲突），
与本次前端改动无关，未修改该用例。

## 5. 变更文件

- 修改：`gui/src/lib/chat.ts`（`normalizeReceipt` 不再折叠 transport status；两者都缺才丢行）
- 修改：`gui/src/types.ts`（`ChatReceipt.state: string | null` + 注释）
- 修改：`gui/test/phase2-5-receipts.test.ts`（+2 条 E-F1 回归用例）
- 新增：本文件

未改：`src/` 后端、`docs/CHAT_BACKEND.md`、`README.md`、`gui/src/lib/chat-receipts.ts`、
`MessageReceipts.tsx`、成员抽屉、2.3 队列展示相关代码。

## 6. 已知限制

- 未启动 Electron 做像素级视觉验收：本卡只改解析/类型与纯函数用例，chip 渲染逻辑未动；
  门禁为 typecheck + 纯函数用例（与 2.3、2.5 前端卡同口径）。
- 未连真实引擎端到端：按 2.5 后端已固定的 payload 形状构造用例；真实 payload 每行必带 `state`，
  本修复只影响该字段缺失的防御路径。
- 未修 E-F2/E-F3/E-F6：非本卡派发范围，已在上游评审报告中记录。