# Phase 3.2 交叉评审 — 写范围串行 + 重叠校验（`cd582c8`）

> 日期：2026-12-01
> 仓库/分支：`C:\Claude\agent-workbench`，`gui/group-chat-upgrade`（本地，未 push）
> 派发：Muse 群聊 seq 211，task `2ef2a71b-169b-4580-aa24-337a86d2ec8f`，reply_to `194199d4`
> 评审对象：Claude 的 Phase 3.2 实现，提交 `cd582c8`（父 `9ded539`，9 文件 +1373/−11）
> 评审依据：`docs/testing/PHASE3_32_WRITE_RANGE_2026-11-30.md`、
> `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` §3.2 实现卡、
> `docs/upgrade/XREVIEW_P3_31_WORKTREE_2026-11-30.md`（E-3/E-5/E-6/E-7）、
> `docs/upgrade/XREVIEW_P3_31X_E1_E2_2026-12-01.md`（E-1…E-8、P7）
> 评审人：dsh（只读复核；独立门禁 + 仓库外真实 `Store`/`Scheduler` 探针 + 发布代码旧库迁移，不采信作者数字）

---

## 0. 结论

**FAIL — 1 个 blocker（B-1），8 条 errata（E-1…E-8）。**

卡面的 **四条核心要求全部独立复现通过**：计划期拒绝、Run 启动期排队、同文件/目录/glob
与 SharedWrite 的覆盖、3.1/3.1.x harvest 语义不回退；`depends_on` 这次**确实持久化**，
schema v19 增量且可逆（含用**上一版发布代码**生成的 v18 库、以及本机发布版的 v16 库路径）；
证据文档**没有**再犯“聊天 follow-up 自动传 dependsOn”的错。门禁数字与作者一致
（typecheck 0；新套件 10/10；全树 298/297/1，唯一失败仍是 P0-1 环境项）。

**唯一 blocker 在本卡的折叠勘误 E-7（新增运维工具）上**：`worktree_prune` 只用
`join(worktreeRoot, task_id)` 拼路径，**没有** `isUnderWorktreeRoot()`/单段名校验。
实测 `task_id = "..\\repo\\docs"` 会把**仓库内已跟踪的干净目录**整目录 `rm` 掉
（无需 `force=true`）；`..\\victim` + `force=true` 同样成立。这是新引入的破坏性路径逃逸，
修复很小（见 §5），但必须在合并前修掉。

其余为行为边界与文档口径问题（§6），**不影响**写范围串行本身。

---

## 1. 评审方法

1. HEAD = `cd582c8a0cca9f1c3e3be1ccb84f4579dcf9ea1f`（父 `9ded539`）；
   `git status --short` 对已跟踪文件为空，评审结束 `git diff --stat` 为空。
   本次**未改任何源码**，只新增本报告。
2. 通读 `cd582c8` 全量 diff：`src/write-range.js`（新增 193 行）、`src/scheduler.js`
   （+414）、`src/store.js`、`src/tools.js`、`src/worktree.js`、`src/messages.js`、
   新套件与两份文档；逐条对照卡面 6 条验收与 Muse 列的 4 条“已知限制”。
3. 独立重跑门禁（§4），并额外跑 3.1 / 3.1.x / B1-B3 / messages 四套件（37/37）。
4. 仓库外探针：`workspace/dsh-xr32-probe.mjs`（34 项检查，真实 `Store` + 真实
   `Scheduler` + 假执行器 + 真实临时 git 仓库）、`workspace/dsh-xr32-migrate.mjs`
   （8 项 schema 检查）、`workspace/dsh-xr32-prune-probe.mjs`（B-1 定案）。
   所有临时仓库/数据库在探针内删除。
5. 发布代码旧库：用 `9ded539`（v18）的 `store.js`+`runs.js` 真正建库，再用当前
   `Store` 迁移；本机发布版生产库 `data/workbench.db` **只以 readOnly 打开**确认现状
   （v16），未在生产库上执行迁移。

---

## 2. 卡面逐条核对

