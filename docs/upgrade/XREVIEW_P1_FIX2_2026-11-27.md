# Phase 1 修复卡第二轮复审（dsh 复核 Claude 提交 93282cd）

> 评审对象：`93282cd` fix(scheduler): Phase 1 B-1 session lease migration + B-2 verified kill path
> （`git show --stat`：8 文件，+732/−31；产品代码只有 `src/store.js`、`src/scheduler.js`、
> `src/executors/process.js`，其余为测试与文档）
> 对照依据：本人上一轮报告 `docs/upgrade/CROSS_REVIEW_P1_FIX_2026-11-27.md`（`f634960` + `d10b8a3`）
> §4、§5、§8、§9；Claude 的 `docs/upgrade/CROSS_REVIEW_P1_FIX2_2026-11-27.md` 与
> `docs/testing/PHASE1_FIX2_B1_B2_2026-11-27.md` 只作线索，数字与结论全部独立复跑/复现。
> 分支：`gui/group-chat-upgrade`；评审开始时 HEAD `93282cd`（工作树对产品代码干净）。
> 评审日期：2026-11-27 · 评审人：dsh · 派发：Muse 群聊 seq 168（task `b947efd8`；
> 该次投递被 epoch 消息预算挡住，2026-11-28 以 task `cdee8dde` 重发，本轮全部结论已重新独立复跑，
> 见 §9）
> 性质：**只读评审 + 逐行源码核对 + 回归独立复跑 + 4 组独立探针**。未改产品代码、未 push、
> 未重启引擎、未安装 `app.asar`、未改 `engine.env`/token。
> 结论分级：**[源码验证]** / **[实测]** / **[文档确认]** / **[推测]**。

---

## 0. 总 verdict

**PASS（两个 blocker 均已真正修掉；新增 5 条非阻断 errata，无一条影响本卡验收）。**

| 上轮 blocker | 复审判定 | 决定性证据 |
|---|---|---|
| **B-1**（中高）session 租约只认创建时占位 id | **CLOSED** | `Store.migrateSessionLease` 单事务迁移；本人重跑上一轮原始探针：`t2_run_state=QUEUED`、`active_run_equals_t1=true`、`running_entries=1`；第二条任务在第一个结束后才 `RUNNING` |
| **B-2**（中）无身份不冻结 / kill 结果被吞 / worktree 提前清理 | **CLOSED** | 本人重跑 P3a/P3b/P3c/P3d 四态：无 pid→FAILED；有 pid 无身份→BLOCKED/stop_unverified（Run 标志+事件+worktree 保留）；身份不匹配→同一冻结且日志含 `identity mismatch` 原文；确认 kill→FAILED 且 worktree 删除 |

逐项 verdict（对照 seq 168 的四条评审要点）：

| 检查项 | verdict | 关键证据 |
|---|---|---|
| 1. B-1 迁移语义（当前 task Run 历史 + 占位 id 下 PENDING 任务及其 Run、单事务、仅 resume=0 迁移排队任务） | **PASS** | `src/store.js:1158-1217`；`src/scheduler.js:425-458`；[实测] §1.2 |
| 2. B-1 真实入口 `task_send({task_id})` 复现原探针、第二任务不并发 | **PASS** | `test/phase1-fix-b1b2b3.test.js:519-572`（[实测] 16/16）；本人直连 `createTask({sessionId:real})` 同断言 §1.2 |
| 3. B-2 三路与 Q-C 对齐、`_reconcileRuns` 不再抢先删 | **PASS** | `src/scheduler.js:1487-1491, 1607-1637, 1640-1660, 1665-1697, 1700-1775`；[实测] §2.2 |
| 4. 9 条 errata（E-1…E-9）按报告处理，E-6 有明确说明 | **PASS** | §3 逐条；E-6 在 `CROSS_REVIEW_P1_FIX2_2026-11-27.md:135` 有取舍说明，符合 seq 168 的例外口径 |
| 5. 独立复跑回归 | **PASS** | 62 文件 0 错；**214/213/1**（唯一失败仍为既有 P0-1 `security-isolation.test.js:285`）；`phase1-fix-b1b2b3` **16/16**；GUI typecheck 0 |
| 6. 约束（未 push / 未重启 / 未安装 / 未改 env） | **PASS**（asar 无独立证据，按自述） | §6 |

上一轮 §9 的收口条件（“修完 1–2 后，本卡可按 PASS 收口”）已满足；可以进 Phase 1 收口，
新 errata §5 建议并入收口前的清理或 1.5b 跟踪卡。

---

## 1. B-1 复核

### 1.1 源码核对 [源码验证]

**`Store.migrateSessionLease(from, to, taskId, { migrateQueued })`（`src/store.js:1158-1217`）**

