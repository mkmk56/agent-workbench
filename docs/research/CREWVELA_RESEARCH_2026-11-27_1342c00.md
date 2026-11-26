# CrewVela 深度研究报告（升级工程 · 第一阶段）

> 研究对象：`github.com/token-hunter/CrewVela`（Public，MIT，v0.1.0 Beta）
> 研究 HEAD：`1342c006fc84f24ef8a50cf6a266a7b7c298b758`（main）
> 研究日期：2026-11-27
> 研究方式：GitHub REST（读取 git tree）+ `raw.githubusercontent.com` 读取源码文本；**未 clone、未下载压缩包、未构建、未运行任何 CrewVela 代码**。
> 证据分级：**[源码]** = 已读到对应文件/函数；**[文档]** = 仓库官方文档或 README 自述；**[推测]** = 尚未验证的推断，明确标注，不当作事实。

---

## 0. 摘要（TL;DR）

1. **CrewVela 的定位是“多 Agent 工作台”，不是“一个模型扮演多个角色”。** 每个成员绑定一个真实 Runtime（Claude Code / Codex / Kimi / Pi / OpenCode / ZCode / DeepSeek Harness / Antigravity），每个任务轮次由后端启动该 Runtime 的真实子进程（ACP 子进程或 PTY/CLI），并把 stdout/协议事件、退出码、Git 提交和验收命令结果落库。**[源码 + 文档]**
2. **协作分成四条不同链路，不应混为一谈**：① 会话定向通信（`crewvela send` → 持久化队列 → PTY/ACP 投递）；② 公共团队会话（轮次讨论 / 并行发言 / 分工计划）；③ 项目任务 DAG（SQLite 调度器 + Worktree + Review + 验收）；④ 全自动托管（Planner → Engineering → Review → Integration，宿主验收后合并）。**[源码 + 文档]**
3. **状态以 SQLite 为唯一事实源**（`multi-agent.db`，schema v9，22 张 `ma_*` 表，WAL）。调度器通过 1 小时租约 + 15 秒心跳、每 Agent 最多 1 个活跃 Run、写范围串行化、重试退避、停止未确认隔离来保证不重复执行。**[源码]**
4. **GUI 是高信息密度的 IDE 式工作台**：可收起/可拖拽（也支持键盘）的左右侧栏、工作区标签、终端网格、右侧 Files/Git/Browser/Terminal/Multi-Agent 面板、团队会话 + 任务详情 + 成员活动 + 审批中心。**[源码]**
5. **最值得警惕的三点**：终端状态识别驱动的消息注入天然脆弱；CLI 协作运行不应用成员级模型覆盖（`agent.model = None`）；超大单文件（`lib.rs` 9,409 行、`executor.rs` 9,366 行、`store.rs` 9,395 行）带来维护与评审成本。**[源码]**

---

## 1. 研究范围、方法与限制

### 1.1 覆盖范围

| 项目 | 数量/结果 | 说明 |
|---|---|---|
| 仓库文件（blob） | 1,432 | 来自 `git/trees/{HEAD}?recursive=1`，未截断 |
| 顶层分布 | `src/` 496、`tests/` 367、`src-tauri/` 240、`issues/` 150、`docs/` 122 | `issues/` 为项目过程记录，不是 GitHub Issues |
| 前端组件 | `src/components/` 138 个文件（129 `.tsx` + 8 `.ts` + 1 `.css`） | 另有 81 个 CSS 文件 |
| Rust 模块 | 163 个 `.rs`；`multi_agent/` 49 个文件 | 后端核心 |
| Tauri 命令 | 286 个 `#[tauri::command]` | `src-tauri/src/lib.rs` |
| SQLite 表 | 22 张 `ma_*` 表 | `multi_agent/store.rs` |
| 测试文件 | 367 个（246 `.mjs`、42 `.html`、39 `.tsx`、20 `.cjs`、18 `.ts`） | 以 Node `--test` + 隔离 IPC/UI 夹具为主，另有 Rust `#[test]` |
| 本次精读文件 | 约 35 个（清单见 §12） | 其余按目录/符号/文档抽样 |

### 1.2 方法

- 用 1 次 GitHub API 取完整 git tree；文件内容全部走 `raw.githubusercontent.com` 的只读文本，避免 API 60 次/小时限额。
- 对超大文件（`lib.rs`、`executor.rs`、`store.rs` 均 400 KB 级）采用“头部模块文档 + 符号索引 + 关键函数段精读”，没有逐行读完全部 9k 行。
- **没有**执行 `npm install`、`cargo build`、`tauri dev`，没有运行它的测试；因此“它能跑”只以源码结构、官方文档和作者自述为依据。

### 1.3 证据等级约定

- **[源码]**：结论直接来自当前 HEAD 的代码，附文件与函数/行号。
- **[文档]**：来自 README、`docs/*.md`、`Cargo.toml`/`package.json` 等官方自述。
- **[推测]**：未验证；文中会显式写“推测”。
- **注意文档时效**：`docs/arch/arch-report.md` 标注生成于 2026-08-09，只描述 21 个组件，而当前 `src/components/` 有 138 个文件，**该文件已过期**，本报告只把它当历史材料，不作为现状依据。**[源码/文件元数据]** 同理，`docs/model-assignments.md` 开头明确写“历史说明……不代表当前能力”。**[文档]**

---

## 2. 项目简介

CrewVela 是一个 **Tauri 2 + React + TypeScript + Rust** 的桌面多 Agent 工作台。它不提供模型推理服务，而是把用户本机已经安装、已经登录的编程 Agent CLI 放进同一个窗口：组织会话、投递消息、拆解任务、隔离工作树、收集执行结果。**[文档 README + 源码 Cargo.toml/package.json]**

官方自述的关键卖点：

- 同一工作台里并排使用不同 Agent；一个实现、一个 Review；卡住时交接给另一个 Agent。**[文档]**
- 原生接入 8 个 Agent 系列：Claude Code、Codex、Antigravity、ZCode、Kimi、DeepSeek Harness、OpenCode、Pi。**[文档 README 表格；源码 `COLLABORATION_CLI_RUNTIMES` 恰好 8 项]**
- 项目协作支持 Bot 模式：单成员交付，或多成员“实现 / 审查 / 联调”分工；可全自动托管。**[文档]**
- 会话与工作区管理：网格分屏、工作区搜索、会话筛选、Git worktree。**[文档]**
- 可选本地共享记忆。**[文档]**

**重要事实边界（作者自己写在 README 里的）**：通信需要“受支持且已加载工具的会话”；**“已排队不等于已送达、已读或回复”**。**[文档 README:57]** 这句话应作为评估所有“消息成功”UI 的前提。

版本与发布：`package.json`/`Cargo.toml` 均为 `0.1.0`；README 标注 Beta。Windows x64 提供未签名 NSIS 安装包；macOS Apple Silicon 提供 ad-hoc 签名 DMG；macOS Intel/Linux 未完成原生验收。**[文档]**

---

## 3. 技术栈

### 3.1 前端

| 层 | 选型 | 证据 |
|---|---|---|
| 框架 | React 18.3 + TypeScript 5.6 | `package.json` |
| 构建 | Vite 6.4 + `@vitejs/plugin-react` | `package.json` |
| 桌面 API | `@tauri-apps/api` 2.x，插件：clipboard / dialog / notification / opener | `package.json` |
| 终端 | `@xterm/xterm` 5.5 + canvas/fit addon | `package.json` |
| 富文本 | `react-markdown` + `remark-gfm` | `package.json` |
| 图标 | `@phosphor-icons/react` | `package.json` |
| Agent 协议 | `@agentclientprotocol/claude-agent-acp`、`codex-acp`、`@modelcontextprotocol/sdk`、`@playwright/mcp` | `package.json` |

### 3.2 后端（Rust）

