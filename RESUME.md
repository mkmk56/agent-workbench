# RESUME — agent-workbench 项目长期状态记忆

> 最后更新：2026-11-16（阶段四：群聊整合联调 + 图标重做；生产引擎切换待独立任务）
> 本文件用于跨会话恢复项目上下文。只记录已验证的事实；无法观测的数据（如额度消耗）明确标注，不编造数字或测试结果。
> 事实来源：仓库代码与文档、git 记录、2026-11-13 的运行验证记录。

---

## A 项目基本信息

| 项目 | 内容 |
|---|---|
| 项目名称 | agent-workbench |
| 版本 | 0.1.0（`package.json`，`private: true`，不做 npm 发布） |
| 项目定位 | 本地 MCP 服务器，让云端编排器（Muse）把任务派发到本机的 Claude Code 与 DeepSeek Harness 执行 |
| 项目根目录 | `D:\Claude\agent-workbench` |
| 开发机 | 用户家用 Windows 11 电脑 `niumoi`（Windows 11 Home China，10.0.26100） |
| 运行时 | Node.js 22（`engines.node >=22.5`；TESTS.md 记录实测 Node v22.20.0） |
| 主要依赖 | `@modelcontextprotocol/sdk` ^1.0.0、`cross-spawn` ^7.0.6；SQLite 使用 Node 内置 `node:sqlite` |
| 服务监听 | `127.0.0.1:8080`（仅本机回环） |
| MCP 传输 | Streamable HTTP，端点为 `POST /mcp` |
| 健康检查 | `GET /health`，无需鉴权 |
| GitHub 仓库 | https://github.com/mkmk56/agent-workbench |
| 仓库可见性 / 分支 | 公开仓库（已在 GitHub 页面核实）/ `main` |
| 关键文档 | `README.md`（使用与部署）、`TESTS.md`（2026-11-12 验收记录）、`workbench.env.example`（配置样例） |

---

## B 产品需求与功能规划

### 最终目标

把 agent-workbench 从“本地 MCP 服务器”发展为**带图形界面的可安装桌面软件**；MCP 服务器继续作为核心引擎，负责执行器管理、任务调度、状态与日志持久化。GUI 技术栈已由用户确认 **Electron**，并已完成可行性 spike；正式 GUI 工程尚未开始。

2026-11-13：MVP v0.1 范围已由用户确认，见 `docs/MVP_SCOPE.md`。分发范围为用户本人自用 + 小圈子分享，不做面向公众的正式分发与推广；**签名方案为暂不签名**：SmartScreen 首次安装点一次“仍要运行”即可，以后如需公开分发再考虑 SignPath 免费签名。

### 当前产品形态

- Muse 经公网 HTTPS 调用；tailnet HTTP 入口仅作本机与手工调试备用。
- 本地服务调度 `claude` / `dsh` 两个执行器，管理并发、超时、取消、日志与续聊。
- 任务结果通过 `task_status` / `task_logs` / `wait_for_task` 回传。
- 当前没有图形界面；`dsh --profile web` 的 UI 与本项目无关，未使用。

### 已具备的核心能力

- 任务启动、续跑（`task_send`）、状态查询、增量日志、取消、任务列表、长轮询。
- 全局并发限制与 dsh 专属并发限制、任务超时、心跳日志、STALE 判定。
- SQLite 任务状态持久化 + 每任务文件日志；服务重启后将未完成任务标记为 FAILED 并清理进程树。
- Bearer Token 鉴权、按客户端限流、仅绑定回环地址。
- 双执行器：Claude Code（原生续跑）与 DeepSeek Harness（服务端拼接历史续聊）。

### 研发阶段

- **阶段一：项目接管** —— [DONE]
  - 本文件与 `DAILY_LOG.md` 的建立属于接管初始化，已完成。
  - GUI 技术选型与产品需求确认已完成。
- **阶段二：GUI 技术选型** —— [DONE]
  - 决策文档 `docs/gui-decision.md`，用户已确认 Electron。
- **阶段三：GUI 可行性** —— [DONE]
  - Electron spike 五项全部通过，见 `docs/gui-spike-results.md`。
- **阶段四：GUI 产品化** —— [IN_PROGRESS]（准备中）
  - MVP v0.1 范围与工程基线已确认（`docs/MVP_SCOPE.md`，2026-11-13）；正式 GUI 工程尚未创建。
  - 签名方案：**暂不签名**（自用 + 小圈子分享；SmartScreen 首次安装点“仍要运行”）；以后如需公开分发再评估 SignPath 免费签名。
- 2026-11-13：GUI 技术选型调研完成，决策文档 `docs/gui-decision.md`，推荐 Electron；**用户已确认 Electron**。
- 2026-11-13：Electron 选型 spike 完成（独立分支 `spike/electron`，提交 `ef09762`），五项验证全部通过；实测结果见 `docs/gui-spike-results.md`。核心 `src/` 未修改，spike 代码不并入 main。后续 spike 分支推进到 `56904d2`（接入 Converge 品牌图标），仅作验证记录，不改变正式工程边界。
- 2026-11-13：MVP v0.1 范围确认；仓库补充 MIT LICENSE；签名方案确定为**暂不签名**（自用 + 小圈子分享），见 `docs/MVP_SCOPE.md`。
- 2026-11-13 14:08 用户明确决定：暂不签名，SignPath 取消。提交 `9e4ba3c` / `1800683` 中误记的 SignPath 方案作废；`docs/SIGNING_SIGNPATH.md` 已删除，纠正记录见 `DAILY_LOG.md` 最新区块。

---

## C 当前系统架构

### 代码结构（仓库内已验证）

```
src/
  server.js          HTTP 服务、鉴权、限流、MCP Streamable HTTP、/health、PID 文件
  tools.js           注册 8 个 MCP 工具
  scheduler.js       任务调度、并发控制、执行器生命周期
  state.js           任务状态定义与状态流转
  store.js           基于 node:sqlite 的状态持久化 + 任务文件落盘
  config.js          环境变量与路径配置
  executors/
    process.js       子进程启动、输出采集、进程树清理
    claude.js        Claude Code 执行器
    dsh.js           DeepSeek Harness 执行器
scripts/             测试、远程检查、任务查询、消息复制等辅助脚本
start-workbench.cmd  启动脚本
start-hidden.vbs     隐藏启动入口
```

### 数据持久化（以实际代码为准）

- SQLite：`data/workbench.db`，使用 `node:sqlite` 的 `DatabaseSync`，开启 WAL（`journal_mode = WAL`、`synchronous = NORMAL`）。
- 每任务文件：
  - `data/<task-id>.log`：按行追加的文本日志（格式 `[时间] [流] 内容`），**不是 JSONL**。
  - `data/<task-id>.prompt`：任务提示词原文。
  - 任务元数据同时以 JSON 文件形式写入 `data/`。
- `data/`、`logs/`、`workbench.env` 均在 `.gitignore` 中，不进入仓库。

### MCP 工具（8 个，已核对 `src/tools.js`）

`agent_info`、`task_start`、`task_send`、`task_status`、`task_logs`、`task_cancel`、`task_list`、`wait_for_task`。

### 执行器

| 执行器 | 版本 | 能力 | 实现方式 |
|---|---|---|---|
| claude | 2.1.270 | 可用、支持原生续跑 | `claude -p <prompt> --output-format stream-json --verbose --dangerously-skip-permissions`；首轮 `--session-id`，后续 `--resume`；注入 `~/.claude/settings.json` 的 `env` |
| dsh | 0.1.0-rc.6 | 可用、headless 一次性、不支持原生续跑 | `dsh --profile headless <prompt>`；多轮由服务端拼接历史 |

- claude 实际通过内部 DeepSeek 网关运行：`https://maas.qianwenaiapi.com/apps/anthropic`，模型 `deepseek-v4.1-flash`（见 README / TESTS.md）。
- dsh headless 使用独立扁平凭据文件 `C:\Users\yikai\.dsh\.credentials-headless.yaml`，桌面端凭据文件未改动。

### 对外入口

| 入口 | 地址 | 状态与限制 |
|---|---|---|
| 本机 | `http://127.0.0.1:8080/mcp` | 正常 |
| tailnet（备用） | `http://niumoi.tail117bda.ts.net/mcp` | Tailscale Serve HTTP/80；Muse 官方客户端不支持该 HTTP 入口 |
| 公网 HTTPS（临时） | `https://distinct-wish-invoice-animal.trycloudflare.com/mcp` | Cloudflare quick Tunnel；2026-11-13 验证当日生效，**URL 会随隧道重启变化**，需换命名 Tunnel |

### 安全与运行保障

- 仅监听 `127.0.0.1`；通过 Tailscale Serve / Cloudflare Tunnel 暴露。
- 强制 Bearer Token；缺少 token 时服务拒绝启动。
- 按客户端 IP 限流，默认 600 请求/分钟。
- 服务本身不暴露任意命令执行工具；执行器以显式授权的完整权限运行。
- 自启：用户 Startup 文件夹中的 `AgentWorkbench.vbs` 隐藏运行 `start-workbench.cmd`；非零退出时每 5 秒重启（Task Scheduler 方案因需管理员权限被拒）。
- 服务 PID 写入 `logs/server.pid`。

### 默认调度参数（README 已记录）

全局并发 4、dsh 并发 2、单任务超时 30 分钟、STALE 静默阈值 10 分钟、心跳 15 秒、限流 600 次/分钟。可用 `workbench.env` 覆盖。

---

## D 当前开发进度

| 状态 | 事项 | 说明 |
|---|---|---|
| [DONE] | MCP 核心服务 | initialize、鉴权、8 个工具、任务调度与持久化均已实现 |
| [DONE] | 2026-11-12 验收 | `TESTS.md` 记录 21 项验收通过（含鉴权、工具列表、dsh/claude 任务与续聊、并发、取消、崩溃恢复、tailnet 入口、看门狗、Cloudflare HTTPS、token 轮换） |
| [DONE] | GitHub 首次发布 | 公开仓库（已在 GitHub 页面核实），`main` 分支，基线提交 `be2a86a`（Initial commit，2026-11-13 01:25 CST 提交），27 个追踪文件，工作区干净 |
| [DONE] | 2026-11-13 MCP 在线验证 | `initialize` 返回 200；`tools/list` 返回 8 个工具；`agent_info` 返回的两个执行器符合预期。证据：验证任务 `40d7e908-e68d-4161-8d36-39d414b7d742` |
| [DONE] | 2026-11-13 token 鉴权排障 | 复核 token 来源（仅 `workbench.env` → 进程环境 → `config.token`，无系统环境变量、无任务计划、无硬编码副本）；`workbench.env` 的 token 经本机与公网隧道 `initialize` 均返回 200，无需轮换。定位到 401 真因是 `authorized()` 对 `Authorization` 头做逐字节比较，scheme 大小写或缺少 `Bearer` 前缀即拒绝；已改为忽略 scheme 大小写、容忍空白与裸 token，并新增不泄露 token 的 401 诊断日志。重启后 PID 3980，三种写法本机/公网均 200，错误 token 仍 401 |
| [DONE] | 首次真实派单 | 通过工作台把本项目发布到 GitHub 公开仓库，任务 `c68b9d69-b138-42a7-88e1-401156e50e38`，2026-11-13 01:24–01:25 CST，耗时约 70 秒；claude tokens 输入 35215、输出 6215（单次任务用量，非每日额度余额） |
| [DONE] | 首次派单审核 | 审核任务 `e4753c1f-d077-401c-93de-782c0a853d9c` |
| [DONE] | 阶段一接管初始化 | 创建 `RESUME.md` 与 `DAILY_LOG.md`，提交 `db9999a` 并推送 |
| [DONE] | 阶段一 项目接管 | 接管初始化、GUI 选型与用户确认均已完成 |
| [DONE] | 阶段三 GUI 可行性 | Electron spike 五项全部通过；正式 GUI 工程尚未开始 |
| [DONE] | GUI 技术选型调研 | 2026-11-13 完成 Electron / Tauri 对比，决策文档 `docs/gui-decision.md`；推荐 Electron（引擎复用、单人维护、自动更新成熟），Tauri 作为体积优先时的备选。调研阶段未锁定技术栈；后已由用户确认 Electron |
| [DONE] | GUI 决策文档审核修正 | 2026-11-13 dsh 独立只读审核提出 10 项问题（无高危），已逐项修正：加权总分改为 4.50 / 3.10 并附计算过程与敏感性分析；修正 Electron 安全默认值、Tauri attach/sidecar 同口径、体积比值、权限论证、`ELECTRON_RUN_AS_NODE`、Tauri Ed25519 更新密钥、官方文档链接、Cloudflare URL 口径。推荐结论不变 |
| [DONE] | GUI 技术栈确认 | 2026-11-13 用户确认 Electron；决策文档 `docs/gui-decision.md` |
| [DONE] | Electron GUI spike | 2026-11-13 完成，分支 `spike/electron` @ `ef09762`；五项全通过：引擎启停、`/health` 与任务日志、NSIS 打包（安装包 **119.18 MiB**、解包 386.13 MiB）、GitHub Releases 自动更新（0.0.1→0.0.2）、`ELECTRON_RUN_AS_NODE`（内置 Node 24.21.0 + `node:sqlite` 可用）。结果见 `docs/gui-spike-results.md` |
| [DONE] | dsh spike 文档复核修正 | 2026-11-13 dsh 只读审核（任务 `faf4d74d-3bd6-4e8c-b5c8-1bf588ff3967`）指出 11 项文档问题，结论“Electron 可行”不变。已修正：下载耗时改为缓存命中如实表述、打包版 attach 需 `SPIKE_EXISTING_ENV`、blockmap 字节数、`tools/list` 补证据、`:8080` 只读口径、源码仅存于 spike 分支、Release 可追溯性与未测风险。README 修正提交 `82a4bfd` |
| [DONE] | MVP v0.1 范围确认 | 2026-11-13 用户确认 v0.1 包含/不做/工程基线，正式文档 `docs/MVP_SCOPE.md` |
| [DONE] | MIT LICENSE | 2026-11-13 在 `main` 根目录补充 MIT LICENSE（Copyright (c) 2026 mkmk56） |
| [DONE] | 签名方案确定 | 2026-11-13 14:08 用户最终确认：**暂不签名**（自用 + 小圈子分享，不做公开分发）；SmartScreen 首次安装点一次“仍要运行”即可；以后如需公开分发再考虑 SignPath 免费签名 |
| [DONE] | SignPath 资格预评估（暂缓） | 2026-11-13 曾核对官方条件；若未来公开分发，需可追溯 CI 构建、README Code signing policy、隐私/数据流说明、产品元数据统一与 MFA/角色。该方案已取消，不进入 v0.1；`docs/SIGNING_SIGNPATH.md` 已删除 |
| [DONE] | v0.0.2 测试 Release 保留 | 2026-11-13 13:16 用户决定保留 Release/tag `v0.0.2`；但其产物不可追溯，不作为签名或发布流水线证据 |
| [TODO] | 稳定公网入口 | 将 Cloudflare quick Tunnel 换为命名 Tunnel，获得固定 URL |
| [TODO] | 测试覆盖完善 | 在现有验收脚本基础上补齐自动化与回归覆盖 |
| [TODO] | 文档整理 | 统一 README / TESTS / RESUME 的口径，处理已知文档差异（见 E） |

---

## E 当前遗留问题

1. **[TODO] Cloudflare quick Tunnel URL 临时**
   当前有效入口为 `https://distinct-wish-invoice-animal.trycloudflare.com/mcp`（2026-11-13 验证），会在隧道重启后变化，需要命名 Tunnel + 自有域名才能稳定。当前每次变更都要重新配置 connector。
   （2026-11-13 修正：早前记录的 `https://compete-cab-superintendent-reasonable.trycloudflare.com/mcp` 已失效；quick Tunnel URL 随隧道重启变化，以最新验证记录为准。）

2. **[BLOCKED] Tailscale HTTPS 证书无法签发**
   本机访问 Let's Encrypt ACME（`acme-v02.api.letsencrypt.org`）超时，无法为 tailnet 域名签发 HTTPS 证书。当前 HTTPS 走 Cloudflare Tunnel，tailnet 仅保留 HTTP/80 备用入口；Muse 官方客户端强制 HTTPS，因此 tailnet 入口不可用于该客户端。

3. **[BLOCKED] dsh 无原生续跑（上游限制）**
   `dsh 0.1.0-rc.6` 的 headless 模式不支持 `--resume`；当前由服务端拼接历史实现多轮。`agent_info` 已如实返回 `resume_supported: false`。这不是本项目代码缺陷，但会影响长会话的上下文一致性，需在 GUI 设计时考虑。

4. **[KNOWN_BUG] 历史日志记录过真实 token（执行器检查结论）**
   本地执行器检查 `data/` 时报告历史日志中记录过真实 token（未上传）；该结论来自执行器检查，仓库内无可核验痕迹，分享前仍按已泄露风险处理并轮换 token。
   2026-11-13 复核：`workbench.env` 的 token 与运行进程实际使用值一致（本机与公网 `initialize` 均 200），本次未轮换；历史泄露风险仍按已泄露对待。

5. **[NEEDS_REVIEW] 公开 README 含基础设施信息**
   README 含内网主机名、tailnet 域名、回环地址 `127.0.0.1` 与本地路径。这些属于基础设施信息而非密钥，但公开分享前应评估是否需要脱敏。

6. **[NEEDS_REVIEW] 文档口径不一致**
   - Claude 登录状态：README 自身存在矛盾——一处说明通过内部网关运行、无需 Anthropic 登录，另一处又写 claude 须单独登录。2026-11-13 两次实测 `agent_info`（00:57 原始调用、01:20 connector 调用）均返回 `logged_in=true`；`TESTS.md` 中的 `logged_in=false` 已过时，以实测为准。
   - 任务日志格式：接管材料写作“每任务 JSONL”，实际代码为按行追加的文本 `.log` + `.prompt` + 元数据 JSON。
   - Cloudflare 状态：`TESTS.md` 的“未通过 / 未验证”表写着“未安装 cloudflared、未创建公网入口”，但同文件第 18–20 项已记录 Cloudflare HTTPS 验收通过，且 2026-11-13 正在使用 quick Tunnel。该表已过时，需要整理。
   - `--max-turns`：工具 schema 接受该参数，但 Claude Code 2.1.270 的 `--help` 中没有此参数，实际被忽略。

7. **[长期约束] 额度数据无法直接观测**
   每日额度策略为总额的 10% 上限，但额度消耗无法直接观测；只能按保守估算控制，禁止在文档或汇报中伪造精确数字。

8. **[DECIDED] 自动更新测试 Release 保留**
   2026-11-13 13:16 用户决定**保留**公开 Release/tag `v0.0.2`（安装包 + blockmap + `latest.yml`，约 119 MiB）；删除会移除已安装 0.0.2 的后续更新源，因此不删除。
   复核补充：tag `v0.0.2` 指向 `581725b`，资产由未提交工作区构建（上传于 12:50 CST，spike 源码 13:00:55 CST 才提交为 `ef09762`）；该 Release `isDraft=false`、`isPrerelease=false`，是公开正常发布，任何指向该仓库/更新通道的客户端都能看到。保留不等于其产物可追溯。

9. **[TODO] electron-builder 发布流水线不完整**
   本机执行 `--publish always` 时返回 422（`Published releases must have a valid tag`），Release 虽创建且上传了安装包，但漏传 `latest.yml`/blockmap；本次用 `gh release upload --clobber` 手工补齐。正式发布需在 CI/脚本中校验资产完整性，并调查 422 的重复发布竞态。

10. **[DECIDED] 安装包暂不签名**
    2026-11-13 14:08 用户最终决定：应用自用 + 小圈子分享，不做公开分发，v0.1 **暂不签名**；SmartScreen 首次安装点一次“仍要运行”即可。
    SignPath 已评估并暂缓，不进入 v0.1；若未来公开分发，需要的结论（可追溯 CI 构建、Code signing policy、隐私说明等）记入 `DAILY_LOG.md`，原 `docs/SIGNING_SIGNPATH.md` 已删除。

11. **[RISK] 首次启动引擎耗时明显**
    打包版首次拉起引擎实测 **4,264 ms**（引擎资源 3,670 个文件，冷缓存/Defender 扫描），热启动 264–273 ms。正式产品需评估预启动、减少文件数或安装后预热。

12. **[TODO] GUI spike 运行环境与生命周期覆盖不足**
    - 默认 `:8080` 端口冲突未验证：spike 固定 `18080`，只对 `18080` 做占用预检；正式产品与现有常驻服务冲突如何处理未测。
    - 孤儿引擎只验证“正常停止”：GUI 被强杀/崩溃时是否留下引擎、是否占用 `:8080` 未验证。
    - 未在干净机器、无 Node、非管理员账户环境验证。
    - 双实例并发未测；正式产品需要单实例锁。

---

## F 下一步研发计划

按优先级排列，具体排期以用户确认为准：

1. **P1 GUI 技术栈与 spike（已完成）**
   - [DONE] 调研 Electron 与 Tauri 在 Windows 11、Node.js 22、现有 MCP 引擎复用、安装包体积、权限模型、自动更新、维护成本等方面的差异。
   - [DONE] 产出决策文档 `docs/gui-decision.md`，推荐 Electron，含对比表、风险与下一步。
   - [DONE] dsh 独立审核（只读）提出 10 项问题（无高危），已逐项修正并复算加权总分；推荐结论不变。
   - [DONE] 用户确认 Electron（2026-11-13）。
   - [DONE] 执行 1–2 天 spike（分支 `spike/electron` @ `ef09762`）：引擎启停、`/health`、任务与日志、NSIS 打包、自动更新、`ELECTRON_RUN_AS_NODE` 全部通过；结果见 `docs/gui-spike-results.md`。
   - [DONE] spike 已完成并经 dsh 复核修正；MVP 范围与安全基线已确认（`docs/MVP_SCOPE.md`，2026-11-13）。
   - [DONE] 签名方案已确认：**暂不签名**（自用 + 小圈子分享）；SignPath 已评估并暂缓，不进入 v0.1。
   - [DONE] 创建正式 GUI 工程（与 spike 分离）：分支 `gui/v0.1`，目录 `gui/`，可运行界面壳；未触碰 `spike/electron`。

2. **P1 正式 GUI 工程（进行中）**
   - [DONE] 技术栈落地：Electron 44 + React 19 + TypeScript + Vite + Astryx 0.7.15 + 适配层；品牌主题用 `defineTheme` 在构建期生成静态 CSS，避免运行时 `<style>` 注入与 CSP 冲突。
   - [DONE] 5 屏可运行壳：任务列表、任务详情 + 实时日志、派发、设置、关于；数据为标注的示例数据，引擎相关状态如实显示“未接入”。
   - [DONE] 合并 `assets/branding/`（来自 `design/brand-icon`，未重画图标/字标）。
   - [DONE] 工程基线：数据目录 `app.getPath('userData')`；token 使用 `safeStorage`/DPAPI；单实例；`contextIsolation`/`sandbox`/关闭 `nodeIntegration`；IPC 白名单与可信来源校验；严格 CSP；权限拒绝与导航/新窗口防护。
   - [DONE] 引擎 IPC 对接（2026-11-13）：主进程 `EngineManager` 接管引擎生命周期与 MCP 传输，渲染进程不接触 token/网络；5 屏全部改用真实数据；共 16 个白名单 IPC（原 6 + 新增 10）。真实任务派发、日志轮询、跟进与二次确认取消已端到端验证；`/health` 不可达时界面如实显示 `lastError`，不静默失败。
   - [DONE] GitHub Actions 发布流水线（2026-11-13）：`.github/workflows/release.yml` 在 `windows-latest` 构建 NSIS，强制校验安装包 + blockmap + `latest.yml`（构建目录与 Release 下载后各一次），任一缺失或字节不一致即失败；产物上传 Actions Artifacts，并支持 tag 触发与手动触发。rc.1 / rc.2 两次真实运行通过（约 2 分钟/次），详见 `docs/RELEASE_PIPELINE.md`。
   - [DONE] 自动更新（2026-11-13）：设置页/关于页接入 electron-updater 状态机（检查、下载、安装）、稳定/预发布通道与真实进度；rc.1 → rc.2 实机验证检查、下载、静默安装、新版本启动全部通过；清缓存完整下载经代理 14.6 s、安装完成 37.5 s，无需手动干预；差分更新仅下载 800,228 B。
   - [NEXT] 日志虚拟列表、设置页非凭据配置持久化。当前引擎若由外部脚本启动，GUI 只 attach、不接管生命周期，界面会如实标注。
   - [TODO] 正式 v0.1 Release 待 IPC 与流水线稳定后由用户确认；v0.1 暂不做代码签名。
   - [TODO] 现有 `v0.0.2` 按用户决定保留（E-8），但其产物不可追溯；正式发布一律走 tag → CI 构建，不从工作区直接发布。

