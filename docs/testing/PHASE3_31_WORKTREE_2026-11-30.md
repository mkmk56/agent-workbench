# Phase 3.1 — per-task worktree（完整版：默认隔离 + 结果回收/合并 + SharedWrite 独占写槽）

- 日期：2026-11-30
- 分支：`gui/group-chat-upgrade`（只改本地分支，未 push）
- 卡面基线：本地 HEAD `c55eba4`（Phase 2.5 收口与交叉评审全部 PASS）
- 本次提交：见本文件所在提交（后端 7 个源码文件 + 4 个测试文件 + 本文件）
- 约束：未 push、未重启引擎、未安装 app.asar、未修改 engine.env / token
- 依据：升级计划 `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` §Phase 3 卡 3.1；
  Q4 已定 C（每 task 一个 git worktree）；研究 §7.3、§7.6（`executor.rs:1855-1859`）
- 继承：Phase 1.6 的 worktree 基础、B2/B3/E3、Q-B/Q-C 行为

## 1. 目标与验收

卡面验收（计划原文）：

> 写任务默认隔离；共享写同一时刻只允许一个写 Run。

本轮把 1.6 的“实现完整但默认关闭”翻成默认开启，并补齐开启的前置条件：

1. 写任务默认在独立 worktree 执行（`WORKBENCH_TASK_WORKTREES` 默认 1，环境变量仍可显式关闭）。
2. 成功的任务先把 worktree 改动回收/合并回主工作区，再清理 worktree。
3. 不做自动三方合并/冲突解决；冲突时任务失败可见、保留 worktree、绝不静默覆盖。
4. `SharedWrite` / 非 Git 退化为全局独占写槽：同一时刻只允许一个写 Run，其余复用 2.3 队列排队。
5. 保留 1.6 成果：显式 cwd 不被改写（B2）、已删除 worktreeRoot 的 cwd 重分配（B3）、
   stop_unverified 保留 worktree、CANCELLING 语义、Q-B/Q-C 不变。
6. 清理策略：成功回收后清理；失败保留可查；取消清理；stop_unverified 保留。

## 2. 实现

### 2.1 默认独立 worktree（`src/config.js`）

```js
// Phase 3.1: harvest/merge 先落地，默认翻回 ON；=0 可退回旧共享工作区。
taskWorktrees: boolEnv('WORKBENCH_TASK_WORKTREES', true),
```

- 这是对 1.6 交叉评审 B1 决策的**按计划解除**：B1 当时要求“等 3.1 的结果回收/合并落地后再开”。
  本卡已落地 harvest/merge，故默认值恢复为开启（卡面明确要求）。
- `src/scheduler.js#_allocateWorkspace()` 仍接受显式 cwd：B2 的“显式 cwd 优先且原样返回”未动。
- `taskWorktrees === false` 时回到旧共享行为，且**不**启用独占写槽（操作员显式退出隔离模型）。

### 2.2 结果回收/合并（`src/worktree.js#harvestTaskWorktree`）

创建 worktree 时解析并记录起始提交：

```js
const head = git(path, ['rev-parse', 'HEAD']);
return { ok: true, path, base_ref: baseRef, base_commit: baseCommit };
```

成功任务的回收算法：

1. 在 worktree 内 `git add -A`（含新增文件），
2. `git diff --cached --binary --no-color <base_commit>` 生成**二进制安全**补丁
   （对 agent 中途自行 commit 的情况也成立：index 相对 base 的差异包含其全部改动），
3. 先 `git apply --check --binary` 校验，通过后才 `git apply --binary` 到主工作区，
4. 删除临时补丁目录。

- 回收目标是**主工作区**（`worktreeBase || root`）的工作树：不自动提交、不改写主分支历史、
  不触碰其他无关的已暂存/未暂存改动。符合“把改动回收回主工作区”，也让操作员保持提交主动权。
- **无三方合并/自动冲突解决**：`--check` 失败即冲突，返回 `{ ok:false, conflict:true }`，
  不写入任何内容。
- 返回 `{ ok:true, empty:true }` 表示 worktree 无改动（例如纯对话任务），同样视为成功。

`src/store.js` 的 `runs` 增加 `worktree_base_commit` 记录起始提交。

### 2.3 finish() 的回收顺序与失败可见（`src/scheduler.js#finish`）

```js
// 先回收，后清理（红线：回收前绝不 remove worktree）
if (state === COMPLETED && entry.worktreePath) {
  mergeResult = this._harvestWorktree(entry, run);
  if (!mergeResult.ok) {
    state = FAILED;
    processState = EXITED_FAILURE;
    blocker = BLOCKER.WORKSPACE_MERGE;   // 新增 blocker: 'workspace_merge'
  }
}
```

- 冲突/回收失败 → 任务 `FAILED` + blocker `workspace_merge`，Run `FAILED` 且
  `error = "worktree merge failed: <git detail>"`，`run_events` 记录
  `kind=workspace_merge`（`ok:false, conflict:true, files, repo_root`）。
- 任务日志写明 `worktree harvest failed (conflict): ...; task marked FAILED and worktree kept
  for manual merge`，且保留 worktree 路径可查。
