# Phase 3.5 复核报告 — per-Run MCP 桥（提交 `1746b5b`）

> 卡面：群聊 seq 235（Muse → dsh），复核对象 = Claude 任务 `7fe543c9` /
> 提交 `1746b5b`（父 `893e282`），本地分支 `gui/group-chat-upgrade`，**未 push**。
> 实现证据：`docs/testing/PHASE3_35_BRIDGE_2026-12-01.md`；
> 计划：`docs/upgrade/UPGRADE_PLAN_2026-11-27.md` §3.5。
> 本报告的结论均来自本机独立重跑与独立探针；作者用例与证据文档不作为唯一依据。
> 复核基线 HEAD = `1746b5b`（`git status` 无 tracked 改动），复核后工作树仍只含
> 未跟踪的既有产物。

## 0. 结论

**PASS**（0 blocker，4 条非阻塞 errata，见 §4/§5）。

验收三项全部成立，且经独立探针验证：桥只暴露本 Run 作用域（跨 Run task /
artifact / approval 均为结构化 `run_scope_violation` 403，A 的 token 打 B 端口 401，
跨 Run 按名读取返回 404 而不是泄漏）；token 只存 SHA-256、逐请求重新认证、
revoke 立即 401、stop 关闭监听、过期 401、Run 结束/启动失败/shutdown 全部撤销，
token 不出现在任务行、Run 行、日志或时间线；Review 经 `scheduler.submitReview`
真实落到目标任务的 `review_json`，审批经 `ApprovalService.request`。

4 条 errata 均不改变本卡验收，但 **E-1 建议在 Phase 3 收口前修掉**（一行改动）：
桥的 bind 处于 in-flight 时 Run 被取消，监听与 token 会滞留到引擎 shutdown。
影响被"executor 从未启动、token 未交付任何进程"限定为资源滞留，不是能力泄漏；
但它确实与"no endpoint outlives its Run"的字面要求不符。E-2 是文档声称的
`413` 实际不可观测；E-3 是 3.4 E-1 折叠里一条恒真判据（真正的保护由 generation 承担）；
E-4 是 3.4 E-2 的证据措辞与可复现性。

## 1. 复核基线

- HEAD `1746b5b`，父 `893e282`；提交范围 21 个文件，+1570/−31。
- Schema v21 → **v22**（新增 `run_artifacts`，additive + 可逆）；本复核未改 schema。
- 未 push、未重启引擎、未安装 `app.asar`、未改 `engine.env` / 任何 token。
- 本复核的探针脚本只写在本机 `.tmp-review-35x/`（未提交），仓库内只新增本报告。

## 2. 门禁（本机独立重跑）

| 门禁 | 本机结果 |
|---|---|
| 后端 `npm run typecheck`（`scripts/check-syntax.mjs`） | **checked 68 JavaScript files; 0 failure(s)** |
| 新增 `test/phase3-5-run-bridge.test.js` | **10/10** pass |
| 全树 `npm test` | **354 tests / 353 pass / 1 fail** |
| 唯一失败 | 既有 P0-1 环境项 `test/security-isolation.test.js:285`（`P0-1 executor processes receive no engine secrets...`），与本提交无关 |
| GUI typecheck（renderer + electron） | **0 错**（exit 0） |
| GUI 全量 `npm test` | **16/16 layout + 238/238 chat = 254/254** |

基线对账：后端 344 → 354 恰为新套件 10 条；GUI 252 → 254 恰为 E-1/E-3 两条折叠用例。
除 P0-1 外**无新失败**，无 skip/删改用例（三处旧 schema 断言 `equal(21)` → `>= 21`
是 v22 落地后的必要放宽，仍各自校验本阶段迁移生效，见 §5 N-3）。

### 变异检查（本机重做，非引用作者结论）

对 `src/run-bridge.js` 逐个注入变异、跑新套件、再从原文件恢复（恢复后 `git status`
对该文件为 0 行改动）：

| 变异 | 结果 |
|---|---|
| 删除 token↔监听器绑定 `authenticated !== record` | **9/10**（跨端口用例失败） |
| 删除 `run_artifact_read` 的 `row.run_id !== record.runId` | **9/10**（跨 Run artifact 用例失败） |
| 删除 `isActive` 的 `expiresAt` 判定 | **9/10**（过期 token 用例失败） |

三条最关键的安全判据都有能真正失败的用例兜底。

## 3. 逐项核对（独立探针）

### 3.1 Scope 隔离（卡面 1）— PASS

用真实监听器 + MCP SDK 客户端 + raw HTTP 复核：

