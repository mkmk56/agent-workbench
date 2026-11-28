# Phase 2 第三批（dsh）2.3 前端队列展示 + 2.6 E-1/E-2 交叉评审报告

> 派发：Muse 群聊 seq 184（2026-11-28 18:59Z），task `f357c8d6-baf7-4703-8bff-ed575d43479e`
> 评审对象：`9f18a90`（2.3 队列展示前端 + 2.6 E-1/E-2，25 个文件）
> 父提交：`aa79913`（Claude 2.5 证据文档；2.5 代码在 `0e3c201`/`5acdb48`）
> 评审时分支 HEAD：`d1ac356`（只比 `9f18a90` 多改 `docs/testing/PHASE2_5_RECEIPTS_2026-11-29.md`，`src/`、`gui/src/` 无差异）
> 方式：独立 `git worktree` checkout `9f18a90`（`C:\Claude\aw-review-9f18a90`，
> `node_modules`/`gui/node_modules` 用 junction 指向主仓库，不入库）；自带 5 组探针，
> 不进入产品提交
> 日期：2026-11-29 · 评审：Claude · 只读评审，未改产品代码

---

## 0. 总 verdict

**PASS。0 个 blocker，7 条非阻断 errata（均为低/极低，集中在界面的“历史状态”与多收件人混合状态）。**

| 卡面验收项 | verdict | 一句话 |
|---|---|---|
| 任务列表“第 N 位 · 原因” | PASS | `task_list.pending_reason/queue_position` → 状态列子行；PENDING 才显示。 |
| 详情/检查器排队横幅、已等待/约剩/已超时 | PASS | `task_status.queue` → 位置 + 原因 + `queued_ms`/`timeout_ms`；过期文案正确。 |
| `queue_full` 可理解且不丢信息 | PASS | 真实引擎错误文本可解析为 N/M + “不会创建任务行/孤儿任务”。 |
| held 显示“已暂停”而非“排队中” | PASS | delivery 行优先于 message 聚合行；气泡带暂停原因；群级横幅为 warning。 |
| E-1 provider 不再隐式 `deepseek` | PASS | config/记录/执行器三层一致；无 provider 时不写 `--patch`（探针复现）。 |
| E-2 `agent_info` 统一 `model_source` | PASS | claude/dsh 均输出 `model/model_source/provider`，不再有 `source`。 |
| 回归 | PASS | 独立 worktree：后端 typecheck 65/0、全套 271/271/0、新 suite 4/4；GUI typecheck 0、新 suite 12/12、全套 197/197。 |

本次评审只提交本报告。未 push、未重启引擎、未安装 app.asar、未改 engine.env/token。

---

## 1. 队列展示（2.3 前端）

### 1.1 数据来源与列表子行

- `task_list` 每行已有 `pending_reason` / `queue_position` / `blocker`（`src/tools.js:403-413`，
  来自 `scheduler.statusPayload().queue`，仅 PENDING 非空，`_queueInfo` `src/scheduler.js:366-397`）。
- 前端 `toTaskRow` 原样带入三个字段（`gui/src/lib/labels.ts:145-158`），`TaskRow` 类型补齐
  （`gui/src/types.ts:47-56`）。
- `TasksPage` 状态列下渲染 `第 N 位 · 原因` 子行，且仅在 `task.status === 'queued'` 时计算
  （`gui/src/pages/TasksPage.tsx:312`）；`queue_timeout` 失败行额外显示红色子行
  （`:313-326`，`blockerLabel('queue_timeout')` `gui/src/lib/labels.ts:58-59`）。
- 探针 A 使用真实引擎错误文本
  `task queue is full (2/3); wait for running tasks to finish or cancel queued tasks`
  调用 `parseTaskStartError`：`kind=queue_full`、`queueSize=2`、`queueLimit=3`，
  文案为“任务队列已满，任务未创建 / 当前排队 2/3 / 不会产生孤儿任务”。
  与 `src/scheduler.js:70-76` 的实际格式一致。

