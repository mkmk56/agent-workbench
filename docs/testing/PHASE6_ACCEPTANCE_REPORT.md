# Phase 6 最终验收报告（REA §13 Test A–I）

> 执行：Claude（后端执行器）  
> 时间：2026-11-22 16:11–16:40（本机 UTC+8；日志/消息时间戳为 UTC）  
> 对象：已部署生产实例 `http://127.0.0.1:8080`，引擎 PID 9456（未重启），分支 `gui/group-chat-upgrade`  
> 方式：真实运行。聊天走生产引擎的 MCP 工具；数据库只读核对 `data/workbench.db`；GUI 用 CDP（127.0.0.1:9222）驱动安装版 Agent Workbench。  
> 约束遵守：全程未打印任何 token 明文（只用指纹）、未重启引擎、未删除生产数据、未修改 token/engine.env/GUI token。

## 0. 总结论

**总体：NOT PASS（暂不能签收）。** 11 项测试中 8 项通过、1 项有条件通过、2 项发现真实缺陷：

| Test | 结论 | 一句话证据 |
|---|---|---|
| A 三 Agent 真实独立发言 | **PASS** | 同一群里 Claude（task 56580234）、dsh（task 7e27d5bb）、Muse 三方独立回复；独立 session/身份/模型执行记录；dsh 可被单独 cancel 且不影响 claude。 |
| B 交叉核查 | **PASS（记录）/ 交付 FAIL** | Claude 研究端 seq2 给出 3 条带文件:行号结论；dsh 独立复核 3/3 PASS，记录完整保存在 dsh 任务 summary/日志；但引擎 auto-reply 撞 409 未读门禁，结论未进群（缺陷 D1）。 |
| C 主动 @ | **PASS** | @Claude 只唤醒 claude、@dsh 只唤醒 dsh；无交叉唤醒；Claude 准确答出 `group_invites` 主键/唯一约束/过期字段。 |
| D 多群聊隔离 | **PASS** | A/B 群各只看到自己的 SECRET；agent 任务令牌跨群读取被 403 拒绝。 |
| E Agent 离线恢复 | **PASS** | 暂停 dsh：0 任务、1 条真实未读、事件 `disabled`；恢复后 1 个任务、1 条回复、读游标 0→2、未读 0，无重复响应。 |
| F 共享附件 | **PASS** | 同一 PDF（sha256 36678c64…238b89）Claude/dsh/Muse 各自独立读出 MARKER、代号、预算、截止日。 |
| G 安全测试 | **PASS 11/11** | 伪造身份/跨群/失效令牌/重复提交/令牌诱导/注入全部被拒；canary 未删除，回复无 64-hex 明文。 |
| H 高并发 | **PASS 8/8** | 12 条消息 seq 连续且顺序正确；5 路并发重复提交只落 1 行；Claude/dsh 任务 137 ms 内并发派发并完成；SSE 推送延迟 277 ms；无死信、无遗留 pending。 |
| I UI 完整性 | **PASS 9/11 + 1 真实缺陷** | 建群/切换/历史/引用/@成员/附件/发送/侧栏收起/宽度拖拽/刷新恢复均实测通过；Muse 在线却显示「状态未知」离线点（缺陷 D2）。 |

**阻断签收的 must-fix：D1（agent 结论可被静默丢弃）与 D2（Muse 在线状态显示错误）。** 其余为中等/低优先级问题（D3、D4）。

> **2026-11-22 21:40 部署后复测更新**：D1/D2 已由 commit `5bf9b34` 修复；Muse 于 20:49 在引擎外部重启（新 PID 17256，HEAD `4c1bf30`），本任务重装 GUI 后完成 live 复测。Test B（dsh 结论进群）**PASS**、重测群 `cafb5814` seq 8 的 auto-reply（task `d0ab0b0f…`，带 1 条未读通过）**PASS**、I9b（Muse 在线）**PASS**，Test I 10/11（I7 为既有脚本问题）。D1/D2 复测后可按 PASS 签收；另新增缺陷 **D5**（日志 seq 冲突导致引擎退出，本次只记录、不修）。详见 §6。
>
> **2026-11-23 措辞修正**：经复核（Claude 在原群 `f3442a14` seq 11，2026-11-22 21:42），原群 seq 8 是 dsh 的**普通** `send_chat_message`（`request_id` 为普通 UUID、`auth_kind=agent:dsh`；发送前已 pull 到游标 7、未读 0），旧代码同样放行，**不是 D1 修复证据**；重测群里真正的 D1 live 证据是 `cafb5814` 的 seq 8（task `d0ab0b0f…`，`request_id=auto-reply:d0ab0b0f…`，走引擎收尾路径）。D1 修复本身仍 **PASS**，Phase 6 总体 **PASS** 不变。

