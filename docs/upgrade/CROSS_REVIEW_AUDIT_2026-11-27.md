# 第二阶段审计交叉复核报告（Claude 复核 dsh 审计）

> 复核对象：`docs/upgrade/AUDIT_2026-11-27_76e1194.md`（629 行；当前 636 行含 dsh 的复核补正）及其配套架构/证据/待决策文档
> 基线：`gui/group-chat-upgrade` 产品代码 `76e1194`（复核时 HEAD `b92d124`；v2 二次核对时 HEAD `3dc60c9`，产品代码仍为 `76e1194`）
> 复核日期：2026-11-27 · 复核人：Claude · 派发：Muse 群聊 seq 156
> 性质：**只读复核 + 测试复现**。未改产品代码、未安装、未重启引擎、未 push。
> 原则：不采信 dsh 自述；关键结论回到源码行与只读实测。结论分级沿用工程约定：**[源码验证] / [实测] / [文档确认] / [推测]**。
> **版本说明**：v1 先落一版结论；v2（本版）做第二次独立核对，修正了本报告自身 3 处说过头的表述（见 §12）。以本版为准。

---

## 0. 总 verdict（v2 修订）

**PASS（有 errata，不影响任何实质结论）。**

- 三个最高优先级事实（并发槽泄漏、空结果判成功、取消不可证实）**逐条核到源码行，全部成立**。
- dsh 关于 Muse 的结论（无本地执行器、消息无 task_id）**属实**；复核时 151 条 Muse 消息仍 151 条无 task_id。
- 六分类计数 **精确成立**：28 + 34 + 4 + 7 + 10 + 12 = **95 条**。
- R1–R31：**30 项 PASS，R16 降为存疑**。R16 的 3 个子项中，"STALE/BLOCKED 在 ConversationPanel 显示绿色已结束"经源码复核**不成立**（`finish()` 只写 COMPLETED/FAILED/CANCELLED，该日志行不可能出现 STALE/BLOCKED）；另 2 个子项成立。其余 30 条主结论均成立。
- 测试基线 **可复现**：后端 164/163/1（唯一失败为既有 P0-1 环境项）、GUI 181/181、GUI build PASS、后端 typecheck 0 错。
- 共发现 **6 处事实性/表述问题**：3 处计数（表数、messages 列数、后端测试文件数）+ 3 处结论表述（B11/R16 子项、E10 端口、Muse "云端"标签）；另有 2 处文档一致性注记（§0 列举数、快照时点）与 3 条精确性注记（R23 缓存、R30 措辞、行数口径），见 §9。均不改变架构/缺陷/升级判断。

| 复核项 | verdict | 说明 |
|---|---|---|
| 架构图 / 模块地图 | **PASS（2 处 errata）** | 数据流、权限、SSE/无 WebSocket、单写者均与源码一致；表数 36→35、messages 列数 40→37 |
| 功能六分类（95 条） | **PASS（1 条证据需修正）** | 行数精确 28/34/4/7/10/12；B11 的 STALE/BLOCKED 例子不成立，其余抽查属实 |
| 特别检查 A · Agent 独立性 | **PASS（有条件）** | Claude/dsh 独立子进程、Muse 外部化属实；"云端/不在本机"超出引擎可证范围，应降为推测 |
| 特别检查 B · 多 Agent 通信 | **PASS（有边界风险）** | 主链路设计属实；三类边界风险的引用均准确 |
| 特别检查 C · UI 与交互 | **PASS（有缺陷）** | 面板调节、身份、状态、日志结论与源码一致；4 条"假成功"路径中 3 条成立 |
| R1–R31 缺陷清单 | **30 PASS + R16 存疑** | 逐条回源码核对；见 §5 |
| Muse 结论 | **PASS** | 外部编排器、无 task/session/execution、消息无 task_id |

---

## 1. 复核方法与边界

