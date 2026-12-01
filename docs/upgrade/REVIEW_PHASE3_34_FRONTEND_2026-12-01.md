# Phase 3.4 前端复核报告 — 计划确认卡（提交 `54f771d`）

> 卡面：群聊 seq 231（Muse → Claude），复核对象 = dsh 任务 `d4664f27` /
> 提交 `54f771d`（父 `c10bd38`），本地分支 `gui/group-chat-upgrade`，**未 push**。
> 实现证据：`docs/testing/PHASE3_34_GUI_2026-12-01.md`；折叠勘误：
> `docs/testing/PHASE3_34_PLAN_2026-12-01.md` §9.1；后端复核：
> `docs/upgrade/REVIEW_PHASE3_34_BACKEND_2026-12-01.md`（PASS）。
> 截图：`docs/design/evidence/phase3-4-plan-card-2026-12-01/`。
> 本报告的门禁数字与行为结论均为本机独立重跑/独立探针；作者用例不作为唯一证据。

## 0. 结论

**PASS**（0 blocker，4 条非阻塞 errata，见 §4）。

卡面 1–4 的要求全部实现且经独立验证：PlanDraft 以真实组件渲染为确认卡；
只有 `validated`（且 `validation.ok !== false`）才出现用户专属的“确认并创建任务”；
所有失败路径都有中文文案、失败后重读 `plan_status` 并显示部分落地，不静默宣称成功；
`plan_list` 轮询 + `updated_at` 合并 + 请求序号保证陈旧响应不会把 `landed`/`rejected`
覆盖回 `validated`。4 条折叠勘误（3.4 E-1/E-2/E-3/E-4）与 3.1 E-4 逐项落地，
其中 E-4 通过独立变异测试确认新回归用例在旧代码上会失败。

4 条 errata 均为低风险：一条是切群时的请求作用域竞态（短暂显示上一群计划），
一条是提交的截图证据被裁切、未展示其声称的错误明细，一条是无法解析的“已成功”
响应会短暂留下自相矛盾的失败提示，一条是作者已声明的真实引擎端到端验证缺口
（可接受，需在有 GUI token 的机器补跑）。均不涉及任务创建正确性、权限边界或数据一致性。

## 1. 复核基线

- HEAD `54f771d`，父 `c10bd38`；提交范围 25 个文件，+2701/−5。
- 后端 schema **未变**（仍 v21）；本提交只改 GUI、`src/plans.js` 的 E-4 收紧、
  1 条后端回归和文档。
- `gui/` 之外未改引擎、`app.asar`、`engine.env`、token；复核期间同样未 push、
  未重启引擎、未安装 `app.asar`、未改 token。
- 复核中的临时产物只在系统临时目录；仓库内未留下探针脚本。

## 2. 门禁（独立重跑）

| 门禁 | 本机结果 |
|---|---|
| GUI typecheck（`tsc --noEmit` × renderer + electron） | **0 错** |
| 新增 `gui/test/phase3-4-plan-ui.test.ts` | **11 / 11 pass** |
| GUI `test:layout` | **16 / 16 pass** |
| GUI `test:chat` | **236 / 236 pass**（合计 **252 / 252**） |
| 后端 `node scripts/check-syntax.mjs` | `checked 67 JavaScript files; 0 failure(s)` |
| 后端 `node --test test/phase3-4-plan.test.js` | **19 / 19 pass**（含 E-4 回归） |
| 全树 `npm test` | **344 tests / 343 pass / 1 fail** |

唯一失败仍是既有 P0-1 环境项 `security-isolation.test.js:285`。本机复现其环境成因：
Bash 工具把 `TEMP`/`TMP` 指向仓库内 `.tmp-sandbox`，与 `process.env.TEMP` 的断言相等；
把 `TEMP`/`TMP` 覆盖为真实临时目录后，该断言通过、失败前移到第 292 行
（仓库根存在未跟踪的 `workbench.env`）。两者都是**环境项，不是代码回归**；
本卡改动未触及这些路径。基线 343/342/1 + E-4 回归 1 条 = 344/343/1，**无新增失败**。