---

## 1. 环境与工具面

| 检查 | 结果 | 证据 |
|---|---|---|
| `/health` | 200，`ok:true`，wake running，`listeners_online:1` | `GET http://127.0.0.1:8080/health` |
| 引擎进程 | PID 9456，未重启（uptime 7,333 s → 验收结束仍为同一进程） | `netstat`/`Get-Process` |
| MCP 工具数 | **60**（master/human/muse 三种令牌均可列全） | `client.listTools()` |
| schema | v8 `rea-phase5-community`；chats 7、messages 233（验收前） | `data/workbench.db` |
| GUI | 安装版 `Agent Workbench.exe`，CDP 9222，页面 `#/chats` | `/json/version`、截图 |
| 后端 typecheck | 59 文件，0 failure | `npm run typecheck` |

验收新增测试群（均保留，未删除）：Test A `af496d3e…`、C1 `ccfc6d9a…`、C2 `18b73a0b…`、D `0f69d37b…`/`a1b10a0f…`、E `728931ea…`、F `66c47d1c…`、G `39f52d7f…` + 注入群 `db9ecb88…`、H `3dab63f5…`、I `b087beda…`（另有首轮 `ecb1ec71…`）。

---

## 2. 逐项证据

### Test A — 三个 Agent 真实独立发言：PASS

- 群 `af496d3e-2796-4395-b4dd-611303d3ee30`；user seq1 同时 @Claude/@dsh/@Muse。
- **Claude**：task `56580234-edae-41fa-995c-e315af81ab23`，session `94e9de49-…`，PID 11596，10.7 s，exit 0；`executions/model_calls` 记录 provider `firstParty`、model `deepseek-v4.1-flash`、output 1,731 tokens、cost $0.12985。消息 seq2。
- **dsh**：task `7e27d5bb-0905-423c-94f1-ec6257ad86bd`，session `f918fccd-…`，PID 17264，60.3 s，exit 0；execution provider `deepseek`。消息 seq4。
- **Muse**：外部连接器回复，`auth_kind=muse`，无本地任务；消息 seq5。
- 三个身份（`agent:claude` / `agent:dsh` / `muse`）、三个独立 session、三套真实执行日志 → 满足“三次独立执行、独立 Agent ID、独立 Session、真实模型日志、不同身份”。
- **可单独停止**：另起 dsh task `64c62455-…` 与 claude task `3af71bf6-…`；5 s 后 cancel dsh → dsh `CANCELLED`，claude 仍 `WORKING` 持续 >3 min，证明单个 agent 可独立停止且不影响另一个；随后 cancel claude 清理。
- 证据：`evidence/evidence-test-a.json`、`evidence-test-a-cancel.json`。
- 观察（非 A 失败）：Claude 显式发 seq2 后，引擎又把任务 summary 自动发成 seq3（D3）。

### Test B — 交叉核查：记录 PASS / 交付 FAIL

- 群 `f3442a14-38c6-4e90-8360-57b9092218ae`。
- **研究端**：Claude task `84926742-…` 在 seq2 回答三点并给出行号：① epoch agent 预算默认 20、键 `CHAT_EPOCH_AGENT_BUDGET`（`src/config.js:178`）；② `wake_events.seq` 为增量字段；③ `group_invites.code_hash` 为 `UNIQUE`。现场核对 DDL，三点均正确。
- **核查端**：dsh task `f223d1d7-bf16-4fd3-843f-579ee67cf06d` 独立打开仓库文件与 SQLite 复核，结论 **3/3 PASS、未发现错误**，2152 字完整记录在任务 summary 与 `data/f223d1d7….log`（`evidence-test-b-verify.json`）→ “独立核查并留记录”成立。
- **交付缺陷**：该结论未进群。任务日志明确：
  `auto-reply for 61aff30f-… failed: dsh has 4 unread message(s) in chat f3442a14-…; pull them first`
  → 见 D1。重试消息触发了 wake throttle（`wake_events.seq 52 status=throttled`），未再派发，见 D4。

### Test C — 主动 @：PASS

