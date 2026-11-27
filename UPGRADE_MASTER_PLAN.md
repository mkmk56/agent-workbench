# Agent Workbench 升级总控计划（UPGRADE_MASTER_PLAN）

> 版本：v0.1（骨架 + 阶段 2 审计结论）
> 日期：2026-11-27
> 负责人：Muse（总控）· 第二阶段审计：dsh · 第一阶段研究：Claude
> 状态：**阶段 1 进行中（Claude）· 阶段 2 完成（dsh）· 阶段 3 未开始**
> 基线：`gui/group-chat-upgrade` @ `76e1194`（审计基线；产品代码此后未变）。文档提交时 HEAD `007625f`，仅新增 Claude 的研究文档与本审计文档。

---

## 0. 背景与目标

**背景**：现有 agent-workbench 是本地 MCP 引擎 + Electron GUI 的多 Agent 工作台（Muse 编排、Claude/dsh 执行）。
老大 2026-11-27 00:36 授权启动“CrewVela 升级工程”：以 CrewVela（Tauri 2 + React + Rust）为参照，对现有系统做全面审计、差距分析与升级。

**目标**：在不动产品代码的前提下，先建立事实基线：
1. 现有系统到底是什么、能做什么、哪里不可靠（阶段 2）；
2. CrewVela 到底怎么做、哪些值得借鉴（阶段 1）；
3. 两者差距与升级优先级（阶段 3）；
4. 需要老大拍板的决策（阶段 4）；
5. 分阶段实施与验收（阶段 5）。

**总原则**：先事实、后方案；不猜、不代替决策；所有结论标注证据等级。

---

## 1. 阶段与状态

| 阶段 | 内容 | 负责人 | 状态 | 产出 |
|---|---|---|---|---|
| 0 | 准备：仓库/分支/授权/约束 | Muse | ✅ 完成 | 群聊 seq 153/154 |
| 1 | CrewVela 深度研究（16 项） | Claude | ✅ 完成 | `docs/research/CREWVELA_RESEARCH_2026-11-27_1342c00.md` |
| 2 | agent-workbench 全面审计 | dsh | ✅ 完成 | `docs/upgrade/AUDIT_2026-11-27_76e1194.md` |
| 3 | 差距分析与升级方案 | 待定 | ⬜ 未开始 | 依赖 1 + 2 |
| 4 | 决策与 ADR | 老大 | ⬜ 未开始 | `docs/decisions/` |
| 5 | 实施与验收 | 待定 | ⬜ 未开始 | 待阶段 3 |

---

## 2. 阶段 1：CrewVela 研究（Claude）——完成

> 本节只保留索引，不重复研究结论；正文见 Claude 的报告。

| 项 | 状态 | 报告 |
|---|---|---|
| CrewVela 源码级研究（架构/多 Agent/通信/执行/审批/记忆/工程化等 16 项） | ✅ 完成（2026-11-27，研究 HEAD `1342c00`） | [`docs/research/CREWVELA_RESEARCH_2026-11-27_1342c00.md`](docs/research/CREWVELA_RESEARCH_2026-11-27_1342c00.md) |
| 第一阶段研究交叉评审（dsh，16 项 PASS，3 处勘误 + 2 处口径注记，均不阻断；v2 已用 GitHub API 补验聚合计数） | ✅ 完成（2026-11-27，评审 `21fac80`+`da1dee6`） | [`docs/upgrade/XREVIEW_CREWVELA_RESEARCH_2026-11-27.md`](docs/upgrade/XREVIEW_CREWVELA_RESEARCH_2026-11-27.md) |

**边界**：禁止 clone/下载/构建/运行 CrewVela，只通过 GitHub API 或 raw 文本读取；结论分级（源码验证/文档确认/推测）。

---

## 3. 阶段 2：现状审计（dsh）——完成

### 3.1 交付物