**E-4 变异确认**：临时反向应用 `src/plans.js` 的 E-4 改动后，
`node --test --test-name-pattern "E-4" test/phase3-4-plan.test.js` 失败于
`actual='validated' / expected='rejected'`；恢复后 19/19 通过、工作树干净。

**视觉独立核对**：用 `vite` 起开发构建，headless Edge 以 1440×2200 打开
`#/preview/plan-card` 重新截图（未复用作者截图），可见真实 `PlanConfirmationCard`
渲染的已校验卡（任务清单、Reviewer、写范围、警告、确认按钮）与已拒绝卡
（`plan_write_range_conflict` 点名 api/ui + `src/tools.js` + dependsOn 提示；
`reviewer_requires_worktree` 点名 rc + shared；`plan_dependency_cycle` 给出
`api → ui → api`）。与 `plan-card.ts`、`PlanConfirmationCard.tsx` 的渲染逻辑一致。

## 3. 逐项核对

### 3.1 卡面内容（卡面 1）— PASS

- `ChatPage.tsx` 在 `WakeBanner` 之后挂载 `<ChatPlanBanner chatId={chatId} />`，
  `ChatPlanBanner` 对每个可见计划渲染 `PlanConfirmationCard`（`ChatPage.tsx:406`、
  `ChatPlanBanner.tsx:90-99`）。
- 卡面显示：标题（`name` 缺失时 `计划 #id8`）、状态徽标与一句话说明、
  `N 个任务 · M 个评审`、确认人/确认时间、任务清单（key、agent、作者/评审、
  `review_of`、description、4 行截断 prompt、write_paths chips、dependsOn）、
  落地映射 `key → task_id`（前 8 位，链接 `#/tasks/<task_id>`）。
- 五态文案与色调齐全：`draft/validated/rejected/confirmed/landed`
  （`plan-card.ts:21-85`）；`rejected` 显示结构化错误并解释“不能落地”，
  `confirmed + landing_error` 显示“已确认，但落地失败”，`landed` 才显示成功语义。

### 3.2 确认门禁与错误文案（卡面 2–3）— PASS

- `canConfirmPlan()` = `state === 'validated' && validation?.ok !== false`
  （`plan-card.ts:161-163`）；按钮只在此时渲染，并标注“Muse/执行器不能确认”
  （`PlanConfirmationCard.tsx:227-246`）。`draft/rejected/confirmed/landed` 均只显示
  阻止原因。
- 确认走 `plan_confirm`（human/master）。前端把 403、`plan_not_validated`、
  `plan_invalid`、`plan_stale_validation`、`plan_already_confirmed`、
  `plan_landing_failed`、`plan_not_found` 全部映射为中文标题+说明
  （`plan-card.ts:468-497`），实测引擎的 MCP 错误体是
  `{"error":...,"status":...,"message":...}` 的 JSON（`src/tools.js` 的
  `asProtocolError`），`parsePlanProtocolError` 能解析；解析失败也原文显示，不吞错。
- 失败分支先写 `confirmErrors`，再 `refreshPlan(planId)`
  （`ChatPlanBanner.tsx:42-56`）；成功分支才 `applyPlan`。因此“落地失败但部分任务
  已创建”会显示 `landed_tasks` + `landing_error` + 人工恢复提示（§9），
  不会出现“成功”文案。单元测试另外断言了失败分支在 `applyPlan` 之前。

### 3.3 刷新与防陈旧（卡面 4）— PASS（附 E-1 竞态）

- `useChatPlans` 每 4 秒 `plan_list`，`document.hidden` 时暂停；
  `visibilitychange` 回前台立即刷新（`plans.ts:157-182`）。确认后与失败后都
  `plan_status` 单条重读（`ChatPlanBanner.tsx:53-55`）。
