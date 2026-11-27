# Phase 1 P0 交叉评审（dsh 复审 Claude 提交 541c4d8）

> 评审对象：`541c4d8` fix(scheduler): Phase 1 P0 — slot leak, empty-result success, cancel convergence
> 评审基线：`gui/group-chat-upgrade`，基线 `8d6a69c`；评审时 HEAD `2e1e02d`（541c4d8 之后另有 `6d8c789` 文档与 `2e1e02d` 同修复加固提交，见 §7）
> 评审日期：2026-11-27 · 评审人：dsh · 派发：Muse 群聊 seq 158（task `f228f789`）；Muse 重新派发同一评审对象（task `71569679`），本轮补做独立探针与反向验证，见 §14
> 性质：**只读评审 + 源码逐行核对 + 测试复现 + 三个独立探针**。未改产品代码、未安装、未重启引擎、未 push、未触碰生产库。
> 结论分级：**[源码验证]** / **[实测]** / **[文档确认]** / **[推测]**（推测均显式标注）。

---

## 0. 总 verdict

**PASS（5 条 errata，0 条阻断）。**

| 评审项 | verdict | 关键证据 |
|---|---|---|
| 1.1 R1 并发槽泄漏 | **PASS**（E1 文档口径） | `_launch` 入 guard，`_failLaunch`/`_abandonLaunchSlot` 双保险；探针：4 次失败后第 5 个仍调度；全部 store 调用抛错时槽位仍回收 **[实测]** |
| 1.2 R2 空结果判成功（Q1=B） | **PASS**（E2：dsh 侧为残留，已披露） | exit 0 不再等于 COMPLETED；需 result + 非空 summary；origin 标失败、不自动回复 **[源码验证+实测]** |
| 1.3 R3 队列取消 | **PASS** | 队列取消补 `error_kind=cancelled` 投递失败 + `onTaskFinished`；origin `failed` **[源码验证+实测]** |
| 1.3 R4 取消收敛（Q2=C） | **PASS**（E3/E4/E5 三处低危） | `CANCELLING` 返回、kill 确认后才终态；`terminateTree` 校验退出码/重试/PID 身份；未确认→`BLOCKED/stop_unverified` 且保留槽位 **[源码验证+实测]** |
| 回归（typecheck / npm test） | **PASS** | typecheck 60 文件 0 错；`npm test` 173/172/1，唯一失败是既有 P0-1 环境项 **[实测]** |
| 文档（`docs/testing/PHASE1_P0_FIXES_2026-11-27.md`） | **PASS**（E1/E5 措辞） | 缺陷、修法、验收与代码一致；dsh 残留主动披露 |

---

## 1. 方法与边界

1. 打开 `541c4d8` 完整 diff，并逐行核对当前工作树（HEAD `2e1e02d`）对应实现；行号均按 HEAD 标注。
2. 复跑后端回归：`npm run typecheck`、`npm test`、`node --test test/phase1-p0.test.js`。
3. 构造 3 个独立探针（不进入产品代码，临时目录内运行，跑完删除）：
   - R1：`_launch` 第一条语句 `updateTask` 抛错 ×4，再恢复；
   - R1：**所有** store 调用抛错时直接 `launch()`；
   - R3/R4：真实 `MessageService` 下，运行中取消后 origin 消息与 `chat_deliveries` 的状态。
4. 未覆盖：真实 `claude`/`dsh` CLI 经 cross-spawn `.cmd` shim 的完整杀进程链、真实挂死子进程、并发压测、GUI（本次未改 GUI，见 §2）。

---

## 2. 回归基线（本机实测）

| 命令 | 结果 | 与基线对比 |
|---|---|---|
| `npm run typecheck` | `checked 60 JavaScript files; 0 failure(s)`，exit 0 | 一致，0 错 |
| `npm test` | `tests 173 / pass 172 / fail 1`，exit 1 | 基线 164/163/1，+9 用例、+9 pass，失败数不变 |
| 唯一失败 | `test/security-isolation.test.js:180` 用例（断言在 `:285`）：`TEMP === .tmp-sandbox` | 与审计记录的既有 P0-1 环境项同一条 |
| `node --test test/phase1-p0.test.js` | **9/9 pass**（7.19s） | 与提交自述一致 |