3. **P1 稳定公网入口**
   - 配置 Cloudflare 命名 Tunnel（需自有域名），替换 quick Tunnel，获得固定 HTTPS URL。
   - 更新 connector 配置与 README 部署说明。

4. **P2 完善测试覆盖**
   - 在 `scripts/test-*.mjs` 基础上补充回归用例，覆盖鉴权、并发、取消、崩溃恢复、双执行器与续聊。
   - 保持 TESTS.md 与实际结果同步，避免再次出现状态表互相矛盾。

5. **P3 文档整理**
   - 统一 README / TESTS / RESUME / DAILY_LOG 的事实口径。
   - 处理 E-5、E-6 中的基础设施信息与文档差异。

> 额度控制：每日不超过总额的 10%，数据无法直接观测，按保守估算执行。接管当天只做文档初始化，不启动新的开发任务。

---

## G GitHub 同步状态

- 仓库：https://github.com/mkmk56/agent-workbench
- 可见性：公开（已在 GitHub 页面核实）
- 默认分支：`main`
- 接管前基线：`be2a86a` — `Initial commit: local MCP agent workbench server`
- 基线提交时间：2026-11-13 01:25 CST
- 基线追踪文件：27 个
- 接管前工作区：干净
- 本地被忽略目录：`data/`、`logs/`、`node_modules/`、`bin/`、`.certs-test/`、`workbench.env`

本次接管新增 `RESUME.md` 与 `DAILY_LOG.md`，以一次提交推送到 `origin/main`。接管提交为 `db9999a`（`docs: add project takeover status and daily log`）；接管后续修正提交为 `2f04f2e`（`docs: correct takeover records and status details`）；GUI 决策修正提交为 `581725b`（`docs: address GUI decision review findings`）。

2026-11-13 Electron spike：
- `main` 分支：`394500e`（`docs: record Electron GUI spike results`）已推送；本次 dsh 复核修正的提交 hash 以 `git log -1` 与任务汇报为准（本文件无法记录自身所在提交的 hash）。
- spike 分支 `spike/electron`：`ef09762`（原型）→ `82a4bfd`（README 引擎隔离口径修正）→ `56904d2`（接入 Converge 品牌图标与 NSIS 图标），已推送到 `origin/spike/electron`（经系统代理 `127.0.0.1:7897`）。
- **源码仅存于 `spike/electron` 分支提交**（`package.json`、`main.js`、`preload.cjs`、`renderer/`、`scripts/`）；`main` 工作区没有这些源文件，只有被忽略/未跟踪的 `spike/electron/artifacts/`、`release/`、`node_modules/`。
- `spike/electron/.gitignore`（`node_modules/`、`release/`、`artifacts/`、`.tmp/`）只存在于 spike 分支；在 `main` 上这些目录是普通未跟踪项，**不进入主线**。
- `main` 分支仅新增/修改文档：`docs/gui-spike-results.md`、`docs/gui-decision.md`、`RESUME.md`、`DAILY_LOG.md`；未修改 `src/`、`start-workbench.cmd` 等核心服务代码。
- 2026-11-13 MVP/许可更新（`main`）：新增根目录 `LICENSE`（MIT）、`docs/MVP_SCOPE.md`，并更新 `RESUME.md` / `DAILY_LOG.md`；提交 `7dc4474`。未修改 `src/`、`spike/electron`、`design/brand-icon`。
- 2026-11-13 签名口径纠正（`main`）：提交 `9e4ba3c` / `1800683` 中关于 SignPath 的记录**作废**；`docs/SIGNING_SIGNPATH.md` 已删除，`docs/MVP_SCOPE.md` / `RESUME.md` / `DAILY_LOG.md` 统一为“暂不签名”。本次纠正提交 hash 以 `git log -1` 与任务汇报为准。推送经系统代理 `127.0.0.1:7897`，推送后用 `git ls-remote` 核对远程 HEAD。
- 实测数据与本机证据（`artifacts/`、`release/`）不提交。
- 并发状态：`design/brand-icon` 分支 `62957d8`（`design: add brand icon assets, design system and brand guidelines`，含 `assets/branding/**`、`docs/BRAND_GUIDELINES.md`、`docs/DESIGN_SYSTEM.md`）已提交但**未合并 main**；本次修正期间本地主工作区被切到 `spike/electron`，并有未提交的品牌图标接入改动（`main.js`、`package.json`、`renderer/` 等），本次未触碰。

---

## H 最终交付状态

- **最终交付目标**：可安装的图形界面桌面软件，MCP 服务器作为核心引擎；用户可在本机管理执行器、任务、日志与配置，并通过稳定入口接受云端编排端派单。
- **当前交付形态**：本地 MCP 引擎已可用并通过验收；公网入口可用但为临时 URL；GUI 技术栈已确认 Electron，spike 已完成并全部通过；MVP v0.1 范围与工程基线已确认，正式 GUI 工程尚未开始；v0.1 暂不签名（自用 + 小圈子分享）。
- **整体状态**：[IN_PROGRESS]
- **阶段一（项目接管）**：[DONE]
  - 接管初始化（长期记忆文件 + 每日日志 + 首次同步）：[DONE]
- **阶段二（GUI 技术选型）**：[DONE]
  - GUI 选型调研：已完成，决策文档 `docs/gui-decision.md`，推荐 Electron
  - GUI 技术栈确认：用户已确认 Electron（2026-11-13）
- **阶段三（GUI 可行性）**：[DONE]
  - Electron spike：全部 5 项通过，结果见 `docs/gui-spike-results.md`
- **阶段四（GUI 产品化）**：[IN_PROGRESS] 准备中
  - MVP v0.1 范围与工程基线已确认（`docs/MVP_SCOPE.md`，2026-11-13）
  - 签名方案：**暂不签名**（自用 + 小圈子分享，SmartScreen 首次安装点“仍要运行”）；SignPath 已评估并暂缓，不进入 v0.1
  - 正式 GUI 工程尚未创建。品牌资产已在 `design/brand-icon` 分支 `62957d8` 准备（图标/logo/设计规范），spike 分支 `56904d2` 已接入图标，但均未合并 `main`，不代表正式 GUI 工程已启动
- **当前可用性结论**：8 个 MCP 工具可用，claude 与 dsh 均可执行任务；claude 支持原生续跑，dsh 依赖服务端历史拼接；Muse connector 已连通；首次真实派单已成功完成。
- **下一次会话入口**：先读本文件与 `DAILY_LOG.md` 最新日期区块，再用 `agent_info` 复核执行器状态，然后按 F 节优先级推进。签名方案以“暂不签名”为准；历史 SignPath 记录已作废。

---

## I Agent HUD 第一期：引擎内 agent 互发消息（2026-11-14）

> 本节为追加记录，不改写上文历史。上文 C/D 节“8 个 MCP 工具”描述的是生产 `:8080` 当前运行的旧代码；本节记录 `gui/v0.1` 分支上的新引擎代码。本阶段只改引擎，不碰 GUI、签名与审批。

### I.1 范围与状态

- **范围**：只修改 `src/` 与验证脚本 `scripts/verify-agent-messages.mjs`；未修改 `gui/`、`spike/`、签名配置或审批机制（审批仍为全自动/关闭）。未删除文件，未做破坏性 git 操作。
- **代码状态**：[DONE] 已实现并在隔离引擎 `127.0.0.1:18091` 上完成真实 claude + dsh 端到端验证。
- **生产状态**：[PENDING] 生产 `:8080` 仍运行旧代码（本次任务进程由该引擎拉起，任务内重启会杀死自身）。需在任务外重启引擎后，`send_message` / `list_messages` 才在生产入口可用。
- **分支与提交**：`gui/v0.1`；引擎提交 `f121f0b` 已推送到 `origin/gui/v0.1`，远程 HEAD 已核对。本文件与 `DAILY_LOG.md` 的文档提交随后推送。

### I.2 引擎改动

- **claude 连接本地 MCP**：启动参数新增 `--mcp-config <data/claude-mcp.json>`；配置由 `src/mcp-config.js` 原子写入（临时文件 + rename），内容为 `http://127.0.0.1:<port>/mcp` + Bearer token。POSIX 上以 mode `0600` 写入；Windows 上 Node 的 `mode` 不生效，生成时用 `icacls` 移除继承并仅授权当前用户、`SYSTEM` 与 `Administrators`（临时文件先收紧再 rename）。服务启动时写一次，每次 claude 启动前重写。配置位于 gitignored 的 `data/`，不提交、不打印 token。
- **环境变量**：`src/executors/process.js` 不再删除子进程的 `MCP_*` / `WORKBENCH_*`，执行器可继承服务端环境与本地 MCP 配置。
- **新工具**：`send_message` 与 `list_messages`；代码中工具总数为 10 个（生产重启前仍为 8 个）。
- **持久化**：SQLite 新增 `threads`、`task_threads`、`messages` 表；`message_id` 由服务端生成 UUID；`reply_to` 有唯一索引，一条消息最多一个回复；消息与线程状态可查询、重启后保留。
- **结论体**：`{summary, files, question}`；`summary` 默认 500 tokens 上限，采用保守估算（CJK 每字 1 token，其他每 4 字符 1 token），超限截断并记录 `summary_truncated`；`files` 最多 100 项。
- **交换上限**：同一线程内 agent-to-agent 连续消息默认 10 条；第 10 条写入为 `held`，线程进入 `WAITING_USER`，`task_status` / `list_messages` 暴露 `waiting_for_user: true`；第 11 条 agent 消息被拒绝；用户消息重置计数为 0 并恢复 `ACTIVE`。发给 `user` 的最终报告不计入上限；默认 `deliver`（true）下在 `WAITING_USER` 中也写入为 `stored`，不再被误标 `failed`（2026-11-14 修正 B1）。
- **自动投递**：目标 agent 空闲时创建任务（续用线程内该 agent 最近的 session），忙碌时置 `queued`；任务结束后处理队列。dsh 没有 MCP 客户端，其回复从任务最终结果中的 `<agent_reply>{...}</agent_reply>` JSON 解析；任务若自己调用了 `send_message`，以实际消息为准，避免重复回复。
- **提示词占位符**：`{{task_id}}`、`{{session_id}}`、`{{thread_id}}`、`{{agent}}` 在任务启动时渲染，存储的 prompt 保持可复用。
- **配置项**：`AGENT_MESSAGE_LIMIT`（默认 10）、`AGENT_SUMMARY_MAX_TOKENS`（默认 500）、`AGENT_AUTO_DELIVER`（默认 1，设为 `0` 关闭自动投递）。

### I.3 评审回路与修正

- **流程已验证**：claude 任务通过 `send_message` 向 dsh 发出结论；dsh 任务收到消息卡并通过 `reply_to` 回复 review；回复自动投递给 claude revision 任务；revision 任务完成并再次通过 `send_message` 回复。全程无用户介入。
- **dsh 第一轮发现**：`held` 消息没有任何重试/失败路径；且回复被写成 `held` 时仍把原消息标为 `answered`；`attemptDelivery` 在非 `ACTIVE` 线程上写 `held` 形成死状态。已修正：只有非 `held` 回复才标 `answered`；非 `ACTIVE` 线程的投递改为 `failed` 并记日志；`onTaskFinished` 改用状态感知的回复查询，只有 `delivered/stored/queued` 回复才把原消息标为 `answered`，`held/failed` 记日志但不标。
- **dsh 第二轮发现**：`onTaskFinished` 的 `taskHasReplyFrom` 仍会把 `held` 回复算作 answered；另指出“达到上限时发给 user 的消息也会被 held”。已修正并纳入协议回归验证（对 user 报告在 `WAITING_USER` 下成功写入、计数不变；第 9 条在 10 条 held 后保持 `stored`）。
- **dsh 独立评审必须修项（2026-11-14）**：B1 调整 `attemptDelivery()` 判断顺序，非 agent 收件人先按 `stored` 处理，发给 `user` 的报告在默认 `deliver` 下不再因 `WAITING_USER` 被标 `failed`；回归脚本改为不传 `deliver` 并断言 `status === 'stored'`。B2 `src/mcp-config.js` 在 Windows 上用 `icacls` 移除继承并仅保留当前用户 / `SYSTEM` / `Administrators`，POSIX 仍 chmod `0600`；已有含真实 token 的 `data/mcp-probe/config.json` 与历史日志已按同一 ACL 收紧。评审的非阻塞项（N1–N8）本期不扩范围处理。
- **未采纳的建议**：dsh 建议“用户恢复时把 held 消息重排投递”。本期将 held-at-cap 视为可见终态（`list_messages` 可查），用户恢复后不自动重放，避免用户刚恢复就再次消耗额度；后续如需保留该结论，可改为重排或由用户显式触发。
- **说明**：revision 任务是只读协议测试，未授权改文件；上述修正由实现方在评审后完成，并用协议回归重新验证。

### I.4 验证证据（隔离实例，不触碰生产）

- **隔离环境**：`127.0.0.1:18091`，独立 `MCP_DATA_DIR` / `MCP_DB_PATH` / `MCP_LOG_DIR`，随机 48 字符 token；生产 `:8080` 仅做只读健康检查。所有测试实例在结束后关闭。
- **真实流最终运行**：`data/agent-hud-verify-20261113193005/verify-result.json`（`ok: true`）
  - claude 任务 `c9c136b4-89f6-4a1d-bdd9-676aed549df0`，`COMPLETED`，tokens 输入 5686 / 输出 432；MCP init 报告 `agent-workbench: connected`；实际调用 `mcp__agent-workbench__send_message` 与 `agent_info`；服务端记录 `tools/list` 3 次、`tools/call` 56 次。
  - 消息 1 `bd32c451-7622-4134-a448-7c31b43217fb`：claude→dsh，`reply_to: null`，37 tokens，投递到 dsh 任务 `00607ace-f783-49a0-8560-acad18be4cf2`（`COMPLETED`）。
  - 消息 2 `50f4c445-a446-40dd-8d45-cf81e362c1d0`：dsh→claude，`reply_to` = 消息 1，241 tokens，投递到 claude revision 任务 `a04547df-4eb8-4ab7-ab0a-daae4addfcce`（`COMPLETED`）。
  - 消息 3 `6c1f1dca-2775-446f-97d6-5898fe48b93f`：claude→dsh，`reply_to` = 消息 2，199 tokens，投递到后续 dsh 任务 `cf3a3a3d-e8b6-416a-b086-b976fc49e936`；测试清理时取消该后续任务，不影响三段链。
  - 线程 `ACTIVE`，`exchange_count: 3`。
- **协议回归最终运行**：`data/agent-hud-verify-20261113193307/verify-result.json`（`ok: true`）
  - 上限线程 `ea00be09-5151-4ad3-b095-578a4d29e71b`：10 条 agent 消息；第 10 条 `held`；线程 `WAITING_USER`，`waiting_for_user: true`；第 11 条被拒绝，错误为“waiting for user input; send a message from user to resume”。
  - 第 9 条在第 10 条 held 后保持 `stored`，不再误标 `answered`；对 user 的最终报告写入成功（`stored`），`exchange_count` 保持 10；用户消息把计数重置为 0 / `ACTIVE`，下一条 agent 消息计数为 1。
  - 截断：消息 `a0550e3d-0ac0-44be-9859-d0259ad1dc4b`，`summary_tokens: 500`，`summary_truncated: true`，存储 2000 字符。
  - 持久化：重启前后均为 13 条消息，`reply_to` 链完整，线程状态保留。
- **评审原文证据（较早真实流）**：`data/agent-hud-verify-20261113192546`，消息 `383e13c1-410d-4b28-ac3b-087bab190689` → `1a8adcad-b310-4b74-94d0-b40dc5d59890`（500 tokens，已截断）→ `9bff8e95-db86-45a8-a1bf-254eacee2f12`（`is_final: true`），dsh 在该轮指出 held/answered 问题。
- **服务端日志**：`data/agent-hud-verify-20261113193005/server.log` 第 1 行记录 claude MCP 配置路径，第 4 行监听 18091；`MCP tools/list` 出现 3 次，`MCP tools/call` 多次；未记录 token 或参数。
- **B1/B2 修正回归（2026-11-14）**：隔离实例 `127.0.0.1:18097`，`VERIFY_SKIP_AGENTS=1`，未调用 agent LLM。结果 `data/agent-hud-verify-20261114003514/verify-result.json`（`ok: true`）：默认 `deliver` 的 user 报告为 `stored`、`error: null`、`exchange_count: 10`、`waiting_for_user: true`；第 10 条仍 `held`、第 11 条仍被拒、用户消息重置为 0/`ACTIVE`、重置后计数为 1；重启前后 13/13 条。探针汇总写在 `data/review-phase1/fix-user-report-20261114003514/probe-result.json`（新目录，未覆盖 dsh 的探针）。
- **B2 ACL 实测**：隔离实例生成的 `claude-mcp.json` 的 Node `mode_octal` 仍为 `666`（Windows 忽略 `mode`），`Get-Acl` / `icacls` 显示仅 `NT AUTHORITY\SYSTEM`、`BUILTIN\Administrators`、`NIUMOI\yikai` 为 FullControl，继承权限已移除，`BUILTIN\Users` / `Authenticated Users` 不再出现。`data/mcp-probe/config.json` 与含当前 token 的历史日志 `data/c68b9d69-…log` 已同样收紧。

### I.5 已知限制与后续

- 生产 `:8080` 未重启，新工具尚未上线；重启需在任务外进行（当前任务由该引擎拉起）。
- dsh 无 MCP 客户端，自动回复依赖最终输出解析；输出格式异常时回退全文或失败。
- token 估算为保守上界，不等同于真实 tokenizer；非 CJK、非拉丁文字可能被低估（dsh 评审的非阻塞项）。
- held-at-cap 不自动重放；用户恢复后仍可在 `list_messages` 中查看。
- 额度消耗无法直接观测；本日只做隔离验证与少量真实流，不记录虚构百分比。
- 运行时生成的 `data/claude-mcp.json`（或对应 `MCP_DATA_DIR` 下的同名文件）含真实 token，位于 gitignored `data/`；POSIX 上 mode `0600`，Windows 上 Node `mode` 不生效，实际由 `icacls` ACL 限制为当前用户 / `SYSTEM` / `Administrators`。不得提交或打印。

### I.6 评审必须修项修正（2026-11-14）

- **范围**：只修 dsh 独立评审（`docs/AGENT_HUD_PHASE1_REVIEW.md`）的两个必须修项 B1、B2；未改评审文件、GUI、侧栏、纸飞机、结论卡 UI、审批或签名；审批仍为全自动/关闭。
- **B1**：[DONE] `src/messages.js` 的 `attemptDelivery()` 先判断收件人是否为 agent，非 agent（`user`）直接置 `stored`，再检查线程状态。默认 `deliver` 下 `WAITING_USER` 线程中的 user 最终报告现为 `stored`，`exchange_count` 保持 10；第 10 条 `held`、第 11 条被拒、用户重置等行为不变。回归脚本 `scripts/verify-agent-messages.mjs` 已去掉 user 报告的 `deliver:false`，改为默认 `deliver` 并断言 `stored`。
- **B2**：[DONE] `src/mcp-config.js` 在 Windows 上改用 `icacls`：临时文件写入后先 `/inheritance:r` 并仅授权当前用户、`SYSTEM`、`Administrators`，再原子 rename，rename 后再收紧一次；当前用户无法解析时在写 token 前失败。POSIX 继续 `chmod 0600`。已有含真实 token 的 `data/mcp-probe/config.json` 与历史日志 `data/c68b9d69-…log` 已按同一 ACL 收紧；两者均被 `.gitignore` 的 `data/` 覆盖、未被 git 跟踪、内容未打印。生产路径 `data/claude-mcp.json` 仍未生成（生产引擎未重启）。
- **证据**：`data/agent-hud-verify-20261114003514/verify-result.json`（`ok: true`）与 `data/review-phase1/fix-user-report-20261114003514/probe-result.json`；B2 ACL 由 `Get-Acl` / `icacls` 在本机核实。
- **明确未做**：评审 N1–N8 非阻塞项未处理；未复跑 `f121f0b` 上的真实 claude↔dsh 往返（N2 建议，本期验收只要求 B1/B2，且控制额度）；生产 `:8080` 未重启。
- **提交**：`src/messages.js`、`src/mcp-config.js`、`scripts/verify-agent-messages.mjs`、`RESUME.md`、`DAILY_LOG.md` 随后提交并推送到 `origin/gui/v0.1`；提交 hash 以 `git log -1` 与任务汇报为准。
- 未做 GUI/sidebar/纸飞机动画/结论卡/审批；未改签名；v0.1 仍不签名。

---

## J Agent HUD 第一期真实效果演示（2026-11-14）

> 本节为追加记录，不改写上文历史。演示只使用真实消息，不编造内容。

### J.1 生产环境状态

- 生产引擎 `127.0.0.1:8080` 已于 2026-11-14 11:53 重启（PID 21568，`/health` 返回 ok）。
- `agent_info` 实测返回 `message_protocol.enabled: true`、`exchange_limit: 10`、`summary_max_tokens: 500`、`auto_deliver: true`；`send_message` / `list_messages` 在生产入口可用。

### J.2 真实往返

- 演示任务 `cabe7c6a-718c-4aa0-8ec6-676e40d30ce6`（claude，本会话）通过 `send_message` 向 dsh 发送 B1 修复的评审结论。
- dsh 由引擎自动投递任务 `e3b9e909-a8d3-40dc-8e28-df2c0a1dd34c`（COMPLETED，122.9 s），其最终结果中的 `<agent_reply>` 带 `done: true`；引擎据此写入回信且不再投递下一轮，正好一轮往返。
- 消息链：
  - `9d339998-8b66-4f58-bdaf-b386cb599cde`：claude→dsh，`reply_to: null`，98 tokens，`status: answered`，创建于 `2026-11-14T04:31:04.302Z`（12:31:04 CST）。
  - `cd9f8040-00e5-4cb4-a1a6-3a0537ddbfef`：dsh→claude，`reply_to: 9d339998-8b66-4f58-bdaf-b386cb599cde`，299 tokens，`status: stored`，`is_final: true`，无投递任务，创建于 `2026-11-14T04:33:07.189Z`（12:33:07 CST）。
- 线程 `cabe7c6a-718c-4aa0-8ec6-676e40d30ce6`：`ACTIVE`，`exchange_count: 2 / 10`，`message_count: 2`，`waiting_for_user: false`；两条 summary 均未截断。

### J.3 效果图产物

- HTML：`docs/phase1-demo.html`。品牌色 Ink `#1E2126`、Paper `#F5F3EE`、信号橙 `#E85D26`；内容为往返时序图、两条消息卡（发送方、内容、token、时间、`reply_to` 连线）、协议要点（10 条上限、500 token、`reply_to` 线程）；无渐变、发光、玻璃拟态或 emoji 图标。
- PNG：`docs/phase1-demo.png`，真实浏览器截图（gstack headless Chromium，1027×2000，约 508 KiB），console 无错误。截图命令：`browse goto file:///.../docs/phase1-demo.html` → `viewport 1280x900 --scale 2` → `screenshot`。

### J.4 范围与额度

- 未改 `src/`、协议、GUI、`spike/`、签名与审批；未删除文件；未触碰 `docs/AGENT_HUD_PHASE1_REVIEW.md`。
- 本次只消耗 1 个 dsh 任务真实调用（122.9 s）；额度消耗无法直接观测，不记录虚构百分比。
- 提交与推送：分支 `gui/v0.1`；推送使用单条命令临时 `-c http.sslBackend=openssl -c http.proxy=http://127.0.0.1:7897`，未改全局 git 配置；文档提交 hash 以 `git log -1` 与任务汇报为准。