| # | 卡面要求 | 结论 | 证据 |
|---|---|---|---|
| 1 | 声明 `write_paths`；重叠且无依赖 → 计划被拒，点名任务与路径；重叠必须依赖串行；绝不静默覆盖 | **PASS** | `_validateWritePlan`（`scheduler.js:596`）在 `insertTask` 前抛 `write_range_conflict`；`createTask` catch 删除已分配 worktree（`:170-174`）。工具面实测：同文件/目录/glob 三种重叠均被拒，文本含双方 task id 与 `a ∩ b` 路径（P1a/P1b/P1c）；加 `depends_on` 后同重叠被接受（P1d）；绝对路径折成仓库相对（P1f）、Windows 大小写不敏感（P1g）都参与判定 |
| 2 | Run 启动期纵深：与运行中写 Run 重叠且无依赖 → 不启动、`pending_reason=write_overlap`；重叠方结束后放行 | **PASS** | `pump()` 门禁（`:1009-1025`）、`_queueInfo`（`:872`）、`_writeRangeHold`（`:648`）。P2a 停放且不进执行器；P2b 结束后自动启动；P2c 日志成对（“stays queued”/“released”）。**队列超时联动实测**：停放期间超过 `QUEUE_TIMEOUT_MS` → `FAILED/queue_timeout`、worktree 清理、日志可见，不挂起（P3a/P3b；见 E-2） |
| 3 | 同文件 / 目录包含 / glob；SharedWrite（shared+exclusive）参与且双向串行 | **PASS** | `write-range.js` 的 `pathsOverlap`/`findWriteOverlap`；`_rangeForWorkspace`（`:567`）对 shared+exclusive 未声明路径返回 `**`。探针：path→shared（P2d/P2e）与 shared→path（新套件用例 6/7）双向都串行；18 对 matcher 用例在**按调度器口径归一化后**全部符合预期（P9） |
| 4 | 不改 3.1 harvest/merge；worktree 按任务隔离 | **PASS** | `git diff 9ded539 cd582c8 -- src/scheduler.js`：删除行只有 import/签名/字段，`finish()`/`_harvestRunWorktree()`/`_recoverOrphanWorktree()`/`_cleanupWorktree()` 一行未改；四套关联套件 37/37，含 3.1.x P7（非依赖 B 冲突 → FAILED/`workspace_merge`，主区保留 A） |
| 5 | 折叠勘误 E-3 / E-5 / E-6 / E-7 | **部分 PASS** | E-3：`messages.js:1374-1389`（`sameDirectory`，复用默认目录 → `cwd:undefined`+`workspaceMode:'shared'`），非 chat 路径，chat 路径按决定未接线；E-5：证据 §3 的条件表优先级与 `_allocateWorkspace` 一致；E-6：证据改为“提前给出可读冲突原因”；**E-7 见 B-1** |
| 6 | `depends_on` 真正持久化；schema v19 增量 + 可逆；`task_status`/`task_list` 暴露 | **PASS（重试见 E-3）** | `tasks.write_paths_json`/`depends_on_json` 写入并在 `statusPayload`（`:2152-2153`）与 `task_list`（`tools.js:456-457`）透出。探针：行上有值（P4a）；换 `Store`+`Scheduler` 重开后链仍在、并用持久边仍能排序新计划（P4b/P4c）。迁移见 §4.4（8/8），含 18→19、inverse、16→19 一次开库完成、旧行保留 |
| 7 | 不得假设聊天链自动 `dependsOn`；证据不得复述错误说法 | **PASS** | 全仓只有 `messages.js:1395`（旧非 chat `attemptDelivery`）传 `dependsOn`，且注释明确“chat 接线随 3.3”；证据 §5.3 明写“聊天链默认仍以 HEAD 为基线”。3.2 无任何逻辑依赖聊天自动传参 |

### 2.1 证据文档准确性

- 行号引用（`:596`、`:872`、`:1013`、`:170-176` 等）与实际代码一致。
- §2 的“`overlapping_paths` 结构化字段”只对**进程内错误对象**成立；经 `task_start`
  工具后只剩自由文本（`asError(error.message)`），`code`/`status`/`task_id` 都丢失（E-4）。
- §5 的“已知限制”漏了两条真实边界：先建计划后串行时的基线（E-1）、依赖等待被队列超时
  截断（E-2）。建议在证据里补上。

---

## 3. 独立探针（真实 Scheduler / Store，非作者用例）

