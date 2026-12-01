# CrewVela 升级工程：对比 + 升级计划 + 决策清单（定稿 v1）

> **性质：定稿 v1，18 条决策已由老大 2026-11-27 确认。** 由 Muse 的助手起草。
> **起草日期**：2026-11-27
> **定稿日期**：2026-11-27
> **唯一来源**：MOG 仓库 `C:\Claude\agent-workbench` 中已有的两份报告 + 两份交叉评审 + 待确认清单 + 总控文件。本文档未访问 github.com/token-hunter/CrewVela，未读其源码，所有 CrewVela 引用均转引自研究文档并注明出处。
> **基线**：我方分支 `gui/group-chat-upgrade`，审计基线 `76e1194`（产品代码此后未变，交叉评审已核实 `git diff 76e1194 HEAD -- src gui/electron gui/src` 为空）；当前 HEAD `8d6a69c`，领先远程 39 笔（未 push）。CrewVela 研究 HEAD `1342c00`。
> **阶段编号说明**：本文档按用户原提示的 7 个阶段排（Phase 0–7）。总控文件 `UPGRADE_MASTER_PLAN.md` 用的是另一套编号（阶段 0–5）：总控阶段 3（差距分析）≈ 本定稿；总控阶段 4（决策）≈ 本定稿 §3；总控阶段 5（实施）≈ 本定稿 Phase 1–7。两者映射关系已在本节注明，避免混淆。

---

## 0. 已验证事实（小结）

| 项 | Verdict | 出处 |
|---|---|---|
| Claude 第一阶段研究：CrewVela 源码级深度研究，732 行，16 项 | **PASS**（16/16，附 3 处不阻断勘误） | 研究报告 `docs/research/CREWVELA_RESEARCH_2026-11-27_1342c00.md`，提交 `21fac80`，勘误 `da1dee6`；交叉评审 `docs/upgrade/XREVIEW_CREWVELA_RESEARCH_2026-11-27.md`（dsh，v2） |
| dsh 第二阶段审计：现有项目全面审计，629 行主报告 + 架构图 + 证据 + 13 个待决策问题 | **PASS**（附 errata；R1–R31 为 30 PASS + R16 存疑） | 审计报告 `docs/upgrade/AUDIT_2026-11-27_76e1194.md`，提交 `89b7e9b`，补正 `007625f`、`4172ed7`；交叉评审 `docs/upgrade/CROSS_REVIEW_AUDIT_2026-11-27.md`（Claude，v2） |
| 核心事实 1：多 Agent 真实独立运行 | **成立**。CrewVela 8 个协作 Runtime 各起真实子进程；我方 Claude/dsh 各为独立 CLI 子进程 | 研究 §6.2（`executor.rs:3359-3378` `adapter_for`，26 处 `Command::new`）；审计 §4.1–§4.4（claude 212 task / dsh 163 task）；交叉评审双方复核通过 |
| 核心事实 2：三个最高优先级缺陷 | **全部成立**（逐条核到源码行）。R1 并发槽泄漏、R2 空结果判成功、R3/R4 取消不可证实 | 审计 §7（R1–R4）；交叉评审 §3（R1/R2/R3/R4 行号与结论均无错） |
| 核心事实 3：Muse 无本地执行器 | **属实**。Muse 是引擎外编排器，149 条消息全部无 task_id（复核时 151 条，仍全部无 task_id） | 审计 §4.1–§4.4；交叉评审 §4（`src/scheduler.js:11`、`src/tools.js:279-302`） |
| 测试基线（可复现） | 后端 typecheck 0 错；后端测试 164/163/1（唯一失败为既有 P0-1 环境项）；GUI typecheck 0 错；GUI 测试 181/181；GUI build PASS | 审计附录 C；`docs/testing/AUDIT_EVIDENCE_2026-11-27.md`；交叉评审 §2（v2 重跑一致） |
| 缺陷清单规模 | R1–R31 共 31 条；功能六分类 95 条（稳定 28 / 有问题 34 / 只有 UI 4 / 已规划 7 / 缺失 10 / 需重构 12） | 审计 §3、§7；交叉评审 §5、§7（计数精确成立） |
| 结论卡未进群的原因 | epoch 3 的 agent 消息预算（20 条）已满（claude 17 + dsh 3），两份报告的结论卡均被拒，verdict 只写在任务记录里 | 审计 R31；交叉评审 §5 R31 实况复核（`messages.js:791-803`、`store.js:1291-1296`） |

**本文档的证据等级约定**（沿用工程约定）：[源码验证] / [实测] / [文档确认] / [推测]。凡写「推测」处均已标注，未把推测写成事实。凡引用 CrewVela 源码行号，均转引自研究文档（研究者本人用 raw 文本读到）；本文档作者未直接读 CrewVela 源码。

---

## 1. 对比表：CrewVela vs 现有项目

结论档位说明：**采纳** = 值得做，排进升级计划；**借鉴** = 思路/局部做法值得学，不整体照搬；**已有** = 我们已有同等或更强的能力，只需补缺口；**不采纳** = 本轮不做（附理由）。

### 维度 1：整体架构

| # | 子项 | CrewVela 做法 | 我们现状 | 结论 |
|---|---|---|---|---|
| 1.1 | 桌面技术栈 | Tauri 2 + React 18.3 + TS 5.6 + Rust；前端单一 `App.tsx` 主状态机（139 KB），后端 `lib.rs` 装配层暴露 286 个命令（出处：研究 §2、§3、§4） | Electron 44 + React 19 + Vite；Node MCP 引擎（`src/` 26 文件）+ Electron 壳 + React 渲染器；60 个 MCP 工具（出处：审计 §1.1、§2；架构 §1） | **不采纳**整体迁移。Electron 已投产，Phase A/B 刚落地，换 Tauri 等于重写桌面壳与引擎，成本远大于收益。 |
| 1.2 | 后端形态 | Rust 单体 + SQLite（`multi-agent.db`，schema v9）；调度器以 DB 为事实源，内存只作并发槽位（出处：研究 §6.4、§10.1） | Node 单进程 + SQLite（`workbench.db`，schema v9）；单进程单写者假设，内存队列 + 进程内限流（出处：审计 §2；架构 §8） | **借鉴**。保持 Node 单进程（多实例明确不在本轮，审计 E1）；吸收“DB 为事实源、内存只作并发槽位”的表述，Phase 1 引入租约/心跳时按此原则设计。 |
| 1.3 | 编排位置 | 编排在本地 Rust 进程内：`MultiAgentSupervisor` 每项目一调度线程（出处：研究 §9.1） | Muse 在引擎外（外部编排器），Claude/dsh 为本地子进程；Muse 唤醒延迟由外部轮询决定（出处：审计 §4.1；交叉评审 §4） | **采纳**（Q3 已定 B：给 Muse 建本地 runtime，替代心跳上报方案；见任务卡 4.4）。 |
| 1.4 | 模块规模警示 | `lib.rs` 9,409 行、`executor.rs` 9,366 行、`store.rs` 9,395 行；286 个命令集中装配（出处：研究 §13、§15 #4；XREVIEW §3 #12 复算一致） | `store.js` 3,139 行、`tools.js` 1,748 行；60 个工具已按服务层拆分（出处：架构 §3.1） | **不采纳**（反面教材）。新代码按域拆模块，单文件控制规模；Phase 1 拆 `scheduler.js` 时以此为戒。 |

### 维度 2：Agent 执行引擎（独立性 / 调用链）

| # | 子项 | CrewVela 做法 | 我们现状 | 结论 |
|---|---|---|---|---|
| 2.1 | 独立性 | 每成员绑定真实 Runtime，`adapter_for(kind)` 返回对应 Adapter；每任务/轮次一个独立 Run 与线程（`thread::spawn` + `catch_unwind`）；每 Run 独立 cwd（Worktree/只读快照/隔离消息目录）；文件内 26 处 `Command::new(...)`（出处：研究 §6.2；XREVIEW §2.1 逐点复核） | Claude/dsh 各为独立 CLI 子进程，每任务一个，独立 task/session/execution 行；Muse 外部，无本地执行器（出处：审计 §4.1–§4.4；交叉评审 §4） | **已有**（Claude/dsh 独立性已证实）+ **采纳**补缺口：dsh 无结构化结果/无原生 resume（审计 B7/R20）、Muse 可观测性（Q3 已定 B）、per-task cwd（Q4 已定 C）。 |
| 2.2 | 调用链 / 可审计性 | `execute_run` → `adapter.execute` → ACP 子进程/PTY/CLI JSON → 验收命令 → Git 检查点/内容哈希 → `finalize_successful_run`；每 Run 有 `run_id/task_id/agent/cwd`（出处：研究 §6.3、§6.7） | 调用链已建立：发起人 → 调用方式 → 引擎内路径 → 是否成功 → 结果来源（出处：审计 §4.2）；Claude 解析 stream-json `result`，dsh 只读 stdout 全文 + 退出码（出处：审计 §4.1） | **采纳**。把“Run 是一等公民”落地：Run/attempt/lease/heartbeat/stop state/acceptance/session locator 建模进 DB 与 UI（研究 §17.1 #1）；先修 R2（执行器显式结果事件）。 |
| 2.3 | 模型路由 | `execute_run` 开头执行 `agent.model = None`；CLI 协作运行使用各 CLI 自己的默认/全局配置，**不保证成员级模型路由**；只有 Pi 原生路径读 `discussion_model_selection` 传 `--model`（出处：研究 §6.8；XREVIEW §2.1） | Claude/dsh 各走自己的网关配置（DeepSeek 网关 / DashScope）；per-agent 模型未在引擎层建模 | **采纳**（Q14 已定 B：引擎层建模 per-agent 模型，启动层显式传参并记录；见任务卡 2.6）。 |
| 2.4 | 并发模型 | 每 Agent 最多 1 个活跃 Run（`max_concurrency` 创建时固定为 1）；跨 Agent 可并行；讨论并行上限 3（出处：研究 §9.2；`store.rs:245-246`） | 全局 `maxParallel` 4，dsh 另限 2；同 session 可并发 `--resume`（R10/B6）；`setSessionId` 不同步 `sessions` 表（出处：审计 §7 R10） | **借鉴**。保留全局 4 + dsh 2，不采纳“固定为 1”（字段形同虚设是 CrewVela 自身缺陷，研究 §15 #3）；修 R10（session 级互斥 + `setSessionId` 同步 sessions 表）。 |

### 维度 3：多 Agent 协作机制

| # | 子项 | CrewVela 做法 | 我们现状 | 结论 |
|---|---|---|---|---|
| 3.1 | 定向消息 | `crewvela send --to <id> --body` → 持久化队列 → PTY/ACP 投递；项目内私信有可见范围（只对发送/接收任务可见，不进公共会话）；不要求先经过 LLM 规划（出处：研究 §7.1、§8.1） | `send_chat_message` → 单事务落库 → `deliverChatActions` → 活动任务 queued 或新建任务；@提及触发 wake（出处：审计 §5.1；架构 §4.1） | **已有**主链路；**借鉴**“私信可见范围”概念（远期：群聊消息分可见范围，现阶段不做）。 |
| 3.2 | 公共团队会话 | 讨论/交换/并行三种模式；轮次、回复对象、10 分钟硬上限、交换最多 `(成员数×(max_rounds+1))` 且 ≤24、并行 3 线程；**只注入显式公开消息**，私信/思考/无关历史不进群聊上下文（出处：研究 §7.2；`conversation.rs:2156-2255`） | 群聊 + @提及 + wake；上下文注入最近 30 条/6000 token，无轮次/回复对象建模；裁剪后仍推进已读游标，被裁历史永久不可见（R5/B4）（出处：审计 §5.2、§7 R5） | **采纳**。“只注入公开消息”与“轮次/回复对象”是 Phase 2 任务；先修 R5（游标只推进到实际注入的最大 seq）。 |
| 3.3 | 项目任务 DAG | 任务按 `dependsOn` 形成 DAG，依赖未 `done` 不调度；写入范围重叠必须用依赖串行，否则计划被拒；Reviewer 只读、按基线提交审查（出处：研究 §7.3；`conversation.rs:2934-2942`） | 无 DAG、无依赖、无 Reviewer 角色；任务是扁平的 `task_start`（出处：审计 §3.4 D6、§3.5 E 类） | **采纳**（Phase 3）。计划 → 确认 → 任务 DAG 是升级核心能力之一，但依赖 Q4 已定 C（worktree）与 Q1 已定 B。 |
| 3.4 | 全自动托管 | Planner → Engineering → Review → Integration；宿主执行验收命令后合并；3 次规划尝试上限；失败/不确定终态停止重复派单（出处：研究 §7.4；`managed_delivery.rs`） | 无 | **采纳**（Q17 已定 B：做完整托管全流程，见全自动托管阶段说明；依赖 3.1–3.4）。 |
| 3.5 | 设计委派 | 执行中成员向同项目、已授权、支持只读设计的另一成员请求“设计”；目标只能是 ClaudeCode/Codex；源任务必须 Worktree；不能自我委派（出处：研究 §7.5；`delegation.rs:168-315`） | 无 | **不采纳**（本轮）。低优先级，待托管落地后再评估。 |