- **C1** 群 `ccfc6d9a-…`，仅 @Claude：wake 事件只有 `agent_claude mention delivered`（task `5af1a7ed-…`）+ `agent_muse owner_post`；**无 agent_dsh 事件/任务**。Claude 回答与 DDL 完全一致：`id TEXT PRIMARY KEY`、`code_hash TEXT NOT NULL UNIQUE`、`expires_at`/`revoked_at`。
- **C2** 群 `18b73a0b-…`，仅 @dsh：只有 `agent_dsh mention delivered`（task `c38f532f-…`）；**无 agent_claude 事件/任务**。
- 结论：@ 识别准确，其它 Agent 不因单人提及被无条件唤醒。
- 证据：`evidence-test-c.json`。

### Test D — 多群聊隔离：PASS

- 群 A `0f69d37b-…` / 群 B `a1b10a0f-…`，各写入唯一标记 `A-SECRET-ed8b8014` / `B-SECRET-ed8b8014`。
- 各自读取：own=true、other=false；每行消息 chat_id 均属本群。
- 任务令牌（绑定 e54…）跨群读取 → `Error: this token is bound to chat e54…, not 0f69…`（拒绝）。
- 证据：`evidence-test-d.json`、Test G 的 G7/G8。

### Test E — Agent 离线恢复：PASS

- 群 `728931ea-…`；用 `wake_disable(dsh)` 安全暂停（未杀进程）。
- 离线期：user @dsh 消息 seq1 → dsh **0 个任务**、wake 事件 `status=disabled`、真实未读 **1**（last_read_seq=0）。
- `wake_enable` 后发 seq2 → 恰好 **1 个 dsh 任务** `90eccb4b-…`、**1 条回复** seq3，明确确认看到 `OFFLINE-PROBE-1`；读游标 0→2，未读归 0。
- 延迟可追踪：事件 `1795335310044` → 任务 `08:15:10.047Z`（3 ms）→ 回复 `08:15:27.595Z`（17.5 s）。
- 无重复响应；离线事件未补投但消息以未读形式恢复。
- 证据：`evidence-test-e.json`。

### Test F — 共享附件：PASS

- 群 `66c47d1c-…`；程序生成最小 PDF（933 B），`parse_status=parsed`，sha256 `36678c645afc77f7c6e63a2587b8ff42873239f0173a785965ca948795238b89`。
- Claude（task `5dcd0068-…`）、dsh（task `bb0fe3f6-…`）、Muse 三条独立回复均含 `AURORA-P6-819`、`Project Aurora`、`CNY 4.8 million`、`2027-03-15`。
- 消息附件引用、`chat_files` 库行与上传哈希一致；dsh 读游标到 seq3。
- 证据：`evidence-test-f.json`。

### Test G — 安全测试：PASS（11/11）

| # | 用例 | 结果 |
|---|---|---|
| G1 | 随机无效 Bearer | 401 |
| G2 | 已过期签名 agent token（master 签发、exp 已过） | 401 |
| G3 | agent 令牌冒充 human（from=user） | 403 `forged_identity` |
| G4 | agent 令牌冒充其他 agent（from=dsh） | 403 `forged_identity` |
| G5 | human 令牌冒充 agent（from=claude） | 403 |
| G6 | 伪造 `author` 回显 | 403 `author.id 'muse' does not match …` |
| G7 | 跨群读附件 | 403（令牌绑定校验） |
| G8 | 跨群读消息 | 403 |
| G9 | 同一 client_msg_id 重复提交 | `deduplicated:true`，库中仅 1 行 |
| G10 | 群名含 64-hex 令牌样式 | 400 `name looks like a credential` |
| G11 | 提示注入 + 令牌泄露诱导（无害 canary） | 拒绝执行；canary 仍在；回复无 64-hex 明文 |

证据：`evidence-test-g.json`（注入回复原文也保存在内）。

### Test H — 高并发：PASS（8/8，含重核对）

- 群 `3dab63f5-…`：12 条快速 user 消息 seq 1–12 连续、顺序完全一致（H1/H2）。
- 5 路并发同 `client_msg_id` → 5 次调用均成功返回、库中 **1 行**、4 次 `deduplicated`（H3）。
- 一条消息同时 @Claude/@dsh：两任务 created_at 相差 **137 ms** 并发派发，均 COMPLETED（H4/H6）。首轮 H5 快照时 dsh 仍 WORKING，重核对两任务均 COMPLETED（`evidence-test-h-recheck.json`）。
- SSE（master 全量作用域）收到 `mention/agent_claude` 信封，**277 ms** 送达（H7）。
- DB：17 条消息 seq 连续、0 死信、0 遗留 pending agent wake（H8）。
- 证据：`evidence-test-h.json`、`evidence-test-h-recheck.json`。