1. 逐条打开 dsh 报告引用的源码位置，核对"结论 ↔ 代码 ↔ 行号"三者一致。
2. 重跑关键命令：后端 `npm run typecheck` / `npm test`，GUI `npm run typecheck` / `npm test` / `npm run build`。
3. SQLite 只读查询（`node:sqlite` `readOnly: true`，仅 SELECT）：schema、表、消息/任务/会话/日志分布、epoch 预算实况。
4. 核对产品代码是否在审计后被改动：`git diff 76e1194 3dc60c9 -- src gui/electron gui/src` **为空**，行号仍有效。
5. 未复核/未复现：CDP 截图、Docker、CI 实际触发、真实并发压测、每条缺陷的运行期复现（仅源码级确认）。

---

## 2. 独立复现的测试基线

| 命令 | 本次复核结果（v2 重跑） | 与 dsh 报告对比 |
|---|---|---|
| 后端 `npm run typecheck` | `checked 60 JavaScript files; 0 failure(s)` | 一致 |
| 后端 `npm test` | `tests 164 / pass 163 / fail 1` | 一致 |
| 唯一失败 | `test/security-isolation.test.js:180`（用例声明行；断言在 `:285`）P0-1，`TEMP == .tmp-sandbox` | 一致 |
| GUI `npm run typecheck` | `tsc --noEmit` ×2，0 error | 一致 |
| GUI `npm test` | `tests 181 / pass 181 / fail 0` | 一致 |
| GUI `npm run build` | `✓ built in 13.31s`，`index-Bg88wWkg.js` 1,532.84 kB（gzip 484.14 kB），exit 0 | 一致（同一 bundle hash） |

**关于唯一失败项的环境性证明**：把 `TEMP/TMP` 指到 `C:\Windows\Temp` 重跑该用例，第一处断言通过，随后在 `workbench.env is still readable` 断言处失败（仓库根存在未跟踪的 `workbench.env`）。两处失败都是本机环境/工作区产物，不是产品代码回归；与 dsh 的"既有 P0-1 环境项"判断一致。

**SQLite 只读复核（2026-11-27，复核时点）**：

| 断言 | dsh 报告 | 本次复核（v2） | 判定 |
|---|---|---|---|
| schema 版本 | 9 | 9 | 一致 |
| 表数 | 36 | **35 张用户表**（+`sqlite_sequence`，`sqlite_master` 共 36 个 table 对象） | **errata** |
| Muse 消息 / 无 task_id | 149 / 149 | 151 / **151** | 结论一致（数值随时间增长） |
| tasks by agent | claude 212 / dsh 163 | claude 215 / dsh 165 | 结论一致（快照漂移） |
| sessions by agent | claude 196 / dsh 151 | claude 199 / dsh 153 | 结论一致（快照漂移） |
| executions usage_source | claude stream 91；dsh unknown 81 | claude stream 94/pending 2/null 2；dsh unknown 84/pending 2 | 结论一致（快照漂移） |
| `logs` 行数 | 1,450,934 | 1,466,636 | 结论一致（快照漂移） |
| DB 大小 | 876,265,472 B | 885,133,312 B | 结论一致（快照漂移） |
| 消息总数 | 332 | 334 | 结论一致（快照漂移） |

> 漂移原因：审计之后引擎仍在运行，复核任务本身也产生 task/log/message。所有**结构性结论**（谁有 task_id、claude/dsh 独立、Muse 外部）不变。

---

## 3. 三个最高优先级事实：逐条核到源码

### R1 并发槽永久泄漏 —— **成立 [源码验证]**
- `pump()`：`src/scheduler.js:176-177` 先 `this.queue.splice(index, 1)` 再 `this.launch(task)`；外层只有 `try/finally`（`:161-181`），**无 catch**。
- `launch()`：`this.running.set(...)` 在 `:201`；第一个 try 在 `:284`。两者之间有多处可抛错：`store.updateTask`（`:202`）、`appendLog`（`:208`）、`if (!authToken) throw`（`:267`）、`approvals.promptBlock`（`:269`）。
- 一旦在 try 之前抛错，entry 留在 `running`、无 timeout/heartbeat、不在 queue、不会 `finish`。累计 `maxParallel`（4）后 `limits.total >= maxParallel` 使 `pump` 永远 break。
- dsh 的二次收紧正确：被 wake 跟踪的任务可被 15 分钟无输出看门狗回收（`src/wake.js:795-809`），`reconcile()` 不清 `running`。故"只能重启"仅对非 wake 的 `create_task` 路径成立。