| 能力 | 选型 | 证据 |
|---|---|---|
| 桌面框架 | Tauri 2（`protocol-asset`、`unstable` 多 webview、`tray-icon`、macOS private API） | `src-tauri/Cargo.toml` |
| 异步/线程 | tokio（sync/macros/rt-multi-thread/time）+ 标准线程 | `Cargo.toml`、`executor.rs` |
| 终端 | `portable-pty` 0.8（仓库内 vendored patch） | `Cargo.toml`、`vendor/portable-pty` |
| 数据库 | `rusqlite` 0.40（bundled SQLite） | `Cargo.toml`、`store.rs` |
| 凭据 | `keyring` 3（Windows native / Apple native / Linux Secret Service） | `Cargo.toml`、`secrets.rs` |
| HTTP | `reqwest`（rustls） | `Cargo.toml` |
| 定时 | `chrono` + `cron` | `Cargo.toml`、`automation.rs` |
| 终端解析 | `vt100`（ZCode OpenTUI 重绘需要当前屏而不是历史拼接） | `Cargo.toml` 注释 |
| 压缩/打包 | `zip`、`tar`、`flate2`、`png`、`image` | `Cargo.toml` |
| 平台 | Windows：junction、clipboard-win、WinRT 通知、注册表、Job API；macOS：ObjC2 / WKWebView 截图 | `Cargo.toml` |

### 3.3 构建与测试

- 前端/桌面：`npm run dev`、`npm run build`（`tsc && vite build`）、`npm run tauri -- build`；Windows NSIS、macOS `.app`/`.dmg`。**[文档 README + package.json]**
- 测试：`node --test tests/*.test.{cjs,mjs,ts}`；另有 `tests/*.ui.mjs`、`*.html` 夹具、`cargo test` 内联测试。**[源码 package.json + tests 目录]**
- 注意：仓库把大量验证做成“隔离 IPC 的 UI 夹具 + 假 PTY + 可注入执行器”，而不是只做单元测试；这与其“不向用户现有会话投递测试消息”的原则一致。**[文档 `docs/collaboration-conversation.md`]**

---

## 4. 系统架构图

```mermaid
flowchart LR
  subgraph UI["React 前端 (src/)"]
    APP["App.tsx 主状态机"]
    SIDEBAR["AppSidebar / SessionList / WorkspaceTabs"]
    WS["Workspace: 终端网格 + 右侧面板"]
    MA["MultiAgentWorkspace / GroupChat / Task Details"]
    SET["Settings / Runtime / SkillCenter / Automation"]
    XTERM["xterm.js TerminalPane"]
  end

  subgraph IPC["Tauri IPC"]
    CMD["286 个 #[tauri::command]"]
    EVT["emit 事件: pty/acp/runtime/notification/..."]
  end

  subgraph CORE["Rust 核心 (src-tauri/src/)"]
    LIB["lib.rs 装配层"]
    SESS["sessions.rs 会话状态机"]
    PTY["pty.rs PTY 管理器"]
    CTRL["control.rs 队列/投递/限流"]
    MSG["messaging.rs crewvela CLI"]
    AUTO["automation.rs 定时/事件触发"]
    MA_CORE["multi_agent/: projects, tasks, runs, review, conversation, executor, store, bridge, governance, delegation, managed_delivery"]
    ACP["acp.rs / native_acp_sessions.rs"]
    WT["worktree.rs 隔离"]
    MEM["ai_memory.rs 共享记忆"]
    SKILL["skill_center.rs"]
  end

  subgraph RT["Runtime 适配 (真实子进程)"]
    CL["claude / codex / kimi / pi / opencode / zcode / dsh / agy"]
    MCP["进程内 MCP/HTTP Bridge 127.0.0.1:0"]
  end

  subgraph DB["本地持久化"]
    SQL[("multi-agent.db (WAL, schema v9)")]
    JSON["sessions.json / automations.json / runtime-model-defaults.json"]
    OUT["outbox/ 消息文件"]
    WORK["worktrees/ 独立工作树"]
    ART["artifacts / knowledge / memory"]
  end

  APP --> CMD
  SIDEBAR --> APP
  WS --> APP
  MA --> APP
  SET --> APP
  XTERM --> CMD
  CMD --> LIB
  EVT --> APP
  LIB --> SESS & PTY & CTRL & AUTO & MA_CORE & ACP & WT & MEM & SKILL
  MA_CORE --> PTY
  MA_CORE --> SESS
  MA_CORE --> ACP
  MA_CORE --> WT
  MA_CORE --> MCP
  MCP --> CL
  PTY --> CL
  ACP --> CL
  MSG --> CTRL
  CTRL --> PTY
  SESS --> SQL
  MA_CORE --> SQL
  AUTO --> JSON
  CTRL --> OUT
  WT --> WORK
  MA_CORE --> ART
```

**架构要点**

- 前端是单一 `App.tsx` 主状态机（139 KB）驱动所有视图；后端 `lib.rs`（425 KB）是唯一装配点，向 286 个命令暴露能力。**[源码]**
- `multi_agent` 是协作核心：任务/运行/评审/会话/托管都在这里，且直接调用 `pty`、`sessions`、`acp`。**[源码 `mod.rs`]**
- 每个协作 Run 都会通过 `CollaborationBridge` 获得一个仅限本 Run 的本地 HTTP MCP 端点与 Bearer token；Agent 用它读任务、提交 Review、发布产物、请求审批、心跳、检索知识与记忆。**[源码 `bridge.rs:95`、`prompt_contract`]**

---

## 5. 核心模块结构

| 模块 | 主要文件 | 职责 | 关键入口 |
|---|---|---|---|
| 应用装配/IPC | `src-tauri/src/lib.rs` | 286 个 Tauri 命令、窗口/托盘/启动/恢复、事件发射 | `generate_handler!`（约 6576 行） |
| 会话 | `sessions.rs`、`pty.rs` | 会话记录、状态机、PTY 启动/输入/输出缓冲、trust 对话框 | `PtyManager`、`SessionManager` |
| 消息队列 | `control.rs`、`messaging.rs`、`session_mcp.rs` | 入队、限流、投递、outbox、`crewvela sessions/send` | `SessionActionQueue`、`send_at` |
| 多 Agent 域模型 | `multi_agent/domain.rs` | `AgentRuntimeKind`、`AgentRole`、`AgentProfile`、任务/运行/评审/事件类型 | 52 structs / 19 enums |
| 调度与执行 | `multi_agent/executor.rs` | `MultiAgentSupervisor`、`schedule_until_idle`、`execute_run`、各 Runtime Adapter | `execute_run:2131` |
| 协作桥 | `multi_agent/bridge.rs` | 127.0.0.1 随机端口 HTTP MCP，按 Run 授权 | `dispatch:326` |
| 治理 | `multi_agent/governance.rs` | 静默期检查、语义 Watchdog、人工干预 | `evaluate_quiescence`、`schedule_watchdog` |
| 团队会话 | `multi_agent/conversation.rs` | 公共会话、轮次、并行发言、分工计划、计划落地 | `ConversationSupervisor:1758` |
| 托管交付 | `multi_agent/managed_delivery.rs` | Planner/Engineering/Review/Integration、验收回执、合并 | `prepare`、`settle_idle_managed_plan` |
| 设计委派 | `multi_agent/delegation.rs` | 执行中的 Agent 向另一成员请求只读设计并恢复 | `request_design:220` |
| 持久化 | `multi_agent/store.rs` | SQLite schema v9、22 表（另有 `conversation.rs` 9 表、`delegation.rs` 1 表）、任务/运行/消息/记忆/知识 | `MultiAgentStore` |
| 运行时探测 | `multi_agent/runtime.rs` | 9 个 Runtime 定义、版本、能力、升级 | `DEFINITIONS` |
| ACP | `acp.rs`、`native_acp_sessions.rs` | 原生聊天/托管 ACP 会话、权限、取消 | `NativeChatFlavor` |
| 自动化 | `automation.rs` | Once/Interval/Daily/Weekly/Cron/SessionEvent 触发 | `AutomationTrigger` |
| 审批 | `approvals.rs` | Ask/Allow/Deny 三档与统一干预中心卡片 | `ApprovalCard` |
| 共享记忆 | `ai_memory.rs` 及子模块 | 可选本地记忆服务、安装/验证/桥接 | `ai_memory_*` |
| Skill | `skill_center.rs` | Skill 安装、分发、市场、回滚 | `skill_center_*` |

