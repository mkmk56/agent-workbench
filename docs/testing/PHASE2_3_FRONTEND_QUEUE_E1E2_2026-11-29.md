# Phase 2 第三批（dsh）— 2.3 前端队列展示 + 2.6 E-1/E-2

- 日期：2026-11-29
- 分支：`gui/group-chat-upgrade`（本轮工作在隔离 worktree `p2-3-gui` 上验证后回到分支，见 §5）
- 基线：`bdc7c71`（Phase 2 第二批交叉评审收口；2.1/2.2/2.3/2.4/2.6/2.7 已完成并 PASS）
- 本次提交：（见本文件所在提交）
- 约束：未 push、未重启引擎、未安装 app.asar、未修改 engine.env / token
- 卡面：2.3 前端（队列展示）+ 顺手修 2.6 的 E-1/E-2

## 1. 验收目标与结论

| 验收项 | 结论 | 证据 |
|---|---|---|
| 打满后新任务在界面上明确 pending 原因与位置 | PASS | 任务列表 `pendingReason/queuePosition` 子行；详情/检查器排队横幅（位置 + 原因 + 已等待） |
| PENDING 的 queued_ms / timeout_ms 可见 | PASS | `task_status.queue` → 详情/检查器显示“已等待 X · 约剩 Y 后超时”；到期显示“已超时，等待引擎结算” |
| queue_full 提示可理解、不丢信息 | PASS | `task_start` 失败文本解析为“任务队列已满，任务未创建”，显示 N/M 与“不会创建任务行” |
| held 的排队消息显示为已暂停、不显示成排队中 | PASS | 消息级：`deliveries[].status=held` 优先于行级状态，标签“已暂停”+原因行；群级：`chat_status` held 计数横幅 |
| E-1：dsh provider 不再隐式 `'deepseek'` | PASS | `config.dshProvider` 缺省为 null；`runs.provider` 记录 null；无 provider 不写 patch |
| E-2：`agent_info` 暴露 `model_source` 而非 `source` | PASS | 两个 agent 条目均含 `model/model_source/provider`，不含 `source` |
| 无新增失败 | PASS | 独立 worktree：后端 265/265；合并 2.5 后共享分支：后端 271/270/1（唯一失败为既有 P0-1 环境项），GUI 197/197（见 §4） |

## 2. 实现

### 2.1 E-1：dsh provider 不再被猜成 deepseek

- `src/config.js`：`dshProvider = WORKBENCH_DSH_PROVIDER || dsh-profile.provider || null`。
  原来的 `|| 'deepseek'` 会让“只配 model 不配 provider”的实例在 dsh 执行器里写出一份
  `provider: "deepseek"` 的 per-task patch，静默改路由，与 2.6 证据文档
  “缺 provider 不写 patch、不静默改路由”矛盾（Claude 交叉评审 E-1 已用探针复现）。
- 同一处把 E-5 一并修掉：`source` 用规范化后的 override 判断（`trim()` 后为空不算
  `engine-config`），空白 `WORKBENCH_DSH_MODEL=` 不会再被当成显式配置。
- `src/scheduler.js` `_providerFor('dsh')`：记录 `config.dshProvider || null`，不再回填
  `'deepseek'`；`runs.provider` 从此只写“配置过什么”，未配置就是 null。
- 行为边界保持 fail-open：provider 缺失时 `dsh.js` 不写 `--patch`，日志明确
  `profile default applies`，由 dsh profile 决定路由（与 2.6 设计一致）。

### 2.2 E-2：`agent_info` 统一说 `model_source`

- `src/scheduler.js` 新增 `_agentModelFields(agent)`：把纯解析层的内部键 `source`
  映射为对外键 `model_source`；`agentInfo()` 的 claude/dsh 条目改用该映射。
- 对外 payload 现在与 `task_status` / `run` 一致：`model`、`model_source`、`provider`。
  GUI 端同步把 `EngineAgent` 类型补齐，并让既有模型展示优先读 `agent.model`
  （Claude 的 `gateway.model` 仅作旧引擎回退）：HUD、任务列表右栏、派发页、
  设置页、任务详情“模型/模型来源”两行。

### 2.3 2.3 前端（队列展示）

数据来源全部是 Phase 2.3 后端已经返回的字段，前端不推导队列状态：

