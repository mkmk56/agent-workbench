# Phase 3.2 — 写范围串行 + 重叠校验：实现证据

> 日期：2026-12-01
> 分支：`gui/group-chat-upgrade`（本地，**未 push**）
> 实现提交：见本轮 commit（父 `9ded539`）
> 派发：Muse 群聊 seq 209，task `7dad0790-d433-44eb-a0e7-5ca4d8773554`
> 依据：`docs/upgrade/UPGRADE_PLAN_2026-11-27.md` §3.2、
> `docs/upgrade/XREVIEW_P3_31_WORKTREE_2026-11-30.md`（E-3/E-5/E-6/E-7）、
> `docs/upgrade/XREVIEW_P3_31X_E1_E2_2026-12-01.md`（3.1.x 的 errata 边界）
> 约束：未重启引擎、未安装 app.asar、未改 `engine.env`/token。

---

## 0. 结论

Phase 3.2 的卡面四条要求全部落地，自测 PASS：

- **声明**：`task_start.write_paths`（单路径/数组）持久化到 `tasks.write_paths_json`；
  `depends_on` 同时持久化到 `tasks.depends_on_json`（3.1.x 只把它当输入参数，3.2 需要持久边
  来判定"是否被依赖串行"）。
- **计划期校验**：新任务与任一 **PENDING** 任务的写范围重叠、且没有依赖排序时，
  `createTask` 直接抛 `write_range_conflict`（409），错误文本包含双方 task id 与重叠路径
  （`overlapping_paths` 结构化字段）。被拒任务不会留下 worktree。
- **Run 启动校验（纵深防御）**：若重叠方**已在运行**（计划无法追溯拒绝），新任务照常入队，
  但 `pump()` 的写范围门禁不会启动它；`task_status.queue.pending_reason = "write_overlap"`
  （`task_list` 也透出）。重叠方结束后自动放行，日志成对出现"We stayed queued / released"。
- **SharedWrite 参与**：`workspace_mode=shared` 且 `workspace_exclusive=1`、未声明路径的任务
  视为**整个共享工作区**（`**`），与任何声明路径重叠；两个方向的组合都串行
  （shared→path、path→shared）。旧 `taskWorktrees=false` 的非独占 shared 保持 3.1 前行为，
  不参与 3.2（避免给 opted-out 部署引入意外串行）。
- **依赖串行**：仅仅"声明了 depends_on"不够——3.2 对**重叠**的依赖做最小串行：
  依赖未终态时，后置任务保持 PENDING（`write_overlap`），依赖终态后才启动。
  非重叠依赖仍按 3.3 DAG 接管，本卡不实现全量依赖调度。
- **3.1/3.1.x 语义不变**：`finish()` 先 harvest 后清理、harvest `<taskId>` 分支、
  `workspace_merge` 失败保留 worktree 均未改动。P7（非依赖任务在旧基线冲突）仍可见：
  3.1.x 套件 7/7 通过（见 §4）。
- **Schema v19**：`tasks.write_paths_json` / `tasks.depends_on_json`，增量、可逆；
  已实测 18→19 迁移与 inverse（§4.4）。

---

## 1. 实现位置

| 模块 | 变更 |
|---|---|
| `src/write-range.js`（新增） | `normalizeWritePaths`、`pathsOverlap`/`findWriteOverlap`（同文件、目录前缀、glob/glob 前缀、`*`/`**`/`?`/`[]`）、`expandGlob` 真实展开（证据/报告用，判定本身不依赖"文件已存在"） |
| `src/scheduler.js` | `createTask` 接收/持久化 `writePaths`、`dependsOn`；`_validateWritePlan`（计划期）；`_writeRangeHold`（Run 启动期，含依赖最小串行）；`_canonicalRange`/`_rangeForTask`（repo / worktree / 显式 cwd 的作用域归一）；`_queueInfo` 增 `write_overlap`；`listRetainedWorktrees`/`pruneTaskWorktree`（E-7）；`statusPayload` 增 `write_paths`/`depends_on` |
| `src/store.js` | schema v19，TASK_COLUMNS 增两列 |
| `src/tools.js` | `task_start.write_paths`；`task_list` 透出 `write_paths`/`depends_on`；新工具 `worktree_list` / `worktree_prune` |
| `src/worktree.js` | `worktreeStatus()`（E-7 的 dirty 检测，`git status --porcelain`） |
| `src/messages.js` | E-3：内部 follow-up 的 cwd 若等于默认共享目录，按 `shared`+exclusive 分类（不再当 `explicit`） |

### 判定作用域

`_canonicalRange` 把任务路径归一为 `(scope, paths)`：

- `workspace_mode=worktree` 且仓库存在 → scope `repo`，路径相对仓库根（worktree 是同一仓库的
  另一份 checkout，逻辑路径相同）。
