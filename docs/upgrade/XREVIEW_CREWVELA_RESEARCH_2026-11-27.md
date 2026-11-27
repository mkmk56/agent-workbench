# 交叉评审：CrewVela 第一阶段研究报告（HEAD `1342c00`）

> 评审对象：`docs/research/CREWVELA_RESEARCH_2026-11-27_1342c00.md`（732 行，16 项）
> 被评审提交：`21fac80`（研究正文）+ `da1dee6`（表格与行数修正）
> 评审人：dsh（按“谁都不审自己的代码”交叉评审）
> 评审日期：2026-11-27
> 评审方式：只读文本复核。用 `raw.githubusercontent.com` 按固定 HEAD `1342c006fc84f24ef8a50cf6a266a7b7c298b758` 取源码原文，逐文件核对“文件路径 / 函数名 / 行号”；**未 clone、未下载压缩包、未解压、未构建、未安装、未运行 CrewVela 任何代码**。未修改产品代码，未 push。
> 本评审的结论分级沿用全工程约定：**[源码复核]** = 我亲自读到的文件与行号；**[文档复核]** = 我读到的官方文档原文；**[未复核]** = 受环境限制无法独立验证。

---

## 0. 总 verdict

**PASS。16 项中 16 项 PASS**（其中第 5 项附 1 处勘误、第 6 项附 1 处措辞限定、第 10 项附证据级别说明）。

- 抽样核对 70+ 个文件/行号锚点，覆盖 21 个 CrewVela Rust 源文件、8 份文档、16 个前端组件/样式文件。
- 除第 4 节列出的 2 处小问题外，报告引用的路径、函数名、行号、表数量、行数、体积均与 HEAD `1342c00` 原文一致；`da1dee6` 修正后的 `22 表 / 9,409 / 9,366 / 9,395 / 1,312 行` 我逐项复算，**全部正确**。
- 核心结论——多 Agent 真实独立运行、SQLite schema v9 与 22 张 `ma_*` 表、四条协作链路、GUI 未运行的事实边界——**均站得住**。
- 2 处问题属于文字口径，不改变结论，**不阻断**进入阶段 3（差距分析与升级方案）。

---

## 1. 复核方法与本次环境限制

### 1.1 做法

1. 以固定 HEAD 用 raw 文本取回 22 个 Rust 源文件、8 份文档、5 个前端组件与 `tokens.css`，落盘后按行号定位。
2. 对报告每个“函数名:行号”引用，直接读取该行上下文，确认函数/结构体/常量确实在该位置。
3. 对“数量类”结论（表数、命令数、枚举数、行数、体积）用 `Select-String` 计数或读取文件字节数复算。
4. 对文档引用（README:57、`runtime-cli-communication.md:9-11` 等）读取原文对应行，逐字比对。

### 1.2 限制

- 本机 `api.github.com`、`github.com`、`codeload.github.com` 均解析失败（DNS），只有 `raw.githubusercontent.com` 可用。因此报告 §1.1 的 **git tree 聚合计数**（1,432 blob、138 组件、81 CSS、367 测试、163 `.rs`、`249` 提交）**无法由我独立复算**——这不等于报告写错，只是“未复核”。
- 我没有运行 CrewVela，因此所有“实际运行行为”仍停留在报告自己的 `[推测]/未验证` 级别；本次评审不为其背书，也不因此扣分。

---

## 2. Muse 指定的四个重点：逐项复核

### 2.1 多 Agent 是否真实独立运行（`executor.rs` 调用链）

**结论：源码级成立，报告没问题。** 我沿调用链逐点核对：