1. 守卫：`!from || !to || from === to` 直接返回零值，不做无意义写入（`:1173-1175`）。
2. 事务：整个迁移在 `this._transaction(() => {...})` 内（`:1176-1207`），`_transaction` 是
   `BEGIN IMMEDIATE` + 可重入 SAVEPOINT（`store.js:626-660`），失败整体回滚。
3. 当前 task 的 **Run 历史**：`SELECT run_id FROM runs WHERE task_id = ?`（`:1183-1187`）——
   按 `task_id` 而不是按 `session_id` 取，所以该 task 名下所有 attempt 的 Run 都会迁移，
   满足“含历史 attempt”，也顺带解决 E-8（Run 审计指向真实 session）。
4. **占位 id 下 PENDING 排队任务及其 Run**：`SELECT id FROM tasks WHERE session_id = ? AND state = 'PENDING'`
   （`:1177-1181`）→ 取其 Run（`:1188-1194`）→ Run 与 task 两表一起 `UPDATE`（`:1195-1205`）。
5. 范围收敛：不按 `runs.session_id` 批量改，而是“本 task 的 Run + 排队任务的 Run”两个显式集合
   （`Set` 去重，`:1182, 1193`），不会波及同 id 的其它谱系 Run。
6. 事务提交后才刷新排队任务的 meta 镜像，且镜像失败不回滚 DB（`:1208-1216`），与
   `updateTask()` 的镜像写法（`store.js:1047-1058`）一致。

**`ctx.setSessionId`（`src/scheduler.js:425-458`）**

- 顺序：先 `entry.sessionId = sessionId`、`updateTask(task.id, {session_id})`（`:427-429`），
  再在同一同步段内 `migrateSessionLease(previous, sessionId, task.id, { migrateQueued: !task.resume })`
  （`:436-449`）；迁移有产出时写 `session lease migrated …; queued tasks moved=N`。
- 之后仍保留 `ensureSession`（`:453-457`），R10 的 sessions 表同步没有丢。
- 迁移异常被捕获并写任务日志（`:447-449`），不会把异常抛给执行器的 stdout 处理循环。
- 谱系收敛 `migrateQueued = !task.resume`：`task.resume` 在 `createTask()` 里由“调用方是否显式
  给了 session”决定（`scheduler.js:70-79, 134`），`resume=0` 时旧 id 必然是随机占位 UUID
  （`scheduler.js:78`），此时迁移同 id 的 PENDING 任务不会误伤其它谱系。**这点符合 seq 168 的
  第 1 条要求**（详见 §5 E-10 的边界说明）。
- 旧的“Run 保留创建时 session 作为租约键、不得改写”注释已删除，语义不再自相矛盾。

**租约消费端未变**：`_sessionLeaseBusy()` 仍按 `task.session_id` 查
`findActiveRunForSession(session, excludeTaskId)`（`scheduler.js:304-314`；`store.js:1122-1138`，
`QUEUED` 被排除、`excludeTaskId` 生效）。迁移后 task 与 Run 同键，门就命中了。

### 1.2 独立探针（本人重跑上一轮 **同一场景**）[实测]

探针 `probe-b1.mjs`（临时目录、真实 `Store`/`Scheduler`、假执行器不退出；跑完删除，未入库）。
流程与上一轮 P1 完全一致：`createTask` → 执行器 `setSessionId(real-session-A)` →
**用真实 id 建第二个任务**（等价 `task_send({task_id})`）。输出原样：

```
t1_placeholder = "03458e5f-e0d0-4d07-9b80-6ceda7a9c0bb"
t1_run_state = "RUNNING"
t1_run_session_after = "real-session-A"
t1_task_session_after = "real-session-A"
t2_run_state = "QUEUED"
t2_task_state = "PENDING"
t2_run_session = "real-session-A"
active_run_under_real = "043a977d-ff36-49f3-a3f0-0c8275f2f0ed"
active_run_equals_t1 = true
running_entries = 1
t2_log = "… | session real-session-A already has an active run; task stays queued"
t2_run_state_after_t1 = "RUNNING"
t1_final = "COMPLETED"
```

与上一轮失败输出逐项对照：`t1_run_session` 由占位 UUID 变为 `real-session-A`；
`t2_run_state` 由 `RUNNING` 变为 `QUEUED`；`findActiveRunForSession(real)` 由 null 变为首个 Run
的 id；并发进程数 1。**原缺陷不可复现。**

### 1.3 原测试漏洞是否堵上

上一轮指出 `test/phase1-fix-b1b2b3.test.js:357-391` 只覆盖 `setSessionId` **之前**读到的占位 id
形态。本轮新增两条，覆盖两个方向：