- `bind` 恒为 `http://127.0.0.1:<随机端口>/mcp`；两个 Run 端口不同。
- **A 的 token 打 B 的端口 → 401**（`authenticated !== record` 生效；变异后该用例失败，
  说明这是真正的隔离点）。
- 跨 Run `run_task_read({task_id: B})` → `isError` + `{error:"run_scope_violation", status:403}`，
  **不是空结果**。
- 跨 Run `run_artifact_read({artifact_id: A的id})` → `run_scope_violation` 403；
  跨 Run 按 name 读 → `artifact_not_found` 404（不泄漏存在性）；`run_artifact_list` 只含本 Run。
- 跨 Run `run_approval_status({approval_id: B的})` → `run_scope_violation` 403。
- `run_approval_request` 的 body 里塞 `agent`/`task_id` 试图覆盖：实际到达
  `ApprovalService.request` 的仍是 token 绑定的 `agent=claude, task_id=<own>`。
- 7 个工具没有任何参数可以指向别的 Run；tool 面没有建任务 / 派发 agent / 引擎配置 /
  任意文件系统入口。

### 3.2 Token 生命周期（卡面 2）— PASS（附 E-1 竞态）

- token 32 字节随机（base64url），`byTokenHash` 只存 SHA-256；`start()` 返回的
  明文对象被 `Object.freeze`，管理器自身不留明文。
- `revoke(runId)` → 同一 token 立刻 401，且监听仍在（可观测 401，而非 connection refused）。
- `stop(runId)` → 连接被拒；`stopAll`/`shutdown` 兜底。
- `expiresAt` 过期 → 401，且 hash 从 map 删除。
- Run 启动即建桥；**bind 失败 fail-closed**（本机探针：executor 启动次数 0、
  任务 `FAILED/blocker=tooling`、日志 `run bridge unavailable: ...`）。
- 明文泄漏检查：`getLogs()`、task 行、run 行均**不含 token**；代码里唯一的
  明文出口是 `mcp-config` 写入的私有 per-task 文件与 dsh 的子进程 env。
- **E-1**：Run 在 bind 未完成时结束时，桥不会被回收（见 §4 E-1）。

### 3.3 安全面（卡面 3）— PASS（413 见 E-2）

真实监听器逐项探针：

| 探测 | 结果 |
|---|---|
| 无 token / 错误 token / 篡改 token | 401 |
| `Origin: http://evil.example` | **403 `cross_origin_forbidden`** |
| 任意响应上的 `access-control-allow-origin` | 恒为 null（不发 CORS 头） |
| `GET /mcp` | 405 |
| `POST /other` | 404 |
| 非法 JSON（含 1 MiB 以内的大 body） | 400 + JSON-RPC `-32700` |
| body > 1 MiB | **客户端观察到 ECONNRESET，不是 413**（E-2） |

### 3.4 工具接线（卡面 4）— PASS

- `run_review_submit` → `scheduler.submitReview(...)`：真实 reviewer Run 提交
  `changes_requested` 后，**目标任务的 `review_json` 变为该 verdict**，且
  `reviewer_task_id` 正确；非 reviewer Run 持有自己的合法 token 仍被
  `not_a_reviewer` 拒绝。
- `run_approval_request` → `ApprovalService.request`（`server.js:64` 的
  `scheduler.approvals = approvals` 即生产接线；本机用记录型 fake 断言入参）。
- per-task 私有配置：`mcpServers` 同时含 `agent-workbench` 与 `workbench-run`，
  原工具面未被替换；`workbench-run` 带 `_workbench.token_kind='run-bridge'`。
- `RUN_BRIDGE=0` → `scheduler.runBridge === null`（探针确认）；默认开 → 管理器存在。
- 未改动 3.1.x E-7 取消语义；未实现 `plan_retry_landing`；未改 plan API 形状。

### 3.5 3.4 前端折叠勘误 — PASS（E-3 一处恒真判据）

- **E-1**：`useChatPlans` 增加 per-chat `generation`，`refresh`/`refreshPlan` 均校验
  `gen !== generation.current`；effect 依赖 `chatId`（经 `refresh` 身份变化）在切群时
  自增 generation，迟到响应确实被丢弃。**但 `requestedChat !== chatId` 是恒假判据**
  （同一闭包内自比），见 §5 E-3；功能由 generation 保证。
- **E-2**：重拍后的 `2-rejected.png` 本机查看确认完整显示三条结构化错误
  （`plan_write_range_conflict` / `reviewer_requires_worktree` / `plan_dependency_cycle`），
  卡片标题、状态徽标、任务清单齐全；新增 `0-full-page.png` 全页图。裁切问题已解决
  （实现方式见 §5 E-4）。