### 维度 4：通信与调度

| # | 子项 | CrewVela 做法 | 我们现状 | 结论 |
|---|---|---|---|---|
| 4.1 | 消息持久化与回执语义 | **持久化先于发布**：直接协作/自动化/广播先整批落盘，再进可投递队列；`send` 成功 = 已持久化排队，**不是已读/已回复**（README:57）；request id 去重（出处：研究 §8.2；XREVIEW §3 #7） | 单事务落库（epoch + seq + message + deliveries + files）、每 chat seq 单调、`client_msg_id` 幂等、投递状态机 + 退避 + 死信（出处：审计 §5.1、A4–A6；架构 §5） | **已有**主链路；**采纳**补语义缺口：R5 游标语义、R3 队列取消通知、R31 epoch 预算阻断结论（Q13 已定 B+C）。 |
| 4.2 | 投递条件 | 目标必须“输入就绪”；就绪/忙碌/权限菜单靠**终端屏幕文本与 hook 识别**，CLI 版本升级可能破坏；Pi 有私有 `-e` 扩展读独立收件箱（出处：研究 §8.2、§8.4、§15 #1） | 活动任务 → queued，否则新建任务；无终端注入（出处：审计 §5.1） | **采纳**（Q18 已定 B：仅结构化投递失败时启用 PTY 兜底，见任务卡 2.7；不作为主路径）。 |
| 4.3 | 调度器 | 每项目一调度线程；候选 SQL（ready / 依赖 done / `next_retry_at` 到期 / `max_concurrency`）；1h 租约 + 15s 心跳；进程崩溃后 `recover_expired_leases` 回收（出处：研究 §9.1–§9.3、§10.3） | 内存队列 + `pump`/`launch`，全局 maxParallel 4；wake 15 分钟无输出看门狗（仅 wake 任务）；30min 超时；无租约/心跳（出处：审计 §7 R1、R21；`src/scheduler.js`） | **采纳**。租约/心跳/停止未确认是 Phase 1 核心；顺序：先修 R1（槽泄漏）再引入租约，避免在漏槽的调度器上叠加状态机。 |
| 4.4 | 取消语义 | `pause` 置位取消旗标、等待调度器退出（≤5s）、运行中 Run 保留为可继续；停止未确认（`UnverifiedStop`）冻结、禁止自动重试、要求人工核对（出处：研究 §9.4；`executor.rs:1703-1769`、`2607-2615`） | 立即返回 CANCELLED，taskkill 失败被吞，5s 兜底只改状态不再 kill；队列取消不通知消息层（R3/R4）（出处：审计 §7 R3、R4；交叉评审 §3） | **采纳**。按 CrewVela 模式重做取消：确认后置终态 + kill 结果回报 + 二次强杀 + stopUnverified 冻结（Q2 已定 C）。 |
| 4.5 | 队列策略 | `ma_wakeups` + `idempotency_key`，`claim_task_wakeup` / `finish_wakeup` 防重复消费（出处：研究 §9.3） | 队列无上限、无排队超时、无位置查询（R22/Q12）；排队消息失败后仍自动外发（B17）（出处：审计 §7 R22、§3.2 B17） | **采纳**。加 Q12 的上限 + 排队超时 + 失败即停并提示（Q12 已定 B）。 |

### 维度 5：状态持久化

| # | 子项 | CrewVela 做法 | 我们现状 | 结论 |
|---|---|---|---|---|
| 5.1 | SQLite | `multi-agent.db`，schema v9；`store.rs` 22 张 `ma_*` 表（另有 `conversation.rs` 9 表、`delegation.rs` 1 表）；WAL；`Arc<Mutex<Connection>>` 串行化；`busy_timeout` 5s（出处：研究 §10.1；XREVIEW §2.2 复核 22 表逐项一致） | `workbench.db`，schema v9，**35 张用户表**（审计附录 B 标题写 36、实列 35 个名字，交叉评审 §9.1 已证实）；WAL；单进程单写者；logs 表 145 万行 / 876 MB 无保留（出处：审计 §7 R6；交叉评审 §6） | **已有**（两个项目的 schema v9 同名纯属各自演进，无继承关系）；**采纳**：日志移出/分区 + 保留策略（Q5 已定 C + 90 天）；**不采纳**“所有状态塞一个 SQLite 连接 Mutex”的写法（研究 §14 不建议照搬）。 |
| 5.2 | 恢复 | 启动时回收过期租约、恢复托管交付、检查未确认停止；**不盲目重放旧轮次**（出处：研究 §10.3） | 重启 reconcile：非终态任务标失败 + 投递重放（A13）；wake `replayThrottled` lookback `max(2h, 6 intervals)`（出处：审计 A13、A14；架构 §4.2） | **已有**恢复机制；**借鉴**“不盲目重放旧轮次”与“停止未确认隔离”的表述，纳入 Phase 1 验收标准。 |
| 5.3 | 共享记忆 / 知识 / Skill | 可选本地共享记忆（`ai_memory*.rs`）、知识文档（`ma_knowledge_documents`）、Skill 中心/市场（`skill_center.rs`）（出处：研究 §5、§10.1） | 无共享记忆；Skill 靠各 CLI 原生目录；记忆靠各 agent 自身会话 | **不采纳**（本轮）。超出升级范围，列为远期可选项。 |

### 维度 6：GUI 与交互

| # | 子项 | CrewVela 做法 | 我们现状 | 结论 |
|---|---|---|---|---|
| 6.1 | 布局与可调性 | 高密度 IDE 式：左右侧栏可收起、指针拖拽 + 键盘方向键调宽、宽度偏好保存；终端网格；右侧 Files/Git/Browser/Terminal/Multi-Agent 面板；工作区标签（出处：研究 §11.1–§11.2；`App.tsx:446-520`、`1948-2020`、`2500-2520`） | nav rail + 会话侧栏（260–480px 可拖/折叠/键盘/持久化）+ 任务检查器（320–760px）；成员抽屉固定 360px；结论流不可调；阅读列固定 800px（出处：审计 §6.1–§6.2） | **借鉴**。主聊天两栏已达标；成员抽屉/结论流复用拖拽是 Phase 5 任务（Q11 已定 B）；不照搬“终端网格”（我们无终端面板）。 |
| 6.2 | 身份与状态诚实 | 每条成员消息关联轮次、回复对象、Task/Run、真实成员；空输出、失败、超时、未确认停止都显示真实状态，不用固定话术冒充 Agent（出处：研究 §11.3；`docs/collaboration-conversation.md:17`） | 内置四方身份清晰（气泡 token + 对比度）；配对 agent 塌成 unknown 且不可 @（R15/Q7）；Muse HUD 假 working（R14/B9）；“UI 显示成功、实际失败”4 条路径中 **3 条成立**（R16 子项②已证伪，见 §4 矛盾点 4）（出处：审计 §6.3–§6.6；交叉评审 §8.3） | **采纳**。Q7 配对身份、R14 HUD 按 agent 过滤、R2/B10/B11 假成功路径修复是 Phase 5 重点。 |
| 6.3 | 执行过程可见性 | `TaskRunRecords` / `TranscriptViewer` / `GrokExecutionDrawer` + 成员活动（工具种类/状态/路径）；活动**刻意不暴露原始工具输出**，利于隐私、不利于深度排障（出处：研究 §11.2、§11.5；`conversation_activity.rs:1`） | 日志三流 + 任务元数据可查；**结构化 tool-call 视图缺失**（E5/D5）；Claude 的 stream-json 里其实含有 `tool_use`，但 GUI 不解析（出处：审计 §6.5） | **采纳**。结构化 tool-call 时间线是 Phase 4 核心任务；借鉴 CrewVela“默认只记元数据、原始输出按需展开”的隐私取舍。 |
| 6.4 | 设计系统 | Token 层：近黑中性底 `#151515`、微暖抬升面、陶土强调色 `#d97757`、克制状态色、小圆角 4/6/8/9/13px；81 个 CSS 按功能域拆分（出处：研究 §11.4；`tokens.css`） | Premium Matte Black 方案 A（纯黑底 `#090A0B`、玻璃卡片/侧栏/锁定态，2026-11-26 已决策）；token 层已落地（出处：审计 §6.1；总控文件） | **已有**。设计语言已定（方案 A + 玻璃决策），不采纳 CrewVela 的陶土色与 token；借鉴“按功能域拆 CSS”（我们 `styles/` 已拆分，保持）。 |

### 维度 7：可观测性 / 测试

| # | 子项 | CrewVela 做法 | 我们现状 | 结论 |
|---|---|---|---|---|
| 7.1 | 日志与事件 | `ma_run_logs` + `ma_runtime_events` + `ma_events`；活动元数据公开化（出处：研究 §10.1、§11.3） | logs 表 + 文件日志 + `task_logs` 三流；日志写放大（每行 3 写）、无保留；`updateTask` 刷新 `last_activity_at` 导致 STALE 不可达（R6/R12）（出处：审计 §7 R6、R12） | **采纳**。Phase 4：日志存储改造（Q5 已定 C + 90 天）+ 心跳与 `last_activity_at` 分离（R6/R12）。 |
| 7.2 | 测试 | 367 个测试文件（Node `--test` + 隔离 IPC 的 UI 夹具 + 假 PTY + 可注入执行器）+ Rust `#[test]`（出处：研究 §1.1、§3.3；XREVIEW §1.2 v2 复算一致） | 后端 164 用例（163 pass）+ GUI 181 用例（全过）；GUI 全纯函数、无组件/E2E；后端无真实执行器 spawn 集成测试（R30，措辞见 §4 矛盾点 11）；CI 无 typecheck/test 门禁（R19/Q9）（出处：审计 §7 R19、R30；证据文档） | **采纳**。Phase 7：补真实 spawn 集成测试 + GUI 组件测试 + CI 门禁（Q9 已定 A）；借鉴“隔离 IPC 的 UI 夹具 + 可注入执行器”的测试方法。 |
| 7.3 | 审批 | Ask/Allow/Deny 三档 + 统一干预中心卡片（出处：研究 §5；`approvals.rs`） | 审批门默认关；chat 内 once/session/deny；`mode: agent-honored`，引擎无法检查执行器内部命令（R/Q6）（出处：审计 §3.2 B 类、Q6） | **借鉴**。审批中心 UI 值得做（Phase 5）；强制力问题 Q6 已定 B（shell 代理/命令拦截，见任务卡 5.4）。 |
| 7.4 | 自动化 | Once/Interval/Daily/Weekly/Cron/SessionEvent 触发；`max_runs`、`max_consecutive_failures`、`overlap_policy`（出处：研究 §5；`automation.rs:35-60`） | wake 事件 + 外部 cron；无内置自动化触发器（出处：审计 §1.1） | **不采纳**（本轮）。P2 增强，远期再评估。 |

**对比小结**：7 个维度、29 条子项中，结论分布（按每行主结论计）为：采纳 14 条、借鉴 4 条、已有 6 条、不采纳 5 条。其中 2.1、3.1、4.1、5.1、5.2、6.4 六行为复合结论（已有 + 采纳/借鉴，附补缺口任务）。最值得吸收的 5 件事与研究报告 §17.1 一致：“Run 是一等公民”、真实证据链、持久化消息队列 + 明确回执语义、公共会话只注入公开消息、按 Run 授权的最小 MCP 桥——其中前 3 件已排进 Phase 1–2，第 5 件排进 Phase 3，第 4 件的“公开消息过滤”排进 Phase 2。