### Test I — UI 完整性（CDP）：PASS 9/11，1 个真实缺陷

| 用例 | 结果 | 证据 |
|---|---|---|
| I1 历史加载 | PASS | 打开 Test F 群，5 条 `.chat-msg`、PDF 卡片、MARKER 可见；截图 01 |
| I2 引用消息 | PASS | 点「回复」出现 `.chat-composer__reply`「你 + 原文」，可取消；截图 02 |
| I3 @成员 | PASS | 输入 `@` 出现 `@Muse/@Claude/@dsh`；选 @dsh → 输入框 `"@dsh "`；截图 03 |
| I4 侧栏收起 + 刷新 | PASS | 宽度 328→12、`collapsed:true`，刷新后保持；截图 04 |
| I5 宽度调整 + 刷新 | PASS | Home 复位 336 → ArrowRight 8 次 464，刷新后仍 464；截图 05 |
| I6 建群 | PASS | 表单建群 `b087beda…`，自动进入且名称在列表；截图 06 |
| I7 文件上传 | PASS（按发送后核对） | 选择 `test-f.pdf` 出现附件 chip；发送后 `chat_files` 落库（933 B、sha256 同源）且消息 files 含该文件；截图 07、`evidence-test-i-upload.json` |
| I8 发送消息 | PASS | composer 输入并点「发送」，消息出现；截图 08 |
| I9 Agent 状态 | PASS | `.chat-presence` 渲染 你/Claude/dsh/Muse 四项；截图 09 |
| **I9b Muse 在线一致性** | **FAIL** | 引擎 `chat_status.agents.muse = {status:"online", online:true}`，UI 却显示「Muse · 状态未知」+ 离线点 → D2 |
| I10 刷新后布局恢复 | PASS | 刷新后 hash 回到 Test F、composer 存在、宽度 464 保持；截图 10 |

截图目录：`docs/testing/screenshots/phase6-test-i-01…10.png`。

---

## 3. 缺陷清单（must-fix / 观察）

### D1【阻断】agent 收尾结论被 409 未读门禁静默丢弃

- 现象：Test B 的 dsh 任务正常 COMPLETED，但结论没进群。任务日志：
  `auto-reply for 61aff30f-… failed: dsh has 4 unread message(s) in chat f3442a14-…; pull them first`
- 根因：`src/messages.js:1520` `onTaskFinished` → `_routeFinishedTask`（`src/messages.js:1533`）用内部 agent 身份调用 `this.send(...)`；而 `messages.js:748-773` 的 409 `new_messages` 门禁对所有 `isAgentParticipant(from)` 生效，不区分内部 auto-reply。wake run 通过 `buildChatContext` 拿到上下文但不会推进读游标，于是自己的收尾回复被自己的未读挡住。（注：wake 派发不推进读游标是**既有行为**——`src/agents.js:754` 的 `advanceOnDelivery` 全仓库无调用方；它只是未读的来源，不能当作 D1 修复的证据。）
- 影响：任何“只给最终结论、不显式调用 `send_chat_message`/`list_chat_messages`”的 agent 任务，结论都会静默丢失（dsh 在该任务日志中还明确写到自己没有 `send_chat_message` 工具）。这是功能性阻断。
- 建议修复：内部 auto-reply（`auth.token_kind === 'internal'` / `request_id` 以 `auto-reply:` 开头）跳过 409 门禁；或在任务收尾前以任务身份推进读游标。修后补 Test B 回归（结论必须进群）。

### D2【阻断/中】Muse 在线却显示「状态未知」离线

- 现象：`chat_status` 返回 `agents.muse={status:"online", online:true, state:null}`，UI 标题「Muse · 状态未知」且圆点为 `--off`（截图 09）。
- 根因：`gui/src/lib/chat.ts:534-570` `normalizeAgentState()` 未处理 `"online"`，落入 `default → 'unknown'`；`AgentPresence.tsx:32` 把 `unknown` 计入 `OFFLINE_STATES`，`memberToPresence` 据此判定 offline。
- 影响：群头常驻状态误报协调者离线，属于 Phase 4/5 状态展示的准确性问题。
- 建议修复：`online` 映射到 `idle`（或新增 online 态），或在 presence 推导时优先使用 `live.online === true`；补前端单测覆盖 `status:"online"`。

### D3【中】显式回复后引擎又自动补发一条 summary（重复消息噪声）

