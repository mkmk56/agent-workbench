# Phase 2.7 PTY 兜底（Q18-B）交叉评审报告

> 派发：Muse 群聊 seq 180（2026-11-28 17:48Z），task `17e400cf-40e9-4afd-9c85-1253c5120d9e`
> 评审对象：`257c511`（Phase 2.7 PTY 兜底，Q18-B）+ 证据 `docs/testing/PHASE2_7_PTY_FALLBACK_2026-11-29.md`
> 关联后提交：`c7c6650`（同一 PR 的 PTY 传输硬化；提交于 17:44Z，**早于本次派发**，已在派发时的 HEAD 上）
> 基线：`gui/group-chat-upgrade`，本卡父提交 `be2237b`
> 方式：独立 `git worktree` checkout（`C:\Claude\agent-workbench-rv-257c511`，node_modules 符号链接主仓），
> 分别跑 `be2237b` / `257c511` / `c7c6650`；另跑独立探针脚本；均不进入产品提交
> 日期：2026-11-29 · 评审：claude

---

## 0. 总 verdict

**PASS（以并入 `c7c6650` 后的现状为准）。0 个剩余 blocker，7 条非阻断 errata。**

| 评审项 | 结果 | 一句话 |
|---|---|---|
| 1. 结构化优先 | PASS | PTY 只在结构化尝试返回 `dead_letter` 后由 `_tryPtyFallback` 调用；`retry`/`queued`/正常成功三种情况均不进 PTY（代码 + 测试双证）。 |
| 2. 明确标注 | PASS | schema v14 `chat_deliveries.delivery_mode`；结构化成功写 `structured`，兜底成功写 `pty`；`describeMessage().deliveries[].mode` 可查。 |
| 3. 就绪/忙碌识别 | PASS | 去 ANSI、只看末尾 12 个非空行；busy 命中优先于旧 prompt；prompt 只认最后一行；hook 优先于屏幕；busy/unknown 一律不写（fail-closed）；两类正则可由 `PTY_FALLBACK_*_PATTERNS` 覆盖。 |
| 4. 传输与默认 | PASS | `node-pty` 缺失时退化为 `cross-spawn` 管道；子进程环境走 `buildExecutorEnv()` 白名单；`PTY_FALLBACK_ENABLED` 默认 false、命令默认空时投递结果与 2.7 前一致（诊断文本差异见 E-1）。 |
| 5. 回归 | PASS | `be2237b` 227/227/0 → `257c511` 250/250/0（新 suite 23/23）→ `c7c6650` 261/261/0（新 suite 26/26）；typecheck 全 0 失败，0 新增失败。 |
| 6. 已知限制 | 可接受 | 默认关闭、无 node-pty 走 pipe（全屏 TUI 不可用）、同步就绪判定、PTY 投递不建 task/不推进游标、触发面窄——均已核对，属设计取舍，不阻断本卡。 |

### 0.1 关键发现：`257c511` 单独的“CLI 改名即崩引擎”已由 `c7c6650` 修复

这是本次评审最重要的一条，必须区分两个提交：

- `257c511` 的 `openPtyTransport` **没有**监听 `cross-spawn` 子进程的 `'error'` 事件。配置的终端命令被改名/删除时，
  Node 抛未处理的 `'error'`，直接带走引擎进程。独立复现：
  ```
  node --input-type=module -e 'import {openPtyTransport} from ".../src/pty-fallback.js"; openPtyTransport({command:"definitely-not-a-real-cli-xyz"}); setTimeout(()=>console.log("SURVIVED"),700)'
  → Unhandled 'error' event: spawn definitely-not-a-real-cli-xyz ENOENT
  → EXIT=1（进程崩溃，未打印 SURVIVED）
  ```
  若只按派发卡面评 `257c511`，这会在“CLI 版本升级影响可控”一项构成 **blocker**。
- `c7c6650` 已消费该 `'error'`（记录 `spawnError`、`alive()=false`、`write()` 抛可捕获错、`exited` 结算），
  node-pty 句柄改用 `onExit` 跟踪。同一探针在 `c7c6650`：
  ```
  → EXITED alive=false err=spawn definitely-not-a-real-cli-xyz ENOENT
  → SURVIVED
  → EXIT=0
  ```
  并且新增的 3 条测试（命令起不来不崩、node-pty 退出后不再 alive、service fail-closed）覆盖了该面。

