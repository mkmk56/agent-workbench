# Phase 1 修复卡第二轮交付报告（B-1 / B-2）

> 派发：Muse 群聊 seq 167（2026-11-27 16:52），task `a27e11b4-4793-4dce-98fe-b6152d40ba3e`
> 评审依据：`docs/upgrade/CROSS_REVIEW_P1_FIX_2026-11-27.md`（dsh，`f634960` + `d10b8a3`，判 FAIL）
> 基线：`gui/group-chat-upgrade`，本轮开始时 HEAD `d10b8a3`（工作树对产品代码干净）
> 交付：本地分支提交（未 push）；证据文档 `docs/testing/PHASE1_FIX2_B1_B2_2026-11-27.md`
> 日期：2026-11-27 · 执行：Claude

---

## 0. 总 verdict

**修复完成，请求复审。** 评审的两个 blocker 均按 §9 的修复条件落地：

| blocker | 状态 | 一句话 |
|---|---|---|
| **B-1**（中高） | 已修 | `setSessionId` 在同一事务里把当前 task 的 Run + 占位 id 下排队的 PENDING 任务迁移到真实 session id；`task_send({task_id})` 真实入口回归通过，第二任务保持 QUEUED |
| **B-2**（中） | 已修 | `_markTaskFailed` 无身份 → `BLOCKED/stop_unverified`（不写 FAILED、保留 worktree）；有身份 → `await terminateTree`，`{ok:false}` reason 进任务日志并冻结；worktree 确认后才清理 |

回归：后端 typecheck 62 文件 0 错；`npm test` **214 / 213 pass / 1 fail**（唯一失败为既有 P0-1
环境项 `security-isolation.test.js:285`）；`test/phase1-fix-b1b2b3.test.js` **16/16**；GUI
typecheck 0 错。未 push、未重启引擎、未安装 `app.asar`、未改 `engine.env`/token。

---

## 1. B-1：session 租约键跟随执行器真实 id

### 1.1 根因复核

评审的根因判断成立：`createTask()` 在没有显式 session 时生成占位 UUID（`scheduler.js:78`），
任务与 Run 都以它为 `session_id`；`ctx.setSessionId` 只改 `tasks.session_id` 与 `sessions` 表
（旧实现 `scheduler.js:426-436`），Run 的 `session_id` 仍是占位值。`_sessionLeaseBusy()` 与
`store.findActiveRunForSession()` 只按 `runs.session_id` 匹配，于是 `task_send({task_id})`
（读取任务当前真实 session id）创建的第二任务查不到活动 Run，直接并发 RUNNING。

### 1.2 修复（方案 A，含一个谱系收敛）

- **`Store.migrateSessionLease(from, to, taskId, { migrateQueued })`**（`src/store.js:1164-1220`）：
  单个 `_transaction` 内：
  1. 当前 task 的全部 Run（`runs.task_id = taskId`）`session_id` 改为真实 id（含历史 attempt，
     顺带解决 E-8 的 Run 审计指向问题）；
  2. 当 `migrateQueued` 为真时，`tasks.state='PENDING' AND session_id=<旧 id>` 的排队任务及其
     Run 一起改为真实 id；
  3. 提交后刷新排队任务的 meta 镜像（镜像失败不回滚 DB，DB 是事实源）。
- **`ctx.setSessionId`**（`src/scheduler.js:425-457`）：保留原 `updateTask` 与 `ensureSession`，
  新增迁移调用；迁移了排队任务时写
  `session lease migrated <old> -> <new>; queued tasks moved=N`。
- **谱系收敛**：`migrateQueued = !task.resume`。只有“创建时没给 session（`resume=0`）”的旧 id
  才必然是随机占位 UUID，迁移同 id 的 PENDING 任务不会误伤其他谱系；`resume=1` 的真实 session
  id 可能被其他任务共享（甚至执行器 fork 出新 id），此时只迁移当前 task 的 Run。
  这是对评审“方案 A”的一个收紧，不改变验收场景。

### 1.3 回归

- `B-1: setSessionId migrates the active Run and queued tasks…`（`test/phase1-fix-b1b2b3.test.js:468`）：
  占位 id 下先排队第二个任务，`setSessionId` 后两个任务、两个 Run 都是真实 id；第二 Run 仍
  QUEUED，`findActiveRunForSession(real)` 指向第一个 Run；第一个 finish 后第二个才 RUNNING。
