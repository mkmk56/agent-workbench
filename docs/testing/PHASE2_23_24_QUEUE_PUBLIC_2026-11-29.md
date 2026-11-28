# Phase 2 第二批：2.3 队列策略（后端）+ 2.4 公开消息过滤与轮次建模

> 日期：2026-11-29
> 分支：`gui/group-chat-upgrade`（本地，未 push）
> 基线：`be2237b`（Phase 2 第一批已交叉评审 PASS；2.6 = `c1e5964`+`48be420`）
> 并行提交：`257c511`（dsh 的 2.7 PTY fallback）已先落地；本卡在其之上整合
> 变更文件：`src/config.js`、`src/store.js`、`src/state.js`、`src/context.js`、`src/messages.js`、`src/scheduler.js`、`src/chats.js`、`src/tools.js`、`test/phase2-queue-public.test.js`、`test/phase2-7-pty.test.js`（schema 断言放宽为 >=14）

## 1. 2.3 Q12 队列策略（后端部分）

Q12 已定 B：队列加“上限 + 排队超时 + 失败即停并提示”。本卡只做后端逻辑与状态；
队列展示由 dsh 在下一批做（任务卡原文）。

### 1.1 队列上限

- 新增 `config.maxQueueTasks`（`MAX_QUEUED_TASKS`，默认 100，0 = 不限制）与
  `config.queueTimeoutMs`（`QUEUE_TIMEOUT_MS`，默认 10 分钟）。
- 新增 `_queuePolicy()`（`src/scheduler.js`）：优先读上述 config，保留环境变量
  与内置默认作为兜底；无法解析的配置回落到默认值，0/负数表示不限。
- `createTask()` 在分配任务行、会话、Run、worktree **之前**预检队列长度。
  超过上限抛 `queue_full`（HTTP 429 语义，`queue_size`/`queue_limit` 字段），
  不留孤儿任务行或 worktree。并发打满（`maxParallel`/`dshParallel`/session lease）
  不是错误：任务保持 `PENDING`，只是报告原因和位置。

### 1.2 pending 原因与位置

- `statusPayload().queue`：仅 `PENDING` 任务非空，含
  `position`（FIFO 从 1 开始）、`ahead`、`pending_reason`
  （`max_parallel` / `dsh_parallel` / `session_lease` / `ready` / `not_queued`）、
  `queued_ms`、`timeout_ms`。
- `task_status` 直接透出 `queue`；`task_list` 增加顶层
  `pending_reason`、`queue_position`、`blocker`，无需逐任务打开详情。

### 1.3 排队超时

- `sweepQueueTimeouts()` 扫描等待队列，超过 `queueTimeoutMs` 的任务：
  Task → `FAILED` + `blocker=queue_timeout` + `process_state=exited_failure`；
  Run → `FAILED` 并写 `run_events`（`detail.reason=queue_timeout`）；
  清理 worktree；写任务日志；调用消息层让来源消息落“未送达”；
  通知 wake 结算；清理 per-task MCP 配置。
- 由既有 `_startSweep()` 每 `deliverySweepMs`（默认 30s）执行，与投递重放同一
  定时器但相互隔离（一个失败不影响另一个）。

### 1.4 失败即停并提示（后端投递队列）

- `onTaskFinished()` 原先无条件 `processQueuedChatDeliveries()`，导致排在失败轮次
  后面的文本仍会自动开新任务（Q12/B17 的服务端形态）。
- 现在若结束任务不是 `COMPLETED`，先把该 agent 在该 chat 的 `queued`/`pending`
  投递标为 `held`，错误写明 `Q12 failure stop`，并在聊天里写一条 system notice
  （“N 条排队消息已暂停，未自动外发，请确认后再发送”）。`held` 不在 sweep/回放
  的可执行状态里，因此不会自动外发；用户下一轮消息（新 epoch）会自然取代它们。
- `COMPLETED` 路径仍原样 flush 队列（测试里有对照组，防止失败停发误伤正常投递）。
- GUI 本地 composer 队列（`gui/src/lib/chat-queue.ts`）的展示与自动发送策略属于
  dsh 下一批的前端工作；本卡给出服务端状态（`held` + notice + `mutations`），
  不改 GUI。

## 2. 2.4 公开消息过滤 + 轮次建模

### 2.1 显式公开/私信

- `messages` 新增 `visibility`（`public` 默认 / `private`），schema v15。
  `send_chat_message` 与 `send_message` 增加 `visibility` 参数；私信规则：
  - 必须有 `chat_id`；
  - 不能带 `mentions`（避免把 @ 泄漏进群）；
  - 不能带 `act_recipients`（不能借私信派发子任务）；
  - 只给收件人写一条 `visible` 投递行，不写全员可见行，不触发 inbox/wake 计数。
- 群聊上下文（`buildChatContext`）只取 `listRecentPublicChatMessages()`：
  LIMIT 先按 visibility 过滤，N 条私信不会把公开历史挤出窗口；调用方自带的
  `options.rows` 也会再过滤一次。上下文返回 `private_omitted`，文本里明确写出
  “N private message(s) are not part of this group context”，过滤可见可审计。