- 合并规则：`mergePlanRows` 以服务端列表为成员权威、同一 `plan_id` 用
  `updated_at` 取新；同毫秒按状态安全顺序（`rejected` 2 > `validated` 1，
  `landed` 最大）（`plan-card.ts:39-47, 193-235`）。`refresh` 用请求序号丢弃旧响应
  （`plans.ts:126-131`）。测试覆盖“旧 validated 不得覆盖新 landed”“同时间戳
  rejected 优先”“列表成员收敛”“旧落地结果过滤”。本轮独立复核未发现陈旧响应
  可把 `landed/rejected` 覆盖回 `validated` 的路径。
- 但切群场景存在请求作用域竞态，见 §4 E-1。

### 3.4 折叠勘误 — PASS（逐项）

| 项 | 独立核对结果 |
|---|---|
| **3.4 E-1**（shared reviewer：plan 路径 200/rejected vs 409） | 文档口径与代码一致：`PlanService.validate()` 经 `_applyValidation` 返回 `state=rejected`（HTTP 200），`scheduler.createTask()` 对 reviewer + 非 worktree 抛 `status=409, code=reviewer_requires_worktree, details.workspace_mode`（`src/scheduler.js:240-252`）。UI 按 `state` 渲染拒绝，不按 409 异常处理。`PHASE3_34_PLAN §9.1` 的表述与代码一致。 |
| **3.4 E-2**（部分落地无 retry，仅文档） | 全仓 `grep plan_retry_landing` 无实现代码；§9.1 已写人工恢复步骤；卡片部分落地时提示“见计划证据 §9”。未越界实现 retry。 |
| **3.4 E-3**（复审 COMPLETED 任务清旧 verdict，仅文档） | `src/scheduler.js:383-389` 的 reviewer 创建路径以 `{state:'pending_review', verdict:null, comment:null}` 调 `_setReviewInfo`，后者把 patch 合并写回 `review_json`（`scheduler.js:701-706`），旧 verdict 确实被清除；§9.1 的表述与代码一致，未追加旧 verdict。 |
| **3.4 E-4**（空 executor 集合） | `src/plans.js:402-409` 在 `executorNames.size === 0` 时返回 `plan_no_executors`；新回归在旧代码上失败（见 §2 变异），恢复后 19/19。 |
| **3.1 E-4**（中文标签） | `blocker=workspace_merge` → `labels.ts:60-63`；`pending_reason=write_slot`、`write_overlap`、`waiting_on_dependency`、`dependency_failed` → `task-queue.ts:27-35`。`blockerLabel` 用于 TasksPage/TaskDetailPage，`queueReasonLabel` 用于队列行；未知值仍回退原 token。 |

### 3.5 API / schema / 依赖 — PASS

- `plan_submit/update/validate/confirm/status/list` 的请求与返回形状未改；
  GUI 只新增 `engine:plan-list/plan-status/plan-confirm` 三个 IPC。
- 未改 schema（仍 v21）；未新增运行时依赖（`gui/package.json` 只改 `test:chat`）。
- 预览路由 `#/preview/plan-card` 懒加载且不在导航/业务入口；生产构建中只是
  独立 chunk。

### 3.6 明确的验证缺口（作者 §7）— 可接受，须后续补跑

作者声明**没有**在真实引擎上做端到端确认（harness 无法读取 `safeStorage` 中的
human/master token，且约束禁止改 token/重启引擎）。该声明与实际情况一致，
不是隐瞒。IPC → `plan_confirm` 的接线由源码级断言覆盖，行为由后端 19/19 用例
覆盖；卡面由真实组件 + 引擎同形数据渲染并由本轮独立截图复核。因此**本卡可以 PASS**，
但应在有 GUI human/master token 的机器上补一次真实验证：点击确认 → 出现
`landed_tasks` 映射 → 刷新/重进页面后仍为 `landed`。这也是 §4 E-4 的后续项。

## 4. Errata（均非阻塞）