---

## 2. 升级计划（按用户原提示 7 个阶段）

> **进入实施的前置条件**（总控 §4、审计 §10.2）：Q1（成功定义）、Q2（取消语义）、Q5（日志保留）已于 2026-11-27 确认，Phase 1 可直接开工；**先修三个高危（R1/R2/R3/R4），再谈功能扩展**。Phase 1 的 1.1–1.3 为 P0，必须最先做。
> **负责人约定**：Claude = 后端/引擎；dsh = 前端/GUI；交叉评审 = 对方复核（谁都不审自己的代码）；Muse = 总控/验收。所有任务卡默认“只改本地分支、不 push、不重启引擎、不安装”，部署与发布另行决策。
> **验收基线**（本轮已建立，可复现）：后端 typecheck 0 错、后端测试 164/163/1（唯一失败为既有 P0-1 环境项）、GUI typecheck 0 错、GUI 测试 181/181、GUI build PASS。任何阶段结束时不得低于该基线。

### Phase 0 — 审计调研（✅ 已完成）

| 内容 | 状态 | 产出 |
|---|---|---|
| CrewVela 源码级深度研究（16 项） | ✅ 完成，PASS | `docs/research/CREWVELA_RESEARCH_2026-11-27_1342c00.md`（`21fac80`，勘误 `da1dee6`） |
| 现有项目全面审计（架构/六分类/三个特别检查/R1–R31/Q1–Q13） | ✅ 完成，PASS | `docs/upgrade/AUDIT_2026-11-27_76e1194.md`（`89b7e9b`，补正 `007625f`、`4172ed7`） |
| 双向交叉评审 | ✅ 完成，PASS | `docs/upgrade/CROSS_REVIEW_AUDIT_2026-11-27.md`、`docs/upgrade/XREVIEW_CREWVELA_RESEARCH_2026-11-27.md` |
| 对比 + 升级计划 + 决策清单 | ✅ 已定稿 v1（2026-11-27） | `docs/upgrade/UPGRADE_PLAN_2026-11-27.md` |

### Phase 1 — 底层架构 / Runtime（P0 优先）

**目标**：先让调度器与执行器在正确性上站得住，再叠加新能力。对应对比 2.2、2.4、4.3、4.4。

| 卡 | 任务 | 目标 | 前置依赖 | 验收标准 | 负责人 |
|---|---|---|---|---|---|
| 1.1 | R1 并发槽泄漏修复（P0） | `pump` 包 try/catch；`launch` 整体 try/finally，失败时 `running.delete` + `finish(FAILED)`（审计 §7 R1 方向） | 无 | 构造 try 前抛错的探针：槽位被回收，累计 4 次后引擎仍可调度；后端测试全过 | Claude 后端；dsh 交叉评审 |
| 1.2 | R2 空结果判成功修复（P0） | 执行器显式返回 outcome；无 result/空 summary 至少判 `completed_without_result` 或 FAILED（审计 §7 R2 方向） | **Q1 已定 B** | 空输出任务不再显示 COMPLETED；自动回复不触发；后端测试全过 | Claude 后端；dsh 交叉评审 |
| 1.3 | R3/R4 取消收敛（P0） | 取消路径统一走 `finish` 或显式调消息层；kill 结果回报 + 二次强杀 + 进程身份校验；停止未确认冻结（CrewVela `UnverifiedStop` 模式，研究 §9.4） | **Q2 已定 C** | taskkill 失败可见于任务日志/UI；取消后无孤儿进程（进程表核对）；队列取消补发失败标记 | Claude 后端；dsh 交叉评审 |
| 1.4 | Run 一等公民 + 租约/心跳 | Run/attempt/lease/heartbeat/stop state/acceptance/session locator 建模进 DB；claim 租约 + 15s 心跳；停止未确认隔离；崩溃后回收过期租约（研究 §6.2、§9、§17.1 #1） | 1.1–1.3 完成 | Run 状态机可查询；kill -9 引擎后重启，过期租约被回收且不重复执行；停止未确认的 Run 被冻结。Run 结果契约固定为 `result_json = {summary,status,files}`（1.5 决策①；评审 E-5） | Claude 后端；dsh 交叉评审 |
| 1.5 | dsh 结构化结果 + session 互斥 | dsh 返回结构化结束标记（必须做，Q1 已定 B；替代“退出码 = isError”）；同 session 活动任务互斥；`setSessionId` 同步 `sessions` 表（审计 R10、R20） | 1.2（结果契约已定，Q1=B） | dsh 空输出不再假成功；同 session 并发 resume 被拒；`task_send` 不再 `session not found` 死信 | Claude 后端；dsh 交叉评审 |
| 1.6 | per-task 工作目录第一步 | 每个 task 一个 git worktree + 清理策略（Q4 已定 C）；执行器 cwd、附件路径随之改 | **Q4 已定 C** | 并发任务不再互相覆盖文件；旧任务目录可清理；附件路径解析通过 | Claude 后端；dsh 交叉评审 |

### Phase 2 — 通信与调度

**目标**：修消息语义的三个缺口，让“已读/已送达/已回复”说到做到。对应对比 3.2、4.1、4.5。另含 per-agent 模型建模（2.6）与 PTY 兜底（2.7）。

| 卡 | 任务 | 目标 | 前置依赖 | 验收标准 | 负责人 |
|---|---|---|---|---|---|
| 2.1 | R5 游标语义修复 | 游标只推进到实际注入的最大 seq；或显式记录“截断”并允许拉取（审计 §7 R5 方向） | 无 | 长群聊被裁历史可再拉取并触发 409；游标不再超前 | Claude 后端；dsh 交叉评审 |
| 2.2 | R31/Q13 epoch 预算结论旁路 | `is_final`/任务结论允许绕过预算（每条任务最多一条）+ 失败写入任务状态/wake 事件（Q13 已定 B+C） | **Q13 已定 B+C** | 结论卡不再静默丢失；预算满时仍有可查询的“结论未送达”标记 | Claude 后端；dsh 交叉评审 |
| 2.3 | Q12 队列策略 | 队列加：上限 + 排队超时 + 失败即停并提示（Q12 已定 B） | 无 | 打满后新任务明确 pending 原因与位置；失败排队文本不再自动外发 | Claude 后端 + dsh 前端；交叉评审 |
| 2.4 | 公开消息过滤 + 轮次建模 | 群聊上下文只注入显式公开消息；消息带轮次/回复对象/Task/Run（研究 §7.2、§17.1 #4） | 2.1 | 私信不进群聊上下文；每条发言可追溯到成员与 Run | Claude 后端；dsh 交叉评审 |
| 2.5 | 回执语义收敛（强语义） | 强语义：协议级 ACK，`delivered` 必须有接收方确认；四态 `queued/delivered/read/replied` 分开显示（研究 §8.2、README:57） | 2.2、**Q15 已定 B** | 无接收方确认不显示 delivered；协议与执行器配合完成 ACK；语义写进产品文案 | Claude 后端 + dsh 前端；交叉评审 |
| 2.6 | 引擎层 per-agent 模型建模（Q14-B） | 引擎层建模 per-agent 模型：启动参数/环境层显式传入并记录到任务/Run；各 CLI 传参方式不同，需逐个适配 | 1.4（Run 建模）；**Q14 已定 B** | 每个成员的模型在任务/Run 记录中可查；不再依赖 CLI 全局配置 | Claude 后端；dsh 交叉评审 |
| 2.7 | PTY 兜底（Q18-B） | 仅当结构化投递失败时启用终端 PTY 投递兜底（屏幕文本与 hook 识别就绪/忙碌状态） | **Q18 已定 B** | 结构化路径优先；PTY 仅在失败时启用并明确标注；CLI 版本升级影响可控 | Claude 后端；dsh 交叉评审 |

### Phase 3 — 工作空间与文件协作

**目标**：把 CrewVela 的任务 DAG 与隔离能力搬过来。对应对比 3.3、4.5（部分）。另含 per-Run MCP 桥（3.5）。

| 卡 | 任务 | 目标 | 前置依赖 | 验收标准 | 负责人 |
|---|---|---|---|---|---|
| 3.1 | per-task worktree（完整版） | 默认独立 worktree；`SharedWrite`/非 Git 退化为全局独占写槽串行（研究 §7.3；`executor.rs:1855-1859`） | Q4 已定 C；1.6 | 写任务默认隔离；共享写同一时刻只允许一个写 Run | Claude 后端；dsh 交叉评审 |
| 3.2 | 写范围串行 + 重叠校验 | 任务声明 `write_paths`；重叠范围必须用依赖串行，否则计划被拒（研究 §7.3、§7.6） | 3.1 | 重叠写范围的任务被依赖串行或拒绝；无静默覆盖 | Claude 后端；dsh 交叉评审 |
| 3.3 | 任务 DAG | 任务按 `dependsOn` 形成 DAG；依赖未 `done` 不调度；Reviewer 只读、按基线提交审查（研究 §7.3） | 3.2、1.4 | DAG 任务按依赖顺序执行；循环依赖被拒；Reviewer  verdict 驱动 `changes_requested`/`approved` | Claude 后端；dsh 交叉评审 |
| 3.4 | 计划确认卡 | 规划成员输出 JSON `PlanDraft` → 后端校验（成员、写范围、依赖、Reviewer、循环）→ UI 展示确认卡 → 用户确认后落地（研究 §7.2；`conversation.rs:2781-2942`） | 3.3 | 未校验的计划不落地；用户未确认不创建任务 | Claude 后端 + dsh 前端；交叉评审 |
| 3.5 | per-Run MCP 桥（Q16-B） | 为每个 Run 提供仅限本 Run 的本地 HTTP MCP 端点（127.0.0.1 随机端口 + Bearer token + scope），Agent 通过受控工具读写任务/Review/Artifact/审批；token 生命周期与 scope 校验 | 3.4；**Q16 已定 B** | 桥只暴露本 Run 作用域；token 过期/泄漏可回收；Review/Artifact/审批可结构化提交 | Claude 后端；dsh 交叉评审 |

### 全自动托管阶段（Q17-B，Phase 3 之后、Phase 7 收口之前）

**说明**：完整托管全流程（Planner → Engineering → Review → Integration）已确认做（Q17 已定 B，2026-11-27）。依赖 3.1–3.4（worktree、写范围串行、任务 DAG、计划确认卡）全部落地；安排在 Phase 3 之后、Phase 7 集成压测收口之前实施；具体阶段编号待 Phase 3 完成时定。

| 内容 | 说明 |
|---|---|
| 目标 | Planner 产出计划 → Engineering 在独立 Worktree 实现 → Reviewer 按精确提交审查 → 宿主执行验收命令 → Integrator 合并 → 最终交付验证；3 次规划尝试上限（研究 §7.4；`managed_delivery.rs`） |
| 前置依赖 | 3.1–3.4 全部完成；Q17 已定 B |
| 验收标准 | 托管全流程端到端跑通；失败/不确定终态停止重复派单；验收命令与合并校验可核查 |
| 负责人 | Claude 后端 + dsh 前端；交叉评审 |

### Phase 4 — 可观测性

**目标**：让执行过程、工具调用、状态、日志都查得到、说得准。对应对比 6.3、7.1。