---

## K 引擎执行器命令解析根治：不再缓存 claude / dsh 路径（2026-11-14）

> 本节为追加记录，不改写上文历史。根因采用调查任务 `d9c4ac81-d421-4a6b-991c-0113eacd7ae5` 的结论，本次未重复调查。

### K.1 事故与根因

- 2026-11-14 12:34:59 npm 全局升级把 `D:\workbuddy-tools\node\global\node_modules\@anthropic-ai\claude-code\bin\claude.exe`（2.1.270）改名为 `claude.exe.old.<ms>`，新版 2.1.325 装到另一个 npm 前缀 `D:\nodejs`；workbuddy 树从此缺 `bin\claude.exe`。
- 引擎（PID 21568，11:53:24 起未重启）`src/config.js` 在模块加载时用 `existsSync` 解析一次并永久缓存 `claudeEntry`；升级后所有 claude 任务都 spawn 那个已消失的绝对路径，瞬间 ENOENT。
- 同类隐患：`dshEntry` 也是启动时快照。当前 dsh 的 `lib\bin.js` 仍存在，所以 dsh 还能跑；一旦 dsh 升级换前缀，会以同样方式全挂。

### K.2 代码改动（`gui/v0.1`）

| 文件 | 改动 |
|---|---|
| `src/config.js` | 删除模块加载时的 `claudeEntryCandidate` / `dshEntryCandidate` 与 `config.claudeEntry` / `config.dshEntry` 快照；新增 `nodePrefix`（第 20–22 行）与 `CLAUDE_ENTRY_SEGMENTS` / `DSH_ENTRY_SEGMENTS`（24–25 行）；第 62–180 行新增候选列表 `claudeCommandCandidates()`（103）、`dshCommandCandidates()`（119）、惰性解析 `resolveExecutable()`（135）、`resolveClaudeCommand()`（157）、`resolveDshCommand()`（161）与单行日志 `describeResolution()`（166） |
| `src/executors/claude.js` | 第 1 行引入解析函数；第 22–33 行 `start()` 每次任务启动时解析、写日志、spawn 使用解析出的绝对路径；未命中时抛明确错误 |
| `src/executors/dsh.js` | 第 1 行引入解析函数；第 32–45 行同样改为每次启动解析（JS 入口仍用当前 Node 执行 `bin.js`），spawn 命令与 prefixArgs 均来自解析结果 |
| `scripts/verify-command-resolution.mjs` | 新增只读验证脚本：断言无快照字段、按序解析、死路径被跳过、每次调用重新读取环境/文件系统 |

### K.3 解析顺序（每次任务启动按序探测，命中即用）

claude：
1. `WORKBENCH_CLAUDE_ENTRY`（若设置）；
2. `WORKBENCH_CLAUDE_BIN`（若设置，按 PATH / 绝对路径解析）；
3. `WORKBENCH_NPM_GLOBAL`（默认 `D:\workbuddy-tools\node\global`）下 `node_modules\@anthropic-ai\claude-code\bin\claude.exe`；
4. 运行中 Node 的 npm 前缀 `dirname(process.execPath)` 下同一路径（当前即 `D:\nodejs`）；
5. `claude` 走 PATH（按 PATHEXT 探测，当前命中 `D:\nodejs\claude.cmd`）。

dsh：
1. `WORKBENCH_DSH_ENTRY`（经当前 Node 执行）；
2. `WORKBENCH_DSH_BIN`（若设置）；
3. `WORKBENCH_NPM_GLOBAL` 下 `node_modules\@deepseek-ai\dsh\lib\bin.js`；
4. 运行中 Node 前缀下的同一路径；
5. `dsh` 走 PATH。

全部未命中时任务以 `failed to start: ...` 结束，并在日志里列出尝试过的全部路径。

### K.4 任务日志

每次启动执行器写一行 system 日志（不含 token），例如：

- `claude command=D:\nodejs\node_modules\@anthropic-ai\claude-code\bin\claude.exe source=npm-prefix D:\nodejs; skipped missing: D:\workbuddy-tools\node\global\node_modules\@anthropic-ai\claude-code\bin\claude.exe`
- `dsh command=D:\nodejs\node.exe D:\workbuddy-tools\node\global\node_modules\@deepseek-ai\dsh\lib\bin.js source=npm-prefix D:\workbuddy-tools\node\global`

路径哪天再次消失，从这行日志即可定位。

### K.5 静态验证（未重启生产）

- `node --check`：`src/config.js`、`src/executors/claude.js`、`src/executors/dsh.js`、`scripts/verify-command-resolution.mjs` 全部通过。
- `node scripts/verify-command-resolution.mjs` → `ok: true`（输出保存于 gitignored `data/verify-command-resolution.json`）：
  - claude 解析到 `D:\nodejs\node_modules\@anthropic-ai\claude-code\bin\claude.exe`（source `npm-prefix D:\nodejs`），`--version` 为 **2.1.325 (Claude Code)**；
  - workbuddy 死路径 `...\@anthropic-ai\claude-code\bin\claude.exe` 出现在 `skipped`，且 skipped 中每个路径都确实不存在；
  - dsh 解析到 workbuddy 的 `lib\bin.js`（经当前 Node 执行），`--version` 为 **0.1.0-rc.6**；
  - 惰性证明：把 `WORKBENCH_CLAUDE_ENTRY` 设为不存在路径 → 被跳过；设为 `process.execPath` → 无需重启立刻采用；清空后回到原命令；
  - 本机工具沙箱禁止管道 stdio，脚本改用临时文件承接子进程输出来读取版本号（不是代码缺陷）。
- 直接 shell 复核：`D:\nodejs\claude.cmd --version` 与 `D:\nodejs\node_modules\@anthropic-ai\claude-code\bin\claude.exe --version` 均为 2.1.325。

### K.6 提交与推送

- 分支 `gui/v0.1`；提交内容：3 个源文件 + 验证脚本 + 本文件与 `DAILY_LOG.md`。
- 推送使用单条 `git -c http.sslBackend=openssl -c http.proxy=http://127.0.0.1:7897 push`；未改全局 git 配置；命令、文档与日志中无 token。
- 提交 hash 以 `git log -1` 与任务汇报为准。

### K.7 重启：任务内无法直接杀引擎，已安排引擎侧延迟重启

- 实测本任务的工具沙箱把每次调用放进 `KILL_ON_JOB_CLOSE` 的 Job 对象（`LimitFlags=0x2000`，不允许 breakaway）：`Start-Process` 子进程在调用结束即被回收；`explorer.exe` 打开文件、`ShellExecute` COM、`schtasks`、WMI 均不可用；`taskkill.exe` 被拒绝（`Stop-Process` 可用）；升级 `danger-full-access` 需要审批而该 composition 没有审批通道。
- 因此无法按“独立 PowerShell 进程延迟 20 秒”实现。已安排的替代方式：任务结束前通过引擎 `send_message` 排队一条 `from=user → to=dsh`、`is_final=true` 的维护消息（`525e8e94-e0e9-471f-8c1d-2bb028b393df`，`status=queued`，298 tokens）。引擎在本任务终止时经 `onTaskFinished → processQueuedDeliveries` 自动把它投递成新的 dsh 任务；该任务执行 `Start-Sleep 20` 后，仅当 `logs/server.pid` 仍为 `21568` 时执行 `Stop-Process -Id 21568 -Force`，随后由 Startup 文件夹的 `AgentWorkbench.vbs` 看门狗在约 5 秒内用新代码拉起引擎。
- 不确定性（如实记录）：投递顺序由引擎保证，但后续任务是否按指令执行取决于 dsh agent；`Stop-Process` 终止沙箱外引擎进程的权限未能在沙箱内验证。若未生效，手动兜底（普通权限即可，无需管理员）：
  `powershell -NoProfile -Command "$p=(Get-Content 'D:\Claude\agent-workbench\logs\server.pid' -Raw).Trim(); Stop-Process -Id ([int]$p) -Force"`（或在任务管理器结束 PID 21568），看门狗会自动重启。
- 重启后应验证：`/health` 返回 `ok:true` 且 `uptime_s` 重新计时、`logs/server.pid` 变化、`tools/list` 仍为 10 个工具、`agent_info` 的 claude `available=true`/2.1.325、派一个 claude 小任务确认能启动，并检查新 claude 任务日志第一行是否为 `resolved claude command=D:\nodejs\... source=npm-prefix D:\nodejs`。重启恢复期间可能出现一个 `FAILED` 的 dsh 维护任务，属于预期的投递任务。

### K.8 明确未做

- 未升级 Node；未往 workbuddy 前缀重装 claude；未删除 `claude.exe.old.*` 残留；未改 GUI、`spike/`、签名与审批；未改 `docs/AGENT_HUD_PHASE1_REVIEW.md`；未删除任何文件。
- 未改 `src/` 其他逻辑；`scheduler.agentInfo()` 仍用 `claudeBin`/`dshBin`（PATH 解析）做版本/登录探测，本次未调整。
- 额度消耗无法直接观测，不记录虚构百分比；本次额外排队 1 个 dsh 维护任务（短指令）。

---

## L Agent HUD 第二期：引擎聊天式审批（默认关）（2026-11-14）

> 本节为追加记录，不改写上文历史。本期只做引擎审批机制；GUI、侧栏、纸飞机、结论卡片界面、设置页 UI 属第五期，本次未做。

### L.1 范围与状态

- **代码状态**：[DONE] 已在隔离引擎上完成协议级端到端验证，未调用任何 agent LLM。
- **分支与提交**：`gui/v0.1`；引擎、验证脚本与文档提交 `e7b05f4`（`feat(engine): add chat approval gate for critical operations`）。本文件与 `DAILY_LOG.md` 的文档提交随后推送，hash 以 `git log -1` 与任务汇报为准。
- **默认值**：`AGENT_APPROVAL_GATE=0`（关闭）。关闭时 `request_approval` 立即返回 `allowed:true, decision:"disabled", asked:false`，不写消息、不等待、不改线程状态；执行器提示词与环境与第一期完全一致。
- **生产状态**：[PENDING] 生产 `:8080` 仍运行旧代码，未在任务内重启；新工具与门逻辑需在任务外重启后上线。
- **输入口径**：用户指定的计划文件 `~/workspace/goals/multi-agent-workbench-on-home-pc/files/agent-hud-schedule/agent-hud-schedule.md` 在本机不存在（已搜索 `C:\`、`D:\`）；本期按用户任务中的逐项要求与 `D:\Claude\muse-hud-requirements.md` §4.4 实施，并已在该需求中确认“聊天里问、不弹审批卡片、默认关闭”。

### L.2 关键操作清单（代码与文档同源）

清单定义在 `src/approvals.js` 的 `APPROVAL_CATEGORIES`，完整边界见 `docs/AGENT_HUD_APPROVAL.md`：

| 类别 | 需要审批（核心） | 不需要审批（边界示例） |
|---|---|---|
| `merge` 合并代码 | `git merge` / `rebase` / `cherry-pick`；`git push`（含 force / tags）；会产生 merge/rebase 的 `git pull`；`gh pr merge` | `git fetch`、`git pull --ff-only`、`status/diff/log`、`add` / `commit`、建/切分支、`stash push/pop`、已 push 后开 PR、单提交 `revert` |
| `delete` 删文件 | `rm` / `del` / `Remove-Item` 等；`git rm`、`git clean -fd`、`git reset --hard`、`checkout --` / `restore`；`stash drop/clear`、删分支/标签、`push --delete`；整文件截断/覆盖；`DROP/TRUNCATE`、无 WHERE 的 `DELETE` | `node_modules/`、`dist/`、`build/`、`out/`、`coverage/`、`.cache/`、`tmp/`、`temp/`、系统临时目录；当前任务自建的临时文件；编辑器正常修改；`stash push/pop`、带 WHERE 的普通行删除 |
| `dependencies` 装依赖 | `npm install <pkg>` / uninstall / update / audit fix；pnpm/yarn/bun/pip/poetry/uv/cargo/go/dotnet/composer/gem/winget/choco/scoop 的安装/移除/升级；修改依赖声明或 lockfile | `npm ci` 与 `--frozen-lockfile` 安装；`npm test`、`npm run <script>`、`npx`；`npm ls` / `outdated` / `pip list`；读取 manifest；改 `package.json` 非依赖字段 |

> 边界有争议时按更严格的一侧处理：不确定是否属于关键操作，就问。

### L.3 提问与回复流程

- **工具**：新增 `request_approval`（agent 用）、`respond_approval`（用户用）、`list_approvals`（审计/查询）；工具总数从 10 个变为 13 个。
- **提问**：`request_approval` 通过第一期 `messages` 表写入一条 `from=agent, to=user, status=stored` 的消息，`reply_to=null`；`summary` 以 `[Agent HUD · 来自 <agent> · <task> <message-id>] 关键操作需要你的批准` 开头，正文含类别、想做什么、命令、涉及文件、为什么、三选一说明；完整文件清单同时写入 `files` 字段，`question` 字段独立保存三选一说明。
- **等待**：线程置为 `WAITING_USER`；`task_status` / `list_messages` / `list_approvals` 均可见 `waiting_for_user: true` 与 pending 审批；`request_approval` 阻塞轮询，默认 10 分钟超时（`APPROVAL_TIMEOUT_MS`）。
- **回复**：`respond_approval(decision=once|session|deny)`，或用户在聊天里用 `send_message` 回复审批消息（`reply_to` 指向提问）。引擎解析中文/英文关键字与 `{"decision":...}` JSON。
- **结果**：`once` → `allowed:true, decision:"once"`，只覆盖本次；`session` → `allowed:true, decision:"session"`，同时写入 `approval_grants`，该 `thread_id + category` 后续不再问；`deny` → `allowed:false, stop:true`；超时 → `allowed:false, decision:"timeout", stop:true`。用户回复按第一期规则把线程恢复 `ACTIVE` 并重置 `exchange_count`。
- **一致性**：同一线程同时只允许一个 pending 审批；条件更新保证一个审批只被解析一次；任务取消/结束或引擎重启时 pending 审批标记 `abandoned` 并释放线程；无法识别的聊天回复不猜测，线程继续保持 `WAITING_USER`，可用 `respond_approval` 显式回答。
- **提示词**：门开时在 claude 任务提示词前注入审批契约（工具名、三类清单、允许/拒绝后的行为）；dsh 没有 MCP 客户端，提示词明确 `request_approval` 不可用，并要求不要执行三类关键操作。门关时不注入任何内容。

### L.4 与第一期协议衔接

- 审批提问和用户回复都是 `messages` 行，沿用 `reply_to` 线程；`list_messages` 可直接看到问答链。
- 发给 `user` 的审批消息在 `WAITING_USER` 下仍为 `stored`，第一期 B1 不变；审批提问是 agent→user，不占 10 条交换上限；用户回复按第一期语义重置计数。上限 10、第 10 条 `held`、第 11 条拒绝均未改动。
- 未修改 `messages` 表结构；新增 `approvals`、`approval_grants` 两张表；`store.js` 新增对应查询/条件更新方法。`send_message` 工具 schema 未新增字段；`message_id` 仅作为审批服务的内部参数，agent 不可设置。
- `agent_info` 新增 `approval_gate`（enabled/categories/options/timeout/question_format/enforcement）；`task_status` 新增 `approval_gate` 与 `approval`（pending/last）。

### L.5 配置与运行

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGENT_APPROVAL_GATE` | `0` | `1/true/on/yes` 打开聊天审批门 |
| `APPROVAL_TIMEOUT_MS` | `600000` | 审批超时；超时按拒绝处理 |

- 门开时 claude 执行器设置 `MCP_TOOL_TIMEOUT = max(120000, APPROVAL_TIMEOUT_MS + 60000)`，降低客户端先超时的风险；该变量是否被具体 Claude Code 版本识别已如实写入限制。
- `workbench.env.example` 与 `README.md` 已补配置说明、13 个工具列表与审批门小节；新增 `docs/AGENT_HUD_APPROVAL.md` 作为完整规格。

### L.6 验证证据（隔离实例，未调用 agent LLM）

- **审批门回归**：`scripts/verify-approval-gate.mjs`，结果 `data/approval-verify-20261114054507/verify-result.json`，`ok: true`，`errors: []`。
  - 门 OFF（`127.0.0.1:18101`）：`request_approval` 6 ms 返回 `allowed:true, decision:"disabled", asked:false`；线程无消息、`ACTIVE`、`waiting_for_user:false`；`respond_approval` 返回 gate disabled。
  - 门 ON（`127.0.0.1:18102`，`APPROVAL_TIMEOUT_MS=5000`）：
    - `once`：提问消息 `from=claude, to=user, status=stored`，卡片前缀与文件/问题字段符合格式；线程 `WAITING_USER`、`waiting_for_user:true`、`exchange_count:0`；`respond_approval(once)` 后阻塞调用返回 `allowed:true, decision:"once"`，线程恢复 `ACTIVE`，用户回复 `reply_to` 指向提问。
    - `deny`：`allowed:false, stop:true`；deny 不产生 session 授权，同类别再次请求仍会提问。
    - `session`：同线程同类别下一次请求 3 ms 内直接 `allowed:true, asked:false, decision:"session"`，`grant_source` 指向创建授权的审批；不同类别仍提问。
    - 聊天自由回复「这个会话内允许」被解析为 session；歧义回复「晚点再说」保持 pending 与 `WAITING_USER`，随后 `respond_approval(deny)` 可显式解析且不重复写回复。
    - 超时 5,138 ms 返回 `allowed:false, decision:"timeout", stop:true`，线程释放 `ACTIVE`，审批记录 `timed_out`。
    - 审批问答后 agent→agent 消息的 `exchange_count` 从 1 开始，10 条上限语义未变。
    - 引擎重启后 session 授权仍生效；pending 审批标记 `abandoned`，线程恢复 `ACTIVE`。
- **第一期回归**：`scripts/verify-agent-messages.mjs`，`VERIFY_SKIP_AGENTS=1`，两次均 `ok: true`：
  - 门 OFF：端口 18105，结果 `data/agent-hud-verify-20261114054525/verify-result.json`。
  - 门 ON：端口 18106，`AGENT_APPROVAL_GATE=1`，结果 `data/agent-hud-verify-20261114054528/verify-result.json`。
  - 覆盖结论往返、`reply_to` 唯一回复、10 条上限、第 10 条 `held`、第 11 条拒绝、`WAITING_USER`、user 报告默认 `deliver` 下 `stored`（B1）、summary 500 token 截断、重启前后 13/13 条持久化。
- **额度**：本次未调用 claude/dsh LLM，未消耗 agent 额度；额度消耗无法直接观测，不记录虚构百分比。

### L.7 已知限制

- **不是沙箱**：引擎无法检查执行器进程内部执行的命令；审批是“agent 遵守提示词与工具结果”的闸门。强制拦截需要 Claude Code 的 permission-prompt-tool/hook 与 dsh 适配，本期未做。
- **dsh 不能发起审批**：dsh headless 无 MCP 客户端；门开时只要求它不要执行三类操作，无法调用 `request_approval`。
- **阻塞式调用依赖客户端超时**：已尽力提高 `MCP_TOOL_TIMEOUT`；若客户端不识别或另有更短超时，用户回答过晚可能先在客户端侧失败。
- **卡片受 500 token summary 上限**：完整文件清单在 `files`，三选一说明在 `question`。
- **无 GUI**：设置页开关与结论卡片界面属第五期。
- **生产未重启**：`:8080` 仍运行旧代码；新工具与门逻辑待任务外重启后上线。

### L.8 提交与范围

- 代码提交 `e7b05f4`（12 个文件，1902 insertions / 10 deletions）；推送使用单条 `git -c http.sslBackend=openssl -c http.proxy=http://127.0.0.1:7897 push`，未改全局 git 配置，命令、文档与日志中无 token。
- 未做 GUI、侧栏、纸飞机、结论卡片界面、设置页、审批卡片/弹窗、签名；未改 `docs/AGENT_HUD_PHASE1_REVIEW.md`；未碰 `spike/`；未删除文件；未改 `src/messages.js` 的 10 条上限与 B1 逻辑。
- `docs/AGENT_HUD_SPEC.md` 与 `spike/` 保持未跟踪，未提交。

---

## M 容器化改造与 Cloady 部署准备（2026-11-14）

> 本节为追加记录，不改写上文历史。只做容器化改造与本地验证；本次**没有部署到 Cloady**，也未改动 GUI、`spike/`、签名与审批。

### M.1 结论与状态

- **代码状态**：[DONE] 引擎可通过 `MCP_BIND` 监听 `0.0.0.0`，Claude/dsh 凭据可全部从环境变量或挂载文件提供；新增 `Dockerfile`、`.dockerignore`、`docker-entrypoint.sh` 与 `docs/CLOADY_DEPLOY.md`。
- **Docker 验证**：[BLOCKED] 本机没有 Docker / WSL / podman（`docker`、`podman` 均 command not found；`wsl --status` 提示未安装 Linux 发行版）。因此镜像**未构建、未运行**，需在装有 Docker 的机器上验证。
- **真实小任务**：未执行。无 Docker，未使用本机网关凭据跑真实 claude/dsh 任务；本次未调用 agent LLM，额度消耗无法直接观测。
- **生产 `:8080`**：未重启、未改动；隔离实例使用 18127/18128，结束后端口已释放。
- **分支**：`gui/v0.1`；提交 hash 以 `git log -1` 与任务汇报为准。

### M.2 Linux 可行性（实测/证据边界）

| 项目 | 结论 | 依据与边界 |
|---|---|---|
| Claude Code CLI | Linux 可用（官方 npm 安装）。2.1.325 声明 Linux x64/arm64 的 glibc 与 musl 可选二进制；`install.cjs` 把对应原生二进制放到 `bin/claude.exe`（Linux 上是 ELF）。`engines.node >=22`。 | npm registry 元数据 + 本机安装目录 `install.cjs` 检查；用 npm `--os=linux --cpu=x64 --libc=glibc --package-lock-only` 复核 Linux 可选包进入依赖图。**未在 Linux 上执行** `claude --version`（本机无 Linux 运行时）。 |
| dsh Linux 版 | 有 Linux 安装路径：npm 包无 `os`/`cpu` 限制；GitHub Releases 只有 npm 标签、无平台二进制资产；原生可选依赖有 Linux glibc 版本（`node-addon-require-builtin-linux-x64-gnu`、`@koromix/koffi-linux-x64`、`@img/sharp-linux-x64`）。 | npm registry + GitHub Release 元数据 + 本机依赖树检查。**未在 Linux 上执行** `dsh --version` 或 headless 任务；完整 dsh 依赖图的 `npm --package-lock-only` 解析在 240 s 内无输出而超时，不能作为执行证据。 |
| node-pty | 发布包只有 darwin/win32 预编译；Linux 走 `node-gyp rebuild`。 | 本机安装目录 `prebuilds/` 仅 4 个平台目录。Dockerfile 构建阶段装 `python3 make g++`，并使用 Node 镜像自带 headers。 |
| 版本 | dsh `latest` 0.2.2-rc.1 要求 Node >=24.9.0；镜像按用户要求用 Node 22，因此固定 dsh **0.1.0-rc.6**（本机 Windows 上已在 Node 22.20.0 实测可运行）。 | npm `engines` + RESUME §K。迁移到 dsh 0.2.x 需 Node 24+ 底图。 |

### M.3 代码改动