**P0-1 失败的环境性证明 [实测]**：本 shell `TEMP=TMP=C:\Claude\agent-workbench\.tmp-sandbox`（与用例断言值相同），故 `:285` 必然失败。该测试文件在 `8d6a69c..541c4d8` 间**未改动**（`git diff` 为空），`src/config.js` 亦未改，因此不是本次提交引入的回归。

**GUI 未重跑的理由**：`git diff 8d6a69c 541c4d8 -- gui gui/electron package.json package-lock.json` **为空**，本次提交不含任何前端/依赖改动，按卡片"GUI 不动就不用重跑"执行；GUI 侧的文案影响见 E5（源码阅读，未运行）。

---

## 3. R1 并发槽泄漏 — PASS

**代码路径 [源码验证]**

- `launch()` 只负责建 entry、`running.set`，随后把原函数体整体交给 `_launch()` 并包 `try/catch`：`src/scheduler.js:191-214`。
- `_launch()` 的第一条语句就是 `store.updateTask(STARTING)`（`:219-225`），此前的可抛错窗口（旧 `:202/:208/:267/:269`）全部进入 guard。
- 失败路径：`_failLaunch()`（`:350-366`）→ `appendLog` + `entry.cancel?.()` + `finish(entry, {error}, FAILED)`（`finish` 在 `:397` 先 `running.delete`）→ 失败时兜底 `_abandonLaunchSlot()`（`:368-390`）清 timer、删 entry、尽量写 FAILED。
- `pump()` 每个任务单独 `try/catch`（`:180-184`），一个坏任务不再中断循环。

**探针 [实测]**

1. `updateTask(STARTING)` 抛错 ×4（其余 store 正常）：`states: FAILED,FAILED,FAILED,FAILED,WORKING`、`running slots: 1`、第 5 个任务确实在跑；日志尾部 `launch failed: … / finished state=FAILED`。
2. **所有** store 调用抛出（`updateTask`/`appendLog`/`getTask` 全炸）后直接 `launch()`：`running slots after dead-store launch: 0`；恢复 store 后下一个任务 `WORKING`、`running slots: 1`。即提交信息里"store 是故障组件时也释放槽位"**成立**。

**Errata**

- **E1（低，文档口径）**：卡片要求"构造 try 前抛错的探针"，但新实现里 `launch()` 在 `try` 之前只剩 entry 字面量与 `running.set`（不可能抛错），探针实际触发的是 `try` 内第一条 store 写（`:226` 的 `starting` 日志 / 本轮用 `:220` 的 `updateTask`）。**缺陷窗口已被完全覆盖**，只是测试注释与文档里的"pre-`try`"说法不精确，建议改成"执行器启动前的 store 写"。

---

## 4. R2 空结果判成功（Q1=B） — PASS（含已披露残留）

**代码路径 [源码验证]**

- 成功分支不再接受裸 exit 0：`src/scheduler.js:420-437`，必须 `entry.result` 存在且 `text.trim()` 非空，否则 `FAILED` + `process_state=exited_failure` + `blocker=no_result`（`src/state.js:30`）。
- `summary` 仍取 `entry.result?.text?.trim() || null`（`:444`），空结果不会写入 `session` 的 assistant 消息（`:456` 有 `if (summary)`）。
- 消息层：`messages.onTaskFinished` → `_routeFinishedTask` 在 `task.state !== 'COMPLETED'` 时把 origin 标 `failed` 并直接返回，**不发自动回复**：`src/messages.js:1560-1564`。
- Claude 侧确实只在 stream-json `type === 'result'` 时 `setResult`：`src/executors/claude.js:135-143`。

**验证 [实测]**：`test/phase1-p0.test.js:92-143`（无 result → FAILED/no_result、无自动回复、origin failed）、`:145-174`（纯空白 summary）、`:176-205`（非空 result 仍 COMPLETED）全部通过；重跑 9/9。

**Errata**

