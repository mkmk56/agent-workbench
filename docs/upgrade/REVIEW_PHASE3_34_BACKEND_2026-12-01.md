# Phase 3.4 后端复核报告 — PlanDraft 校验与计划确认（提交 `f704137`）

> 卡面：群聊 seq 227（Muse → dsh），复核对象 = Claude 任务 `fa714494` /
> 提交 `f704137`（父 `6523228`），本地分支 `gui/group-chat-upgrade`，**未 push**。
> 实现证据：`docs/testing/PHASE3_34_PLAN_2026-12-01.md`；计划卡：
> `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` §3.4。
> 本报告的门禁数字与行为结论均为本机独立重跑/独立探针，未采用作者数字，也未复用
> 作者的新用例作为唯一证据。

## 0. 结论

**PASS**（0 blocker，4 条非阻塞 errata）。

PlanDraft 的 schema、纯校验、生命周期与确认语义按卡面实现；验收的两条硬条件
（**未校验的计划不落地**、**用户未确认不创建任务**）经独立攻击验证成立。
3.3.x 复核的 5 条折叠勘误（E-1..E-5）逐项落地并有回归；其中 E-1 的
“被拒不留 session 行”、E-2 的“取消排队/重启恢复也写目标时间线”两条，我按卡面要求
单独做了独立探针，不只依赖作者用例。

4 条 errata 都属**口径/可恢复性/继承行为**，不涉及本轮新增代码的正确性或安全边界，
不阻塞后续 GUI 确认卡任务。

## 1. 复核基线与范围

- 分支 `gui/group-chat-upgrade`，HEAD `f704137`，父 `6523228`。
- 提交范围 12 个文件，+2284/−26：`src/plans.js`（新增 856 行）、`src/store.js`、
  `src/scheduler.js`、`src/tools.js`、`src/server.js`、`test/phase3-4-plan.test.js`、
  3 个既有测试的断言/时序调整、2 份文档 + 1 份实现证据。
- `gui/`、`app.asar`、`engine.env`、token 文件**零改动**；无 GUI 确认卡代码。
- schema 从 v20 → **v21**（`plan_drafts`，增量 + 可逆）；既有表列未改。
- 复核期间未 push、未重启引擎、未安装 `app.asar`、未改 `engine.env`/token。
- 独立探针脚本放在工作区 `workspace/xr34-probe*.mjs`（不属于仓库提交内容）；
  临时库/仓库均在 `TEMP` 下创建并清理。

## 2. 门禁（独立重跑）

| 门禁 | 本机结果 |
|---|---|
| `node scripts/check-syntax.mjs` | `checked 67 JavaScript files; 0 failure(s)` |
| `node --test test/phase3-4-plan.test.js` | **18 / 18 pass** |
| 关联 5 套件：`phase3-1-worktree`、`phase3-1x-e1e2`、`phase3-2-write-range`、`phase3-3-dag`、`phase1-run-worktree` | **60 / 60 pass** |
| 全树 `npm test`（第 1 次） | **343 tests / 342 pass / 1 fail** |
| 全树 `npm test`（第 2 次，确认稳定性） | **343 tests / 342 pass / 1 fail** |
| Q-B 并行负载复跑（4 核满载 + 连续 5 次） | **5 / 5 pass** |

唯一失败两次都是同一个既有 P0-1 环境项：
`test/security-isolation.test.js:285`（断言 `.tmp-sandbox` 路径“不可读”，
实际可读；与本卡改动无关）。Q-B（`phase1-run-worktree.test.js` 的
`stop_unverified…`）在两次无并发全树中都通过，且在 4 个 CPU 满载进程下连续
5 次通过——E-5 的固定等待确实已换成条件轮询，不再是负载敏感用例。

基线 325/324/1 + 18 条新用例 = 343/342/1，与作者声明一致，**无新增失败**。

## 3. 逐项核对

### 3.1 PlanDraft schema 与校验（卡面 1）— PASS

证据文档 §2 的 schema 与 `src/plans.js` 的 `validateDraft()`（第 286-680 行）逐字段
对得上：顶层 `tasks`（1..50）/`name`/`description`/`chat_id`，task 的
`key`/`agent`/`prompt`/`description`/`write_paths`/`dependsOn`/`role`/`review_of`；
未知字段按 `plan_unknown_field` / `plan_unknown_task_field` 拒绝。

独立探针（A/B/C，直接构造 `Store`+`Scheduler`+`PlanService`，不复用作者用例）确认：

- 非对象（`null`/数组/字符串）、缺 `tasks`、空数组、**51 条任务**、缺
  `agent`/`prompt`（含全空白 prompt）、缺 `key`、重复 `key`、key 与既有 task id
  冲突、未知顶层/任务字段、非法 `role`、reviewer 缺 `review_of`、非 reviewer
  带 `review_of`、reviewer 声明 `write_paths`、自依赖、未知依赖、未知 review
  目标、`{}` 写范围，全部进入 `state=rejected` 且带预期结构化错误码。