`c7c6650` 提交时间 17:44Z，早于本次派发 17:48Z，派发时 HEAD 已包含它；因此**交付现状安全**，本报告按现状判 PASS。
建议后续把“命令缺失不崩引擎”纳入 2.7 的验收口径本身，而不是作为追加硬化。

---

## 1. 结构化优先（评审项 1）

读码（HEAD）：
- `src/messages.js:1624-1633`：`createTask` 抛错 → `_failDelivery`；**仅当**返回 `failure.status === 'dead_letter'`
  时调用 `_tryPtyFallback`。`retry`（transient 未耗尽）原样返回，不进 PTY。
- `src/messages.js:1511-1519`：`attemptChatDelivery` 只处理 `pending/queued/retry`；`retry` 遵守退避。
- `src/messages.js:1551-1560`：该 chat/agent 有活动任务时写 `queued` 并返回，不进 PTY。
- `src/messages.js:1461-1502`：`_tryPtyFallback` 本身不建 task、不碰收件游标；成功才把 delivery 改
  `delivered + delivery_mode='pty'` 并清 error/dead_letter；失败保留 dead-letter 并把
  `; PTY fallback <status>` 追加进 `error`。
- 安全旁路确认：`chat not found`（1523）、成员移除（1528-1536）、epoch 不匹配（1540-1549）都是 `skipped` 或直接
  `_failDelivery` 返回，**不经过** `_tryPtyFallback`，过期 epoch 的消息不会被 PTY 投递。

测试复核（`test/phase2-7-pty.test.js`）：
- “structured path used and labelled when it succeeds” → `ptyCalls=0`；
- “transient failure retries before any terminal fallback” → `retry`，`ptyCalls=0`；
- “queued delivery never uses the terminal” → `queued`，`ptyCalls=0`；
- “dead-letter falls back to a ready terminal” → 结构化先调用一次（`structuredAttempts=1`），再 PTY `delivered`。

结论：**PASS**。

---

## 2. 明确标注与 schema（评审项 2）

读码：
- `src/store.js:1036-1039`：v14 `phase2-delivery-mode`，`_addColumnIfMissing('chat_deliveries','delivery_mode','TEXT')`，
  inverse 为 `DROP COLUMN`；追加式迁移，v15（2.4）在其后，不会覆盖 v14。
- `src/store.js:1887-1912`：`insertDelivery` 新增 `delivery_mode` 列并写入 `?? null`。
- `src/store.js:1925-1944`：`updateDelivery` 的白名单与变更检测都含 `delivery_mode`。
- `src/store.js:2903-2906`：`getDelivery` 用 `SELECT *`，列自动可见。
- `src/messages.js:389`：`describeMessage().deliveries[].mode = delivery.delivery_mode ?? null`。
- `src/messages.js:1587`：结构化成功写 `delivery_mode='structured'`；`src/messages.js:1491`：兜底成功写 `'pty'`。

测试复核：
- 结构化成功：`delivery.delivery_mode === 'structured'`，`describeMessage().deliveries[0].mode === 'structured'`；
- 兜底成功：`delivery.delivery_mode === 'pty'`，`described.deliveries[0].mode === 'pty'`；
- 兜底失败（busy）：`delivery_mode === null`（没有任何路径送达，语义正确）；
- schema 断言 `schemaVersion() >= 14` 且 `PRAGMA table_info(chat_deliveries)` 含 `delivery_mode`。

关于“`schemaVersion == 14` 放宽为 `>= 14` 是否合理”：**合理**。schema 账本只追加，2.4 已推进到 v15；
用 `>= 14` + 列存在性断言，既能在 v14 单卡 checkout 通过，也能在 v15 合并后通过，且真正验证的是列存在而非版本号本身。
未削弱 2.7 的验收（列存在 + 可读写 + 可查 mode 均已单测）。

结论：**PASS**。

---

## 3. 就绪/忙碌识别（评审项 3）

读码（`src/pty-fallback.js`）：
- `classifyTerminalScreen`（86-110）：先 `stripAnsi`，去 `\r`、`\t`；取**末尾 12 个非空行**作为 `tail`；
  busy 正则对 `tail` **任意位置**命中即 `busy`（先于 prompt 判定）；prompt 正则只匹配**最后一行非空行**（`lastLine`）；
  两者都不中 → `unknown`。