| 文件 | 改动 |
|---|---|
| `src/config.js` | `MCP_BIND` 环境变量（默认仍 `127.0.0.1`）；`0.0.0.0`/`::` 时内部 MCP URL 用 `127.0.0.1`；Claude gateway env 支持 `WORKBENCH_CLAUDE_ENV_JSON`（内联 JSON，覆盖文件）与 `WORKBENCH_CLAUDE_SETTINGS`（挂载文件路径），默认仍读 `~/.claude/settings.json`；内联 JSON 解析后从 `process.env` 删除，避免执行器继承原始密钥；JSON 解析错误不再回显输入；npm 全局前缀解析新增 POSIX `<prefix>/lib/node_modules` 布局，Windows 顺序不变；仍每次任务启动惰性解析，无快照。 |
| `Dockerfile` | Node 22 两阶段：构建阶段装 claude 2.1.325 + dsh 0.1.0-rc.6（`INSTALL_DSH=0` 可只装 claude），运行阶段装 git/CA，拷全局 node_modules，`npm ci --omit=dev`，非 root `node` 用户，`MCP_BIND=0.0.0.0`，`EXPOSE 8080`，healthcheck，entrypoint。`NPM_REGISTRY` 可覆盖（默认 npmjs；lockfile 里的 npmmirror host 会被替换）。 |
| `.dockerignore` | 排除 `.git`、node_modules、data/logs、GUI、spike、design/assets、docs、scripts、env 与数据库文件。 |
| `docker-entrypoint.sh` | 校验 `MCP_BEARER_TOKEN`；从 `DSH_CREDENTIALS_YAML` 生成 `~/.dsh/.credentials-headless.yaml`（Linux 上 chmod 600）、从 `DSH_HEADLESS_PATCH_YAML` 生成 headless profile patch；随后 `exec` 服务进程。dsh 的 profile 初始化只补缺失文件，已存在的 patch 不会被覆盖。 |
| `docs/CLOADY_DEPLOY.md` | 变量清单、Docker 构建/运行、Cloady CLI 方向与面板步骤、已知限制。 |
| `README.md` / `workbench.env.example` | 增加容器入口说明与占位变量；本地默认行为不变。 |
| `.gitattributes` | `docker-entrypoint.sh` / `Dockerfile` 强制 LF，避免 Windows 检出后 shebang 失效。 |

### M.4 本地验证

- `node --check src/config.js`、`node --check src/server.js`、`sh -n docker-entrypoint.sh` 通过。
- 默认 `config.bind=127.0.0.1`、`mcpUrl=http://127.0.0.1:8080/mcp`；`MCP_BIND=0.0.0.0` 时 `bind=0.0.0.0`、内部 URL 仍为 loopback。
- `WORKBENCH_CLAUDE_ENV_JSON` 生效且覆盖 `WORKBENCH_CLAUDE_SETTINGS`；解析后原始 JSON 环境变量已从 `process.env` 删除；非法 JSON 以非零退出，输出不含输入片段（用哑值验证无回显）。
- 缺失/过短 `MCP_BEARER_TOKEN` 仍拒绝启动（exit 1）。
- 隔离引擎 `127.0.0.1:18127`/`18128`，`MCP_BIND=0.0.0.0`、独立 `MCP_DATA_DIR`/`MCP_LOG_DIR`、48 字符哑 token：
  - `/health` 200；无 token `/mcp` 401；带 Bearer 的 `initialize` 200（`serverInfo.name=agent-workbench`）；`tools/list` 13 个工具；启动日志显示监听 `http://0.0.0.0:<port>/mcp`；结束后端口关闭。
  - 说明：不带 `Accept: application/json, text/event-stream` 时 Streamable HTTP 返回 406，带正确头即 200；不是引擎故障。
- `scripts/verify-command-resolution.mjs` → `ok: true`，Windows 解析顺序与惰性行为未变。
- entrypoint 用哑值验证：生成 credentials/patch 文件，子进程内 `DSH_CREDENTIALS_YAML` 已 unset；缺 token 时 exit 1。Git Bash 在 Windows 上 `stat` 显示 644（Windows 不映射 POSIX mode），脚本对 Linux 显式 `chmod 600`，需在 Linux 上复核。
- **未构建镜像、未跑真实任务**：本机无 Docker/WSL/podman。

### M.5 明确未做

- 未部署到 Cloady（需要用户登录，另行安排）；未登录、未创建应用、未推送镜像。
- 未改 GUI、`spike/`、签名、审批；未改 `docs/AGENT_HUD_PHASE1_REVIEW.md`；未删除文件。
- 未在任何文件、命令或日志中写入真实凭据；文档与示例只含占位。
- 未验证 dsh 在 Linux 上的实际执行；未验证 Docker 构建与 `node-pty` 编译。
- 未把 dsh 完整依赖图解析成功作为证据（该检查超时）；Linux 结论基于 registry 元数据与本机依赖树检查。
- 额度消耗无法直接观测；本次未调用 claude/dsh LLM。

---

## N Agent HUD 第二期评审必须修项 M1 修正（2026-11-14）

> 本节为追加记录，不改写上文历史。只修 `docs/AGENT_HUD_PHASE2_REVIEW.md` 的必须修项 M1；评审 N6 与 M1 同处，随本次一并解决。N1–N5、N7–N8 按用户要求本次不动（与第一期 N1–N8 暂缓处理一致）。

### N.1 范围与状态

- **范围**：只改 `src/approvals.js` 与 `scripts/verify-approval-gate.mjs`；未改 `docs/AGENT_HUD_PHASE2_REVIEW.md`、`docs/AGENT_HUD_PHASE1_REVIEW.md`、GUI、`spike/`、签名。
- **代码状态**：[DONE] 门关短路已移到 `request()` 最前；隔离实例回归通过。
- **生产 `:8080`**：未重启、未写入；生产仍运行旧代码。
- **分支**：`gui/v0.1`；提交 hash 以 `git log -1` 与任务汇报为准。

### N.2 代码修正

- **M1**：`src/approvals.js` 的 `request()` 现在第一步计算 `taskId` / `threadId`（`getThreadId` 只读），第二步即检查 `agentApprovalGate`。门关时立即返回 `allowed:true, decision:"disabled", asked:false, stop:false, gate_enabled:false`，不执行 agent/category/action/files/command 校验，不调用 `ensureThread`，不写消息、不等待、不改线程状态；缺 `files`/`command` 与 `delete + files:[]` 的 schema 合法调用不再抛错。
- **N6**：门关路径不再调用 `ensureThread`，没有 `task_threads` 行的任务不会再被新建 `threads` 行；`thread_id` 仅来自只读的 `getThreadId`（无链接时按既有规则回退为 task_id）。
- **门开路径**：所有原有校验、`ensureThread`、并发 pending 检查、session 授权、卡片写入与阻塞等待逻辑保持原顺序，行为不变。

### N.3 验证证据（隔离实例，未调用 agent LLM）

- **审批门回归**：`VERIFY_APPROVAL_OFF_PORT=18301 VERIFY_APPROVAL_ON_PORT=18302 VERIFY_APPROVAL_TIMEOUT_MS=4000 node scripts/verify-approval-gate.mjs` → `ok:true`、`errors:[]`；结果 `data/approval-verify-20261114063742/verify-result.json`。
  - 门 OFF：正常调用 7 ms 返回 disabled；`respond_approval` 仍报 gate disabled。
  - 门 OFF edge probe（新增，任务无 `task_threads` 行）：缺 `files`/`command` 与 `delete + files:[]` 均在 13 ms 内返回 `allowed:true, decision:"disabled", asked:false`，不抛错、消息 0 条、`threads` 行数为 0（M1 + N6 同时覆盖）。
  - 门 ON：`once` / `deny` / `session`（含不同类别仍问）/ 聊天自由回复 / 歧义回复 / 超时（4,061 ms）/ 审批后 10 条上限计数 / 重启后 session 授权 / pending `abandoned` 恢复全部通过。
- **第一期回归**（`VERIFY_SKIP_AGENTS=1`）两次均 `ok:true`：
  - 门 OFF，端口 18305：`data/agent-hud-verify-20261114063755/verify-result.json`。
  - 门 ON，端口 18306：`data/agent-hud-verify-20261114063759/verify-result.json`。
  - 覆盖 `reply_to` 链、10 条上限、第 10 条 `held`、第 11 条拒绝、`WAITING_USER`、B1 user 报告 `stored`、500 token 截断、重启前后 13/13 条。
- 测试实例均已关闭；18301/18302/18305/18306 无 LISTEN（仅客户端 TIME_WAIT）。额度消耗无法直接观测；本次未调用 claude/dsh LLM。

### N.4 明确未做

- 评审 N1–N5、N7–N8 未处理；未改 `docs/AGENT_HUD_PHASE2_REVIEW.md`、`docs/AGENT_HUD_PHASE1_REVIEW.md`、`docs/AGENT_HUD_APPROVAL.md`。
- 未做真实 claude↔用户审批往返；未重启生产 `:8080`；未改 GUI、`spike/`、签名；未删除文件。

---

## O Agent HUD 第三期：左侧胶囊侧栏 + 纸飞机动画（2026-11-14）

> 本节为追加记录，不改写上文历史。本期只改 GUI（`gui/`）；未改引擎消息与审批逻辑（第一、二期已上线），未碰 `spike/`、签名与两份评审文件，未删除文件。

### O.1 范围与状态

- **代码状态**：[DONE] GUI 已构建并在生产引擎 `127.0.0.1:8080` 上完成真实数据验证。
- **分支**：`gui/v0.1`；提交与推送见 O.6，hash 以 `git log -1` 与任务汇报为准。
- **视觉依据**：`docs/DESIGN_SYSTEM.md`、`docs/BRAND_GUIDELINES.md`；并在品牌规范 §6 追加“常驻 HUD 浮层例外”，明确墨色胶囊、环形进度与纸飞机的允许边界，仍禁止发光、渐变、玻璃拟态、emoji 与仅靠颜色表达。
- **数据原则**：只用真实引擎数据（`agent_info` / `task_list` / `list_messages`）；缺数据时显示“—/暂无”，不生成假状态。

### O.2 改动文件

| 文件 | 类型 | 内容 |
|---|---|---|
| `gui/src/components/AgentHud.tsx` | 新增 | 墨色胶囊、三个槽位、状态环、状态角标、未读/排队角标、悬停详情卡、点击跳转 |
| `gui/src/components/PaperPlaneLayer.tsx` | 新增 | Canvas 纸飞机：二次贝塞尔弧线、虚线尾迹、机头朝切线、最多 3 架、180ms 间隔排队、落地环闪、reduced-motion 降级 |
| `gui/src/lib/hud.ts` | 新增 | 真实数据聚合与四态推导、未读计数、新消息转纸飞机事件、共享 HUD 配置 store |
| `gui/src/styles/hud.css` | 新增 | HUD/环/角标/悬停卡/Canvas 样式与 reduced-motion 规则 |
| `gui/src/components/AppFrame.tsx`、`gui/src/styles/brand.css`、`gui/src/main.tsx` | 修改 | 布局加入 72px HUD 列并挂载 HUD/动画层 |
| `gui/src/types.ts`、`gui/src/lib/engine.ts` | 修改 | 消息列表/消息类型/HUD 配置类型 |
| `gui/electron/engine.ts`、`gui/electron/main.ts`、`gui/electron/preload.ts` | 修改 | 新增 `engine:message-list`、`hud:get-config`、`hud:set-config`；配置持久化到 `userData/hud.json` |
| `docs/BRAND_GUIDELINES.md` | 修改 | §6.1 HUD 浮层例外 |
| `docs/hud-phase3/**` | 新增 | 8 张真实截图 + 证据说明 README |
| `RESUME.md`、`DAILY_LOG.md` | 追加 | 本记录 |

### O.3 侧栏实现

- **槽位**：Muse（`Cloud`）、claude（`Sparkles`）、dsh（`Terminal`）；身份只用图形形状区分，颜色只表示状态。
- **四态推导（全部真实数据）**：
  - `出错`：引擎离线、执行器 `available=false`、存在 `BLOCKED/STALE` 活跃任务，或该执行器最近一条任务在 15 分钟内 `FAILED`；
  - `等你输入`：存在 `WAITING` 活跃任务；
  - `干活中`：存在 `PENDING/STARTING/WORKING` 活跃任务；
  - `空闲`：以上都不成立。
  - Muse 无直接 API：按“存在 `WAITING_USER` 线程 → 等你输入；有活跃任务 → 干活中；否则空闲”间接推导，悬停卡文字明确说明。
- **进度环**：2px；工作中为信号橙不定式弧（1.4s 旋转）、等你输入为琥珀弧、出错为错误色满环、空闲只留灰底环；同时用角标图形（Hourglass / TriangleAlert）和悬停卡文字“空闲/干活中/等你输入/出错”三重编码。
- **悬停详情**：名称、状态、当前任务或最近任务、模型、活跃任务数、本轮用时、未读数、排队数、单击提示；焦点可见时同样显示。
- **未读**：按 `list_messages` 的新消息计数；发给该 agent 的消息计到该槽位，发给 `user` 的消息计到 Muse；点击槽位清零。
- **跳转**：点击 claude/dsh 跳到其活跃或最近任务详情；Muse 跳到任务列表。
- **排队**：纸飞机排队期间，发送方槽位左下角显示 `Mail` 角标。

### O.4 纸飞机实现

- Canvas 覆盖层 `pointer-events: none`，固定全窗口；只在有飞行或尾迹时执行 `requestAnimationFrame`。
- 轨迹为二次贝塞尔，控制点取中点沿垂直方向向窗口内侧偏移 25% 距离；机头取轨迹切线角；尾迹为 4/6 虚线、`#8A8F98`、透明度 0.45，落地后 400ms 淡出。
- 同时最多 3 架，超出排队；相邻起飞间隔 180ms；落地目标环闪一次（400ms 描边淡出，不发光）。
- `prefers-reduced-motion: reduce` 或配置关闭时不飞行，只保留状态变化/环闪。
- 配置：`%APPDATA%\agent-workbench\hud.json` 的 `paperPlanes`，默认 `true`；主进程 IPC 读写，第五期设置页直接暴露。

### O.5 验证证据（真实数据，非模拟）

- `npm run typecheck`、`npm run build` 通过。
- 构建后的 Electron 连接生产引擎 `127.0.0.1:8080`；用 CDP 驱动悬停与截图。截图与说明：`docs/hud-phase3/README.md`。
  - 空闲：`02-state-idle.png`；干活中：`03-state-working.png`；等你输入：`04-state-waiting.png`；出错：`05-state-error.png`。
  - 未读/排队/纸飞机：`06-planes-outbound.png`（dsh 未读 20、Mail 排队角标、纸飞机+尾迹）、`07-planes-return.png`（claude 未读 5、反向飞行、落地环闪）。
  - 跳转：`08-click-jump.png`，点击 dsh 后到 `#/tasks/bc86976f-8ce1-4f47-ad77-f767bd95cb00`，未读清零。
- 真实数据来源：任务 `a5d3198f…`（WORKING）、`bc86976f…`（dsh，1000ms 超时 FAILED，tokens 0/0）、两个 10 条消息的 `WAITING_USER` 线程、5 条 dsh→claude 消息；消息 ID 见 `docs/hud-phase3/README.md`。
- 配置 IPC 实测：`true → false → true`，`hud.json` 落盘为 `{"paperPlanes": true}`。
- 额度：本期实现与截图未调用 claude/dsh LLM；用于制造“出错”状态的 dsh 任务是 1000ms 超时，引擎记录 tokens 0/0。dsh 独立评审另计；额度无法直接观测，不记录虚构百分比。

### O.6 提交与推送

- 分支 `gui/v0.1`；提交内容为上述 GUI 源码、品牌文档、截图与两份追加文档。
- 推送使用单条 `git -c http.sslBackend=openssl -c http.proxy=http://127.0.0.1:7897 push`；未改全局 git 配置；命令、文档与日志中无 token。
- 提交 hash 与远程 HEAD 以 `git log -1`、`git ls-remote` 及任务汇报为准。

### O.7 已知限制与明确未做

- `list_messages` 按 `created_at ASC` 返回前 N 条；GUI 取 500 条并保留最后 300 条，历史超过 500 条后新消息可能不在窗口内。本期不改引擎消息逻辑。
- 未读状态只在渲染进程内保存，重载/重启后从当前消息重建基线。
- 验证用真实消息保留在生产 SQLite 中；未删除数据。
- 未改 `src/`、`spike/`、签名、`docs/AGENT_HUD_PHASE1_REVIEW.md`、`docs/AGENT_HUD_PHASE2_REVIEW.md`；未删除文件。

---

## P Agent HUD 第三期补充：品牌身份图标、居中修正与评审必须修项（2026-11-14）

> 本节为追加记录，不改写上文历史。GUI 侧新增/修改；引擎消息与审批逻辑仍未被修改（`src/` 无改动），未碰 `spike/`、签名与 `docs/AGENT_HUD_PHASE1_REVIEW.md`、`docs/AGENT_HUD_PHASE2_REVIEW.md`，未删除文件。

### P.1 品牌身份图标（用户 2026-11-14 补充要求）

- 用户提供的三张临时链接图片已下载到 `gui/src/assets/sidebar/source/`：Muse 波浪 M、Claude 星形、dsh 鲸鱼；原件入库，不依赖临时链接长期有效。
- 实际显示的是 `gui/src/assets/sidebar/{muse,claude,dsh}-mark.png`：仅提取源图中央的中性白色标志，去掉源图自带的彩色进度弧、角标、彩色徽章与深色底板；背景透明，紧贴外接框裁剪；为使画布为正方形，Muse/dsh 上下保留透明边（约 20px / 14px），Claude 约 1–2px。处理说明见 `gui/src/assets/sidebar/README.md`。
- 源图的弧线与角标**没有**在 UI 中重复绘制；状态仍由侧栏自己的 2px 环、状态角标（Play / Hourglass / TriangleAlert / Circle）与悬停卡文字表达；身份只由图形形状区分。

### P.2 居中修正

- 原胶囊宽 `56px`、padding `8px`，内容盒仅 `40px`，而槽位是 `44px`，槽位会溢出并造成视觉偏心。现胶囊宽改为 `60px = 44px 槽位 + 2 × 8px padding`。
- `.hud` 使用 `align-items: center`；槽位 `flex: none`；按钮 `display: grid; place-items: center`；图标为 `24×24` 盒子 + `object-fit: contain; object-position: center`，没有目测偏移或 magic number。
- CDP 实测三个槽位图标中心相对按钮中心 `dx = 0, dy = 0`，槽位距胶囊左边 `8px`，胶囊宽 `60px`。
- 证据：`docs/hud-phase3/09-identity-icons-light.png`（浅色，含 Muse 悬停卡）、`docs/hud-phase3/10-identity-icons-dark.png`（深色；深色下胶囊提升到 `--surface` 并加强描边）。深色例外已补入 `docs/BRAND_GUIDELINES.md` §6.1。

### P.3 第三期独立评审必须修项修正

- 评审报告：`docs/AGENT_HUD_PHASE3_REVIEW.md`（dsh 任务 `e8e6a880-02b0-4637-8e53-16d98393c781`，结论 CONDITIONAL PASS，3 个必须修）。
- **M1 已修**：`list_messages` 按 `created_at ASC` 返回最旧 500 条；超过 500 条后未读与纸飞机**确定性停止更新且重启不能恢复**。现在 `useHudData` 检测饱和并在 Muse 悬停卡显示警告，`ConversationPanel` 在会话消息达到 500 条时显示饱和提示；`docs/hud-phase3/README.md` 等措辞已改为“确定性降级”。根治仍需引擎侧 `since`/倒序参数，本期不改引擎消息逻辑。
- **M2 已修**：引擎 `starting` / 尚未拿到状态时显示“连接中”，`agent_info` 读取失败显示“状态未知”，只有引擎真实离线、`agent_info` 成功返回且执行器 `available:false`、或存在 `BLOCKED/STALE`/15 分钟内 `FAILED` 时才显示红色“出错”。
- **M3 更正**：`RESUME.md` O.2 与 `DAILY_LOG.md` 第三期区块曾把 `gui/src/lib/engine.ts` 列为第三期修改，但提交 `b3b10f6` 实际**没有**该文件；该文件是在后续第四期（`useTaskMessages`、审批 IPC 包装）中才修改的。以本节为准，不回改历史区块。
- 同时处理非阻塞项：N4（0ms timer 纳入卸载清理）、N5（悬停卡 `aria-describedby`）、N6（working/idle 增加状态角标）、N7（深色主题胶囊与截图）、N11（配置写入失败不产生未处理拒绝）、N13（reduced-motion 保留无位移淡出）；N1/N2/N3/N8/N9/N10/N12 已在文档如实记录，未做数据层重构。

### P.4 第四期会话流与第五期设置/审批界面（同工作树，已落地）

- **第四期**：`TaskDetailPage` 改为左侧结论卡片流 + 右侧原始日志；卡片来源限定为 `task_status`、`task_logs` 的 system/warn 行与 `list_messages`，包含派发、执行器启动命令、超时/退出、文件改动、agent 消息（文件、问题、`reply_to`、`WAITING_USER`）、完成/失败/取消与运行中；顶部上下文占用条使用设置页可配置的参考上限（默认 128k，≥80% 警告、≥95% 错误）。证据：`docs/hud-phase4/`。
- **第五期**：设置页新增「Agent HUD」分区，暴露纸飞机开关与上下文参考上限（写入 `userData/hud.json`，立即生效）；引擎协作参数（互发消息、来回上限、摘要上限、自动投递、审批门）只读展示，并明确“修改需重启引擎”。任务详情页在 `approval.pending` 非空时显示三选一审批卡片，调用新增的 `engine:respond-approval` IPC（对既有 `respond_approval` 工具的显式包装；会写入审批决定，不是只读操作）。证据：`docs/hud-phase5/`。
- 未修改引擎消息/审批逻辑；新增 IPC 只是对既有 `list_messages`（只读）与 `respond_approval`（显式用户决定）工具的包装。审批卡片已在隔离引擎 `127.0.0.1:18110` 上完成真实 pending E2E（`AGENT_APPROVAL_GATE=1`、占位任务、真实 `request_approval`/`respond_approval`、未调用 LLM），截图 `docs/hud-phase5/02-approval-pending.png` / `03-approval-allowed.png`，结果 `data/approval-ui-verify/request-result.json`（`allowed:true, decision:"once"`）；生产环境审批门仍默认关闭。

### P.5 验证

- `cd gui && npm run typecheck`、`npm run build` 通过。
- 图标与居中：CDP 几何实测 `dx=dy=0`（三个槽位）；浅色/深色截图见 P.2。
- 第四期：生产任务 `bc86976f…`（FAILED，timeout 1000ms）与 `a78cd852…`（COMPLETED，结果摘要、10 条消息/`WAITING_USER`）的真实卡片与日志截图；带文件与问题的真实消息卡片截图。
- 第五期：设置页真实生产数据截图；审批门关闭、协作参数只读展示。
- 额度：本次图标/居中与第四期截图未调用 claude/dsh LLM；dsh 评审任务 `e8e6a880…` 执行约 436 秒，`task_status` 的 tokens 记录为 0/0（dsh 未上报 token），实际额度消耗无法直接观测，不记录虚构百分比。

### P.6 提交与推送

- 分支 `gui/v0.1`；提交包含品牌图标资产与提取图、HUD 居中/评审修正、第四期会话流、第五期设置/审批界面、证据截图与本节记录。
- 推送使用单条 `git -c http.sslBackend=openssl -c http.proxy=http://127.0.0.1:7897 push`；未改全局 git 配置；命令、文档与日志中无 token。
- 提交 hash 与远程 HEAD 以 `git log -1`、`git ls-remote` 及任务汇报为准。

---

## Q Agent HUD 第四/五期独立评审必须修项修正与审批 E2E（2026-11-14）

> 本节为追加记录，不改写上文历史。补充 P 节的验证边界与评审修正；引擎消息/审批逻辑仍未修改（`src/` 无改动），未碰 `spike/`、签名、`docs/AGENT_HUD_PHASE1_REVIEW.md`、`docs/AGENT_HUD_PHASE2_REVIEW.md`，未删除文件。

### Q.1 范围与状态

- 评审报告：`docs/AGENT_HUD_PHASE4_REVIEW.md`，对象 `90296c9`，结论 **CONDITIONAL PASS**，5 个必须修（M1–M5）与 16 个非阻塞项。
- 第四/五期 WIP 由同一工作区的并行会话合并提交为 `90296c9`；本节记录本会话完成的评审修正、审批卡片隔离引擎 E2E 与最终证据。
- **代码状态**：[DONE] `cd gui && npm run typecheck` 与 `npm run build` 均通过；最终提交待推送。

### Q.2 必须修项修正