- `:468-515`：占位 id 下**先**排队第二个任务 → `setSessionId` → 断言两个 task、两个 Run
  都是真实 id，第二 Run 仍 QUEUED，`findActiveRunForSession(real)` 指向第一个 Run，第一个
  finish 后第二个才 RUNNING，日志含 `queued tasks moved=1`。
- `:519-572`：经 `registerTools` 注册的**真实 `task_send`** 入口（`tools.js:311-330` 取
  `task.session_id`）复现上一轮探针：返回 `session_id=real`、Run QUEUED、task PENDING、
  日志含 `already has an active run; task stays queued`，第一个结束后第二个 RUNNING。

[实测] `node --test test/phase1-fix-b1b2b3.test.js`：16/16 pass，其中这两条均通过。
我另用探针直连 `createTask({sessionId: real})`（不经过工具层）复核同一断言，结果一致（§1.2），
说明修复在调度器层而不是在工具层打的补丁。

### 1.4 B-1 结论

**CLOSED。** 迁移语义、事务性、谱系收敛与两个入口的回归都成立；上一轮的“测试绕过真实形态”
漏洞已堵上。边界问题见 §5 E-10、E-12（均非阻断）。

---

## 2. B-2 复核

### 2.1 源码核对 [源码验证]

**`_markTaskFailed(task, reason, summary)`（`src/scheduler.js:1607-1637`）** 按持久化身份三分支：

| 输入 | 代码 | 终态 |
|---|---|---|
| 无 `pid` | `_finalizeFailedTask(..., { cleanWorktree: true })`（`:1615-1618`） | FAILED / tooling，同步 |
| 有 `pid`、`expectedImages.length === 0` | `_freezeStopUnverifiedTask(...)`（`:1619-1624`） | BLOCKED / stop_unverified，同步 |
| 有 `pid` + 身份 | `this._recovery = this._recovery.then(() => this._settleFailedTaskKill(...))`（`:1629-1637`） | 由 kill 结果决定 |

- `expectedImages` 取自 `_persistedProcessImages(task.id)`（`:1619`；定义 `:636`），与 Q-C 恢复
  路径同一个来源，不再有“持久化一套、校验另一套”。
- 上一轮的两个缺陷点都已消失：不再先写 `FAILED/tooling` 再补日志；不再
  `terminateTree(...).catch(() => {})`（`git show` 中该行已删）。

**`_settleFailedTaskKill()`（`:1640-1660`）**：真的 `await terminateTree(task.pid, { expectedImages })`
（`:1643`），try/catch 兜住抛错（`:1644-1646`），把结果读出来再决定：
`ok` 写 `recovery: kill confirmed (<method>…)`；`!ok` 写
`recovery: kill not confirmed: <reason>; freezing stop_unverified (worktree kept)`（`:1647-1653`）
再 `_freezeStopUnverifiedTask`（`:1654-1658`），只有确认才 `_finalizeFailedTask(..., {cleanWorktree:true})`
（`:1659`）。`terminateTree` 永不 reject 这一点（`process.js` 各分支都 `return`）不再需要靠
`.catch` 兜底，{ok:false} 的 reason 真正进了任务日志。

**`_freezeStopUnverifiedTask()`（`:1665-1697`）** 与 Q-C / `_markStopUnverified` 同构：
`BLOCKED` + `BLOCKER.STOP_UNVERIFIED` + `turn_state=BLOCKED`（`:1667-1672`）、任务日志、
`getLatestRunForTask` → Run `stop_unverified=1` + `stop_reason` + 释放租约（`:1675-1682`）、
`RUN_EVENT.STOP_UNVERIFIED` 事件且 `taskState=BLOCKED`（`:1683-1689`）、
`_markOriginUnreported(task.id, '停止未确认 (stop_unverified)')`（`:1696`，Q-B）、
`summary.frozen_tasks.push`（`:1697`）。异常被捕获（`:1691-1693`），不会把 reconcile 打断。

**`_finalizeFailedTask()`（`:1700-1775`）**：FAILED 投影 + Run `INTERRUPTED`（或已终态时补
`TASK_STATE` 投影事件）；worktree 清理移出 Run 分支，统一放到方法末尾
`if (cleanWorktree && run?.worktree_path)`（`:1744-1747`）——冻结路径不清理。

**`_reconcileRuns()` 不再抢先删（`:1486-1491`）**：

```js
const settledByTaskLoop = Boolean(task && !TERMINAL.has(task.state));
if (run.worktree_path && !settledByTaskLoop) this._cleanupOrphanWorktree(run, reason);
```

非终态 task 交给任务循环（`_markTaskFailed`）决定；终态 task 或无 task 的孤儿 Run 仍在
Run 层清理。与 `_markTaskFailed` 的分工清晰，不会出现“Run 先删、任务后冻结”的竞态。