| 卡 | 任务 | 目标 | 前置依赖 | 验收标准 | 负责人 |
|---|---|---|---|---|---|
| 4.1 | 日志存储改造（Q5） | 按 task 归档到独立文件，DB 只保留摘要，保留 90 天（Q5 已定 C + 90 天）；心跳不再刷新 `last_activity_at`（审计 R6 方向） | **Q5 已定 C + 90 天** | DB 停止无限增长；`task_logs` 契约不变；STALE 判定恢复有效 | Claude 后端；dsh 交叉评审 |
| 4.2 | 结构化 tool-call 时间线 | 解析 Claude stream-json 的 `tool_use`，按工具/步骤建时间线；dsh 文本解析降级；默认只记元数据、原始输出按需展开（研究 §11.3 隐私取舍） | 1.4（Run 建模） | 任务详情可见工具调用步骤；可按工具/步骤检索；不解析时明确标注 | dsh 前端 + Claude 后端；交叉评审 |
| 4.3 | 状态机收敛（R12/R16） | 收敛为单一状态真值；终态在任务列表与检查器一致；未知终态默认色的防御性提示（R16 剩余 2 子项 + B11 修正版） | 1.2、1.3 | `WAITING/BLOCKED/STALE` 要么可达、要么从 UI 词条移除；两页终态一致 | Claude 后端 + dsh 前端；交叉评审 |
| 4.4 | 为 Muse 建本地 runtime（Q3-B） | 在引擎内为 Muse 增加本地 runtime，使其成为可审计的本地执行器（替代心跳上报方案）；模型/版本/执行摘要随 runtime 上报 | **Q3 已定 B；大架构改动，依赖 Phase 1 完成** | Muse 拥有本地 task/session/execution 行；引擎可查询其模型/版本/执行摘要 | Claude 后端 + Muse；dsh 交叉评审 |
| 4.5 | dsh 指标归因（R20） | 全局 ledger → per-task 归因；session id 认领改确定性映射（审计 R20 方向） | 1.5 | 并发任务的 token/用量不再互相重复计算；归属可核对 | Claude 后端；dsh 交叉评审 |

### Phase 5 — GUI

**目标**：修身份、状态、调节能力三类 UI 缺陷，上审批中心。对应对比 6.1、6.2、7.3。另收桌面端尾巴：关闭 legacy master（5.6）、数据目录迁移（5.7）。

| 卡 | 任务 | 目标 | 前置依赖 | 验收标准 | 负责人 |
|---|---|---|---|---|---|
| 5.1 | Q7 配对 agent 身份展示 | 后端在消息上带 `from_display_name`/头像，前端按成员表渲染（Q7 已定 A） | **Q7 已定 A** | 配对 agent 消息显示真实名字与头像、可 @ | dsh 前端 + Claude 后端；交叉评审 |
| 5.2 | R14 HUD 按 agent 过滤 | `museSlot` 按 agent 过滤；Muse 状态改为基于本地 runtime（4.4） | 4.4 | Claude/dsh 任务不再让 Muse 显示“正在执行” | dsh 前端；Claude 交叉评审 |
| 5.3 | Q11 面板调节 | 阅读列改为可配置（800–1200px）或只改成员抽屉复用 320–760 拖拽（Q11 已定 B） | **Q11 已定 B** | 成员抽屉可调宽；阅读列行为写进规格 | dsh 前端；Claude 交叉评审 |
| 5.4 | 审批强制力：shell 代理/命令拦截 + 审批中心 UI（Q6-B） | 在执行器外包一层 shell 代理/命令拦截，使审批门对 dsh 也生效（需先出设计）；审批中心 UI：Ask/Allow/Deny 三档 + 统一干预中心卡片（研究 §5；`approvals.rs`） | **Q6 已定 B，需先出设计** | dsh 越权命令被拦截并记录；审批请求集中展示、可处理；设计文档先行评审 | Claude 后端 + dsh 前端；交叉评审 |
| 5.5 | 假成功路径收尾 | B10（删除文件缺 `deleted` 字段不再当成功）、R16 终态着色防御（未知终态不默认绿） | 1.2、4.3 | 4 条路径中成立的 3 条全部修复（R16 子项②已证伪，不修） | dsh 前端；Claude 交叉评审 |
| 5.6 | 关闭 legacy master（Q8-C） | 关闭 legacy master，只允许 human/muse token；重做 GUI 派发权限 | **Q8 已定 C** | 填 human token 不再以 master 身份工作；GUI 派发权限按新模型工作 | Claude 后端 + dsh 前端；交叉评审 |
| 5.7 | 数据目录迁移（Q10-A） | 打包版引擎数据目录迁到 `%APPDATA%\agent-workbench\engine-data`，一次性迁移旧库并做回滚方案 | **Q10 已定 A** | 卸载/修复安装不再丢库；旧库完整迁移并校验 | Claude 后端 + dsh 前端；交叉评审 |

### Phase 6 — 动效视觉

**目标**：收口，不是发明新动效。对应用户原提示 Phase 6；注意：我方 GUI 动效已在 2026-11-25/26 落地（Toast 堆叠、消息入场 150–180ms、路由淡入 200ms、按钮 150/70ms、像素溶解主题切换），本阶段只做统一与验收。

| 卡 | 任务 | 目标 | 前置依赖 | 验收标准 | 负责人 |
|---|---|---|---|---|---|
| 6.1 | 动效系统统一收口 | 现有动效收进统一时长/缓动 token；补齐 `prefers-reduced-motion` 全覆盖（opacity only）；主题切换端到端 881–949ms 略超 900ms 上限的问题定口径（修或改验收口径，见 2026-11-26 决策：暂不动） | 5.x（GUI 改动先定） | 动效全部 sub-300ms（主题切换 700–900ms 例外已定）；reduced-motion 下无位移 | dsh 前端；Claude 交叉评审 |
| 6.2 | 动效回归验收 | CDP 实测亮 + 暗、1440×900 / 1024×768；reduced-motion 对照 | 6.1 | 0 横向溢出、0 console error；reduced-motion 实测通过 | dsh 前端；Claude 交叉评审 |

### Phase 7 — 集成压测

**目标**：补测试门禁与真实压测，收口整个工程。对应对比 7.2。

| 卡 | 任务 | 目标 | 前置依赖 | 验收标准 | 负责人 |
|---|---|---|---|---|---|
| 7.1 | 真实 spawn 集成测试（后端） | 补真实执行器 spawn 集成测试（R30 修正版：无真实执行器 spawn 集成测试） | Phase 1 完成 | 集成测试覆盖 launch/cancel/reconcile 关键路径；CI 可跑 | Claude 后端；dsh 交叉评审 |
| 7.2 | GUI 组件测试 | 引入 jsdom / Testing Library，补组件级测试（R30） | Phase 5 完成 | 核心组件（气泡/侧栏/检查器/审批卡）有组件测试 | dsh 前端；Claude 交叉评审 |
| 7.3 | CI 门禁（Q9） | release 流程加 `npm run typecheck` + `npm test`（root 与 gui）（Q9 推荐 A） | **Q9 已定 A**；7.1、7.2 | tag 发布前测试必过；失败阻断发布 | Claude 后端；dsh 交叉评审 |
| 7.4 | 并发压测 | 实跑 `scripts/test-concurrency.mjs`；R1 回归探针；4 并发槽打满场景 | 1.1、1.4 | 压测通过；R1 不复发；压测报告入库 | Claude 后端；dsh 交叉评审 |
| 7.5 | CDP 全量验收 + 工程收口 | CDP 验收全部改动点；双报告对照（研究 16 项 × 审计 R1–R31）；本工程收口报告 | 全部 Phase 完成 | CDP 0 error；收口报告经交叉评审 PASS；老大点头后发布 | Muse 总控；Claude + dsh 执行 |

**任务卡统计**：Phase 1 六张（1.1–1.6）、Phase 2 七张（2.1–2.7）、Phase 3 五张（3.1–3.5）、Phase 4 五张（4.1–4.5）、Phase 5 七张（5.1–5.7）、Phase 6 两张（6.1–6.2）、Phase 7 五张（7.1–7.5），**共 37 张**。Phase 0 已完成，不计新卡；Q17 全自动托管另立阶段说明（见 Phase 3 之后），不计入 37 张。

---

## 3. 已确认决策清单（合并去重后，共 18 条）

> 来源：dsh 的 Q1–Q13（`docs/upgrade/OPEN_QUESTIONS_2026-11-27.md`）+ Claude 研究附录 B.2 的 6 个问题（研究报告 §附录 B.2）。去重说明：B.2 Q3（是否允许“多 Agent 并行写同一仓库”）与 Q4（独立工作目录）是同一决策的两面，已合并进 Q4；其余 5 条独立，编号为 Q14–Q18。
> 格式（用户原提示 §7）：问题、为什么必须确认、选项（各带利弊）、推荐、不确认的风险。**18 条已由老大 2026-11-27 确认，每条附“已定”行。**
> **最先要倾向的三条**（总控 §4）：Q1、Q2、Q5——已于 2026-11-27 确认。

### Q1. “任务成功”的定义：是否接受 `exit 0`？（阻塞 Phase 1）

- **问题**：`finish()` 在 `exit_code===0 &&!result.isError` 时判 COMPLETED；拿不到 `result`/空输出也成功（`src/scheduler.js:357-360`）。dsh 的 `isError` 来自退出码（`src/executors/dsh.js:170`）。
- **为什么必须确认**：这是 P0 缺陷 R2 的修复方向，直接决定任务状态语义、自动回复、wake 失败计数、UI 文案；选 B 需要执行器/协议改动。
- **选项**：
- A. 保持现状。利：零成本；弊：“假成功”无法消除，UI 会继续把无产出显示为成功。
- B. 必须拿到执行器显式结果事件（Claude 的 `result` / dsh 的结构化结束标记），否则判 `completed_without_result` 或 FAILED。利：成功可证明，证据链闭环；弊：要改执行器与结果契约，dsh 需补结构化结束标记。
- C. 折中：无结果时状态仍 COMPLETED，但 UI 显著标注“无结论输出”，并禁止自动回复。利：改动小；弊：状态语义仍宽松，依赖 UI 兜底。
- **推荐**：B 或 C（审计建议，下同）。若选 B，1.2 与 1.5 一并做；若选 C，1.2 只做 UI 标注分支。
- **已定**：B（2026-11-27）。
- **不确认的风险**：Phase 1 的 1.2、1.5、4.3 无法开工；R2 继续存在，跨评审与验收无法判定“修好了”。

### Q2. 取消语义：立即返回 CANCELLED，还是等进程确实退出？（阻塞 Phase 1）

- **问题**：running 分支立刻返回 `{status:'CANCELLED'}`（`src/scheduler.js:494`），任务行最长 5s 后才变；taskkill 失败被吞（`src/executors/process.js:131`），可能留下孤儿进程。
- **为什么必须确认**：这是 P0 缺陷 R3/R4 的修复方向，决定 `task_cancel` 契约、GUI 轮询语义、孤儿进程清理责任。
- **选项**：
- A. 保持“请求已受理”，UI 文案已写“取消请求已发送”。利：零成本；弊：用户以为已取消，进程可能还在跑、还在烧 token、还在改文件。
- B. 返回“取消中”，等 kill 确认后再置终态；增加二次强杀与 pid 身份校验。利：状态诚实；弊：取消变异步，GUI 要处理中间态。
- C. B + 把 kill 失败暴露到任务日志/UI。利：最完整，失败可见；弊：改动最大。
- **推荐**：C（审计建议）。
- **已定**：C（2026-11-27）。
- **不确认的风险**：1.3 无法开工；取消继续“假成功”，孤儿进程问题在 Phase 7 压测时仍会复现。

### Q3. Muse 是否继续“无本地执行器”？

- **问题**：`EXECUTORS` 只有 claude/dsh；Muse 是外部 MCP 客户端（`src/scheduler.js:11`；149 条 Muse 消息全部无 task_id）。设计文档明确不做（`docs/rea/PHASE3_DESIGN.md:227-229`）。
- **为什么必须确认**：决定 Agent 独立性结论的写法、审计能力边界、升级方向（要不要把编排器也纳入引擎）。
- **选项**：
- A. 确认外部化。利：成本最低；弊：Muse 唤醒延迟由外部轮询决定，引擎无法证明其“真的在干活”。
- B. 为 Muse 增加本地 runtime。利：可观测、可审计；弊：成本高，等于把编排器也纳入引擎，架构大改。
- C. 保持外部，但要求 Muse 每次心跳上报模型/版本/执行摘要，增强可观测性。利：小成本补可观测性；弊：仍非本地执行，证明力有限。
- **推荐**：A + C（审计建议）。
- **已定**：B（2026-11-27）。
- **不确认的风险**：4.4（Muse 心跳上报）与 5.2（HUD 状态）无法开工；审计报告里“Muse 云端/不在本机”的标签争议（§4 矛盾点 5）也悬而未决。