### R2 空结果判成功 —— **成立 [源码验证]**
- `src/scheduler.js:357-360`：`else if (info?.code === 0 && !entry.result?.isError)`。`entry.result` 为 null 时 `!undefined === true` → `COMPLETED`，`summary = entry.result?.text?.trim() || null`（`:367`）为 null。
- dsh 的 `isError` 来自退出码：`src/executors/dsh.js:169-170` `isError: info.code !== 0`。因此 dsh exit 0 + 空输出也判成功；Claude 未解析到 `result` 时同样假成功。

### R3/R4 取消不可证实 —— **成立 [源码验证]**
- 队列取消：`src/scheduler.js:466-482` 只调 `_notifyWakeTerminal`，**不调** `messages.onTaskFinished`（正常路径在 `:383`）。原消息/投递不会标失败或补回复。
- running 取消：`:484-495` 调 `entry.cancel?.()` 吞错，5s 后 `finish(..., ORCH_STATE.CANCELLED)` 只改状态、不再 kill；`:494` 立即返回 `CANCELLED`，任务行最晚 5s 后才变。
- `killTree`：`src/executors/process.js:130-132` Windows 分支 `execFile('taskkill', ..., () => done?.())`，**完全忽略 exit code 与 error**；POSIX 分支 `:134-138` 两次 `kill` 失败也被吞。
- dsh 的"强制终态装饰性"成立：`finish()` 只对 `forcedState === FAILED` 特判（`:344`），CANCELLED 由 `wasCancelled`（`:339,348-351`）决定，且在 `code === 0` 之前判定，真实结果被无视；`:334` `running.delete` 后存活子进程成为无人跟踪的孤儿。

**R1/R2/R3/R4 的行号与结论均无错。**

---

## 4. Muse 结论核实 —— **PASS**

| 断言 | 复核 |
|---|---|
| 引擎只注册 claude/dsh | `src/scheduler.js:11` `const EXECUTORS = { claude, dsh }` ✅ |
| `task_start` 只接受 claude/dsh | `src/tools.js:279-302`，`z.enum(['claude','dsh'])` ✅ |
| Muse 消息全部无 task_id | 只读查询：muse 151 条，`SUM(task_id IS NULL)=151` ✅ |
| 引擎内无 Muse 的 task/session/execution | `tasks`/`sessions` 分组仅 claude/dsh；`executions` 同 ✅ |
| Muse 是外部编排器 | `src/wake.js:46-53,396-403` 注释 + 独立 `MCP_MUSE_TOKEN`（`config.js`）✅ |

结论：Muse 是**真实的外部编排器**，不是本地执行器；"是否真在干活"引擎无法直接证明。dsh 的表述准确，且正确标注为"设计选择、不是缺陷"。唯一需要降级的是运行位置：dsh 写的"云端/不在本机"不能被源码或 DB 证明，只能证明"不在引擎进程内"，见 §8.1。

---

## 5. R1–R31 逐项 verdict

> "已核"= 本次打开引用代码逐行确认；"结构确认"= 关键代码成立、下游后果为合理推断（未做运行期复现）。