- shared/显式 cwd 在仓库内 → scope `repo`，路径前加 cwd 相对仓库根的目录前缀。
- 显式 cwd 在仓库外 → 独立 scope `cwd:<绝对路径>`，不会与仓库相对路径误判重叠。
- 绝对 `write_paths` 在仓库内会折成仓库相对路径，否则记为 `abs:<绝对路径>`。

glob 判定对 `*` 与 `**` 分开处理（`**` 跨段、`*` 不跨 `/`）；glob/glob 比较固定前缀的祖先
关系，宁可误报（可读拒绝）也不漏报（静默覆盖）。

---

## 2. 卡面逐条核对

| # | 卡面要求 | 结论 | 证据 |
|---|---|---|---|
| 1 | 任务声明 `write_paths`；重叠且无依赖 → 计划被拒，错误点名任务与重叠路径；重叠必须依赖串行；绝不静默覆盖 | **PASS** | `_validateWritePlan`（`scheduler.js:596`）在 `insertTask` 前抛 `write_range_conflict`；`createTask` 的 catch 删除已分配的 worktree（`:170-176`）。`test/phase3-2-write-range.test.js` 用例 1/2 断言 code/status/task_id/overlapping_paths 与错误文本；并断言 worktree 数不增 |
| 2 | 同文件、目录重叠、glob 展开；SharedWrite 任务参与 | **PASS** | `write-range.js` 的 `pathsOverlap`/`expandGlob`；`_rangeForWorkspace` 对 shared+exclusive+未声明路径返回 `['**']`。用例 2（`src` vs `src/lib/b.js`、`src/**/*.js` vs `src`）、用例 6/7（shared 计划拒绝 + shared 运行中 park `write_overlap`） |
| 3 | 计划期 + Run 启动期双重执行；与运行中的写 Run 重叠且无依赖 → 不启动，`pending_reason=write_overlap` | **PASS** | `pump()` 写范围门禁（`scheduler.js:1013`）、`_queueInfo`（`:872`）、日志去重集 `_writeRangeHoldLogged`。用例 4 断言 B 未进 executor、`pending_reason=write_overlap`、A 结束后 B 才启动；用例 5 断言"依赖先跑、后置等待"；用例 7 覆盖 shared 运行中 |
| 4 | 不改 3.1 harvest/merge；worktree 任务仍按任务隔离 | **PASS** | 未改动 `finish()`/`_harvestRunWorktree`/`_recoverOrphanWorktree`/`commitPatchToBranch`。3.1 + 3.1.x + B 套件 37/37 通过（§4.3），含 P7 |

### 依赖串行的边界（重要）

3.2 只对**写范围重叠**的依赖做串行（`_writeRangeHold` 的依赖闭包分支）。非重叠依赖的调度、
环检测、Reviewer 门禁仍归 3.3。为避免 3.2 引入死锁，若依赖闭包里出现"反向可达本任务"
（A↔B 环）则不做该次串行等待，环本身留给 3.3 拒绝。

---

## 3. 折叠勘误

### E-3（中）内部 follow-up 复用默认共享目录被判 explicit

`messages.js` 的非 chat follow-up 路径现在把 `followupCwd` 与
`config.executorWorkspace || config.root` 做目录等价比较（Windows 大小写不敏感）；
相等时**不传 cwd**、显式 `workspaceMode: 'shared'`，由 `_allocateWorkspace` 走
"shared + exclusive"分支，并写一条 "classified shared+exclusive" 日志。
真正由操作员指定的 cwd（不等于默认目录）仍按 B2 原样 explicit。
用例："3.2 errata E-3"（StubScheduler 断言 `cwd === undefined`、`workspaceMode === 'shared'`）。

### E-5（低）条件表优先级

本证据文档明确代码优先级（`_allocateWorkspace`）：

1. `requestedCwd` 存在 → `explicit`（不占写槽）——**例外**：E-3 的内部 follow-up 若复用默认目录，
   先改判为 `shared`；
2. `workspace_mode=shared` → `shared` + `exclusive`（即使 `taskWorktrees=false` 也占独占槽）；
3. `taskWorktrees === false` → `shared`、**非独占**（旧行为，3.2 不参与）；
4. 非 Git / 不是仓库根 → `shared` + `exclusive`（写槽兜底）；
5. 其余 → `worktree`。

因此 3.1 那份文档里"`taskWorktrees=false` → 非独占"只有在 `workspace_mode` 未显式声明 shared
时才成立；显式 SharedWrite 永远先判且占槽。

### E-6（低）`--check` 归因

3.1 文档的"先 `--check` 避免部分写入"改为准确表述：**预检用于提前给出可读冲突原因**；
`git apply` 本身原子（失败即不写），预检不是"避免部分写入"的必要条件。本卡未改 3.1 代码。