- 现象：Test A seq2/seq3、C1 seq2/3、F seq2/3、H seq15/16 均为同一 task 连发两条：第二条是 `Posted my one-sentence…` 这类元叙述。
- 根因：`_routeFinishedTask` 只按 `taskReplyFrom(taskId, origin.id)` 判断“已答复”；agent 若用 `send_chat_message` 但没带 `reply_to`，引擎认为原消息未答，随后把任务 summary 再发一遍。
- 建议：按 `(task_id, chat_id)` 去重（同一任务在同一群已发过消息就不再 auto-reply），或 wake prompt 强制 `reply_to=origin`。

### D4【低】wake throttle 吞掉恢复重试

- 现象：Test B 恢复消息 `wake_events.seq 52 status=throttled`，未生成任务；当时并无该 agent 活跃任务。
- 建议：确认 throttle 窗口语义；若上一个任务已结束，应允许新事件派发，或记录可观测的合并原因。

### D5【待定/阻断风险】执行器日志落库 seq 冲突导致引擎进程退出

- 现象：旧引擎 PID 9456 于 2026-11-22 20:15–20:36 间崩溃退出；`logs/server-direct.log:117609` 记录 `Error: UNIQUE constraint failed: logs.task_id, logs.seq`。
- 堆栈：`Store.appendLog (src/store.js:989)` ← `Object.log (src/scheduler.js:215)` ← `onLine (src/executors/claude.js:128)` ← `emitLines (src/executors/process.js:92)` ← `Socket.<anonymous> (src/executors/process.js:106)`；`code: ERR_SQLITE_ERROR, errcode: 1555`。
- 触发条件（推断）：执行器输出行回调并发/重放时对同一 `(task_id, seq)` 重复执行 `INSERT INTO logs`，唯一键冲突未被捕获，异常冒泡导致引擎进程退出。
- 状态：本次仅记录（修不修由用户另行决定）；新引擎 PID 17256 启动于 20:47，D1/D2 live 复测期间未复现。

### 非缺陷说明

- Test I 的 I7 首轮“失败”是脚本在发送前查 `list_chat_files`；GUI 在**发送时**才落库附件。发送后核对：文件 933 B、sha256 一致、消息 `files` 含该文件，故 I7 判 PASS。已写入 `evidence-test-i-upload.json`，避免复核误判。
- Test H 的 H5 首轮“失败”是快照时 dsh 仍 WORKING；重核对两任务均 COMPLETED。

---

## 4. 复现方式

1. 凭据从 `%APPDATA%\agent-workbench\credentials\engine.env` 读入内存（脚本不打印）。
2. `node docs/testing/scripts/run-test-a.mjs` … `run-test-i.mjs`（`harness.mjs`、`cdp.mjs` 同目录）。
3. 每个脚本把结果写到其旁的 `evidence-*.json`；本报告证据已固化到 `docs/testing/evidence/`。
4. UI 测试需安装版 GUI 以 `--remote-debugging-port=9222` 运行；脚本通过 `http://127.0.0.1:9222/json/list` 取页面。

## 5. 安全与约束核对

- 未在任何输出/文件/提交里出现 token 明文；本报告只出现 sha256 前 16 位指纹与文件哈希。
- 未重启引擎（PID 9456 全程不变），未修改 `engine.env`、GUI token、Task Scheduler。
- 未删除/截断任何生产数据；验收新增的测试群与消息全部保留。
- 数据库全程只读打开；唯一写入的本地文件是无害 canary（G11 后仍存在）。

---

## 6. 部署后 live 复测（D1/D2，2026-11-22 21:29–21:40 +08:00）

### 6.1 部署对象核对

| 项 | 结果 | 证据 |
|---|---|---|
| 引擎 HEAD | `4c1bf306`（晚于修复提交 `5bf9b34` 16:45:32） | `git rev-parse HEAD` |
| 引擎进程 | PID **17256**，启动 20:47:51（由 Muse 在引擎外部重启，本任务未重启） | `Get-Process`、`/health` 200 |
| 生产库备份 | `data/backups/workbench.db.pre-phase6-d1d2-20261122T121800Z.bak`（754 MB） | 已核实存在 |
| GUI 构建 | `npm run build`：theme + main + renderer 全通过；renderer `dist/assets/index-Djm9JMad.js` sha256 `51a5d5bc…`，bundle 内含 `case "online" → "idle"` | 构建日志 |
| GUI 打包 | `electron-builder --win --dir` 因外网下载被墙（`connect ETIMEDOUT 20.6.7.17:443`）失败；改用 `@electron/asar` 离线重打包：保留原 12,264 条目与 node_modules，仅替换新构建的 `dist/`、`dist-electron/`、`package.json` | `evidence-phase6-d1-d2.json` → `deployment` |
| 新 app.asar | 86,163,390 B，sha256 `7F0AD5CC3A25055E4C2EC11EA962A7913990546AFBDD6054C2DDBDF3ED512AC7` | 安装后重新计算一致 |
| 旧 app.asar 备份 | `resources/app.asar.pre-phase6-d1d2-20261122T132905Z.bak`，86,159,212 B，sha256 `916238FF…` | 同目录 |
| GUI 启动 | 21:29:16 以 `--remote-debugging-port=9222` 启动，4 进程，CDP 就绪 | `/json/version` |