---

## 6. Agent 核心执行引擎

### 6.1 注册、身份与角色

- 运行时枚举 `AgentRuntimeKind` 包含 8 个协作 CLI：`ClaudeCode`、`Codex`、`KimiCode`、`Pi`、`OpenCode`、`ZCodeCli`、`DeepSeekHarness`、`Antigravity`；另有仅供独立原生聊天的 `ClaudeChat`/`KimiChat`/`PiChat`/`CodexChat`/`OpenCodeChat`、`ZCode`，以及只读历史哨兵 `MiniMaxCode`/`Unsupported` 和已退役的 `OhMyPi`。退役项 `is_retired()`，永不执行。**[源码 `domain.rs:3-77`]**
- `AgentProfile` 字段：`runtime_kind`、`role`（Orchestrator/Worker/Reviewer/Integrator）、`description`、`persona`（Efficient/Concise/Rigorous/Innovative/Custom）、`permission_profile`（Default/Auto/Yolo）、`max_concurrency`、`capabilities`、`enabled`、`model`（`#[serde(skip)]`，见 §6.8）。**[源码 `domain.rs:298-322`]**
- 成员人格只约束“沟通风格与工作倾向”，不改变职责；职责由 `description` 表达。**[源码 `domain.rs:88-98`]**

### 6.2 独立运行机制（本次研究的核心结论）

**结论：多 Agent 是真正独立运行的，不是“主 Agent 生成内容冒充其他 Agent”。** 证据链：

1. **每个成员绑定真实 Runtime**：`adapter_for(kind)` 返回对应 Adapter；每个 Adapter 的 `execute()` 会构造并启动该 CLI 的真实命令。**[源码 `executor.rs:3359-3378` + 各 `impl AgentRuntimeAdapter`]**
2. **每个任务/轮次一个独立 Run 与线程**：`schedule_until_idle` 为候选任务 `claim_task`，然后 `std::thread::spawn` 调用 `execute_run`；`execute_run` 内 `adapter.execute(&request, cancelled)`。**[源码 `executor.rs:1879-1943`、`2419-2443`]**
3. **独立进程与独立工作目录**：Claude/Codex/Kimi/OpenCode/Pi/ZCode/DeepSeek 分别走 ACP 子进程、PTY、JSON CLI 或原生 stdio；每个 Run 有独立 `cwd`（Worktree/只读快照/隔离消息目录），`RuntimeRequest` 携带 `run_id`、`task_id`、`agent`、`cwd`。**[源码 `executor.rs:85-104`、`2131-2441`]**
4. **每 Agent 串行、跨 Agent 并行**：Store 的候选查询用 `COUNT(active runs) < a.max_concurrency` 限制；`max_concurrency` 在创建时被强制为 `1`。不同 Agent 可同时运行（除非写冲突）。**[源码 `store.rs:245-246`、`2379`；`executor.rs:1860-1865`]**
5. **独立取消**：每个 Run 一个 `Arc<AtomicBool>`，`pause/cancel` 会逐个置位并等待最多 5 秒；若进程停止未确认，`mark_run_stop_unverified` 冻结，禁止自动重试。**[源码 `executor.rs:1703-1769`、`2607-2615`]**
6. **独立会话与恢复**：`ma_agent_sessions`、`session_locator` 保存每个成员/任务的原生会话 ID；恢复时按 Runtime 校验（Codex thread、Pi session 文件、ZCode session 等）。**[源码 `executor.rs:2214-2258`、`store.rs` schema]**
7. **结果来自真实执行**：Adapter 捕获 stdout/协议事件与退出码；`finalize_successful_run` 写入 summary、验收结果、Git 内容哈希；托管任务还必须通过宿主验收命令并登记不可变提交。**[源码 `executor.rs:2479-2605`、`managed_delivery.rs`]**
8. **编排模型不产出成员正文**：规划者只输出 JSON 计划（`PlanDraft`），各任务仍由被分配成员的真实 Runtime 执行；`execute_discussion_turn` 的回复来自该成员的 Run。**[源码 `conversation.rs:2781-2810`、`2055-2236`]**

**边界**：所谓“独立”是“独立 CLI 子进程 + 独立账号/配置 + 独立会话/工作目录”，不是“CrewVela 自己推理”。模型请求仍发往各 CLI 配置的服务。**[文档 README:164]**

### 6.3 一次任务执行的调用链（源码级）

```
[UI] ma_start_project / ma_conversation_execute_plan
  → MultiAgentSupervisor::start / start_project
    → start_project: register_start → 后台线程 → activate_scheduler
      → schedule_until_idle(project)
        → store.route_runnable_tasks / ensure_runnable_wakeups
        → store.runnable_tasks_at   (依赖 done、next_retry_at、max_concurrency、非 manual)
        → store.claim_task_wakeup → store.claim_task (lease 60min)
        → thread::spawn(execute_run)
          → adapter_for(agent.runtime_kind).execute(&RuntimeRequest, cancelled)
            → ClaudeAdapter/CodexAdapter/... → ACP 子进程 / PTY / CLI JSON
          → verify_task_acceptance (执行验收命令)
          → checkpoint_task_workspace (Git 提交/内容哈希)
          → store.finalize_successful_run
        → RunHeartbeatGuard 每 15s heartbeat_run(lease 120s)
```

对应源码：`executor.rs:1573`（start_project）、`1841-1943`（候选/调度/线程）、`2131`（execute_run）、`2441-2443`（adapter 调用）、`2026-2064`（心跳）、`2514-2605`（验收/结算）。

### 6.4 生命周期与状态

- 任务状态：`ready/running/done/changes_requested/failed/cancelled` 等；Run 状态含 `queued/starting/running/waiting_input/waiting_approval/stopping/unconfirmed/failed/cancelled`。**[源码 `domain.rs`、`conversation.rs` 活跃状态常量]**
- 调度器以数据库为事实源，内存只是并发槽位；进程崩溃后 `recover_expired_leases` / `recover_managed_deliveries_at_startup` 回收。**[源码 `executor.rs:1833`、`managed_delivery.rs:1079`]**
- 停止未确认（`UnverifiedStop`）会保留活动 Run，避免“旧进程还活着、新 Run 又启动”的双执行。**[源码 `executor.rs:2607-2615`]**

### 6.5 任务委派、上下文隔离与工具调用

- **项目内委派**：任务按 `dependsOn` 形成 DAG；依赖未 `done` 不会被调度。写入范围必须明确，重叠范围必须通过依赖串行。**[源码 `conversation.rs:2730` 提示词、`2934-2942` 校验；`store.rs:2379` 依赖检查]**
- **上下文注入**：`RuntimeRequest` 含 `dependency_artifacts`、`user_instructions`、`shared_memories`、`collaboration_messages`、`design_context`；公共会话只注入“显式公开”的消息，不抓私信/思考/无关历史。**[源码 `conversation.rs:1-3` 模块文档；`executor.rs:2412-2440`]**
- **工具调用**：Agent 通过注入的 MCP 工具（`cc_task_read`、`cc_review_submit`、`cc_artifact_publish`、`cc_approval_request`、`cc_heartbeat`、`cc_knowledge_search`、`cc_memory_search`、`cc_memory_put` 等）或回退 HTTP action 访问项目状态；也可用 `CREWVELA_CLI sessions/send` 做会话间通信。**[源码 `bridge.rs:28-60`、`659-910`；`docs/runtime-cli-communication.md`]**