- **E-3**：2xx 但 body 无法 `normalizePlan` 时返回 `ok:false` + `MALFORMED_CONFIRM_ERROR`
  （"无法识别…请以卡片当前状态为准"），`PlanConfirmationCard` 走 `describePlanConfirmFailure`
  的 fallback（title「确认失败」），随后仍 `refreshPlan`；文案不含"确认已提交/已成功创建"。

### 3.6 明确的验证缺口（作者 §7）— 可接受

未做真实 claude/dsh CLI 子进程经桥调用。判断：**可接受**，理由与后续：

- 协议面由**真实 HTTP 监听器 + MCP SDK 客户端**黑盒覆盖（本复核又独立重跑了一遍）；
  scheduler 生命周期由**真实 Scheduler + fake executor** 覆盖（本复核独立复跑了
  建桥/结束拆除与 fail-closed）。
- 唯一未覆盖的链路是"claude CLI 读取含两个 server 的私有配置并发起 MCP 调用"。
  该配置项与现网已在用的 `agent-workbench` server 同形（`type/url/headers/_workbench`），
  新增的只有 `_workbench.run_id`，CLI schema 风险低。
- 收口项正确：与 3.4 真实 `plan_confirm` E2E 一并在 Phase 3 收口补一次真实 Run
  （claude 调 `run_task_read` 并写一个 artifact），不需要在本卡提取 GUI human token
  或重启引擎。

## 4. Errata

### E-1（medium，生命周期/资源）Run 在 bind 期间结束时，桥会存活到引擎 shutdown

**现象（本机可确定性复现）**：把 `scheduler.runBridge.start` 包一层 150 ms 延迟
（模拟真实 bind 的异步窗口），`createTask()` 后立刻对该 entry 调
`scheduler.finish(entry, {code:null,signal:null}, 'CANCELLED')`。Run 结束后：

```
manager.get('race-run')                 -> 仍是 state=active 的记录
POST <bridge.url> Authorization: Bearer <该 run 的 token>  -> 200
```

只有 `shutdown()` / `stopAll()` 会回收。

**根因**：`scheduler.js:1988-2015` 的 `_launch` 在 bridge-ready 回调里用
`if (entry.finished) return;` 提前退出，**没有 stop 已经建好的桥**；而 `finish()`
先于 bind 完成执行，此时记录还没进 `manager.entries`，`_stopRunBridge` 的
`runBridge.stop(runId)` 只能返回 false。窗口内没有任何一方负责收尾。

**影响边界**：`_startExecutor` 未执行 → token 从未写入 MCP 配置、也从未交给任何
子进程，能力没有泄漏；滞留的是 1 个 loopback 监听 + 1 条内存中的有效 token，
引擎 shutdown 时回收。因此不作为本卡 blocker，但它与"no endpoint outlives its Run"
的字面要求不符，且新套件没有覆盖该路径。

**建议修法（一行）**：

```js
(bridge) => {
  if (entry.finished) {
    // Run 在 bind 期间结束（cancel/timeout/shutdown）：回收这个迟到建好的监听。
    this.runBridge?.stop(entry.runId).catch(() => {});
    return;
  }
  ...
}
```

更稳的做法是在 manager 里把"bind 中的 run"记为 pending，`stop()` 对 pending
置取消标记，bind 完成后自杀。并补一条"cancel during bind"用例。

### E-2（low，文档/协议）声称的 `413` 客户端不可观测；客户端只会看到连接被重置

**现象**：`POST /mcp` 带合法 token、`content-length = 2 MiB`：

```
bodyBytes=1048534  -> 400  {"jsonrpc":"2.0","error":{"code":-32700,...}}   (1 MiB 以内)
bodyBytes=1048734  -> ECONNRESET / socket hang up                        (刚过 1 MiB)
bodyBytes=2097152  -> ECONNRESET
```

**根因**：`src/run-bridge.js:59-89` 的 `readBody` 在超限时 `reject()` 后立刻
`req.destroy()`，而 `_handle` 的 catch 随后才 `sendJson(res, 413, ...)`；socket 已被
销毁，413 写不出去。

**影响**：安全上没问题（fail-closed，超限请求不会被处理），但
`PHASE3_35_BRIDGE_2026-12-01.md` §4、`UPGRADE_PLAN` §3.5 与提交信息都写了
「请求体 >1 MiB → 413」，与实际行为不符；且 10 条用例**没有覆盖**超大 body，
所以这条声明没有任何测试兜底。

**建议**：先暂停读取并回 413（`Connection: close`）再销毁
（例如 `req.pause(); sendJson(res, 413, ...); req.destroy();`，或统一
`res.shouldKeepAlive = false` 后 end），并补一条断言 `status === 413` 的用例；
若决定保持"直接断连"，则把三处文档改成"超限直接断连（无 413）"。

