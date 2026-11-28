# Phase 2.1 + 2.2 — 消息语义（R5 游标 / R31 epoch 预算结论旁路）

日期：2026-11-29
分支：`gui/group-chat-upgrade`（本地，未 push）
基线：`f3e845a`（Phase 1 收口）
范围：后端 `src/context.js`、`src/messages.js`、`src/tools.js`、`src/store.js`；测试 `test/phase2-message-semantics.test.js`（新增）与四个 REA 迁移测试的版本断言放宽。

## 1. 2.1 R5：游标只推进到实际注入的窗口

### 问题
`attemptChatDelivery` 用 30 条 / 6000 token 的窗口建任务后，无条件 `advanceInboxToMax`（推到 chat 最大 seq）。两个后果：
- 窗口被裁掉的早期消息既不在 prompt 里，又被标记为已读，永久不可见（审计 §7 R5）；
- 建 prompt 期间新到的消息也被一并标读，从未注入。

### 实现
- `buildChatContext`（`src/context.js:60-133`）新增窗口元数据：
  - `first_seq` / `last_seq`：本次实际注入的最小/最大 seq；
  - `dropped_older`：`seq < first_seq` 的消息数（`store.countChatMessagesBefore`）；
  - `truncated`：`fitMessagesToTokenBudget` 截断 **或** 存在更早未注入消息；
  - context 文本里显式输出 `--- N older message(s) are NOT in this context ---`，并提示用 `list_chat_messages(before=…)` 或更大的 `limit/max_tokens` 拉取。
- 新规则 `cursorAdvanceTarget({lastReadSeq, firstSeq, lastSeq})`（`src/context.js:139-150`）：游标只能跨过**连续窗口**推进。若窗口起点 > 游标+1（中间有未注入的空洞），不推进，返回 `null`。
- 三处调用统一：
  - 投递注入：`src/messages.js:1472-1502`（推进到 `context.context_version`；截断时写任务日志 `chat context truncated … cursor stays at N, the 409 gate stays armed`，不再调用 `advanceInboxToMax`）；
  - `chat_get_context`：`src/tools.js:851-870`；
  - `list_chat_messages`：`src/tools.js:705-731`（向旧页翻页不会跨过空洞标读）。

### 行为（验收口径）
长群聊被裁历史后：游标停在 0（或旧游标），下一次 agent 发言触发 `409 new_messages`；用 `chat_get_context(limit=200, max_tokens=100000)` 或按序 `list_chat_messages(before=…)` 读完后游标连续推进、409 解除。引擎自己的任务结论自动回传仍走 D1 的内部旁路，不受 409 影响。

### 测试
`test/phase2-message-semantics.test.js`：
1. 13 条消息 / 窗口 5 → `first_seq=9`、`dropped_older=8`、游标 0、发言 409；全量拉取后游标 13、发言成功。
2. 建 prompt 期间新到消息 → 游标停在被注入的最大 seq（3），不跳到 4。
3. 反向翻页起始高于游标 → 不标读；按 1–3、4–6、7–9 连续读 → 游标 3→6→9。

## 2. 2.2 R31 / Q13 B+C：结论旁路 + 未送达标记

### B：结论绕过 epoch 预算（每任务最多一条）
- `messages.send` 的 epoch 预算检查（`src/messages.js:796-813`）：预算满时，若本次是“任务结论”则放行并记 `budgetBypass`，否则抛 `ProtocolError('epoch_budget_exhausted', 429, …)`（消息文本保持 “agent message budget”，便于既有调用方匹配）。
- 判定 `_conclusionBudgetBypass`（`src/messages.js:1193-1201`）：
  - `is_final === true` 或引擎内部自动回传（`token_kind=internal` 且 `request_id=auto-reply:*`）；
  - task 存在且 `task.agent === from`，且 task 关联的 chat 与本次 chat 一致；
  - 该 task 在本 chat 还没有结论行（`store.countTaskConclusionMessages`：`is_final=1 OR request_id LIKE 'auto-reply:%'`）→ 天然“每条任务最多一条”，无法被当作无限通道。
- 放行后：消息日志追加 `epoch_budget_bypass=final`，任务日志写 `epoch budget bypass: conclusion card … (at most one per task)`。