### 6.6 异常处理、中断、超时、重试

| 机制 | 实现 | 证据 |
|---|---|---|
| 运行超时 | `RUN_TIMEOUT = 60 * 60s`（任务级）；协调器 60s | `executor.rs:30`、`coordinator.rs:18` |
| 心跳/租约 | 15s 心跳，120s 租约；claim 时 1h | `executor.rs:2026-2064`、`1882` |
| 重试 | `max_attempts`、`next_retry_at`、`fail_run_with_retry`；延迟重试时调度器 sleep 250ms 继续 | `executor.rs:1961-1970`、`store.rs` |
| 中断 | 每 Run `AtomicBool`；`VISIBLE_RUNTIME_INTERRUPT_TIMEOUT=3s`；`cancel_stdin_write` | `executor.rs:33`、`1186`、`3219` |
| 停止未确认 | `UnverifiedStop` → 冻结、禁止自动重试、要求人工核对 | `executor.rs:2607-2615` |
| 崩溃 | 每 Run `catch_unwind`；线程异常 → `fail_run_with_retry` | `executor.rs:1913-1943` |
| 静默期 | `CollaborationGovernance::evaluate_quiescence` → Watchdog / WaitingForHuman / Complete | `executor.rs:1975-1985`；`governance.rs` |
| 人工审批 | Ask/Allow/Deny；卡片进统一干预中心 | `approvals.rs` |

### 6.7 结果回传与真实性

- **非托管任务**：Adapter 返回 `RuntimeResult { summary, session_locator }`；随后执行任务声明的验收命令（`verify_task_acceptance`），再对工作区做 Git 检查点/内容哈希，最后 `finalize_successful_run`。验收失败会 `fail_run_with_retry`。**[源码 `executor.rs:2479-2605`]**
- **托管任务**：额外校验写入范围（`validate_planned_delivery`）、基线仍是祖先（`merge-base --is-ancestor`）、Reviewer 按精确提交审查；Integrator 合并前要求项目仍 Active、托管计划仍运行。**[源码 `executor.rs:2336-2346`、`2558-2588`；`managed_delivery.rs`]**
- **设计委派**：源 Agent 只能从“已确认分工且已选参与者”中选目标；目标只读；交付需满足验收标准；源 Agent 从检查点恢复。**[源码 `delegation.rs:220-315`、`325-380`]**

### 6.8 模型路由的真实边界（重要发现）

- `execute_run` 开头执行 `agent.model = None;`。**[源码 `executor.rs:2149`]**
- 成员级模型选择（`ma_agents.model` + `conversation_models::Selection`）只在原生 ACP/CLI 路径生效，例如 Pi Adapter 在 `native_conversation` 时读取 `discussion_model_selection` 并传 `--model/--thinking`。**[源码 `executor.rs:4915-4925`；`conversation_models.rs`]**
- 结论：**CLI 协作运行使用各 CLI 自己的默认/全局配置，CrewVela 不保证“成员 A 用模型 X、成员 B 用模型 Y”**；要为成员指定模型，主要得在该 CLI 自己的配置里做。**[源码 + 文档 `docs/model-assignments.md` 历史说明]**
- 这是设计取舍，不是 bug；但对“每个 Agent 真正调用各自模型”的验收，应把“模型选择”与“运行时独立”分开看：运行时是独立的，模型路由由 CLI 自己决定。

---

## 7. 多 Agent 协作机制（逐拓扑）

### 7.1 定向消息（Direct Message）

- 发送方选目标会话 → 校验身份/目标 → 消息落盘 → 队列 → 按 Runtime 能力投递。**不要求先经过 LLM 规划**。**[文档 `docs/architecture.md`]**
- 项目内私信有可见范围：只对发送/接收任务可见，不进公共会话；知识/记忆检索也按私信范围过滤。**[文档 `docs/runtime-cli-communication.md:19`]**

### 7.2 公共团队会话（Team Chat / Group Chat）

- 一个项目、一条公共对话；消息带真实发送成员、轮次、回复对象、Task/Run。**[文档 `docs/collaboration-conversation.md:1`]**
- 三种模式：
  - **讨论（discussion）**：按成员依次发言、相互回应，再由实际成员汇总；默认一遍、整轮 10 分钟硬上限。**[文档；源码 `run_discussion_attempt`]**
  - **交换（exchange）**：允许定向回复追加后续轮次，最多 `(成员数 × (max_rounds+1))` 且 ≤24。**[源码 `conversation.rs:2244-2255`]**
  - **并行（parallel chat）**：`run_parallel_chat` 最多 3 个工作线程并发消费成员队列。**[源码 `conversation.rs:2156-2203`]**
- **执行项目（execution_plan）**：先由 1 个规划成员输出 JSON `PlanDraft`，后端校验成员、写范围、依赖、Reviewer 角色、循环依赖，然后在 UI 展示确认卡；用户点“按此分工执行”才创建工程任务并交给既有调度器。**[源码 `conversation.rs:2781-2942`、`apply_conversation_plan:3155`；文档]**
- **人工插话/暂停**：`ConversationSupervisor::interrupt/control`；未确认停止会保留冻结状态。**[源码 `conversation.rs:1917-1950`]**

### 7.3 项目任务 DAG（Project Team）

- 项目 → 成员 → 任务 → 依赖 → Run → Artifact → Review。任务可指定 `assignee`、`reviewer`、`workspace_mode`（Worktree/ReadOnly/SharedWrite）、`write_paths`、`verification_command`、`max_attempts`。**[源码 `domain.rs` + `store.rs`]**
- 写任务默认独立 Worktree；`SharedWrite` 或非 Git 项目会退化为“同一时刻只允许一个写 Run”的串行执行。**[源码 `executor.rs:1855-1859`]**
- Reviewer 任务只读、按基线提交审查；`ReviewVerdict` 驱动 `changes_requested` / `approved`。**[源码 `governance.rs:801+`；`executor.rs`]**

### 7.4 全自动托管（Managed Delivery）

- `ManagedTeamMode: Solo / Pair / Team`；`ManagedTarget` 记录 root、branch、base、planner、members、integration owner。**[源码 `managed_delivery.rs:20-65`]**
- 流程：Planner 产出计划 → Engineering 在独立 Worktree 实现 → Reviewer 按精确提交审查 → 宿主执行验收命令 → Integrator 合并 → 最终交付验证。**[源码 `managed_delivery.rs:282+`、`settle_idle_managed_plan:761`；`executor.rs:2558-2588`]**
- 托管计划有 3 次规划尝试上限；失败/不确定终态会停止重复派单。**[源码 `conversation.rs:2038-2044`、`2256-2272`]**

### 7.5 设计委派（Agent → Agent）

- 正在执行的成员（非 Reviewer）在独立 Worktree 中可向同项目、已授权、支持只读设计的另一成员请求“设计”；系统创建子任务、检查点、交付、验收、恢复。**[源码 `delegation.rs:168-315`、`325-420`]**
- 限制：目标只能是 ClaudeCode/Codex；源任务必须 Worktree；不能自我委派；同一执行只能登记一项设计委派。**[源码 `delegation.rs:168-174`、`256-266`]**

### 7.6 结果汇总、冲突与失败重分配

