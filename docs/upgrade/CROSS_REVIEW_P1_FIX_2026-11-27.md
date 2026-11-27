# Phase 1.6 修复卡交叉评审（dsh 复审 Claude 提交 b9b560e）

> 评审对象：`b9b560e` fix(scheduler): Phase 1.6 B1/B2/B3 + E1, blocked blocker, session lease
> （父提交 `115fa91`；证据 `docs/testing/PHASE1_FIX_B1B2B3_2026-11-27.md`）
> 评审分支：`gui/group-chat-upgrade`；评审开始时 HEAD `c785848`（其父即 `b9b560e`；`c785848` 只加
> GUI 证据文档）。评审期间 Claude 的 GUI 评审文档 `ba99b0f` 落库，HEAD 前进到 `ba99b0f`；
> 交付前 HEAD 为 `f634960`（本文档自身的提交）。`git diff --stat b9b560e..HEAD` 只含 `docs/`
> （GUI 证据 + 两份评审报告），`src/`、`gui/`、`test/` 零漂移，本文行号按该实现标注。
> 评审日期：2026-11-27 · 评审人：dsh · 派发：Muse 群聊 seq 166（task `083e5eb2`；交付轮
> `139b5e75`，同一 message_id `7d1104e4`，本轮为交付前的独立复核，未改结论）
> 性质：**只读评审 + 逐行源码核对 + 回归独立复跑 + 3 组独立探针**。未改产品代码、未 push、
> 未重启引擎、未安装 `app.asar`、未改 `engine.env`/token。
> 结论分级：**[源码验证]** / **[实测]** / **[文档确认]** / **[推测]**。

---

## 0. 总 verdict

**FAIL（B1/B2/B3 全部通过；E1 部分通过；决策 ② 未达到“同 session 并发 resume 被拒”的验收）。**

| 编号 | 级别 | 问题 | 源码位置 | 性质 |
|---|---|---|---|---|
| **B-1** | 中高（验收项不通过） | 决策 ② 的 session 租约只认 Run **创建时**的占位 session id；`setSessionId` 把 `tasks.session_id` 改成执行器真实 id 后，Run 的 `session_id` 仍是旧占位值 → 同 session 第二个任务查不到活动 Run，直接并发启动。`task_send`（传 `task_id`，走真实 session id）即可复现 | `src/scheduler.js:166, 417-432`；`src/store.js:1122-1135`；`src/tools.js:304-329` | 代码缺陷（租约键与真实 session 脱节） |
| **B-2** | 中（E1 失败路径未按卡片要求处理） | `_markTaskFailed()` 在**没有持久化进程身份**时只记一条日志，仍写 `FAILED/tooling`，不冻结 `stop_unverified`；有身份时 `terminateTree()` 是 fire-and-forget，`ok:false`（身份不匹配/taskkill 失败）被 `.catch(()=>{})` 静默丢弃，任务日志/UI 看不到 kill 失败；随后立刻清理 worktree（E3 同类顺序问题） | `src/scheduler.js:1576-1590, 1617` | 与卡片第 4 点“无身份冻结、kill 失败暴露”不符 |

逐项 verdict：

| 检查项 | verdict | 关键证据 |
|---|---|---|
| 1. B1 worktree 默认关闭（env 仍可开） | **PASS** | `src/config.js:163-169`；[实测] 子进程读真实 config + 共享工作区产物保留 |
| 2. B2 显式 cwd 一律保持；内部调用方不再传默认 cwd | **PASS** | `src/scheduler.js:225-235`；`src/messages.js:1432-1436`；`src/wake.js:598-603` |
| 3. B3 createTask 统一处理已删 worktree cwd | **PASS** | `src/scheduler.js:86-104, 159-174, 204-208`；[实测] 重跑 attempt 2 / parent_run_id / 日志 |
| 4. E1 进程身份持久化 + 恢复校验 | **PARTIAL → 失败路径算 B-2** | Q-C 路径 PASS（`scheduler.js:1479-1501`）；`_markTaskFailed` 见 B-2 |
| 5. 决策 ① `agent_blocked` + `result_json` + GUI 文案 | **PASS** | `src/state.js:36-40`；`src/scheduler.js:819-827, 676-707`；`gui/src/lib/labels.ts:47-66` |
| 6. 决策 ② / 1.5b-R10 session 租约 + sessions 同步 | **FAIL（B-1）** | `src/scheduler.js:298-315, 339-352, 417-432`；`src/store.js:1122-1136` |
| 7. E2–E8 处置 | **PASS**（E7 归 dsh 卡、E8 有一处覆盖说明） | 见 §7 |
| 回归：后端 typecheck / npm test / 新测试 | **PASS** | 62 文件 0 错；209/208/1（唯一失败既有 P0-1）；11/11 |
| 约束：未 push / 未重启引擎 / 未安装 | **PASS**（asar 无独立证据） | 见 §3 |