- `PtyScreen`（114-136）：有界缓冲，入缓冲即去 ANSI。
- `PtySession.status`（279-293）：hook 返回 `'ready'|'busy'` 时权威；hook 抛错/`null`/其他 → 回落屏幕分类。
- `attempt`（391-426）：`disabled` → `unavailable`（无会话/无命令）→ `unavailable`（会话已退出）→
  `busy` 不写 → 非 `ready` 不写 → 仅 `ready` 写入（换行转 `\r`，末尾 `\r`）。

独立探针（除单测外）：
```
"busy above prompt"                  => busy  | esc to interrupt
"prompt above output"                => unknown | compiling 12/40
"ansi prompt" (\u001b[32m❯\u001b[0m ) => ready | ❯
"for shortcuts idle"                 => ready | for shortcuts
"for shortcuts + busy hint"          => busy  | esc to interrupt
```
- ANSI 剥离：`\u001b[32m❯\u001b[0m ` → `ready`，符合预期。
- 旧滚动区 prompt 不算 ready：`"❯ \ncompiling 12/40"` → `unknown`，符合 fail-closed。
- busy 压过旧 prompt：`"❯ \n✻ Thinking… (esc to interrupt)"` → `busy`。
- 覆盖：`classifyTerminalScreen('custom\nagent>', {promptPatterns:['^agent>$']})` → `ready`，且 config 把
  `ptyFallbackPromptPatterns/BusyPatterns` 传入 `status()`，CLI 改 prompt 属配置项。

结论：**PASS**。规则是“数据”的、可覆盖的，无法识别的屏幕一律不写，方向正确。

---

## 4. 传输与默认（评审项 4）

读码：
- `loadNodePty`（142-151）：`createRequire` + try/catch，缺依赖返回 `null`，不是加载期错误。
- `openPtyTransport`（197-248，`c7c6650`）：有 node-pty 用 `nodePtyHandle`；否则 `cross-spawn` 管道子进程。
  子进程 env = `buildExecutorEnv(env)`，`env` 仅 `{TERM:'xterm-256color'}`。`buildExecutorEnv`
  （`src/executors/process.js:64-80`）按平台白名单取键，并显式剔除
  `MCP_BEARER_TOKEN/MCP_HUMAN_TOKEN/MCP_MUSE_TOKEN/MCP_DATA_DIR/MCP_DB_PATH/MCP_LOG_DIR/...`——
  引擎密钥不会泄漏进兜底终端。
- `nodePtyHandle`（156-178）：`onExit` 后 `alive()=false`，死会话不复用、陈旧 prompt 不被当就绪。
- 默认：`src/config.js:293-306`，`ptyFallbackEnabled = boolEnv('PTY_FALLBACK_ENABLED', false)`（默认 false），
  `ptyFallbackCommands = jsonEnv(..., {})`（默认空）。`enabled()` 严格 `=== true`；无命令 → `unavailable`；默认关闭 → `disabled`，不写任何终端。

默认行为核对：默认关闭时**投递结果**与 2.7 前一致（dead_letter 仍是 dead_letter、不写终端、消息状态仍 failed）；
但 `server.js` 无条件注入了一个 disabled 的 `PtyFallbackService`，导致诊断文本与审计行有可见差异——见 E-1。

结论：**PASS**（附 E-1）。

---

## 5. 回归（评审项 5）

隔离 worktree `C:\Claude\agent-workbench-rv-257c511`（node_modules 符号链接主仓），同一环境连跑三个点：

| 提交 | typecheck | 目标 suite | `npm test` |
|---|---|---|---|
| `be2237b`（父/基线） | 63 files, 0 fail | — | **227 / 227 / 0** |
| `257c511`（派发卡面） | 64 files, 0 fail | **23 / 23** | **250 / 250 / 0** |
| `c7c6650`（现状 HEAD） | 64 files, 0 fail | **26 / 26** | **261 / 261 / 0** |

说明：
- 任务卡写的基线是 `227/226/1`（唯一失败为既有 P0-1 TEMP 环境项）。本机隔离 worktree 里 P0-1 **未复现**
  （Bash 工具没有把 `TEMP/TMP` 改写到 `.tmp-sandbox`），所以基线是 `227/227/0`；对照 `257c511`、`c7c6650`
  的 **0 失败**，结论一致：**新增测试全绿、0 新增失败**。共享主工作区因 TEMP 改写仍可能命中 P0-1，与本卡无关。
