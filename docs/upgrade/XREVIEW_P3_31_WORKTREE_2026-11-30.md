# Phase 3.1 交叉评审 — per-task worktree 完整版（`f81f8cf`）

> 日期：2026-11-30
> 仓库/分支：`C:\Claude\agent-workbench`，`gui/group-chat-upgrade`（本地，未 push）
> 派发：Muse 群聊 seq 201，task `65669ece-31c6-4b3b-9cdb-7604827038b2`
> 评审对象：Claude 的 Phase 3.1 实现，提交 `f81f8cf`（父 `c55eba4`，12 文件 +945/−43）
> 评审依据：`docs/testing/PHASE3_31_WORKTREE_2026-11-30.md`、
> `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` §Phase 3 卡 3.1、Q4=C
> 评审人：dsh（只读复核；独立探针 + 变异测试，不采信作者数字）

---

## 0. 结论

**PASS（0 blocker），另有 7 条 errata（E-1…E-7，无阻塞项）。**

卡面验收“写任务默认隔离；共享写同一时刻只允许一个写 Run”**两条都成立**，且 `finish()`
的红线（先回收、后清理）在代码与变异测试下都成立。证据文档与提交描述中的门禁数字
（typecheck 0 错、新套件 6/6、全树 281/280/1）**经独立复跑一致**。

需要在下一张卡前做决策的不是“能不能过”，而是两条高优先 errata：

- **E-1（高）**：**引擎重启恢复路径仍然直接删除 worktree，不回收、不告警**。`finish()` 已经
  先回收后清理，但 `_finalizeFailedTask()`/`_cleanupOrphanWorktree()` 仍是 1.6 的“确认 kill
  后删除”。默认开关一旦翻成 ON，这是**常态路径**：任务在跑时重启引擎，worktree 里已完成的
  改动被删掉，任务只剩 `FAILED/tooling`，日志只有 “worktree cleaned after …”，没有任何
  “改动未回收”的信号。我用真实 scheduler 复现（§3.2 P1）。
- **E-2（高）**：harvest 只落到**主工作区且未提交**，新 worktree 仍从 `HEAD` 起。因此
  “下一张卡看得见上一张卡的结果”这个前提**不成立**；证据文档 §6.2 把它留给
  3.2（`write_paths`）/3.3（DAG）**是错的**——DAG 只改调度顺序，不会让新 worktree 看到
  未提交的 harvest，串行反而让冲突稳定复现（§3.2 P7）。这不是代码 bug（卡面写的是
  “回收回主工作区/主分支”，作者选了主工作区），但它是本卡对**后续所有 Phase** 影响最大
  的一条，需要 Muse 决定：要么每张卡后由操作员在主工作区提交、要么把 harvest 结果推进成
  一个基线（分支/快照）。

其余 5 条为前端标签、文档口径与运维项，均不阻塞（§5）。

---

## 1. 评审方法

1. 评审时 HEAD = `f81f8cf9521fe08857e1f61650a7263fb0dbbbe6`，`git status --short`
   仅有既存未跟踪文件（无源码改动），本评审期间**未改动 `src/`**（变异测试在内存替换后
   立即还原，结束 `git diff --stat` 为空）。
2. 读完整 diff（`src/scheduler.js`/`worktree.js`/`store.js`/`config.js`/`tools.js`/
   `state.js`/`runs.js` + 4 个测试文件），再逐条对照卡面 7 项与证据文档。
3. 门禁独立复跑：`npm run typecheck`、`node --test test/phase3-1-worktree.test.js`、
   `npm test`（§3.1）。
4. 仓库外探针（`%TEMP%`，评审后删除）用真实 `Store`/`Scheduler` 走 7 个场景（§3.2），
   其中 P1/P7 是作者未覆盖的路径。
5. 变异测试 3 组（§3.3）：①先清理后回收；②去掉独占写槽门；③去掉 `git apply --check`。
6. 生产条件专项：本仓库 `core.autocrlf=true`（索引 LF / 工作区 CRLF），而新套件把
   测试仓库钉成 `core.autocrlf=false`，故单独在 autocrlf=true 下跑 harvest（§3.4）。
7. schema v17 在**生产库副本**上验证迁移与幂等（§3.5）。

---

## 2. 卡面逐条核对