| 环节 | 报告引用 | 我的复核 |
|---|---|---|
| 调度入口 | `executor.rs:1557` `start` | ✅ 该行为 `pub fn start(` |
| 项目调度 | `executor.rs:1573` `start_project` | ✅ |
| 调度循环 | `executor.rs:1791` `schedule_until_idle` | ✅ |
| 线程与异常 | `executor.rs:1913-1943` `thread::spawn` + `catch_unwind` | ✅ 1913 起 `std::thread::spawn`，1914 `catch_unwind`，1940 `finish_wakeup` |
| Run 执行 | `executor.rs:2131` `execute_run` | ✅ `pub(super) fn execute_run(` |
| 真实子进程 | `executor.rs:3359-3378` `adapter_for` | ✅ 8 个协作 CLI 各自 Adapter，退役项 `unreachable!`；文件内 35 处 `Command::new(...)` |
| 适配器调用 | `executor.rs:2441-2443` | ✅ `let adapter = adapter_for(...)` → `adapter.execute(&request, cancelled)` |
| 成员级模型被清空 | `executor.rs:2149` `agent.model = None` | ✅ 逐字一致 |
| 会话隔离 | `executor.rs:2412-2440` `RuntimeRequest` | ✅ 字段含 `run_id/cwd/project/task/agent/dependency_artifacts/...` |
| 独立取消 | `executor.rs:1703` `pause`；`2607-2615` `mark_run_stop_unverified` | ✅ |
| 心跳 | `executor.rs:2026-2064` 15s / 120s | ✅ 2034-2042 |
| Pi 模型选择（唯一成员级路径） | `executor.rs:4915-4925` | ✅ 4919 起读 `discussion_model_selection` 并传 `--model` |

“规划者只输出 JSON、成员正文来自各自 Run”也成立：`conversation.rs:2781` 是 `struct PlanDraft`，`execute_discussion_turn` 在 2055，`execute` 在 1999。

### 2.2 SQLite schema v9 与表数

- `store.rs:23` `const SCHEMA_VERSION: i64 = 9;` ✅
- `CREATE TABLE IF NOT EXISTS ma_*` 恰好 **22** 条，表名与报告 §10.1 列表逐项一致 ✅
- `conversation.rs` 9 张 `ma_conversation_*` 表 ✅（报告写“9 表”）
- `delegation.rs` 1 张 `ma_design_delegations` 表 ✅
- `store.rs:41` 数据库路径、`51-53` `busy_timeout/foreign_keys/WAL/synchronous` ✅
- `da1dee6` 把“23 表”改成“22 表（另有 9 + 1）”，**修正正确**。

### 2.3 四条协作链路

| 链路 | 关键源码 | 复核 |
|---|---|---|
| ① 会话定向通信 | `messaging.rs:94 send_command` → `control.rs:565-592 enqueue_messages_durable`、`736 enqueue_human_message` | ✅ 先落盘再进队列，注释与实现一致 |
| ② 公共团队会话 | `conversation.rs:1835 send` → `1856 spawn_round` → `2027 run_discussion` → `2156 run_parallel_chat`（2164 `min(3)`）/ `2238 run_discussion_attempt` | ✅ 并行上限 3；`2255` 交换轮次上限 `(成员数×(max_rounds+1)).min(24)` 逐字一致 |
| ③ 项目任务 DAG | `executor.rs:1791/2131`、`store.rs:2360-2385` 候选 SQL（依赖 done / next_retry_at / `max_concurrency`） | ✅ 2379 `) < a.max_concurrency`；`245-246` 创建时固定为 1 |
| ④ 全自动托管 | `managed_delivery.rs:20-65` 结构体、`761 settle_idle_managed_plan`、`1079 recover_managed_deliveries_at_startup` | ✅ |

另有设计委派 `delegation.rs:220 request_design`、`168-174 can_receive_design`（限 ClaudeCode/Codex）、`256-266` 前置校验，均与报告 §7.5 一致。

### 2.4 GUI 结论是否超出源码证据

- 报告已明确声明“未运行应用”（§1.2）与“GUI 完整视觉未验证”（附录 B.1.4），**没有把组件文件存在当成运行效果**。
- 我抽查的 GUI 事实均有源码支撑：
  - `App.tsx:2500-2516` 左右侧栏 resizer：`role="separator"`、`aria-*`、`tabIndex`、`onKeyDown` 全在 ✅（报告 §11.3 的无障碍描述成立）
  - `App.tsx:1948-2020` 指针拖拽处理 ✅；`rightSidebarOpen`/`sidebarCollapsed` 收放状态 ✅
  - `ResizableConversationComposer.tsx` 存在且含宽高 resize 逻辑 ✅
  - `RightSidebarActivityBar.tsx` 的 tab 类型确为 `multi_agent | files | git | browser | terminal` ✅
  - `ConversationPlanCard / ConversationTaskView / ConversationMemberActivity / TaskRunRecords / TranscriptViewer / GrokExecutionDrawer / ConversationApprovalRequests / ConversationReceiptPopover / ConversationDelegationDetails` 文件均存在 ✅
  - `tokens.css`：`--bg:#151515`、`--accent:#d97757`、圆角 4/6/8/9/13px ✅