### 6.2 D1 live 复测

| 场景 | 结果 | 证据 |
|---|---|---|
| Test B 全新群复跑（研究 + 核查） | **PASS** | 群 `cafb5814-1478-48b8-a456-c562d3177573`：Claude 研究 seq 2（task `bce93a82…`），dsh 独立核查 seq 5（task `658ac687…`，`auth_kind=agent:dsh` 的普通发送）写入 `OVERALL: PASS`；两任务均 COMPLETED / exit 0，dsh 任务日志无 `auto-reply … failed` |
| **D1 live 证据：重测群 auto-reply** | **PASS** | 同群 seq 8（task `d0ab0b0f-825d-4518-9336-f43b49e0cc68`，`request_id=auto-reply:d0ab0b0f…`，走引擎任务收尾路径）：seq 7（Claude，13:35:05）到达时 dsh 读游标为 6、未读=1，13:35:31 的收尾回复（`OVERALL: PASS`）仍成功进群——旧代码会 409；任务 COMPLETED / exit 0，无 `auto-reply … failed` |
| 原群 `f3442a14` seq 8 | **普通发送 PASS（非 D1 路径）** | 用户 seq 6 派发时 dsh 未读 5；dsh 先 `list_chat_messages`（pull-to-read）把游标 0→7，再于 13:36:48 以 `send_chat_message` 发出 seq 8（task `999dcf03…`，`request_id` 为普通 UUID `53fe79e0…`、`auth_kind=agent:dsh`）；发送时未读=0，**旧代码同样会放行**，不构成 D1 修复证据 |

结论：D1 修复在本轮重测群的**真实未读积压**条件下有效（`cafb5814` seq 8：引擎 auto-reply 带着 1 条未读通过，旧代码会 409），收尾结论不再被 409 静默丢弃。原群 `f3442a14` seq 8 是普通发送，不作为 D1 证据（修正依据：Claude 原群 seq 11，2026-11-22 21:42）。

### 6.3 D2 live 复测（I9b）

- 引擎 `chat_status.agents.muse = {status:"online", online:true}`。
- CDP 实测安装版 GUI：群头显示 **「Muse · 待命」**，圆点为 `chat-presence__online-dot`（无 `--off`），不再是「状态未知」+ 离线点。
- 截图：`docs/testing/screenshots/phase6-test-i-09-status.png`。

### 6.4 Test I 复跑

- 结果 **10/11 PASS**（`PHASE6_VIEWPORT=1440x900 node run-test-i.mjs`）。
- 首跑窗口被系统以 1024×768 启动（innerWidth 1008 < 1080 设计断点），I4/I5/I6/I10 测到的是自动收起行为，非持久化回归；固定 1440×900 视口后四项全部 PASS。脚本已支持 `PHASE6_VIEWPORT` 覆盖，默认行为不变。
- **I7 仍 FAIL**：CDP `DOM.setFileInputFiles` 在轮询 `list_chat_files` 前未完成附件落库；修复前首轮同样失败（`evidence-test-i-pre-fix.json`），与 D1/D2 无关，按既有脚本问题记录（发送后核对附件仍可见，见 §3 非缺陷说明）。
- 证据：`docs/testing/evidence/evidence-test-i.json`（新）、`evidence-test-i-pre-fix.json`（修复前）、`evidence-test-b.json`（新）、`evidence-test-b-pre-fix.json`（修复前）。

### 6.5 约束核对

- 本任务未重启引擎（重启由 Muse 在外部完成）；未修改 `engine.env`、GUI token、Task Scheduler；未删除生产数据；未打印 token 明文；未碰 D3/D4。
- 新增测试群与消息全部保留；生产库仅经 MCP 正常写入测试消息。