- **汇总**：讨论由实际成员汇总；项目由任务 DAG 的依赖与最终交付汇总；托管由 Integrator/宿主最终验证。**[源码/文档]**
- **冲突**：写入范围重叠必须在计划阶段用 `dependsOn` 串行，否则计划被拒；共享写入用互斥槽位。没有“自动三方合并/自动冲突解决”。**[源码 `conversation.rs:2934-2942`、`executor.rs:1855-1859`]**
- **失败重分配**：任务有 `max_attempts` 与退避；`changes_requested` 会增加尝试上限；没有看到“按能力/负载自动改派给另一成员”的实现。**[源码；推测：改派需人工 `ma_reassign_task`]**
- **人工审批**：权限提示可自动 Allow/Deny 或进干预中心；托管交付不会因关闭面板自动批准。**[源码 `approvals.rs`；文档]**

---

## 8. 消息通信机制

### 8.1 两条通信路径

| 路径 | 机制 | 适用 | 证据 |
|---|---|---|---|
| 会话通信 | `crewvela` CLI：`sessions` 列目标、`send --to <id> --body`；写入 outbox/队列，由 `control.rs` 投递到 PTY/ACP | 跨会话、跨项目、人发给 Agent | `messaging.rs`、`control.rs`、`docs/runtime-cli-communication.md` |
| 项目协作桥 | 本地 HTTP MCP（`127.0.0.1:0`），每 Run 独立 Bearer token 与 scope | 任务读取、Review、Artifact、审批、心跳、知识/记忆 | `bridge.rs:95`、`prompt_contract` |

### 8.2 数据结构与语义

- `QueuedMessage`、`MessageOrigin`、`MessageKind`（direct/broadcast/launch/handoff 等）、`DeliveryRecord`、`CommunicationDelivery`。**[源码 `control.rs:96-306`]**
- **持久化先于发布**：直接协作/自动化/广播先整批落盘，再进可投递队列；写盘失败不留下部分可投递消息。**[源码 `control.rs:565-592`、`736`；文档]**
- **投递条件**：目标必须“输入就绪”；忙碌、权限/登录提示、未识别状态不投递；多行用 bracketed paste + 延迟回车；人工提前回车会取消补发。**[文档 `runtime-cli-communication.md:9-11`]**
- **Pi 特殊路径**：受管 Pi 通过私有 `-e` 扩展读取独立收件箱并调用官方 `sendUserMessage`，不写 TUI；确认“Pi 已接收”不等于“模型已处理”。**[文档:23]**
- **回执**：`send` 成功 = 已持久化排队，不是已读/已回复。**[文档 README:57、runtime-cli-communication.md:7]**

### 8.3 事件与 UI 同步

- 后端通过 Tauri `emit` 推送 `pty-*`、`acp-*`、`*-chat-update`、`runtime-preferences-changed`、通知等事件；前端 `App.tsx` 监听并刷新快照。**[源码 `lib.rs` 事件名、`App.tsx`]**
- 另有轮询兜底（`pty_poll_all`、会话状态、心跳摄取 outbox）。**[文档:29]**

### 8.4 消息机制的已知边界

- 终端状态识别（就绪/忙碌/权限菜单）依赖屏幕文本与 hook，CLI 版本升级可能破坏。**[源码 + 文档]**
- 消息顺序由队列保证，但“目标是否真正处理”无法由发送方强保证；重复发送用 request id 去重。**[源码/文档]**
- 公共会话只注入显式公开消息，降低上下文污染，但也意味着“私下说过的话”不会自动进入团队上下文。**[文档/源码]**

---

## 9. 任务调度机制

### 9.1 调度器

- `MultiAgentSupervisor` 为每个项目维持一个调度线程；`schedule_until_idle` 循环：回收过期租约 → 路由可运行任务 → 生成唤醒 → 选候选 → 占槽 → 起线程 → 收集完成 → 静默期治理。**[源码 `executor.rs:1791-1992`]**
- 候选条件（SQL）：任务 `ready`、依赖全部 `done`、`next_retry_at` 到期、成员启用且能力匹配、无 manual 接管、该成员活跃 Run 数 < `max_concurrency`。**[源码 `store.rs:2360-2385`]**
- 每项目一个调度器实例，重复 `start` 会复用并记录 wake request。**[源码 `executor.rs:1524-1540`]**

### 9.2 并发控制

- 每 Agent 最多 1 个活跃 Run（`max_concurrency` 创建时固定为 1）。**[源码 `store.rs:245-246`、`2379`]**
- 写冲突：`SharedWrite` 或非 Git 的 `Worktree` 任务要求全局独占写槽；否则可并行。**[源码 `executor.rs:1855-1859`]**
- 会话并行：`run_parallel_chat` 最多 3 个成员同时发言。**[源码 `conversation.rs:2164`]**

### 9.3 唤醒、重试与熔断

- `ma_wakeups` + `idempotency_key`；`claim_task_wakeup`/`finish_wakeup` 防止重复消费。**[源码 `executor.rs:1867-1940`]**
- 重试：`next_retry_at` + 退避；延迟重试时调度器短暂 sleep 后继续。**[源码 `executor.rs:1961-1970`]**
- 自动化有自己的 `max_runs`、`max_consecutive_failures`、`overlap_policy`。**[源码 `automation.rs:35-60`]**
- 项目静默期：无活跃任务时进入 `CollaborationGovernance::evaluate_quiescence`；可能调度语义复核 Watchdog、等待人工、或标记项目完成。**[源码 `executor.rs:1975-1985`；`governance.rs`]**

### 9.4 取消/暂停

- `pause`：置位取消旗标、等待调度器退出（≤5s）、把运行中 Run 保留为可继续；`cancel` 在确认停止后把未完成任务置取消。**[源码 `executor.rs:1703-1769`]**
- 停止未确认：不自动重试，要求人工核对。**[源码 `executor.rs:2607-2615`]**

---

## 10. 状态持久化机制

### 10.1 SQLite

- 位置：`providers::config_dir()/multi-agent.db`。**[源码 `store.rs:41`]**
- 参数：`busy_timeout 5s`、`foreign_keys=ON`、`journal_mode=WAL`、`synchronous=NORMAL`。**[源码 `store.rs:51-53`]**
- Schema v9；22 张 `CREATE TABLE IF NOT EXISTS` 表：`ma_projects`、`ma_agents`、`ma_agent_sessions`、`ma_tasks`、`ma_task_dependencies`、`ma_runs`、`ma_run_logs`、`ma_runtime_events`、`ma_messages`、`ma_wakeups`、`ma_artifacts`、`ma_review_decisions`、`ma_approvals`、`ma_interventions`、`ma_semantic_watchdogs`、`ma_events`、`ma_memory_entries`、`ma_knowledge_documents`、`ma_agent_instructions`、`ma_handoff_locks`、`ma_meta`、`ma_agent_avatar_images`。另有会话/委派子模块自己的 `ma_conversation_*`、`ma_design_delegations` 等表。**[源码 `store.rs`、`conversation.rs`、`delegation.rs`]**
- 连接由 `Arc<Mutex<Connection>>` 串行化；WAL + 5s busy timeout 缓解并发写。**[源码 `store.rs:27-30`]**

### 10.2 其他持久化

- `sessions.json`：会话记录（供 `crewvela sessions` 发现目标）。**[源码 `messaging.rs:39-54`]**
- `outbox/`：CLI 消息文件；`automations.json`；`runtime-model-defaults.json`。**[源码/文档]**
- `worktrees/`：独立工作树；`artifacts/`、`knowledge/`、`memory/` 由表与文件共同承载。**[源码]**
- 配置写入采用 `providers::write_atomic`，避免半写。**[源码 `lib.rs` 导出/`providers`]**

### 10.3 恢复

- 启动时回收过期租约、恢复托管交付、检查未确认停止；不盲目重放旧轮次。**[源码 `executor.rs:1833`；`managed_delivery.rs:1079`；文档]**

---

## 11. GUI 与交互体验分析

### 11.1 整体布局