- 唯一保留：§1.1 的“138 组件 / 81 CSS”与 §11.4 的“138 个组件文件”属 tree 聚合计数，本机无法复算（见 §5）。

---

## 3. 16 项逐项 verdict

| # | 项 | 报告关键结论 | 我的复核摘要 | Verdict |
|---|---|---|---|---|
| 1 | 项目简介 | Tauri 2 + React + Rust；8 个 Agent 系列；Beta；未签名 NSIS / ad-hoc DMG | README:79-86 表格 8 行、:11 `0.1.0 Beta`、:152-153 签名说明，逐字一致 | **PASS** |
| 2 | 技术栈 | React 18.3 / TS 5.6 / Vite 6.4；tauri 2；rusqlite 0.40.1；portable-pty 0.8；keyring 3 | `package.json` 与 `src-tauri/Cargo.toml` 逐项一致（`=2.0.0` 的 clipboard 等细节也对） | **PASS** |
| 3 | 架构图 | 前端单一 `App.tsx` 状态机、Rust 装配层、`multi_agent` 核心、8 Adapter、SQLite/JSON/outbox/worktree | 模块名与 `mod.rs`、`lib.rs`、目录结构一致；图中“最终以 SQLite 为准”成立 | **PASS** |
| 4 | 核心模块结构 | 16 行模块表 + 关键入口 | 所有模块文件存在；`domain.rs:52 structs / 19 enums` 计数正确 | **PASS** |
| 5 | Agent 执行机制 | 真实独立运行；调度/线程/取消/心跳/重试/验收；`agent.model=None` | 见 §2.1，调用链逐点命中；**1 处勘误：Run 状态清单**（§4.1） | **PASS（附勘误）** |
| 6 | 多 Agent 协作机制 | 四条链路 + 设计委派 + 冲突/失败重分配 | 见 §2.3，行号全部命中；**1 处措辞需限定：“每个 Run 独立 cwd”**（§4.2） | **PASS（附限定）** |
| 7 | 消息通信机制 | 两条路径；先落盘再投递；`queued≠delivered≠read≠replied`；Pi 特殊收件箱 | README:57、`runtime-cli-communication.md:7/9-11/19/23/29`、`control.rs:565-592` 全部一致 | **PASS** |
| 8 | 任务调度机制 | 每项目一调度器；候选 SQL；1 活跃 Run/Agent；唤醒幂等；重试退避；静默期 | `executor.rs:1791/1961-1970/1975-1985/2026-2064`、`store.rs:1155/2360-2385` 全部命中 | **PASS** |
| 9 | 状态持久化机制 | `multi-agent.db`、v9、22 表、WAL、`Arc<Mutex<Connection>>`、恢复 | 见 §2.2，全部正确 | **PASS** |
| 10 | GUI 设计分析 | 可收起/拖拽/键盘侧栏；多 Agent 工作区组件；tokens；未运行 | 见 §2.4；未运行已自标；聚合计数未复核 | **PASS（证据级别已注明）** |
| 11 | 核心代码调用链 | §12.1-12.5 五条链 | `conversation.rs:1835/1856/2027/2156/2238`、`executor.rs:1557/1573/1791/2131/2441`、`bridge.rs:245/326`、`messaging.rs:94`、`control.rs` 全部一致 | **PASS** |
| 12 | 关键源码索引 | 约 30 个文件 + 行数/体积 | 行数复算：9,409 / 9,366 / 9,395 / 3,491 / 1,904 / 1,458 / 1,312 / 1,129 / 714 / 1,019 / 4,667 / 741 / 2,076 / 3,143 / 2,862 / 1,783 / 365；体积：`App.tsx` 139 KB、`lib.rs` 425 KB、`tokens.css` 15 KB、`runtime-cli-communication.md` 8.9 KB 等均与报告一致 ✅；未读的 `ai_memory*/skill_center` 已声明 | **PASS** |
| 13 | 可复刻功能清单 | P0/P1/P2 + 不建议照搬 | 每条都能对应到报告已核实的源码机制；属判断项，依据充分 | **PASS** |
| 14 | 值得改进的设计 | 10 条 | 1-9 条均有源码佐证（如 `max_concurrency` 固定 1 在 `store.rs:245`）；第 10 条为 README 文档事实 | **PASS** |
| 15 | 技术风险 | 10 条 | 终端注入、停止未确认、Bridge 攻击面（`bridge.rs:95` 绑定 `127.0.0.1:0`）、单写连接均有源码依据；数据增长一条已标“推测” | **PASS** |
| 16 | 对现有项目的升级价值 | 5 吸收 / 3 谨慎 / 6 步顺序 | 均为基于前 15 项的建议，未冒充事实；与阶段 2 审计的差距方向一致 | **PASS** |

