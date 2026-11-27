# 交叉评审 — Phase 1 GUI 收尾：CANCELLING 状态补齐（Q-C）

> Date: 2026-11-27 · Reviewer: claude · Branch: `gui/group-chat-upgrade`
> Review target: `115fa91` (code) + `c785848` (evidence)
> Reviewed at HEAD: `c785848`（工作树干净，仅有与本次无关的未跟踪设计文档）
> Verdict: **PASS** — 0 blockers，5 条非阻断 errata

评审对象与范围：

- `115fa91` feat(gui): Phase 1 GUI - show CANCELLING task status (Q-C)，8 个 GUI 文件。
- `c785848` docs(testing): evidence for Phase 1 GUI CANCELLING status，测试文档 + 探针 + 2 个 JSON + 2 张截图。
- 评审方式：独立读源码与 `git show`，独立重跑 GUI typecheck / 测试 / renderer build；不采信 commit
  message 与证据文档里的数字，只把它们当作待核对清单。

---

## 1. 结论摘要

| # | 评审项 | 结论 | 关键证据 |
| --- | --- | --- | --- |
| 1 | `types.ts` 的 `EngineState` / `TaskStatus` 补齐，且各处消费一致 | **PASS** | `gui/src/types.ts:3-27`；所有 `Record<TaskStatus,…>` / `Record<EngineState,…>` 均已覆盖 |
| 2 | 列表、详情页头、inspector、HUD 在 CANCELLING 下不空白/不错标；HUD 显示「取消中」且活跃数正确；CANCELLING 仍为非终态 | **PASS** | 下列 §3 逐面核对 + 证据 JSON/截图 |
| 3 | 独立复跑 GUI typecheck 与测试 | **PASS** | typecheck exit 0；layout 16/16；chat 185/185（含 4 条新测试）；renderer build OK |
| 4 | 零后端改动、未 push、未重启引擎、未安装 asar、未改 engine.env/token | **PASS** | 下列 §5 的时间戳/远端/proc 核对 |

引擎侧 `CANCELLING` 的真实来源已核对：`src/state.js:53`（`ORCH_STATE.CANCELLING`）与
`src/state.js:79-80`（`deriveState` 在 `state` 或 `process_state` 为 CANCELLING 时返回
`CANCELLING`），与 GUI 联合类型里的字面量完全一致。改前 GUI 侧 `CANCELLING` 出现 0 次
（`git grep -c CANCELLING 068c06e -- gui/src` 无输出），`toTaskStatus()` 落到默认
`return 'running'`，缺陷描述属实。

---

## 2. 评审项 1 — 类型与消费一致性

**PASS。**

- `gui/src/types.ts:3-9`：`TaskStatus` 增加 `'cancelling'`。
- `gui/src/types.ts:11-27`：`EngineState` 增加 `'CANCELLING'`，注释明确它非终态、
  `CANCELLED` 只在进程退出后写入，与 `src/state.js` 语义一致。
- 所有对这两种联合类型做穷举的地方都同步了：
  - `gui/src/lib/labels.ts:13-21`（`STATUS_LABELS`）、`:30-43`（`ENGINE_STATE_LABELS`）、
    `:81-91`（`toTaskStatus`，CANCELLING 分支放在 CANCELLED 之前/之后都不影响，二者互斥）。
  - `gui/src/pages/TasksPage.tsx:42-49`、`gui/src/pages/TaskDetailPage.tsx:54-61`、
    `gui/src/components/TaskInspector.tsx:54-61` 的 `STATUS_TONE` 均为
    `Record<TaskStatus,…>`，缺键会 typecheck 失败；本轮 typecheck 0 错即证明完整。
- 终态判定 `gui/src/lib/labels.ts:72-74` 保持 CANCELLING 非终态；`gui/src/lib/engine.ts:318`
  依赖它继续轮询，直到引擎落 CANCELLED 或冻结，符合 Q-C 的「kill 确认后才置终态」。

未发现其他 GUI 状态镜像表遗漏 `cancelling`；`gui/src/lib/chat.ts`、`agent-status.ts` 里的
`AgentState` 是聊天成员状态（idle/working/…），不是任务 `EngineState`，不在本卡范围。

---

## 3. 评审项 2 — 四个界面面逐个核对

### 3.1 任务列表（`#/tasks`）

- 行状态：`displayStatus()`（`TasksPage.tsx:51-65`）对 CANCELLING 不命中 BLOCKED/STALE/WAITING
  特判，走 `STATUS_LABELS['cancelling'] = '取消中'`，色调用 `STATUS_TONE.cancelling = 'neutral'`
  （`:44`）。不再落到旧的 `'running'`。