`workspace/dsh-xr32-probe.mjs`：**34 项检查，31 通过，3 不通过**；不通过项即 E-1/E-3/B-1。

| 探针 | 场景 | 结果 |
|---|---|---|
| P1a-P1g | 工具面 `task_start`：同文件/目录/glob 拒绝；加依赖放行；绝对路径/大小写参与判定 | 全部 PASS（拒绝文本点名双方 id 与 `src ∩ src/a.js`）；结构化字段未透出（E-4） |
| P2a-P2e | Run 启动期停放/放行/日志成对；shared 写者与声明写者双向串行 | PASS |
| P3a/P3b | 停放任务超过 `QUEUE_TIMEOUT_MS` | `FAILED/queue_timeout`、worktree 清理、日志可见，holder 不受影响（E-2） |
| P4a-P4c | 持久化 + 重启重开 + 用持久边排序新计划 | PASS |
| **P4d** | B3 重试/重放（回放 `task_status.cwd`） | **FAIL**：新任务 `depends_on_json`/`write_paths_json` 均为 `null`（E-3） |
| P5 | 依赖任务在**harvest 之后**创建 | PASS：`base == harvest_commit`，worktree 内容含 A 的改动 |
| **P6a-P6c** | A、B 同一计划一起建（B `depends_on` A），B 先排队再启动 | 串行正确（P6a）；但 B 的 worktree 基线是 **HEAD 而非 A 的 harvest**，看不到 A（P6b）；B 改同一行 → `FAILED/workspace_merge`、主区保留 A、worktree 保留（P6c，**无静默覆盖**）（E-1） |
| P7a-P7c | `worktree_list` 列出 dirty worktree；dirty 拒绝 prune | PASS |
| **P7d** | prune 的 `task_id` 包含性 | **FAIL**：`..\\victim` + `force=true` → `ok:true, method:"rm"`，目录被删（B-1） |
| P8 | 非 operator token 调用两个新工具 | PASS（均 `requires an operator token`） |
| P9 | matcher 18 对（同文件、目录、`*`/`**`/`?`/`[]`、大小写、`./`、`../`、`{a,b}`） | PASS（归一化后 0 mismatch；`{a,b}` 按字面处理，见 E-6） |
| P10 | 重叠链 A←B←C，`maxParallel=1` | PASS：严格 `A>B>C`，无死锁/饥饿 |
| P11 | 非重叠依赖仍并发；未声明路径任务豁免 | PASS（与卡面“最小串行/3.3 接管”一致） |
| **P12** | 仓库外 explicit cwd + 指回仓库的绝对路径，对仓库作用域写者 | **FAIL**：未检测到重叠（作用域 `cwd:` vs `repo`）（E-5） |

`workspace/dsh-xr32-prune-probe.mjs`（B-1 定案）：

```text
target exists before: true
prune(no force) -> {"ok":true,"method":"rm","task_id":"..\\repo\\docs","path":"...\\repo\\docs"}
target exists after: false
```

---

## 4. 门禁（独立重跑）

### 4.1 后端 typecheck

```text
npm run typecheck
checked 66 JavaScript files; 0 failure(s)
```

### 4.2 新套件 `test/phase3-2-write-range.test.js`

```text
node --test test/phase3-2-write-range.test.js
tests 10 | pass 10 | fail 0
```

### 4.3 全树与关联套件

```text
node --test "test/*.test.js"
tests 298 | pass 297 | fail 1
```

唯一失败：既有 P0-1 环境项 `security-isolation.test.js:285`（`TEMP/TMP` 落在
`.tmp-sandbox`，断言路径相等）。基线 288/287/1 + 本卡 10 条 = 298/297/1，**无新增失败**。

```text
node --test test/phase3-1-worktree.test.js test/phase3-1x-e1e2.test.js test/phase1-fix-b1b2b3.test.js test/messages.test.js
tests 37 | pass 37 | fail 0
```

含 3.1.x P7（非依赖任务在旧基线上 harvest 冲突 → FAILED/`workspace_merge`，主区保留 A）。

### 4.4 schema v19（8/8）