### 1.2 详情/检查器的位置、等待与窗口

- `taskQueueView`（`gui/src/lib/task-queue.ts:95-137`）：
  - 位置 → `排队第 N 位`；无位置 → `排队中`（不伪造数字）。
  - `queued_ms` → `已等待 X`（`formatWait` 秒/分/小时，未知显示“未知”）。
  - `timeout_ms - queued_ms > 0` → `约剩 Y 后超时`；`= 0` → `已超时，等待引擎结算`。
- `TaskDetailPage` 在 `task.queue` 非空时渲染横幅（`gui/src/pages/TaskDetailPage.tsx:279`、`:361-370`），
  `TaskInspector` 在进度区加“排队”一行（`gui/src/components/TaskInspector.tsx:327`、`:509-514`）。
- 探针 A（过期场景）：`{position:1, queued_ms:700000, timeout_ms:600000}` →
  `expired=true`、`tone='error'`、`detail='并发已满… · 已等待 11 分 40 秒 · 已超时，等待引擎结算'`。
- 列表与详情的分工与证据文档一致：列表只给位置/原因，计时只在 `task_status` 轮询面。

### 1.3 `task_start` 失败

- `DispatchPage` 用 `parseTaskStartError(result.error)` 区分 `queue_full` 与其他错误
  （`gui/src/pages/DispatchPage.tsx:131-137`），queue_full 用 warning 且说明“未创建任务行”。
- 端到端链路核对：`scheduler.createTask` 抛 `Error` + `code=queue_full`
  （`src/scheduler.js:62-77`）→ `tools.js` `asError` 返回 `Error: <message>`
  （`src/tools.js:24-27`、`:299-301`）→ 主进程 `callToolRaw` 在 `isError` 时剥离前缀后抛出
  （`gui/electron/engine.ts:855-858`）→ `engineResult` 把 `error.message` 放进 `result.error`
  （`gui/electron/main.ts:1606-1613`）。正则 `queue is full\s*\((\d+)\s*/\s*(\d+)\)`
  能命中该文本。

---

## 2. held 的显示（Q12 失败即停）

### 2.1 读路径

- `chats.listMessages` 每条消息新增 `deliveries[]`：`agent/status/mode/error`
  （`src/chats.js:406-414`，`mode` 来自 2.7 的 `delivery_mode`）。
- GUI 归一化保留 `deliveries`（`gui/src/lib/chat.ts:446-453`、`normalizeDelivery` `:337-350`）；
  `chat_status.participants[].delivery_status/pending_deliveries` 也已归一化
  （`gui/src/lib/chat.ts:317-334`）。

### 2.2 优先级与文案

- `messageDeliveryStatus`（`gui/src/lib/chat-queue-status.ts:60-77`）：
  `held` 最先判断 → 无论 message 行是 `queued`/`delivered`，气泡都显示“已暂停”。
  探针 B：message 行 `delivered` + deliveries `[delivered, held]` → `已暂停/warning`，
  暂停原因原样取出（`heldDeliveryReason`，`:80-84`）。
- `MessageBubble` 用该结果显示状态标签（warning 样式）并单独渲染暂停行
  （`gui/src/components/MessageBubble.tsx:493-498`、`:537-553`）。
- 群级横幅：`chatQueueNotice` 在 held>0 时 tone=warning，标题
  “N 条排队消息已暂停（失败即停）”，正文说明不会自动外发
  （`gui/src/lib/chat-queue-status.ts:161-191`）；`QueueNoticeBanner` 加 `is-warning`
  （`gui/src/components/QueueNoticeBanner.tsx:21-30`），挂载于 `ChatPage`（`:406`）。
- 旧的 `held: '等待回复'`（MessageBubble）/`上限暂停`（ConversationPanel）已分别删除/改为“已暂停”
  （commit diff `MessageBubble.tsx`、`ConversationPanel.tsx:52-56`）。