---

## 1. 方法与边界

1. 打开 `b9b560e` 全量 diff（18 文件，+1118/−94）逐行核对，并对当前 HEAD 的同一实现复核行号；
   另看 `115fa91`（GUI CANCELLING，作为 E7 的交付）与 `c785848`（仅证据文档）。
2. 独立复跑：`npm run typecheck`、`npm test`、`node --test test/phase1-fix-b1b2b3.test.js`、
   `npm --prefix gui run typecheck`。
3. 3 组独立探针（未跟踪的 `.tmp-review-probe*.mjs`，临时目录建库，跑完删除；不进产品代码）：
   - P1：`setSessionId` 之后用真实 session id 建第二个任务，观察 session 租约（B-1 证据）；
   - P2：`process_images_json` 是否在 RUNNING 前落库（E1 主路径）；
   - P3：`_markTaskFailed` 在“无身份”与“身份不匹配”两种状态下的终态（B-2 证据）。
   交付前（HEAD `f634960`）用同一组探针再跑一遍，输出与首次一致（见 §4/§5 的实测块）。
4. **未覆盖**：真实 `claude`/`dsh` CLI 进程与真实 PID 复用实验（沿用 1.5/1.6 评审口径，属行为级
   探针）；GUI 未启动 Electron（本次 GUI 改动只影响文案映射，已用 typecheck 覆盖）；未做引擎
   重启验证（评审约束禁止重启）。

---

## 2. 回归基线（本机实测）

| 命令 | 结果 | 与自述一致？ |
|---|---|---|
| `npm run typecheck` | `checked 62 JavaScript files; 0 failure(s)`，exit 0 | 一致 |
| `npm test` | **209 tests / 208 pass / 1 fail**，exit 1 | 一致 |
| 唯一失败 | `test/security-isolation.test.js:285`（本机 TEMP 在仓库内 `.tmp-sandbox`），既有 P0-1 环境项；TEMP 在仓库外时失败点移到 `:292`（Claude 的 E6 口径正确）。[实测] 把 `TEMP/TMP` 指到 `C:\Users\Public\dsh-temp` 单独复跑该文件：7/8，唯一失败落在 `:292`，E6 口径成立 | 一致，无新增失败 |
| `node --test test/phase1-fix-b1b2b3.test.js` | **11/11 pass** | 一致 |
| `npm --prefix gui run typecheck` | exit 0 | 一致 |
| 基线对比 | 198/197/1 → 209/208/1，失败数仍 1 | 一致 |

---

## 3. 约束核对

- **未 push** **[实测]**：`git branch -r --contains b9b560e` 为空；本地分支领先
  `origin/gui/group-chat-upgrade` 64 个提交（评审开始时 61，此后为两份评审提交 + 本报告），
  评审对象不在任何远端分支。
- **未重启引擎** **[实测]**：当前引擎进程 PID 17884（`node --env-file-if-exists=workbench.env
  src\server.js`）启动时间 `2026/11/25 04:05:04`，早于 `b9b560e`（11-27 20:56）与 `115fa91`，
  说明引擎仍跑旧代码，未被本提交重启。
- **未改 `engine.env`/token** **[实测]**：工作树 `git status` 无 env/token 变更；仓库内只有既有的
  未跟踪 `workbench.env`（62B，无 worktree 相关键），无 `engine.env`。
- **未安装 `app.asar`** **[未验证]**：没有可靠的本机证据（安装目录不在本次评审范围），
  本条按 Claude 自述记录，不作为 PASS 依据。

---