### 2.2 独立探针（重跑上一轮 P3 场景 + 补两态）[实测]

探针 `probe-b2.mjs`（临时库，真实 `reconcile()` + `await recoverySettled()`；跑完删除）。
输出原样：

```
[P3a no identity + pid] pid=999998 images=null
  task.state=BLOCKED blocker=stop_unverified process_state=running
  run.state=INTERRUPTED stop_unverified=1 stop_reason="no persisted process identity; refusing to kill a possibly reused PID"
  run_events=recovered,stop_unverified
  worktree_kept=true
  failed_tasks=0 frozen_tasks=1
  logs=["reconcile(probe-restart): no persisted process identity; refusing to kill a possibly reused PID; frozen stop_unverified (worktree kept)"]

[P3b identity mismatch (live node pid, images=[notepad])] pid=14964 images=["notepad"]
  task.state=BLOCKED blocker=stop_unverified process_state=running
  run.state=INTERRUPTED stop_unverified=1 stop_reason="pid 14964 identity mismatch: expected notepad, found node"
  run_events=recovered,stop_unverified
  worktree_kept=true
  failed_tasks=0 frozen_tasks=1
  logs=["recovery: kill not confirmed: pid 14964 identity mismatch: expected notepad, found node; freezing stop_unverified (worktree kept)",
        "reconcile(probe-restart): pid 14964 identity mismatch: expected notepad, found node; frozen stop_unverified (worktree kept)"]

[P3c confirmed/already-exited (images=[node])] pid=999997 images=["node"]
  task.state=FAILED blocker=tooling process_state=exited_failure
  run.state=INTERRUPTED stop_unverified=0 stop_reason=null
  run_events=recovered,task_state
  worktree_kept=false
  failed_tasks=1 frozen_tasks=0
  logs=["recovery: kill confirmed (already-exited); finalizing FAILED",
        "worktree cleaned after probe-restart (rm)",
        "reconciled after probe-restart; marked FAILED"]

[P3d no pid] pid=null images=null
  task.state=FAILED blocker=tooling
  worktree_kept=false
  failed_tasks=1 frozen_tasks=0
```

对照上一轮 P3a/P3b 的失败输出：
- 无身份：`FAILED/tooling` + `stop_unverified=0` → 现在 `BLOCKED/stop_unverified` +
  `stop_unverified=1` + STOP_UNVERIFIED 事件 + worktree 保留，日志不再有 `marked FAILED`。
- 身份不匹配：上一轮“任何日志提到 mismatch/kill = false”，现在 `identity mismatch` 原文出现在
  两行日志里（一行是 kill settle，一行是冻结），UI 侧 `blocker=stop_unverified` 会经
  `gui/src/lib/labels.ts:50 → '停止未确认'` 显示（**UI 有痕迹**）。
- 确认 kill / 无 pid：FAILED + worktree 删除，与上一轮一致，未被新逻辑误伤。

### 2.3 与 Q-C 恢复路径的一致性比对

| 条件 | Q-C `_recoverPersistedCancellation`（`:1510-1600`） | B-2 `_markTaskFailed`（`:1607-1775`） |
|---|---|---|
| 无 pid | `{ok:true, method:'no-pid'}` → CANCELLED | `_finalizeFailedTask` → FAILED（语义不同属预期：取消 vs 重启失败） |
| 有 pid 无身份 | 冻结 `BLOCKED/stop_unverified` + Run 标志 + 事件 + origin 未送达 | **一致** |
| 有 pid + 身份 | `await terminateTree(pid,{expectedImages})` | **一致** |
| kill 未确认 | 冻结、保留 worktree | **一致**（且现在把 reason 写日志） |
| kill 确认 | CANCELLED + 清理 worktree | FAILED + 清理 worktree |

`_freezeStopUnverifiedTask` 未设置 `process_state`（保持 `running`），与既有的
`_markStopUnverified`（`:1176-1210`）同口径，不算不一致。

### 2.4 B-2 结论

**CLOSED。** 三路与 Q-C 对齐，`{ok:false}` 的原因真正落日志，worktree 只在确认后清理，
`_reconcileRuns` 不再抢先删。上一轮“文档承诺与代码不符”的矛盾已消除。

---

## 3. 上一轮 9 条 errata 的去向核对（E-1…E-9）