**汇总：16 PASS，0 FAIL，0 存疑。** 2 处文字问题见下节，不影响 verdict 档位。

---

## 4. 勘误与措辞限定（不阻断）

### 4.1 §6.4 Run 状态清单不准确（唯一事实性小错）

报告写：Run 状态含 `queued/starting/running/waiting_input/waiting_approval/stopping/unconfirmed/failed/cancelled`。

源码实际（`domain.rs` 的 `pub enum RunStatus`）：

```text
Queued, Starting, Running, WaitingInput, WaitingApproval,
Succeeded, Failed, TimedOut, Cancelled, Interrupted
```

- **没有** `stopping`、`unconfirmed` 两个枚举值；“停止未确认”是 `session_locator.stopUnverified` 标志 + `mark_run_stop_unverified`（`executor.rs:2607-2615`），不是 Run 状态。
- 漏写了 `succeeded / timed_out / interrupted`。
- 建议改为：“Run 状态 `queued/starting/running/waiting_input/waiting_approval/succeeded/failed/timed_out/cancelled/interrupted`；另有独立于状态机的 `stopUnverified` 标志用于停止未确认隔离。”

### 4.2 §6.2 第 3 点“每个 Run 有独立 cwd”需要限定

- `executor.rs:2179`：`task.workspace_mode = if native_discussion { WorkspaceMode::SharedWrite } else { ... }` —— **原生讨论轮次强制 SharedWrite**，与项目共享工作目录。
- `executor.rs:1855-1859`：`SharedWrite`（或非 Git 的 Worktree）走全局独占写槽，但仍是同一 cwd。
- 报告 §7.3/§9.2 自己也写了“共享写会串行”，所以结论不冲突，只是这一句过度概括。
- 建议改为：“项目写任务默认独立 Worktree / 只读快照；讨论与 SharedWrite 任务共享项目工作目录，用独占写槽串行。”

### 4.3 §15 #5 / §1.3 对 `arch-report.md` 的“21 组件”表述

`docs/arch/arch-report.md:3` 自述“32 个模块 · 37 条依赖边”，其 mermaid 图实际 **21 个节点**（7 前端 + 14 后端）。报告说“只描述 21 个组件”在“图示节点”意义上正确，但与该文件自称的 32 模块并存时容易误读。建议写成“图示 21 个节点（文件自称 32 模块）”。

### 4.4 非问题但建议标注来源

§1.1 的 1,432 blob / 138 组件 / 81 CSS / 367 测试来自 git tree（报告已写方法）。建议在表格下补一句“计数来源：`git/trees/{HEAD}?recursive=1`，评审环境不可复算”，方便后人对账。

---

## 5. 本次评审“未复核”清单

| 项 | 原因 |
|---|---|
| git tree 聚合计数（1,432 blob、138 组件、81 CSS、367 测试、163 `.rs`、顶层分布） | 本机 `api.github.com` DNS 不可达，只有 raw 可用 |
| 249 次提交、默认分支等仓库元数据 | 同上；HEAD sha 由任务给定，raw 按该 sha 取文件成功，说明 HEAD 存在 |
| “8 个 Runtime 的真实模型闭环”“并行 3 成员稳定性”“终端注入成功率” | 未运行 CrewVela（遵守只读约束） |
| 安装包签名/公证 | README 自述，未下载安装包 |
| GUI 实际视觉与响应式表现 | 未运行应用；仅核到组件与样式源码 |