- 探针 B 对照：`status='queued'` + delivery `queued` 仍显示“排队中”；`answered`/`delivered`
  保持原标签；无 delivery 行的旧引擎回退 message 行状态。

---

## 3. E-1 / E-2（2.6 errata）

### 3.1 E-1：provider 不再被猜成 `deepseek`

- `src/config.js:165-168`：`WORKBENCH_DSH_PROVIDER` 先 `trim()`，空串视为未配置；
  回退链改为 `override → dsh-profile.provider → null`，不再有 `'deepseek'`。
- `source` 用规范化后的 override 判断（`src/config.js:260-262`），顺带修 E-5：
  空白 `WORKBENCH_DSH_MODEL=` 不再冒充 `engine-config`。
- `Scheduler._providerFor('dsh')` 返回 `config.dshProvider || null`（`src/scheduler.js:314-319`）；
  Task/Run/Execution 的 `provider` 都来自 `resolveAgentModel().provider`/
  `_providerFor()`（`src/scheduler.js:158-207`），不再回填。
- dsh 执行器原本就只在 `modelInfo.provider` 存在时写 patch（`src/executors/dsh.js:280-297`）。
  改动前 `'deepseek'` 默认值使这个分支永远成立；改动后“仅 model 无 provider”会走
  `has no provider; profile default applies` 且不传 `--patch`。

**探针 C（独立 fake-dsh，不是只读代码）**：

```text
dshModel='model-only', dshProvider=null, DSH_HOME 为空目录
argvHasPatch=false  argvHasProfile=true  taskModel=model-only  taskModelSource=engine-config
runProvider=null    runModel=model-only   state=COMPLETED
日志：dsh per-agent model model-only has no provider; profile default applies
```

**探针 C 对照（provider 配置存在）**：

```text
dshProvider='bailian'
argvHasPatch=true（--patch .../dsh-model.yml） runProvider=bailian  runModel=provider-model  state=COMPLETED
```

**探针 C2（E-5 空白 env）**：`WORKBENCH_DSH_MODEL='   '`、`WORKBENCH_DSH_PROVIDER='  '`、
空 `DSH_HOME` → `{dshProvider:null, dsh:{provider:null, model:null, source:'cli-default'}}`。

**live 环境**：本机 `~/.dsh` profile 有 provider/model，实际解析为
`provider='bailian', model='deepseek-v4.1-flash-1017', source='dsh-profile'` ——
E-1 不会改变已配置实例的路由。

### 3.2 E-2：`agent_info` 统一 `model_source`

- `_agentModelFields` 把内部 `source` 映射为对外的 `model_source`
  （`src/scheduler.js:2022-2031`），claude/dsh 两个条目都改用它（`:2079`、`:2091`）。
- 新 suite 用例 3 复跑通过，且断言 `'source' in claude === false` / `'source' in dsh === false`。
- GUI 对接：`EngineAgent` 增加 `model/model_source/provider`（`gui/src/types.ts:99-107`）；
  `agentModelOf` 优先 `model`、回退 `gateway.model`（`gui/src/lib/labels.ts:258-269`），
  用在 HUD（`gui/src/lib/hud.ts:201`）、任务列表右栏（`TasksPage.tsx:451`）、
  派发页（`DispatchPage.tsx:227`）、任务详情（`TaskDetailPage.tsx:563-568`）；
  设置页读 `agent.model` + `model_source`（`gui/src/pages/SettingsPage.tsx:914-927`）。
  没有发现仍读 `source` 的 GUI 调用点。

---

## 4. 回归（独立 checkout，不采信交付方数字）