| 编号 | 修正 |
|---|---|
| M1 | 统一把 `engine:respond-approval` 描述为“显式用户操作包装：写入用户回复并终结 pending 审批，**不是只读**”；`ConversationPanel` 来源行改为“引擎数据”；`RESUME.md` / `DAILY_LOG.md` / `docs/hud-phase5/README.md` 同步。 |
| M2 | `setPaperPlanes` / `setContextWindowTokens` 返回 `Promise<boolean>`；设置页按结果显示 success/error，写盘失败提示“写入 hud.json 失败，原配置保持不变”，不再谎报“已保存”。 |
| M3 | `docs/hud-phase5/01-settings-hud.png` 为浅色主题整窗，README 已改为“浅色主题整窗”；深色证据由 `02`/`03` 审批截图承担。 |
| M4 | `hud.css` 的 reduced-motion 规则给 `.hud-slot__flash` 加 `animation-duration: 400ms !important`，覆盖全局 `.01ms`；保留无位移的 opacity 落地提示。 |
| M5 | 三处图标说明改为“紧贴外接框裁剪；为使画布为正方形，Muse/dsh 上下保留约 20px / 14px 透明边，Claude 约 1–2px”。 |

### Q.3 非阻塞项处理

- 已修：N4（`useAgentInfo` 的 IPC reject 进入错误态并结束 loading）、N5（占用条标注“累计输入”，note 说明不是单轮上下文）、N6（timeout/exit/pid 正则锚定整行）、N7（设置页 `agent_info` 未返回时显示“读取中…”而不是“关闭”）、N8（品牌规范身份条目改为用户提供的白色标识）、N10（文档明确 `files_modified` 当前恒空）、N11（深色角标边框改用 `--hud-bg`）。
- 保留：N1/N2（共享轮询/精简消息投影）、N9（60px 与 1px 边框的口径）、N12（09/10 截图时间表）、N13（无自动化测试）、N14（`AGENT_HUD_SPEC.md` 未跟踪）、N15（终态任务消息轮询）、N16（还原按钮语义），在 README/评审报告中如实记录。

### Q.4 审批卡片端到端验证（隔离引擎）

- 隔离引擎 `127.0.0.1:18110`，`AGENT_APPROVAL_GATE=1`，独立 data/db/log；占位任务 `hud-approval-ui-0001` 直接写入隔离 SQLite，未调用 claude/dsh LLM。
- 真实 `request_approval`（`merge` / `git merge feature/agent-hud` / 2 个文件 / 理由）产生 pending；GUI 以 `WORKBENCH_GUI_ENGINE_PORT=18110` 连接，打开任务详情显示三选一卡片；点击“允许一次”返回 `allowed:true, decision:"once"`，卡片消失，消息流出现 user→claude 回复，线程恢复 `ACTIVE`。
- 证据：`docs/hud-phase5/02-approval-pending.png`、`03-approval-allowed.png`、`docs/hud-phase5/README.md`；真实 ID：审批 `a64267ff…`、问题消息 `e6c17d56…`、回复消息 `7acc0d0a…`；结果文件 `data/approval-ui-verify/request-result.json`（gitignored）。
- 生产 `:8080` 未触碰；测试结束后隔离引擎已停止，18110 释放。

### Q.5 其他证据

- `docs/hud-phase3/11-dark-sidebar.png`：深色主题 HUD 胶囊与边框。
- `docs/hud-phase3/12-saturation-warning.png`：500 条饱和警告；截图时临时把 `MESSAGE_LIMIT` 降到 20 触发分支，确认后恢复 500 并重建。
- `docs/hud-phase4/` 三张截图与 `docs/hud-phase5/01-settings-hud.png` 均为构建版 Electron + 真实生产数据。

### Q.6 提交与推送

- 分支 `gui/v0.1`；提交包含评审修正、审批 E2E 证据、截图与两份追加文档。
- 推送使用单条 `git -c http.sslBackend=openssl -c http.proxy=http://127.0.0.1:7897 push`；未改全局 git 配置；命令、文档与日志中无 token。
- 提交 hash 与远程 HEAD 以 `git log -1`、`git ls-remote` 及任务汇报为准。

### Q.7 已知限制

- 审批只验证 `once`；`session`/`deny` 走同一 IPC，引擎侧由第二期回归覆盖。
- 无自动化测试；M2 四分支、M1 饱和路径为代码审查 + 一次临时降阈值的 UI 验证。
- `list_messages` 500 条 ASC 窗口、未读不跨重启、`files_modified` 恒空、HUD ≤900px 隐藏等限制仍在。
- 额度无法直接观测；本期未调用 agent LLM（dsh 评审任务另计，`task_status` tokens 0/0）。

---

## R 第三期评审 M1–M3 复核与回归验证（2026-11-14）

> 本节为追加记录，不改写上文历史。复核对象为已提交的 `8c86178`（第三期评审 M1–M3 修正随第四/五期评审修正一并入库）；未改引擎消息/审批逻辑，未碰 `spike/`、签名、第一/二期评审文件，未删除文件。

### R.1 M1–M3 复核

- **M1**：`gui/src/lib/hud.ts` 在 `list_messages` 返回 500 条时置 `messagesSaturated`；`AgentHud.tsx` 在 Muse 悬停卡显示“消息窗口已满…重启 GUI 也不能恢复”；`ConversationPanel.tsx` 显示会话级饱和提示；`docs/hud-phase3/README.md` 已改为“确定性降级”。[PASS]
- **M2**：`hud.ts` 对 `engine == null` / `state === 'starting'` 显示“连接中”，对 `agent_info` 读取失败显示“状态未知”，只有真实离线 / `available:false` / `BLOCKED`·`STALE` / 15 分钟内 `FAILED` 才显示“出错”。[PASS]
- **M3**：`RESUME.md` P.3 与 `DAILY_LOG.md` 第三期区块追加更正：`b3b10f6` 未修改 `gui/src/lib/engine.ts`，该文件在第四期才因 `useTaskMessages` / 审批包装而修改；未回改历史区块。[PASS]
- `cd gui && npm run typecheck` 通过。

### R.2 回归结果（隔离实例，未调用 LLM）

| 回归 | 命令 | 结果 |
|---|---|---|
| 审批门 | `VERIFY_APPROVAL_OFF_PORT=18501 VERIFY_APPROVAL_ON_PORT=18502 VERIFY_APPROVAL_TIMEOUT_MS=4000 node scripts/verify-approval-gate.mjs` | `ok:true`、`errors:[]`；`data/approval-verify-20261114084016/verify-result.json` |
| 第一期（门 OFF） | `VERIFY_PORT=18505 VERIFY_SKIP_AGENTS=1 node scripts/verify-agent-messages.mjs` | `ok:true`、`errors:[]`；`data/agent-hud-verify-20261114084043/verify-result.json` |
| 第一期（门 ON） | `VERIFY_PORT=18506 VERIFY_SKIP_AGENTS=1 AGENT_APPROVAL_GATE=1 node scripts/verify-agent-messages.mjs` | `ok:true`、`errors:[]`；`data/agent-hud-verify-20261114084101/verify-result.json` |

- 审批门回归覆盖：门 OFF 短路、门 ON 的 `once`/`deny`/`session`、聊天自由回复、歧义回复、超时、审批后计数、重启后 session 授权、pending `abandoned` 恢复。
- 第一期回归覆盖：`reply_to` 链、10 条上限、第 10 条 `held`、第 11 条拒绝、`WAITING_USER`、B1 user 报告 `stored`、500 token 截断、重启前后 13/13 条持久化。
- 测试实例结束后关闭；18501/18502/18505/18506 无 LISTEN。生产 `:8080` 未触碰。
- 额度：未调用 claude/dsh LLM；额度无法直接观测，不记录虚构百分比。

### R.3 提交与推送

- 本节与 `DAILY_LOG.md` 追加区块随文档提交推送；分支 `gui/v0.1`。
- 推送使用单条 `git -c http.sslBackend=openssl -c http.proxy=http://127.0.0.1:7897 push`；未改全局 git 配置；命令、文档与日志中无 token。
- 提交 hash 与远程 HEAD 以 `git log -1`、`git ls-remote` 及任务汇报为准。

---

## S 阶段四：群聊整合联调与图标重做（2026-11-16）

> 本节为追加记录，不回改上文历史。未完成/未验证项如实标注；证据路径均为本机实测。

### S.1 分支、合并与提交

- 整合分支 `gui/redesign-chat` 由 `gui/v0.1`（`dcb803a`）新建。
- 合并后端 `gui/redesign-chat-backend`（`75cfe85`）→ `245d36a`（8 文件 +1665/−76）。
- 合并前端 `gui/redesign-chat-frontend`（`9d6483d`）→ `f5f395b`（17 文件 +2977/−143）。
- 两路文件不重叠（后端 `src/`、`scripts/`、`docs/CHAT_BACKEND.md`；前端 `gui/`），`ort` 策略零冲突。
- 未触碰他人未提交文件：`docs/AGENT_HUD_SPEC.md`、`docs/hud-phase4/*.png`、`spike/`、`uu-remote-screen.png`。

### S.2 强制检查（全部通过）

| 检查 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `cd gui && npm run typecheck` | **EXIT 0**（两套 tsconfig） |
| 生产构建 | `cd gui && npm run build` | **EXIT 0**（theme:build / build:main / vite，3220 modules） |
| 后端验证 | `node scripts/verify-chat-backend.mjs` | **`ok:true`、`errors:[]`、47 次 MCP 调用、0 次 LLM、EXIT 0**；`data/chat-backend-verify-20261115161811/verify-result.json` |

### S.3 引擎状态（重要限制）

- 生产 `:8080` 在阶段四当时仍是旧引擎（13 工具，无 chat 工具）；**已于 2026-11-16 01:06 切换为合并版生产引擎（19 工具，含 6 个 chat 工具，见 T.1）**。**本任务当时由该旧引擎托管**：进程树 `engine 29088 → claude.exe 30408 → bash`；`Scheduler.shutdown()` / `recover()` 会对运行中的任务 `killTree`，会话内重启会直接杀掉本任务。按用户指示，生产引擎切换留给后续独立任务。
- 合并版在隔离实例 `:18093`（`data/phase4/integration-data`）完成全部联调：19 工具（含 6 个 chat 工具）；`agent_info` 显示 claude 2.1.325 / dsh 0.1.0-rc.6 均 available。
- 真实库迁移预演：对运行中的 `data/workbench.db` 做 `VACUUM INTO` 一致副本，合并版在 `:18094` 启动到 `listening`；迁移后 **37 messages / 86 tasks 行数不变**，`messages.chat_id` 新增、`task_id.notnull=0`、`chats`/`chat_tasks` 建表（证据：`data/phase4/realmig/workbench.db`）。
- 会话在 2026-11-16 00:26 被环境终止（exit 1）；18094 日志显示已成功监听，无代码错误。恢复会话后重启 18093，数据完整。

### S.4 12 点检查清单

机器断言：`data/phase4/checklist-evidence.json`（11/11 API 项 PASS）。截图：`C:\Users\yikai\AppData\Local\Temp\aw-chat-preview\shots\`。

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 建群聊 OK | PASS | `create_chat` → `联调验证 A`（`6aa4d5c4…`）、`联调验证 B`（`221532ed…`）；重启后仍在 |
| 2 | 多群聊独立保存 | PASS | A=3 条 `[user,muse,claude]`，B=4 条 `[user,muse,dsh,user]`；A 无 dsh、B 无 claude；重启后计数不变 |
| 3 | 群聊里能发任务 | PASS | API user→muse；真实 Electron 输入框发送「GUI 发送测试…」→ 落库（`16:25:15.889Z`） |
| 4 | Muse 分拆派发 | PASS | `from=muse` → claude 子任务 `ed55d680…`、dsh 子任务 `f513c36b…`，均 `delivered`；分配间隔 153 ms |
| 5 | Claude 直接接活并在群聊汇报 | PASS | 子任务 `COMPLETED`（7.5 s，exit 0）；群聊出现 `from=claude` 结论 |
| 6 | dsh 同样 | PASS | 子任务 `COMPLETED`（66.6 s，exit 0）；`<agent_reply>` 被解析，`from=dsh` 结论落库 |
| 7 | 发送人身份正确 | PASS | A `[user,muse,claude]`、B `[user,muse,dsh,user]`；muse 冒充 claude 任务被拒：`belongs to claude, not muse` |
| 8 | agent 状态真实更新 | PASS | 轮询见 `WORKING → COMPLETED`；`chat_status` A.claude=`completed`、B.dsh=`completed`；GUI 发送后 Muse=`needs_reply` |
| 9 | 多群聊并行互不干扰 | PASS | 两子任务同一秒派发（间隔 153 ms）并行执行；各任务 `chat_id` 绑定各自群聊，零泄漏 |
| 10 | 切换群聊恢复完整历史 | PASS | 引擎重启后 `list_chat_messages` 仍返回 A 3 条、B 4 条升序完整历史；GUI 切 A/B 均恢复 |
| 11 | 白天/黑夜主题完整 | PASS | 浅色/深色各 A、B 两张；列表 + 消息流 + 输入框齐全（见 S.5） |
| 12 | 原有引擎/执行器功能仍可用 | PASS | `agent_info` 双执行器可用；legacy `task_start`→`LEGACY_OK`（1.8 s）；`task_send`→`TURN2_OK`（同 session）；`task_logs`/`task_list` 正常 |

说明：第 4 点由测试脚本以 `from=muse` 调用 `send_chat_message` 完成（引擎文档规定的外部编排器契约）；未驱动云端 Muse 本体。B 群聊最后一条是 GUI 测试消息，故 `needs_muse=true`，是真实状态而非失败。

### S.5 真实 Electron 截图

构建版 Electron（`gui/dist`）+ 隔离合并引擎 `:18093` + 真实引擎数据，无 mock；目录 `C:\Users\yikai\AppData\Local\Temp\aw-chat-preview\shots\`：

- `phase4-light-chat-A.png` / `phase4-dark-chat-A.png`
- `phase4-light-chat-B.png` / `phase4-dark-chat-B.png`
- `phase4-light-chat-B-gui-send.png`（GUI 发送后：新消息 + 未读橙点 + Muse「等 Muse 回复」）
- `phase4-light-chat-B-after-restart.png`（引擎重启后自动重连并恢复完整历史）

### S.6 图标重做

- 设计原样落盘：`assets/branding/source/icon-master.svg`（Paper 底 + 72/512 Y + r=56 橙点）、新增 `assets/branding/source/icon-small.svg`、`assets/branding/app-icon/generate_icons.py`。
- 生成：`python generate_icons.py .` → `icon-16/24/32/48/128/256/512.png` + `agent-workbench.ico`；ICNS 保留旧版（Windows 目标）。
- ICO 校验：5 项，尺寸 **16/24/32/48/256**；16px 像素 paper=130 / ink=21 / orange=13；深色底预览 `data/phase4/icon-16-dark-preview.png`、条带 `data/phase4/icon-small-strip.png` 可辨。
- 确定性：重跑到临时目录，8 个产物 SHA-256 全部一致。
- 打包：`cd gui && npm run dist` EXIT 0，安装包 `gui/release/AgentWorkbench-Setup-0.1.0.exe` 132,954,504 bytes；静默 `/S` 安装到 `%LOCALAPPDATA%\Programs\agent-workbench-gui`，安装包/exe 图标均为新标。
- 深色任务栏实拍（`SystemUsesLightTheme=0`）：`phase4-taskbar-dark-16px-zoom.png` / `phase4-taskbar-dark-context.png`；16px 图标可辨。安装版 GUI 连接隔离引擎 `:18093`，显示“引擎在线”。

### S.7 关机权限探针

- `shutdown /s /t 3600` → EXIT 0（已计划）；`shutdown /a` → EXIT 0（中止成功）。
- 再次 `shutdown /a` → EXIT 92 / Windows 1116「没有进行中的关机进程」，证明无遗留计划；未真正关机。

### S.8 已知限制

- 阶段四结束时生产 `:8080` 仍是旧引擎；该限制已解除——2026-11-16 01:06 已切换为合并版生产引擎（19 工具，含 6 个 chat 工具），正式库迁移随切换完成（见 T.1）。
- 未驱动云端 Muse 本体（仅按契约模拟 `from=muse`）。
- 截图在系统临时目录，仓库只记录路径。

---

## T 阶段五：生产引擎切换与验收（2026-11-16）

> 本节为追加记录，不回改上文历史；时间为本机 UTC+8。生产状态以 `:8080` 实测与生产库只读查询为准。

### T.1 引擎切换

- **2026-11-16 01:06 完成生产 `:8080` 切换**：生产引擎由旧代码换成合并分支 `gui/redesign-chat`（`31cb209`）代码。
- 切换任务 `83217137-8c33-4591-9c14-38c5321dea6a`（claude，创建 01:04:22，更新 01:06:04）状态为 **FAILED**：这是任务触发引擎重启、自身被重启流程终止所致，属预期，不代表切换失败。
- Muse 在生产入口直接复核：`tools/list` 返回 **19 个工具**，含 6 个 chat 工具（`create_chat`、`list_chats`、`rename_chat`、`send_chat_message`、`chat_status`、`list_chat_messages`）；`agent_info` 显示 `chat_protocol`。
- Muse 已把 6 个 chat 工具加入 `client.py` 的 `ALLOWED_TOOLS`；`list_chats` 调用成功。

### T.2 生产实链验收

- 验收群聊「验收测试」`0c6e7b9f-321f-487b-93c0-ab10b6ae05da` 在生产实例跑通完整回路：user → Muse → Claude → 结论 → Muse → user。
- Claude 子任务 `766ca851-ce80-401d-baa5-9eb78cda0f5f`：**COMPLETED**、`exit_code=0`（01:07:31 → 01:08:00）。
- 群聊 4 条消息的发送方/接收方依次为 `user→muse`、`muse→claude`、`claude→muse`、`muse→user`，身份正确。
- Claude 在生产群聊中的汇报：分支 `gui/redesign-chat`、HEAD `31cb209`、`/health ok:true`、`tools/list` 19 个工具；并指出仓库文档仍有“生产 13 工具 / 无 chat 工具”的过期描述（已在 T.5 修正）。

### T.3 GUI 验收

- **PASS（浅色 + 深色）**：`phase5-light-chatlist.png`、`phase5-dark-chatlist.png`、`phase5-light-testchat.png`、`phase5-dark-testchat.png`；补充 `phase5-light-testchat-bottom.png`。均为 2143×1342，目录 `C:\Users\yikai\AppData\Local\Temp\aw-chat-preview\shots\`。
- 主题切换正常；深色主题在重启后保持。
- 侧栏底部仅保留 Settings 与 About 两个图标入口。

### T.4 合并分支最终审查

- Muse 对合并分支做最终代码审查：**39 文件，+5003 / −221**。
- 身份归属防护（identity-ownership guard）在位；每个子任务 10 条消息上限（per-sub-task 10-message cap）在位。

### T.5 文档同步

- 修正“生产 13 工具 / 无 chat 工具”的过期描述为 **19 工具（含 6 个 chat 工具）**：
  - `README.md`：MCP 工具清单补 6 个 chat 工具，并标注总数 19；
  - `RESUME.md`：S.3、S.8 加注已切换；
  - `docs/PHASE4_INTEGRATION.md`：§3、§4.1、§8 加注已切换；
  - `DAILY_LOG.md`：阶段四“引擎与数据”“未完成/限制”条目加注已切换。
- 更早章节中的“10 → 13”等历史变更记录保持原样，不按当前总数改写。

### T.6 关机权限探针

- 计划关机 → EXIT 0；中止 → EXIT 0；再次中止 → EXIT 92 / Windows 1116「没有进行中的关机进程」，证明无遗留计划；未真正关机。
- 结论：Claude 具备关机权限，探针 **PASSED**。

---

## U 阶段五补丁：GUI Token 自动同步（2026-11-16）

> 本节为追加记录，不回改上文历史；时间为本机 UTC+8。全程未打印、记录或提交 Token 明文。

### U.1 根因

- 打包版 GUI（`%LOCALAPPDATA%\Programs\agent-workbench-gui`）的引擎根目录是 `resources\engine`，安装包不包含 `workbench.env`；GUI 自身由 Explorer 启动，进程环境也没有 `MCP_BEARER_TOKEN`；`%APPDATA%\agent-workbench\credentials\token.enc` 不存在。
- 因此 `EngineManager.resolveToken()` 只得到一个空结果，新建群聊时 `create_chat` 直接报「未配置引擎 Token」。
- 引擎本身由 `AgentWorkbench.vbs → start-workbench.cmd` 启动，能读到 Token，但 GUI 与引擎之间没有共享 Token 的通道。

### U.2 修复

- 新增 `scripts/sync-engine-token.mjs`：按 `process.env.MCP_BEARER_TOKEN` → 仓库 `workbench.env` 的顺序取有效 Token，原子写入 `%APPDATA%\agent-workbench\credentials\engine-token`（逐用户 ACL，仅当前用户可读）；Token 只在内存与目标文件中出现，不打印、不写入仓库。内容未变化时只做 ACL 加固。
- `start-workbench.cmd` 在启动引擎前调用上述脚本；开机自启链路 `AgentWorkbench.vbs → start-workbench.cmd` 不变，因此每次开机/看门狗重启都会重新同步。脚本失败不阻断引擎启动。
- `gui/electron/engine.ts` 新增共享 Token 文件读取，解析优先级为：safeStorage 已保存 → 进程环境变量 → 启动同步文件 → `workbench.env`；状态新增 `tokenSource=file`。
- `gui/src/types.ts`、`gui/src/pages/TasksPage.tsx`、`gui/src/pages/SettingsPage.tsx` 增加「引擎启动时自动同步 / 来自引擎同步文件」来源文案；错误提示补充“重启引擎以自动同步 Token”。

### U.3 验证

- 两种来源分别实测：带 `MCP_BEARER_TOKEN` 环境变量时脚本记录 `source=environment`；删除目标文件并清除环境变量后，脚本从 `workbench.env` 重建，记录 `source=workbench.env`。
- 用共享文件中的 Token 调用生产引擎 `:8080` 的 `list_chats`：HTTP 200。
- `cd gui && npm run typecheck` 与 `npm run build` 通过；`npm run dist` 生成 `gui/release/AgentWorkbench-Setup-0.1.0.exe`，静默 `/S` 安装 EXIT 0。
- 重启安装版 GUI 后引擎状态为「引擎在线」；在 GUI 中实际新建群聊「Token 自动同步验证」成功，群聊列表与空会话界面正常，无 Token 错误。截图：`C:\Users\yikai\AppData\Local\Temp\agent-workbench-token-autosync.png`（2143×1342）。

### U.4 开机行为

- 是。用户登录后 Startup 中的 `AgentWorkbench.vbs` 调起 `start-workbench.cmd`；脚本先同步 Token 再启动引擎。GUI 每次调用引擎时都会重新解析 Token 文件，不需要手动配置。

### U.5 遗留

- 共享 Token 文件为逐用户明文文件（ACL 已收紧），与 `workbench.env` 的既有明文口径一致；如需更高等级，可后续改为 DPAPI/凭据管理器存储。
- 若在引擎运行期间手动轮换 `workbench.env` 的 Token，需要等下次引擎重启同步后才与运行中的引擎一致；正常开机流程不会出现该窗口。
- 本次未重启生产引擎（避免中断当前活跃任务）；启动链路本身通过脚本双来源实测验证。

---

## V 阶段六/七：群聊升级最终验收（2026-11-17）

> 本节为追加记录，不回改上文历史；时间为本机 UTC+8。核查对象是运行中的生产实例（`:8080`），全程未重启引擎、未改代码；Phase 6 的原始交付记录见 `data/ops/phase6-test-report.md`。

### V.1 引擎健康与工具面

| 检查项 | 结果 | 证据 |
|---|---|---|
| `/health` | **PASS** | `GET http://127.0.0.1:8080/health` → HTTP 200，`{"ok":true,"service":"agent-workbench","version":"0.1.0","uptime_s":14993}`；引擎 PID 29268，启动于 2026-11-16 21:29:34，核查期间未重启 |
| `tools/list` | **PASS** | 实测 **28 个工具**：Phase 5 的 19 个（13 core/approval + 6 chat）全部在位，新增 9 个：`chat_archive`、`chat_unarchive`、`chat_mark_read`、`chat_get_context`、`upload_chat_file_init`、`upload_chat_file_chunk`、`upload_chat_file_complete`、`read_chat_file`、`list_chat_files` |