- 成功时日志 `worktree harvest merged N file(s) into <repo>`，`run_events` 记录
  `kind=workspace_merge, ok:true, files`。
- 失败的任务不再被清理（见 §2.5），人工可进入 worktree 继续处理/重跑。

### 2.4 SharedWrite / 非 Git → 全局独占写槽

新增声明入口（`src/tools.js#task_start`）：

```js
workspace_mode: z.enum(['worktree', 'shared']).optional()
```

`createTask({ workspaceMode })` → `_allocateWorkspace()` 判定：

| 条件 | workspace_mode | 独占写槽 |
|---|---|---|
| 显式 cwd（B2） | `explicit` | 否（操作员显式退出隔离模型） |
| `workspace_mode=shared`（声明 SharedWrite） | `shared` | **是** |
| `taskWorktrees=false`（全局退回） | `shared` | 否（旧共享行为） |
| 非 Git / worktree 创建失败（退化） | `shared` | **是** |
| 默认 | `worktree` | 否（隔离，可并行） |

- Run 新增 `workspace_exclusive`（0/1）持久化该判定。
- `pump()` 在 dsh 并发门之后、session 租约门之前增加**独占写槽门**：
  若本任务需要独占槽且 `this.running` 中已有另一个 `exclusiveWrite` Run，
  任务保留原队列位置并继续等待；日志 `global write slot held by task <id>; task stays queued`，
  释放时记录 `global write slot released; starting task`。
- 复用 2.3 的同一 FIFO 队列（`this.queue` + `pump`），**没有第二套排队语义**；
  `task_status.queue.pending_reason` 新增 `write_slot`。
- 冻结的 stop_unverified Run 仍留在 `this.running`，因此继续持有独占槽（与 Q-D“冻结占槽”一致）。

### 2.5 清理策略（`finish()`）

| 结果 | worktree | 说明 |
|---|---|---|
| COMPLETED（回收成功/无改动） | 回收后清理 | 红线：先 harvest 再 remove |
| FAILED（含回收冲突） | **保留** | 日志 `worktree kept for inspection ...` |
| CANCELLED | 清理 | 取消丢弃进行中的改动 |
| BLOCKED / stop_unverified | 保留 | 1.6 既有行为不变（E3） |
| 排队中取消 / 队列超时 | 清理 | 1.6 既有行为不变（从未执行） |

### 2.6 DB 迁移

- `schema_version` v16 → **v17**（`phase3-worktree-harvest`）。
- `runs` 增加 `worktree_base_commit TEXT`、`workspace_exclusive INTEGER NOT NULL DEFAULT 0`；
  均为可逆增量迁移（inverse 为 `DROP COLUMN`）。
- `insertRun()` 对 `workspace_exclusive` 缺省补 0，兼容不传该字段的旧调用/测试种子。

## 3. 验收证据

### 3.1 新增测试套件 `test/phase3-1-worktree.test.js`（6 条，全绿）

| # | 用例 | 断言要点 |
|---|---|---|
| 1 | `3.1: an undefined taskWorktrees config defaults to isolated worktrees` | 未显式设置 `taskWorktrees` 时两条并发任务各自拿到不同 worktree；互不可见对方文件；结束后清理 |
| 2 | `3.1: a completed worktree is harvested into the main workspace before cleanup` | 新增文件、修改文件、删除文件三类改动都回收到主工作区；worktree 回收后才删除；`run_events.kind=workspace_merge, ok:true, files` |
| 3 | `3.1: a harvest conflict fails the task visibly and keeps the worktree` | 主工作区已有同文件未提交改动 → 任务 `FAILED` + blocker `workspace_merge`；主工作区内容**未被覆盖**；worktree 保留；日志含 conflict；run `FAILED` 且 error 含 `worktree merge failed` |
| 4 | `3.1: SharedWrite serialises write Runs through the existing queue` | 两个 `workspace_mode=shared` 任务串行：第二个 `PENDING/QUEUED`、`pending_reason=write_slot`、日志含 held/released；同时一个 worktree 任务不受独占槽影响、可并行 |
| 5 | `3.1: a non-Git base degrades to the exclusive shared write slot` | 非 Git 基座 → `shared` + `workspace_exclusive=1`；日志含 `not a git repository`；第二个写任务排队，第一个结束后才启动 |
| 6 | `3.1: a failed worktree task keeps its worktree; a cancelled task cleans it` | 失败保留 worktree 并记日志；取消确认后 `CANCELLED` 且清理 worktree |

### 3.2 门禁（本机实跑，2026-11-30）

环境：Windows 10，Node（`node --test`）。