- `task_list`：`pending_reason` + `queue_position`（已有）→ `TaskRow` 新增
  `pendingReason/queuePosition/blocker`（`gui/src/lib/labels.ts` `toTaskRow`）。
- `task_status.queue`：`position/ahead/pending_reason/queued_ms/timeout_ms`
  → `gui/src/types.ts` 新增 `TaskQueueInfo`，`EngineTaskStatus.queue` 可选。
- `chat_status.participants[].delivery_status / pending_deliveries`（已有）→
  `ChatParticipant` 新增两个可选字段。
- `list_chat_messages.deliveries`（本卡补的最小读路径，见 §2.4）→
  `ChatMessage.deliveries`。

新增两个纯函数模块（无 React / DOM，可单测）：

1. `gui/src/lib/task-queue.ts`
   - `queueReasonLabel`：`max_parallel` / `dsh_parallel` / `session_lease` /
     `ready` / `not_queued` → 人话；未知 token 原样显示，不隐藏新门禁。
   - `formatWait` / `queueRemainingMs` / `taskQueueView`：位置、已等待、剩余窗口、
     过期判定（`tone` warning→error）；无数据时显式“未知”，不伪造 0。
   - `taskRowQueueHint`：列表子行“第 2 位 · 并发已满，等待其他任务结束”。
   - `parseTaskStartError`：`task queue is full (N/M)` → “任务队列已满，任务未创建”
     + N/M + “不会创建任务行，也不会产生孤儿任务”；其他错误原样透传。
2. `gui/src/lib/chat-queue-status.ts`
   - `deliveryStatusMeta`：`held` → **已暂停**（warning），`queued` → 排队中，
     `retry` → 重试中，`dead_letter/failed` → 投递失败。
   - `messageDeliveryStatus`：**delivery 行优先于 message 行**。Q12 失败即停只改
     `chat_deliveries` 行，行级 aggregate 可能仍是 `queued`；因此只要存在 held
     delivery，气泡就显示“已暂停”，绝不显示“排队中”。
   - `chatQueueSummary` / `chatQueueNotice`：按 agent 汇总 waiting（pending/queued/
     retry）与 held；held>0 时横幅为 warning，标题“N 条排队消息已暂停（失败即停）”，
     正文说明“不会自动外发、请确认后重新发送”，并附仍正常排队的条数。
     held=0 且 queued>0 时只给 info；全 0 时返回 null（不渲染横幅）。

界面接线：

- 任务列表（`TasksPage`）：状态列下加子行显示位置/原因；`queue_timeout` 失败加
  “排队超时（未获得执行槽位）”子行。
- 任务详情（`TaskDetailPage`）：PENDING 时显示排队横幅（位置 + 原因 + 已等待 +
  剩余窗口/已超时）；`queue_timeout` 有专门标题与说明；新增“模型/模型来源”两行。
- 会话内任务检查器（`TaskInspector`）：进度区新增“排队”一行。
- 派发页（`DispatchPage`）：`task_start` 失败时区分 queue_full（warning，说明
  队列 N/M 与“未创建任务”）与其他错误；执行器行优先显示 per-agent 模型。
- 群聊页（`ChatPage`）：`QueueNoticeBanner`（新组件）读取 `chat_status` 计数，
  held 优先以 warning 呈现；气泡（`MessageBubble`）显示“已暂停”+ 暂停原因行
  （来自 delivery.error）；`ConversationPanel` 的 held 文案由“上限暂停”改为
  “已暂停”，并补“失败即停、不会自动外发”的说明。
- 样式：`chat.css` 新增 `.chat-msg__status.is-warning`、`.chat-msg__held`、
  `.chat-queue-banner(.is-warning)`；`brand.css` 新增 `.cell-sub--error`。

### 2.4 最小读路径：`list_chat_messages` 带出 delivery 状态

`chat_deliveries` 的 `held` 此前只出现在 `describeMessage(deliveries:true)`
（send / task_status 等返回）里，群聊消息流 `chats.listMessages` 不返回它，
前端无法把“被暂停的消息”与“仍在排队”区分开。本卡在 `src/chats.js`
的 `listMessages` 每条消息上追加：

```json
"deliveries": [{ "agent": "claude", "status": "held", "mode": "structured", "error": "…Q12 failure stop" }]
```