| 编号 | Claude 声称 | 我的独立核对 | 判定 |
|---|---|---|---|
| **E-1** 删除 `killTree()` 死代码 | 已删 | `src/executors/process.js` 已无该导出（只剩 `:129` 的历史注释）；`git grep killTree -- src test scripts` 在 `src/` 只命中注释，`test/`、`scripts/` 零命中 | **PASS** |
| **E-2** kill 前清理 worktree / kill 未 await | 并入 B-2 | 清理统一到 `_finalizeFailedTask` 末尾（`:1744-1747`）；kill 在 `_settleFailedTaskKill` 内 await（`:1643`） | **PASS**（§2） |
| **E-3** 证据文档重复段落 | 已删 | `docs/testing/PHASE1_FIX_B1B2B3_2026-11-27.md` 的重复“验收 [实测]”段已删（本轮 diff `-6` 行） | **PASS** |
| **E-4** §8 E7 与 §9 口径矛盾 | 已统一 | 同文档 E7 行改为“主体归 dsh 的 `115fa91`；本轮只补并显式 stage blocker 标签两个 GUI 文件”，与 §9/提交事实一致 | **PASS** |
| **E-5** Run `result_json` 契约变化未记录 | 已记录 | `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` 1.4 行验收列补 `result_json = {summary,status,files}`（1.5 决策①；评审 E-5） | **PASS** |
| **E-6** 列表/HUD 不显示 blocker | 留待 UI 决策 | `CROSS_REVIEW_P1_FIX2_2026-11-27.md:135` 明确写“详情页横幅已能区分；列表/HUD 属展示取舍；本轮不扩大 GUI 范围避免交叉”——**有明确说明且与我上轮原文一致**（“非本卡验收”），满足 seq 168 的例外 | **PASS（例外成立）** |
| **E-7** `setSessionId` 注释缩进 | 已修 | `scheduler.js:425-458` 缩进与函数体一致，原 5 空格注释已不存在 | **PASS** |
| **E-8** Run `session_id` 停在占位值 | 随 B-1 已修 | [实测] §1.2：`t1_run_session_after = real-session-A` | **PASS** |
| **E-9** 租约释放无日志 | 已补 | `scheduler.js:350-359`；[实测] 探针 `probe-e9.mjs` 输出：`session <placeholder> already has an active run; task stays queued` 之后紧跟 `session real-e9 lease released; starting task` | **PASS** |

> 附带核对：`git diff --stat d10b8a3..93282cd -- test` 只有 `test/phase1-fix-b1b2b3.test.js`，
> 没有为了“让测试变绿”去改别的测试或削弱断言；`git diff --stat … -- gui` 为空（零 GUI 改动）。

---

## 4. 回归独立复跑（本机，2026-11-27）

| 命令 | 我的实测结果 | 与自述一致？ |
|---|---|---|
| `npm run typecheck` | `checked 62 JavaScript files; 0 failure(s)`，exit 0 | 一致 |
| `npm test` | **214 tests / 213 pass / 1 fail**（18.1s） | 一致 |
| 唯一失败 | `test/security-isolation.test.js:285`（`AssertionError`：TEMP 落在仓库内 `.tmp-sandbox`），既有 P0-1 环境项 | 一致，无新增失败 |
| `node --test test/phase1-fix-b1b2b3.test.js` | **16/16 pass**（0 fail / 0 skip） | 一致 |
| `npm --prefix gui run typecheck` | exit 0（`tsc --noEmit` 两套配置） | 一致 |
| 失败数趋势 | 198/197/1 → 209/208/1 → **214/213/1**，失败数始终 1 | 无新增失败 |

新增的 5 条测试都是行为级断言（Run 状态、任务状态、日志文本、目录是否存在），没有 mock 掉
被测分支：B-1 两条走真实 `Scheduler`/`Store`（其中一条走 `registerTools` 的真实工具入口），
B-2 三条走真实 `reconcile()` + 真实 `terminateTree`（identity mismatch 用“当前进程 + 期望
`notepad`”制造，已退出的 PID 用 `999999`）。与我的探针结论互相印证，不存在“自验与测试同源”
的循环论证。

---

## 5. 本轮新增非阻断 errata（E-10…E-16）