## 4. B-1：session 租约与真实 session id 脱节

**根因 [源码验证]**

1. `createTask()` 在 `src/scheduler.js:78, 166` 给任务/ Run 写入的 `session_id` 是“没有传 sessionId
   时随机生成的占位 UUID”（`sessionIdFinal = randomUUID()`）。
2. Claude 执行器在 system/init 事件里调 `ctx.setSessionId(event.session_id)`
   （`src/executors/claude.js:132-134`），`ctx.setSessionId`（`src/scheduler.js:417-432`）只更新
   `tasks.session_id` 与 `sessions` 表，**故意不改 Run 的 `session_id`**（注释 429-431）。
3. `_sessionLeaseBusy()`（`:298-315`）与 `store.findActiveRunForSession()`（`store.js:1122-1138`）
   只按 `runs.session_id` 匹配。于是：任务 A 运行时其 Run 的 `session_id` 仍是占位 UUID；任何用
   **真实 session id** 创建的第二任务都查不到活动 Run。

**可达路径 [源码验证 + 实测]**：MCP `task_send({task_id})` 取 `task.session_id`
（`src/tools.js:316-328`）——任务运行过 `setSessionId` 后这里就是真实 session id——直接
`createTask({sessionId})`，`pump()` 的租约判断落空，第二个进程与第一个并发 resume 同一 session。
这也正是升级计划 1.5 的验收句子“同 session 并发 resume 被拒”（`docs/upgrade/UPGRADE_PLAN_2026-11-27.md:126`）。

**探针 P1 [实测]**（真实 `Store`/`Scheduler`，临时库，假执行器不退出）：

```
t1_task_session = real-session-A
t1_run_session  = 52b7d74c-…（创建时占位 UUID）
t1_run_state    = RUNNING
t2_task_session = real-session-A
t2_run_state    = RUNNING      ← 同 session 第二个 Run 未被租约挡住
t2_task_state   = WORKING
findActiveRunForSession('real-session-A', t2) = false
```

（交付前复跑输出一致：`first_run_session` 为占位 UUID `3e463730-…`、
`first_task_session_after_setSessionId='real-session-A'`、`second_run_state='RUNNING'`、
`second_task_state='WORKING'`、`active_run_under_real_id=null`、`running_entries=2`。）

**测试为何没抓到**：`test/phase1-fix-b1b2b3.test.js:357-391` 的第二个任务用的是
`first.session_id`，但那是在 `setSessionId` **之前**读到的占位值——恰好是唯一会被挡住的形态。
`R10: setSessionId creates/refreshes the sessions row`（`:393-418`）只验证 sessions 行，没有验证
租约与真实 id 的衔接。

**为什么不能简单“把 Run 的 session_id 改掉就行”**：租约键同时是排队任务匹配的依据
（`:339-352`）；只改 Run 会把仍在用占位 id 排队的任务放进来。修复需要成对处理，建议二选一：

- **方案 A（推荐）**：`ctx.setSessionId` 时把 Run 的 `session_id` 改为真实 id，并在同一事务里把
  `state='PENDING'` 且 `session_id=<旧占位>` 的排队任务同步改成真实 id（租约随会话一起迁移），
  再补一条“setSessionId 之后创建第二个任务仍被挡住”的回归测试；
- **方案 B**：Run 同时持久化占位 id 与真实 id（新列或 alias 表），`findActiveRunForSession`
  按两者任一匹配。方案 B 改动更小但多一份状态。

无论哪种，验收都应覆盖：`setSessionId` → 第二次 `createTask({sessionId: 真实id})` → 第二个 Run
保持 QUEUED；第一个结束后自动 RUNNING。

---

## 5. B-2：`_markTaskFailed()` 的无身份路径没有冻结，kill 结果被丢弃

**卡片要求**（评审卡第 4 点）：“重启恢复/失败路径是否仅在身份匹配时 `terminateTree(pid,{expectedImages})`，
**无身份是否冻结 `stop_unverified`、不盲杀**；旧 `killTree` 盲杀路径是否已删。”

**实现 [源码验证]** `src/scheduler.js:1576-1590`：