### Q4. 是否给每个任务独立工作目录（worktree/子目录）？

- **问题**：所有任务共享 `workspace/`（`src/config.js:91`；`scheduler.js:51`、`messages.js:1429`、`wake.js:591`），并发任务会互相覆盖文件。CrewVela 的选择是串行/Worktree：写任务默认独立 Worktree，`SharedWrite` 或非 Git 项目退化为全局独占写槽；没有自动三方合并/自动冲突解决（研究 §7.3、§7.6）。
- **为什么必须确认**：这是 Phase 1（1.6）与 Phase 3（3.1–3.3）的地基；并行写策略还决定要不要引入自动合并/冲突解决。
- **选项**：
- A. 保持共享。利：简单；弊：依赖 agent 自觉不冲突，并发任务会互相覆盖。
- B. 每个 task 一个子目录。利：改动小；弊：路径会进 prompt/日志，隔离弱于 worktree。
- C. 每个 task 一个 git worktree。利：隔离最好，与 CrewVela 一致；弊：需要仓库与清理策略，磁盘占用上升。
- D. C + 自动合并/冲突解决。利：并行写体验最好；弊：实现成本最高，冲突解决逻辑本身就是一个大功能，CrewVela 也没有（研究 §15 #7）。
- **推荐**：至少 B；若升级目标包含“并行重构”，选 C（审计建议）；D 不推荐（本轮不做）。
- **已定**：C（2026-11-27）。
- **不确认的风险**：1.6、3.1–3.3 全部无法开工；并发任务继续互相覆盖，Phase 7 压测必然复现。

### Q5. 日志保留策略：保留多久？是否移出 SQLite？（阻塞 Phase 1 验收）

- **问题**：`logs` 1,450,934 行、DB 876 MB；每行 INSERT + 文件 append + `updateTask`，无轮转/清理（`src/store.js:1003-1035`）。`updateTask` 还会刷新 `last_activity_at`，间接导致 STALE 不可达（R12）。
- **为什么必须确认**：决定 `task_logs` 契约、诊断能力、备份体积；还影响 R12 的修复方式。
- **选项**：
- A. 保留 N 天（按 task/时间删除），继续放 SQLite。利：改动最小；弊：写放大仍在，库仍会长大。
- B. 日志只落文件，DB 仅保留索引/最近 N 行。利：DB 瘦身，查询变快；弊：历史日志查询要走文件。
- C. 按 task 归档到独立文件，DB 保留摘要。利：按任务归档最干净；弊：实现成本最高。
- **推荐**：B 或 C + 90 天保留（审计建议）。
- **已定**：C + 90 天保留（2026-11-27）。
- **不确认的风险**：4.1 无法开工；DB 继续膨胀，备份/查询/迁移越来越慢；R12 的 STALE 问题也修不彻底。

### Q6. 审批门是否接受“agent 自觉遵守”？

- **问题**：`mode:'agent-honored'`，引擎无法检查执行器内部命令；dsh 没有 MCP 客户端，只收到“不要做”的 prompt（`src/approvals.js:147-153`；`README.md:74`）。
- **为什么必须确认**：决定安全承诺的写法与执行器改造成本；CrewVela 的审批中心是 Ask/Allow/Deny 三档 + 统一干预中心，但同样依赖 Agent 配合。
- **选项**：
- A. 接受现状（文档已写明）。利：零成本；弊：审批门对 dsh 无强制力，承诺有缺口。
- B. 增加 shell 代理/命令拦截。利：真强制；弊：架构变更，需包一层执行器，成本高。
- C. 只对 Claude 生效，dsh 明确标注“无强制力”。利：诚实，成本低；弊：dsh 路径仍无约束。
- **推荐**：A + C（把限制写进产品文案）（审计建议）。
- **已定**：B（2026-11-27）。
- **不确认的风险**：5.4（审批中心 UI）不知按什么口径写文案；安全承诺可能被高估。

### Q7. 配对 agent 的消息身份如何展示？

- **问题**：`normalizeSender` 只认 4 个内置值，配对 agent 消息显示“未知发送者”且不可 @（`gui/src/lib/chat.ts:211-223`）。
- **为什么必须确认**：配对是已交付功能，当前生产只有 3 个内置 agent 所以暂未触发，但一旦配对使用就会塌陷；决定消息 DTO 与前端渲染方式。
- **选项**：
- A. 后端在消息上带 `from_display_name`/头像，前端按成员表渲染。利：最彻底；弊：要改 DTO。
- B. 前端按 `chat_members` 反查。利：后端不动；弊：需要消息流能拿到成员表。
- C. 维持 unknown。利：零成本；弊：不推荐，身份功能残缺。
- **推荐**：A（审计建议）。
- **已定**：A（2026-11-27）。
- **不确认的风险**：5.1 无法开工；配对 agent 一用就显示“未知发送者”，@ 功能也失效。

### Q8. GUI 凭据槽位是否区分 master 与 human token？

- **问题**：设置页只有一个“引擎 Token”槽位；GUI 把它写成子进程的 `MCP_BEARER_TOKEN`（`gui/electron/engine.ts:441-448`）。由于 legacy master 默认开启，填 human token 也会以 master 身份工作。
- **为什么必须确认**：决定凭据 UI、权限模型、任务派发权限；与 R7（token 明文回退）与 F10（桌面端 token/数据目录）相关。
- **选项**：
  - A. 明确只有一个 master 槽位，文案写清“此 token 拥有完整权限”。利：改动最小，诚实；弊：human token 的隔离意义被弱化。
  - B. 拆成 operator(master) 与 human 两个槽位，分别注入。利：权限分明；弊：UI 与注入逻辑都要改。
  - C. 关闭 legacy master，只允许 human/muse。利：最干净；弊：需要重做 GUI 派发权限，成本高。
- **推荐**：A 短期、B 中期（审计建议）。
- **已定**：C（2026-11-27）。
- **不确认的风险**：凭据 UI 继续误导（填 human 却拿到 master 权）；R7/F10 的修复范围定不下来。

### Q9. CI 是否加入 typecheck/test 门禁？

- **问题**：`release.yml` 只 build + package + verify，不跑测试（`.github/workflows/release.yml`）；构建存在 esbuild 成功/回退两条路径，产物不可字节复现。
- **为什么必须确认**：决定发布流程与失败阻断；Phase 7 的 7.3 依赖此决策。
- **选项**：
  - A. 加 `npm run typecheck` + `npm test`（root 与 gui），release 时长 +1–3 分钟。利：发布有门禁；弊：略慢。
  - B. 只在 PR/手动触发时跑测试，tag 发布不跑。利：不拖慢发布；弊：tag 仍可能带病发布。
  - C. 不加。利：零成本；弊：回归无防护，Phase 1–6 的改动可能带病上线。
- **推荐**：A（审计建议）。
- **已定**：A（2026-11-27）。
- **不确认的风险**：7.3 无法开工；后续 37 张任务卡的改动没有发布门禁兜底。

### Q10. 打包版引擎数据目录是否迁移？

- **问题**：打包版引擎 root = `resources/engine`，`data/`、`logs/` 落在安装目录（`gui/electron/engine.ts:146-151`；`src/config.js:90,149-150`）；卸载/修复安装可能丢库。
- **为什么必须确认**：决定安装/升级流程、备份、卸载行为；与 R7（token 明文回退）同属桌面端收尾。
- **选项**：
  - A. 迁到 `%APPDATA%\agent-workbench\engine-data` + 一次性迁移。利：卸载不丢库；弊：要做迁移逻辑与回滚。
  - B. 保持现状，文档警告。利：零成本；弊：丢库风险仍在。
  - C. 让用户可选数据目录。利：最灵活；弊：实现与测试成本最高。
- **推荐**：A（审计建议）。
- **已定**：A（2026-11-27）。
- **不确认的风险**：桌面端收尾（F10）定不下来；用户一次修复安装就可能丢整个库（876 MB）。

### Q11. 阅读列 800px 与成员抽屉是否调整？

- **问题**：消息流/输入框共用 `--reading-col: 800px`（`brand.css:184`）；成员抽屉固定 360px 不可调宽（`chat-phase4.css:382-398`）。
- **为什么必须确认**：这是有意设计约束还是待修缺陷，需要写进升级规格；决定 Phase 5 的 5.3 范围。
- **选项**：
  - A. 保持（阅读体验优先）。利：零成本；弊：超宽屏只占中间一条，成员抽屉仍不可调。
  - B. 阅读列改为可配置（800–1200px），成员抽屉复用 320–760 拖拽。利：最完整；弊：改动较大，要处理响应式断点。
  - C. 只改成员抽屉。利：改动小；弊：阅读列问题仍在。
- **推荐**：C 或 B（审计建议）。
- **已定**：B（2026-11-27）。
- **不确认的风险**：5.3 无法开工；GUI 规格里这条一直悬着。

### Q12. 队列策略：是否加上限/超时/失败停发？

- **问题**：队列无上限、无排队超时、无位置查询（`src/scheduler.js:27,130`）；排队消息在本轮失败后仍会自动外发（`gui/src/lib/chat-queue.ts:42-45,60-62`）。
- **为什么必须确认**：决定调度器与 GUI 队列逻辑、用户提示；并发打满后任务无限 pending 是已知缺陷（R22）。
- **选项**：
  - A. 保持。利：零成本；弊：打满后任务无限 pending，失败文本仍自动外发。
  - B. 加上限 + 排队超时 + 失败即停并提示。利：最完整；弊：改动涉及调度器与 GUI 两端。
  - C. 只加“失败即停”。利：改动小；弊：上限与超时问题仍在。
- **推荐**：B（审计建议）。
- **已定**：B（2026-11-27）。
- **不确认的风险**：2.3 无法开工；高并发下队列行为不可预测。

### Q13. epoch 消息预算是否给“任务结论”留旁路？

- **问题**：每个 epoch 内所有 agent 的消息合计上限 20（`src/messages.js:791-803`）。达到后 `send_chat_message` 报错；任务完成时的自动回传走同一个 `send`，失败只写任务日志（`messages.js:1598-1636`），聊天里看不到任何结论。本次审计的结论卡即因此未能发出（epoch 3 已被 17 条 claude + 3 条 dsh 用满）。
- **为什么必须确认**：这是本次工程实际踩到的缺陷（R31），直接决定“结论会不会静默丢失”；还关系到 Q15（回执强/弱语义）。
- **选项**：
  - A. 保持硬上限。利：安全；弊：会静默吞掉最后一个任务的结论（已发生两次）。
  - B. `is_final`/任务结论允许绕过预算（每条任务最多一条）。利：结论不再丢失；弊：预算出现例外口子。
  - C. 不绕过，但把“结论未送达”写入任务状态/wake 事件，让 Muse 可查。利：失败可见；弊：结论仍不到聊天里。
  - D. 上限提高或按 agent 分别计数。利：缓解；弊：治标不治本，长 epoch 仍会满。
- **推荐**：B + C（允许最终结论，且失败可见）（审计建议）。
- **已定**：B + C（2026-11-27）。
- **不确认的风险**：2.2 无法开工；下一轮长任务的结论还会被静默吞掉，Muse 侧无任何提示。

### Q14. 是否支持“每个成员独立模型”？（Claude 研究 B.2 Q1）

- **问题**：CrewVela 在 CLI 协作路径把成员模型清空（`executor.rs:2149` `agent.model = None`），成员级模型选择只在原生 ACP/CLI 路径生效（Pi 读 `discussion_model_selection` 传 `--model`）。我们目前同样没有 per-agent 模型建模：Claude/dsh 各走自己的网关配置。
- **为什么必须确认**：决定“每个 Agent 真正调用各自模型”这条 P0 审计要求做到什么粒度；若要做，必须在启动层显式传参并记录，不能依赖 CLI 全局配置（研究 §6.8、§17.2 #3）。
- **选项**：
  - A. 不做，模型由各 CLI 全局配置决定（现状，与 CrewVela 一致）。利：零成本；弊：“成员 A 用模型 X、成员 B 用模型 Y”无法保证。
  - B. 引擎层建模 per-agent 模型：启动参数/环境层显式传入并记录到任务/Run。利：模型路由可审计；弊：要改执行器启动层与结果记录，各 CLI 的传参方式不同。
  - C. 只在原生/直连路径支持，CLI 协作路径维持现状。利：折中；弊：两套语义，容易混淆。