| 文件 | 内容 |
|---|---|
| [`docs/upgrade/AUDIT_2026-11-27_76e1194.md`](docs/upgrade/AUDIT_2026-11-27_76e1194.md) | 主报告：架构、六分类功能清单、三个特别检查、31 条缺陷（R1–R31）、与旧审计对比 |
| [`docs/architecture/ARCHITECTURE_2026-11-27_76e1194.md`](docs/architecture/ARCHITECTURE_2026-11-27_76e1194.md) | 架构图、模块地图、数据流、权限矩阵、运行事实 |
| [`docs/upgrade/OPEN_QUESTIONS_2026-11-27.md`](docs/upgrade/OPEN_QUESTIONS_2026-11-27.md) | 13 个待老大拍板的问题 |
| [`docs/testing/AUDIT_EVIDENCE_2026-11-27.md`](docs/testing/AUDIT_EVIDENCE_2026-11-27.md) | 测试/构建/DB 只读证据 |
| [`docs/progress/2026-11-27-audit.md`](docs/progress/2026-11-27-audit.md) | 当日进度 |

### 3.2 审计进度清单

- [x] 目录结构、前后端/桌面端/数据库/API/IPC/SSE/执行器/调度/唤醒/文件/配置/日志/测试/构建全部过一遍
- [x] 输出系统架构图（mermaid）
- [x] 功能清单六分类
- [x] 特别检查 A：Agent 独立性（调用链 + 逐项 verdict + DB 证据）
- [x] 特别检查 B：多 Agent 通信（9 类问题逐项）
- [x] 特别检查 C：UI 与交互（6 个子问题逐项）
- [x] 区分“源码/实测验证 / 文档确认 / 推测”
- [x] 待确认问题清单
- [x] 本地提交文档（不 push）

### 3.3 结论摘要（详版见主报告 §0）

**总 verdict：真实可运行的多 Agent 工作台，可作为升级基线；但不能当作稳定生产基线。**

- **真实性 PASS**：真实 MCP 引擎、真实 SQLite（36 表/v9/876 MB）、真实 CLI 子进程、真实 Electron GUI。
- **独立性 PASS（有条件）**：Claude/dsh 是独立本地执行器；Muse 是外部编排器，引擎内无 task/session/execution。
- **通信主链路 PASS（有边界风险）**：单事务落库、每 chat 单调 seq、幂等键、退避/死信、wake 重放。
- **UI 基础 PASS（有细节缺陷）**：侧栏/检查器可拖拽；身份/状态/日志基本可用。
- **稳定性 RISK**：3 个高危（并发槽泄漏、空结果判成功、取消不收敛）+ 日志无保留策略。

### 3.4 三个最高优先级事实

1. `Scheduler.launch()` 在 try 之外抛错会永久泄漏并发槽，累计 4 次后引擎不再启动任务（`src/scheduler.js:201,267`；`pump():176-177`）。
2. `exit 0 + 无结果` 判 COMPLETED，UI 会显示成功但没有产出（`src/scheduler.js:357-360`）。
3. 取消可能“假成功”：taskkill 失败被吞，状态仍写 CANCELLED（`src/executors/process.js:131`；`src/scheduler.js:489-495`）。

### 3.5 审计的限制

- 只读：未安装/未重启/未跑 CDP；Docker/CI 未真实构建；未做组件/E2E 测试。
- 未访问 CrewVela。
- 推测项已在报告中显式标注。

---

## 4. 阶段 3：差距与升级方向（未开始）

依赖阶段 1 + 阶段 2。建议按四个维度做矩阵：

| 维度 | 现有基线 | CrewVela（待填） | 差距 | 优先级 |
|---|---|---|---|---|
| 多 Agent 架构（编排/执行/隔离） | 外部 Muse + 本地 claude/dsh；共享 cwd；单进程 | 待 Claude 报告 | 待分析 | 待定 |
| 通信与一致性（消息/任务/取消/恢复） | 单事务 + 幂等 + 退避；取消不可证实 | 待分析 | 待分析 | 高 |
| 可观测性与交互（日志/工具调用/状态） | 原始日志 + 状态摘要；无结构化 tool-call | 待分析 | 待分析 | 高 |
| 工程化（测试/构建/发布/安全） | 344 用例；CI 无门禁；token 明文回退 | 待分析 | 待分析 | 中高 |

**进入阶段 3 的前置条件**：Q1/Q2/Q5（成功定义、取消语义、日志保留）至少先有倾向，否则方案会反复。

---

## 5. 阶段 4：决策记录

- 模板与索引：`docs/decisions/README.md`
- 待决策问题：`docs/upgrade/OPEN_QUESTIONS_2026-11-27.md`（Q1–Q13）
- 规则：每个决策一条 ADR，写清选项、代价、验证方式；未决策前不进入实施。