- 依赖环（a→c→b→a）被 `plan_dependency_cycle` 点名，`cycle` 是 4 段闭合路径
  （首尾同名），不是只给一条边。
- 成员：未配置的 executor（`nobody`）→ `plan_member_not_executor`；
  有 `chat_id` 时未入群 → `plan_member_not_in_chat`；群不存在 →
  `plan_chat_not_found`；工具 `chat_id` 与 draft `chat_id` 不一致 →
  `plan_chat_mismatch`；入群后同一草稿变 validated。
- 写范围：两个任务同写 `src/a.js` 且无依赖 → `plan_write_range_conflict`，
  `tasks=['a','b']`、`overlapping_paths=['src/a.js']`；加 `dependsOn:['a']` 后
  validated；与既有 **PENDING** 任务重叠 → rejected；与运行中任务重叠只给
  `plan_write_range_running` warning（3.2 既有语义）。
- Reviewer：同计划内 `review_of` 合法且落地时隐含依赖；目标为既有
  **COMPLETED** 合法；目标为 PENDING/CANCELLED/FAILED 均
  `plan_review_of_not_completed`。

### 3.2 校验纯度（卡面 2）— PASS

- 代码走查：`validateDraft()` 只读 `store`/`scheduler`（`getTask`、`getChat`、
  `isChatParticipant`、`nonTerminalTasks`、`_rangeForWorkspace`、
  `_rangesOverlap`、`_dependencyIdsOf`），不写 task/Run/session/worktree；
  `submit()` 唯一的写是 `insertPlan` 自己的草稿行。
- 独立探针 A/C：探针 A 对每条 rejected 提交前后都对比 `tasks`/`runs`/`sessions`
  计数（完全不变）并检查 worktree 目录；探针 C 对写范围冲突做同样对比。探针 B 的
  环/reviewer/chat 拒绝场景没有新增 task。validated 未确认同样不分配。
- E-1 折叠：`ensureSession()` 现在位于 `src/scheduler.js:320`，即在
  `_validateDependencyGraph`（185）、分歧基线（212-227）、`_allocateWorkspace`
  + reviewer 只读模式拒绝（228-251）、`_validateWritePlan`（267-276）之后、
  `insertTask`（323）之前。代码路径与探针一致：
  - 写范围拒绝：session 计数不变、task 计数不变、失败任务刚建的 worktree 被移除
    （探针对比 reject 前后 worktree 目录）；
  - 分歧 harvest 拒绝：session 计数不变（真实临时 Git 仓库造两个 sibling
    harvest，再创建双依赖任务触发 `dependency_baseline_divergence`）；
  - shared 模式 reviewer 拒绝同样发生在 ensureSession 之前。

### 3.3 生命周期、确认与落地（卡面 3/4）— PASS

独立探针（D/part-2）：

- `validated` 不落地（tasks=0）；`rejected` 与 `draft`（`plan_update` 后）调用
  `plan_confirm` 都返回 `plan_not_validated` / 409，且不创建任务。
- **过期验证**：提交后直接篡改 `draft_json`（绕过 update，模拟库内变更），
  `plan_confirm` 返回 `plan_stale_validation`，状态退回 `draft`，tasks=0；
  重新 `plan_validate` 后可确认。
- **确认时重新校验环境**：validated 之后外部插入一个同范围的 PENDING 任务，
  `plan_confirm` 返回 `plan_invalid` 并把计划置 `rejected`（不会因为有
  `validated_hash` 就放行）——这条比“内容 hash”更强，我单独验证过。
- 确认记录 `confirmed_by` / `confirmed_at`（工具层 human token 记录为 `user`），
  落地后 `state=landed`、`landed_at` 有值、`landed_tasks` 是
  `[{key,task_id}]`；task 数与草稿**恰好相等**，无额外任务；`depends_on_json`
  映射到真实 task id；重复确认返回 `plan_already_confirmed`，tasks 数不变。
- 同计划的 reviewer 落地后 `review_json.review_of` 指向真实作者 id、依赖边正确，
  目标进入 `pending_review`。
- 带 `chat_id` 的计划落地后任务被 `chat_tasks` 关联到该群。
- 被拒计划可 `plan_update` + `plan_validate` 修复后确认（探针 D 与作者用例一致）。
- 工具权限：Muse 可提交/查询/校验，`plan_confirm` 403；executor token
  (`claude`) 的 `plan_submit`/`plan_status` 均 403；human 确认成功且
  `confirmed_by=user`。