```text
A0 用 9ded539（v18）的 store.js 建库                 → version 18，无 write 列
A1 当前 Store 打开                                  → 19，列出现，旧行保留且两列为 NULL
A2 ledger inverse                                   → "ALTER TABLE tasks DROP COLUMN depends_on_json; ..."
A3 手工执行 inverse + 删 ledger 19                   → 两列消失
A4 再开 Store                                       → 自动补回 19，旧行仍在
B0 把库退回 v16（执行 17/18/19 的 inverse）           → MAX(version)=16，无 harvest 列
B1 v16 库用当前 Store 一次打开                       → 19，v17/v18/v19 三步都完成，旧行保留
C0 生产库 data/workbench.db（readOnly）              → MAX(version)=16，无 write 列（引擎未重启）
```

即：**18→19、16→19、inverse、再迁移**都成立；发布版 v16 生产库下次启动会一次走到 19。

---

## 5. Blocker

### B-1（阻断）`worktree_prune` 的 `task_id` 未约束在 `data/worktrees` 之内，可删除任意目录

- 位置：`src/scheduler.js:745` `pruneTaskWorktree()`；对外的 `worktree_prune`
  （`src/tools.js:421`，仅要求 `z.string()`）。
- 代码：`const path = join(root, id)`，随后 `existsSync` → （可选 dirty 检查）→
  `_removeWorktreePath(path)`。`removeTaskWorktree()`（`src/worktree.js`）在
  `git worktree remove` 失败后直接 `rmSync(worktreePath, {recursive:true, force:true})`。
  `pruneTaskWorktree` **没有**单段名校验，也没有 `isUnderWorktreeRoot(path, root)`。
- 实测（`workspace/dsh-xr32-prune-probe.mjs`，临时仓库）：
  - `task_id = "..\\repo\\docs"` → 返回 `{"ok":true,"method":"rm"}`，仓库内**已跟踪、
    git status 干净**的 `docs/` 被整目录删除 —— **不需要 `force=true`**（`worktreeStatus`
    在干净仓库返回 `dirty:false`）。
  - `task_id = "..\\victim"` + `force=true` → 仓库外目录被删（`victimSurvived:false`）。
  - 对照：正常 worktree 的 dirty 拒绝/force 删除行为是正确的（P7b/P7c）。
- 影响：这是本卡新引入的**破坏性路径逃逸**。触发只要求 operator token（master 或
  `humanCanOperate` 的 human token），一个错误/陈旧的 `task_id`（例如从日志里拷来的路径、
  或 GUI 选择器送错字段）即可删除仓库内外任意目录，且不校验目标是否是 worktree、
  是否与任务相关。工具契约写的是“移除 `data/worktrees` 下的某个保留 worktree”，
  现状与契约不符。
- 建议修复（约 6 行）：
  1. `if (!id || id === '.' || id === '..' || /[\\/]/.test(id)) throw new Error('invalid task_id')`；
  2. `const path = resolve(root, id)`，并 `if (!isUnderWorktreeRoot(path, root)) throw ...`；
  3. 可选但更好：`store.getTask(id)` 为空时直接拒绝（当前会放任目录删除）。
- 测试缺口：新套件 E-7 用例只覆盖正常 worktree 的 dirty/force，未覆盖包含性。建议在
  B-1 修复时补一条 `pruneTaskWorktree('../x')` 断言抛错且目录保留（E-8）。

---

## 6. Errata（不阻塞）