```js
if (task.pid) {
  const expectedImages = this._persistedProcessImages(task.id);
  if (expectedImages.length > 0) {
    terminateTree(task.pid, { expectedImages }).catch(() => { /* best effort */ });
  } else {
    // 只写一条日志，不冻结
  }
}
this.store.updateTask(task.id, { state: ORCH_STATE.FAILED, blocker: 'tooling', … });
```

- 无身份 → 写 `FAILED/tooling`，不是 `BLOCKED/stop_unverified`；虽然不再盲杀（这点是对的），但
  “进程可能仍活着”的事实没有进入任务状态，UI/重试逻辑看不到“停止未确认”。
- 有身份 → `terminateTree()` **未 await**，且 `terminateTree` 从不 reject（`process.js:201-236` 所有
  路径 return），所以 `.catch(()=>{})` 对 `{ok:false, reason:'identity mismatch…'}` 完全无效：
  kill 失败（身份不匹配或 taskkill 两次都失败）**不会出现在任务日志/UI**，与 P0 R3/R4 已验收的
  “kill 失败暴露到任务日志/UI”相悖。
- 紧接着 `:1617` 的 `_cleanupOrphanWorktree()` 在 kill 未确认时即删 worktree——与 E3 已修的
  timeout 顺序问题同类（E3 修了 timeout 路径，这条恢复路径没修）。

**探针 P3 [实测]**（临时库，真实 `reconcile()`，交付前复跑；输出原样）：

```
P3a  pid=999998, Run 无 process_images_json
  state='FAILED'  blocker='tooling'  run.stop_unverified=0
  logs = ['recovery: no persisted process identity; not killing a possibly reused PID',
          'reconciled after probe-restart; marked FAILED']

P3b  pid=<本进程 node>, Run 记录 process_images_json=["notepad"]（身份不匹配）
  state='FAILED'  blocker='tooling'
  任何日志提到 mismatch/kill = false          ← terminateTree 的 {ok:false} 完全无痕
  logs = ['reconciled after probe-restart; marked FAILED']
```

对照 `_recoverPersistedCancellation()`（`:1479-1501`）在同条件下是 `BLOCKED/stop_unverified` +
`stop_unverified=1` + `STOP_UNVERIFIED` 事件——同一进程里两套“拿不到身份”的处置不一致。

更强的旁证：提交自带的证据文档 §11.3 写的是“E1 无身份冻结：恢复时宁可冻结也不盲杀”，
`_markTaskFailed` 却恰恰不冻结——文档承诺与代码不符。测试为何没抓到：
`test/phase1-run-worktree.test.js:169-209` 的“dead engine”用例用的是 `pid:null` 的假执行器，
`task.pid` 存在且无身份的路径从未被覆盖；`test/phase1-fix-b1b2b3.test.js` 的 E1 两条只覆盖
CANCELLING 恢复路径。

**影响面**：`_markTaskFailed` 只处理“重启/关停时非终态、且不是 CANCELLING/frozen”的任务；新任务在
launch 时都会写 `process_images_json`（`scheduler.js:508`，探针 P2 确认 RUNNING 前已落库），所以
无身份主要出现在 **v11 之前创建的旧 Run**、或执行器没返回 `images` 的路径。因此这不是日常高频
路径，但卡片正是要求覆盖这个升级窗口，且 kill 失败静默这一点对任何有身份的恢复同样成立。

**建议修复**：

1. 无身份且 `task.pid` 存在 → 与 Q-C 恢复一致：`BLOCKED` + `BLOCKER.STOP_UNVERIFIED`，Run 记
   `stop_unverified=1` + `STOP_UNVERIFIED` 事件，不写 `FAILED`（无 pid 时维持 `FAILED` 即可）。
2. kill 改为 `await`，把 `result.ok/reason/method` 写进任务日志；`ok:false` 时冻结而不是继续清理
   worktree；worktree 清理移到 kill 确认之后（与 `_failTimeout` 同构）。

---

## 6. 其余逐项核对（通过项的证据）

### 6.1 B1 worktree 默认关闭 — PASS

- `src/config.js:163-169`：`taskWorktrees: boolEnv('WORKBENCH_TASK_WORKTREES', false)`；`boolEnv`
  认 `1/true/on/yes/enabled`（`config.js:83-87`），显式开启仍可用。