| # | 卡面要求 | 结论 | 证据 |
|---|---|---|---|
| 1 | 默认独立 worktree（`WORKBENCH_TASK_WORKTREES` 默认 1，=0 退回） | 通过 | `src/config.js:239`；`_allocateWorkspace()` `src/scheduler.js:272-322`；chat 派发不传 cwd（`messages.js:1801`、`wake.js:598`），走 worktree |
| 2 | 成功任务先 harvest 再清理；二进制安全；无三方合并；增/改/删覆盖 | 通过 | `src/worktree.js:109-168`（`add -A`→`diff --cached --binary <base>`→`apply --check`→`apply`）；`src/scheduler.js:1189-1198` 在清理（`:1248`）之前 |
| 3 | 冲突可见：任务 FAILED + blocker `workspace_merge`、Run FAILED 带 git 原因、`run_events.kind=workspace_merge`、worktree 保留、不覆盖 | 通过 | `src/scheduler.js:1193-1198`、`:1236-1242`、`:1006-1043`；`src/state.js` BLOCKER、`src/runs.js` WORKSPACE_MERGE；探针 P2 |
| 4 | SharedWrite/非 Git 退化全局独占写槽；复用 2.3 FIFO；`pending_reason=write_slot`；worktree 任务仍并行 | 通过 | `src/tools.js:286`；`_allocateWorkspace` 分支；`_taskNeedsExclusiveWrite` `:384`、`_exclusiveWriteOwner` `:396`、pump 门 `:558`、`_queueInfo` `:438`；探针 P6 |
| 5 | 清理策略：成功回收后清理 / 失败保留 / 取消清理 / stop_unverified 保留 | 通过（进程内）| `src/scheduler.js:1244-1255`；恢复路径见 E-1 |
| 6 | 1.6 成果不回退（B2/B3/stop_unverified/CANCELLING/Q-B/Q-C） | 通过 | 全树测试绿；B2/B3/E3/B-1/B-2 用例未放宽（仅按新默认改断言名与同文件 fixture） |
| 7 | schema v17 增量、可逆 | 通过 | `src/store.js:1098-1105`；§3.5 生产库副本实测 |

另外核对了两处容易被忽略的正确性：

- **agent 自己在 worktree 里 `git commit` 也照样回收**：`git add -A` 后与 `base_commit`
  比较索引，天然包含中途提交（探针 P3 实测：提交内容 + 提交后未提交的尾巴都在）。
- **失败/取消/启动失败路径的槽位释放**：`finish()` 一进门就 `this.running.delete()`，
  独占槽在任务 FAILED 时同样释放（探针 P6：A 失败后 B 立即 RUNNING），不存在“失败占槽死锁”。

---

## 3. 独立证据

### 3.1 门禁（本机复跑，2026-11-30）

| 门禁 | 命令 | 结果 |
|---|---|---|
| 后端 typecheck | `npm run typecheck` | `checked 65 JavaScript files; 0 failure(s)` |
| 新套件 | `node --test test/phase3-1-worktree.test.js` | **6/6 pass**（11.1s） |
| 全树 | `npm test` | **281 tests / 280 pass / 1 fail** |

唯一失败：`test/security-isolation.test.js:180`（断言在 `:285`），
`TEMP/TMP` 指向 `C:\Claude\agent-workbench\.tmp-sandbox` —— 既有 P0-1 环境项，
与基线 275/274/1 的失败集合一致；275+6=281，**无新增失败**。与作者报数一致。

### 3.2 独立探针（真实 `Store`/`Scheduler`，非作者用例）

| 探针 | 场景 | 期望 | 实测 |
|---|---|---|---|
| P1 | 任务在跑时重启引擎（`reconcile`，pid 已退出 + 持久化镜像） | 改动不该被静默丢弃 | **PROBLEM**：任务 FAILED、worktree **被删**、主工作区无文件、0 条 `workspace_merge`；日志仅 `worktree cleaned after probe-restart (git-worktree-remove)`（→ E-1） |
| P2 | 主工作区改了 `remove.txt`，worktree **删除**它 | 可见冲突、主区不被覆盖 | FAILED/`workspace_merge`；主区内容仍为 `main local edit`；worktree 保留 ✔ |
| P3 | agent 在 worktree 内 commit，之后再改一版 | 提交 + 未提交尾巴都回收 | COMPLETED，两个文件都在主区 ✔ |
| P4 | agent 写含 `0x00/0xff` 的二进制 | 字节一致 | 主区字节完全一致 ✔ |
| P5 | 主工作区有**无关**文件未提交改动，agent 改另一个文件 | 无关改动不动 | COMPLETED；操作员改动原样保留 ✔ |
| P6 | 独占槽持有者失败（exit 1） | 槽应释放 | A=FAILED 后 B 由 QUEUED→RUNNING ✔ |
| P7 | 卡 A 改 `shared.txt` 并回收（未提交）→ 卡 B 顺序跟进 | 取决于基线语义 | B 的 worktree 看到的是 **`base`**（看不到 A 的改动）；B 完成后 harvest 冲突 FAILED/`workspace_merge`，主区保住 A 的改动（→ E-2） |