### E-7（低，运维）保留 worktree 的清理入口

新增 `worktree_list` / `worktree_prune`（operator token）：

- `worktree_list`：列 `data/worktrees/<taskId>`，带 task 状态、blocker、run、harvest 分支/SHA、
  `dirty` 与变更文件数（`git status --porcelain`）。
- `worktree_prune`：非终态任务拒绝；默认拒绝 dirty worktree（提示先人工合并或 `force=true`）；
  成功后写任务日志。用例 "3.2 errata E-7" 覆盖 dirty 拒绝与 force 删除。

---

## 4. 门禁（本机独立跑）

### 4.1 后端 typecheck

```
npm run typecheck
checked 66 JavaScript files; 0 failure(s)
```

### 4.2 新套件

```
node --test test/phase3-2-write-range.test.js
tests 10 | pass 10 | fail 0
```

覆盖：计划期同文件拒绝（错误内容/worktree 回滚）、目录 + glob 重叠、非重叠并发、
运行中重叠 park（`write_overlap` + 不启动 + 结束放行）、依赖串行、shared 计划/运行参与、
E-7 list/prune、E-3 follow-up 分类、schema v19。

### 4.3 全树与关联套件

```
npm test
tests 298 | pass 297 | fail 1
```

唯一失败为**既有** P0-1 环境项 `security-isolation.test.js:285`
（`TEMP/TMP` 指向 `.tmp-sandbox`）。基线 288/287/1 + 本卡 10 条 = 298/297/1，**无新增失败**。

```
node --test test/phase3-1-worktree.test.js test/phase3-1x-e1e2.test.js test/phase1-fix-b1b2b3.test.js test/messages.test.js
tests 37 | pass 37 | fail 0
```

含 3.1.x `P7`（非依赖任务在旧基线上 harvest 冲突 → FAILED/`workspace_merge`，主区保留 A 的
改动，无静默覆盖）与 3.1 的 B-2/B-3/Q-B/Q-C 行为。

### 4.4 Schema v19

- 新建库 `schemaVersion() === 19`，`tasks` 含 `write_paths_json`/`depends_on_json`。
- 用存储的 inverse 把库退回 v18（DROP 两列）并删掉 v19 ledger 行，重新 `new Store`：
  自动迁回 19，既有 task 行保留、新列为 NULL。
- 反向语句可从 `schema_version.inverse` 直接执行（与 3.1.x 的 v18 同风格）。

### 4.5 变异测试（均已还原）

- **M1**：Run 启动门禁短路（`writeRangeOwner = null`）→ 3 条用例变红
  （运行中重叠、依赖串行、shared 运行中）。
- **M2**：计划期 PENDING 拒绝短路 → 3 条用例变红（同文件、目录/glob、shared 计划）。
- 还原后 `git diff` 与备份一致，typecheck/新套件重新全绿。

---

## 5. 已知限制 / 明确留给后续卡

1. **未声明写范围的旧任务不参与**：`write_paths` 为空的任务维持 3.1 前行为（不因"未知范围"
   阻塞一切）。这与"绝不静默覆盖"存在理论缺口——3.4 的 `PlanDraft` 校验应要求计划内写任务
   都声明范围；3.3 可把"未声明"视为不可调度写任务（产品决定）。
2. **依赖调度只覆盖重叠**：非重叠依赖仍可并发；全量 DAG、环拒绝、Reviewer 门禁在 3.3。
   3.2 对环做了"不等待"防死锁，但不拒绝环。
3. **聊天 follow-up 仍不自动传 `dependsOn`**（3.1.x 交叉评审 E-1）：本卡按 Muse 决定不接线，
   聊天链默认仍以 HEAD 为基线；接线随 3.3。`write_paths` 也不由聊天派发自动声明。
   **本轮结论已被 3.3 (`9bf226a`) 取代**：聊天 reply 链自动 `dependsOn` 已接线。
4. **多依赖/空中间任务**：3.1.x 的 E-2/E-3 仍留 3.3；3.2 的依赖闭包是传递闭包，但基线
   `_resolveWorktreeBase` 仍按 3.1.x 的"取线性后代/第一个"处理。
5. **并发创建无锁**：`createTask` 在单线程事件循环内同步完成"校验 + 插入"，不存在两个
   PENDING 任务绕过计划期检查的窗口；若未来改为异步分配 worktree，需要重新审视。
6. **`worktree_prune` 不校验 harvest 是否已合并**：默认只拦 dirty；操作员可用 `force=true`
   删除，日志留痕。是否强制要求 harvest 分支已合并，留产品决定。

---

## 6. 约束核对

- 仅本地分支提交，**未 push**。
- 未重启引擎、未安装 app.asar、未改 `engine.env`/token。
- 未改 3.1 的 harvest/merge 主路径；新增 schema 为 v19（增量 + 可逆）。