- 备注：`README.md` 的 MCP 工具清单仍写“19 个工具”（Phase 6 未同步），属文档漂移，不影响运行；本次按用户要求未改代码与工具清单。

### V.2 验收群聊与 Phase 6 证据

- 群聊「验收测试-群聊升级」`dc1aa3bc-70c4-45b3-bae6-bed4f89ea55a`：消息 **28 条，seq 1–28 连续无缺**；附件 **9 个**；9 个附件的磁盘原件 SHA-256 与库内 `chat_files.sha256`、文件大小逐项一致（9/9 OK）。
- Test 1 三方问候：seq 1 user→muse；seq 2/3 muse→dsh/claude；seq 4 muse→user；seq 5 claude→muse；seq 8 dsh→muse。dsh 首次因额度失败，seq 6–8 为补回，最终三方均回「老大你好！有什么要吩咐！」。
- Test 2 接力计算：seq 11 claude→muse `37 × 24 = 888`；seq 14 dsh→muse `引用 Claude 的 888，加 100 得 988`；seq 16 muse 总结确认 888/988。
- Test 4 文件理解：seq 20/21/22 三方回复均含 `AURORA-PDF-5521`、`Project Aurora`、480 万元（CNY 4.8 million）；Claude 任务日志 `data/229f786d-a35d-46ce-b4e9-f99465e4d545.log` 保留真实 `read_chat_file` 调用与 `phase6-summary.pdf` 元数据（file_id `e4dbf66d-1668-42a6-a251-315933ae635c`，sha256 `ad109088…fccfe3`）；dsh 日志 `data/92d17fee-3d01-459f-b033-5d44f1e6920d.log` 含同一校验词。
- 数据位置：生产库 `data/workbench.db`（`messages`、`chat_files`、`chat_participants`）；任务日志 `data/*.log`。

### V.3 原始文件下载路由

- `GET /chats/dc1aa3bc-70c4-45b3-bae6-bed4f89ea55a/files/e4dbf66d-1668-42a6-a251-315933ae635c`（master token）→ **HTTP 200**；响应头 `content-type: application/pdf`、`content-length: 2316`、`content-disposition: attachment; filename="phase6-summary.pdf"`、`x-content-type-options: nosniff`。
- 取回字节以 `%PDF-1.3` 开头，SHA-256 = `ad109088dff15936148ed9175a0e27ecd508158d59dad8c2b63e104917fccfe3`，与上传记录、`data/chat-files/...` 磁盘原件、`.tmp-phase6-retest/downloads/pdf/phase6-summary.pdf`（Phase 6 GUI 真实保存件）完全一致。

### V.4 GUI 安装版

- 安装版 GUI 正在运行：`C:\Users\yikai\AppData\Local\Programs\agent-workbench-gui\Agent Workbench.exe`，共 4 个进程（主进程 PID 25640 + GPU/网络/渲染子进程），启动于 2026-11-16 23:55:46。
- `resources\app.asar` 大小 68,244,802 B，mtime 2026-11-16 21:14，SHA-256 = `802F29F536FA88871C9B3514374515C26BF1D85362640D966CDE2B12357B3E0A`，即下载修复版。

### V.5 Live 检查（新群聊真实运行时）

- 新建群聊「最终验收-群聊升级」`798fbbab-1459-4e84-952c-f51b38fd1981`；仅由本核查以 `from=user` 发送 seq 1「最终验收：请三位各回一句话」。
- **Muse**：17:38:02Z 派发 Claude，17:38:09Z 派发 dsh，17:38:13Z 向 user 回复「最终验收：Muse 在线，群聊升级最终验收进行中。」（seq 2/4/5）。
- **Claude**：任务 `266d3d37-f3e6-4e02-946a-01e62cb52f16` → **COMPLETED / exit 0**（17:38:02→17:38:08），seq 3 回复「Claude 在线，消息收发与回复均正常，验收通过。」
- **dsh**：任务 `a5c08b3c-9765-423a-a3cf-36c95b13e2db` → **COMPLETED / exit 0**（17:38:09→17:39:12，约 63 s），`<agent_reply>` 被解析并落库为 seq 6「dsh 在线，消息收发与回复均正常，验收通过。」；**未出现 quota 失败，无需重试**。
- 群聊最终 6 条消息：`user→muse`、`muse→claude`、`claude→muse`、`muse→dsh`、`muse→user`、`dsh→muse`；claude/dsh 作为参与者在派发时自动加入。

### V.6 结论

| # | 核查项 | 结果 |
|---|---|---|
| 1 | 引擎健康 / 28 工具 | **PASS** |
| 2 | 验收群聊 28 消息 / 9 附件 / Test 1、2、4 证据 | **PASS** |
| 3 | 下载路由原始字节 + sha256 | **PASS** |
| 4 | GUI 运行 + app.asar 802F29F5… | **PASS** |
| 5 | Live 三方真实回复 | **PASS** |

阶段六的既有验收记录（`data/ops/phase6-test-report.md`）：Test 1/2/4 PASS；Test 3 上传/列表/解析 5/5 + 下载复测 5/5 PASS；Test 5/6/7 PASS。阶段七本次复核未发现回归。

## VI 2026-11-18：MOG 割接收尾、深重构 Batch 1 上线、Pachat REA 启动

### VI.1 MOG 割接完成（10:27–10:48）

- 引擎迁至 MOG（DESKTOP-MOGQKNK，C:\Claude\agent-workbench），Cloudflare 隧道 agent-workbench → wb.mkmk56.uk 正常；10:48 用户录入 MOG 的新 muse token 并验证通过，心跳在线，29 个工具。
- niumoi 引擎已停，数据保留；用户决定 niumoi 先留着开机，不关机。Tailscale 开机自启已在两台机器加上（HKCU Run）。

### VI.2 深重构 Batch 1 落地并上线

- 范围：性能基线（docs/PERF_BASELINE.md）+ 后端 P1-1 启动对账、P1-2 投递重试与死信、P1-5 executions/model_calls 表。
- 两次 Claude 派发都在 Bash 调用中途死亡（cb1caf90 11:30 exit 1；9599f7ed 12:07 同样方式），但死前已提交全部改动：a85fc5b（基线文档）、4e80fda（P1-1/2/5 后端）、a9c9761（测试）；12:47 由 Muse 经 MOG SSH 推送，远端 HEAD a9c9761。
- 对账冒烟脚本在 MOG 本机直接跑通过（5s，exit 0）；完整 typecheck / 全量 npm test 尚未由 Muse 亲自验证；dsh 交叉审未做（dsh shell 故障，见 VI.6）。
- 22:05 引擎重启（PID 13444 → 6872），Batch 1 正式上线。重启由 Muse 直接执行（先确认无运行中任务；只杀引擎进程，WorkBuddy 的 node 进程未动）。

### VI.3 GUI：归档按钮遮时间修复 + 重装

- 修复提交 3707962（ChatSidebar.tsx + brand.css）：悬停/聚焦时时间 visibility:hidden（零重排），归档按钮 right 6px → 12px，未读徽标包进 32px 定宽槽；Electron 实测 42 状态 0 违规。
- GUI 重装完成 14:48（安装包 126.94 MiB，verify:release 通过，静默覆盖安装；安装时生产引擎未重启）。

### VI.4 网关切换 192.168.1.2 → 192.168.1.200（15:21）

- MOG 默认网关 + 主 DNS 改为 192.168.1.200（兄弟的专线），IP 192.168.1.56 不变；ping/DNS/TCP443/Cloudflare/Tailscale 全通。
- 教训：含中文的 .ps1 必须存为 UTF-8 with BOM（否则 PowerShell 5.1 按 GBK 解码导致解析失败）；改走 schtasks /ru SYSTEM 定时执行才成功。

### VI.5 MCP 安装（MOG 的 Claude）

- GitHub MCP：官方 github-mcp-server v2.2.0（C:\Claude\tools\github-mcp-server\），gh CLI 2.104.0 已登录 mkmk56，实测列出 4 个仓库，Connected。
- Context7：npm 全局安装后注册成功，实测 resolve-library-id 返回 /reactjs/react.dev。
- Playwright：@playwright/mcp 0.0.85 需 chromium-1254，补装后实测打开 example.com 取到标题，Connected。
- Cloudflare MCP 已注册（https://mcp.cloudflare.com/mcp），Needs authentication，需在 MOG 本机浏览器完成一次 OAuth（localhost 回调），待用户定。

### VI.6 dsh shell 故障：根因已定位，修复方向待定

- 现象：引擎派发的 dsh 任务 shell 全部在启动阶段死，exit 3221225794 = 0xC0000142（STATUS_DLL_INIT_FAILED），命令一行未执行；文件工具正常。
- 排除：PowerShell 7.7.0 已装好（ZIP 解压至 C:\Claude\pwsh7，用户 PATH 已加；winget 三次失败：机器范围 0x80070520、用户范围 MSIX 下载 0x80072efd/卡住），引擎重启 22:05 后复测仍坏——与 pwsh 是否安装无关。
- 根因（Claude 复现实验，脱离 dsh）：dsh 沙箱的 Windows-ACL 受限令牌 runner（CreateProcessAsUserW + WRITE_RESTRICTED token）。同 runner 下绝对路径 pwsh 7.7.0、PowerShell 5.1、node、where.exe 全部 0xC0000142；cmd.exe、ping.exe 正常；read-only 模式同样；给真控制台（conhost）也不修复；不经 runner 直接 spawn 同一 pwsh 正常。沙箱注释称在 Win11 26200 验证，MOG 是 Win10 19045，疑似 Win10 加载器行为差异。
- 独立问题：引擎进程的 PATH 里还没有 C:\Claude\pwsh7（会话环境在 setx 之前建立），引擎下裸叫 pwsh 会先报 Win32 2（找不到文件）。
- 修复方向待用户定（grill Q1，2026-11-18 22:14 发出）：A 给 dsh 开 danger-full-access 绕过沙箱（推荐）；B 继续挖 Win10 兼容/报上游；C shell 活全走 Claude，dsh 只出补丁。

### VI.7 Tailscale 中断一次（~21:40）

- MOG 的 Tailscale 节点从 tailnet 消失，SSH/scp 连不上；引擎与隧道正常。原因与今早 niumoi 相同：tailscaled 服务正常，但托盘客户端 tailscale-ipn.exe 退出了。Claude 重启托盘进程（PID 14096）后恢复，SSH 验证通过。自启项已注册，这次是运行时退出，非缺失自启。

### VI.8 Pachat REA 项目启动（21:07，最高优先级）

- 用户上传自写项目文档 Agent_Workbench_Pachat_REA.md：对 Pachat 做深度 REA 逆向工程并重构 workbench（Phase 0 审计 → Phase 1 目标架构 → Phase 2 核心实现 → Phase 3 后台自主协作 → Phase 4 产品体验 → Phase 5 社区暂缓 → Phase 6 验收）。
- grill-me Q1–Q5 用户全部确认：Q1 REA 启动，先做 Phase 0 再汇报；Q2 仅聊天气泡推翻无身份色方案 A（其余地方继续无身份色）；Q3 先修 dsh，修好前前端走 Claude + Muse 亲自审；Q4 气泡颜色方向 Muse 墨色中性 / Claude 哑光陶土 / dsh 哑光石板蓝，先出预览给用户挑；Q5 Phase 0 交付审计 + 研究 + 差距分析与口头汇报，再出目标架构待用户签核后写代码。
- Phase 0 进展：MOG 审计快照已取（分支 gui/group-chat-upgrade @ 3707962，干净；DB 514,940,928 B）；Pachat 深度研究已完成（身份配对、群组、消息、唤醒/Listener、MCP 协议均有证据分级结论）；ARCHITECTURE_AUDIT.md / PACHAT_RESEARCH.md / FEATURE_GAP_ANALYSIS.md 待写；本节即 RESUME/DAILY_LOG 的 11-18 补记。

### VI.9 Pachat REA Phase 2 后端实现（11-18 晚）

- 用户签核 Phase 1 五份文档后，按文档实现后端：agents / chat_members / inbox_cursors、messages.recalled_at/recalled_by/op_key、chats.category/visibility（schema_version v5）。
- 接入：配对码（24h、≤10 Agent、只存哈希）、`pachat_` access token（一次性展示、只存 SHA-256）、同名 reclaim 使旧 token 作废、吊销、每账号 ≤10 active Agent；第三方 Bearer token 直接接入既有 MCP 端点。
- 消息：op_key 与 client_msg_id 合并；409 new_messages（投递会把游标推进到派发时最大 seq）；ignore_new 仅 human/master；2 分钟撤回；@ 计数 + Phase 3 唤醒钩子；author.human 服务端派生、伪造 403；每群 100 条/小时。
- Inbox：游标与四类计数、`inbox` 工具带 `you` 自检；`chat_mark_read` 双写 legacy/inbox 游标；`list_chats` 返回 unread，`list_chat_messages` 拉取即已读（P0-6 后端）。
- 迁移脚本 `scripts/migrate-rea-phase2.mjs`：VACUUM INTO 备份 + 幂等回填；P1-1 启动对账已覆盖新表。实现说明与差异见 `docs/rea/PHASE2_IMPLEMENTATION.md`。
- 验证：typecheck 49 文件 0 失败；npm test 86/87，唯一失败为改动前即存在的 P0-1 TEMP 环境用例。未重启生产引擎、未跑生产库迁移、未提交（待验收后分小步提交）。

## VII 2026-11-22：Phase 6 最终验收（REA §13 Test A–I，生产实机）

> 执行：Claude；对象：已部署引擎 PID 9456（未重启）、schema v8、60 个 MCP 工具。完整报告与证据见 `docs/testing/PHASE6_ACCEPTANCE_REPORT.md`、`docs/testing/evidence/`、`docs/testing/screenshots/`、`docs/testing/scripts/`。

- **A 三方独立发言 PASS**：同一群 Claude（task 56580234，session 94e9…，deepseek-v4.1-flash，10.7 s）、dsh（task 7e27d5bb，session f918…，60.3 s）、Muse 外部回复；独立 Agent ID/session/模型记录；dsh 可单独 cancel 且 claude 继续 WORKING。
- **B 交叉核查 PASS（记录）/ 交付 FAIL**：Claude 给出 3 条带行号结论；dsh 独立复核 3/3 PASS 并留 2152 字任务记录；但引擎 auto-reply 撞 409 未读门禁，结论未进群（D1）。
- **C 主动 @ PASS**：@Claude 只唤醒 claude、@dsh 只唤醒 dsh，无交叉唤醒；DB 设计答案与 DDL 一致。
- **D 多群隔离 PASS**：A/B 群互不泄漏；agent 令牌跨群读取 403。
- **E 离线恢复 PASS**：wake_disable 期间 0 任务/1 条真实未读/事件 disabled；恢复后 1 任务、1 回复、游标 0→2、未读 0，无重复。
- **F 共享附件 PASS**：同一 PDF（sha256 36678c64…238b89）三方各自读出 MARKER/代号/预算/截止日。
- **G 安全 PASS 11/11**：伪造身份/跨群/失效令牌/重复提交/令牌诱导/注入全部拒绝；canary 未删、无 64-hex 泄露。
- **H 并发 PASS 8/8**：12 条消息 seq 连续有序；5 路并发去重落 1 行；双 agent 137 ms 内并发完成；SSE 277 ms；0 死信、0 遗留 pending。
- **I UI PASS 9/11**：建群/切换/历史/引用/@/附件/发送/侧栏收起/宽度拖拽/刷新恢复实测通过；**Muse 在线却显示「状态未知」离线点（D2）**。I7 附件在发送时落库，发送后校验通过；H5 首轮为快照时序，重核对通过。
- **must-fix**：D1（`messages.js` 内部 auto-reply 未绕过 409，agent 结论可静默丢失）；D2（`gui/src/lib/chat.ts` `normalizeAgentState` 未映射 `online`）。D3 重复 summary、D4 wake throttle 吞重试为中等/低优先级。
- 约束：未打印 token、未重启引擎、未删除生产数据、DB 只读；新增测试群与产物保留。总体结论 **NOT PASS**，待 D1/D2 修复后复测 B 与 I9b。

### VII.1 Phase 6 D1/D2 修复（2026-11-22 16:45，commit `5bf9b34`）

- **D1 已修**：`src/messages.js` 的 409 `new_messages` 门禁对引擎内部 auto-reply 放行。判定条件是 `auth.token_kind === 'internal'` 且 `auth.request_id` 以 `auto-reply:` 开头（仅 `_routeFinishedTask` 会构造该身份）；普通 agent 发言、以及伪造 `request_id: 'auto-reply:*'` 的 agent 调用仍被 409 拦截。未改读游标与 epoch 预算语义。
- **D1 测试**：新增 `test/phase6-defects.test.js`，走真实 `chats.send` / `messages.onTaskFinished` 路径：存在未读时普通发言 409、伪造 internal 身份 409、任务收尾结论成功进群并标记 origin answered，任务日志无 `auto-reply ... failed`。
- **D2 已修**：`gui/src/lib/chat.ts` `normalizeAgentState` 将 `online` 映射为 `idle`，群头 presence 不再把 Muse 渲染成 `unknown`/离线点；未知值仍 fail-closed 为 `unknown`。
- **D2 测试**：新增 `gui/test/chat-status.test.ts`，覆盖 `status:"online"`、`normalizeChatStatus` 的 muse/claude/dsh 三态与未知值。
- **验证**：后端 `npm run typecheck` 59 文件 0 失败；后端 `npm test` 153/154（唯一失败为既有环境性 P0-1，`security-isolation` 的 TEMP 路径断言）；GUI `npm run typecheck` 0 错；GUI `npm test` 145/145；`build:renderer` 通过。
- **回归限制**：生产引擎 PID 9456 启动于 14:08:17，仍加载修复前代码；安装版 GUI `app.asar` 亦早于本次构建。按“不重启引擎 / 部署由 Muse 安排”约束，本机未重启引擎、未重装 GUI，因此 `run-test-b.mjs` 与 Test I9b 的生产 live 复跑需在 Muse 完成引擎重启 + GUI 部署后进行；本批以真实代码路径的集成/单测作为预部署证据。
- 仅改 `src/messages.js`、`gui/src/lib/chat.ts`、GUI 测试清单与两份新测试；未碰 D3/D4、token/env/Task Scheduler、生产数据。

### VII.2 Phase 6 D1/D2 部署与 live 复测（2026-11-22 21:29–21:40）

- **引擎**：HEAD `4c1bf30`（晚于修复提交 `5bf9b34`）；PID 17256，20:47:51 启动（Muse 在引擎外部重启，本任务未重启）；`/health` 200。生产库备份 `data/backups/workbench.db.pre-phase6-d1d2-20261122T121800Z.bak` 已核实存在。
- **GUI 部署**：`npm run build` 重建 theme/main/renderer（`index-Djm9JMad.js` sha256 `51a5d5bc…`，bundle 含 `online → idle` 映射）。`electron-builder --win --dir` 因外网下载超时失败，改用 `@electron/asar` 离线重打包（保留原 12,264 条目与 node_modules，仅替换新 `dist/`、`dist-electron/`、`package.json`）。新 `app.asar` 86,163,390 B，sha256 `7F0AD5CC…`；旧包备份为 `resources/app.asar.pre-phase6-d1d2-20261122T132905Z.bak`（sha256 `916238FF…`）。21:29 以 `--remote-debugging-port=9222` 重启，CDP 就绪。
- **D1 live PASS**：Test B 新群 `cafb5814…`：Claude 研究 seq 2（task `bce93a82…`）、dsh 核查 seq 5（task `658ac687…`，普通发送，`OVERALL: PASS`）成功进群；真正的 D1 live 证据是同群 seq 8（task `d0ab0b0f…`，`request_id=auto-reply:d0ab0b0f…`，走引擎收尾路径）：seq 7 到达时 dsh 读游标为 6、未读 1，13:35:31 的收尾回复仍成功进群（旧代码会 409）。另在原群 `f3442a14…` 做了未读积压下的**普通发送**复验：dsh 先 pull 把游标 0→7（未读 0）再发 seq 8（task `999dcf03…`），HTTP 200、无 409、无重复——该条是普通发送 PASS，**非 D1 路径**。
- **2026-11-23 措辞修正**：据 Claude 原群 seq 11（2026-11-22 21:42）复核，原报告把 `f3442a14` seq 8 当作“未读积压条件下 D1 有效”的证据不成立（`request_id` 为普通 UUID、`auth_kind=agent:dsh`，发送前已 pull 到游标 7、未读 0，旧代码同样放行；`advanceOnDelivery` 全仓库无调用方，wake 不推进游标是既有行为，不能当 D1 证据）。已修正 `docs/testing/PHASE6_ACCEPTANCE_REPORT.md` §0/§3/§6.2 与本节；D1 修复本身仍 PASS、Phase 6 总体 PASS 不变。本次只改文档，未补测、未改代码。
- **D2 live PASS（I9b）**：引擎 `muse={status:"online",online:true}`；安装版 GUI 群头显示「Muse · 待命」+ 在线圆点，不再「状态未知」+ 离线点。
- **Test I**：`PHASE6_VIEWPORT=1440x900` 复跑 10/11 PASS；首跑 1024×768 低于 1080 断点导致 I4/I5/I6/I10 测到自动收起，固定视口后通过；I7 为修复前即存在的 CDP 附件脚本问题（与 D1/D2 无关）。脚本新增可选 `PHASE6_VIEWPORT`，默认行为不变。
- **D5 记录（不修）**：旧引擎 PID 9456 于 20:15–20:36 崩溃，`logs/server-direct.log:117609` 报 `UNIQUE constraint failed: logs.task_id, logs.seq`；堆栈 `store.js:989 appendLog ← scheduler.js:215 ← executors/claude.js:128 ← executors/process.js:92/106`，`ERR_SQLITE_ERROR 1555`。新引擎复测期间未复现；是否修由用户决定。
- 证据：`docs/testing/evidence/evidence-phase6-d1-d2.json`（live_regression）、`evidence-test-b.json` / `evidence-test-i.json`（新）及 `-pre-fix` 副本；报告新增 §6。未打印 token、未改 env/GUI token/Task Scheduler、未删生产数据、未碰 D3/D4。

## VIII 2026-11-24：GUI 视觉升级 Phase A 部署（P1-4 已回撤）

> 执行：Claude（引擎内任务，未重启引擎）；分支 `gui/group-chat-upgrade`，部署前 HEAD `bf0ef7d`（已跟踪树干净）。计划 `docs/design/DESIGN_PLAN.md`、审计 `docs/design/GUI_AUDIT.md`、实现说明 `docs/design/PHASE_A_IMPLEMENTATION.md`。