这些项与报告附录 B.1 的自述范围一致，**没有发现“报告把未验证写成已验证”**。

---

## 6. “三类结论”标注合规性抽查

- **[源码]** 段落均带文件与行号，抽查命中率见 §3。
- **[文档]** 引用（README:57/164、`docs/architecture.md:26`、`docs/collaboration-conversation.md:17`、`docs/model-assignments.md:1` 的历史说明）逐字可查。
- **[推测]** 抽查 4 处：§7.6“自动改派”、§11.5“列宽不可调”、§16.8“数据增长无清理”、附录 B —— 均显式写了“推测/未验证”，未混入事实陈述。
- 唯一的“事实口径错误”是 §4.1 的状态清单，属枚举记忆偏差，不是把推测写成事实。

---

## 7. 给 Claude 的修改建议（不阻断，可随阶段 3 一并处理）

1. 修正 §6.4 Run 状态清单（§4.1）。
2. 给 §6.2 第 3 点加 SharedWrite/讨论的限定（§4.2）。
3. `arch-report.md` 的“21”写明是图示节点（§4.3）。
4. §1.1 计数补“来源：git tree @1342c00，本机评审不可复算”（§4.4）。

---

## 附录：本次复核锚点（节选，均为 `[源码复核]`）

| 文件 | 核对锚点 | 结果 |
|---|---|---|
| `executor.rs` | 30、33、1186、1557、1573、1791、1855-1859、1873-1886、1913-1943、1961-1970、1975-1985、2026-2064、2131、2149、2412-2440、2441-2443、2607-2615、3219、3359-3378、4919-4925 | 全部命中；`Command::new` 35 处 |
| `store.rs` | 23、41、51-53、245-246、620、1155、1294、2360-2385、2837；22×`CREATE TABLE ma_*` | 全部命中 |
| `conversation.rs` | 1-3、406-408、1835、1856、1917、1999、2027、2038-2044、2055、2156-2164、2238、2244-2255、2781、2934-2942、3155 | 全部命中（10 分钟 = `default_duration()=600`） |
| `domain.rs` | 3-77、39-43、48、298-322；52 structs / 19 enums | 命中；RunStatus 清单见 §4.1 |
| `bridge.rs` | 28-43、95、245、326、659 | 全部命中 |
| `delegation.rs` | 168-174、220、256-266 | 全部命中 |
| `managed_delivery.rs` | 20-65、761、1079 | 全部命中 |
| `governance.rs` | 801 | 命中 |
| `control.rs` | 96-306（MessageKind/QueuedMessage/DeliveryRecord/CommunicationDelivery）、565-592、736 | 全部命中 |
| `messaging.rs` | 94 | 命中 |
| `runtime.rs` | `DEFINITIONS: [RuntimeDefinition; 9]` | 命中 |
| `coordinator.rs` | 18-19（60s/60s） | 命中 |
| `lib.rs` | 286×`#[tauri::command]`、9,409 行 | 命中 |
| `App.tsx` | 446-520、1948-2020、2500-2516；139 KB / 2,876 行 | 命中 |
| `tokens.css` | `--bg:#151515`、`--accent:#d97757`、4/6/8/9/13px | 命中 |
| `conversation_activity.rs` | 1（“never reasoning text or arbitrary command/tool output”） | 命中 |
| README / docs | 57、79-86、152-153、164；`architecture.md:26`；`runtime-cli-communication.md:7/9-11/19/23/29`；`collaboration-conversation.md:17`；`model-assignments.md:1` | 命中 |

---

## 结论

**总 verdict：PASS。** Claude 的第一阶段报告在“可复核性”上高于一般研究文档：70+ 个行号锚点中仅 1 处枚举清单有偏差、1 处措辞过度。报告对“未运行”的边界交代清楚，推测标注合规，可以放心作为阶段 3（差距分析/升级方案）的事实输入。

不阻断项：修正 4 处文字后即为定稿。

*本评审未修改产品代码、未安装/替换 app.asar、未 push、未重启引擎；CrewVela 仅以 raw 文本读取，未执行其任何代码。*