| 项 | 命令 / 位置 | 结果 |
|---|---|---|
| 后端 typecheck @ `9f18a90` | 独立 worktree `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)` |
| 新后端 suite | `node --test test/phase2-3-gui-queue.test.js` | **4 / 4 pass** |
| 后端全套（干净 TEMP） | `npm test`，`TEMP=TMP=TMPDIR=C:\Claude\aw-review-tmp` | **271 / 271 / 0** |
| GUI typecheck | `cd gui && npm run typecheck` | exit 0（renderer + electron 两份 tsconfig） |
| GUI 新 suite | `node --test ... gui/test/phase2-3-queue.test.ts` | **12 / 12 pass** |
| GUI 全套 | `cd gui && npm test` | `test:layout` 16/16；`test:chat` **197/197** |

口径对齐：`9f18a90` 的祖先已包含 Claude 2.5 的 `test/phase2-5-receipts.test.js`（6 条），
所以全套是 **261（Muse 给的基线）+ 6（2.5）+ 4（本卡）= 271**，与证据文档 §4.3 一致。
干净 worktree 不触发既有 P0-1（`security-isolation.test.js` 中 TEMP 落回 repo 内 `.tmp-sandbox`
的环境断言）；共享工作树里该已知环境项仍会失败，与本卡代码无关。
本卡没有新增测试文件以外的测试修改（`gui/package.json` 只是把新 suite 加进 `test:chat`）。

---

## 5. 交付方“并发处理”说法的核实

1. **只含本卡 25 个文件** —— **成立**。`git show --name-only 9f18a90` 恰好 25 个；
   不含 `src/messages.js`、`src/store.js`、`src/receipts.js`、`src/tools.js`、
   `test/phase2-5-receipts.test.js`。`git show --check` 无空白错误。
2. **最终提交落在 2.5 之上** —— **成立**。父提交是 `aa79913`（`5acdb48` → `aa79913`），
   2.5 的 `0e3c201`/`5acdb48` 都在祖先链上。
3. **`scheduler.js` 无 2.5 hunk 混入** —— **成立**。该文件在本次提交里恰好 4 个 hunk，
   全部是 `_providerFor`、`_agentModelFields`、`agentInfo` claude/dsh 两处字段替换；
   2.5 的 `onTaskStarted` ACK hunk 已在 `0e3c201`。
4. **主树与 worktree 逐文件哈希核对** —— 历史动作本身无法从提交里复核（没有留下哈希清单）；
   但可验证结果一致：`git diff 9f18a90 d1ac356` 只有 2.5 证据文档，`src/` 与 `gui/src/`
   零差异，评审 worktree 的测试全部通过。没有证据表明混入了他人改动。

另：证据文档里“未起 Electron、未做像素级验收”“列表无倒计时”“held 计数按 agent 聚合”
“E-1 未做 live dsh 启动”四条已知限制属实，且与约束（不能重启引擎/装 asar）相符。

---

## 6. 非阻断 errata