只做读取透出，不改 Q12 状态机、不改写库；消息行状态仍由既有 aggregate 决定，
前端以 delivery 行为准（见 §2.3）。

## 3. 关键设计取舍

1. **列表轻、详情重**：`task_list` 只有 `pending_reason/queue_position`，没有
   `queued_ms/timeout_ms`。列表只显示位置+原因，计时与剩余窗口放详情/检查器，
   避免为列表轮询给 200 行逐个补时间字段。
2. **held 的显示优先级**：delivery 行是事实，message 行是聚合；CSS/组件都以
   delivery 为准，避免“暂停了却还显示排队”这种会误导用户重复发送的界面。
3. **不伪造未知**：引擎没给位置/等待时间/窗口时，界面写“未知/未给出原因”，
   不拿本地时间猜一个数字。
4. **E-1 是行为修复不是显示修复**：修在 config/解析/记录三层，dsh 执行器无需改。

## 4. 测试与验证

> 说明：本卡与 Claude 的 2.5 后端卡同时被派发，并且**共用同一个工作树**
> （`C:\Claude\agent-workbench`）。验证时该工作树里有 2.5 未提交的
> `src/messages.js` / `src/store.js` / `src/receipts.js` 等改动，直接在其中跑全量
> 会把别人的在途改动算进本卡结果。因此本卡在独立 worktree（`p2-3-gui`，
> 基于 `bdc7c71`）上完成验证；该 worktree 只含本卡改动，逐文件哈希与主工作树
> 中本卡文件一致后才提交（见 §5）。

### 4.1 后端

```text
$ npm run typecheck
checked 64 JavaScript files; 0 failure(s)

$ node --test test/phase2-3-gui-queue.test.js
tests 4
pass 4
fail 0
```

新增 `test/phase2-3-gui-queue.test.js`（4/4）：

1. E-1：只设 model 不设 provider 时 `config.dshProvider === null`，
   `agentModels.dsh = {provider:null, model:"…", source:"engine-config"}`。
2. E-1：配了 provider 时 Task/Run 记录 `bailian`；未配时 Run 记录 null。
3. E-2：`agent_info` 的 claude/dsh 都有 `model/model_source/provider`，没有 `source`。
4. 2.3：Q12 失败即停后，`list_chat_messages` 的消息带
   `deliveries[{status:"held"}]`，`chat_status` 的 `delivery_status.held === 1` 且
   `pending_deliveries === 0`；正常排队消息仍是 `queued`。

全量（独立 worktree，干净环境）：

```text
tests 265
pass 265
fail 0
```

基线为 261（共享仓库实测 `261 tests / 260 pass / 1 fail`，唯一失败是既有 P0-1
环境项：`security-isolation.test.js` 中 `actual === expected ===
C:\Claude\agent-workbench\.tmp-sandbox`）。265 = 261 + 本卡新增 4；P0-1 在干净
worktree 中不触发（worktree 的 cwd/TEMP 不在仓库根 `.tmp-sandbox`），
这不是本卡修掉了 P0-1，共享仓库复跑仍应看到该环境项。

### 4.2 前端

```text
$ cd gui && npm run typecheck
exit 0

$ npm test
# test:layout（既有）
# test:chat:
tests 197
pass 197
fail 0
```

GUI 基线 `test:chat` 为 185；本卡新增 `gui/test/phase2-3-queue.test.ts` 12 条 = 197。
新测试覆盖：列表位置/原因子行、未知原因回退、详情位置+已等待+剩余窗口、
过期判定、`formatWait` 单位、`queue_full` 文案与其他错误透传、
held 不显示为排队、delivery 各状态标签、`normalizeMessage` 保留 deliveries、
群级 held/queued 汇总与横幅措辞、`normalizeParticipant` 计数解析。

### 4.3 合并 2.5 后的共享分支复跑

验证期间 Claude 的 2.5 主卡连续落为 `0e3c201`（strong receipt，Q15-B）、
`5acdb48`（receipt 里程碑不写 delivery_attempts）与 `aa79913`（证据文档）；
`0e3c201` 提交信息里的 E-1/E-2 是 2.3/2.4 的两条 errata，**不是**本卡修的
2.6 E-1/E-2，勿混淆。本卡改动（见本文件所在提交）落在这三个提交之上，
提交前在共享仓库按最终 HEAD 复跑：

