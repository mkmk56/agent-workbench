# Phase 2 收口交叉评审（Claude）— 2.5 前端 errata E-F1（dsh 修复）

- 日期：2026-11-30（评审实跑时间 03:13 +0800；卡面文件名按派发沿用 `2026-11-29`）
- 分支：`gui/group-chat-upgrade`（只改本地分支）
- 基线：`850d117`（Phase 2 收口两项修复均已完成自测 PASS）
- 评审对象：dsh 的 E-F1 修复，提交 `850d117`（4 文件：`gui/src/lib/chat.ts`、`gui/src/types.ts`、
  `gui/test/phase2-5-receipts.test.ts`、`docs/testing/PHASE2_5_FRONTEND_ERRATA_EF1_2026-11-29.md`）
- 评审依据：`docs/testing/PHASE2_5_FRONTEND_ERRATA_EF1_2026-11-29.md` 与本人在
  `docs/upgrade/XREVIEW_P2_5_FRONTEND_RECEIPTS_2026-11-29.md` §8 提出的 E-F1
- 约束：未 push、未重启引擎、未安装 app.asar、未修改 engine.env / token

**结论：PASS。0 个 blocker，0 条新增 errata。E-F1 已按建议口径修复，且由一个会随回退逻辑变红的
回归用例锁死；其余四态与 2.3 队列展示不受影响。**

## 1. 评审范围与独立性

本次为只读评审：除新增本报告外未改任何产品代码、测试或文档正文。所有门禁均在本次复核中于干净工作树
（`git diff` 为空）重新执行；E-F1 的行为验证不依赖 dsh 的结论，使用其回归用例 + 一次独立的变异测试
（把回退逻辑改回旧实现，观察用例是否变红）。

`850d117` 的父提交为 `e862fe6`（同批 E-R1，Claude），而卡面基线写的是 `09ebeaa`。dsh 在证据文档 §0
已说明：E-R1 在其开工期间先落库，故本卡落在 `e862fe6` 之上以免覆盖他人改动。提交历史与最终 HEAD
自洽，不属于越界。

## 2. E-F1 修复核对

### 2.1 根因与修复点

旧实现（`09ebeaa` / `e862fe6` 时期）：

```ts
const state = readString(record, 'state', 'receipt_state') ?? readString(record, 'status');
```

`receipts[]` 行没有显式 `state`/`receipt_state` 时，transport `status` 被折叠进 `state`。于是
`{ agent:'claude', status:'delivered' }` 被判为 `state='delivered'`，`receiptStateOf()` 据此显示
“已送达”，违反核心验收“无接收方确认不显示 delivered”。

修复后（`850d117`）：

```ts
const state = readString(record, 'state', 'receipt_state');
const status = readString(record, 'status');
if (state == null && status == null) {
  return null;            // 两者都缺才丢行；只有 state 的行仍保留
}
return {
  ...
  state,                  // 可为 null，不伪造引擎声明
  status: status ?? state ?? '',
  ...
};
```

两个事实分开：`state` 只来自引擎声明，`status` 单独保留；`receiptStateOf()` 的既有规则不变
（`delivered` 必须有 `acked_at`/`ack_source` 或 `declared==='delivered'` 之一）。

### 2.2 独立验证（真实函数路径，非只读结论）

对 `{ message_id, chat_id, summary, status:'queued', receipts:[{agent:'claude', status:'delivered'}] }`
走 `normalizeMessage → messageReceipts`：

| 版本 | `receipts[0].state` | chip.state | chip.status | chip.meta.label |
|---|---|---|---|---|
| 旧逻辑（变异测试中还原） | `'delivered'` | `delivered` | `delivered` | **已送达** ❌ |
| 修复后（`850d117`） | `null` | `queued` | `delivered` | **未确认** ✅ |

同一数据走 `deliveries[]` 回退路径同样得到 `queued`，两条路径口径一致。
渲染层确认：`MessageReceipts.tsx:68` 用 `meta?.label ?? receipt.state` 显示文案，`data-receipt-state`
为派生后的 `queued`，因此界面实际渲染“未确认”，transport 词只留在数据里。

### 2.3 不丢行 / 不回归

- 只有引擎 `state`、没有 `status` 的行仍保留（旧 `if (state == null) return null` 会误丢），
  新增用例 “an engine-declared state without a transport status still renders” 覆盖。
- 只有 `status:'held'|'failed'|'skipped'` 的行：`state=null`，`receiptStateOf` 按 status 透传失败态，
  `actionable=false`，继续由 2.3 队列展示负责，不进入四态行——与修复前一致。