**落地失败路径**（证据 §4.3，我用 monkeypatch 第 2 次 `createTask` 抛错实测）：
返回 `plan_landing_failed`/409，计划停在 `confirmed`，`landing_error` 记录原因，
已建任务被回滚为 `CANCELLED`，`landed_tasks` 保留可见映射——不静默声称成功。

### 3.4 折叠勘误 E-1..E-5（卡面 4）— PASS

| 项 | 独立核对 |
|---|---|
| **E-1** 被拒计划留 session | 见 §3.2；`ensureSession` 位置正确，写范围/分歧两条均无 session 行。作者选了“移动 ensureSession”的首选方案，证据 §5 说明了原因，合理。 |
| **E-2** 无 verdict reviewer 的目标时间线 | `_noteReviewerWithoutVerdict()`（`scheduler.js:717-734`）检查 `role=reviewer` 且无 verdict，写目标 id 的时间线；调用点覆盖 `finish()`（2464）、`cancel()` 排队分支（2651）、未启动分支（2710）、队列超时（1636）、重启恢复 `_finalizeFailedTask`（3496）。独立探针：排队中取消 → 目标日志含 `reviewer task <id> ended without a verdict` + `cancelled while queued`；未启动取消 → 含 `cancelled before dispatch`；重启 reconcile → 含 `recovered after …`，目标仍 `pending_review`。 |
| **E-3** 3.3 证据 §6 | `docs/testing/PHASE3_33_DAG_2026-12-01.md` §6 已新增“reviewer 只读只在 worktree 中可强制；shared/非 Git/`taskWorktrees=false`/显式 cwd 会被 `reviewer_requires_worktree`/409 拒绝”，并指向 §2.8。 |
| **E-4** `cancel()` 缩进 | `scheduler.js:2640` 的 `this._writeRangeHoldLogged.delete(taskId);` 与相邻行同缩进（diff 可见）。 |
| **E-5** Q-B 固定等待 | `test/phase1-run-worktree.test.js:26-34` 新增 `waitForCondition`，Q-B 改为轮询 `state === 'BLOCKED'`（374 行），不再有该处的 `wait(800)`。4 核满载 5/5 通过。 |

### 3.5 shared 模式 reviewer 拒绝（卡面 1）— PASS（含 1 条口径 errata）

- **计划路径**：`plan_submit` 返回 `state=rejected`，
  `validation.errors[].code=reviewer_requires_worktree`（探针 H）。
- **直接创建路径**：`scheduler.createTask({role:'reviewer'})` 在
  `taskWorktrees=false` 时抛 `reviewer_requires_worktree` / `status=409`，
  `details.workspace_mode='shared'`（探针 H）。
- 两条路径都可见地拒绝，且不落 task/session；计划路径的“409”只适用于直接
  `createTask`，见 errata E-1。

### 3.6 Schema v21（卡面 6）— PASS

- `src/store.js:1192` 迁移 21 `phase3-4-plan-drafts`：`CREATE TABLE IF NOT EXISTS
  plan_drafts` + `idx_plan_drafts_state`；inverse 为
  `DROP TABLE IF EXISTS plan_drafts;`（1193 行）。
- 基础 DDL 也以 `IF NOT EXISTS` 建同一张表（683/702 行），所以新库、老库重开
  都得到 v21，既有行不被重写。
- 独立探针 I：新建库 → 写一条 validated 草稿 → 关库重开，草稿状态保留；
  执行 inverse + 删除 schema_version 21 → 重开 → v21 自动重放、表重建、
  既有 COMPLETED 任务数据完好。
- 迁移只新增表/索引，没有 `ALTER` 既有表；`plan_drafts` 的列与证据 §6 一致。

### 3.7 明确不在本卡（卡面 8 / NOT IN THIS CARD）— 确认未做

- 无 GUI 确认卡、无中文 GUI 标签改动：`gui/` 零改动，提交文件清单可证。
- 3.1.x E-7 取消语义未改：`scheduler.js` 的 diff 只有 ensureSession 位置、
  `_noteReviewerWithoutVerdict` 调用/日志与缩进，没有取消状态机变化。
- 未 push、未重启引擎、未安装 `app.asar`、未改 `engine.env`/token（复核期间我也
  没有做这些动作）。

## 4. 攻击性尝试清单（“try to break it”）