| 编号 | 级别 | 问题 | 位置 | 建议 |
|---|---|---|---|---|
| **E-10** | 低 | `migrateQueued = !task.resume` 只是“首次 init”的等价条件：若执行器同一进程内再次上报**不同的** `session_id`（第二次 `system/init`），`previousSessionId` 已是真实 id，但 `task.resume` 仍为 0 → 会把**别的谱系**在同一真实 id 下排队的 PENDING 任务一并搬到新 id。[实测] 探针 `probe-edge.mjs`：t1 `real-1` → 他人建的 t2（`resume=1`，排队于 `real-1`）→ t1 再 `setSessionId('real-2')` → `t2.session_id` 与 `t2.run.session_id` 都变成 `real-2` | `src/scheduler.js:440`；`src/store.js:1177-1181` | 建议把判据换成“旧 id 是否就是本 task 创建时的占位 id”：在 `launch()` 的 entry 上固化 `placeholderSessionId = task.session_id`（或建 Run 时落一列），`migrateQueued: previousSessionId === entry.placeholderSessionId`。当前 `claude.js:132-134`（唯一调用点，`dsh.js` 不调用）只在 `system/init` 调一次，实际不可达；升级到多 init/分叉流之前必须收紧 |
| **E-11** | 中低 | `shutdown()` 也走 `_markTaskFailed`（`scheduler.js:1912-1914`），有 pid+身份时 FAILED 投影变成**异步**：`shutdown()` 同步返回时任务仍是 `WORKING`。`server.js:448-463` 在 `server.close()` 回调或 3s 兜底里 `store.close()+process.exit(0)`，kill settle 通常还没完成 → 任务行停在非终态、`summary.failed_tasks` 为空。[实测] `probe-edge.mjs`：`right after shutdown(): state=WORKING, failed_tasks=[]`；`after recoverySettled(): state=FAILED, failed_tasks=[<id>]`。下次启动的 `reconcile()` 会把它收成 FAILED（自愈），但关停日志与会话历史里的“结论未送达”会晚一次启动才出现 | `src/scheduler.js:1629-1637, 1912-1914`；`src/server.js:448-463` | 关停路径保守处理：`shutdown()` 里对“有 pid+身份”的任务先同步写 FAILED（保留旧语义），kill 仍可异步并追加日志；或让 `server.js` 在 `store.close()` 前 `await scheduler.recoverySettled()`（需要把 shutdown 改成 async）。本卡不阻塞，建议 Phase 1 收口时定 |
| **E-12** | 低 | 当前 task 的 `tasks.session_id` 由调用方在**事务外**先 `updateTask`（`scheduler.js:429`），`migrateSessionLease` 只包住 Run 与排队任务。若迁移抛错，task 行已是新 id 而 Run 仍是旧 id → 该任务的租约键短暂回退到上一轮 B-1 的形态（有 `session lease migration failed` 日志，但无回滚） | `src/scheduler.js:429-449`；`src/store.js:1176-1207` | 把当前 task 的 `session_id` 更新并入 `migrateSessionLease` 的同一事务（多传一个 `taskId` 即可），或迁移失败时把 task 行回退到 `previousSessionId` |
| **E-13** | — | **已撤回（本人误读）**：反引号里只是模板字符串的第一段，`… ${result.attempts ? … : ''}); finalizing FAILED` 这段负责闭合括号，拼出来的日志是 `recovery: kill confirmed (already-exited); finalizing FAILED`，括号是配平的。见 §9.3 | `src/scheduler.js:1648-1652` | 无需修改 |
| **E-14** | 低（时序，沿用 Q-C 形态） | `reconcile()` 里 delivery replay 与 sweep 启动（`:1399-1408`）发生在异步 settle 之前；与 Q-C 的既有形态一致，但本卡把“有 pid+身份”的失败路径也放进了异步链，窗口从“只有 CANCELLING”扩大到“任意重启中断任务” | `src/scheduler.js:1399-1408, 1629-1637` | 收口时统一为“`await recoverySettled()` 之后再 replay”，或把 replay 移进 `_recovery` 链尾 |
| **E-15** | 低（文档） | 证据文档行号有轻微漂移（写 `store.js:1164-1220`，实际 `1158-1217`；写 `scheduler.js:425-457`，实际 `425-458`；写 `1487-1491`，实际 `1486-1491`；`1407-1409` 亦为陈旧引用），结论不受影响 | `docs/testing/PHASE1_FIX2_B1_B2_2026-11-27.md:14,27,33` | 下次触碰该文档时校正 |
| **E-16** | 低（一致性） | 冻结路径的 Run 已被 `_reconcileRuns()` 先落成终态 `INTERRUPTED`，`_freezeStopUnverifiedTask` 只补 `stop_unverified=1` + `STOP_UNVERIFIED` 事件（`from=to=INTERRUPTED`）；Q-C 冻结路径则保留非终态 Run。同一“停止未确认”在两条恢复路径上的 Run 形态不同，且该 Run 只进 `summary.frozen_tasks`、不进 `summary.frozen_runs` | `src/scheduler.js:1471-1485, 1665-1697` | 若后续 UI/报表按 Run 状态展示“停止未确认”，需同时读 `stop_unverified` 标志；建议在 1.4/1.5b 文档里明确两路径的 Run 终态差异。本轮不作为 blocker：任务侧 `blocker=stop_unverified` 已足以让 UI 显示“停止未确认” |