| # | 严重度 | 位置 | 问题 | 建议 |
|---|---|---|---|---|
| **E-1** | 低 | `src/store.js:2989-3002`（`deliverySummary`）；`gui/src/lib/chat-queue-status.ts:114-130`、`:161-191` | 群级 held 计数按 **整个 chat 的全部历史** 聚合，且 `held` 行没有离开该状态的路径。探针 D：失败即停后 `held=1`；新 user turn 把 epoch 0→1 后仍是 `held=1`、`pending=0`。结果是失败即停出一条历史消息后，“N 条排队消息已暂停…请确认后重新发送”的 warning 横幅会长期存在，即使已经重发或后续轮次成功。 | 只统计当前 epoch（或最近一个 user turn 之后）的 held；或给 held 行加“已处理/忽略”状态、横幅可关闭；至少把文案改成“历史暂停消息”。 |
| **E-2** | 低 | `gui/src/lib/chat-queue-status.ts:60-77` | 只要有多收件人消息中任一 delivery 是 `failed`/`dead_letter`，气泡就显示“投递失败”（error 样式），即使另一收件人已 `delivered`。探针 B：message 行 `delivered` + deliveries `[delivered, dead_letter]` → `投递失败`。改动前按 message 聚合行会显示“已投递”。 | 仅当没有任何 delivery 成功时才让 failed 压过 delivered；或按收件人分别展示。 |
| **E-3** | 低 | `gui/src/lib/chat-queue-status.ts:161-191` | 群级横幅只看 held/queued，完全忽略 `failed`/`dead_letter`。探针 B：`delivery_status={failed:2}, pending_deliveries=0` 的 chat 返回 `null`，无横幅（消息气泡仍有“投递失败”）。 | 在横幅里补“N 条投递失败”或明确文档化“失败只在消息级显示”。 |
| **E-4** | 极低 | `gui/src/lib/chat-queue-status.ts:60-73` | `dead_letter` 与 `failed` 都返回同一个 `failed` meta（hint=null），丢掉了 `deliveryStatusMeta('dead_letter')` 的“重试已耗尽”提示。 | 在 `messageDeliveryStatus` 里保留 `dead_letter` 的 hint，或统一文案。 |
| **E-5** | 极低 | `gui/src/pages/TaskDetailPage.tsx:361`；`gui/src/lib/task-queue.ts:58-71` | 过期排队横幅用 `banner--warning`，而 `TaskQueueView.tone='error'` 实际未被消费（仓库里没有 `.banner--error`）；证据文档 §2.3 写的是“tone warning→error”。另外 `queueRemainingMs(queue, now)` 的 `now` 参数被 `void now` 忽略，剩余时间完全取自服务端 `queued_ms` 快照。文案正确，只是颜色与 API 语义有口径差。 | 补 `.banner--error` 或把 tone 文案改回 warning；删掉未使用的 `now` 参数或说明它只是测试占位。 |
| **E-6** | 低（覆盖） | `test/phase2-3-gui-queue.test.js`；`gui/test/phase2-3-queue.test.ts` | 新用例只覆盖纯函数/解析层：E-1 用例断言 `resolveAgentModel().provider === null`，但没有断言实际 `dsh.start()` 不传 `--patch`；GUI 只测纯模型，没有组件渲染。本次评审用 fake-dsh 探针补上了前者，组件接线只有 typecheck。 | 把本次探针固化成一条 fake-CLI 用例（无 provider → argv 无 `--patch`）；GUI 组件渲染可在允许起 Electron 的批次补。 |
| **E-7** | 极低 | `src/chats.js:409` | `list_chat_messages` 每条消息各查一次 `listMessageDeliveries`（N+1）。当前 50 条/页、2 个收件人的规模可接受，但列表放大后会线性增加 SQLite 查询。 | 需要时改成按 message_id 批量查询一次。 |

---

## 7. 结论

- **PASS，0 blocker。** 卡面 4 个验收面（列表位置/原因、详情计时/过期、queue_full 文案、
  held=已暂停）和 E-1/E-2 两条 errata 均按卡面复现；回归无新增失败。
- 本次最值得下一批处理的是 **E-1（held 横幅按历史全量计数）**：功能正确但会让界面长期
  显示“已暂停”提示；E-2/E-3 是多收件人与失败投递的展示口径，可一并考虑。
- 本次评审只读：未改产品代码、未 push、未重启引擎、未安装 app.asar、未改 engine.env/token；
  唯一新增文件是本报告。探针脚本在 `C:\Claude\aw-probe-p23`（仓库外），评审 worktree
  `C:\Claude\aw-review-9f18a90` 验证后删除。

---

## 附录：探针输出