---

## 6. 阶段 5：实施与验收（未开始）

建议顺序（供阶段 3 参考，非既定方案）：

1. **稳定性**：R1 槽泄漏、R2 假成功、R3/R4 取消收敛。
2. **可观测性**：日志保留/迁移、结构化 tool-call、状态机收敛。
3. **隔离**：per-task cwd、session 互斥、dsh 指标归因。
4. **桌面端**：token 明文回退、数据目录、CI 门禁。
5. **体验**：配对 agent 身份、Muse 状态、终态一致性、面板调节。

验收基线（本轮已建立）：后端 164 用例 / GUI 181 用例 / typecheck 0 / build PASS。

---

## 7. 文档索引

| 目录 | 用途 | 状态 |
|---|---|---|
| `docs/research/` | CrewVela 研究（Claude） | ✅ 已完成（报告已落地） |
| `docs/architecture/` | 系统架构与模块图 | ✅ 已建 |
| `docs/upgrade/` | 审计报告与升级方案 | ✅ 审计已建 |
| `docs/decisions/` | ADR | ⬜ 模板已建 |
| `docs/testing/` | 测试证据与验收 | ✅ 审计证据已建 |
| `docs/progress/` | 进度日志 | ✅ 已建 |
| `docs/design/` | 既有 GUI 设计/证据 | 已有，勿动 |

---

## 8. 方法与结论分级（全工程通用）

- **[源码验证]**：逐行读代码，给文件:行号。
- **[实测]**：本机命令、SQLite 只读查询、运行态探测。
- **[文档确认]**：README/设计文档声明，未独立验证。
- **[推测]**：明确标注，不写成事实。

**禁止**：把“界面看起来有”当“功能已完成”；把推测写成结论；未经授权改产品代码。

---

## 9. 变更记录

| 日期 | 变更 | 作者 |
|---|---|---|
| 2026-11-27 | 建立总控骨架；完成阶段 2 审计并写入结论索引；阶段 1 报告落地后补一行索引 | dsh |
| 2026-11-27 | 阶段 2 文档一致性修正（缺陷 30→31、研究目录状态、Q 数 12→13），并补独立复核记录 | dsh |
| 2026-11-27 | 完成 Claude 第一阶段研究的交叉评审（16 项逐项 verdict，总 PASS），写入 `docs/upgrade/` 并补索引；v2 用 GitHub API 补验 git tree 聚合计数，新增 1 处模块名前缀勘误 | dsh |
| 2026-11-27 | Phase 1.4（Run 一等公民，schema v10）+ 1.6（每 task git worktree）+ Q-B/Q-C 落地；本地验证 182/183（唯一失败为既有 P0-1 环境项），待 dsh 交叉评审。证据：`docs/testing/PHASE1_RUN_WORKTREE_2026-11-27.md` | claude |
| 2026-11-27 | Phase 1.5（dsh 结构化结束标记，Q1=B）落地：dsh 提示词附结果契约、只认 `<<<WORKBENCH_RESULT>>>` 块、无块判 `FAILED/no_result` 且不自动回复；本地 typecheck 62/0，全量 198/197/1 连跑 8 次（唯一失败恒为既有 P0-1），待 Claude 交叉评审。证据：`docs/testing/PHASE1_15_DSH_RESULT_2026-11-27.md` | dsh |

---

## 定稿索引（2026-11-27）

- 定稿：`docs/upgrade/UPGRADE_PLAN_2026-11-27.md`（对比 + 升级计划 + 决策清单，定稿 v1）
- 18 条决策（Q1–Q18）已由老大 2026-11-27 确认：Q1=B、Q2=C、Q3=B、Q4=C、Q5=C+90天保留、Q6=B、Q7=A、Q8=C、Q9=A、Q10=A、Q11=B、Q12=B、Q13=B+C、Q14=B、Q15=B、Q16=B、Q17=B、Q18=B
- Phase 1 P0（1.1 R1 / 1.2 R2 / 1.3 R3-R4）已派 Claude 执行，dsh 随后交叉评审。
- Phase 1.5（dsh 结构化结果，Q1=B）已由 dsh 完成并本地验证，待 Claude 交叉评审；
  证据 `docs/testing/PHASE1_15_DSH_RESULT_2026-11-27.md`。