- 默认路径：`_allocateWorkspace()` 在无 cwd 且 `taskWorktrees === false` 时返回
  `{cwd: executorWorkspace, mode:'shared'}`（`scheduler.js:230-235`），即 1.6 之前的旧行为。
- 注释与证据文档写清了关闭原因（clean HEAD 检出、finish 删除、`node_modules` 不可见）与重开条件
  （`config.js:160-169`、`docs/testing/PHASE1_FIX_B1B2B3_2026-11-27.md` §2）。
- [实测] `B1: production config defaults…`（子进程导入真实 config，把 env 置空隔离 engine.env）与
  `B1: default (worktrees off)…`（产物在 finish 后保留、Run `worktree_path=null`）均通过。

### 6.2 B2 显式 cwd — PASS

- `_allocateWorkspace()` 现在第一行 `if (requestedCwd) return {cwd, mode:'explicit'}`
  （`scheduler.js:230-231`），删除了 `pathKey()` 启发式；`task_start` 的显式 cwd（含 `config.root`）
  原样透传（`tools.js:291-297`，本来就无需改）。
- 内部调用方改为不传 cwd：`messages.js:1432-1436`、`wake.js:598-603`；follow-up 仍走
  `resolveFollowupCwd()`（`scheduler.js:262-268`），worktree cwd 返回 `undefined` → 重新分配，
  非 worktree cwd 继承——与 1.6 原语义一致，且不再把“默认目录”显式塞给 createTask。
- [实测] `B2` 用例同时验证 `cwd=dir`（executorWorkspace）与 `cwd=config.root`，两者
  `workspace=explicit`、Run `workspace_mode=explicit`。

### 6.3 B3 已删 worktree cwd — PASS

- `scheduler.js:92-104`：`requestedCwd && _isTaskWorktree(requestedCwd) && !existsSync(...)` →
  视为 stale worktree，`basename` 取回原 task id，`getLatestRunForTask` 取上一个 Run，
  `attempt = prior+1`，`parent_run_id = prior.run_id`（`:159-174`），日志
  `stale worktree cwd … no longer exists; reallocated …`（`:204-208`）。
- 决定性逻辑在 `createTask()` 内统一处理，GUI/工具调用方无需各自判断（符合卡片“不要各 UI 各判一遍”）。
- [实测] `B3` 用例：worktree 任务完成 → 目录被删 → 用旧 cwd 重跑不抛错、拿到新 worktree、
  `attempt=2`、`parent_run_id` 指向第一个 Run、幂等键 `task:<newTaskId>:attempt:2`。
- 备注（非阻断）：worktree 关闭时重跑会回落到共享工作区（`workspace=shared`），这是 B1 的预期
  行为，与卡片“重新分配 worktree”在默认配置下的含义一致。

### 6.4 E1 主路径 — PASS（失败路径见 B-2）

- schema v11（`store.js:981-984`）只 `ADD COLUMN runs.process_images_json`，inverse 明确
  `DROP COLUMN`；`runs` 表由构造器 DDL 的 `CREATE TABLE IF NOT EXISTS` 创建（`:480-508`，新库
  直接带该列），已存在的 v10 库没有该列，由 v11 的 `_addColumnIfMissing` 补上，旧行不改写。
  `RUN_COLUMNS` 已列入（`:102-105`），`insertRun` 对缺失列填 `null`（`:1087-1105`），旧调用方
  不受影响。
- 两个执行器把 `images` 与 `cancel` 用同一组 `expectedImages`（`claude.js:150-159`、
  `dsh.js:314-322`），避免“持久化一套、校验另一套”。
- `_persistProcessIdentity()` 在 `start()` 成功之后、`updateTask(WORKING)`/`transitionRun(RUNNING)`
  之前调用（`scheduler.js:504-519`）；[实测] 探针 P2：launch 后 Run `state=RUNNING`、
  `process_images_json="[\"node\",\"cmd\"]"`。
- Q-C 恢复路径：无 pid → `no-pid` 收敛；无身份 → 拒绝 kill 并冻结
  `BLOCKED/stop_unverified` + Run `stop_unverified=1` + `STOP_UNVERIFIED` 事件；有身份 →
  `terminateTree(pid,{expectedImages})`（`scheduler.js:1479-1501`）。[实测] 两条 E1 用例分别验证
  冻结与 `CANCELLED` 收敛。