- **推荐**：A（现阶段）。B 的收益主要在“多模型对照”场景，当前升级目标是可靠性而非模型编排；若将来要做对照实验再议。
- **已定**：B（2026-11-27）。
- **不确认的风险**：2.3 的验收口径不定；“Agent 独立性”结论里模型路由一项长期留空。

### Q15. 群聊消息的“已送达/已读/已回复”要不要做成强语义？（Claude 研究 B.2 Q2；与 Q13 关联）

- **问题**：CrewVela 的 README 自己写明“已排队不等于已送达、已读或回复”（README:57）；我们的 `chat_deliveries` 有 delivered/visible/queued/failed 状态，但 R5（裁剪后推进游标）与 R3（队列取消不标失败）把语义扩大了。
- **为什么必须确认**：强语义需要协议级 ACK，成本高；弱语义需要在 UI 明说。决定 2.5 的实现范围与产品文案。
- **选项**：
  - A. 弱语义 + UI 明说（现状收敛）：四态分开显示，文案写清“已排队 ≠ 已送达”。利：成本低；弊：用户仍需理解四态。
  - B. 强语义：协议级 ACK，`delivered` 必须有接收方确认。利：语义可信；弊：成本高，要改投递协议与执行器配合。
  - C. 只对任务结论做强语义（结论必须有回执），普通消息维持弱语义。利：抓住最痛的点；弊：两套语义并存。
- **推荐**：A，C 作为后续可选项。先让四态诚实显示，强语义等协议层改造时再议。
- **已定**：B（2026-11-27）。
- **不确认的风险**：2.5 的 UI 文案不知按什么口径写；“UI 说已送达、实际没有”的投诉会继续出现。

### Q16. 是否引入本地 MCP 桥作为 Agent 工具面？（Claude 研究 B.2 Q4）

- **问题**：CrewVela 给每个 Run 一个仅限本 Run 的本地 HTTP MCP 端点（`127.0.0.1:0` 随机端口 + Bearer <redacted>），Agent 通过受控工具（`cc_task_read`、`cc_review_submit`、`cc_artifact_publish`、`cc_approval_request`、`cc_heartbeat` 等）读写任务/Review/Artifact/审批，而不是给它一个全项目万能接口（研究 §6.5、§8.1；`bridge.rs:95`、`326`）。
- **为什么必须确认**：这会扩大攻击面（同一用户下的其他本机进程若拿到 token，可读项目状态，研究 §16 #3），需要权限模型；但它也是“Run 一等公民”落地的关键工具面。
- **选项**：
  - A. 不引入，Agent 继续走现有 MCP 工具面（60 个工具 + 每任务 2h 签名 token）。利：零新增攻击面；弊：Agent 的工具面仍是全项目级，无 per-Run 最小授权。
  - B. 引入 per-Run MCP 桥（127.0.0.1 随机端口 + Bearer <redacted> + scope）。利：最小授权，Review/Artifact/审批可结构化；弊：新增本地 HTTP 服务面，要做 token 生命周期与 scope 校验。
  - C. 只引入只读桥（任务读取 + 心跳），写操作仍走现有工具。利：折中，风险小；弊：Review/Artifact 仍走老路。
- **推荐**：B，但排在 Phase 3 之后（先修 P0 与 DAG，桥是协作能力的放大器不是地基）。若排期紧张，C 可作过渡。
- **已定**：B（2026-11-27）。
- **不确认的风险**：3.3（DAG）与 3.4（计划确认卡）的 Review/Artifact 环节不知走哪条工具面；桥的权限模型无法设计。

### Q17. 是否复刻“托管全流程”（Planner → Engineering → Review → Integration）？（Claude 研究 B.2 Q5）

- **问题**：CrewVela 的全自动托管是收益最大、成本也最高的协作能力：Planner 产出计划 → Engineering 在独立 Worktree 实现 → Reviewer 按精确提交审查 → 宿主执行验收命令 → Integrator 合并 → 最终交付验证；3 次规划尝试上限（研究 §7.4；`managed_delivery.rs`）。
- **为什么必须确认**：这是 Phase 3 之后是否继续投入的决策点；实现涉及 DAG、worktree、Reviewer、验收命令、合并校验全套能力。
- **选项**：
  - A. 不做。利：聚焦 P0 与核心协作；弊：失去“全自动交付”这个最亮眼的能力。
  - B. 做完整托管。利：能力对齐 CrewVela；弊：实现/验收成本最高，需要 3.1–3.4 全部落地后才能启动。
  - C. 只做“半托管”：Planner + Engineering + Reviewer，不做自动合并（合并仍由人点）。利：风险可控；弊：不是全自动。
- **推荐**：A（本轮不做），C 作为 Phase 7 之后的可选项。先让 DAG 与计划确认卡跑稳，再评估托管。
- **已定**：B（2026-11-27）。
- **不确认的风险**：Phase 3 的设计可能为托管预留不足（例如验收命令字段、合并校验缺失），将来补托管时要返工。

### Q18. 是否接受“终端屏幕识别”作为兜底？（Claude 研究 B.2 Q6）

- **问题**：CrewVela 的会话间消息投递依赖终端就绪/忙碌状态识别（屏幕文本与 hook），CLI 版本升级可能破坏；这是它自身标注的高风险（研究 §15 #1、§16 #1）。我们的 Agent 都有结构化协议（MCP + CLI stdout/stream-json），没有终端注入。
- **为什么必须确认**：决定要不要为“协议不可用”的场景留一条 PTY 兜底路；这条路一旦引入，测试与维护成本长期存在。
- **选项**：
  - A. 不做，坚持结构化协议。利：无脆弱层；弊：某个 CLI 协议不可用时无兜底。
  - B. 做 PTY 兜底（仅当结构化投递失败时）。利：多一条路；弊：引入 CrewVela 最脆弱的设计，维护成本高。
- **推荐**：A（研究 B.2 Q6 原文建议一致：若 Agent 都有结构化协议，建议不做）。
- **已定**：B（2026-11-27）。
- **不确认的风险**：低。A 是默认现状；选 B 才需要额外投入。唯一风险是将来某个 CLI 只剩终端交互时无路可走，届时再议。

**决策清单统计**：Q1–Q13（dsh，13 条）+ Q14–Q18（Claude 研究 B.2，5 条独立；B.2 Q3 已合并进 Q4），**共 18 条**。其中 Q1、Q2、Q5 曾阻塞 Phase 1；Q13、Q15 曾阻塞 Phase 2；Q4、Q16、Q17 曾阻塞 Phase 3；18 条现已全部确认。

---

## 4. 文档之间互相矛盾或存疑的点（起草人发现，供 Muse 复核）

> 以下为本草稿起草人在通读六份文档后发现的矛盾/存疑点，**不是定稿结论**，请 Muse 复核后决定是否写入定稿。

1. **表数 36 vs 35**：审计主报告 §0 与附录 B 标题写“36 张表”，但附录 B 只列出 35 个名字；交叉评审 §6、§9.1 已证实实际为 **35 张用户表**（`sqlite_master` 的 36 个 table 对象含内部 `sqlite_sequence`）。本草稿采用 35 张。dsh 在 `4172ed7` 修正了部分文档，但审计主报告附录 B 的标题未改。
2. **messages 列数 40 vs 37**：架构 §5 写 `messages(40 列)`，交叉评审 §6 实测 `PRAGMA table_info(messages)` = **37 列**。本草稿未引用 40 列。
3. **后端测试文件数 19 vs 18+1**：审计 §1.1 与架构 §3.3 写“19 个后端测试”，交叉评审 §9.3 实测 `test/` 下为 **18 个 `*.test.js` + 1 个 `helpers.js`**；用例数 164 正确。
4. **R16 子项②不成立**：审计 B11/R16 称“STALE/BLOCKED 也显示绿色‘执行器已结束’”，交叉评审 §5、§12.2 证伪：`finish()` 的 state 值域只有 COMPLETED/FAILED/CANCELLED，STALE/BLOCKED 是 `deriveState()` 派生态，到不了该日志行。R16 降为**存疑**（2/3 子项成立）；“4 条假成功路径”实为 **3 条**。本草稿按证伪后的口径写（对比 6.2、任务卡 5.5）。
5. **Muse“云端/不在本机”标签超出证据**：审计 §4.1 与架构 §1 写 Muse“不在本机”“云端编排器”，交叉评审 §8.1 指出引擎只能证明“不是本地执行器”，运行位置无法由源码或 DB 证明，应改为“引擎外编排器（运行位置不可由引擎证明）”或标为推测。本草稿已按此口径写。
6. **E10“端口可配置”表述错误**：审计 E10 称端口不可配置，交叉评审 §9.7 指出引擎端口**可以**用 `MCP_PORT` 覆盖（`src/config.js:89`）；固定的是 GUI 侧 `DEFAULT_PORT = 8080`（`gui/electron/engine.ts:91`）。本草稿在对比中未引用 E10 原表述。
7. **研究 §6.4 Run 状态清单错误**：研究写 Run 状态含 `stopping`、`unconfirmed`，XREVIEW §4.1 证实源码实际枚举是 `Queued/Starting/Running/WaitingInput/WaitingApproval/Succeeded/Failed/TimedOut/Cancelled/Interrupted`；“停止未确认”是 `stopUnverified` 标志，不是状态。本草稿引用 Run 状态时按修正后的清单写。
8. **研究 §12.4 模块名前缀错误**：研究写 `control::send_at / send_with_receipt_at (117/129)`，XREVIEW §4.5 证实这两个函数在 `messaging.rs:117/129`，`control.rs` 中不存在。本草稿引用时按 `messaging::` 写。
9. **研究 §6.2“每个 Run 有独立 cwd”过度概括**：XREVIEW §4.2 指出原生讨论轮次强制 `SharedWrite`（`executor.rs:2179`），与项目共享工作目录。本草稿在对比 2.1 中加了该限定。
10. **R1“只能重启”说过头**：审计 R1 原文称槽泄漏后“只能重启”，审计复核补正（§7 末）与交叉评审 §3 已收紧：被 wake 跟踪的任务会被 15 分钟无输出看门狗回收；只有非 wake 的 `create_task` 路径才是永久泄漏。本草稿按收紧后的口径写。
11. **R23/R30 措辞不准确**：R23“每次调用都阻塞”不准确，`agent_info()` 有 60s 缓存（`scheduler.js:718`），冷缓存时才阻塞；R30“后端无真实 spawn 集成测试”不准确，`security-isolation.test.js` 会真实 spawn 引擎进程，只是不启动 LLM 执行器（交叉评审 §9.1）。本草稿按修正后的措辞写。
12. **研究 §1.1 测试明细合计 365 vs 总数 367**：括号明细（246 `.mjs`、42 `.html`、39 `.tsx`、20 `.cjs`、18 `.ts`）合计 365，漏列 1 个 `.ps1` 与 1 个 `.webm`；总数 367 正确（XREVIEW §4.6）。本草稿引用 367 时不再列明细。
13. **总控文件头状态行 stale**：`UPGRADE_MASTER_PLAN.md` 顶部状态行写“阶段 1 进行中（Claude）”，但 §1 表格写阶段 1 ✅完成；头部未随 §1 更新。本草稿按表格（已完成）写。
14. **审计 §0 列举数“共 13 项”但只列 10 条**：审计 §0 末尾写“必须由老大拍板、不能由审计替你猜的问题（共 13 项）”，随后只列出 10 条（Q1–Q10）；Q11–Q13 只在 `OPEN_QUESTIONS` 文档中有（交叉评审 §9.4 已指出）。本草稿引用 Q11–Q13 时以 `OPEN_QUESTIONS` 文档为准。
15. **数字快照漂移（非矛盾，注明即可）**：Muse 消息 149→151 条、logs 145 万→147 万行、DB 876→885 MB、tasks claude 212→215 / dsh 163→165——均为审计后引擎继续运行产生的漂移，结构性结论不变（交叉评审 §2 已注明）。本草稿引用时以审计时点数值为准，复核时数值见交叉评审。
16. **存疑（未证实也未证伪）**：研究称 CrewVela 有“8 个协作 CLI”，XREVIEW 附录锚点提到 `runtime.rs` 有 `DEFINITIONS: [RuntimeDefinition; 9]`——9 与 8 的差 1 未在评审中解释（可能是 9 个定义含 1 个非协作项）。本草稿写“8 个协作 CLI”并引研究出处；定稿时可请 dsh 或 Claude 一句话澄清。