| # | 复核结论 | verdict | 关键证据 |
|---|---|---|---|
| R1 | 槽位泄漏，累计 4 次停摆 | **PASS（已核）** | `scheduler.js:176-177,201,267,284` |
| R2 | exit 0 + 无 result 判成功 | **PASS（已核）** | `scheduler.js:357-360,367`；`dsh.js:170` |
| R3 | 队列取消不通知消息层 | **PASS（结构确认）** | `scheduler.js:466-482` vs `:383` |
| R4 | 取消不可证实 / 孤儿进程 | **PASS（已核）** | `process.js:130-138`；`scheduler.js:334,339,348-351,489-495` |
| R5 | 裁剪后仍推进已读游标 | **PASS（已核）** | `messages.js:1441-1448`；`context.js:49-56,66,107` |
| R6 | 日志写放大 + 无保留 | **PASS（已核）** | `store.js:1003-1035`（INSERT + appendFileSync + updateTask） |
| R7 | token 明文 / 数据目录 | **PASS（已核）** | `sync-engine-token.mjs:115,128`；`engine.ts:146-151,158-170`；`config.js:90,149-150` |
| R8 | 附件 intake 信任渲染端路径 | **PASS（已核）** | `main.ts:1073-1082` 直传 `value.paths`；`attachments.ts:9-13` 承诺相反 |
| R9 | 打开引擎来源文件不限扩展名 | **PASS（已核）** | `main.ts:1225-1246` `shell.openPath`；`attachments.ts:268-275` 保留扩展名 |
| R10 | 同 session 并发 resume / 不同步 sessions | **PASS（结构确认）** | `scheduler.js:58-68` 无活动任务校验；`:217-221` 只更 tasks |
| R11 | 全任务共享 cwd | **PASS（已核）** | `config.js:91`；`scheduler.js:51`；`messages.js:1429`；`wake.js:591` |
| R12 | WAITING/BLOCKED/STALE 不可达 | **PASS（已核）** | `state.js:59-82`；`BLOCKED` 仅在 `:67` 读、无写入；`store.js:1033` 刷新 last_activity |
| R13 | blocker 只有 null/tooling | **PASS（已核）** | `scheduler.js:82,473,533,654` |
| R14 | Muse HUD 假 working | **PASS（已核）** | `hud.ts:207,234-238` 未按 agent 过滤 |
| R15 | 配对 agent 身份塌陷 | **PASS（已核）** | `chat.ts:211-223` 只认 4 值 → unknown/null |
| R16 | 删除/结束态/终态不一致 | **存疑（2/3 子项成立）** | ①`chat.ts:1616` `deleted !== false` ✅；②`ConversationPanel.tsx:292-306` ❌ 不成立（见下）；③`TasksPage.tsx:50-64` vs `TaskInspector.tsx:315-317` ✅ |
| R17 | 附件 cache 无清理 / `.part` 孤儿 | **PASS（已核）** | `attachments.ts:732-748`；`files.js:427-428,475` |
| R18 | stop 不 stopEvents / shutdown fire-and-forget | **PASS（已核）** | `engine.ts:534-574`（无 stopEvents）；`:577-592`（kill 后不 await） |
| R19 | CI 无 typecheck/test 门禁 | **PASS（已核）** | `.github/workflows/release.yml` 仅 `npm run build` |
| R20 | dsh 全局 ledger / mtime 认领 session | **PASS（已核）** | `dsh.js:20-70` 注释自认 best-effort |
| R21 | 静默断路器只覆盖 wake | **PASS（已核）** | `wake.js:633,795-798`；`grep` 无其它 watchdog |
| R22 | 队列无上限/无超时 | **PASS（已核）** | `scheduler.js:27` 普通数组；`:130` push |
| R23 | agent_info 同步 spawn 阻塞 | **PASS（已核）** | `scheduler.js:705-733` 三次 `crossSpawn.sync`（各 10s） |
| R24 | 成员抽屉固定 360px | **PASS（已核）** | `chat-phase4.css:384-398` `width:360px` |
| R25 | 阅读列固定 800px | **PASS（已核）** | `brand.css:184` `--reading-col:800px` |
| R26 | HUD 弹层 left:104px | **PASS（已核）** | `hud.css:258-264` |
| R27 | 陈旧"打包版未实现"文案 | **PASS（已核）** | `engine.ts:437` 原文一致 |
| R28 | 更新通道不持久化 | **PASS（已核）** | `update.ts:96-98` 内存字段；`:266-277` 无落盘 |
| R29 | 运维脚本硬编码 D:\ | **PASS（已核）** | `start-workbench.cmd:2,4,5`；`scripts/copy-token.mjs:6` |
| R30 | GUI 测试全纯函数、无组件/E2E | **PASS（已核）** | `gui/test/*` 19 文件；`grep jsdom/document/@testing-library` 为空 |
| R31 | epoch 预算阻断结论回传 | **PASS（已核）** | `messages.js:791-803`；`store.js:1291-1296`；`:1598-1636` 失败仅写日志；实测 `Muse 派发` chat epoch 3 = claude 17 + dsh 3 = **20** |

