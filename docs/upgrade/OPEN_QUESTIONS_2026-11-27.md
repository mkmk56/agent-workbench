# 待确认问题清单（需要老大拍板）

> 来源：`docs/upgrade/AUDIT_2026-11-27_76e1194.md`（第二阶段审计）
> 原则：以下问题**不能由审计替老大猜**；每条给出背景、可选项、审计建议与影响面。
> 决策落定后应转为 `docs/decisions/ADR-000N.md`。

---

## Q1. “任务成功”的定义：是否接受 `exit 0`？

**现状**：`finish()` 在 `exit_code===0 && !result.isError` 时判 COMPLETED；拿不到 `result`/空输出也成功（`src/scheduler.js:357-360`）。dsh 的 `isError` 来自退出码（`src/executors/dsh.js:170`）。

**选项**
- A. 保持现状（快，但“假成功”无法消除）。
- B. 必须拿到执行器显式结果事件（Claude 的 `result` / dsh 的结构化结束标记），否则判 `completed_without_result` 或 FAILED。
- C. 折中：无结果时状态仍 COMPLETED，但 UI 显著标注“无结论输出”，并禁止自动回复。

**审计建议**：B 或 C。**影响**：任务状态语义、自动回复、wake 失败计数、UI 文案；需要执行器/协议改动。

---

## Q2. 取消语义：立即返回 CANCELLED，还是等进程确实退出？

**现状**：running 分支立刻返回 `{status:'CANCELLED'}`（`src/scheduler.js:494`），任务行最长 5s 后才变；taskkill 失败被吞（`src/executors/process.js:131`），可能留下孤儿进程。

**选项**
- A. 保持“请求已受理”，UI 文案已写“取消请求已发送”。
- B. 返回“取消中”，等 kill 确认后再置终态；增加二次强杀与 pid 身份校验。
- C. B + 把 kill 失败暴露到任务日志/UI。

**审计建议**：C。**影响**：`task_cancel` 契约、GUI 轮询、孤儿进程清理。

---

## Q3. Muse 是否继续“无本地执行器”？

**现状**：`EXECUTORS` 只有 claude/dsh；Muse 是外部 MCP 客户端（`src/scheduler.js:11`；149 条 Muse 消息全部无 task_id）。设计文档明确不做（`docs/rea/PHASE3_DESIGN.md:227-229`）。

**选项**
- A. 确认外部化（成本最低；Muse 唤醒延迟由外部轮询决定，引擎无法证明其“真的在干活”）。
- B. 为 Muse 增加本地 runtime（成本高，等于把编排器也纳入引擎）。
- C. 保持外部，但要求 Muse 每次心跳上报模型/版本/执行摘要，增强可观测性。

**审计建议**：A + C。**影响**：Agent 独立性结论、审计能力、升级方向。

---

## Q4. 是否给每个任务独立工作目录（worktree/子目录）？

**现状**：所有任务共享 `workspace/`（`src/config.js:91`；`scheduler.js:51`、`messages.js:1429`、`wake.js:591`），并发任务会互相覆盖文件。

**选项**
- A. 保持共享（简单；依赖 agent 自觉不冲突）。
- B. 每个 task 一个子目录（改动小，但路径会进 prompt/日志）。
- C. 每个 task 一个 git worktree（隔离最好；需要仓库与清理策略）。

**审计建议**：至少 B；若升级目标包含“并行重构”，选 C。**影响**：执行器 cwd、附件路径、清理、磁盘占用。

---

## Q5. 日志保留策略：保留多久？是否移出 SQLite？

**现状**：`logs` 1,450,934 行、DB 876 MB；每行 INSERT + 文件 append + `updateTask`，无轮转/清理（`src/store.js:1003-1035`）。

**选项**
- A. 保留 N 天（按 task/时间删除），继续放 SQLite。
- B. 日志只落文件，DB 仅保留索引/最近 N 行。
- C. 按 task 归档到独立文件，DB 保留摘要。

**审计建议**：B 或 C + 90 天保留。**影响**：`task_logs` 契约、诊断能力、备份体积。

---

## Q6. 审批门是否接受“agent 自觉遵守”？

**现状**：`mode:'agent-honored'`，引擎无法检查执行器内部命令；dsh 没有 MCP 客户端，只收到“不要做”的 prompt（`src/approvals.js:147-153`；`README.md:74`）。

**选项**
- A. 接受现状（文档已写明）。
- B. 增加 shell 代理/命令拦截（架构变更，需包一层执行器）。
- C. 只对 Claude 生效，dsh 明确标注“无强制力”。

**审计建议**：A + C（把限制写进产品文案）。**影响**：安全承诺、执行器改造。

---