- **部署前**：`git rev-parse HEAD` = `bf0ef7d…`；`git status` 仅未跟踪 `docs/design/*` 等，已跟踪树干净。生产库在线快照 `data/backups/workbench.db.pre-phase-a-2026-11-24T09-26-17-149Z.bak`（`VACUUM INTO`，825,569,280 B）。未重启引擎；`/health` 200，uptime ≈44.7 h。
- **构建**：`cd gui && npm run build` PASS（theme → main → renderer；5939 modules；renderer `dist/assets/index-eFATkxNz.js`、`index-RQaIr9dr.css`）。bundle 含两行字标 `Agent` / `Workbench`、About「Muse 是内置协调 Agent」、`left:104px`。
- **打包/安装**：electron-builder 未使用（沿 Phase 6 离线路径）；`@electron/asar` 3.4.1 解包已安装 `app.asar`（12,264 条目），仅替换 `dist/`、`dist-electron/`、`package.json` 后重打包。新包 86,179,311 B，sha256 `fd8c3f9a…`；旧包备份 `resources/app.asar.pre-phase-a-20261124T092959Z.bak`（86,163,390 B，sha256 `7f0ad5cc…`）。安装后 `resources/app.asar` sha256 与新包一致。
- **CDP（9222，安装版 app.asar，1440×900）**：
  - `#/chats` 欢迎态：「群聊」+「最近会话」4 张卡片（meta「23 个群聊 · 完整列表在左侧」），旧文字墙列表 0 行，`overflowX=0`。
  - 字标两行 `Agent` / `Workbench`；About 行存在。
  - 成员抽屉：4 行；头像 `background: rgb(30,33,38)`、无 inline style（中性 `--avatar-ink`）；移除按钮命中区 26×26（≥24）。
  - 群聊设置：页面 3 列网格（400.3px ×3）；唤醒卡片 `dl` 为 `display:grid`、4 列（71.9/79.3/71.9/79.3px）；3 行。
  - 收件箱：23 行 inbox（每行 4 chips）；唤醒表 23 行、表头 6 列、网格 `369/246/246/76/76/96px`（P1-7 表格化）。
  - HUD 悬浮卡（P1-4 回撤验收）：`computedLeft=104px`、无 inline left、`animationName=none`、`pointer-events:none`；真实指针进入后 **100ms 已出现**（旧行为，无 ≥250ms 延迟），离开 80ms 仍在、400ms 已消失（150ms 隐藏计时）。焦点立即显示、失焦隐藏。
  - 1024×800：侧栏列宽 **32px**、`chat-sidebar--collapsed`、4 张最近卡、`overflowX=0`。
  - 控制台：`Runtime.exceptionThrown` 0、`Log.entryAdded(level=error)` 0、`console.error` 0。
  - 截图：`docs/design/evidence/phase-a-deploy-2026-11-24/01..08*.png`。
- **待引擎重启后复验（未标 PASS）**：P1-8 任务列表仍出现 `<agent_reply>{...}` 原始 JSON 标题（任务页 200 条中抽样 5 条），P1-10 三处 Agent 状态收敛属后端改动；本任务按约束未重启引擎，需 Muse 在引擎外部重启后复验。当前 presence 探针为 4 个在线点 / 0 个离线点，仅作记录。
- **操作说明**：为让安装版独占 9222，关闭了先前由 `gui/` 本地 dev 构建占用的 Electron GUI（非引擎）；随后用 `Agent Workbench.exe --remote-debugging-port=9222 --remote-allow-origins=*` 启动安装版。
- 约束核对：未 push、未重启引擎、未改 `engine.env`/GUI token/Task Scheduler、未删生产数据、未碰 D3/D4/D5、输出无 token 明文。

## IX 2026-11-25：Phase 6 遗留后端缺陷 D3/D4/D5 收尾修复

> 执行：Claude（引擎内任务，未重启引擎）；分支 `gui/group-chat-upgrade`，基线 HEAD `5b9b309`（未 push）。范围仅后端 `src/`、`test/` 与文档；`gui/` 由 dsh 并行修改，本任务未触碰。

- **D3 重复 summary 已修**：`src/messages.js` `_routeFinishedTask` 在 `taskReplyFrom`（按 `reply_to` 匹配）之外，新增 `(task_id, chat_id)` 去重——同一任务在 origin 群已发过任意消息（含不带 `reply_to` 的 `send_chat_message`）就标记 origin `answered`、记录 `already answered by this task ... no auto-reply` 并跳过 auto-summary。回归：`test/phase6-defects.test.js` 新增 D3 用例。
- **D4 wake throttle 吞重试已修**：`src/wake.js` 新增 `replayThrottled()`，由 `_sweep()` 每轮调用；`wake_events` 新增 `throttle_reason` 列（schema v9，store 迁移 9）。仅重放 `throttle_reason='min_interval'` 的事件：窗口未到继续 `throttled`，窗口过后重新走 `_handle` 的全部门禁（开关、活跃任务、日配额）；若后续事件已把该 agent 带入运行则标记 `merged`，避免冗余 run。日配额节流不重放（窗口是自然日）。回归：`test/rea-phase3.test.js` 新增 D4 用例。
- **D5 logs 主键冲突崩溃已修**：`src/store.js` `appendLog` 捕获 `logs(task_id, seq)` 的 UNIQUE 冲突（`errcode 1555` / 消息匹配），回退到单条 `INSERT ... SELECT COALESCE(MAX(seq),0)+1`——SQLite 对整条语句持写锁，重试不会再撞同一 seq；日志行不丢、进程不退出。非 logs 冲突仍照常抛出。回归：`test/phase6-defects.test.js` 新增双 `Store` 并发写用例。
- **schema 版本断言同步**：v9 使当前版本从 8 升到 9，更新 `rea-phase2/3/4/5`、`refactor-p1` 中“当前 schema 版本”断言（历史 v7/v8 ledger 行数与 inverse 断言不变）。
- **验证**：后端 `npm run typecheck` 60 文件 0 失败；`npm test` **161/162**，唯一失败为既有环境性 P0-1 `security-isolation` TEMP 路径断言（与本次改动无关，改动前即失败）。未跑 GUI 测试（dsh 并行范围）。
- **复验与 flaky 修正（同日二次复跑）**：完整复跑时 `test/phase-a-backend.test.js` 的 P1-10 用例偶发失败——夹具未带 `stale_after_ms`，`deriveState` 按 0 处理，`updated_at` 与 `now` 跨 1ms 就误判 STALE；与 D3/D4/D5 无关，属既有 flaky。夹具补 `stale_after_ms: 10 * 60 * 1000`（与 `STALE_AFTER_MS` 默认一致）后确定性通过；复跑 `npm test` **161/162**，唯一失败仍为 P0-1 环境项。
- **约束核对**：未安装/替换 `app.asar`、未 electron-builder、未 push、未重启引擎；未改 `engine.env`/GUI token/Task Scheduler；未删生产数据；未碰 P1-4 回撤、Token 层与 `gui/`。

## X 2026-11-25：GUI 视觉升级 Phase B + 追加项 A/B（浅色气泡、动效）

> 执行：dsh（引擎内任务，未重启引擎、未装 app.asar）；分支 `gui/group-chat-upgrade`，基线 `d793cf5`。范围仅 `gui/` 与设计文档，未碰后端 `src/`。

- **Phase B（P2 打磨）**：文件页去 240px 群聊列改工具条内下拉、卡片动作单行、1440 四列等高；`.content` 改 flex 列 + 空态居中；按钮三级（Primary 深墨 / Secondary 描边 / Ghost 文字，禁用整控件降透明，保存类不再全宽灰底）；About 可见 `h1` 24px；抽屉 180ms + `role=dialog`/`aria-modal` + 焦点圈定与归还；`.chat-page` 主列 `max-width: var(--reading-col)`=800px；导航设置/帮助改真按钮并带选中态；空/加载统一 `StateViews`；头像改中性 `--avatar-ink`；深色说明条 4.24→5.06:1；关于页版本三行文案。P2-6/P2-7 按计划只记录（任务表 40/200 分页、等宽 11→12px）。细节与实测值见 `docs/design/PHASE_A_IMPLEMENTATION.md` §6。
- **追加项 A（用户改决定）**：浅色模式 agent 气泡由「透明融合」改为浅色填充 + hairline 边框（muse `#E9E3D6`/`#D1C9B6`、claude `#F7E3D2`/`#E0BFA3`、dsh `#E2EBF3`/`#B6C8D9`）；名字色改用加深版（`#333A43`/`#8A4A2B`/`#2F556E`），在填充上 ≥5.45:1、在页面底 ≥6.12:1；用户自己的消息仍白底 `#FFFFFF`/`#D8D5CC`/`#1E2126`；失败/撤回态不变。**暗色 token 未改动**：CDP 实测四方暗色 fill/border/name 与改前逐项相同。
- **追加项 B（动效）**：Toast 堆叠（自写 store + 真弹簧 rAF，stiffness 380 / damping 34 / mass 1、+12px 入场、271ms 内静止；300px 卡、圆角 20、最多 3 张、peek 14px/gap 10px、220ms `cubic-bezier(0.4,0,1,1)` 右滑 60px 退出；聊天路由上抬 84px 避开发送键）；新消息入场 170ms `opacity + translateY(4px)`（只有「接在上一屏最后一行之后」的新行播放，选择器抽成 `lib/message-entrance.ts` 并被 7 条单测锁定）；路由 200ms 淡入；按钮 150ms 颜色 + 70ms `scale(0.98)` active；发送/加载 opacity 脉冲 + HUD 状态 180ms 淡入。全部 sub-300ms、只用 transform/opacity、无 `transition: all`、无 `scale(0)`、无 `ease-in`；`prefers-reduced-motion` 下保留 opacity、去掉位移（实测 `chat-msg-enter-fade` / `route-fade-in` 为 none）。
- **Toast 真实来源**：任务详情/任务检查器的复制动作由常驻 Notice 改 toast、附件下载成功、群聊归档/恢复成功（失败仍留内联 Notice）。
- **验证**：`npm run typecheck` PASS；`npm test` **165/165 PASS**（新增 `test/toast.test.ts` 6 条、`test/message-entrance.test.ts` 7 条）；`npm run build` PASS；CDP（本地 dist，1440×900 与 1024×768，亮+暗）浅色气泡/暗色回归/toast 堆叠与淘汰/自动消失/路由淡入/按钮时长/reduced-motion/侧栏 32px 全部按上表通过，控制台 0 异常。
- **证据**：`docs/design/evidence/phase-b-2026-11-25/`（+`phase-b-metrics.json`）、`docs/design/evidence/motion-light-bubbles-2026-11-25/`（+`motion-light-bubbles-metrics.json`）。
- **未做**：未安装/替换 `app.asar`（只在本地 dist 构建上验证）、未 electron-builder、未 push、未重启引擎；新消息入场没有靠真实群聊新消息触发（选择器有单测、CSS 动画经 CDP 确认）。

## XI 2026-11-25：GUI 追加项 C（像素溶解主题切换）

> 执行：dsh（引擎内任务，未重启引擎、未装 app.asar）；分支 `gui/group-chat-upgrade`，基线 `d2a4e2b`（Phase B + 追加项 A/B）。范围仅 `gui/` 与设计文档，未碰后端 `src/`。

- **落点**：导航轨底部原有主题按钮槽位（不新增入口）。新增 `components/ThemeToggle.tsx`、`lib/useReducedMotion.ts`（ToastStack 的同一 hook 抽出共用，行为不变），`GlobalNav.tsx` 换掉 `AppIconButton`，`brand.css` 新增 §14。
- **形态**：52×28 胶囊轨道 + 22×22 圆角滑块；亮色白滑块靠右、像素太阳（17 个 2px 方块，`#C2681F`）+ 右上暖橙辉光；暗色半透明滑块靠左、像素月亮（18 个方块，`#CFD8E6`）+ 底部冷蓝辉光。像素图自绘，未复制参考素材。
- **动效**：旧图标像素按 `(|x−3|+|y−3|)×10ms` 外圈先散、`opacity` 1→0（0–308ms）；336ms 主题翻转 + 滑块 420ms 位移；新图标像素在散开位置无过渡落位后释放回位（enter 354ms→idle 409ms）；辉光 420ms 交叉淡入。逐帧实测整体静止 **708ms（亮→暗）/ 714ms（暗→亮）**，在 700–900ms delight 例外内；只动 transform/opacity、全部为可打断的 transition；无 `transition: all`（唯一 `all` 是 UA 默认 0s）、无 `scale(0)`、无 `ease-in`。
- **reduced motion**：直接切换，`transition-duration: 1e-05s`、像素 `transform: none`，无位移无溶解（点击后 120ms 内主题已翻转）。
- **可访问性**：`role="switch"` + `aria-checked`，名称固定「深色模式」（不再按方向换名），`title="切换主题"`，52×28 命中区 + `:focus-visible` 环；Enter 实测可切换且焦点保持。
- **回归**：Phase B 全页证据重采（阅读列 800、移除按钮 28×28、抽屉 `aria-modal`/0.18s、保存键 70/128/118px、文件页 4 列、说明条 5.06:1 亮 / 5.16:1 暗）与 §6 一致；浅色气泡 fill/名字对比度不变（muse 8.99 / dsh 6.58 / claude 5.45 / user 16.14）；toast 仍最多 3 张（0/−14/−28px、z 10/9/8）、4s 自动消失、reduced-motion 下 `animation: none`；控制台 0 error / 0 exception。
- **验证**：`npm run typecheck` PASS；`npm test` **165/165 PASS**；`npm run build` PASS（仅既有 chunk 体积告警）。证据 `docs/design/evidence/motion-light-bubbles-2026-11-25/`（新增加 `theme-switch-frames.json`、`motion-regression-check.json`、主题开关亮/暗与 8 张溶解帧、toast 栈截图），Phase B 截图与 metrics 已按最新 dist 重采。
- **未做**：未安装/替换 `app.asar`、未 electron-builder、未 push、未重启引擎、未改 env/token/Task Scheduler、未删生产数据；未碰后端 `src/`、P1-4 旧版 HUD 行为、Token 层、暗色气泡配色。
- **第 4 步取舍**：页面背景淡入试过全页颜色过渡版本，实测主线程阻塞约 2s（基线 73 帧/1.2s；带过渡 17 帧/1.4s、最长帧间隔 2012ms；屏蔽后 66 帧、最长 150ms），已回退，保持主题瞬时切换；理由与数据在 `docs/design/PHASE_A_IMPLEMENTATION.md` §10.2。

## XII 2026-11-25：交叉评审 后端 D3/D4/D5（93dfbe9）

> 执行：dsh（引擎内评审任务，只读 + 测试验证）；仓库 `C:\Claude\agent-workbench`，分支 `gui/group-chat-upgrade`。评审对象 `93dfbe9`；其后仅 `d793cf5`（测试夹具）与 GUI/设计文档提交，`git diff --stat 93dfbe9 HEAD -- src` 为空，故当前代码即被评审代码。**总 verdict：PASS**（两项非阻断观察，见下）。

- **D3 PASS — 重复 summary 已消除**：`src/messages.js` `_routeFinishedTask` 在 `taskReplyFrom`（按 `reply_to`）之外，用 `listMessages({ taskId, chatId: replyChatId, limit: 1 })` 做 `(task_id, chat_id)` 去重：任务已在 origin 群发过任意消息就标记 origin `answered`、记 `already answered by this task ... no auto-reply` 并跳过 auto-summary。正常路径（任务未发言）仍由 D1 用例覆盖（`test/phase6-defects.test.js:76`，结论照旧进群），D3 新用例断言同一 task 在该群仅 1 条消息、日志无 `auto-reply ... done`。**观察（取舍，非缺陷）**：去重按行存在性而非“是否已向用户可见”，任务若先发过进度消息（或 `held`/被 `recall` 的行），最终 summary 会被抑制——这正是审计 §D3 建议的“同一任务同一群只自动补一次”，但属于行为口径，需在验收时知晓。
- **D4 PASS（带残余限制）— 最小间隔节流不再永久吞事件**：`wake_events.throttle_reason`（schema v9）区分 `min_interval`/`daily_*`；`WakeService.replayThrottled()` 由 `_sweep()` 调用（在 unread-@ 检查之前），仅重放 `reason='min_interval'` 的事件，且重新走 `_handle` 的全部门禁（`AGENT_AUTO_DELIVER`、per-chat 开关、kind、活跃任务、日配额）；后续事件已覆盖时标 `merged`；日配额不重放。评审探针确认：窗口内 `_sweep()` 不派发、窗口后 `_sweep()` 派发（scheduler.calls 1→2）、daily 节流 `replayThrottled()` 返回 0 且行保持 `throttled`。**残余限制（非回归）**：重放查询限定 `created_at >= now - (minInterval + max(60s, wakeSweepMs))`（默认约 11 分钟），引擎停机/重启跨过该窗口的 `min_interval` 节流行仍不会被重放（修复前是永久卡住，故仍是改善）；探针把事件做旧 30 分钟后 `replayThrottled()` 返回 0、状态仍 `throttled`。
- **D5 PASS — logs seq 冲突不再崩引擎、不丢日志**：`src/store.js` `appendLog` 用 `errcode===1555` 或 `UNIQUE constraint failed: logs.` 识别冲突，回退单条 `INSERT ... SELECT COALESCE(MAX(seq),0)+1`（SQLite 整语句持写锁）；非 logs 冲突仍抛出。现有回归用 2 个 `Store` 抢 1 个 seq；评审补充 3 连接、连续抢占 2 个 seq 的探针：返回 seq `[4,5]`、库内 seq `1..5` 连续、5 行一条不丢、无异常。
- **schema v9 迁移**：模拟 v8 库（删 ledger 9 行 + drop index/column）重开自动升到 v9，`throttle_reason` 列与 `idx_wake_events_throttle_replay` 索引均补齐。**观察（低，非阻断）**：ledger 里 v9 的 inverse `ALTER TABLE wake_events DROP COLUMN throttle_reason;` 在索引存在时会失败（SQLite 不允许 drop 被索引列，报 `error in index ... no such column: throttle_reason`）；当前无回滚脚本消费该 inverse（`test/rea-phase5.test.js` 只校验 v8），不影响运行时；若要可回滚，inverse 应先 `DROP INDEX`。
- **验证**：后端 `npm run typecheck` 60 文件 0 失败；`npm test` **161/162**，唯一失败为既有环境性 P0-1 `security-isolation` TEMP 路径断言（`test/security-isolation.test.js:285`，`.tmp-sandbox` 工作区路径），与 93dfbe9 无关；无新增失败。评审探针在 `workspace/dsh-review-d3d4d5/`（gitignored）。
- **约束核对**：未改业务代码、未安装/替换 `app.asar`、未 push、未重启引擎、未改 env/token/Task Scheduler、未删生产数据；本次仅追加本文件与 `DAILY_LOG.md`。

## XIII 2026-11-25：交叉评审复跑（93dfbe9 独立复验）

> 说明：同一评审任务的第二轮。第一轮已落文档提交 `7d1d341`（群消息疑被 epoch 预算丢弃，Muse 侧只看到 `d793cf5`）；本轮由 dsh 独立复验并补证据，**总 verdict 不变：PASS**，D4 仍带非阻断残余风险。评审对象 `93dfbe9`；`git diff --stat 93dfbe9 HEAD -- src` 为空（其后仅 `d793cf5` 测试夹具与 GUI/设计文档），当前代码即被评审代码。

- **D3 PASS（复验三条路径）**：① 正常路径——任务未在群内发言 → 结论照常进群（与 D1 用例一致）；② 越界抑制——任务只在**另一个群**发言时，origin 群仍收到 summary（去重按 `(task_id, chat_id)`，未跨群误伤）；③ 幂等——同一 task 重复调用 `onTaskFinished` 仍只有 1 条消息。**边界观察（低，非阻断）**：任务在 origin 群唯一那条发言被撤回后，去重按行存在性仍判「已发言」，结论不再补发，群里只剩「（此消息已撤回）」；撤回窗口 2 分钟且仅作者/群主可撤回，实际触发面很小。
- **D4 PASS（带残余风险，非阻断）**：逐分钟扫描实测重放机会窗口宽度≈**一个 sweep 周期**。事件在「上一 run + 最小间隔」后即可重放，但重放查询 lookback = 最小间隔 + `max(60s, wakeSweepMs)`（默认约 11 分钟）；稳态每分钟 sweep 恰好能接住（实测第 10 分钟 `_sweep()` 派发 1 次、此前各分钟 0 次）；若某次 sweep 被跳过超过一个周期（引擎停机/重启跨越），事件仍会永久停在 `throttled`（实测一次 12 分钟停顿后不再重放，后续 sweep 也救不回来）。门禁复验：run 活跃时重放跳过、run 结束后下一次 sweep 派发；唤醒开关关闭时事件转 `disabled` 且不派发；后续事件已 merged 时旧行转 `merged` 且不派发。**建议（非阻断）**：lookback 放宽到如 `max(2h, minInterval * 6)`——重放本身会重走 `_handle` 全部门禁，放宽不引入重复 run。
- **D5 PASS（跨进程实测）**：4 个**真实进程**各写同一 task 50 行 → 200 行、seq 1..200 连续、无异常、无丢行、无重复行（审计里的崩溃场景正是跨进程）；进程内 4 连接 120 行同样连续。非 logs 约束仍照常抛出（`appendLog(null, ...)` 报 `NOT NULL constraint failed: logs.task_id`），证明只吸收 logs seq 冲突；显式事务内的冲突也能重试成功（`BEGIN … COMMIT` 正常）。冲突识别与驱动真实报错逐字一致：`UNIQUE constraint failed: logs.task_id, logs.seq`（errcode 1555）。
- **schema v9（生产库快照实跑）**：用 `VACUUM INTO` 取生产库一致性快照（848 MB、logs 1,418,011 行、wake_events 108 行）后打开：v8 → v9 自动迁移，`throttle_reason` 列与 `idx_wake_events_throttle_replay` 索引补齐，六张表行数完全不变，`quick_check ok`，耗时 1.33 s。**部署提示**：当前生产库仍是 v8（引擎未重启，修复尚未生效），重启后首次启动即执行本次已验证的迁移；5 条修复前遗留的 `throttled` 行 `throttle_reason` 为 NULL，不会被重放（符合预期）。
- **验证**：后端 `npm run typecheck` 60/0；`npm test` **161/162**，唯一失败仍为既有 P0-1 `security-isolation` TEMP 路径环境项。探针在 `workspace/dsh-xr2/`（gitignored）。
- **约束核对**：只读 + 测试验证；仅追加本文件与 `DAILY_LOG.md`；未改业务代码、未安装/替换 `app.asar`、未 push、未重启引擎；生产库只做只读快照，未写生产数据。

## XIV 2026-11-25：交叉评审 前端 Phase B + 动效 + 主题切换（d2a4e2b / 51c013c / c355284）

> 执行：claude（引擎内评审任务，只读 + 测试验证）；仓库 `C:\Claude\agent-workbench`，分支 `gui/group-chat-upgrade`，HEAD `c355284`。评审对象 `d2a4e2b`（Phase B + 浅色气泡 + 动效）、`51c013c`（像素溶解主题切换）、`c355284`（仅文档回滚记录）。`gui/src` 自 `c355284` 起无后续改动。**总 verdict：PASS**（一项非阻断时序观察，见末尾）。