---

*定稿结束。定稿已入库 `docs/upgrade/UPGRADE_PLAN_2026-11-27.md`，Phase 1 P0（1.1/1.2/1.3）已派 Claude 执行，dsh 随后交叉评审。*

## 附：2026-11-27 补充决策（dsh 交叉评审后）
- Q-D（冻结占槽）：接受。stop_unverified 冻结保留槽位；maxParallel=1 时一个未确认停止会拖住整个队列，直到子进程自行退出或重试取消成功。接受这一 Q2=C 代价。
- Q-A（1.5 收口前置）：要。dsh 结构化结果（计划 1.5）作为 Phase 1 收口的前置条件。
- Q-B（冻结标结论未送达）：要。stop_unverified 冻结时 origin 消息立即标“结论未送达”。
- Q-C（CANCELLING 持久化）：要。CANCELLING 状态持久化，重启后不丢。

附：2026-11-27 补充决策（二）——1.6 交叉评审 FAIL 后
- B1（worktree 默认开关）：按推荐 ①。worktree 默认关闭，代码默认值改为关闭（环境变量仍可显式开启），保持实现完整留待 Phase 3.1（结果回收/合并落地后再开）；默认路径回到共享工作区旧行为。
- 小决策 ①（blocked blocker）：按推荐走。status=blocked 保持落 FAILED，新增专用 blocker 值（与 blocker=null 可区分），UI 文案区分“agent 自述被阻塞”；Run result_json 扩为 {summary,status,files}。
- 小决策 ②（1.5 剩余子项）：按推荐走。同 session 活动任务互斥、setSessionId 同步 sessions 表（R10）在 Run/租约层实现，记为跟踪卡 1.5b/R10，不重开 1.4。
- 另：dsh 交叉评审 1.4+1.6 的结论为 FAIL（报告 063692a + 068c06e），1.4 本体与 Q-B/Q-C 主路径 PASS，B1/B2/B3/E1 已派 Claude 修复（seq 163），CANCELLING 类型补齐已派 dsh（seq 164）。

---

## Phase 3 插入卡 3.1.x — E-1 + E-2（option ②）harvest 修复（2026-11-30 派发，2026-12-01 实现）

> 来源：`docs/upgrade/XREVIEW_P3_31_WORKTREE_2026-11-30.md` E-1/E-2（3.1 交叉评审 PASS 后的两条 HIGH errata）。
> 顺序：排在 3.2 之前；dsh 建议先 settle E-1/E-2，再进入写范围串行与 DAG。
> 实现证据：`docs/testing/PHASE3_31X_E1_E2_2026-12-01.md`。

### E-1（HIGH）重启恢复不得静默删除未回收的 worktree

- 路径：`_reconcileRuns` 孤儿清理、持久化取消恢复、`_finalizeFailedTask` → 原 `_cleanupOrphanWorktree`。
- 要求：任何 `worktree_base_commit` 非空的 Run，先走 `harvestTaskWorktree()`（正常 harvest 路径）并记录
  `workspace_merge`；harvest 不可用或失败时**至少保留** worktree、置 `blocker=workspace_merge`、
  写 run event（“未回收，需人工合并”）。绝不静默删除可能含改动的 worktree。
- 回归：用真实 scheduler 复现探针 P1（任务 FAILED、worktree 保留/回收、blocker + event、主区状态可解释）。

### E-2（HIGH，用户选 option ②）harvest 自动提交到分支

1. 主工作区 apply 成功后（仍保持未提交，3.1 语义不变），把同一补丁提交到
   `harvest/<taskId>`（分支起点 = worktree 的 base commit）。
2. 同一任务重复 harvest 幂等：分支已存在时更新到新结果，不产生重复提交。
3. 分支名与 commit SHA 记入 Run（增量 schema；本实现为 `runs.harvest_branch`/`harvest_commit`, v18）。
4. 新任务声明 `dependsOn` 且依赖有 harvest 分支时，worktree 以依赖链最新 harvest commit 为基线；
   无分支则回退 `HEAD`（现状）。
5. harvest 失败语义不变：FAILED + `workspace_merge`、worktree 保留。
6. 证据中确认 P7 仍可见：非依赖的 B 在旧基线上 harvest 冲突 → FAILED/`workspace_merge`，
   主区保留 A 的改动，绝不静默覆盖。

### 验收

- 后端 typecheck 0 错；新套件 `test/phase3-1x-e1e2.test.js` 全绿；全树 `npm test` 无新增失败
  （既有 P0-1 环境项除外）。
- 证据写入 `docs/testing/PHASE3_31X_E1_E2_2026-12-01.md`，提交到本地分支。

### 约束（沿用）

- 只在本地分支操作，绝不 push；不重启引擎、不安装 app.asar、不改 `engine.env`/token。

---

## Phase 3.2 实现卡 — 写范围串行 + 重叠校验（2026-11-30 派发，2026-12-01 实现）

> 来源：本计划 §3.2（依赖 3.1 + 3.1.x）。
> 实现证据：`docs/testing/PHASE3_32_WRITE_RANGE_2026-11-30.md`。
> 3.3 DAG 仍随后单独实现；本卡不实现全量依赖调度。

### 要求

1. 任务声明 `write_paths`（路径/glob）。计划期校验：两个任务写范围重叠且无依赖排序 →
   计划被拒，错误点名双方任务与重叠路径；重叠范围必须用依赖串行。绝不静默覆盖。
2. 重叠检测覆盖同文件、目录包含、glob 展开；`SharedWrite`（shared + exclusive）任务参与。
3. 双重执行：计划期 + Run 启动期。与运行中的写 Run 重叠且无依赖排序时，任务不启动，
   `pending_reason=write_overlap`（不出现两个并发写者）。
4. 不改 3.1 的 harvest/merge 语义；worktree 任务仍按任务隔离。

### 折叠勘误

- E-3（中）：内部 follow-up 复用默认共享目录 → `shared`+exclusive，不再当 `explicit`。
- E-5（低）：证据文档写明 `_allocateWorkspace` 条件优先级（shared 先于 taskWorktrees=false）。
- E-6（低）：`git apply --check` 的归因改为"提前给出可读冲突原因"。
- E-7（低）：提供 `worktree_list` / `worktree_prune`（operator）。
- 3.1.x 交叉评审 E-1（聊天 follow-up 自动 dependsOn）与 E-2/E-3（空中间任务、多依赖）仍留 3.3；
  本卡只支持显式 `depends_on`。

### 验收

- 后端 typecheck 0 错；`test/phase3-2-write-range.test.js` 全绿；全树 `npm test` 无新增失败
  （既有 P0-1 环境项除外）。
- schema v19：`tasks.write_paths_json` / `tasks.depends_on_json`，增量 + 可逆。
- 证据提交到本地分支。

### 约束（沿用）

- 只在本地分支操作，绝不 push；不重启引擎、不安装 app.asar、不改 `engine.env`/token。

---

## Phase 3.3 实现卡 — 任务 DAG + Reviewer + 同计划基线（2026-12-01 派发，2026-12-01 实现）

> 来源：本计划 §3.3（依赖 3.2、1.4）；群聊 seq 217。
> 实现证据：`docs/testing/PHASE3_33_DAG_2026-12-01.md`。
> 实现提交：`9bf226a`（父 `226d29d`）。

### 要求（摘要）

1. DAG 调度：`dependsOn` 全部 done（`COMPLETED`；有 reviewer 时须 `approved`）才调度；
   依赖 `FAILED`/`CANCELLED` → 依赖方 `FAILED` + `blocker=dependency_failed` 并点名。
2. 环拒：用持久化 `depends_on_json` 传递检测，`dependency_cycle`/409 点名完整路径。
3. 聊天自动 `dependsOn`：仅显式 reply 链，或“同 agent 最近一条 action 投递 + 上一任务
   已完成 + 当前卡在终态后创建”的顺序 follow-up；并行卡不自动。
4. 同计划基线：派发时（依赖全部 done 后）重切依赖方 worktree 到最终 harvest。
5. 依赖/写范围等待不计入 `QUEUE_TIMEOUT_MS`（`pending_reason=waiting_on_dependency` /
   `write_overlap`）。
6. 零改动中间任务回退依赖 Run 的 `worktree_base_commit`，保持更早基线。
7. 多依赖：调度取并集；线性 harvest 收敛取后代，兄弟分歧**拒绝计划**
   （`dependency_baseline_divergence`），不做三方合并。
8. Reviewer 只读：不占写槽、不 harvest、以目标 harvest 为基线；`task_review` 提交
   `approved` / `changes_requested`；`task_status.review` 暴露状态与 verdict。
9. 补 3.1.x E-4/E-5/E-6 与 3.2 E-8(b)(c)(d) 回归用例。

### 折叠勘误

- 3.2 re-review E-1：`abs` 作用域标签统一正斜杠。
- 共享 cwd 重放无 retry 血缘、旧 `{a,b}` 重试可见失败、无 task 行 worktree 手工
  清理：均记录在证据文档。
- 3.1.x E-7 取消差异按要求不改，仅记录。
- `test/phase3-2-write-range.test.js` 补末尾换行。

### 验收

- 后端 typecheck 0 错；`test/phase3-3-dag.test.js` 19/19；全树 `npm test` 无新增失败
  （既有 P0-1 环境项除外）。
- schema v20：`tasks.review_json`，增量 + 可逆。
- 证据提交到本地分支。

### 约束（沿用）

- 只在本地分支操作，绝不 push；不重启引擎、不安装 app.asar、不改 `engine.env`/token。

---

## Phase 3.3.x 修复卡 — 3.3 交叉评审 errata E-1…E-7（2026-12-01 派发，2026-12-01 实现）

> 来源：`docs/upgrade/XREVIEW_P3_33_DAG_2026-12-01.md`（3.3 交叉评审 PASS，0 blocker，
> 7 errata）；群聊 seq 221。父提交 `7ba99e4`（3.3 复核报告）。
> 实现证据：`docs/testing/PHASE3_33X_E1_E7_2026-12-01.md`。

### 修复内容（仅 7 条 errata）

1. **E-1（medium）聊天自动 dependsOn 收紧**：删除按时间顺序的 follow-up 推断；
   只有显式 `reply_to` 链自动依赖。reply 链的 harvest 若已不是当前 base 的安全
   基线（base 不是 harvest 的祖先/相等）则回退 HEAD 并写日志。更正证据中
   “调用方仍可显式传 depends_on 覆盖”的错误说法：聊天派发路径没有该输入。
2. **E-2（medium）reviewer 只读边界**：解析出的 workspace 不是 worktree
   （`taskWorktrees=false`、shared、非 Git、显式 cwd）时，以
   `reviewer_requires_worktree`/409 拒绝创建 reviewer；worktree 模式行为不变。
   证据 §2.8/§6 记录“shared 模式无法强制只读”。
3. **E-3（low）无 verdict reviewer 的可观测性**：reviewer 未出 verdict 就结束时，
   除 reviewer 日志外也写目标任务时间线，说明目标保持 `pending_review`、依赖方继续等待。
4. **E-4（low）被拒计划不留 session**：`_validateDependencyGraph()` 移到
   `ensureSession()` 之前；被拒计划不产生 session、task、Run 或 worktree。
5. **E-5（low，doc）**：`test/phase3-3-dag.test.js` 补末尾换行；更正 3.3 证据
   §3 的换行表述。
6. **E-6（low，doc）**：更正 §2.2 的 `details.cycle` → 协议层展平为 `cycle`；
   在 3.2 的两份证据中标注“本轮结论已被 3.3 (`9bf226a`) 取代”。