### 3.3 变异测试（3 组，跑完还原）

| 变异 | 结果 | 说明 |
|---|---|---|
| M1：`finish()` 在 harvest **之前** `_cleanupWorktree()`（复刻 1.6 B1 红线） | **4 条变红**（默认隔离、回收、冲突、SharedWrite） | 用例对红线的“先回收后清理”敏感 ✔ |
| M2：`const writeOwner = null`（去掉独占写槽门） | **2 条变红**（SharedWrite 串行、非 Git 退化） | 独占槽有用例支撑 ✔ |
| M3：去掉 `git apply --check` 预检 | **6/6 仍绿** | `git apply` 本身原子（失败即不写），行为等价；见 E-6（属措辞问题，非缺陷） |

### 3.4 生产换行条件（本仓库 `core.autocrlf=true`）

新套件把测试仓库钉成 `core.autocrlf=false`，**没有覆盖生产条件**。我在
autocrlf=true 的临时仓库里走真实 `harvestTaskWorktree()`：

- 索引 LF / 工作区 CRLF（与 `git ls-files --eol` 在本仓库看到的一致）；
- 修改已有文本文件 + 新增文件 → `{ok:true, files:["code.ts","new.ts"]}`；
- 主区内容正确，`git status` 为 `M code.ts / ?? new.ts`；新增文件按 checkout 约定落成 CRLF
  （`git add` 时会归一化回 LF，不污染提交内容）。

→ **生产换行不会让 harvest 失败**，这条作者没测但结果是对的（记为 FYI，不记 errata）。

### 3.5 schema v17（生产库副本）

`data/workbench.db` 副本当前为 **v16**、无新列（说明引擎尚未用新代码重启，符合约束）。
用真实 `Store` 打开副本：升到 **v17**，`worktree_base_commit`/`workspace_exclusive` 两列
就位，`schema_version` 17 条；再次打开仍为 17、台账不重复 → 增量迁移与幂等成立。
（该副本内 tasks/runs 为 0 行，故未能顺带验证“存量 run 默认 0”的分支；代码
`insertRun` 的 `?? 0` 与 DB `DEFAULT 0` 已覆盖两种入口。）

---

## 4. 作者“已知限制”逐条判定

| 限制（作者原文） | 判定 |
|---|---|
| ① harvest 落主工作区未提交，新 worktree 从 HEAD 起，follow-up 看不到 | **不可接受为默认工作流**：不是缺陷但会稳定制造冲突，且“留给 3.2/3.3”不成立（E-2）。需要 Muse 定运行规则或补一张小卡 |
| ② worktree 是干净 HEAD checkout，看不到主区未提交改动与 gitignore 目录 | 可接受（B1 原始权衡），但要在派卡说明里写清：需要 `node_modules`/未提交基线的任务用显式 cwd 或 `workspace_mode=shared` |
| ③ 显式 cwd 不进独占写槽（B2 契约） | 可接受为“操作员显式退出隔离”；但**内部 follow-up 也走显式 cwd**，见 E-3 |
| ④ 恢复路径仍按 B-2“确认 kill 后清理” | **进程内/重启两条路径语义不一致，且重启路径丢改动**（E-1）。这是本卡最该补的一条 |

---

## 5. Errata（均不阻塞）

### E-1（高）重启恢复直接删 worktree，未回收且不可见
- 位置：`src/scheduler.js:1856`（`_reconcileRuns` 孤儿清理）、`:1926`（取消恢复）、
  `:2112`（`_finalizeFailedTask` → `_cleanupOrphanWorktree` `:1863`）。
- 实测（P1）：`reconcile()` 后任务 FAILED，worktree 目录消失，主区无文件，
  `run_events` 无 `workspace_merge`，日志只有 `worktree cleaned after <reason>`。
- 影响：默认 ON 之后，“任务跑到一半重启引擎”= 该任务成果全丢且无提示；与卡面红线
  “绝不静默丢改动”的精神相反（红线字面只约束 `finish()`）。
- 建议：`_finalizeFailedTask`/`_cleanupOrphanWorktree` 对 `worktree_base_commit` 非空的
  run，先尝试 `harvestTaskWorktree()` 并记 `workspace_merge`；回收有风险时至少**保留**
  worktree、置 `blocker=workspace_merge` 并记事件（“未回收，需人工合并”）。最低限度：
  worktree 有改动时不删，并在日志写下文件数。