- **E2（中，功能残留，已披露，不阻断）**：提交信息/文档"执行器必须返回**显式 result 事件**"对 dsh 不严格成立。dsh 没有结构化结束标记，`onExit` 无条件 `setResult({ isError: code!==0, text: out.trim() })`（`src/executors/dsh.js:160-189`）。因此 dsh 的判定实际是"exit 0 + 非空 stdout"：打印进度/噪声但没有最终结论仍会 `COMPLETED`。空输出（本卡的验收点）已正确判失败。该残留已在 `docs/testing/PHASE1_P0_FIXES_2026-11-27.md:71-75` 主动披露，并已排入升级计划 **1.5（dsh 结构化结果）**，故不阻断 Phase 1 P0。

---

## 5. R3 队列取消 — PASS

**代码路径 [源码验证]**

- 队列分支 `src/scheduler.js:543-565`：先 `updateTask(CANCELLED)`，再 `_failTaskDeliveries()`（`:599-613`，跳过 `visible` 行，写 `status=failed`、`error_kind=cancelled`、`next_attempt_at=null`），再 `_notifyTaskFinished()`（`:669-675`，内部 try/catch）。
- `store.updateDelivery` 的白名单包含 `error_kind`（`src/store.js:1570-1574`），调用合法。
- origin 消息由 `messages.js:1560-1563` 标 `failed`；无入口任务的分支（`:587-594`）同样走这两个调用。

**验证 [实测]**：`test/phase1-p0.test.js:210-255` 通过（delivery `failed`/`cancelled`、origin `failed`、日志 `cancelled while queued`）。

**语义观测（非缺陷，供确认）**：运行中取消成功后，`chat_deliveries` 仍为 `delivered`、origin 为 `failed`（我的探针 A 实测）。这与语义一致——agent 确实收到并开始执行了消息，投递状态表示"是否送达"，结果状态由 origin 承担；队列取消才是"从未送达"。故不记为 errata。

---

## 6. R4 取消收敛（Q2=C） — PASS

**代码路径 [源码验证]**

- 运行中取消返回 `{status:'CANCELLING'}`，不再立刻写终态：`src/scheduler.js:567-585`（含 `2e1e02d` 的 `.catch` 加固）。
- `_confirmCancel()`（`:618-644`）：await 执行器 kill 结果 → `ok` 才 `finish(CANCELLED)`；失败记 `cancel kill attempt N failed`、500ms 后重试一次；两次失败 → `_markStopUnverified()`（`:650-667`）：`BLOCKED` + `blocker=stop_unverified`（`src/state.js:33`），清 timer，**保留 running entry 与槽位**；后续 `task_cancel` 会再进 `_confirmCancel` 重试。
- `terminateTree()`（`src/executors/process.js:209-236`）：`isAlive` 先排除已退出 PID（`:213`）→ `tasklist` 取真实 image 做身份校验（`:218-224`，不匹配**拒绝 kill**并返回原因）→ 校验 `taskkill` 退出码（`:177-181`，`128`/not found 视为已退出）→ 失败再强杀一次（`:227-232`，`attempts` 回报）。`killTree()` 保留为兼容 wrapper（`:240-244`）。
- 执行器侧取消钩子改为带 image 白名单与 `isAlive`：`src/executors/claude.js:155-159`、`src/executors/dsh.js:194-198`。
- 失败可见性：日志两次尝试 + `stop unverified`；`statusPayload.blocker`（`src/scheduler.js:705`）；GUI 任务详情对 `blocker != null` 显示警告条（`gui/src/pages/TaskDetailPage.tsx:319-329`），HUD 把 `BLOCKED/STALE` 计入错误活跃态（`gui/src/lib/hud.ts:57-60`）。

**验证 [实测]**

- `test/phase1-p0.test.js:260-292`：返回 `CANCELLING`、确认前非终态、确认后 `CANCELLED` 且槽位释放。
- `:294-340`：两次失败 → `BLOCKED/stop_unverified`、`running` 仍持有、日志齐全；后续重试成功转 `CANCELLED` 并释放。
- `:342-370`：真实 spawn 的 node 子进程——image 不匹配时**不杀**（`exitCode === null`），匹配时 kill 成功并确认进程消失。
- `:372-376`：不存在的 PID 视为 `already-exited`。
- 我的探针 B：冻结后 `running.has(taskId)=true`、`blocker=stop_unverified`，与设计一致。