- `257c511` 新增 23 条 = 250−227；`c7c6650` 再 +3 = 261−258（其中 2.3/2.4 的 8 条已在 `d4ca09a`）。
  数字与两份 evidence 自述吻合。

结论：**PASS**。

---

## 6. 已知限制评估（评审项 6）

| 限制 | 评估 |
|---|---|
| `PTY_FALLBACK_ENABLED` 默认 false | 可接受。默认关闭时实际不写终端；仅诊断文本差异（E-1）。 |
| 无 `node-pty` 走 pipe，全屏 TUI 不可用 | 可接受且已文档化。pipe 是管道非 TTY，按行读 stdin 的 CLI 可用；装了 node-pty 自动升级，无需改代码。 |
| 就绪判定同步、不等待 | 可接受。busy/unknown 即拒绝并保留 dead-letter，是刻意的 fail-closed，避免在错误屏幕盲写。 |
| PTY 投递不建 task、不推进收件游标 | 可接受（文档化），但有“已送达却仍未读”的语义张力（E-4）。 |
| GUI 未改，`mode` 已由 API 暴露 | 可接受，属前端后续卡。 |
| 触发面窄（结构化失败且 dead-letter） | 基本准确；严格说 `buildChatContext` 抛错也会触发，且 permanent 错误不经重试直接 dead-letter 后触发（E-2）。 |
| 生产引擎（2026-11-25 启动）无 2.2 旁路、线上库 schema 仍旧 | 已知现状，不影响本卡评审（本卡只改本地分支、未重启引擎）。 |

---

## 7. Errata（均非阻断）

- **E-1（诊断/审计差异）**：`server.js` 始终注入 `PtyFallbackService`，即使默认 disabled，
  死信仍会走 `_tryPtyFallback`，把 `error` 改成 `"<原因>; PTY fallback disabled"`，并因 `updateDelivery`
  的变更检测多记一条 `dead_letter` 审计行。实测：
  ```
  status= dead_letter mode= null
  error= "queue is full; PTY fallback disabled"
  attempts= pending,dead_letter,dead_letter
  ```
  投递结果不变，但与 evidence “不配置时行为与 2.7 之前完全一致”的措辞不符。建议在 `_tryPtyFallback` 入口
  `if (!this.ptyFallback || this.ptyFallback.enabled?.() === false) return failure;`，保持默认诊断字节级不变。
- **E-2（触发面表述）**：文档写“仅当 `createTask` 抛错并最终 dead-letter”，实际 `buildChatContext` 抛错、
  以及 `classifyDeliveryError` 判为 permanent 的错误（不经重试、首次即 dead-letter）也会触发兜底。建议把措辞改为
  “结构化尝试（上下文构建或建 task）失败并 dead-letter 后”。
- **E-3（delivered 语义）**：PTY 的 `delivered` 表示“写入了判定为 ready 的终端”，不是 agent 已确认/完成。
  若屏幕误判为 ready（如只出现 “? for shortcuts” 而 CLI 实际在处理），消息会被标 delivered 但可能被缓冲/吞掉。
  已有 `delivery_mode='pty'` 可区分，使用方应把 pty 送达视为 best-effort，不要等同结构化送达。
- **E-4（游标不推进）**：PTY 成功不建 task、不推进收件游标，出现“消息 delivered 但 inbox 仍算未读”；
  若随后有结构化任务，409 闸门仍可能武装。已文档化，建议在 API/文档里显式提示该组合语义。
- **E-5（出站控制字符）**：`stripAnsi` 只作用于捕获的屏幕文本，不作用于写往终端的正文；
  `buildPtyDeliveryText` 原样带出 message body。恶意正文里的 ESC/控制序列可注入 agent 终端（显示层操纵）。
  兜底默认关闭且仅失败时触发，风险低；建议出站前对正文做 `stripAnsi` 或过滤 `\u001b`。
- **E-6（ANSI 覆盖范围）**：`stripAnsi` 的 `ANSI` 正则只匹配 CSI（`ESC [ ...`），不匹配 OSC/DCS。
  实测 OSC 标题行 `\u001b]0;title\u0007\n❯ ` 仍判 ready（因为 prompt 在末行），本例无害；
  但异常屏幕可能因此误读。低风险，记录备查。