- **应用外壳**：左侧栏（会话/项目/归档/搜索）、中央工作区（标签 + 终端网格/多 Agent 视图）、右侧活动栏（Files/Git/Browser/Terminal/Multi-Agent 面板）。左右侧栏都可**收起**，并可**指针拖拽 + 键盘方向键**调整宽度，宽度偏好会保存。**[源码 `App.tsx:446-520`、`1948-2020`、`2500-2681`]**
- **工作区标签**：`WorkspaceTabs` 管理多标签、窗口控制；`App.tsx` 维护标签顺序与激活。**[源码]**
- **终端**：`TerminalPane` + xterm.js；PTY 后端支持输入、resize、输出缓冲、trust 对话框。**[源码 `package.json`、`pty.rs`]**

### 11.2 多 Agent 工作区

| 区域 | 组件 | 作用 |
|---|---|---|
| 项目/成员导航 | `CollaborationProjectNavigation`、`MultiAgentWorkspace` | 项目切换、成员管理、项目状态 |
| 团队会话 | `GroupChatPanel`、`ConversationSwitcher`、`ConversationMessageQueue` | 公共对话、@成员、队列/插话 |
| 分工计划 | `ConversationPlanCard`、`ConversationTaskView` | 计划确认、任务详情、依赖/写范围 |
| 成员活动 | `ConversationMemberActivity` | 实时状态、工具活动摘要、停止 |
| 审批/回执 | `ConversationApprovalRequests`、`ConversationReceiptPopover` | 权限审批、消息回执 |
| 执行证据 | `TaskRunRecords`、`TranscriptViewer`、`GrokExecutionDrawer` | Run 记录、转录、日志 |
| 委派 | `ConversationDelegationDetails` | 设计委派检查点/交付/恢复 |
| 设置 | `CollaborationSettingsPanel`、`CollaborationSupportPanel` | 成员/运行时/策略 |

**[源码：组件文件清单与导出]**

### 11.3 交互设计优点

- **状态诚实**：空输出、失败、超时、未确认停止都显示真实状态，不用固定话术冒充 Agent。**[文档 `collaboration-conversation.md:17`]**
- **来源可追溯**：每条成员消息关联轮次、回复对象、Task/Run、真实成员。**[文档]**
- **活动最小化暴露**：`conversation_activity.rs` 只持久化公开活动元数据（工具种类、状态、路径、操作），**不记录推理文本或任意命令/工具输出**。**[源码 `conversation_activity.rs:1、10-26`]**
- **可调整性**：侧栏可收起/拖拽/键盘调宽；会话输入框可纵向 resize（`ResizableConversationComposer`、CSS `resize: vertical`）。**[源码]**
- **无障碍**：resizer 有 `role="separator"`、tabIndex、键盘处理。**[源码 `App.tsx:2500-2520`]**

### 11.4 设计系统

- Token 层：近黑中性底（`#151515`）、微暖抬升面、陶土强调色（`#d97757`）、克制状态色、小圆角（4/6/8/9/13px）、系统 sans + 衬线展示字 + 等宽。**[源码 `src/styles/tokens.css`]**
- 大量独立 CSS（81 个）按功能域拆分，便于局部改，但也带来样式重复与优先级冲突风险。**[源码]**
- 组件文件 138 个，`App.tsx` 单文件 139 KB；信息密度高，接近 IDE 而非聊天应用。**[源码]**

### 11.5 GUI 层面的不足（源码可见）

- 对话区宽度可调主要体现在左右侧栏；团队会话内部的“成员列/任务详情列”是否可独立拖拽，未在已读代码中看到通用 splitter（**推测：不可自由调整，需进一步核对 CSS/组件**）。
- 终端消息注入的“就绪/忙碌”状态在 UI 上以活动状态呈现，但底层仍是屏幕识别，用户很难判断“消息是否真的被模型处理”。**[源码/文档]**
- 成员活动刻意不暴露原始工具输出，利于隐私，但不利于深度排障；需要打开原会话/转录。**[源码]**

---

## 12. 核心代码调用链（汇总）

### 12.1 团队会话发送

```
ma_conversation_send (lib.rs)
 → ConversationSupervisor::send (conversation.rs:1835)
   → store.begin_conversation
   → spawn_round (1856)
     → run_discussion (2027)
       → run_parallel_chat (2156) 或 run_discussion_attempt (2238)
         → prepare_turn_addressed → execute_discussion_turn (2055)
           → ExistingRunExecutor::execute (1999)
             → executor::execute_run (2131)
               → adapter_for(kind).execute(...)  // 真实 CLI
```

### 12.2 项目任务执行

```
ma_start_project (lib.rs)
 → MultiAgentSupervisor::start (executor.rs:1557)
   → start_project (1573)
     → schedule_until_idle (1791)
       → store.runnable_tasks_at
       → store.claim_task
       → thread::spawn → execute_run (2131)
         → adapter.execute
         → verify_task_acceptance
         → checkpoint_task_workspace
         → store.finalize_successful_run
```

### 12.3 计划落地

```
ma_conversation_execute_plan
 → MultiAgentStore::apply_conversation_plan (conversation.rs:3155)
   → apply_conversation_plan_in (3162)
     → 创建 ma_tasks / ma_task_dependencies / scopes
     → 请求 MultiAgentSupervisor 启动
```

### 12.4 Agent 间消息

```
Agent 运行 crewvela send --to <id> --body ...
 → messaging::run_send_command → send_command (messaging.rs:94)
   → control::send_at / send_with_receipt_at (117/129)
     → SessionActionQueue 入队（持久化）
     → 轮询/就绪检测 → PTY 写入或 ACP 投递
```

### 12.5 协作 MCP

```
Agent 调 cc_task_read / cc_review_submit / ...
 → CollaborationBridge::handle_connection (bridge.rs:245)
   → dispatch (326)
     → 校验 Bearer token → RunScope(project/task/run/agent/cwd)
     → store 读写 / append_runtime_event / review / artifact / approval
```

---

## 13. 关键源码文件索引

| 文件 | 行数量级 | 为什么重要 |
|---|---|---|
| `src-tauri/src/lib.rs` | 9,409 | 286 个命令、应用装配、事件 |
| `src-tauri/src/multi_agent/executor.rs` | 9,366 | 调度器、Run 执行、8 个 Adapter |
| `src-tauri/src/multi_agent/store.rs` | 9,395 | schema v9、任务/运行/消息/记忆 |
| `src-tauri/src/multi_agent/conversation.rs` | 3,491 | 团队会话、并行、计划 |
| `src-tauri/src/multi_agent/governance.rs` | 1,904 | 静默期、Watchdog、人工干预 |
| `src-tauri/src/multi_agent/bridge.rs` | 1,458 | 本地 MCP、按 Run 授权 |
| `src-tauri/src/multi_agent/domain.rs` | 1,312 | 域模型与状态枚举 |
| `src-tauri/src/multi_agent/managed_delivery.rs` | 1,129 | 托管计划/验收/合并 |
| `src-tauri/src/multi_agent/delegation.rs` | 714 | 设计委派 |
| `src-tauri/src/multi_agent/runtime.rs` | 1,019 | Runtime 定义/探测/升级 |
| `src-tauri/src/multi_agent/conversation_models.rs` | 300+ | 原生会话模型选择 |
| `src-tauri/src/control.rs` | 4,667 | 队列、投递、限流、回执 |
| `src-tauri/src/messaging.rs` | 741 | `crewvela sessions/send` |
| `src-tauri/src/pty.rs` | 2,076 | PTY 进程、输入状态、输出缓冲 |
| `src-tauri/src/native_acp_sessions.rs` | 3,143 | 原生 ACP 聊天 |
| `src-tauri/src/automation.rs` | 1,783 | 定时/事件自动化 |
| `src-tauri/src/approvals.rs` | 365 | 权限审批 |
| `src-tauri/src/session_switch.rs` | 2,862 | 会话交接 |
| `src-tauri/src/skill_center.rs` | 未统计 | Skill 分发/市场 |
| `src/App.tsx` | 139 KB | 前端主状态机与布局 |
| `src/components/GroupChatPanel.tsx` | 14 KB | 团队会话 UI |
| `src/components/MultiAgentWorkspace.tsx` | 12 KB | 多 Agent 工作区 |
| `src/components/ConversationMemberActivity.tsx` | 5 KB | 成员活动/停止 |
| `src/components/TaskRunRecords.tsx` | 3 KB | Run 记录 |
| `src/styles/tokens.css` | 15 KB | 设计 token |
| `docs/architecture.md` | 3.6 KB | 当前官方架构说明（比 `docs/arch/arch-report.md` 新） |
| `docs/runtime-cli-communication.md` | 8.9 KB | 通信语义与限制（必读） |
| `docs/collaboration-conversation.md` | 3.4 KB | 团队会话事实边界 |
| `skills/crewvela/SKILL.md` | 5.3 KB | 注入给 Agent 的通信 Skill |