### E-2（高）顺序依赖任务看不到未提交的 harvest；“留给 3.2/3.3”不成立
- 位置：`src/worktree.js:109`（回收目标是 `repoRoot` 工作树）、
  `src/scheduler.js:313-321`（新 worktree 从 `baseRef='HEAD'` 起）。
- 实测（P7）：A 的改动已进主区但未提交；B 的 worktree 读到 `base`；B 改同一文件 → 回收冲突
  FAILED/`workspace_merge`（可见、不覆盖，这点是对的）。
- 判断：3.2 是 `write_paths` 重叠串行、3.3 是 DAG 排序，**都不会**让新 worktree 看到主区
  未提交内容；串行化只会让该冲突从“偶发”变“必然”。
- 建议（三选一，需 Muse/老大定）：① 每张卡收口后由操作员在主工作区提交，再派下一张（零代码）；
  ② harvest 成功后把补丁提交到 `harvest/<taskId>` 分支，后续 worktree 以该分支 `baseRef` 起；
  ③ follow-up worktree 从主工作区快照起（`git stash create`-类），代价是基线不干净。
  过渡期运行规则：链式卡片显式 `workspace_mode=shared` 或显式 cwd。

### E-3（中）内部 follow-up 复用前序 cwd，被判 `explicit`，既不隔离也不占写槽
- 位置：`src/messages.js:1360-1366`（`cwd: followupCwd`）→ `_allocateWorkspace` 首分支
  （`src/scheduler.js:275`）返回 `mode:'explicit', exclusive:false`。
- 场景：前序任务是旧共享任务（`cwd` = `workspace/`）时，它的 follow-up 会直接在共享目录里跑，
  两个这样的 follow-up 可并发写同一目录，而操作员并没有“显式退出隔离”。
- 建议：follow-up 传入的 cwd 若等于默认共享目录，归类为 `shared`+`exclusive`（真正由操作员
  指定的 cwd 才按 B2 处理）。非本提交引入，但默认开启后值得在 3.2 一并处理。

### E-4（中低）GUI 不认识新 token
- `blocker=workspace_merge` 与 `pending_reason=write_slot` 都落到“原样显示”：
  `gui/src/lib/labels.ts:47/67`、`gui/src/lib/task-queue.ts:20-37`。
- 影响：不崩（两处都显式设计了 fallback），但操作员看到英文 token，且不知道
  “worktree 已保留、需手工合并”。建议各补一条中文 label + 一句提示。

### E-5（低）证据文档 §2.4 条件表与代码优先级不符
- 代码里 `workspace_mode=shared`（`src/scheduler.js:280`）先于
  `taskWorktrees === false`（`:287`）判断，因此“全局关闭 worktree 时显式 SharedWrite 仍占独占槽”；
  表格里“`taskWorktrees=false` → 非独占”容易被读成相反结论。建议在表里写明判定优先级。

### E-6（低）`git apply --check` 的归因略过度
- 变异 M3 表明去掉预检后 6/6 仍绿，因为 `git apply` 本身原子、失败不写。预检保留无害且报错更
  可读，但文档“先 `--check` 避免部分写入”应改为“提前给出可读冲突原因”。

### E-7（低，运维）保留下来的 worktree 没有清理入口
- 失败保留 + stop_unverified 保留会让 `data/worktrees/<taskId>` 长期累积；`task_status`
  与日志能给出路径，但没有“列出/清理保留 worktree”的工具。建议后续卡加 `worktree list/prune`。

---

## 6. 范围外观察（不参与本卡判定）

- `npm run verify:upgrade`（**非**本卡门禁）在一次运行中失败于
  `stale epoch dispatch must be rejected`。失败代码路径是群聊 epoch 拒绝（`src/chats.js`，
  本提交未触碰，`git diff --name-only c55eba4 f81f8cf` 已核对），本评审未进一步归因，仅记录。
- 群结论卡的 `epoch_budget_exhausted` 情况我无法从本地仓库复核（需要引擎库），按 Muse 指示
  以 task_status / 本报告为准。

---

## 7. 结论与建议下一步

- **对 `f81f8cf` 的判定：PASS，0 blocker。** 卡面验收两条均达成，红线（`finish()` 先回收后
  清理）在代码与变异测试下成立，1.6 行为无回退，门禁无新增失败。
- **建议在 3.2 之前插一张 3.1.x 小卡**处理 E-1（重启恢复保留/回收 worktree）与 E-2（让顺序依赖
  看到前序结果：推进基线或明确“卡后提交”的运行规则）。这两条决定默认 ON 在本机多代理链式
  工作流里是否真的可用；其余 E-3…E-7 可随 3.2/前端批处理。
- 未 push、未重启引擎、未安装 app.asar、未改 `engine.env`/token；本次评审只新增本报告一个文件。