**Errata**

- **E3（低，展示层）**：冻结的 `stop_unverified` 行在 DB 里是 `BLOCKED`，但 `statusPayload()` 用 `deriveState()`（`src/state.js:65-87`），`turn_state=BLOCKED` 且超过 `staleAfterMs`（生产默认 10 分钟，`src/config.js:154`）后返回 **`STALE`**；`_markStopUnverified` 又清掉了 heartbeat/timeout（`scheduler.js:653-654`），`last_activity_at` 不会再刷新，所以**必然**漂移。`blocker=stop_unverified` 仍保留并在详情页展示，GUI 也把 `STALE` 归入错误态，故只是文案口径问题，建议后续把 `stop_unverified` 从 stale 判定中排除。
- **E4（低，窄窗口）**：任务超时分支（`scheduler.js:327-333`）在 `entry.cancelled=true` 后直接 `finish(..., FAILED, 'tooling')` 并释放槽位，kill 仍是 fire-and-forget 不校验结果；而 `finish()` 里 `forcedState === FAILED`（`:407-410`）先于 `wasCancelled`（`:411-414`）。若 30 分钟超时恰好落在取消确认的 ~1s 循环内，会出现"任务 FAILED、进程可能仍活"的旧类问题。窗口极窄（`_markStopUnverified` 会清掉超时 timer），不阻断，建议后续把超时也接到 `_confirmCancel`。
- **E5（低，文案）**：GUI 取消确认文案仍写"任务会被标记为 CANCELLED"（`gui/src/pages/TaskDetailPage.tsx:573`、`gui/src/components/TaskInspector.tsx:422`），Q2=C 后也可能停在 `BLOCKED/stop_unverified`。本卡不改 GUI，记录待前端任务一并修正。

---

## 7. 待审提交之外的 HEAD 增量

- `2e1e02d`（同一修复的加固）：给 `_confirmCancel()` 的 fire-and-forget 调用加 `.catch`（`scheduler.js:574-583`），store 在记录/校验阶段抛错时转 `_markStopUnverified()`，避免 unhandled rejection 打挂引擎。**复核 PASS**：`_markStopUnverified` 自身对 store 有 try/catch，不会二次抛出；重跑 `test/phase1-p0.test.js` 9/9 不受影响。
- `6d8c789`：仅 `docs/upgrade/UPGRADE_PLAN_2026-11-27.md`（18 条决策定稿），无产品代码。

---

## 8. Errata 汇总

| # | 级别 | 位置 | 内容 | 阻断 |
|---|---|---|---|---|
| E1 | 低 | `test/phase1-p0.test.js:56-66`；`docs/testing/…:34-38` | "pre-`try` 抛错"措辞不精确，探针实际触发 `try` 内首个 store 写；缺陷窗口已覆盖 | 否 |
| E2 | 中 | `src/executors/dsh.js:160-189` | dsh 无显式 result 事件，仍是"exit 0 + 非空 stdout"；已在文档披露并排入计划 1.5 | 否 |
| E3 | 低 | `src/state.js:73-75`；`scheduler.js:650-667` | `stop_unverified` 10 分钟后派生为 `STALE`；blocker 仍可见 | 否 |
| E4 | 低 | `scheduler.js:327-333` vs `:618-644` | 超时落在取消确认窗口内会以 FAILED 释放槽位、kill 未确认 | 否 |
| E5 | 低 | `gui/src/pages/TaskDetailPage.tsx:573`、`gui/src/components/TaskInspector.tsx:422` | 取消文案未覆盖 `BLOCKED/stop_unverified` | 否 |

---

## 9. 待 Muse / 老大确认（不自行决定）