---

## 14. 可复刻功能清单（按优先级）

> 面向我们自己的 agent-workbench。优先级按“对多 Agent 真实性/可靠性的收益 ÷ 实现成本”。

### P0（直接决定“像不像真的多 Agent”）

1. **Runtime Adapter 抽象 + 每 Agent 独立进程**
   - 统一接口 `execute(request, cancel) -> result`；按 runtime 分派；真实子进程/ACP/PTY；stdout 与退出码入库。
   - 对应：`executor.rs` 的 `AgentRuntimeAdapter`、`adapter_for`。
2. **Run/Task/Attempt 持久化 + 租约/心跳**
   - 任务、运行、尝试、租约、心跳、重试退避、停止未确认隔离。
   - 对应：`store.rs` 的 `ma_runs`/`ma_wakeups`、`RunHeartbeatGuard`。
3. **真实结果证据链**
   - summary + 验收命令 + Git 提交/内容哈希 + 日志/事件；UI 显示“未验证/失败/未确认”，不冒充成功。
   - 对应：`verify_task_acceptance`、`finalize_successful_run`、`ma_run_logs`。
4. **持久化消息队列 + 回执语义**
   - 先落盘再投递；`queued ≠ delivered ≠ read ≠ replied`；request id 去重。
   - 对应：`control.rs`、`messaging.rs`。

### P1（协作能力）

5. **公共团队会话（只注入显式公开消息）**：轮次、回复对象、并行上限、人工插话、真实成员身份。
6. **计划 → 确认 → 任务 DAG**：JSON 计划校验（成员、写范围、依赖、Reviewer、循环）、用户确认后落地。
7. **Worktree 隔离 + 写范围串行**：默认独立工作树；共享写互斥；重叠范围必须依赖串行。
8. **按 Run 授权的本地 MCP 桥**：任务读取、Review 提交、Artifact、审批、心跳、知识/记忆；127.0.0.1 随机端口 + Bearer token。
9. **审批中心**：Ask/Allow/Deny、卡片、自动代答、未确认停止隔离。

### P2（增强）

10. **托管交付（Planner/Engineering/Review/Integration）**：宿主验收 + 精确提交审查 + 合并前校验。
11. **设计委派**：执行中请求另一成员只读设计，检查点/交付/恢复。
12. **语义 Watchdog**：静默期自动创建复核任务，防止“表面完成”。
13. **自动化**：Once/Interval/Daily/Weekly/Cron/会话事件；重叠策略、失败熔断。
14. **Skill 分发**：统一源同步到各 CLI 原生 Skill 目录。
15. **原生聊天模型选择**：ACP 会话的模型/推理强度选择（注意：仅对支持的原生路径生效）。

### 不建议照搬

- 终端屏幕状态识别驱动的消息注入（脆弱、跨版本）。
- 超大可执行单文件（9k 行）与 286 个命令集中在 `lib.rs`。
- “所有状态都塞进一个 SQLite 连接 Mutex”的写法（简单但写竞争明显）。

---

## 15. 值得改进的设计（CrewVela 自身）

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| 1 | 终端就绪/忙碌识别依赖屏幕与 hook，CLI 升级易碎 | `docs/runtime-cli-communication.md:9-13`、`pty.rs` | 消息可能不投递/迟投递/误投递 |
| 2 | CLI 协作运行清空成员模型（`agent.model = None`） | `executor.rs:2149` | 无法保证成员级模型路由 |
| 3 | `max_concurrency` 创建时固定 1 | `store.rs:245-246` | 单成员无法并行多任务；字段形同虚设 |
| 4 | 超大单文件：`lib.rs` 9,409、`executor.rs` 9,366、`store.rs` 9,395 行 | 文件行数 | 评审/回归/合并成本高 |
| 5 | 文档漂移：`docs/arch/arch-report.md` 停在 2026-08-09 的 21 组件 | 文件头 | 误导后续维护者 |
| 6 | 讨论轮次硬上限（10 分钟、24 轮） | `conversation.rs:2255`、文档 | 复杂议题可能被截断 |
| 7 | 没有自动冲突解决/自动改派 | 源码（仅串行/依赖/人工） | 失败恢复依赖人工 |
| 8 | 公共会话刻意不暴露原始工具输出 | `conversation_activity.rs:1` | 隐私好，但排障需跳转 |
| 9 | 跨 CLI 真实模型验收不全（Kimi 403 等） | 文档 `agent-communication-validation.md` 自述 | “支持 8 家”需按实测打折 |
| 10 | 未签名/未公证的桌面分发 | README | 企业环境部署阻力 |

---

## 16. 技术风险