- 旧 `killTree` 盲杀：scheduler 已不再 import/调用（`git show b9b560e -- src/scheduler.js` 删除了
  `import { killTree, terminateTree }` 中的 `killTree`）；仓库内只剩 `process.js:240-244` 的
  兼容包装且无调用方（非阻断 errata，见 §8-E1）。

### 6.5 决策 ① — PASS

- `BLOCKER.AGENT_BLOCKED='agent_blocked'`（`state.js:36-40`）；`finish()` 在“成功”分支之前单独处理
  `entry.result.status === 'blocked'` → `FAILED` + `agent_blocked`（`scheduler.js:819-827`）；
  普通 `status=failed`/非零退出保持 `blocker=null`（`:846-850`），两者可区分。
- `_finishRun()` 的 `result_json` 扩为 `{summary,status,files}`（`:676-707`），`hasResult` 兼容
  “只有 files 没有 summary”的形态；仓库内无 `result_json` 消费者（`settings`/GUI 都不读），
  形状变化无破坏（但属于 Run 结果契约变更，建议在升级计划里记一笔，见 §8-E4）。
- GUI：`blockerLabel()`（`labels.ts:47-66`）含 `agent_blocked → Agent 自述被阻塞`，未知值回退原
  token；详情页阻塞横幅在 `agent_blocked` 时标题改为“Agent 自述被阻塞”，并在括号里保留原始值
  （`TaskDetailPage.tsx:331-341`）。[实测] GUI typecheck 0。

### 6.6 决策 ② — FAIL（B-1）

见 §4。`setSessionId` 同步 `sessions` 表这一半是 PASS：`ensureSession()` 会 `INSERT OR IGNORE`
并刷新 `updated_at`（`store.js:1233-1239`），[实测] `getSession(realSession)` 非空。
`findActiveRunForSession()` 的 `QUEUED` 排除与 `excludeTaskId` 也正确（`store.js:1122-1136`）；
pump 的门（`scheduler.js:339-352`）只在“租约命中”时生效——问题完全在租约键与真实 session 脱节。

---

## 7. E2–E8 处置核对

| 编号 | 结论 | 证据 |
|---|---|---|
| **E2** | **PASS** | `config.js:155-161` 去掉“过期租约”承诺，改为“另一引擎实例”并注明 `lease_expires_at` 只记录；`_reconcileRuns()`（`scheduler.js:1403-1465`）确实只比 `lease_owner`，文档与实现一致 |
| **E3** | **PASS** | `_failTimeout()`（`:626-656`）await `entry.cancel()`，确认才 `finish()`；未确认冻结并保留 worktree；[实测] 对应用例通过。`_markTaskFailed` 的同类顺序问题见 B-2 |
| **E4** | **PASS** | `_abandonLaunchSlot()` 兜底写 FAILED 时补 `kind=task_state` 事件（`:772-785`）；[实测] 用例通过 |
| **E5** | **PASS** | `wake.js:224-233` 对 `CANCELLING` 直接跳过并记 `wake_reconcile_cancelling_pending`，等 scheduler settle；`ORCH_STATE` 已在文件头导入（`wake.js:6`） |
| **E6** | **PASS** | `docs/testing/PHASE1_RUN_WORKTREE_2026-11-27.md` 改为“`:285` 或 `:292`，取决于 TEMP/TMP 位置”；本机复跑落在 `:285`，与说明一致 |
| **E7** | **由 dsh 的 `115fa91` 完成，本轮不重复** | `gui/src/types.ts:5,26` 已含 `cancelling/CANCELLING`；GUI typecheck 0；属跨卡交付，不计入本提交的欠缺 |
| **E8** | **PASS（有一处覆盖说明）** | 新增 11 条覆盖生产默认（子进程读真实 config）、共享工作区产物保留、显式 cwd、重跑、E1 两态、决策 ①②、E3、E4；仍没有 chat→worktree→follow-up 的端到端用例（worktree 默认已关，影响降低），建议在 Phase 3.1 重开 worktree 时补 |