7. **E-7（trivial）**：`pump()` 中 `_writeRangeHoldLogged.delete` 缩进对齐。

### 明确不在本卡

- 不改 3.1.x E-7 取消语义（仍为产品决策项）。
- 不做 3.4 PlanDraft / 确认卡 / UI。
- 不改 schema（保持 v20）。

### 验收

- 后端 typecheck 0 错；`test/phase3-3-dag.test.js` 22/22（含 E-1/E-2/E-3/E-4 新回归）；
  关联 5 套件 52/52；全树 `npm test` 325/324/1，唯一失败为既有 P0-1 环境项
  （`security-isolation.test.js:292`）。
- 证据：`docs/testing/PHASE3_33X_E1_E7_2026-12-01.md`，提交到本地分支。

### 约束（沿用）

- 只在本地分支操作，绝不 push；不重启引擎、不安装 app.asar、不改 `engine.env`/token。

---

## Phase 3.4 卡 — 计划确认卡后端（2026-12-01 派发 / 实现）

> 来源：群聊 seq 225（Muse 派发）。父提交 `6523228`（3.3.x 复核 PASS）。
> 实现证据：`docs/testing/PHASE3_34_PLAN_2026-12-01.md`。

### 要求（摘要）

1. 规划成员输出 JSON `PlanDraft`（tasks / name / description / chat_id）；
   每个 task 含 `key`、`agent`、`prompt`、`description?`、`write_paths?`、
   `dependsOn?`、`role?`、`review_of?`。
2. 后端 `plan_*` 工具在创建任何东西之前纯校验：成员、写范围、依赖、
   Reviewer、循环；被拒计划不留 task/Run/worktree/session。
3. 计划生命周期：`draft → validated → confirmed → landed`，被拒为 `rejected`；
   未校验不落地、未确认不创建任务；确认只创建草稿中恰好那些任务；被拒计划可修后重提。
4. 确认是独立步骤：记录确认人/时间；验证后草稿变更必须重新验证，过期验证不能落地。

### 实现要点

- 新增 `src/plans.js`（`PlanService`）与 `plan_submit` / `plan_update` /
  `plan_validate` / `plan_confirm` / `plan_status` / `plan_list` 工具。
- 校验复用 scheduler 的 canonical write range、DAG/环与 reviewer worktree 规则；
  reviewer 的 `review_of` 自动成为依赖边。
- 草稿持久化于 `plan_drafts`，schema **v21**，增量 + 可逆（inverse `DROP TABLE`）。
- `plan_confirm` 仅 human/master 可调用；提交/校验允许 human/Muse/master。
- 确认时重新校验并比对规范化内容 SHA-256；过期验证返回
  `plan_stale_validation`（状态退回 draft）。
- 落地按依赖拓扑创建任务并记录 `landed_tasks:[{key,task_id}]`；中途失败尽力回滚并
  保留 `landing_error`，返回 `plan_landing_failed`，不静默成功。

### 折叠勘误（3.3.x 复核）

- E-1：`ensureSession()` 后移到 divergence/write-range/reviewer workspace 拒绝之后，
  被拒计划不再留 session 行。
- E-2：`_noteReviewerWithoutVerdict()` 统一写入目标时间线；覆盖 `finish()`、
  `cancel()` queued/未启动、queue timeout、重启 `_finalizeFailedTask()`。
- E-3：3.3 证据 §6 补 shared/non-Git 无法强制 reviewer 只读的说明。
- E-4：`cancel()` 中 `_writeRangeHoldLogged.delete` 缩进对齐。
- E-5：Q-B 固定 `wait(800)` 改为状态轮询，消除并行全树 flake。

### 验收

- typecheck 0 错；`test/phase3-4-plan.test.js` 18/18；关联 5 套件 60/60；
  全树 `npm test` 343/342/1，唯一失败为既有 P0-1 环境项
  (`security-isolation.test.js:285`)，Q-B 通过。
- schema v21：`plan_drafts`，增量 + 可逆。
- 证据：`docs/testing/PHASE3_34_PLAN_2026-12-01.md`，提交到本地分支。

### 明确不在本卡

- 不做 GUI 确认卡（后续 dsh 前端任务）。
- 不改 3.1.x E-7 取消语义。
- 不改 engine 重启 / `app.asar` / `engine.env` / token；不 push。

### 约束（沿用）

- 只在本地分支操作，绝不 push；不重启引擎、不安装 `app.asar`、不改
  `engine.env`/token。

---

## Phase 3.4 前端卡 — 计划确认卡（2026-12-01 派发 / 实现）

> 来源：群聊 seq 229（Muse 派发）。父提交 `c10bd38`（3.4 后端复核 PASS）。
> 实现证据：`docs/testing/PHASE3_34_GUI_2026-12-01.md`；
> 截图：`docs/design/evidence/phase3-4-plan-card-2026-12-01/`。

### 要求（摘要）

1. 群聊里把规划成员的 PlanDraft 渲染成确认卡：名称/描述、任务清单
   （成员、prompt/描述、写范围、dependsOn、Reviewer + review_of）、计划状态。
2. `validated` 明确表示“可以确认”；`rejected` 展示结构化错误（哪个任务、哪条
   规则、哪个路径），不是一段无法定位的字符串。
3. 确认按钮**仅用户可用**（Muse/执行器 token 调 `plan_confirm` 会 403，GUI 走
   human 路径）；确认后展示 `landed_tasks`（key → task_id），落地失败展示
   `plan_landing_failed`/`landing_error` 与部分状态，绝不静默声称成功。
4. 计划状态从 `plan_status` 刷新；草稿改动后后端会让校验失效，UI 不得残留
   旧的“已校验”。

### 实现要点

- 新增 `PlanConfirmationCard`（单卡）与 `ChatPlanBanner`（群聊容器），挂在
  ChatPage 的 WakeBanner 之后；无计划时不渲染占位。
- 新增 `gui/src/lib/plan-card.ts`（纯规则：状态文案、确认门禁、错误中文解释、
  列表合并、落地结果可见性）与 `gui/src/lib/plans.ts`（`plan_list` 轮询 +
  `plan_status` 单条重读 + `plan_confirm`）。
- 数据链路：`WorkbenchApi` → preload → `engine:plan-*` IPC → `EngineManager.callTool`；
  错误体按 JSON 解析，403/`plan_not_validated`/`plan_stale_validation`/
  `plan_already_confirmed`/`plan_landing_failed` 各有中文文案。
- 防陈旧：`plan_list` 4 秒轮询（页面隐藏暂停，回到前台立即刷新），按
  `updated_at` 合并、同时间戳取更安全状态；确认成功/失败后都再读一次
  `plan_status`，所以部分落地与“草稿已改”都能立刻反映。
- 最近一次 `landed` 只在 10 分钟内、且是最新计划时显示为卡片；未落地的计划
  一直显示。
- 新增仅预览路由 `#/preview/plan-card`（懒加载、不在导航中），用固定数据渲染
  真实组件，作为无 GUI token 环境下的视觉证据入口。

### 折叠勘误

- 3.4 复核 E-1（shared reviewer：plan 路径 200/rejected vs createTask 409）：
  选择**文档口径**，不改 plan API；UI 按 `state=rejected` + `validation.errors[]`
  渲染，卡片证据 §5 写清差异。
- 3.4 复核 E-2（部分落地无 retry）：只写文档（人工恢复步骤见后端证据 §9.1），
  卡片在部分落地时提示 §9；未实现 `plan_retry_landing`。
- 3.4 复核 E-3（复审 COMPLETED 任务清旧 verdict）：只写文档（后端证据 §9.1）。
- 3.4 复核 E-4（空 executor 集合放行任意 agent）：`src/plans.js` 收紧为
  `plan_no_executors`，补 1 条后端回归（19/19）。
- 3.1 复核 E-4：补 `blocker=workspace_merge` 与 `pending_reason=write_slot`
  中文标签，并顺手补齐 `write_overlap` / `waiting_on_dependency` /
  `dependency_failed`。

### 验收

- GUI typecheck 0 错；新增 `gui/test/phase3-4-plan-ui.test.ts` 11/11；
  GUI 全量 `npm test` 252/252。
- 后端 `check-syntax` 67 文件 0 失败；`test/phase3-4-plan.test.js` 19/19；
  全树 `npm test` 344/343/1，唯一失败为既有 P0-1 环境项
  (`security-isolation.test.js:285`)，Q-B 通过。
- 开发构建 `#/preview/plan-card` 截图 4 张卡（已校验/已拒绝/部分落地/已落地），
  0 console error、0 异常。
- 证据：`docs/testing/PHASE3_34_GUI_2026-12-01.md`，提交到本地分支。

### 明确不在本卡

- 不实现 `plan_retry_landing`（后续卡）。
- 不改 3.1.x E-7 取消语义。
- 不改 plan API 形状与 schema（仍 v21）。
- 无 GUI token，未做真实引擎的端到端确认（证据 §7 已明确标注）。

### 约束（沿用）

- 只在本地分支操作，绝不 push；不重启引擎、不安装 `app.asar`、不改
  `engine.env`/token。

## Phase 3.5 卡 — per-Run MCP 桥（2026-12-01 派发 / 实现）

> 来源：群聊 seq 233（Muse 派发）。父提交 `893e282`（3.4 前端复核 PASS）。
> 验收：桥只暴露本 Run 作用域；token 过期/泄漏可回收；Review/Artifact/审批可结构化提交。

### 实现

- 新增 `src/run-bridge.js`：每个 Run 一个 `127.0.0.1:0` HTTP MCP 端点，每 Run
  32 字节随机 Bearer token（内存只存 SHA-256），7 个工具全部隐式绑定该 Run：
  `run_task_read` / `run_review_submit` / `run_artifact_write` /
  `run_artifact_read` / `run_artifact_list` / `run_approval_request` /
  `run_approval_status`。
- Scheduler：Run 启动时建桥（失败则 fail-closed），`finish`、启动失败、
  stop_unverified、shutdown 全部撤销并关闭；无桥路径保持同步语义
  （`_startExecutor` 拆分）。
- Schema v22 `run_artifacts`（additive + reversible）。Artifact 内容存 SQLite。
- 每任务私有 MCP 配置增加第二个 server `workbench-run`，不替换原工具面。
- 开关：`RUN_BRIDGE=0` 可整体关闭。

### 安全

- 仅 `127.0.0.1`；每次请求重新认证；token 绑定监听器（A 的 token 打到 B 端口 401）。
- 非 POST 405、错误路径 404、非法 JSON 400/-32700、超大 body 413、带 Origin 403；
  不发任何 CORS 头。
- Token 不进任务行、任务时间线或日志；用例断言时间线不含明文。

### 折叠勘误（3.4 前端复核）

- E-1：`useChatPlans` 增加 per-chat generation + 捕获 chatId + 序号三重判定；
  `refreshPlan` 同样受 generation 保护。
- E-2：重拍 `docs/design/evidence/phase3-4-plan-card-2026-12-01/`（含完整结构化
  错误明细与全页图）。
- E-3：无法解析的 2xx 确认响应改为未知结果（`MALFORMED_CONFIRM_ERROR`），
  不再与成功提示同屏。

### 验收

- 后端 `check-syntax` 68 文件 0 失败；新增套件 10/10；
  全树 `npm test` **354/353/1**，唯一失败为既有 P0-1 环境项
  (`security-isolation.test.js:285`)。
- GUI typecheck 0 错；GUI 全量 **254/254**（16 layout + 238 chat）。
- 4 项变异检查均被对应用例捕获，恢复后全绿。
- 证据：`docs/testing/PHASE3_35_BRIDGE_2026-12-01.md`。

### 明确不在本卡 / 收口项

- 不实现 `plan_retry_landing`；不改 3.1.x E-7 取消语义；不改 plan API 形状。
- 未做真实 claude/dsh CLI 经桥的端到端调用（协议面与生命周期已分别覆盖）；
  与 3.4 真实 plan_confirm E2E 一并在 Phase 3 收口时补跑。

### 约束（沿用）

- 只在本地分支操作，绝不 push；不重启引擎、不安装 `app.asar`、不改
  `engine.env`/token。