- **Q-A**：dsh 结构化结果（计划 1.5）是否作为 Phase 1 收口的**前置条件**？当前 R2 对 dsh 只保证"空输出不再假成功"，进度噪声仍可能被判完成。建议：不阻断 1.1–1.3，但在 1.5 落地前不要把 dsh 的 COMPLETED 当强结论。
- **Q-B**：`stop_unverified` 冻结时，origin 消息保持 `stored`（我的探针 B 实测）、不写失败标记，只有后续 kill 成功/子进程自行退出才转 `failed`/`answered`。这是"保留重试可能"的设计取舍，请确认是否要在冻结瞬间就给用户一个"结论未送达"的显式标记。
- **Q-C**：`CANCELLING` 目前只是 API 返回值，任务行仍是 `WORKING`（`docs/testing/…:144-147` 已说明）。是否需要持久化 `CANCELLING` 状态并在 GUI/看板展示？
- **Q-D（本轮新增，来自 O3）**：`stop_unverified` 冻结**保留槽位**，在 `maxParallel=1`（默认配置）下会占满唯一槽位，`pump()` 一旦 `limits.total >= maxParallel` 就 break，队列中其他任务全部停摆，直到旧子进程自行退出或人工重试取消成功。这是 Q2=C 的必然代价（防止第二个进程跑在可能还活着的进程旁边），但需要你确认是否接受"一个未确认停止会拖住整个队列"；若不接受，备选是提高默认并发、或给冻结任务单独计槽。

---

## 10. 未验证项与推测边界

- **未验证 [推测]**：`expectedImages` 白名单在真实 cross-spawn `.cmd` shim 链上的匹配（`cmd`/`node`/解析命令）只做了源码阅读，没有对真实 `claude`/`dsh` 进程执行 kill 的端到端验证；测试用的是裸 `node.exe` 子进程。
- **未验证**：真实"挂死且 taskkill 被拒"的子进程（如权限/会话隔离导致）没有实跑，冻结/重试语义用 fake executor 验证。
- **未验证**：[推测] `taskkill` 退出码 128 表示"进程不存在"基于 Windows 常见行为与代码注释，未在本机构造复现。
- **未验证**：4 并发槽打满 + 长跑压测属于计划 7.4，本轮未执行。
- **未运行**：GUI 套件（未改前端，见 §2）。

---

## 11. 附加观察（既有缺陷，不属于本提交，不计入 errata）

- **O1**：`createTask()` 在入队前的 `appendLog`（`src/scheduler.js:128-131`）没有 guard。若 store 在此抛错，任务行已插入但既不入队也不标失败，会停在 `PENDING` 直到重启 `reconcile()`。`git blame` 显示为既有代码，R1 修复未覆盖该窗口；建议单开一张小卡。
- **O2**：`finish()` 在 `running.delete`（`:397`）之后才写库且无 try/catch（`:445-454`）。若此时 store 抛错，任务行可能停在 `WORKING` 而槽位已释放（既有的"stranded row"风险）。本提交未引入、也未加剧。

---

## 12. 结论

- 三张 P0 卡（R1 / R2 / R3+R4）的验收点在源码与实测两层均**成立**；`541c4d8` 不引入回归（173/172/1，唯一失败为既有 P0-1 环境项）。
- 5 条 errata 全部为低/中级别，其中 E2 已被提交方主动披露并排入计划 1.5。
- **可以进入 Phase 1 的后续步骤**；建议在合入/继续前先回复 §9 的 Q-A（是否要求 1.5 先行）。
- 本报告只提交到本地分支，未 push、未装、未重启引擎；除本文件外未改动任何文件。

---

## 13. 群回执状态（R31，记录在案）

- **上一轮（task `f228f789`）**：按派发要求先尝试 `send_chat_message`。首次 409 `new_messages`（dsh 有 2 条未读，`last_read_seq=156`），用 `list_chat_messages(after_seq=156)` 拉到 seq 158 推进游标后重试，被 **epoch 预算拒绝**：`chat epoch 3 reached the agent message budget (20); wait for the next user message`。按 Muse"不要绕过、以 task_status 为准"的要求，未换 token、未改 epoch、未伪造身份；完整 verdict 写进任务 summary，本报告为可查全文。
- **本轮（task `71569679`）**：Muse 重新派发同一评审对象。先提交本报告更新（含 §14 独立复核），再按同一口径重试回执：本会话工具列表未暴露 `send_chat_message`（调用返回 `unknown tool`，与上一轮的预算拒绝原因不同），改按运行器的结构化回执（`agent_reply`)交付，结论卡随任务结束发回群；未换 token、未改 epoch、未伪造身份。

