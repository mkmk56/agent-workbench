# ADR-0001：平权多 Agent 对话架构（去 Muse 派单中心化 + 统一成员模型 + iPhone 双轨入口）

- 状态：已接受（覆盖 v1 中 Q3-B、Q8-C、4.4、5.2、5.6，并重构 Q17 定位与 Phase 3.5 后路线图）
- 日期：2026-12-08
- 决策人：老大（经 `/grill-me` 逐分支确认 D1–D6）
- 关联：`UPGRADE_MASTER_PLAN.md`、`docs/upgrade/UPGRADE_PLAN_2026-11-27.md`（升级至 v2）、`docs/upgrade/antigravity-executor-plan.md`、CrewVela 研究 §7.2（`docs/research/CREWVELA_RESEARCH_2026-11-27_1342c00.md`）、代码基线 `0916f42`（Phase 3.5 / schema v22）

---

## 背景

`agent-workbench` 在 2026-11-27 定稿 v1 至 2026-12-01 完成 Phase 3.5 期间，已夯实底层执行能力（Run 一等公民、租约/心跳、每任务 git worktree、写范围串行、任务 DAG、PlanDraft 确认卡、per-Run MCP 桥）。

但顶层协作心智模型仍停留在旧的 **“Muse 总控派单 → Claude / dsh / agy 被动接单”** 范式：
1. `src/tools.js`、`src/messages.js`、`src/auth.js`、`gui/` 多处把 Muse 视为特权总控（`act_recipients`、human/muse 双特权 token、GUI `museSlot` 专属 HUD 槽位、4.4 专程为 Muse 建本地 runtime）；
2. Phase 2.4 只借用了 CrewVela §7.2 的“公开消息过滤与元字段”，未引入 CrewVela 公共团队会话的核心——**平等成员的讨论 / 交换 / 并行对话轮转机制**；
3. 实际使用中，老大希望所有 Agent（Claude、dsh、Antigravity、Muse）与人类是**平等对话的协作成员**，同时保留自己在 **iPhone 移动端远程操控 MOG 本地 Agent** 的顺畅通道。

## 选项

### D1. Muse 的角色定位
- **选项 A（已选）**：彻底平权——Muse 降级为普通群聊成员，取消其专属派单权、特权 token 与专属 HUD 槽位；所有 Agent（Claude / dsh / agy / Muse）与人类平等对话、平等发起计划草案。
- 选项 B：彻底去 Muse 化，移除外部云端成员支持。
- 选项 C：软平权，保留 Muse 默认主持人/记录员特权。

### D2. 平等对话的触发与轮转机制（参照 CrewVela §7.2）
- **选项 A（已选）**：全量借鉴 CrewVela 三模式 + 自由 `@`——支持切换「并行回应（`parallel`）/ 依次讨论（`discussion`）/ 多轮互聊（`exchange`）」，支持 Agent 之间直接互相 `@` 对话，并强制带轮次与时间硬上限 + 人类随时插话打断（`interrupt/control`）。
- 选项 B：仅 `@` 触发 + `@all` 广播，不做模式切换。
- 选项 C：默认全员依次发言圆桌模式。

### D3. 从“对话”到“干活（改代码/执行任务）”的衔接
- **选项 A（已选）**：双通道——复杂改动由群里任意成员（或人类指定成员）产出 `PlanDraft` 确认卡，人类点头后按已有 DAG + Worktree 并行执行；简单单点任务可直接 `@` 某成员领走执行，不走重型派单流程。
- 选项 B：严格 PlanDraft 闸门，群聊一律只读。
- 选项 C：完全去闸门，自由认领改代码。

### D4. Phase 3.5 后的优先级与 Q17（全自动托管）
- **选项 A**：平权对话优先，Q17 降级为远期可选项。
- **选项 B（已选）**：平权对话优先 + Q17 同步保留——Phase 3.5 后**最优先**完成平权对话重构（去 Muse 特权 + 统一 Member 抽象 + 三模式对话 + iPhone 双轨入口），随后继续 Phase 4–5（可观测性 / GUI / 审批 / 数据目录），再将 Q17 改造成“聊出共识后一键切入全自动托管交付”的进阶模式排在 Phase 4–5 之后。
- 选项 C：按原计划先做完 Phase 4–5 再做平权改造。

### D5. 统一成员模型（本地执行器与外部 MCP 成员）
- **选项 A（已选）**：统一 `Member` 抽象——本地 CLI 执行器（Claude / dsh / `agy`）与外部 MCP 成员（Muse / 未来远程成员）平权共存，走同一套成员注册、发言、轮转、`@` 提及与提 `PlanDraft` 接口；**废止 Q3-B 与任务卡 4.4（为 Muse 建本地 runtime）**。
- 选项 B：全员本地执行器化，强制为 Muse 建本地 runtime。
- 选项 C：暂不把 Antigravity 纳入引擎成员表。