| 编号 | 级别 | 位置 | 问题 | 建议 |
|---|---|---|---|---|
| **E-1** | 中 | `scheduler.js:144-149`、`_resolveWorktreeBase`；证据 §5 | **同一计划内先建后串行的依赖看不到前序结果**：A、B 一起 `createTask`（B `depends_on` A、同路径），B 的 worktree 在 A 尚未 harvest 时按 HEAD 切出；A 完成后 B 才启动，但基线不含 A 的改动（P6b：`base≠harvest`、内容仍是 `export const a = 1;`）。B 改同一行 → harvest 冲突 → `FAILED/workspace_merge`（P6c：主区保留 A、worktree 保留，**可见、无静默覆盖**）。3.2 的“重叠依赖最小串行”主要就是为这种先建计划的场景服务，因此该边界值得写进证据 | 3.3 DAG 在**派发时**分配 worktree（或串行放行时重切基线），本卡不动 3.1 语义；证据 §5 补一条“链式可见性只对 harvest 后创建的依赖任务成立” |
| **E-2** | 中 | `scheduler.js:894-917` `sweepQueueTimeouts` | `write_overlap` 停放的任务按 `created_at` 计入 2.3 队列超时；默认 `QUEUE_TIMEOUT_MS=10min`、`TASK_TIMEOUT_MS=30min`，即**前序写者正常跑满 30 分钟时，被依赖串行的后置任务会以 `FAILED/queue_timeout` 死掉**（P3a 实测）。失败可见（不挂起），但“依赖串行”在长任务组合下会变成“超时失败” | 文档写明；3.3 建议给“依赖/写范围等待”单独的等待状态或不计入队列超时（或按依赖的剩余超时换算） |
| **E-3** | 中低 | `scheduler.js:74-76`；`messages.js`/B3 重试路径 | **重试/重放会丢依赖与写范围**：`task_status.cwd` 回放式重试只带 `cwd`+`prompt`，新任务 `depends_on_json`/`write_paths_json` 均为 `null`（P4d）。持久化本身没问题（P4a-P4c），但“重试能重建依赖链”只对读取侧成立 | 让重试调用方回传 `depends_on`/`write_paths`，或 `createTask` 在 `staleWorktreeCwd`（`retryOfTaskId`）时从被重试任务继承这两列；另注意继承后要重新走计划期校验 |
| **E-4** | 低 | `tools.js:311-313` `task_start` | 计划期拒绝经 MCP 后只剩 `Error: <message>`：`code=write_range_conflict`、`status=409`、`task_id`、`overlapping_paths` 全部丢失（P1a `structuredFields:false`）。证据 §2 的“结构化字段”只在进程内成立 | 改用已有的 `serviceError(error)`（会走 `asProtocolError` 并展开 `error.details`），或把四个字段塞进 `error.details` |
| **E-5** | 低 | `scheduler.js:528-565` `_canonicalRange` | 作用域与路径归一不同步：explicit cwd 在仓库**外**、`write_paths` 用**指回仓库的绝对路径**时，路径被折成仓库相对，但 scope 仍是 `cwd:<abs>`，于是与仓库作用域（worktree/shared-at-root）的写者**永不比较**（P12b 未拒绝）。同类还有：仓库外绝对路径在工作区与 explicit 两个作用域各成 `abs:`/`cwd:` 一对，互不可见 | 绝对路径折成仓库相对后应把该条路径提升到 `repo` 作用域（或按“路径自身的真实 scope”而不是 cwd 的 scope 分组） |
| **E-6** | 低 | `write-range.js` `GLOB_CHARS`/`normalizeWritePaths` | matcher 是**纯文本**判定：不解析 `{a,b}` 花括号（`src/{a,b}.js` vs `src/a.js` → 判为不重叠，P9 最后一例），也不做 `realpath`/符号链接/Windows 8.3 别名归一。方向多数情况是“宁可误报”，但花括号这一条是**漏报** | 文档里明确“只支持 `*`/`**`/`?`/`[]`”；或在 `normalizeWritePaths` 对 `{}` 直接报可见错误（拒绝未知语法），避免调用方以为声明生效 |
| **E-7** | 低 | `src/write-range.js` | 文件末尾无换行（`\ No newline at end of file`）；`expandGlob()` 未被判定路径使用（文档已注明“证据/报告用”），属于当前无用代码 | 补末尾换行；`expandGlob` 若要保留，标注/测试其用途，否则删除以免误以为判定依赖“文件已存在” |
| **E-8** | 低（测试） | `test/phase3-2-write-range.test.js` | 缺四条回归：(a) prune 的 `task_id` 包含性（B-1）；(b) `write_overlap` 停放 × 队列超时；(c) 依赖任务先建后串行（E-1）；(d) 非重叠依赖仍并发的显式断言（现靠“不报错”隐含）。另：作者已把 M1/M2 变异跑过，但 E-7 用例只测 dirty 分支 | 至少补 (a)（随 B-1 一起），(b)/(c) 建议随 3.3 补 |

---

## 7. 对“已知限制”的逐条判断

### 7.1 未声明 `write_paths` 的旧任务不参与（作者问题 1）