`schema_version` 断言 10→11 的修改共 15 处（`test/rea-phase2..5`、`test/refactor-p1`），逐条 diff
核对只有版本号与注释变化，没有削弱断言（[实测] `npm test` 209/208/1）。

---

## 8. 非阻断 errata 清单

> 本节的 `E-1`…`E-9` 是本次评审自己新增的编号，与 §7 核对的上轮 errata `E2`–`E8` 无关。

| 编号 | 级别 | 问题 | 位置 | 建议 |
|---|---|---|---|---|
| E-1 | 低 | `killTree()` 兼容包装仍导出但全仓无调用方；盲杀结论只剩“没人调用”，而不是“已删除” | `src/executors/process.js:238-244` | 删除该导出，或在注释里标注“deprecated, must not be used for task kill” |
| E-2 | 低 | `_markTaskFailed` 在 kill 前就清理 worktree（与 E3 同类），且有身份时 kill 未 await | `src/scheduler.js:1583, 1617` | 并入 B-2 修复：先 await 确认，再清理 |
| E-3 | 低 | 证据文档 §6 “验收 [实测]”两段完全相同（重复粘贴） | `docs/testing/PHASE1_FIX_B1B2B3_2026-11-27.md:157-163` | 删掉一段 |
| E-4 | 低 | §8 E7 行写“本轮不 stage `gui/`”，但 §9 与提交事实是“`115fa91` 之后显式 stage 了两个 GUI 文件”，口径自相矛盾 | 同文档 `:202` vs `:218-221` | 统一措辞：E7 由 dsh 卡完成，本轮只补 blocker 标签两个文件 |
| E-5 | 低（契约） | Run `result_json` 由 `{summary}` 变 `{summary,status,files}`；当前无消费者，但属于对下游（报告/导出/未来 GUI）可见的契约变化 | `src/scheduler.js:676-707` | 在升级计划 Run 结果章节记一行 |
| E-6 | 低 | 决策 ① 的“Agent 自述被阻塞”只在任务详情横幅出现；任务列表/HUD 仍只显示状态，不显示 blocker | `gui/src/pages/TaskDetailPage.tsx:331-341` | 若老大要求列表可见，再补列表行文案（非本卡验收） |
| E-7 | 低（可读性） | `ctx.setSessionId` 内注释缩进与函数体不一致（5 空格） | `src/scheduler.js:429-431` | 顺手对齐 |
| E-8 | 低（审计） | Run 的 `session_id` 停留在创建时占位值，Run 审计不再指向执行器真实 session（B-1 的同一根因） | `src/scheduler.js:417-432` | 随 B-1 修复一起解决 |
| E-9 | 低 | session 租约只在“被挡住时”记一次日志，释放时无对应日志，排障时只能靠时间线推断 | `src/scheduler.js:339-352` | 可选：launch 时若有等待者，记一行“session released” |

---

## 9. 复审条件（修复后重新提交）

1. **B-1**：让租约覆盖执行器真实 session id（推荐方案 A：`setSessionId` 同步 Run 的租约键并把
   `PENDING` 排队任务一起迁移；或方案 B 的双 id 匹配），并补回归：
   `setSessionId` 之后 `createTask({sessionId: 真实id})` 的第二个 Run 必须保持 `QUEUED`，
   第一个结束后自动 `RUNNING`；再用 `task_send({task_id})` 走一遍真实入口。
2. **B-2**：`_markTaskFailed` 无身份 + 有 pid → `BLOCKED/stop_unverified`（Run
   `stop_unverified=1` + 事件），kill 改 await 并把 `ok:false` 的 reason 写进任务日志，worktree 在
   确认后才清理。
3. 顺手处理 E-1/E-2/E-3/E-4（文档类与删死代码），E-5/E-7/E-8 随 B-1 提交带过即可。

修完以上 1–2 后，本卡可按 PASS 收口，再进 Phase 1 收口。

---

## 10. 评审人声明

- 本次评审只新增本文档与临时探针；探针已删除，未提交；产品代码、GUI、测试、`engine.env`、
  数据库均未改动。
- 未 push、未重启引擎（引擎仍为 11-25 启动的旧进程）、未安装 `app.asar`。
- 结论中的 [实测] 项均在本机独立复跑/复现，数字与命令见 §2；[源码验证] 项均给出当前 HEAD 行号。