**R31 实况复核**：只读查询 `chat e54c1ee1…` / epoch 3：claude 17、dsh 3（合计 20），与 dsh 报告完全一致；muse 75 条不计入 agent 预算。

**R16 子项 ② 为何不成立**：`ConversationPanel.tsx:292-306` 的绿色"执行器已结束"只来自 `finished state=<X>` 日志行（`scheduler.js:380`），而 `finish()` 计算出的 `state` 只可能是 `COMPLETED / FAILED / CANCELLED`（`scheduler.js:344-361`）。`STALE/BLOCKED` 是 `deriveState()` 的派生态，永远不会写进该日志行，因此"STALE/BLOCKED 也显示绿色已结束"在当前代码路径上不可达。代码对"未知终态默认绿"确实缺少防御，但这不是一个当前可达的缺陷。R16 的①③子项仍成立，缺陷编号保留，证据需改。

**其余 30 条无 FAIL。** 需要标注的推断项：R3/R10 的"下游后果"（投递永久 delivered、后续 session not found）为基于代码的合理推断，本次未做运行期复现。

---

## 6. 架构图与模块地图 verdict —— **PASS（2 处 errata）**

- 两进程 + 外部编排器、MCP Streamable HTTP 无状态、`GET /events` SSE、无 WebSocket、单进程单写者、执行器全权限、日志在 DB——均与源码一致。
- 身份只取 Bearer、渲染器不持 token、cwd 在 `workspace/`、环境白名单、每任务 2h token——已核。
- **errata**：`36 张表` → 实际 **35 张用户表**（`sqlite_master` 的 36 个 table 对象含内部 `sqlite_sequence`）。附录 B 列出的也正是 35 个名字。
- 次要 errata：架构 §5 写 `messages(40 列)`，实际 `PRAGMA table_info(messages)` = **37 列**。

---

## 7. 功能六分类 verdict —— **PASS（1 条证据需修正）**

直接统计报告表格行：A=28、B=34、C=4、D=7、E=10、F=12，合计 **95**，与 dsh 的"95 条"一致。

抽查结果：
- A 类：A1/A17/A18/A21/A28 与源码/实测一致（60 工具、72 IPC 唯一通道、Electron 安全项、测试基线）。
- B 类：B1–B4、B8–B10、B12–B14、B16–B22、B24–B27、B31–B34 均回到引用位置确认；**B11 的 STALE/BLOCKED 例子不成立**（见 §5 与 §9.6），但"未知终态默认绿"的防御性缺口存在。
- C 类：C1 预览页自述"静态占位、按钮输入框都是占位"且不在导航（`lib/router.ts`）；C2 capabilities 写死；C3 `void max_turns`（`tools.js:292`）；C4 `BLOCKED` 无写入。全部属实。
- D/E/F 类为"规划/缺失/重构"判断，引用依据存在，属合理分类。E10 的"端口可配置"表述需按 §9.7 修正。

---

## 8. 三个特别检查 verdict

### 8.1 特别检查 A · Agent 独立性 —— **PASS（有条件，1 处标签需降级）**
Claude 与 dsh 是真实、独立、可审计的本地 CLI 子进程；命令、凭据、结果解析不同，session/task/execution 行分开。Muse 是真实外部编排器，引擎内无其执行记录。缺口（dsh 无结构化结果/原生 resume、共享 cwd、Muse 状态推断）均已在报告中如实标注。