1. **终端注入脆弱性（高）**：PTY 就绪判断、权限菜单、TUI 重绘、CLI 版本差异都可能导致消息丢失或误投；作者已用 bracketed paste、延迟回车、状态保护缓解，但没有协议级保证。**[源码/文档]**
2. **停止未确认导致双执行（高，已有缓解）**：`UnverifiedStop` 会冻结并禁止重试；如果人工误解除，仍可能双跑。**[源码]**
3. **本地 HTTP Bridge 的攻击面（中）**：仅绑定 `127.0.0.1:0`，每 Run token + scope 校验；但同一用户下的其他本机进程若拿到 token，可读项目状态。**[源码]**
4. **SQLite 单写连接（中）**：`Arc<Mutex<Connection>>` + WAL；高并发调度/长事务可能阻塞 UI 命令。**[源码]**
5. **提示注入/上下文污染（中）**：公共会话会把其他 Agent 的公开消息注入提示词；恶意/失控 Agent 可影响同项目其他成员。作者用“只公开消息 + 私信隔离 + 写范围”降低影响，但没有内容级防护。**[源码/文档]**
6. **Windows 路径/junction（中）**：代码多处专门处理 junction/`\\?\` 与真实路径校验，说明该平台确有踩坑。**[源码 `executor.rs`/`delegation.rs`]**
7. **依赖与供应链（中）**：大量 native 依赖、ACP 包、Playwright MCP、vendored portable-pty；需持续审计许可证与更新。**[源码 `Cargo.toml`/`package.json`]**
8. **数据增长（低-中）**：事件/日志/转录长期累积；需保留策略。**[推测，未见清理策略]**
9. **模型/账号合规（中）**：各 CLI 的账号、额度、ToS 由用户自行承担；CrewVela 不代管。**[文档]**
10. **未验证平台（中）**：Linux/Intel macOS 未完成原生验收。**[文档]**

---

## 17. 对现有 agent-workbench 的升级价值

### 17.1 最值得吸收的 5 件事

1. **“Run 是一等公民”**：把一次 Agent 执行建模为可审计的 Run（attempt、lease、heartbeat、stop state、acceptance、artifact、session locator），而不是一条聊天消息。这样 UI 才能诚实显示“排队/运行/失败/未确认”。
2. **真实证据链**：summary 之外，必须有验收命令输出、Git 提交/哈希、日志/事件；否则“完成”只是文本。
3. **持久化消息队列 + 明确回执语义**：先落盘再投递；`queued/delivered/read/replied` 分开；request id 去重。这会直接改善我们群聊里“消息丢了/重复了/顺序乱了”的问题。
4. **公共会话只注入公开消息**：私信、思考、无关历史不进群聊上下文；每条发言绑定真实成员与 Run。
5. **按 Run 授权的最小 MCP 桥**：Agent 通过受控工具读写任务/Review/Artifact/审批，而不是给它一个全项目万能接口。

### 17.2 需要谨慎对待的 3 件事

1. **不要照搬终端屏幕识别**：如果我们已经有结构化 IPC/协议，应优先走协议；PTY 只作兜底。
2. **不要把所有命令塞进一个文件**：286 个命令的 `lib.rs` 是反面教材；按域拆 command modules。
3. **不要假设“成员模型可配”**：CrewVela 在 CLI 协作路径清空模型；我们若要真正 per-agent 模型，需要在启动参数/环境层显式传入并记录。

### 17.3 建议的落地顺序（与我们当前群聊升级对齐）

- 第 1 步：消息队列持久化 + 回执状态 + 去重（不改 UI 语义，先修可靠性）。
- 第 2 步：Run/Task 表 + 每 Agent 独立执行器 + 心跳/租约 + 停止确认。
- 第 3 步：群聊“公开上下文”过滤 + 成员身份/Run 绑定 + 并行上限。
- 第 4 步：计划确认 → 任务 DAG → Worktree/写范围。
- 第 5 步：按 Run 的 MCP 工具桥 + 审批中心。
- 第 6 步：托管/委派/Watchdog（按需）。

---

## 附录 A：功能清单（六分类，供第二阶段对比）

> 判定依据：源码/文档能证明“已实现”；仅 UI 出现的按“只有 UI”标注；未读到实现的按“尚未验证”。

| 类别 | 功能 | 判定 | 证据 |
|---|---|---|---|
| 已实现且稳定 | 多 Runtime CLI 会话（PTY/ACP） | 已实现 | `pty.rs`、`native_acp_sessions.rs`、8 个 Adapter |
| 已实现且稳定 | 会话列表/恢复/归档/交接 | 已实现 | `sessions.rs`、`session_switch.rs`、`SessionList` |
| 已实现且稳定 | 项目/成员/任务/Run/Review 持久化 | 已实现 | `store.rs` schema v9 |
| 已实现且稳定 | 团队公共会话（讨论/并行/分工） | 已实现 | `conversation.rs` |
| 已实现且稳定 | 托管交付（Planner/Engineering/Review/Integration） | 已实现 | `managed_delivery.rs` |
| 已实现且稳定 | 设计委派 | 已实现 | `delegation.rs` |
| 已实现且稳定 | 权限审批/干预中心 | 已实现 | `approvals.rs`、`InterventionCenter` |
| 已实现且稳定 | 自动化（cron/事件） | 已实现 | `automation.rs` |
| 已实现且稳定 | Git worktree/源码控制 | 已实现 | `worktree*.rs`、`git_*` 命令 |
| 已实现且稳定 | 共享记忆（可选） | 已实现 | `ai_memory*.rs` |
| 已实现且稳定 | Skill 中心/市场 | 已实现 | `skill_center.rs` |
| 已实现但存在问题 | 终端消息投递（状态识别脆弱） | 已实现/有风险 | 文档明确限制 |
| 已实现但存在问题 | 成员级模型路由（CLI 路径被清空） | 部分实现 | `executor.rs:2149` |
| 已实现但存在问题 | 单成员并发（固定为 1） | 受限 | `store.rs:245` |
| 已实现但存在问题 | Linux/Intel macOS 原生验收 | 未完成 | README |
| 只有 UI / 展示层 | 部分“任务状态/活动”是只读展示，操作需跳原会话 | 部分 | 组件/文档 |
| 已规划但未实现 | 自动冲突解决/自动改派 | 未见 | 源码无对应逻辑（推测） |
| 完全缺失 | 服务端多租户/远程协作 | 未见 | 本地优先架构 |
| 需要重构 | 超大单文件、命令装配、CSS 重复 | 是 | 行数/文件数 |

---

## 附录 B：尚未验证 / 无法确认 / 需要老大定

### B.1 尚未验证（需跑起来或读更多文件）

1. **8 个 Runtime 的真实模型闭环**：作者文档自述部分组合已实测、Kimi 有 403 阻塞；我未运行，不能确认当前 HEAD 的每一对组合都可用。
2. **终端注入在具体 CLI 版本上的成功率**：需要真实 PTY 回放/实测。
3. **“并行 3 成员”在真实模型额度下的稳定性**：代码支持，未实测。
4. **GUI 的完整视觉/响应式表现**：未运行应用，只读组件与 CSS。
5. **团队会话内部列宽是否可独立拖拽**：未在已读代码看到通用 splitter，标记为推测。
6. **长期运行的数据增长/清理策略**：未读到明确保留策略。
7. **安装包安全性/签名**：README 自述未签名/ad-hoc，未独立验证。

### B.2 需要老大定（架构/产品取舍）

1. 我们是否要支持“每个成员独立模型”？若要，必须在启动层显式传参并记录，不能依赖 CLI 全局配置。
2. 群聊消息的“已送达/已读/已回复”要不要做成强语义？强语义需要协议级 ACK，成本高；弱语义需在 UI 明说。
3. 是否允许“多 Agent 并行写同一仓库”？CrewVela 选择串行/Worktree；我们要不要引入自动合并/冲突解决？
4. 是否引入本地 MCP 桥作为 Agent 工具面？这会扩大攻击面，需要权限模型。
5. 是否复刻“托管全流程”（Planner→Integration）？收益大但实现/验收成本最高。
6. 是否接受“终端屏幕识别”作为兜底？若我们的 Agent 都有结构化协议，建议不做。

---

## 附录 C：本次精读文件清单

**仓库文本（raw 读取）**

- 根：`README.md`、`AGENTS.md`、`package.json`、`src-tauri/Cargo.toml`
- 文档：`docs/architecture.md`、`docs/arch/arch-report.md`、`docs/workflows.md`、`docs/user-guide.md`、`docs/runtime-cli-communication.md`、`docs/collaboration-conversation.md`、`docs/model-assignments.md`、`docs/research/six-agent-platforms-crewvela-gap-analysis.md`
- Rust：`src-tauri/src/lib.rs`（符号/命令）、`multi_agent/{mod,domain,executor,coordinator,conversation,governance,bridge,delegation,runtime,store,managed_delivery,conversation_activity,conversation_models}.rs`、`control.rs`、`messaging.rs`、`pty.rs`、`native_acp_sessions.rs`、`approvals.rs`、`automation.rs`、`session_switch.rs`、`mcp.rs`
- 前端：`src/App.tsx`（结构/布局）、`src/appView.ts`、`src/types.ts`、`src/components/{GroupChatPanel,MultiAgentWorkspace,ConversationMemberActivity,TaskRunRecords,ResizableConversationComposer,AppSidebar,WorkspaceTabs}.tsx`
- 样式：`src/styles/{tokens,collaboration-conversation,workspace,multi-agent,cowork}.css`
- Skill：`skills/crewvela/SKILL.md`

**未读取但已列入索引**：`src-tauri/src/ai_memory*.rs`、`skill_center.rs` 细节、`tests/` 具体用例、`src/components` 其余 130 个组件、`issues/` 过程记录。

---

*报告结束。所有 [推测] 项在实施前必须复核；本报告不构成“CrewVela 可运行”的证明，只证明当前 HEAD 的源码结构与设计意图。*