- **P2 逐项 PASS**：P2-1 说明条 live 5.06:1（亮）/ 5.16:1（暗）；P2-2 关于页「本地 v0.1.0 · 远端 尚未检查 · 频道 稳定」，不再同时宣称 0.2.0 最新；P2-3 文件页 1440 下 4 列、群聊改工具条下拉、原 240px 侧列已移除、卡片动作一行；P2-4 `.content` 为 flex 列、空态居中（discover centerY 326/900=36%）；P2-5 按审计「本阶段记录、不强制实现」未做窗口化；P2-6 任务表首屏 40 行 +「显示更多 40 条」；P2-7 日志 live 12px / `max-height 520px` / `resize:vertical` / `overflow-wrap:anywhere`，并有 all/out/warn/system 筛选、搜索、复制日志；P2-8 三级按钮，保存键 70/128/118px 紧凑，1440 视口内每屏 1 个 primary（邀请码 primary 在 y≈1305，折叠外）；P2-9 关于页可见 h1（24px）且唯一；P2-10 抽屉 `aria-modal="true"`、180ms transform/opacity、Tab 圈定、Esc 关闭、焦点归还触发按钮，头部「…」菜单键盘完整；P2-11 `.chat-reading` live 800px；P2-12 设置/关于有 `is-selected` + `aria-current="page"`；P2-13 统一 `EmptyState`/`LoadingState`（7 处引用）；P2-14 头像 `--avatar-ink` 中性底（live `rgb(30,33,38)` / `rgb(245,243,238)`），不再消费引擎身份色，移除键 28×28。
- **浅色气泡 PASS**：live 四方 fill/border 分别为 muse `#E9E3D6`/`#D1C9B6`、claude `#F7E3D2`/`#E0BFA3`、dsh `#E2EBF3`/`#B6C8D9`、user `#FFFFFF`/`#D8D5CC`，均 1px solid；名字色对比度 8.99 / 5.45 / 6.58 / 16.14（≥4.5:1）。暗色 token 与 `bf0ef7d` 逐字节一致，live 仍为 `#1B1D20` 等；失败态排除、撤回态保留虚线。
- **动效 PASS**：Toast 常量 380/34/1、最多 3、peek 14、gap 10、退出 220ms `cubic-bezier(0.4,0,1,1)` +X60、4s 自动消失（`lib/toast.ts` + 单测 + 现有证据）；新消息入场 170ms 且仅追加到尾部的行触发（`message-entrance` 7 单测）；路由淡入 live 50ms 时 opacity 0、350ms 时 1（`route-fade-in 0.2s`）；按钮 150ms 颜色 / 70ms active `scale(0.98)`；发送/加载 opacity 脉冲；HUD 状态 180ms。无 `transition: all`、无 `scale(0)`、无 `ease-in`（新增部分）；各段均有 `prefers-reduced-motion` 覆写。
- **主题切换 PASS**：live 亮→暗 flip 342ms、暗→亮 331ms，像素数 18/17、滑块 0↔24px、冷/暖辉光互换；`role="switch"` + `aria-checked`，焦点保持。reduced-motion 用全新会话（模拟媒体 + reload）复验：点击后 120ms 内主题已翻转、phase idle、`transition-duration: 1e-05s`、像素 `transform: none`。
- **c355284 回滚核查**：回滚的是「主题切换时页面背景颜色淡入」（追加项 C 第 4 步），**不是**路由淡入；路由淡入仍存在并 live 验证通过。回滚理由（全页颜色过渡把主线程卡约 2s）与本次观察一致——主题翻转本身就有约 160ms 的重渲染停顿，颜色过渡放大后回退合理，不影响验收。
- **P1-4 旧版 HUD 未动**：`bf0ef7d..HEAD` 对 HUD 仅新增状态 key 与 180ms 状态淡入；悬浮卡 live 仍 `left:104px`、`pointer-events:none`、无延迟/重定位逻辑。
- **验证**：`npm run typecheck` PASS；`npm test` **165/165 PASS**；`npm run build` PASS（仅既有 chunk 体积告警）。CDP 在运行中的本地 `gui/dist`（9222）以 `Emulation.setDeviceMetricsOverride` 实测 1440×900 与 1024×768、亮+暗：无横向溢出、控制台 0 error / 0 exception。独立证据与 live 指标：`docs/design/evidence/phase-b-review-2026-11-25/`。
- **观察（非阻断）**：主题切换用 `transitionend` 端到端实测静止在 **913ms（暗→亮）/ 930ms（亮→暗）**，略高于 900ms 上限，也高于文档的 708/714ms（后者疑似只统计像素阶段，未计滑块/辉光）。功能与观感无问题；若要严格落在 700–900ms，可把滑块 420ms 缩到 ~380ms 或缩短 idle 延时，或把验收口径改成「像素阶段 700–900ms」。Toast 未再经 UI 独立触发（现有真实生产者都会写剪贴板/下载文件），以单测 + 代码常量 + dsh 证据核对。
- **约束核对**：只读 + 测试验证；仅追加本文件、`DAILY_LOG.md` 与评审证据；未改业务代码，未安装/替换 `app.asar`、未 electron-builder、未 push、未重启引擎；未碰后端 `src/`、Token 层、暗色气泡配色、P1-4 HUD。
- **回执说明**：群结论卡被 epoch 3 的消息预算挡住（`reached the agent message budget (20)`），未能在群里发出；以本节与 task_status 为准。

## XV 2026-11-25：交叉评审复跑 前端 Phase B + 动效 + 主题切换（独立复验）

> 说明：同一评审任务第二轮。第一轮文档已落 `96ff4f8`（XIV 节），群消息被 epoch 预算挡住；本轮独立复验并补 `docs/design/evidence/phase-b-review2-2026-11-25/` 证据。评审对象仍为 `d2a4e2b` / `51c013c` / `c355284`；`git diff --stat c355284..HEAD -- gui/` 为空，当前 `gui/` 即被评审代码。**总 verdict 不变：PASS**（三条非阻断观察，见末尾）。

- **P2 复验 PASS**：P2-1 说明条 live `rgb(95,101,110)` / `rgb(232,239,243)` = **5.06:1**（暗 `rgb(146,152,161)` / `rgb(28,40,51)` = **5.16:1**）；P2-2 关于页「本地 v0.1.0 · 远端 尚未检查 · 频道 稳定（stable）」且全页唯一 h1；P2-3 文件页 1440 下 4 列（299px×4）、工具条内 1 个 picker、无旧侧列、卡片动作 `flex-direction:row`、卡片等高 183px；P2-4 `.content` 为 flex 列；P2-5 按审计「仅记录」未做窗口化；P2-6 首屏 40 行 +「显示更多 40 条」；P2-7 日志 live 12px / `max-height:520px` / `resize:vertical` / `overflow-wrap:anywhere` / 等宽；P2-8 保存键 70/128/70px（secondary/primary/secondary），无全宽灰底；P2-9 可见 h1 24px；P2-10 抽屉 `aria-modal="true"`、`panel-in-right 0.18s`、打开后焦点在抽屉内、Esc 关闭且焦点回到「查看成员」；P2-11 `.chat-reading` live 800px；P2-12 设置/关于 `is-selected` + `aria-current="page"`；P2-13 `EmptyState`/`LoadingState` 已被各页引用；P2-14 头像中性底 `rgb(30,33,38)` / 字色 `rgb(245,243,238)`，移除键 28×28。
- **浅色气泡 PASS**：live fill/border 为 muse `rgb(233,227,214)`/`rgb(209,201,182)`、claude `rgb(247,227,210)`/`rgb(224,191,163)`、dsh `rgb(226,235,243)`/`rgb(182,200,217)`、user `rgb(255,255,255)`/`rgb(216,213,204)`，均 1px；独立重算名字对比度 **8.99 / 5.45 / 6.58 / 16.14**（全部 ≥4.5）。暗色 token 与 `bf0ef7d` 一致，live 仍 `#1B1D20` 等。
- **动效 PASS**：Toast 经真实 UI（任务详情「复制任务 ID」）连点 4 次 → 栈内 **3 张**，index 0/1/2、transform `0 / -14px·0.96 / -28px·0.92`、z 10/9/8、卡宽 300、圆角 20、min-height 64、4s 后归零；弹簧常量 380/34/1、+12px、250ms 硬停。新消息入场 170ms（选择器 7 单测）；路由淡入 40ms 时 opacity 0.76、`route-fade-in 0.2s`；按钮 150ms 颜色 / 70ms `scale(0.98)`；发送/加载 opacity 脉冲；HUD 180ms。新增 CSS 无 `transition: all`、无 `scale(0)`、无 `ease-in`、无渐变/backdrop-filter；新增 keyframes 无 layout 属性。
- **主题切换 PASS（时长口径观察仍在）**：干净 rAF 采样亮→暗 flip 334ms、暗→亮 323ms；端到端静止 **903ms / 881ms**（另一次带截图负载 949/899ms）。像素 opacity 1→0、散开位移、重组、冷/暖辉光互换均实测；`transition-property` 仅 `transform` / `opacity`。reduced-motion 在媒体状态稳定后复测：flip **27ms**、phase 保持 `idle`、`transition-duration:1e-05s`、像素 `transform:none`（首次 351ms 是模拟媒体与 React 状态竞态，非实现问题）。键盘 Enter（rawKeyDown+char+keyUp）可切换且焦点保持；`role="switch"` + `aria-checked`。
- **c355284 回滚核查 PASS**：`grep is-theme-crossfade` 无代码残留；回滚的是主题切换的「页面背景颜色淡入」，路由淡入未回滚且 live 通过。回滚理由（全页颜色过渡主线程约 2s）与主题翻转本身约 160–215ms 的重渲染停顿方向一致。
- **观察（非阻断，三条）**：① 主题切换端到端 881–903ms（负载下 949ms），处于 700–900ms 上限/略超；文档 §10.2 的 708/714ms 只统计像素阶段，未计滑块/辉光尾部。② 约 100ms 内二次点击只产生一次切换（`OUT_MS` 计时器被重启，第二次 toggle 意图被丢弃），验收未规定连点语义。③ reduced-motion 下 Toast 入场为 `animation:none`（直接出现），而 `ToastStack` 注释写「保留 opacity 交叉淡入」——行为可接受，属注释/实现口径不一致；另 `.files-page__upload-fill` 的 `width` 过渡来自 Phase 4 `f7ce53f`，非本批提交，严格读「禁 layout 动画」时属既有例外。
- **验证**：`npm run typecheck` PASS；`npm test` **165/165 PASS**；`npm run build` PASS（仅既有 chunk 告警）。CDP 9222 对本地 `gui/dist` 实测 1440×900 与 1024×768、亮+暗：1024 侧栏 32px、`overflowX=0`、控制台 0 error / 0 exception。证据：`docs/design/evidence/phase-b-review2-2026-11-25/`（13 张截图 + `review2-metrics.json` / `review2-toast-console.json` / `review2-misc.json`）。
- **约束核对**：只读 + 测试验证；仅追加本文件、`DAILY_LOG.md` 与新证据；未改业务代码，未安装/替换 `app.asar`、未 electron-builder、未 push、未重启引擎；未碰后端 `src/`、Token 层、暗色气泡配色、P1-4 HUD。CDP 打开会话可能推进当前 GUI 身份的已读游标（产品既有行为，见审计 §3），未发送消息、未创建任务、未保存设置。

## XVI 2026-11-25：收尾修复 GUI 重装 + CDP 验收

> 执行：claude（引擎内安装任务）；仓库 `C:\Claude\agent-workbench`，分支 `gui/group-chat-upgrade`，HEAD `bdc4c32`（已跟踪树干净）。目标：把 Phase B + 追加项 A/B/C 装进安装版 `app.asar`，并在安装版上做 CDP 验收；引擎不重启（由 Muse 外部执行）。

- **部署前基线**：生产库在线快照 `data/backups/workbench.db.pre-cleanup-2026-11-24T19-19-31-354Z.bak`，855,891,968 B，sha256 `c924085f2e77356033c672aac19be1a758be5e3cdf564319c92768fe6c327c85`（`VACUUM INTO`，`quick_check ok`）。库仍为 schema v8（versions 1–8；v9 未应用）。引擎 PID 8048，启动于 2026-11-24T10:06:28Z，`/health` 200；未重启。
- **构建**：`cd gui && npm run build` PASS（5945 modules；`dist/assets/index-w-SxX6Lp.js`、`index-3k_-WxxX.css`）。
- **安装**：`@electron/asar` 3.4.1 离线重打包已安装 `app.asar`（12,264 条目；仅替换 `dist/` 11 项、`dist-electron/` 8 项、`package.json`；node_modules 12,241 项原样）。新包 **86,190,549 B**，sha256 `422ac445c361cb68827f4a6101d67cae65da9c50771b57f4cbf5f514f6530349`；旧包 86,179,311 B（sha256 `fd8c3f9a…`）备份为 `resources/app.asar.pre-cleanup-2026-11-24T19-20-14-080Z.bak`。安装后磁盘 sha256 与新包一致。
- **验证对象澄清**：部署前 9222 上是仓库 `gui/` 的 dev 构建（`electron.exe .`，app-path=`gui`），不是安装版。已停止该实例，改用安装版 `%LOCALAPPDATA%\Programs\agent-workbench-gui\Agent Workbench.exe --remote-debugging-port=9222` 启动；CDP target 为 `file:///…/resources/app.asar/dist/index.html#/chats`，确保验收的是安装包而不是本地 dist。
- **Phase A 原有项（安装版 live）**：欢迎态 4 张最近会话卡 + `23 个群聊` 元信息；字标两行 Agent / Workbench；收件箱 23 条 `.inbox-row` + 23 行 6 列唤醒表（grid，该页按设计无 HTML `<table>`）；成员抽屉 4 行、头像中性底 `rgb(30,33,38)` / 字色 `rgb(245,243,238)`、无 inline 身份色、移除键 28×28、`aria-modal=true`；群聊设置 `.chat-settings-page__grid` 为 grid（1440 下 2×420px、6 卡）、唤醒 meta 4 列 grid、保存键 70/128/70px；1024×768 侧栏 32px、collapsed、4 卡、`overflowX=0`（亮+暗）。HUD 旧行为：`left:104px`、无 inline left、`animation-name:none`、`pointer-events:none`，focus 立即出现，hover 100ms 已出现，离开 80ms 仍在、400ms 消失。
- **浅色气泡**：四方 live fill/border 均可见且 1px solid（muse `#E9E3D6`/`#D1C9B6`、claude `#F7E3D2`/`#E0BFA3`、dsh `#E2EBF3`/`#B6C8D9`、user `#FFFFFF`/`#D8D5CC`）；名字在填充上对比度 **8.99 / 5.45 / 6.58 / 16.14**。暗色 fill 实测 `#1B1D20` / `#241D19` / `#1A1F26` / `#202226`，名字对比度 10.34 / 5.60 / 5.40 / 6.04；暗色 token 未变。
- **动效**：Toast 连点 4 次 → 3 张（`0 / -14px·0.96 / -28px·0.92`、z 10/9/8、宽 300/288/276、圆角 20、min-height 64、视口内），4s 归零；路由 `route-fade-in 0.2s cubic-bezier(0.22,1,0.36,1)`，60ms 时 opacity=0；消息入场 live 注入演示节点：`.chat-msg--enter` = `chat-msg-enter 0.17s`、`translateY(4px)→0`，60ms 时 opacity=0.826；reduced-motion 为 `chat-msg-enter-fade`、无 transform、瞬时。未向生产库写消息。
- **像素溶解主题切换**：干净 rAF 采样（不夹截图）：暗→亮 flip **354ms**、亮→暗 **337ms**；滑块 0↔24px、740ms 内落到终位；像素 opacity 最低 0（散开）、phase out→enter→idle、冷暖辉光互换；亮/暗终态为像素太阳/月亮（放大截图）。降级：`prefers-reduced-motion` 下 flip 31ms、phase idle、无位移。连拍截图（140/330/520/760ms）与逐帧时序存证据。
- **控制台**：0 exception / 0 log error / 0 console error。
- **待引擎重启后复验**：引擎启动早于 `93dfbe9`（2026-11-25 01:02:32 +0800），D3/D4/D5 与 schema v9 未生效（生产库仍 v8），P1-8 标题去 JSON 化与 P1-10 状态收敛同属后端。本任务不重启引擎，故这些项**不标 PASS**。P1-8 抽查 43 行任务未见 `<agent_reply>`/裸 JSON 标题，但不能据此认定修复已上线。
- **证据**：`docs/design/evidence/cleanup-deploy-2026-11-25/`（14 张视图截图、10 张主题溶解帧/终态放大，`cleanup-metrics.json`、`theme-switch-timing.json`、`message-entrance.json`、`backend-pending.json`）。
- **约束核对**：未重启引擎、未 push、未 electron-builder、未改 `engine.env`/GUI token/Task Scheduler、未删生产数据（仅 `VACUUM INTO` 备份）；未发送群消息、未保存设置；CDP 打开会话可能推进已读游标（既有行为）。为验收安装包，停止了旧的仓库 dev GUI 实例并以安装版重启，引擎进程未受影响。
- **回执说明**：群结论卡被 epoch 3 的 agent 消息预算（20 条上限）挡住（`chat epoch 3 reached the agent message budget`），未发出；verdict 以本节与 task_status 为准。

## XVII 2026-11-26：D4 残留修复 — 重放 lookback 放宽

> 执行：claude；仓库 `C:\Claude\agent-workbench`，分支 `gui/group-chat-upgrade`，起点 HEAD `7bd7ceb`。任务：只修 D4 残留（重放窗口过窄导致长时间暂停后事件永久被节流）。

- **改动**：`src/wake.js` 的 `replayThrottled()`，重放 lookback 由 `minInterval + max(60s, wakeSweepMs)`（默认约 11 分钟）改为 **`max(2h, minInterval × 6)`**（默认 120 分钟）。回放仍重新过全部闸门（开关、活动任务、日上限、后续事件 supersede），放宽查询窗口不会绕过限额。
- **范围**：只动 D4。未动 toast 注释口径、未动主题切换时长（老大只定修 D4）；未碰前端文件（dsh 同期做玻璃 + 加载模式）。
- **测试**：`test/rea-phase3.test.js` 新增两例——90 分钟无 sweep 仍重放（超出旧窗口、在 2h 内）、130 分钟（超出 2h）不重放（钉住上界）。D4 相关 3/3 通过。
- **验证**：`npm run typecheck` 0 错（60 文件）；`npm test` 164 例 / 163 过 / 1 失败，唯一失败为既有 P0-1 环境项（仓库根 `workbench.env` 可读），与基线一致。
- **文档**：`docs/testing/D4_REPLAY_LOOKBACK_FIX.md`。
- **状态**：待交叉评审；未安装/替换 `app.asar`、未 push、未重启引擎、未动 `engine.env`/token/Task Scheduler。

## XVIII 2026-11-26：玻璃 + 加载模式落地（dsh）

> 执行：dsh；仓库 `C:\Claude\agent-workbench`，分支 `gui/group-chat-upgrade`，起点 HEAD `80db814`。决定来源：老大 2026-11-26 17:04 定。范围只在 `gui/` + 设计文档；**不安装**，等交叉评审 + 老大点头。

- **玻璃 token**：`gui/src/styles/brand.css` 新增 `--glass-filter: blur(28px) saturate(170%)`、`--glass-fill`（暗 `rgb(255 255 255 / 10%)` = 配方原值；亮 `rgb(255 255 255 / 62%)`——10% 在 `#F5F3EE` 纸底上不可见）、`--glass-ring`（暗 `inset 1px 1px 0 #fff8`，亮 `rgb(255 255 255 / 95%)`）、`--glass-fill-hover`（暗 `16%` 白 = 比静止态更亮，亮 `#e7e3d9` = 产品既有暖色 hover）。落点：`.nav-rail`、`.chat-sidebar`、`.section`/`.panel`/`.rail-card`、`.executor-card`、`.screen-card`、`.chat-recent__card`、`.file-card`；缺 `backdrop-filter` 时 `@supports` 退回 `--surface` + `--elev-1`。实测底色：暗 ≈ `#212223`、亮 ≈ `#FBFAF8`；正文/次要对比度 14.3 / 5.0（暗）、15.5 / 5.6（亮）。
- **折射（第 5 步）**：`gui/index.html` 零尺寸 SVG `#workbench-glass-refract`（feTurbulence `baseFrequency="0.015 0.03"`、numOctaves 2 + feDisplacementMap `scale="8"`），**只**用于 `.glass-lock` 锁定遮罩（空图层，不扭曲自身文字）；卡片/侧栏停在"模糊 + 叠白 + 亮边"四步。
- **锁定/受限态现状**：渲染器内**没有**真实锁定 UI（composer 禁用态与任务 BLOCKED 只是状态文案，不是遮罩），故交付可复用样式 + 与原型同构的并排演示证据；真实入口待 Muse 确认（加一行 class 即可）。
- **加载模式**：新增 `Skeleton.tsx`（聊天列表/消息流占位；`.skeleton__sweep` 1500ms、只动 transform、reduced-motion 停）、`ProgressBar.tsx` + `lib/progress.ts`（`scaleX` + 600ms `cubic-bezier(0.33,1,0.68,1)`、只进不退，替换 `AttachmentBar` 旧 width 动画并删除 `.attach-item__progress`）、`BlurUpImage.tsx`（14px blur + opacity 0.55 → 清晰，300ms `cubic-bezier(0.16,1,0.3,1)`，接附件缩略图/文件卡/消息图）。
- **未动**：气泡（CDP 实测 `backdrop-filter: none`）、HUD（`hud.css` 零改动，新增测试断言禁止玻璃 token）、底色 `#090a0b`/`#f5f3ee`、后端 `src/`、Token 生成层（`brand-theme.mjs` / `brand.generated.css` 未改；玻璃 token 与既有 `--surface` 一样写在 `brand.css`）。`gui/src` 仍 0 处渐变。
- **验证**：`npm run typecheck` 0 错；`npm test` **181/181 PASS**（新增 `glass-loading.test.ts` 10 条与 `progress.test.ts` 4 条契约断言）；`npm run build` PASS（仅既有 chunk 告警）；CDP（headless Edge + vite preview 跑 `gui/dist`，mock `window.workbench`）0 exception / 0 error，逐张 probe 记录主题/路由/玻璃计算值/骨架行数/气泡 backdrop。
- **取证方式**：每张截图一个全新 headless Edge 进程。复用同一 tab 时 CDP 会读到上一份文档（前两次取证出现主题/路由错位），改用逐图新进程 + "主题/路由/mock/内容就绪"四条件等待后重拍；`glassNav`/`glassCard` 全为 `blur(28px) saturate(1.7)`。
- **证据**：`docs/design/evidence/glass-loading-2026-11-26/{before,after}/`（前 7 张、后 13 张 + `capture-{before,after}.json`）；说明文档 `docs/design/GLASS_LOADING_2026-11-26.md`。
- **已知取舍**：① 纯平底色上 blur 没有可模糊的内容，玻璃的可见差异来自叠白 + 亮边（按要求未换柔光底）；② 卡片多时 `backdrop-filter` 是持续合成开销，未做视口裁剪；③ headless 报告 `hover: none / pointer: coarse`，`:hover` 规则在取证环境不匹配，hover 只做静态核对（规则 + token + 对比度），未出图。
- **状态**：待交叉评审 + 老大点头；未安装/替换 `app.asar`、未 electron-builder、未 push、未重启引擎、未动 `engine.env`/token/Task Scheduler；未触碰运行中的安装版 GUI。

## XIX 2026-11-27：Phase 1 P0 修复 — R1 槽泄漏 / R2 空结果 / R3+R4 取消收敛

> 执行：claude；仓库 `C:\Claude\agent-workbench`，分支 `gui/group-chat-upgrade`，起点 HEAD `8d6a69c`（审计基线 `76e1194`，产品代码未变）。决定：Q1=B、Q2=C（老大 2026-11-27 13:00 已确认）。只改本地分支，未 push、未重启引擎、未安装 `app.asar`、未动 `engine.env`/token。

- **1.1 R1 并发槽泄漏**：`launch()` 拆出 `_launch()`，外层 `try/catch → _failLaunch()`（日志 + 杀子进程 + `finish(FAILED)`）；`_failLaunch` 自身全兜底，store 也坏时走 `_abandonLaunchSlot()` 强制清槽；`pump()` 再包一层最后防线。验收探针：前 4 个任务在 try 前抛错，全部 FAILED，第 5 个仍被调度并 WORKING。
- **1.2 R2 空结果判成功（Q1=B）**：`finish()` 现在要求执行器显式 result 且 summary 非空；缺失/空白 → `FAILED` + `blocker=no_result`，不显示 COMPLETED，消息层把原消息标 failed、不发自动回复。非空结果仍 COMPLETED。dsh 无独立结束标记的残留已写入文档。
- **1.3 R3 队列取消**：queued 分支补 `_failTaskDeliveries()`（非 visible 投递标 `failed`/`cancelled`）并调用 `messages.onTaskFinished()`，原消息不再永久停在 delivered。
- **1.3 R4 取消收敛（Q2=C）**：运行中取消返回 `CANCELLING`，等 kill 确认后才 `CANCELLED`；`process.js` 新增 `terminateTree()`——taskkill 退出码检查、二次强杀、`tasklist` 镜像身份校验 + `isAlive` 防 PID 复用；kill 失败两次 → `BLOCKED` + `blocker=stop_unverified`，保留 running 槽位冻结（CrewVela UnverifiedStop），后续 `task_cancel` 可重试，子进程自己退出也能收敛。
- **测试**：新增 `test/phase1-p0.test.js` 9 例（R1 探针、R2 三例、R3 一例、R4 四例，含真实子进程 kill 与身份 mismatch）。
- **验证**：`npm run typecheck` 0 错（60 文件）；`npm test` **173 例 / 172 过 / 1 失败**，唯一失败为既有 P0-1 环境项（`security-isolation.test.js:285`，仓库根 `workbench.env` 可读），基线 164/163/1 同一项，无新增失败；定向 9/9 过。
- **文档**：`docs/testing/PHASE1_P0_FIXES_2026-11-27.md`（逐卡 verdict + 证据 + 残留）。
- **状态**：待 dsh 交叉评审。