| 门禁 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)`，exit 0 |
| 新套件 | `node --test test/phase3-1-worktree.test.js` | **6 / 6 pass** |
| 后端全量 | `npm test` | **281 tests / 280 pass / 1 fail** |

唯一失败为既有 P0-1 环境项 `test/security-isolation.test.js:180`（本机断言点 `:285`：
`TEMP/TMP` 指向仓库内 `.tmp-sandbox`）。卡面基线为 **275/274/1**；本卡新增 6 条用例后为
**281/280/1**，失败集合与基线一致（仅 P0-1），**无新增失败**。

### 3.3 既有回归（与 worktree/队列/回执相关，全部通过）

- `test/phase1-run-worktree.test.js`
- `test/phase1-fix-b1b2b3.test.js`
- `test/phase2-queue-public.test.js`
- `test/phase2-3-gui-queue.test.js`

本卡对既有测试的必要更新（均因 3.1 的显式行为变更，非放宽断言）：

1. `phase1-fix-b1b2b3.test.js`：原 `B1: production config defaults taskWorktrees to false`
   改为 `Phase 3.1: ... defaults to true`——卡面明确要求翻回 ON；`taskWorktrees=false`
   的第二条用例改名为“opt-out”，继续覆盖旧共享行为。
2. `phase1-run-worktree.test.js`：1.6 的“两个任务修改同一相对文件”用例改为各自写**不同**文件
   （仍断言互不可见），并在结束时断言两处改动都被回收到主工作区。原用例在 3.1 下会（正确地）
   触发回收冲突，冲突路径已由新套件 #3 专门覆盖。
3. `phase2-5-receipts.test.js`：v16 迁移用例原先断言 `schemaVersion()===16`，改为
   `>= 16`——schema 追加 v17 是计划允许的迁移，用例真正要验证的 v16 回填不变。

## 4. 与 1.6 既有行为的对照

| 1.6 行为 | 3.1 是否保留 | 证据 |
|---|---|---|
| 显式 cwd 原样返回、不改成 worktree（B2） | 保留 | `_allocateWorkspace` 首分支；B2 用例通过 |
| 已删除 worktreeRoot 的 cwd 重分配 + attempt N+1 + parent_run_id（B3） | 保留 | B3 用例通过 |
| stop_unverified 保留 worktree、Q-B“结论未送达” | 保留 | E3 / Q-B 用例通过 |
| CANCELLING 持久化、Q-C 重启结算 | 保留 | Q-C 用例通过 |
| finish 在 kill 确认后才清理（E3） | 保留 | E3 用例通过 |
| 恢复路径 B-2（确认 kill 后才删除；未确认则冻结保留） | 保留 | B-2 三个用例通过 |

说明：**恢复路径**（引擎重启后 `_finalizeFailedTask`）仍按 1.6 B-2 在确认 kill 后清理
worktree；本卡的“失败保留可查”针对 `finish()` 的进程内失败（agent 有产出可回收的常规失败）。
两者都不存在“未确认 kill 就删除”的情况。

## 5. 变更文件

- 修改：`src/config.js`（默认 `WORKBENCH_TASK_WORKTREES=1` + 注释更新）
- 修改：`src/worktree.js`（`createTaskWorktree` 记录 `base_commit`；新增 `harvestTaskWorktree`）
- 修改：`src/scheduler.js`（`workspaceMode`、独占写槽门、finish 先回收后清理、失败保留、
  statusPayload.run 新增 `worktree_base_commit/workspace_exclusive`）
- 修改：`src/state.js`（`BLOCKER.WORKSPACE_MERGE`）
- 修改：`src/runs.js`（`RUN_EVENT.WORKSPACE_MERGE`）
- 修改：`src/store.js`（`RUN_COLUMNS`/DDL + v17 迁移 + `insertRun` 默认值）
- 修改：`src/tools.js`（`task_start.workspace_mode`）
- 新增：`test/phase3-1-worktree.test.js`
- 修改：`test/phase1-fix-b1b2b3.test.js`、`test/phase1-run-worktree.test.js`、
  `test/phase2-5-receipts.test.js`（见 §3.3）
- 新增：本文件

未改：`gui/`、`docs/CHAT_BACKEND.md`、`README.md`、`engine.env`、token、部署脚本。

## 6. 已知限制与遗留

1. **回收落在主工作区（未提交）**：按“不自动改写主分支、不静默替操作员提交”的原则，
   harvest 只把改动 apply 到主工作区。操作员/后续流程负责 review 与提交。
2. **follow-up worktree 的基线**：新 worktree 仍从 `HEAD` 创建（1.6 `resolveFollowupCwd`
   与 B3 的既有语义），因此看不到主工作区中**尚未提交**的 harvest 结果。依赖前序结果的任务
   应使用显式 cwd、或在前序结果提交后派发；依赖排序由 3.2（`write_paths`）/3.3（DAG）继续补。
3. **worktree 是干净的 HEAD checkout**：看不到主工作区未提交改动与 gitignore 目录
   （如 `node_modules`）。需要这些的任务可显式 `workspace_mode=shared` 或显式 cwd。
4. **显式 cwd 不进入独占写槽**（B2 优先）：操作员显式指定 cwd 时视为退出隔离模型，
   不参与 SharedWrite 互斥。这是 B2 的既有契约，非本卡放开。
5. **恢复路径**沿用 B-2 的“确认 kill 后清理”（见 §4 说明）。
6. **legacy 调用**：`insertRun` 未传 `workspace_exclusive` 时补 0；`workspace_exclusive`
   仅由 `_allocateWorkspace` 写入，旧 Run 全部按非独占处理，不会因升级突然串行。