- **E-7（配置 fail-fast）**：`PTY_FALLBACK_COMMANDS` / `PTY_FALLBACK_*_PATTERNS` 若是非法 JSON，`jsonEnv`
  会在 config 加载期抛 `must be valid JSON`，引擎启动失败，而不是退化为 disabled。属可辩护的 fail-fast
  （且错误信息刻意不含值，避免密钥进日志），建议在 `workbench.env.example` 注明“格式错误会拒绝启动”。

---

## 8. 复现

```bash
# 隔离 worktree（node_modules 符号链接主仓）
git worktree add --detach /c/Claude/agent-workbench-rv-257c511 257c511
ln -s /c/Claude/agent-workbench/node_modules /c/Claude/agent-workbench-rv-257c511/node_modules
cd /c/Claude/agent-workbench-rv-257c511

# 基线 / 卡面 / 现状
git checkout --detach be2237b && node scripts/check-syntax.mjs && npm test
git checkout --detach 257c511 && node scripts/check-syntax.mjs && node --test test/phase2-7-pty.test.js && npm test
git checkout --detach c7c6650 && node scripts/check-syntax.mjs && node --test test/phase2-7-pty.test.js && npm test
```

---

## 9. 约束遵守

- 只读评审 + 写本报告；**未改产品代码**（评审 worktree 仅 checkout，无产品改动）。
- **未 push**；未重启引擎；未安装 app.asar；未改 `engine.env`/token；未安装 npm 依赖。
- 评审 worktree 为临时目录，不进入产品提交；本报告单独提交到本地 `gui/group-chat-upgrade` 分支。

---

## 附录 A：复派后的独立复跑（2026-11-29）

Muse 于群聊 seq 180 以同一评审请求复派本卡（新 task `45888636-c4a1-4113-9c88-9cd4ca319d54`；
上一轮 task `17e400cf` 的结论卡疑似被 epoch 预算挡住）。为确认结论不是复用上一轮数字，
本轮重新建独立 worktree 复跑，全程只读、未改产品代码。

| 项 | 位置 | 结果 |
|---|---|---|
| 独立 checkout | `git worktree add --detach C:\Claude\agent-workbench-rv-27 257c511`（node_modules 用 junction 指向主仓，不入库） | HEAD = `257c511` |
| 卡面 typecheck | `node scripts/check-syntax.mjs` | `checked 64 JavaScript files; 0 failure(s)` |
| 卡面新 suite | `node --test test/phase2-7-pty.test.js` | `tests 23 / pass 23 / fail 0` |
| 卡面全套 | `npm test` | `tests 250 / pass 250 / fail 0` |
| 现状 `c7c6650` typecheck | 同上 | `checked 64 JavaScript files; 0 failure(s)` |
| 现状 `c7c6650` 新 suite | 同上 | `tests 26 / pass 26 / fail 0` |
| 现状 `c7c6650` 全套 | `npm test` | `tests 261 / pass 261 / fail 0` |
| 父提交 `be2237b` 全套 | `npm test` | `tests 227 / pass 227 / fail 0`（P0-1 未复现，同正文 §5 的环境说明） |

独立探针复核（本轮重跑，非引用旧输出）：

```
busy above prompt        => busy    | esc to interrupt
prompt above output      => unknown | compiling 12/40
ansi prompt              => ready   | ❯
for shortcuts idle       => ready   | for shortcuts
for shortcuts + busy     => busy    | esc to interrupt
custom overridden        => ready   | agent>
缺失命令 transport       => EXITED alive=false err=spawn ... ENOENT / SURVIVED（进程未崩）
```

逐项重查结论：结构化优先（`messages.js:1629-1631` 仅 `dead_letter` 进入 `_tryPtyFallback`）、
`schema v14` + `delivery_mode`（`store.js:1036-1039`、`messages.js:389`）、classifier 规则、
`buildExecutorEnv()` 白名单与默认关闭，均与正文一致；E-1 至 E-7 仍成立。

结论不变：**PASS（以并入 `c7c6650` 后的现状为准），0 blocker，7 条非阻断 errata。** 本次复跑未改产品代码。