```text
$ npm run typecheck
checked 65 JavaScript files; 0 failure(s)

$ npm test
tests 271
pass 270
fail 1          # 既有 P0-1 环境项（security-isolation.test.js:285）
cancelled 0
skipped 0
todo 0

$ cd gui && npm run typecheck   # exit 0
$ cd gui && npm test            # test:chat 197/197，test:layout 亦通过，exit 0
```

271 = 基线 261 + 本卡 4 + Claude 2.5 的 `test/phase2-5-receipts.test.js` 6；
唯一失败仍是 P0-1（`actual === expected === C:\Claude\agent-workbench\.tmp-sandbox`），
与基线同项，无新增失败。2.5 的 `_holdQueuedForFailedTask`（E-9）现在也会顺手刷新
message 行状态，与本卡的 delivery 优先显示互补，不冲突。

### 4.4 约束核对

- 未 `git push`；
- 未重启引擎、未安装 app.asar；
- 未修改 engine.env / token / 凭据；
- 未触碰 Claude 2.5 卡的文件（`src/messages.js`、`src/store.js`、
  `src/receipts.js`、`src/tools.js` 及其测试）——本卡对它们的依赖只读取，
  没有写入。

## 5. 共享工作树的并发处理（必须记录）

本次 Muse 在同一时刻派发了两张改动同一仓库的卡（Claude 2.5 后端、dsh 2.3 前端），
两张卡在同一个 `C:\Claude\agent-workbench` 工作树里同时改动。为保证不把对方在途
代码混进本卡提交：

1. 本卡全部实现与验证在独立 worktree（`C:\Claude\aw-p23-gui`，分支 `p2-3-gui`，
   基线 `bdc7c71`）完成；
2. 主工作树中本卡的每个文件与 worktree 中逐文件哈希比对一致（无对方改动混入）；
3. 验证期间 Claude 连续提交了 `0e3c201`、`5acdb48`、`aa79913`，其后主工作树里
   本卡相对新 HEAD 的 `src/scheduler.js` diff 已只含本卡 4 个 hunk（他的
   `onTaskStarted` ACK hunk 已在他的提交里），因此最终提交无需拆分 hunk；
4. 最终提交只 `git add` 本卡 25 个文件，逐条核对 `git diff --cached` 后提交；
   未把 2.5 的任何文件（`src/messages.js`、`src/store.js`、`src/receipts.js`、
   `src/tools.js`、2.5 测试）纳入本卡提交。

## 6. 已知限制 / 后续

1. **未做真实 GUI 截图/端到端**：本卡只做到 typecheck + 纯模型单测 + 读代码接线；
   约束不允许重启引擎/安装 app.asar，因此没有起 Electron 做视觉验收。前端
   组件依赖的字段均有后端测试与类型约束，但“像素级”呈现待下一张 GUI 卡或人工验收。
2. **列表不显示倒计时**：`task_list` 无 `queued_ms/timeout_ms`，倒计时只在详情/
   检查器（`task_status` 轮询）里；如果希望列表也有倒计时，需要后端给 list 补
   这两个字段（会放大 200 行 payload，本卡未做）。
3. **聊天页 held 计数按 agent 聚合**：`chat_status` 只给每 agent 的计数，具体哪条
   消息被暂停以 `list_chat_messages.deliveries` 为准；两条数据源一致时以 delivery
   行为准（§2.3）。
4. **E-1 未做 live dsh 启动**：验证到 config/解析/Run 记录层；真实 dsh 在无
   provider 时不写 patch、走 profile 默认的行为由 2.6 已有 fake-CLI e2e 覆盖。
5. **模型展示属于 E-2 的顺带对接**：HUD/列表/派发/设置/详情优先读 `agent.model`，
   旧引擎回退 `gateway.model`；`model_source` 在设置页与任务详情可见，其余位置
   只显示模型名。
6. **2.5 回执语义与本卡无耦合**：`0e3c201` 新增的 `receipt_state` 等字段与
   本卡的 `deliveries[].status` 读取方式互不影响；若后续把 `held` 语义并入回执
   四态，前端标签映射（`chat-queue-status.ts`）集中在一处，改文案即可。