- 显式 `state:'queued'` + 裸 `status:'delivered'` 时引擎声明优先，仍为 `queued`，不会被 transport 词升级。

### 2.4 类型改动

`ChatReceipt.state` 改为 `string | null`，语义如实表达“缺失即无显式引擎声明”。全仓检索
`ChatReceipt.state` 的消费点：仅 `chat-receipts.ts:fromReceipt` 传入 `ReceiptSource`（本就接受 null）；
界面渲染使用派生后的 `RecipientReceipt.state`（四态/失败态），不直接读 `ChatReceipt.state`。
GUI typecheck 通过，无隐式 `string` 依赖。

## 3. 变异测试（卡面要求）

1. 将 `chat.ts` 中修复行临时改回旧实现：
   `const state = readString(record, 'state', 'receipt_state') ?? readString(record, 'status');`
2. 单独跑 `test/phase2-5-receipts.test.ts`：**22/23 通过，1 失败**，失败用例正是新增的
   “a receipts[] row with only a transport status renders 未确认, not 已送达”，
   断言 `actual: 'delivered'` vs `expected: null`。
3. 还原修复文件（`git diff` 为空），复跑单文件：**23/23 通过**。

即新增用例确实锁死 E-F1，不是空断言。

## 4. 回归门禁（本次复核实跑）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)`，exit 0 |
| 后端测试 | `npm test` | **275 tests / 274 pass / 1 fail**，唯一失败为既有 P0-1（`test/security-isolation.test.js:285`，`.tmp-sandbox` 环境项），无新增失败 |
| GUI typecheck | `cd gui && npm run typecheck` | 两个 tsconfig 均 0 错，exit 0 |
| GUI 布局套件 | `cd gui && npm run test:layout` | **16/16** |
| GUI 聊天套件 | `cd gui && npm run test:chat` | **220/220** |
| E-F1 单文件 | `node --test ... test/phase2-5-receipts.test.ts` | **23/23**（含 2 条新增） |

基线说明：卡面写 `273/272/1` 对应 `09ebeaa`；本评审基线为 `850d117`，其父 `e862fe6`（E-R1）向后端
测试追加了 2 条用例，故实测 **275/274/1**。失败集合仍只有既有 P0-1，与本次纯前端改动无关。
P0-1 根因是 Bash 环境把 `TEMP/TMP` 指向 `<repo>/.tmp-sandbox`，与用例“临时目录必须在仓库外”的断言
冲突，属既有环境项，未修改该用例。

## 5. 变更边界

`git show --stat 850d117` 为 4 个文件、176 insertions / 8 deletions，与 dsh 证据文档一致：

- `gui/src/lib/chat.ts`：`normalizeReceipt` 不再折叠 transport status；两者都缺才丢行。
- `gui/src/types.ts`：`ChatReceipt.state: string | null` + 注释。
- `gui/test/phase2-5-receipts.test.ts`：+2 条用例。
- `docs/testing/PHASE2_5_FRONTEND_ERRATA_EF1_2026-11-29.md`：证据。

未改 `src/` 后端、`docs/CHAT_BACKEND.md`、`README.md`、`gui/src/lib/chat-receipts.ts`、
`MessageReceipts.tsx`、成员抽屉、2.3 队列展示相关代码，与卡面“四态显示与 2.3 不冲突”的边界一致。

## 6. 与本报告 §8 其余 errata 的关系

- **E-F1（中优先）**：本次修复，PASS。
- **E-F2（低）**：`ack_source` 单独存在即判 delivered，本次未改。当前所有写 `ack_source` 的路径都同时写
  `acked_at`，分支不可达，继续留待后续批次；不属于本卡范围。
- **E-F3（nit）**：`legacy-unverified` tooltip 措辞，未改，非本卡范围。
- **E-F4（nit，测试缺口）**：要求补 `receipts:[{status:'delivered'}]` 用例，本次已随 E-F1 补齐并被
  变异测试证明有效，可视作一并收口。
- **E-F6（nit，可达性）**：chip 仅靠 `title`，未改，留待可达性批次。

## 7. 声明

本次为只读评审：未改任何产品代码（`gui/`、`src/` 均未改），仅新增本报告；未 push、未重启引擎、
未安装 app.asar、未改 `engine.env`/token。E-F1 探针使用仓库内既有回归用例与一次可还原的变异测试，
变异后文件已还原（`git diff` 为空），未进入提交。

**结论：PASS（0 blocker，0 新增 errata）。E-F1 修复正确、回归用例有效、四态与 2.3 边界不变，建议收口。**