- `B-1: task_send({task_id}) after setSessionId keeps the second Run queued`（`:519`）：
  通过 `registerTools` 注册的真实 `task_send` 入口复现评审探针，断言第二任务 `session_id=real`、
  Run QUEUED、任务 PENDING、日志含 `already has an active run; task stays queued`。
  这正是评审 §4/§9 要求的“再用 task_send 走一遍真实入口”。

---

## 2. B-2：`_markTaskFailed` 与 Q-C 恢复路径对齐

### 2.1 修复

`_markTaskFailed`（`src/scheduler.js:1607-1637`）现在按持久化身份分三路，不再“先写 FAILED 再补日志”：

| 输入 | 处置 | 任务终态 |
|---|---|---|
| 无 `pid` | `_finalizeFailedTask(..., { cleanWorktree: true })` | FAILED / tooling |
| 有 `pid`、无 `process_images_json` | `_freezeStopUnverifiedTask()`（与 `_markStopUnverified` / Q-C 同构） | BLOCKED / stop_unverified，Run `stop_unverified=1` + `STOP_UNVERIFIED` 事件，origin 标“结论未送达”，**worktree 保留** |
| 有 `pid`、有身份 | 挂到 `_recovery` 链上 `await terminateTree(pid,{expectedImages})` | 确认 → FAILED，清理 worktree；未确认 → BLOCKED/stop_unverified，保留 worktree，reason 进日志 |

新增/重构的辅助方法：

- `_settleFailedTaskKill()`（`:1640-1660`）：读取 `terminateTree` 的 `{ok, method, attempts, reason}`；
  成功写 `recovery: kill confirmed (...)`，失败把 `identity mismatch` / taskkill 失败原文写进
  任务日志（`kill not confirmed: <reason>; freezing stop_unverified (worktree kept)`）再冻结。
  不再存在 `.catch(() => {})` 吞结果的问题——`terminateTree` 本来就不会 reject。
- `_freezeStopUnverifiedTask()`（`:1665-1698`）：BLOCKED + `BLOCKER.STOP_UNVERIFIED` + Run 标志/
  事件 + `_markOriginUnreported`（Q-B）+ `summary.frozen_tasks`。
- `_finalizeFailedTask()`（`:1700-1765`）：把原 FAILED 投影与 origin/delivery 处理收拢，worktree
  清理移到“进程已证明不在”之后。
- `_reconcileRuns()`（`:1487-1491`）：仍非终态、将由任务循环处置的 task，不再在 Run 层提前删
  worktree（终态/孤儿 Run 照旧）。否则 B-2 在重启主路径上会被 `_reconcileRuns` 抢先删除。

### 2.2 语义说明（供复审）

- 有身份的 kill 是异步的：`reconcile()` 仍同步返回 `summary`（保持既有调用方与测试的同步契约），
  kill 结果通过 `recoverySettled()` 等待。因此这类任务的 `summary.failed_tasks` 在 settle 后才填入；
  `reconcile()` 末尾的 `console.log` 可能早于该 settle 打印计数。测试与新代码应以
  `await scheduler.recoverySettled()` 为准。**无 pid / 无身份** 两条路径仍是同步的，既有测试不受影响。
- 无身份冻结时 Run 可能已被 `_reconcileRuns` 置为 `INTERRUPTED`（终端），冻结只叠加
  `stop_unverified=1` + `STOP_UNVERIFIED` 事件；`stop_unverified` 本来就是 Run 上的标志而非状态
  （1.4 设计），与“Run 状态机”不冲突。下一次重启由任务级 `blocker=stop_unverified` 判冻结。

### 2.3 回归

- `B-2: a failed task with a pid but no persisted identity freezes stop_unverified`（`:627`）：
  pid 用**当前测试进程**，证明不会盲杀；断言 BLOCKED/stop_unverified、Run 标志与事件、日志含
  “no persisted process identity…”、不含 `marked FAILED`。
- `B-2: a kill with an identity mismatch freezes and keeps the worktree`（`:653`）：
  当前进程 + 期望镜像 `notepad` → 真实 `terminateTree` 返回 identity mismatch；断言冻结、
  `stop_unverified=1`、worktree 保留、日志含 mismatch 原文。
- `B-2: a confirmed kill (already exited) FAILs the task and removes the worktree`（`:682`）：
  pid 999999 + 期望 `node` → `already-exited`；断言 FAILED/tooling、Run INTERRUPTED、worktree 删除、
  日志含 `kill confirmed (already-exited` 与 `marked FAILED`。

---