- 筛选：`:145-157` 仅在 `counts.cancelling > 0` 时插入「取消中 N」段；`counts` 由
  `result[task.status]++` 通用累加（`:78-88`），不需要为 cancelling 特判。
- 副标题：`:181` 追加「· N 个取消中」。
- 历史筛选：`TERMINAL_STATUSES = ['success','failed','cancelled']`（`:36`），CANCELLING 不被
  算进历史，符合非终态语义。
- 证据复核：`docs/testing/evidence/phase1-gui-cancelling-tasks.json` 行单元格为
  `… CANCELLING | dsh | 取消中 | 01:10 …`，筛选段为
  `全部 3 | 运行中 1 | 取消中 1 | 历史 1 | 成功 0 | 失败 0 | 已取消 1`，与代码路径一致；
  截图 `phase1-gui-cancelling-01-tasks.png` 可见「取消中」中性徽标。

### 3.2 详情页头（`#/tasks/:id`）

- 徽标：`TaskDetailPage.tsx:56` 的 tone + `:280` 的 `STATUS_LABELS[taskStatus]` → 「取消中」。
- 副行：`:284` 的 `ENGINE_STATE_LABELS[task.state]` → `CANCELLING · 取消中`，不再 undefined。
- 取消动作：`:301-310` 在 `terminal || cancelling || actionBusy` 时禁用，tooltip 说明
  「取消请求已发出，正在等待进程退出确认」。`AppButton` 走 React Aria 的 `isDisabled`，
  渲染为 `aria-disabled="true"` 并在按压层 `preventDefault`（`@astryxdesign/core` Button），
  窗口期内不会二次发取消。
- 证据复核：detail JSON 头部 body 为 `取消中 / 执行器 dsh · 状态 CANCELLING · 取消中`，
  可见取消按钮 `aria-disabled: "true"`；截图 `…-02-detail.png` 一致。

### 3.3 Inspector（聊天内任务抽屉）

- `TaskInspector.tsx:322` 计算 `cancelling`，`:390-399` 的**原生** `<button disabled>` 在窗口期内
  禁用；`:56` tone、`:483` `STATUS_TEXT[toTaskStatus(task.state)]` → 「取消中」；`:375`
  `ENGINE_STATE_LABELS` 有键。该面未单独截图（dsh 在文档 §4.4 已声明），但走同一组纯函数，
  `Record` 完整性由 typecheck 保证，可接受。

### 3.4 HUD

- `gui/src/lib/hud.ts:61` 将 `CANCELLING` 加入 `ACTIVE_STATES` → 仍算活跃、仍占槽位。
- `:167-176`：执行器槽在无 WAITING/ERROR 时命中 CANCELLING 分支，`statusText = '取消中'`，
  detail 为「…取消请求已发出，等待进程退出确认」。
- `:245-256`：Muse 槽全部活跃都在取消中 → 「取消中」，混合时显示
  「N 个任务进行中（其中 M 个取消中）」。
- 证据复核：tasks JSON 的三个槽位 `aria` 为
  `Muse，干活中，2 个活跃任务` / `Claude，干活中，1 个活跃任务` / `dsh，取消中，1 个活跃任务`。
  dsh 的 CANCELLING 任务计入 1 个活跃，Muse 的 2 = CANCELLING + WORKING，计数自洽。
- CANCELLING 没有被算进 `ERROR_ACTIVE_STATES`，槽位保持 working 视觉、文案为取消中，符合
  「仍在等 kill 确认」的语义。

### 3.5 非终态

`isTerminalEngineState('CANCELLING') === false`（`labels.ts:72-74`），新测试
`task-status.test.ts:56` 亦有断言；详情页轮询不会在窗口期提前停止。**PASS。**

---

## 4. 评审项 3 — 独立复跑

在同一工作树、HEAD `c785848` 上独立执行（未使用 dsh 的日志）：

| 命令 | 结果 |
| --- | --- |
| `cd gui && npm run typecheck` | exit 0（两个 tsconfig 均无错） |
| `npm run test:layout` | tests 16 / pass 16 / fail 0 |
| `npm test`（chat 套件） | tests 185 / pass 185 / fail 0（含 `test/task-status.test.ts` 4 条） |
| 单独跑 `test/task-status.test.ts` | tests 4 / pass 4 |
| `npm run build:renderer` | ✓ built in 13.72s，`dist/assets/index-DGLyWVyr.js` 1,534.21 kB |