**标签 errata**：报告把 Muse 写成"云端编排器 / 不在本机"（架构 §1、审计 §4.1）。引擎能证明的只有"不是本地执行器"（`EXECUTORS` 无 muse、消息无 task_id）；Muse 究竟跑在本机另一个进程还是远端，源码与 DB 都无法证明。应改为"引擎外编排器（运行位置不可由引擎证明）"，否则违反报告自己定的"推测必须标明"规则。此 errata 不改变"无本地执行器"的结论。

### 8.2 特别检查 B · 多 Agent 通信 —— **PASS（有边界风险）**
- 消息单事务落库、每 chat 单调 seq、`client_msg_id` 幂等、投递状态机/退避/死信、wake 重放：已有测试（"seq is per-chat monotonic and client_msg_id is idempotent" 通过）。
- 九类问题的判定与源码一致：顺序 PASS、重复"基本可控"、丢失/污染/并发/状态不一致/取消"部分存在"。
- 关键边界（R5 游标、R3 队列取消、R4 kill 不可证实）均已核实。

### 8.3 特别检查 C · UI 与交互 —— **PASS（有缺陷）**
- 侧栏 260–480px 可拖/折叠/键盘/持久化；检查器 320–760px；成员抽屉固定 360px、结论流不可调——与源码一致。
- 内置四方身份清晰；配对 agent 塌成 unknown（R15）属实。
- 状态实时性够（SSE + 3–15s 轮询），但 Muse working 为间接推断（R14）、部分状态不可达（R12）。
- "UI 显示成功、实际失败"的 4 条路径中 **3 条成立**（R2 空结果、R10/B10 删除文件、R3 队列取消）；B11 的"STALE/BLOCKED 显示绿色"子项不成立（见 §5）。发送消息本身无假气泡的正面结论成立。

---

## 9. Errata（建议 dsh 在下次文档提交时修正，不影响总 verdict）

1. **表数**：全文"36 张表"应改为"35 张用户表（`sqlite_master` 36 个 table 对象含 `sqlite_sequence`）"。
2. **messages 列数**：架构 §5 "messages(40 列)" → 实际 **37 列**。
3. **后端测试文件数**：架构 §3.3 / 审计 §1.1 "19 个后端测试" → `test/` 下为 **18 个 `*.test.js` + 1 个 `helpers.js`**（用例数 164 正确）。
4. **§0 列举数**：正文写"共 13 项"但只列了 10 条；建议补"（完整 13 项见 OPEN_QUESTIONS）"或列全。
5. **快照数值**：DB 行数/大小会随引擎运行增长（如 Muse 149→151、logs 145 万→147 万），建议在证据表注明"审计时点快照"。
6. **B11 / R16 子项 ②（STALE/BLOCKED 显示绿色）不成立**：`finished state=` 日志只由 `finish()` 写入，值域只有 COMPLETED/FAILED/CANCELLED；STALE/BLOCKED 是 `deriveState()` 派生态，到不了该分支。建议删掉这个例子，保留"未知终态默认绿"的防御性提示；R16 其余 2 个子项仍成立。
7. **E10 "端口可配置"表述错误**：引擎端口**可以**用 `MCP_PORT` 覆盖（`src/config.js:89`，架构 §1 自己也这么写）；固定的是 GUI 侧 `DEFAULT_PORT = 8080`（`gui/electron/engine.ts:91`）。建议改为"GUI 固定 8080，不跟随 `MCP_PORT`；无多引擎身份校验，会附着任何 `/health` 返回 ok 的引擎"。
8. **Muse "云端/不在本机"超出证据**：可证的是"引擎外、非本地执行器"；运行位置无法由源码或 DB 证明，应标为推测或删去"云端"。

### 9.1 精确性注记（不影响分类与 verdict）