### E-3（low，代码质量/测试有效性）3.4 E-1 折叠里的 `requestedChat !== chatId` 是恒假判据

`gui/src/lib/plans.ts:138-145`：

```ts
const requestedChat = chatId;            // 同一闭包内的同一个绑定
...
requestedChat !== chatId                 // 恒为 false
```

真正的保护是 `gen !== generation.current`（effect 在切群时自增），功能上是有效的；
但这条 chatId 判据永远不成立，写在这里会让人误以为有第二道防线，也让
`gui/test/phase3-4-plan-ui.test.ts` 的 `/requestedChat !== chatId/` 断言变成
"源码里出现过这串字"，删掉判据行为不变、测试仍会失败于文本而非行为。

**建议**：删掉该恒假项（保留 generation），或改为对照一个保存"当前 chat"的 ref；
测试改为断言行为（切群后 generation 递增 / 旧响应不落地）。

### E-4（info，证据质量）3.4 E-2 的"解除 46vh 裁剪"是截图时注入 CSS，不是代码改动

`gui/src/styles/plan-card.css:14` 的 `.chat-plan-banner { max-height: 46vh; ... }`
**仍然存在**（生产群聊横幅就该内部滚动）。重拍是把 `max-height:none !important`
注入预览页 headless 浏览器后截的图，脚本放在聊天工作区、未提交仓库。
截图本身满足复核要求（完整错误明细已核实），但文档措辞
（`PHASE3_34_GUI` §10 / `PHASE3_35_BRIDGE` §5 的"解除预览页裁剪"）容易被读成
改过应用代码；且证据不可从仓库复现。

**建议**：把措辞改为"截图时以 CSS 覆盖解除预览裁剪，未改生产样式"，
并把截图脚本（如 `scripts/capture-plan-cards.mjs`）一起提交。

## 5. Nit（不阻塞，供后续取舍）

- **N-1**：`ApprovalService.request` 的校验失败（缺 files/command、同 thread 已有
  pending）落到 `failure()` 时只有通用 `bridge_error` 400 + 英文原文，
  与其余稳定机器码（`run_scope_violation` / `artifact_not_found` / `not_a_reviewer`）
  风格不一致。可映射为 `approval_invalid`。
- **N-2**：dsh executor 把 `WORKBENCH_RUN_BRIDGE_TOKEN` 写进子进程 env，
  但 dsh 目前没有 MCP 客户端 —— 等于给一个用不到它的进程多发一份可用的 Run 凭证。
  等真有客户端再接更符合最小暴露。
- **N-3**：`test/phase3-2/3-3/3-4` 三处 schema 断言由 `equal(21)` 放宽为 `>= 21`，
  在 v22 之后是必要且仍然有效的（各自校验本阶段列/表仍存在），但"当前版本"从此
  没有用例钉住；目前由新套件的 v22 用例承担，可接受。
- **N-4**：每个请求都 `new McpServer` + 重新 `registerBridgeTools`，清理依赖
  `handleRequest` 之后注册的 `res.on('close')`；keep-alive 下对象会存活到
  `keepAliveTimeout`(5 s)。量级有界，暂不构成问题。

## 6. 复核方法（可复现）

1. `git rev-parse HEAD` = `1746b5b`；`git status --short` 无 tracked 改动。
2. 门禁：`npm run typecheck`、`node --test test/phase3-5-run-bridge.test.js`、
   `npm test`（仓库根）；`cd gui && npm run typecheck && npm test`。
3. 独立探针（`node`，真实监听器 + SDK 客户端 + raw `http`）：
   - 起两个 Run 的桥，交叉打 token / 跨 Run task、artifact（id 与 name）、approval；
   - `Origin` 403、GET 405、错误路径 404、非法 JSON 400/-32700、无 CORS 头；
   - 1 MiB 上下两侧的 body 行为（E-2）；
   - revoke → 401（监听仍在）、stop → ECONNRESET、expired → 401；
   - 任务行 / run 行 / 日志的明文 token 检查；
   - review 落库、approval 入参、`RUN_BRIDGE=0`、bind 失败 fail-closed；
   - bind 期间结束 Run 的竞态（E-1）。
4. 变异检查：见 §2。

## 7. 约束核对

- 只在本地分支 `gui/group-chat-upgrade` 提交本报告，**未 push**。
- 未重启引擎、未安装 `app.asar`、未改 `engine.env` / human / muse / master token。
- 未改产品代码；探针脚本只在 `.tmp-review-35x/`（未跟踪、未提交）。
- 未新增运行时依赖。