dsh 文档里的数字（0 错 / 16/16 / 185/185）与独立结果一致。构建产物 hash
`index-DGLyWVyr.js` 与证据文档 §3.3 记录的 hash 相同，说明截图/JSON 对应的就是本次评审的
源码构建。

---

## 5. 评审项 4 — 约束核对

| 约束 | 核对方法 | 结果 |
| --- | --- | --- |
| 零后端改动 | `git show --name-only 115fa91 c785848` | 仅 `gui/**`（8）+ `docs/**`（6），`src/**`、后端 `test/**` 均无 |
| 未 push | `git branch -r --contains 115fa91` | 空；`origin/gui/group-chat-upgrade` 仍停在 `452fb93` |
| 未重启引擎 | `Get-CimInstance Win32_Process` 查 `src\server.js` | PID 17884 创建于 2026-11-25 04:05，早于 115fa91（11-27 20:52）与 c785848（21:01） |
| 未安装 asar | `gui/release/win-unpacked/resources/app.asar` mtime | 2026-11-22 20:27，早于本卡 |
| 未改 engine.env/token | `workbench.env`（token 来源）mtime；仓内无 `engine.env` | 2026-11-18 02:16，未变 |

---

## 6. 非阻断 errata（按影响排序）

### E-1 详情页「结论流」在 CANCELLING 窗口期仍显示「任务正在执行」

- 位置：`gui/src/components/ConversationPanel.tsx:335` 的终态集合只含
  COMPLETED/FAILED/CANCELLED，CANCELLING 走 `:366-380` 的 else 分支：
  `title: '任务正在执行'` + `<div className="conv-progress">` 活动条。
- 证据：`docs/testing/evidence/phase1-gui-cancelling-detail.json` 的 body 里就能看到
  「任务正在执行」，截图 02 同样可见。
- 判定：**非阻断**。它不是 Muse 点名的四个面（列表/页头/inspector/HUD），也没有空白或错误
  徽标；进程在 kill 确认前确实还活着。但「正在执行 + 进度条」会让用户以为任务在正常推进。
- 建议：单开小卡，在 `ConversationPanel` 增加 CANCELLING 分支（「取消中 · 等待进程退出确认」，
  去掉进度动画）。同一函数已经拿到 `task.state`，改动很小。

### E-2 跨层耦合：后端 `AGENT_STATUS` 没有 CANCELLING，HUD 的取消中文案是「碰巧」生效

- 位置：`src/agent-status.js:19-29` 的 `AGENT_STATUS` 不含 CANCELLING；`:61`
  因此返回 `status: 'idle'`（`state: 'CANCELLING'`）。
- 影响：GUI 的 `normalizeChatAgentState` 优先读 `status`（`gui/src/lib/chat.ts:598-607`），
  HUD 得到 presence=`idle`，才继续落到任务列表的 CANCELLING 分支（`hud.ts:167`）。
  如果后端以后把 CANCELLING 映射成 `working`（更符合「进程还在」的事实），HUD 会显示
  「干活中」，本条修复即失效。
- 判定：**非阻断**，且后端不在 dsh 本卡范围（dsh 被要求只动 GUI）。但这是 Q-C 整体 UX 的
  真实缺口，建议由后端卡补 `AGENT_STATUS.CANCELLING`（或明确保留 idle 并加测试），同时在
  GUI 侧加一条「任务列表 CANCELLING 优先于 live working」的规则/测试，避免两层以后打架。

### E-3 「取消中」筛选段在计数归零时消失，但筛选状态仍停在 cancelling

- 位置：`gui/src/pages/TasksPage.tsx:150-152`（仅 `counts.cancelling` 为真才插入段）。
- 场景：用户选中「取消中」→ 任务落 CANCELLED → `counts.cancelling` 变 0 → 段消失，`filter`
  仍是 `'cancelling'`，页面显示空列表且分段控件没有可见选中项。
- 判定：**非阻断**的瞬时 UX 边界；建议保留该段当 `filter === 'cancelling'`，或在计数归零时
  自动把 filter 重置为 `all`。

### E-4 文档/证据的小误差

- `docs/testing/PHASE1_GUI_CANCELLING_2026-11-27.md` §1 写「改前 `EngineState` 第 5–16 行」；
  实际 `068c06e:gui/src/types.ts` 的联合类型是 5–14 行（16 行已是 `LogStream`）。不影响结论。
- `phase1-gui-cancelling-tasks.json` 的 `blankStatusCells: 3` 统计的是 `td/.badge` 里
  `innerText === ''` 的元素，实际是 3 个空的「操作」列单元格（同文件的 `emptyTds` 已列出），
  不是状态列空白。指标名有误导性，建议改名或只统计状态列。