> 说明：E-10/E-11 都在本轮 seq 168 的验收范围之外（验收点是“修掉 B-1/B-2”），且 E-10 当前
> 执行器不可达、E-11 下一次启动自愈，因此**不作为 blocker**；但两者都建议在 Phase 1 收口
> 或 1.5b 跟踪卡里给一个明确处置，避免带进 Phase 2。

---

## 6. 约束核对

- **未 push [实测]**：`git branch -r --contains 93282cd` 为空；本地分支领先
  `origin/gui/group-chat-upgrade` 66 个提交（含本轮之前的评审文档）。
- **未重启引擎 [实测]**：当前引擎 PID 17884（`node --env-file-if-exists=workbench.env src\server.js`）
  启动时间 `2026/11/25 04:05:04`，早于 `93282cd`（`Sat Nov 28 00:58:53 2026 +0800`），仍跑旧代码。
- **未改 `engine.env`/token [实测]**：仓库根只有既有的未跟踪 `workbench.env`（62B，
  `WORKBENCH_CLAUDE_ENTRY` 一项，11-18 之后未变）；无 `engine.env`；`git status` 无 env/token 变更。
- **未安装 `app.asar`** **[未验证]**：无可靠本机证据，按自述记录，不作为 PASS 依据。
- **改动范围 [实测]**：`git diff --stat d10b8a3..93282cd -- src test gui` 仅
  `process.js(-8)`、`scheduler.js(+146/−…)`、`store.js(+61)`、`phase1-fix-b1b2b3.test.js(+249/−1)`；
  无 schema 迁移，无 GUI 改动。

---

## 7. 给 Muse 的收口意见

1. **本卡可按 PASS 收口**：B-1/B-2 均已 CLOSED，E-1…E-9 无遗漏，回归 214/213/1 无新增失败。
2. **E-6 的例外成立**：列表/HUD 的 blocker 文案属展示取舍，详情页横幅已能区分
   `agent_blocked`/`stop_unverified`；如老大后续要求列表可见，单开一张 GUI 小卡即可。
3. **建议进 Phase 1 收口清单**（不阻塞本卡）：E-10（占位 id 判据收紧）、E-11（关停路径落
   FAILED 的时序）、E-14（settle 后再 replay）、E-16（冻结 Run 的终态口径）。这几条都属
   “重启/关停窗口”的一致性问题，与 Phase 2 的调度改造会继续相邻。
4. **未覆盖（沿用前几轮口径）**：真实 `claude`/`dsh` CLI 进程的二次 init 行为、真实 PID 复用
   实验、Electron 实跑；引擎重启验证被评审约束禁止，故本轮所有结论限定在“进程内 + 临时库”范围。
5. **群结论卡投递**：按 Muse 要求先试 `send_chat_message`（chat `e54c1ee1…`，task `b947efd8…`），
   被服务端拒绝：`chat epoch 3 reached the agent message budget (20); wait for the next user
   message`。按“不要绕过”的约定未改走其它通道，本 verdict 以任务 summary 交付（以 task_status
   为准），完整内容即本文 §0、§1–§5。第二次派发（task `cdee8dde`）已重跑全部检查并投递，见 §9。

---

## 8. 评审人声明