### C：结论未送达可查询
- 任务表新增 `conclusion_state` / `conclusion_error`（schema v12 migration `phase2-task-conclusion-state`，`src/store.js:1003`；列同时加进 tasks DDL 与 `TASK_COLUMNS`）。
- `_routeFinishedTask`（`src/messages.js:1600-1710`）在每条出口写标记：
  - 自动回传成功 / 已由本任务在 chat 发言 / 已有正常 reply → `delivered`；
  - reply 行为 `held`/`failed` → `undelivered` + 原因；
  - 自动回传抛错（429 限流、线程交换上限、校验、store 异常）→ `undelivered` + 错误文本，并保留原有失败日志。
- 查询口：`task_status` 返回 `conclusion: { state, error }`（`src/tools.js:340-355`）；`task_list` 每项带 `conclusion_state` / `conclusion_error`（`src/tools.js:403-410`）。

### 测试
1. 预算 2：普通发言用满；另一任务的自动回传仍进入 chat（`conclusion_state=delivered`，日志含 bypass）；同一任务再发第二张 final 卡被 429 拒绝。
2. 1 条/小时限流下自动回传失败：`task.conclusion_state=undelivered`、`task_status.conclusion.state` 与 `task_list[].conclusion_state` 均可查、错误匹配 “messages in the last hour”。

## 3. 回归验证（独立复跑）

```
# 独立 checkout：git worktree @ 本卡提交（不含并行 2.6 在途文件）
node scripts/check-syntax.mjs
# checked 62 JavaScript files; 0 failure(s)

node --test test/phase2-message-semantics.test.js
# tests 5 / pass 5 / fail 0

npm test
# tests 219 / pass 219 / fail 0

# 共享工作区（含并行 2.6 文件，schema v13）
node scripts/check-syntax.mjs
# checked 63 JavaScript files; 0 failure(s)

npm test
# tests 227 / pass 226 / fail 1  ← 唯一失败为既有 P0-1 环境项 security-isolation.test.js:285
```

P0-1 是环境项而非代码回归：Bash 工具把 `TEMP`/`TMP` 设为 `<主工作区>\.tmp-sandbox`，与主工作区里 `repoRoot/.tmp-sandbox` 相同，触发 `security-isolation.test.js:285` 的 `assert.notEqual(tempDir, process.env.TEMP)`；独立 checkout 里 TEMP 指向另一个目录，同一份代码 219/219 全绿。基线 214/213/1（共享工作区口径）→ 本卡 +5 → 219/218/1；并行 2.6 追加 8 条用例后 227/226/1，无新增代码失败。

## 4. 并发工作区说明（重要）

同一 worktree 有另一会话在改 Phase 2.6（`src/config.js`、`src/models.js`、`src/executors/*`、`src/scheduler.js`、`test/phase2-6-model.test.js`、`test/refactor-p1.test.js`）。为不把 2.6 的在途改动混进本卡提交：
- `src/store.js` 与 `src/tools.js` 两个共享文件用 **HEAD 内容 + 本卡 hunk** 单独生成 blob 入 index（`git hash-object -w` + `git update-index --cacheinfo`），工作区文件保持双方改动。
- 本卡提交只含：`src/context.js`、`src/messages.js`、`src/tools.js`（本卡 hunk）、`src/store.js`（本卡 hunk）、`test/phase2-message-semantics.test.js`、`test/rea-phase{2,3,4,5}.test.js`、`test/refactor-p1.test.js`（仅版本断言放宽，与并行会话的同一改动一致）、本文件。
- 新增 migration v12 后 `schemaVersion()` 不再是 11，四个 REA 迁移测试与 `test/refactor-p1.test.js` 里的精确版本断言改为 `>= 11`（schema ledger 是追加式，精确值会被后续阶段不断打破）。2.6 的 v13 同样受益。

## 5. 遗留与非阻断说明

- `AgentService.advanceOnDelivery`（`src/agents.js:754`）仍保留旧的“推到 chat 最大”行为，但全仓库无调用方（dead code）；未改动，留待清理。
- D3 分支（本任务已在 chat 发过言）把结论标记为 `delivered`，沿用“一个任务在源 chat 只发言一次”的既有语义；若该发言并非最终结论，标记会偏乐观，属既有 D3 设计的延伸。
- B 生效后，“epoch 预算满”本身不再会让结论丢失；C 的 `undelivered` 覆盖其余失败路径（限流、线程交换上限、reply held/failed、发送异常）。
- 未改动引擎后端其它模块；未重启引擎、未安装 app.asar、未改 engine.env/token、未 push。