- 私信不进入群未读/409 闸门（`countUnreadMessages`、`recomputeInboxCounts` 过滤
  `visibility='private'`），否则收件人拉群历史永远清不掉这条未读，会死锁。
- 私信不消耗、也不被 epoch 预算阻断（`countChatAgentMessages` 过滤私信；
  agent 发私信时跳过预算检查），也不能占用“每任务一张结论卡”的旁路额度
  （`countTaskConclusionMessages` 过滤私信）。100 条/小时限流仍然覆盖私信。
- 已知边界：私信没有独立投递/读取通道，只是“不进群上下文”的显式侧信道；
  真正的 DM 投递是后续能力。`list_chat_messages` 仍返回私信，但行上带
  `visibility`，前端可按档位展示（本卡不改 GUI）。

### 2.2 轮次 / 回复对象 / Task / Run

- `messages` 新增 `turn`（同一 chat epoch 内的序号，用户消息开启新 epoch 后从 1
  开始）与 `run_id`（产出该消息的 Run）。`reply_to`、`task_id`、`epoch`、
  `depth`、`root_message_id` 原已存在。
- `send()` 在插入时计算 `turn`，并用 `getLatestRunForTask(taskId)` 记录
  `run_id`；system notice 也带 `turn`，`run_id` 为空。
- `context.js` 每条历史行现在带 `turn=`、`task=`、`run=`；`describeMessage`、
  `ChatService.listMessages`、`send_chat_message` 返回值都暴露
  `visibility`/`turn`/`task_id`/`run_id`，每条发言可追溯到成员与 Run。

### 2.3 与 2.1/2.2 的衔接

- 2.1 的游标语义不变：`first_seq`/`last_seq`/`dropped_older` 现在只基于公开消息；
  私信既不注入也不计入“更早消息被裁”。被裁公开历史仍保持未读并触发 409。
- 2.2 的结论卡旁路不受影响；私信 is_final 不再消耗旁路额度。

## 3. 测试

新增 `test/phase2-queue-public.test.js`（8 例）：

1. 队列满：`queue_full` + 无孤儿任务行；
2. `task_status`/`task_list` 的 `pending_reason`/`queue_position`；
3. 排队超时：Task/Run 均 FAILED，`blocker=queue_timeout`，日志含超时原因；
4. 失败即停：失败轮的排队文本转 `held`、无新任务、system notice；完成轮仍 flush；
5. 私信不进群上下文、不武装 409，`private_omitted` 可查；
6. 私信拒绝 mentions/act_recipients/非法档位；
7. 私信不消耗、也不被 epoch 预算阻断，第二条公开消息仍 429；
8. turn/task/run 溯源在消息对象与上下文文本里可见。

独立工作树（`C:\Claude\agent-workbench-iso`，基于 `be2237b`）验证：

- `node scripts/check-syntax.mjs`：checked 63 files, 0 failure(s)（尚无 2.7 文件；
  整合后主工作树为 64 files）。
- `node --test test/phase2-queue-public.test.js`：8/8 PASS。
- `npm test`：235 tests / 235 pass / 0 fail / 0 skip（含既有 227 + 新增 8）。
  该独立工作树没有仓库根 `workbench.env`，也未被 Bash 工具把 TEMP/TMP 指向
  `.tmp-sandbox`，所以已知 P0-1 环境项在此不触发。

> 数字口径：任务卡给的是共享工作树基线 227/226/1。整合到 `257c511`（2.7 已
> 带来 23 个新用例，基线 250/249/1）后，本卡新增 8 例，主工作树预期
> 258/257/1，唯一失败仍应是 `security-isolation.test.js` 的 P0-1 TEMP 环境项。
> 实际主工作树复跑数字见 §4。

## 4. 主工作树复跑（整合后）

整合对象：`257c511`（dsh 2.7，schema v14）+ 本卡（schema v15）。`src/store.js`
的迁移块有唯一冲突：保留 v14（2.7 `chat_deliveries.delivery_mode`）在前、v15
（2.4 消息 visibility/turn/run）在后，两个迁移都在同一 `migrateVersioned()` 里
按顺序登记。2.7 的 schema 断言 `schemaVersion() === 14` 因新迁移变为 15，按
仓库既有“账本只追加”约定放宽为 `>= 14`（`test/phase2-7-pty.test.js`），
与 2.1/2.2 对 REA 测试做的 `>= 11` 处理一致。

主工作树 `C:\Claude\agent-workbench`（分支 `gui/group-chat-upgrade`）：

- `node scripts/check-syntax.mjs`：checked 64 JavaScript files；**0 failure(s)**。
- `node --test test/phase2-queue-public.test.js`：**8/8 PASS**。
- `npm test`：**258 tests / 257 pass / 1 fail / 0 skipped**。
  唯一失败为既有 P0-1 环境项 `security-isolation.test.js:285`
  （Bash 工具把 TEMP/TMP 指向 `<repo>\.tmp-sandbox`，断言要求二者不同）；
  无新增失败。基线 250/249/1（2.7 后）→ 本卡 +8 例 = 258/257/1。

## 5. 约束

只改本地分支；未 push、未重启引擎、未安装 app.asar、未改 engine.env/token、
未安装依赖。2.7 的 `257c511` 已由 dsh 先提交，本卡在其之上只提交上述文件。