### D6. iPhone 远程操控 MOG 上 Agent 的入口设计
- **选项 A（已选）**：双轨并存——
  1. **Muse 人类指令代传通道（Relay）**：引擎严格区分“Muse 自身发言（普通平权成员）”与“Muse 代人类传话（`relay_for: "human"`）”；代传只转发人类原话、目标模式或 `@` 对象，**不赋予 Muse 自身派单特权**；
  2. **轻量级手机端 Web/H5 入口**：复用现有 Tailscale / Cloudflare 隧道与鉴权机制，提供 iPhone 浏览器可直接访问的移动端简化群聊页，人类以本人身份直接发言、切换对话模式、审批 `PlanDraft` 确认卡与随时插话打断。
- 选项 B：只做 Muse 手机代传，不做手机 Web 端。
- 选项 C：用手机 Web 端彻底取代 Muse 代传。

## 决策

1. **确立第一目标**：将 `agent-workbench` 从“Muse 总控派单工作台”重构为 **“平权多 Agent 对话与协作工作台”**；所有成员（Human、Claude、dsh、Antigravity、Muse 及后续扩展成员）在群聊中地位平等。
2. **废止与修订的 v1 历史决策**：
   - **Q3（原 B：为 Muse 建本地 runtime）→ 废止，改为 Q3-v2（统一 Member 抽象）**：不再为 Muse 单独构建本地 runtime；外部 MCP 成员与本地执行器共用统一成员协议，并支持心跳/状态上报。
   - **Q8（原 C：关闭 legacy master，只允许 human/muse token）→ 修订为 Q8-v2（Operator + Member 两层权限）**：关闭 legacy master，权限模型改为 **操作员（human）** 与 **平等成员（agent member，含 claude/dsh/agy/muse）** 两层；取消 Muse 的特权 token 与特权派单面。
   - **Q17（原 B：Phase 3 后立即做全自动托管）→ 修订为 Q17-v2（共识触发式托管，排在 Phase 4–5 之后）**：在平权对话与 Phase 4–5 落地后实施，入口由“中央 Planner 强派单”改为“群聊达成共识后由人类一键切入托管交付”。
3. **新增最高优先级阶段（Phase P：平权对话与移动双轨，插在 Phase 3.5 之后、Phase 4 之前）**：
   - `P.1` 统一 Member 注册表与去 Muse 特权（取代原 4.4 / 改造 5.6 权限底座）
   - `P.2` CrewVela 三模式平等对话引擎（`parallel` / `discussion` / `exchange` + 自由 `@` + 轮次/时间硬上限 + 人工插话打断）
   - `P.3` 双通道干活衔接（任意成员可提 `PlanDraft` + 轻量 `@` 单点直做）与 Antigravity（`agy`）平权成员接入
   - `P.4` iPhone 双轨控制入口（Muse 明确标记的 `human-relay` 协议 + 轻量移动端 Web/H5 群聊与确认卡页面）
   - `P.5` 群聊 GUI 平权升级（动态成员 HUD 取代 `museSlot`、对话模式切换器、插话/暂停按钮、代传气泡标识）

## 影响与代价

- **架构影响面大**：涉及 `src/agents.js`、`src/auth.js`、`src/chats.js`、`src/messages.js`、`src/tools.js`、`src/scheduler.js`、`src/plans.js`、新增对话轮转控制器与移动端轻量路由，以及 GUI 的成员 HUD / 输入栏模式切换 / 确认卡交互。
- **不推翻已有底座**：Phase 1–3.5 已落地的 Run 一等公民、租约/心跳、取消收敛、git worktree、写范围校验、任务 DAG、PlanDraft 确认卡、per-Run MCP 桥**全部保留并作为平权架构的执行底座**。
- **风险与护栏**：Agent 之间自由互相 `@` 存在成本失控与循环对话风险，必须通过显式轮次上限（如 `exchange` 上限 `min(成员数×(max_rounds+1), 24)`）、整轮时间硬上限（如 10 分钟）、epoch/轮次预算控制和人类随时一键打断（`interrupt`）兜底。

## 验证方式

1. 权限审计测试：使用 Muse 成员 token 尝试调用仅限人类操作员的动作（如越权确认 `PlanDraft`、修改系统配置或冒充派单）必须被拒绝；仅允许以普通成员发言或在显式授权下转发带 `relay_for: "human"` 标记的代传消息。
2. 对话模式集成测试：覆盖 `parallel`（并发回应）、`discussion`（依次可见前序发言）、`exchange`（Agent 间互相 `@` 并在达到轮次/时间上限时收敛）、以及运行中人类插话打断（`interrupt`）。
3. 双通道执行验收：分别由 Claude / dsh / Antigravity / Muse 任一成员提出 `PlanDraft`，人类确认后正常落地 DAG + Worktree；直接 `@` 单个成员做简单修改可跳过 `PlanDraft` 正常交付。
4. 移动端验收：iPhone 浏览器通过 Tailscale / Cloudflare 访问轻量 Web 页，能够完成登录鉴权、发消息、切对话模式、确认 `PlanDraft` 与一键打断；Muse 代传消息在群聊中清晰显示“代人类转达”标识而不触发特权派单。