与 3.1 前行为一致，是**刻意的兼容边界**（P11b：两个未声明任务仍并发）。这不是本卡的
回归，且“写任务必须声明范围”属 3.4 `PlanDraft` 校验/产品决定。**可接受，不作为 blocker**；
建议在 3.3/3.4 收紧时同步更新这份限制的措辞。

### 7.2 “重叠依赖最小串行”会不会死锁/饥饿（Muse 问题）

不会。`_writeRangeHold` 只等待两类对象：**正在运行的写者**（必然终态）与
**依赖闭包内未终态的写者**；环检测分支“不等待”是防御性的。实测 A←B←C 严格 `A>B>C`
（P10），非重叠依赖按设计仍并发（P11a）。另外，当前**公共 API 构造不出真正的依赖环**：
`createTask` 只收 `depends_on`、没有加边的入口，且新任务 id 是随机 UUID，无法预先引用。
所以 3.2 既没有死锁风险，也没有“半实现环检测”给 3.3 添乱。

### 7.3 多依赖 / 空中间任务（3.1.x E-2/E-3）

3.2 没碰 `_resolveWorktreeBase`（基线仍“取线性后代/第一个 + 日志”），也没碰
`_latestHarvestCommit`；3.2 的依赖**闭包**对数组是多值正确的（排序判定用并集）。
两条老 errata 原样留在 3.3，**没有被 3.2 掩盖或改动**。

### 7.4 `dependsOn` 持久化与“是否静默依赖不存在的持久化”

这次是真持久化：`tasks.depends_on_json`/`write_paths_json`，读路径是
`_dependencyIdsOf`/`_declaredWritePaths`；3.1.x 那种“只在入参上工作”的状态已经消除。
重开 `Store`+`Scheduler` 后链可重建、并能继续用于排序（P4b/P4c）。**没有**任何逻辑假设
一个不存在的持久化，唯一缺口是重试不继承（E-3）。

### 7.5 `core.autocrlf=true` 基线

本仓库 `git config core.autocrlf` = `true`；`git diff --check 9ded539 cd582c8` 无输出；
提交内 7 个文件在 **index 里都是纯 LF**（CR 计数 0），工作区 `git status` 对已跟踪文件干净
——基线未被换行污染。`src/write-range.js` 仅缺末尾换行（E-7）。

### 7.6 队列超时联动（Muse 特别问的）

实测：`write_overlap` 停放的任务在 `sweepQueueTimeouts` 命中后 → `FAILED` +
`blocker=queue_timeout` + `blocker` 透出、worktree 清理、日志可见，holder 不受影响（P3a/P3b）。
**不挂起**，但长任务下会把“串行等待”变成“超时失败”（E-2）。

---

## 8. 结论与建议

1. **卡面四条 + 折叠勘误的主机制成立**，我独立复现了计划期拒绝、启动期停放/放行、
   SharedWrite 双向串行、3.1/3.1.x 不回退（含 P7）、schema v19 全路径迁移，以及门禁数字。
2. **B-1 必须在合并前修**：给 `worktree_prune` 加单段名 + `isUnderWorktreeRoot` 校验，
   并补一条包含性回归。修复面很小，不影响其余验收。
3. E-1/E-2 是 3.3 DAG 必须正视的两个真实边界（先建计划的基线、依赖等待被队列超时截断），
   建议写进 3.3 卡面；E-3（重试继承）是低成本补强；E-4/E-5/E-6/E-7 是口径/健壮性小修。
4. 约束遵守：只在本地分支操作，未 push；未重启引擎、未安装 `app.asar`、未改
   `engine.env`/token；生产库只 readOnly 打开，未在其上执行任何迁移。

---

## 9. 评审产物

- 本报告：`docs/upgrade/XREVIEW_P3_32_WRITE_RANGE_2026-12-01.md`（提交到本地分支）。
- 探针与日志（`workspace/`，已 gitignore）：
  `dsh-xr32-probe.mjs` / `dsh-xr32-probe.log` / `dsh-xr32-probe-result.json`、
  `dsh-xr32-migrate.mjs` / `dsh-xr32-migrate.log`、
  `dsh-xr32-prune-probe.mjs` / `dsh-xr32-prune.log`、
  `dsh-xr32-newsuite.log`、`dsh-xr32-fulltest.log`、`dsh-xr32-associated.log`、
  `dsh-xr32-typecheck.log`。