### E-1（low，正确性/UI）切群时 `useChatPlans` 的请求序号会碰撞，可能短暂显示上一群计划

- 位置：`gui/src/lib/plans.ts:112-140, 157-182`。
- 现象：每个 effect 开始时把 `requestSeq.current = 0`，随后 `refresh()` 自增为 1。
  若切换 `chatId` 时上一群的首个 `plan_list` 仍在飞行，它携带的 seq 也是 1；
  cleanup 只把 `alive.current` 置 false，随后新 effect 又置 true，因此旧响应会通过
  `seq === requestSeq.current` 检查，把**上一群**的列表 `mergePlanRows` 进新群的
  `plans`。`mergePlanRows` 以 incoming 为成员权威，旧响应甚至会暂时挤掉新群的计划，
  直到下一次 4 秒轮询。`refreshPlan`/`applyPlan` 也没有 chat 作用域，切群期间
  完成的确认/重读可把旧群计划 upsert 进新群列表。
- 影响：最多一个轮询周期内卡面显示错误的群计划；人类用户若在该窗口点击确认，
  会确认另一群的计划（有权限、非越权，但 UI 作用域错误）。不创建额外任务、
  不破坏数据。
- 建议：不要重置 `requestSeq`（或为每个 effect 建独立 generation/AbortController），
  并在 `refreshPlan`/`applyPlan` 中比较闭包捕获的 `chatId` 与当前 ref；
  可加一个 hook 级测试（切换 chat 后旧 promise 解析不得应用）。

### E-2（low，证据质量）提交的截图被裁切，未实际展示其声称的错误明细与确认按钮

- `1-validated.png` 在“校验警告”面板标题处截断，看不到确认按钮；
  `2-rejected.png` 只在底部露出“校验未通过，计划不能落地”面板标题，
  三条结构化错误一条都不可见。证据 §2/§7 声称截图覆盖了警告、确认按钮与
  三条错误，严格说截图本身没有证明这一点（代码与独立截图能证明）。
- 建议：用整页/更高视口或滚动后的截图替换这两张，或在证据表里明确每张图的
  滚动位置。非代码缺陷。

### E-3（low，UX 诚实性）无法解析的“确认其实已成功”响应会短暂留下自相矛盾的失败提示

- 位置：`gui/src/lib/plans.ts:74-91`、`ChatPlanBanner.tsx:42-56`。
- 现象：若 `plan_confirm` 已在引擎侧成功、但返回体无法归一化为 `PlanRecord`，
  `confirmPlanOnce` 返回 `ok:false`（文案“确认已提交，但引擎返回了无法识别的计划
  数据。”）。随后 `refreshPlan` 读到 `landed`，卡片显示成功状态，但
  `confirmErrors[planId]` 仍保留“确认失败：…”，直到用户再次操作或组件卸载。
  不会谎称失败导致重试，也不会谎称成功，但同一张卡同时呈现“已落地”和“确认失败”。
- 建议：`refreshPlan` 返回 `landed/confirmed` 且无 `landing_error` 时清掉该卡的
  `confirmError`，或在归一化失败分支直接重读并只显示重读结果。

### E-4（info，已声明的验证缺口）没有真实引擎端到端确认

- 作者 §7 已如实标注；本轮不尝试提取 token 或重启引擎，符合约束。
- 判定：对本卡可接受（后端确认语义已独立复核 PASS，GUI 由真实组件渲染并经
  独立截图核对）；但发布前应补一次真实 GUI 确认流程，并建议后续把
  `ChatPlanBanner` 的失败分支与 `useChatPlans` 的合并规则做成行为级测试
  （当前 11 条新用例是纯函数 + 源码字符串断言，不执行 React hook/IPC）。

## 5. 约束核对

- 只在本地分支 `gui/group-chat-upgrade` 提交本报告，**未 push**。
- 未重启引擎、未安装 `app.asar`、未改 `engine.env`/token。
- 未改实现代码；E-4 变异测试后已恢复 `src/plans.js`，工作树无残留改动。