## Q7. 配对 agent 的消息身份如何展示？

**现状**：`normalizeSender` 只认 4 个内置值，配对 agent 消息显示“未知发送者”且不可 @（`gui/src/lib/chat.ts:211-223`）。

**选项**
- A. 后端在消息上带 `from_display_name`/头像，前端按成员表渲染。
- B. 前端按 `chat_members` 反查（需要消息流能拿到成员表）。
- C. 维持 unknown（不推荐）。

**审计建议**：A。**影响**：消息 DTO、前端渲染、@ 提及。

---

## Q8. GUI 凭据槽位是否区分 master 与 human token？

**现状**：设置页只有一个“引擎 Token”槽位；GUI 把它写成子进程的 `MCP_BEARER_TOKEN`（`gui/electron/engine.ts:441-448`）。由于 legacy master 默认开启，填 human token 也会以 master 身份工作。

**选项**
- A. 明确只有一个 master 槽位，文案写清“此 token 拥有完整权限”。
- B. 拆成 operator(master) 与 human 两个槽位，分别注入。
- C. 关闭 legacy master，只允许 human/muse（需要重做 GUI 派发权限）。

**审计建议**：A 短期、B 中期。**影响**：凭据 UI、权限模型、任务派发。

---

## Q9. CI 是否加入 typecheck/test 门禁？

**现状**：`release.yml` 只 build + package + verify，不跑测试（`.github/workflows/release.yml`）；构建存在 esbuild 成功/回退两条路径，产物不可字节复现。

**选项**
- A. 加 `npm run typecheck` + `npm test`（root 与 gui），release 时长 +1–3 分钟。
- B. 只在 PR/手动触发时跑测试，tag 发布不跑。
- C. 不加。

**审计建议**：A。**影响**：发布流程、失败阻断。

---

## Q10. 打包版引擎数据目录是否迁移？

**现状**：打包版引擎 root = `resources/engine`，`data/`、`logs/` 落在安装目录（`gui/electron/engine.ts:146-151`；`src/config.js:90,149-150`）；卸载/修复安装可能丢库。

**选项**
- A. 迁到 `%APPDATA%\agent-workbench\engine-data` + 一次性迁移。
- B. 保持现状，文档警告。
- C. 让用户可选数据目录。

**审计建议**：A。**影响**：安装/升级流程、备份、卸载行为。

---

## Q11. 阅读列 800px 与成员抽屉是否调整？

**现状**：消息流/输入框共用 `--reading-col: 800px`（`brand.css:184`）；成员抽屉固定 360px 不可调宽（`chat-phase4.css:382-398`）。

**选项**
- A. 保持（阅读体验优先）。
- B. 阅读列改为可配置（800–1200px），成员抽屉复用 320–760 拖拽。
- C. 只改成员抽屉。

**审计建议**：C 或 B。**影响**：视觉规格、响应式断点、测试。

---

## Q12. 队列策略：是否加上限/超时/失败停发？

**现状**：队列无上限、无排队超时、无位置查询（`src/scheduler.js:27,130`）；排队消息在本轮失败后仍会自动外发（`gui/src/lib/chat-queue.ts:42-45,60-62`）。

**选项**
- A. 保持。
- B. 加上限 + 排队超时 + 失败即停并提示。
- C. 只加“失败即停”。

**审计建议**：B。**影响**：调度器、GUI 队列逻辑、用户提示。

---

## Q13. epoch 消息预算是否给“任务结论”留旁路？

**现状**：每个 epoch 内所有 agent 消息合计上限 20（`src/messages.js:791-803`）。达到后 `send_chat_message` 报错；任务完成时的自动回传走同一个 `send`，失败只写任务日志（`messages.js:1598-1636`），聊天里看不到任何结论。本次审计的结论卡即因此未能发出（epoch 3 已被 17 条 claude + 3 条 dsh 用满）。

**选项**
- A. 保持硬上限（安全，但会静默吞掉最后一个任务的结论）。
- B. `is_final`/任务结论允许绕过预算（每条任务最多一条）。
- C. 不绕过，但把“结论未送达”写入任务状态/wake 事件，让 Muse 可查。
- D. 上限提高或按 agent 分别计数。

**审计建议**：B + C（允许最终结论，且失败可见）。**影响**：消息预算语义、自动回复、Muse 感知。

---

## 附：已确认、不需要决策的事实

- 单进程/单写者架构（若要改，是阶段 3 的架构决策，不是本轮问题）。
- 全权限执行器（用户 2026-11-18 已决定）。
- 没有 WebSocket（SSE + 轮询满足当前需求）。
- Muse 外部化（设计已定，Q3 只是确认是否要增强可观测性）。