```text
# 探针 A：GUI 纯函数（node --experimental-strip-types，从 gui/src 直接 import）
queueFull = {kind:"queue_full", title:"任务队列已满，任务未创建",
             detail:"当前排队 2/3。…不会创建任务行，也不会产生孤儿任务。", queueSize:2, queueLimit:3}
heldWinsOverDelivered = {label:"已暂停", tone:"warning"}
heldReason = "previous task t ended FAILED (Q12 failure stop)"
mixedDeliveredDeadLetter = {label:"投递失败", tone:"error"}
expired = {expired:true, tone:"error", title:"排队第 1 位",
           detail:"并发已满，等待其他任务结束 · 已等待 11 分 40 秒 · 已超时，等待引擎结算"}
failedOnlyBanner = null
fallbackQueued = {agent:"claude", queued:3, held:0, failed:0}

# 探针 B：held 优先级（GUI）
message(status=delivered, deliveries=[delivered,held]) -> 已暂停
message(status=delivered, deliveries=[delivered,dead_letter]) -> 投递失败   # E-2

# 探针 C：E-1 无 provider（真实 Scheduler + fake-dsh，独立 worktree）
argvHasPatch=false argvHasProfile=true
taskModel=model-only taskModelSource=engine-config
runProvider=null runModel=model-only state=COMPLETED
log="dsh per-agent model model-only has no provider; profile default applies"

# 探针 C 对照：provider=bailian
argvHasPatch=true runProvider=bailian runModel=provider-model state=COMPLETED

# 探针 C2：空白 env
{"p":null,"d":{"provider":null,"model":null,"source":"cli-default"}}

# 探针 D：held 行跨新 epoch 仍计入
epochAfter=1 heldAfterFail=1 heldAfterNewUserTurn=1 pendingAfterNewUserTurn=0
heldRowStatus=held streamRowStatus=held
```

```text
# 回归实测
backend typecheck: checked 65 JavaScript files; 0 failure(s)
new backend suite: tests 4 / pass 4 / fail 0
backend full (clean TEMP): tests 271 / pass 271 / fail 0
gui typecheck: exit 0
gui new suite: tests 12 / pass 12 / fail 0
gui full: test:layout 16/16; test:chat 197/197
```

---

## 8. 本会话独立复验（2026-11-29，task `82aebb32-e7c4-4e54-a3f2-1e9f13783c0d`）

Muse 重新派发本卡后，本会话再次从零复跑，不采信上文与交付方数字：

- 当前 HEAD `e104399` 只比 `9f18a90` 多本报告与 2.5 证据文档；`git diff 9f18a90 e104399 -- src gui/src gui/test test` 为空，被评审代码完全一致。
- 后端 typecheck：`checked 65 JavaScript files; 0 failure(s)`。
- 新后端 suite：**4 / 4 pass**。
- 后端全套（`TEMP=TMP=TMPDIR=C:\Claude\aw-review-tmp`）：**271 tests / 270 pass / 1 fail**。唯一失败是既有 P0-1 `security-isolation.test.js:292`「the repository workbench.env is still readable」——仓库根存在未跟踪的 `workbench.env`（2026-11-18），属已知环境项，与 `9f18a90` 无关；**无新增失败**。
- GUI typecheck：**exit 0**（renderer + electron 两份 tsconfig）。
- GUI 新 suite：**12 / 12 pass**；GUI 全套：`test:layout` 16/16、`test:chat` **197 / 197**。
- 并发事实复核：`9f18a90` 恰 **25** 个文件、父提交 `aa79913`、`5acdb48`（2.5）在祖先链、`src/scheduler.js` 恰 4 个 hunk、`git show --check` 无空白错误。
- errata 复核仍成立：`deliverySummary`（`src/store.js:2989-3002`）按整个 chat 的 agent+status 聚合、无 epoch 作用域，且 held 行没有自动离开该状态的路径（errata #1）；`messageDeliveryStatus` 中任一 delivery 为 `failed`/`dead_letter` 会压过已 `delivered` 的收件人（errata #2）；`chatQueueNotice` 忽略 failed-only（errata #3）。
- 另确认 dsh 执行器确实仅在 `modelInfo.provider` 存在时写 `--patch`，否则记 `has no provider; profile default applies`（`src/executors/dsh.js:282-296`），E-1 的“无 provider 不写 patch”在代码层成立。

**结论不变：PASS，0 blocker；7 条非阻断 errata，其中 errata #1（held 横幅按 chat 历史全量计数）仍是最值得下一批处理的一项。**