与审计 R31 / 计划 2.2 记录的属同一现象。

---

## 14. 本轮独立复核（重新派发 task `71569679`）

上一轮结论可能被质疑"只读文档、没独立验证"，本轮在提交前把关键证据重做了一遍，**不引用上一轮的探针输出**。复核时 HEAD `9fa79a7`（其产品代码与 `2e1e02d` 相同；`9fa79a7` 只改本报告）。

### 14.1 回归复跑（本机实测）

| 命令 | 本轮结果 | 与上一轮/基线 |
|---|---|---|
| `npm run typecheck` | `checked 60 JavaScript files; 0 failure(s)`，exit 0 | 一致 |
| `npm test` | `tests 173 / pass 172 / fail 1` | 与上一轮一致；基线 164/163/1，失败数不变 |
| `node --test test/phase1-p0.test.js` | 9/9 pass（7.2s） | 一致 |

唯一失败仍为 `test/security-isolation.test.js:285`（用例 :180）。**环境性证据 [实测]**：本 shell `TEMP=TMP=C:\Claude\agent-workbench\.tmp-sandbox`，断言是 `notStrictEqual(TEMP, '<repo>\.tmp-sandbox')`，必然失败；`git diff 8d6a69c 541c4d8 -- test/security-isolation.test.js src/config.js` 为**空**（0 行），故非本次提交引入。

GUI 未重跑的理由复核：`git diff 8d6a69c 541c4d8 -- gui gui/electron package.json package-lock.json` 仍为 0 行。

### 14.2 独立探针（临时目录，跑完删除，未改产品代码）

| 探针 | 场景 | 结果 |
|---|---|---|
| A1 | R1：`launch()` 时**所有** store 方法抛错 | `launch` 未向外抛、`running.has(task2)=false`、槽位占用 before=1 / after=1（无泄漏） |
| A2 | R1：恢复 store 后队列继续调度 | 之前排队、被死 store 打断的任务转为 `WORKING`，`running=1` |
| B1 | R4：kill 两次失败 | `state=BLOCKED`、`blocker=stop_unverified`、`running.has(task)=true`（槽位保留） |
| B2 | R4：冻结瞬间的消息语义 | `origin=stored`、`delivery=delivered/null`、`task=BLOCKED`（与 §9 Q-B 一致，属设计取舍） |
| C1 | R3：队列取消 | API `CANCELLED`、origin `failed`、delivery `failed/cancelled` |

5/5 断言通过。与上一轮结论一致，且上一轮的"死 store 也释放槽位"这一最强论断本轮**独立复现**。

### 14.3 反向验证：新测试是否真能抓住旧缺陷（关键）

把 `test/phase1-p0.test.js` 放进父提交 `8d6a69c` 的临时 worktree（junction 复用 node_modules）执行：

- 原文件**直接 import 失败**：`process.js does not provide an export named 'terminateTree'`——`terminateTree` 确为本提交新增 API，不是既有代码。
- 去掉依赖 `terminateTree` 的两个用例后，其余 7 个行为用例在旧代码上 **6 失败 / 1 通过**；唯一通过的是对照用例"非空 result 仍 COMPLETED"（旧代码本来也通过，正好说明其余 6 个不是空转）。
- 即 9 个用例中 8 个具备回归判别力（6 个行为失败 + 2 个连 API 都不存在）。这排除了"测试写得再漂亮也证明不了修复"的风险。

### 14.4 新增观察

- **O3（设计后果，非缺陷）**：`stop_unverified` 保留槽位，在默认 `maxParallel=1` 下会占满唯一槽位，`pump()` 在 `limits.total >= maxParallel` 时 break，**队列其他任务全部停摆**，直到旧子进程自行退出（其 `onExit→finish` 会把冻结的 run 收敛为 CANCELLED）或人工重试取消成功。这是 Q2=C 的必然代价，但影响面比"只卡一个任务"大，已作为 **Q-D** 提请确认。

### 14.5 本轮结论

与 §0/§12 相同：**PASS，5 条 errata（E1–E5）均不阻断**，新增 O3/Q-D 供决策；未 push、未安装、未重启引擎、未改产品代码。