| 尝试 | 结果 |
|---|---|
| 未 validated 的计划直接 confirm | `plan_not_validated`/409，0 任务 |
| 未 confirmed 的 validated 计划“自动落地” | 无任何自动确认路径（`grep` 确认只有 `plan_confirm` 调 `confirm()`），0 任务 |
| 确认前篡改 `draft_json` | `plan_stale_validation`，状态回 draft，0 任务 |
| 确认前环境变化（外部同范围 PENDING） | 重新校验失败 `plan_invalid`，计划 rejected，0 任务 |
| 重复 confirm | `plan_already_confirmed`，任务数不变 |
| executor token 提交/确认 | 403 forbidden，0 任务 |
| 计划 key 冒充既有 task id | `plan_key_shadows_task` 拒绝 |
| 被拒计划修后重提 | update → validate → confirm 成功，恰好草稿任务 |
| 部分落地失败 | 可见 `plan_landing_failed` + 回滚 + `landing_error`（见 E-2） |
| 大计划（51 条） | `plan_too_large` 拒绝，无分配 |
| 环/自依赖/未知依赖 | 分别被 `plan_dependency_cycle` / `plan_self_dependency` / `plan_unknown_dependency` 拒绝 |

## 5. 非阻塞 errata

### E-1（low，文档/API 口径）— shared-mode reviewer 的“409”只属于直接 createTask

卡面写“reviewer in shared mode is rejected (reviewer_requires_worktree/409)”，
但 PlanDraft 校验路径不会抛 409：`plan_submit`/`plan_validate` 返回 HTTP 200，
计划状态 `rejected`，错误在 `validation.errors[]` 里（`code=reviewer_requires_worktree`）。
409 + `details.workspace_mode` 是 `scheduler.createTask` 的形态。实现本身与证据 §2
（“Malformed 拒绝保存为 state=rejected”）一致，也不是缺陷；建议在证据 §4.1/卡面
把两个入口的返回形态写清楚，避免 GUI 前端把 `plan_submit` 的 rejected 当 409 处理。

### E-2（low，可恢复性）— 部分落地后计划停在 `confirmed`，没有 resume/retry

落地不是跨 worktree 事务。中途失败（例如 `createTask` 抛错、队列上限
`queue_full`、worktree 分配失败）时：已建任务尽力取消、`landing_error` 可见、
`landed_task_ids_json` 保留，但计划状态停在 `confirmed`；之后 `plan_confirm`
只会返回 `plan_already_confirmed`，没有“继续落地剩余任务/重试失败任务”的命令，
剩余任务只能手工创建。证据 §4.3/§9 已声明该边界，不是静默失败（因此不阻塞）；
建议后续卡提供 `plan_retry_landing`/操作手册，或在证据里明确“部分落地后的人工处理步骤”。

### E-3（low，继承行为）— 复审已有 COMPLETED 任务会清掉旧 verdict

3.4 允许 `review_of` 指向“已有 COMPLETED 任务”。我实测：给该任务预置
`review_json={verdict:'pass',comment:'ok'}`，再落地一个指向它的 reviewer 计划，
落地后该任务变成 `{verdict:null,comment:null,state:'pending_review',reviewer_task_id:…}`，
旧 verdict/comment 被覆盖，依赖方重新等待新 verdict。
这是 3.3 `createTask`/`_setReviewInfo` 的既有行为，不是 3.4 新代码；但 3.4 让
“复审既有完成任务”成为卡面正式支持的路径，建议至少在证据/§9 记录该语义
（或把旧 verdict 追加到目标时间线，便于审计）。

### E-4（trivial，防御性）— executor 集合为空时成员校验退化

`src/plans.js:402` 是 `executorNames.size > 0 && !executorNames.has(agent)`：
当 `scheduler.executors` 为空（只可能出现在测试注入的 scheduler）时，任意 `agent`
字符串都会通过计划校验；直到落地 `createTask` 的 `unknown agent` 才失败并落
`plan_landing_failed`（仍然是可见失败，不静默）。生产 `Scheduler` 默认 `EXECUTORS`
非空，所以不是现网问题；若要收紧，可改为“executor 集合为空即拒绝所有任务”或
“agent 必须属于已知 executor 名单”。

## 6. 证据/文档核对

- `docs/testing/PHASE3_34_PLAN_2026-12-01.md` 的 schema、状态机、错误码示例、
  §4 落地语义、§5 折叠表、§6 schema、§7 门禁均与代码/本机重跑一致；
  §8/§9 的“未做/已知边界”与实现一致。
- `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` 已追加 §3.4 卡（要求、实现要点、
  折叠勘误、验收、明确不做、约束），与提交内容对应。
- 3.3 证据 §6 的 E-3 补充已落地（见 §3.4）。

## 7. 复核结论

**PASS**。0 blocker；4 条非阻塞 errata（E-1 文档口径、E-2 部分落地可恢复性、
E-3 复审覆盖旧 verdict、E-4 空 executor 集合的防御性校验），均不阻塞 GUI 确认卡
与后续任务。所有门禁独立重跑通过，唯一失败是与本卡无关的既有 P0-1 环境项。

复核期间的本地操作：只读代码/跑测试/写本报告；未 push、未重启引擎、未安装
`app.asar`、未改 `engine.env`/token。