### E-5 新测试的 `ENGINE_STATES` 是手工镜像，拦不住未来新增状态

- 位置：`gui/test/task-status.test.ts:24-35`。
- 说明：如果以后往 `EngineState` 加成员但忘了同步这个数组，测试不会失败；能兜住标签缺失的
  是 `ENGINE_STATE_LABELS` 的 `Record<EngineState,string>`（typecheck）。`toTaskStatus` 目前
  没有穷举保护。
- 判定：**非阻断**，与 dsh 在文档 §4.6 自述的「两边靠人肉对齐」一致。建议后续用
  `satisfies Record<EngineState, true>` 或穷举 switch 让编译器兜底。

---

## 7. 本次评审未覆盖 / 明确不做

1. **未重跑 CDP 探针。** 它需要 `vite preview` + 带 `--remote-debugging-port` 的浏览器，
   属于额外运行时环境。改为：审阅探针源码（`docs/testing/scripts/can-status-probe.mjs`，
   真实 bundle + mock IPC，非伪造 DOM）、核对 JSON 与截图、并独立重建 renderer 得到同一
   hash（`index-DGLyWVyr.js`），确认证据与源码对应。结论不变。
2. **未跑真实引擎的 CANCELLING → CANCELLED 集成链路。** 属 Q-C 后端卡的范围，GUI 本卡用
   mock 数据验收是恰当的。
3. **Inspector 未单独截图。** 与详情页共用 `isCancellingEngineState()` / `STATUS_LABELS`
   / `Record<TaskStatus,…>`，由 typecheck 与同源实现覆盖；dsh 已在文档 §4.4 披露。

---

## 8. 结论

`115fa91` + `c785848` **PASS**。四个点名界面面（列表、详情页头、inspector、HUD）在
CANCELLING 下均不再空白/错标；CANCELLING 保持非终态；GUI typecheck 0 错、16/16 + 185/185
全过、renderer build OK 均独立复现；零后端改动、未 push、未重启引擎、未安装 asar、
engine.env/token 未变。

5 条 errata 均非阻断：E-1（结论流文案）与 E-3（筛选段边界）建议单开 GUI 小卡；E-2 是跨层
耦合，建议后端补 `AGENT_STATUS.CANCELLING` 并加一条 GUI 优先级测试；E-4/E-5 为文档与测试
健壮性改进。
---

## 9. 追加：交付轮独立复验（HEAD `f634960`）

> Date: 2026-11-28 · 复验时 HEAD: `f634960`（在 `c785848` 之上仅 `ba99b0f`/`f634960` 两条
> review 文档提交；`115fa91` 的 8 个 GUI 文件与 `c785848` 的证据包逐字节未变）

需求方的验收数字全部在本轮独立重跑，未采信上轮结果：

| 检查 | 本轮结果 |
| --- | --- |
| `cd gui && npm run typecheck` | exit 0（`tsconfig.json` + `tsconfig.electron.json` 均无错） |
| `npm run test:layout` | tests 16 / pass 16 / fail 0 |
| `npm run test:chat`（`npm test` 的 chat 段） | tests 185 / pass 185 / fail 0 |
| `git show --name-only 115fa91` | 8 个文件全部在 `gui/**`；无 `src/**`、后端 `test/**` |
| `git branch -r --contains 115fa91` | 空（未 push） |
| 引擎进程 | PID 17884，创建于 2026-11-25 04:05，早于 115fa91（11-27 20:52）与 c785848（21:01），未重启 |
| `gui/release/win-unpacked/resources/app.asar` | mtime 2026-11-22 20:27，未安装 |
| `workbench.env` | mtime 2026-11-18 02:16，未改 |

源码复核仍成立：`labels.ts:72-78` 的 `isTerminalEngineState('CANCELLING') === false`、
`isCancellingEngineState` 只认 CANCELLING；`hud.ts:61/167/249` 的活跃计数与「取消中」文案；
证据 JSON 中 `dsh，取消中，1 个活跃任务` 与筛选段「取消中 1」均与代码路径一致。3 条主要
errata 亦现场复核：E-1 在 `ConversationPanel.tsx:335` 的终态集合确实不含 CANCELLING、`:370`
仍写「任务正在执行」；E-2 在 `src/agent-status.js` 的 `AGENT_STATUS` 确实缺 CANCELLING
（落到 `status:'idle'`）；E-3 的分段确为条件插入。

**结论不变：PASS，0 blockers，5 条非阻断 errata。**