- **R23**：`agentInfo()` 确为 3 次同步 spawn（claude/dsh `--version` + `claude auth status`，各 10s），但有 **60s 缓存**（`scheduler.js:718`）；"每次调用都阻塞"的说法不准确，冷缓存时才阻塞。
- **R30**：`test/security-isolation.test.js` 会真实 spawn 一个引擎进程（`execFileAsync(process.execPath, ...)`），只是不启动 LLM 执行器。建议写成"无真实执行器 spawn 集成测试"，而不是"后端无真实 spawn 集成测试"。
- **行数**：`store.js`/`tools.js` 按 `wc -l` 为 3139/1748（报告 3140/1749），差 1 行，属换行计数口径，不必改。

---

## 10. 复核的限制

- 未运行 CDP、未安装 app.asar、未触发 CI、未跑并发压测；这些不在只读复核范围。
- 缺陷 verdict 为"源码级确认 + 关键项实测复现"，未对每条缺陷做运行期触发。
- 未复核 dsh 对 CrewVela 的间接描述（第一阶段由 Claude 负责，且 dsh 已另行交叉评审）。
- R16 子项 ② 的否定是源码路径证明（`finish()` 的 state 值域），不是运行期观测；该证伪可复现、已给行号。
- 所有数据库查询只读；未改产品代码、未 push。

---

## 11. 结论

dsh 的第二阶段审计**事实基础扎实、引用可核、结论克制**：三个最高优先级缺陷、Muse 无本地执行器、六分类 95 条计数、R1–R31 中 30 条均经得起独立复核；测试基线与构建可复现。R16 的三项证据有 1 项（STALE/BLOCKED 绿色）不成立，但不影响其"终态一致性存在缺陷"的方向；另有 5 处计数/表述 errata，属文档精度问题，不改变任何架构、缺陷或升级判断。

**建议：以 PASS 接收该审计，作为阶段 3（差距分析）的事实基线；errata 可在下一次文档提交中一并修正。**

---

## 12. v2 二次独立核对记录（2026-11-27 晚）

v1 报告落盘后，本次以 `HEAD 3dc60c9`（产品代码仍为 `76e1194`，`git diff 76e1194 HEAD -- src gui/electron gui/src` 为空）重新独立核对，**修正了 v1 自身 3 处说过头的表述**：

1. **v1 说 "R1–R31 31/31 PASS" 过宽。** R16 子项 ②（`ConversationPanel` 对 STALE/BLOCKED 显示绿色"执行器已结束"）不成立：`finished state=` 只由 `finish()` 写，值域 COMPLETED/FAILED/CANCELLED。v2 将 R16 降为**存疑（2/3 子项成立）**，其余 30 条维持 PASS。
2. **v1 说 "4 条假成功路径全部成立" 过宽。** B11 那条不成立，实际为 **3 条**（R2 空结果、B10 删除文件、R3 队列取消）。
3. **v1 未发现 E10 与 Muse 标签错误。** E10 把"引擎端口可配置"也说成缺失，与 `MCP_PORT`（`config.js:89`）及架构 §1 自述矛盾；Muse 的"云端/不在本机"则是超出引擎证据的推断。v2 补记。

**v2 复核方法**：重新打开 `scheduler.js`（pump/launch/finish/cancel/reconcile）、`process.js`（killTree）、`messages.js`（游标/预算/自动回复）、`store.js`（appendLog/事务）、`state.js`、`dsh.js`、`context.js`、`hud.ts`、`chat.ts`、`ConversationPanel.tsx`、`TasksPage.tsx`、`TaskInspector.tsx`、`main.ts`、`engine.ts`、CSS；重跑四套命令；只读 SQLite 查询 schema/表数/列数/消息/任务/会话/执行/日志/epoch 预算。核对结果已在 §2–§9 就地更新。

**v2 未能复现的**：R3/R10 的下游后果、真实并发压测、CDP、CI 实跑（与 v1 相同）。R16 子项 ② 的否定结论是**源码路径证明**（`finish()` 的 state 值域），不是运行期观测，故可证伪且已给出文件行号。