## 3. 回归证据（本机独立复跑）

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | `checked 62 JavaScript files; 0 failure(s)` |
| `npm test` | **214 tests / 213 pass / 1 fail**（历史基线 209/208/1；本轮新增 5 条测试） |
| 唯一失败 | `test/security-isolation.test.js:285`，既有 P0-1 环境项（本机 TEMP 在仓库内）；无新增失败 |
| `node --test test/phase1-fix-b1b2b3.test.js` | **16/16 pass**（原 11 + 新 5） |
| `npm --prefix gui run typecheck` | exit 0（本轮无 GUI 改动） |

---

## 4. 评审 §8 的 9 条非阻断 errata 逐条去向

| 编号 | 去向 | 证据/位置 |
|---|---|---|
| **E-1** `killTree()` 死代码 | **已删** | `src/executors/process.js` 移除兼容包装；全仓无调用方（`grep -rn killTree src test scripts` 只剩注释里的历史说明） |
| **E-2** kill 前清理 worktree / kill 未 await | **已修（并入 B-2）** | `_finalizeFailedTask` 只在确认后清理；`_settleFailedTaskKill` await `terminateTree` |
| **E-3** 证据文档重复段落 | **已删** | `docs/testing/PHASE1_FIX_B1B2B3_2026-11-27.md` §6 两段重复的“验收 [实测]”删掉一段 |
| **E-4** §8 E7 与 §9 口径矛盾 | **已统一** | 同文档 §8 E7 行改为“主体归 dsh 的 `115fa91`；本轮只补并显式 stage blocker 标签两个 GUI 文件” |
| **E-5** Run `result_json` 契约变化 | **已记录** | `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` 1.4 行验收列补 `result_json = {summary,status,files}`（1.5 决策①；评审 E-5） |
| **E-6** 列表/HUD 不显示 blocker | **留待 UI 决策** | 详情页横幅已能区分 `agent_blocked`；列表/HUD 行文案属展示取舍，评审原文也写“若老大要求列表可见，再补列表行文案（非本卡验收）”。本轮不扩大 GUI 范围，避免与 dsh 的 GUI 卡交叉 |
| **E-7** `setSessionId` 注释缩进 | **已修** | 重写该函数时对齐（`src/scheduler.js:425-457`），原 5 空格缩进已不存在 |
| **E-8** Run 的 session_id 停在占位值 | **已修（随 B-1）** | `migrateSessionLease` 更新当前 task 的 Run 历史；探针/测试断言 Run `session_id=real` |
| **E-9** 租约释放无日志 | **已补** | `pump()` 在命中过 session hold 的任务真正启动时写 `session <id> lease released; starting task`（`src/scheduler.js:352-359`） |

---

## 5. 改动文件

| 文件 | 内容 |
|---|---|
| `src/store.js` | 新增 `migrateSessionLease()` |
| `src/scheduler.js` | `setSessionId` 租约迁移；`_markTaskFailed` 三路拆分；`_settleFailedTaskKill` / `_freezeStopUnverifiedTask` / `_finalizeFailedTask`；`_reconcileRuns` 延迟 worktree 清理；pump 释放日志 |
| `src/executors/process.js` | 删除 `killTree()` 兼容包装 |
| `test/phase1-fix-b1b2b3.test.js` | 新增 5 条（B-1 ×2、B-2 ×3），共 16 条 |
| `docs/testing/PHASE1_FIX_B1B2B3_2026-11-27.md` | E-3 / E-4 文档修正 |
| `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` | E-5 Run 结果契约记录 |
| `docs/testing/PHASE1_FIX2_B1_B2_2026-11-27.md` | 本轮测试与证据 |
| `docs/upgrade/CROSS_REVIEW_P1_FIX2_2026-11-27.md` | 本报告 |

---

## 6. 约束核对

- 只改本地分支，**未 push**（提交后以 `git branch -r --contains <commit>` 复核为空）。
- 未重启引擎（引擎仍是既有进程）、未安装 `app.asar`、未改 `engine.env`/token。
- 未启动 Electron；GUI 仅 typecheck（无 GUI 代码改动）。
- 未改动 schema（本轮无迁移）；`migrateSessionLease` 只更新既有列。

## 7. 请求复审

请按评审 §9 复核：

1. B-1：`setSessionId` 后 `createTask({sessionId: 真实 id})` 的第二 Run 保持 QUEUED、第一个结束后
   自动 RUNNING；`task_send({task_id})` 真实入口同断言。
2. B-2：无身份 + 有 pid → `BLOCKED/stop_unverified` + Run 标志/事件，不写 FAILED；kill await 且
   `ok:false` reason 进任务日志；worktree 确认后才清理。

以上两点通过后，本卡可按 PASS 收口，再进 Phase 1 收口。