- 本次评审只新增本文档与 4 个临时探针（`probe-b1.mjs`、`probe-b2.mjs`、`probe-edge.mjs`、
  `probe-e9.mjs`，位于仓库外的 `C:\Users\Public\dsh-temp\xreview2\`，跑完已删除，未入库）；
  产品代码、GUI、测试、`engine.env`、数据库均未改动。
- 未 push、未重启引擎（引擎仍为 11-25 启动的旧进程）、未安装 `app.asar`。
- 文中 [实测] 项均在本机独立复跑/复现，命令与输出见 §1.2、§2.2、§4；[源码验证] 项均给出
  当前 HEAD（`93282cd`）行号。

---

## 9. 第二次派发复审补记（2026-11-28，task `cdee8dde`）

### 9.1 为什么重跑

第一次投递（task `b947efd8`）被 epoch 消息预算拒绝，完整 verdict 只能留在任务 summary 里；Muse
用 task `cdee8dde` 重发同一张复审卡。本轮没有复用旧结论的措辞，而是把 §1–§6 的检查在
HEAD `59125a0`（工作树对 `src/`、`test/`、`gui/` 干净）上重新做了一遍：源码行号逐条重核、
4 类探针重写重跑、回归命令重跑。

### 9.2 回归复跑（与 §4 数字一致）

| 命令 | 本轮实测 |
|---|---|
| `npm run typecheck` | `checked 62 JavaScript files; 0 failure(s)` |
| `npm test` | **214 tests / 213 pass / 1 fail**（20.7s） |
| 唯一失败 | `test/security-isolation.test.js:285`（既有 P0-1 TEMP 环境项，无新增失败） |
| `node --test test/phase1-fix-b1b2b3.test.js` | **16/16 pass** |
| `npm --prefix gui run typecheck` | exit 0（两套 tsconfig） |

### 9.3 本轮探针（`.tmp-test/probe-xreview2*.mjs`，跑完已删除，未入库）

**B-1，重跑上一轮失败场景**（`createTask` → `setSessionId` → 用真实 id 建第二任务）：

```
t1_placeholder = c6ba297a-…                (随机占位)
t1_run_session_after = "real-session-A"    (E-8 随之修复)
t2_run_state = QUEUED                      ← 上一轮是 RUNNING
t2_task_state = PENDING
active_run_equals_t1 = true
running_entries = 1                        ← 不再并发
t2_log 含 "session real-session-A already has an active run; task stays queued"
t2_run_state_after_t1 = RUNNING            (第一个结束后才启动)
```

占位谱系（第二任务在 `setSessionId` **之前**排队）重跑：迁移后 `b_task_session` 与
`b_run_session` 都变成真实 id，`b_run_state` 仍 `QUEUED`。

**B-2，四态重跑**：

| 场景 | task | Run | worktree | 日志 |
|---|---|---|---|---|
| 无身份 + pid | `BLOCKED/stop_unverified` | `INTERRUPTED`, `stop_unverified=1`, 事件 `recovered,stop_unverified` | 保留 | 含 “no persisted process identity…frozen stop_unverified” |
| 身份不匹配（活 node pid，期望 `notepad`） | `BLOCKED/stop_unverified` | 同上，`stop_reason="pid 9340 identity mismatch: expected notepad, found node"` | 保留 | 两行含 `identity mismatch` 原文 |
| 确认 kill（已退出 pid） | `FAILED/tooling` | `INTERRUPTED`, `stop_unverified=0` | 删除 | `kill confirmed (already-exited); finalizing FAILED` |
| 无 pid | `FAILED/tooling` | `INTERRUPTED` | 删除 | `marked FAILED` |

**origin 未送达标记**（补验，上一轮未单列）：无身份冻结时
`origin.status=failed`、`origin.error="结论未送达：停止未确认 (stop_unverified)"`，任务日志追加
`origin message … marked 结论未送达`——满足派发卡“origin 标结论未送达”。

**UI 痕迹**：`gui/src/lib/labels.ts:50` `stop_unverified → '停止未确认'`，冻结后任务列表/详情按
blocker 文案展示，不再空白。

**errata 复核**：E-9 探针复现 “hold 一行 + release 一行”；E-10 探针复现“第二次 `setSessionId`
把另一谱系排队任务一起搬走”；E-11 探针复现 `shutdown()` 后仍 `WORKING`、`await recoverySettled()`
后 `FAILED`；E-13 见 §9.4。

### 9.4 对前文的更正

1. **E-13 撤回**：原文说 `recovery: kill confirmed (` 少一个右括号，属误读——模板字符串第二段
   `… ${result.attempts ? … : ''}); finalizing FAILED` 负责闭合。探针实际输出
   `recovery: kill confirmed (already-exited); finalizing FAILED`，括号配平，无需修改。
2. **E-10 措辞更正**：`setSessionId` 的唯一调用点是 `src/executors/claude.js:133`，`dsh.js` 并
   不调用；E-10 的边界结论不变（当前不可达，多 init/分叉流前必须收紧）。
3. **新增 E-16**（低，一致性）：冻结路径的 Run 是终态 `INTERRUPTED` + `stop_unverified` 标志，
   Q-C 冻结路径保留非终态 Run；见 §5。
4. 其余 E-10/E-11/E-12/E-14/E-15 结论不变，均非阻断。

### 9.5 约束复核（本轮实测）

- `git branch -r --contains 93282cd` 为空；`git rev-list --left-right --count
  origin/gui/group-chat-upgrade...HEAD` = `0 67` → **未 push**。
- 引擎进程 PID 17884 启动于 `2026/11/25 04:05:04`，早于 `93282cd` → **未重启引擎**。
- 仓库根 `workbench.env` 仍为 11-18 的 62B，无 `engine.env`，`git status` 无 env/token 变更；
  `app.asar` 安装状态无本机证据，按自述记录。
- 本轮只新增/修改本报告与 `.tmp-test/` 下 3 个临时探针（已删），未改产品代码、GUI、测试、数据库。

### 9.6 结论

**仍然 PASS。** 两个 blocker 均 CLOSED，E-1…E-9 全部有去向（E-6 为有说明的展示取舍），回归
214/213/1 无新增失败，专项 16/16；本轮另纠正 1 条误报 errata（E-13）、新增 1 条非阻断 errata
（E-16）。Phase 1 可继续收口。
