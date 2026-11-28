# Phase 2.7 — PTY 兜底（Q18-B）验证与证据

- 卡：Phase 2 第二批 2.7「PTY 兜底」（Q18 已定 B：仅当结构化投递失败时启用终端 PTY 兜底）
- 执行人：dsh（原计划表写 Claude 后端，Muse 2026-11-28 17:27 改派给 dsh；做完由 Claude 交叉评审）
- 基线：本地仓库 `C:\Claude\agent-workbench`，分支 `gui/group-chat-upgrade`，起始 HEAD `be2237b`
- 约束遵守：只改本地分支；未 push；未重启引擎；未安装 app.asar；未改 `engine.env`/token；未安装任何 npm 依赖
- 日期：2026-11-29

---

## 1. 验收口径（来自任务卡）

| 验收项 | 本卡如何落地 |
|---|---|
| 结构化路径优先 | `MessageService.attemptChatDelivery` 的结构化分支（建 task 带 prompt）完全不动；PTY 只在结构化尝试**已经 dead-letter** 后调用（`_tryPtyFallback`）。retry/queued/正常成功三种情况都不会进入 PTY。 |
| PTY 仅在失败时启用并明确标注 | 双重开关：①引擎侧 `PTY_FALLBACK_ENABLED` 默认关；②某 agent 必须配置终端命令（或已注册会话）。每次成功/失败都写任务或 chat 日志；`chat_deliveries.delivery_mode`（schema v14）记录 `structured` / `pty`，`describeMessage().deliveries[].mode` 可直接查。 |
| CLI 版本升级影响可控 | 就绪/忙碌识别只用两类「数据」规则：屏幕文本正则 + hook 返回值。正则可由 `PTY_FALLBACK_PROMPT_PATTERNS` / `PTY_FALLBACK_BUSY_PATTERNS` 覆盖；识别不出的屏幕一律 `not_ready`（fail-closed），**绝不盲写**。 |

---

## 2. 实现

### 新增 `src/pty-fallback.js`

- `classifyTerminalScreen(text, {promptPatterns, busyPatterns})`
  - 先 `stripAnsi`，只看最后 12 行非空文本；
  - busy 标记在尾部任意位置命中即 busy（优先级高于 prompt，避免把 spinner 上方的旧 prompt 当成就绪）；
  - prompt 标记只匹配**最后一行非空行**（旧滚动区里的 prompt 不算）；
  - 两者都不命中 → `unknown`。
- `PtyScreen`：有界环形缓冲（默认 8000 字符），入缓冲时即去 ANSI。
- `PtySession`：包装 transport，`status()` 的优先级是 **hook（`'ready'|'busy'`）> 屏幕文本**；hook 抛错/返回 null 时回落到屏幕。
- `openPtyTransport(spec)`：优先可选 `node-pty`（`createRequire` 动态探测，缺依赖不是加载错误），否则退化为 `cross-spawn` 管道子进程；两者都返回统一句柄 `{name,pid,write,onData,alive,kill,error,exited}`。子进程环境走 `buildExecutorEnv()` 白名单，不继承引擎密钥。
  - **启动失败不崩引擎（追加硬化）**：命令被改名/删除时 `cross-spawn` 会在子进程上异步发 `'error'`；不监听就是 uncaught exception，会带走整个引擎进程（实测 Node 直接退出）。现在 `openPtyTransport` 消费该事件并记录 `spawnError`，`alive()` 返回 false，`write()` 抛可捕获错误；node-pty 句柄也改为用 `onExit` 跟踪存活，死会话不再被复用、陈旧 prompt 不会被当成就绪。
- `PtyFallbackService`：
  - `enabled()`（默认 false）；
  - `commandFor(agent)`：支持 `{"command":"...","args":[...]}` 或纯字符串；
  - `ensureSession(agent)`：复用存活会话，否则按配置起一次；
  - `attempt({agent,text})`：同步返回 `disabled/unavailable/busy/not_ready/error/delivered`；仅 `ready` 才写入（文本内换行转 `\r`，末尾 `\r` 回车）。
- `buildPtyDeliveryText(message)`：自包含的投递文本（chat_id / message_id / seq / 正文 / 回复指引用 `send_chat_message`），因为终端会话可能不在结构化 prompt 的上下文里。

### 改动

- `src/messages.js`
  - `MessageService` 新增可选依赖 `ptyFallback`；
  - 结构化成功写 `delivery_mode='structured'`；
  - 结构化失败进入 catch 后：先 `_failDelivery`，**只有 dead_letter** 才 `_tryPtyFallback`；
  - PTY 成功：delivery 改 `delivered` + `delivery_mode='pty'`，清 error/dead_letter；失败/不满足条件：保留 dead-letter，把 `; PTY fallback <status>` 追加进 delivery.error 并写日志；
  - fallback 自身抛错被捕获，不会把已记录的 dead-letter 变成发送异常。
- `src/store.js`：schema **v14** `phase2-delivery-mode`（`chat_deliveries.delivery_mode`，可空、可逆 `DROP COLUMN`）；`insertDelivery`/`updateDelivery` 支持该列。
- `src/config.js`：`jsonEnv()` + `ptyFallbackEnabled/Commands/MaxScreenChars/PromptPatterns/BusyPatterns`。
- `src/server.js`：构造单例 `PtyFallbackService` 注入 `MessageService`，shutdown 时关闭会话。
- `workbench.env.example`：新增 5 个 `PTY_FALLBACK_*` 说明（全部注释示例，默认关闭）。
- `test/helpers.js`：`makeServices` 增加可选 `ptyFallback` 注入（不改变默认行为）。

---

## 3. 测试与回归

命令与结果（本机，2026-11-29）：

本卡提交（257c511）时：

```
node scripts/check-syntax.mjs
→ checked 64 JavaScript files; 0 failure(s)

node --test test/phase2-7-pty.test.js
→ tests 23 / pass 23 / fail 0

npm test
→ tests 250 / pass 249 / fail 1
→ 唯一失败：test/security-isolation.test.js:285（既有 P0-1 环境项，TEMP 目录断言；
   与 2.1/2.2/2.6 基线 227/226/1 的同一个失败一致）
→ 新增 23 条全部通过，无新增失败
```

追加硬化后（2026-11-29，HEAD d4ca09a 已并入 2.3/2.4，schema v15）：

```
node scripts/check-syntax.mjs
→ checked 64 JavaScript files; 0 failure(s)

node --test test/phase2-7-pty.test.js
→ tests 26 / pass 26 / fail 0

npm test
→ tests 261 / pass 260 / fail 1
→ 唯一失败仍是 test/security-isolation.test.js:285（既有 P0-1 环境项）
→ 2.7 的 26 条全部通过；2.3/2.4 的 8 条亦通过，无新增失败
```

新套件 `test/phase2-7-pty.test.js` 覆盖（26 条）：

1. 分类器：末尾 prompt → ready；`$` 与 PowerShell prompt；装饰型 shell prompt 保持 unknown（fail-closed）。
2. 分类器：busy 标记压过旧 prompt（`esc to interrupt`、braille spinner）。
3. 分类器：无法识别/空屏 → unknown；旧滚动区的 prompt 不算 ready。
4. 分类器：ANSI 先剥离；自定义 prompt 正则可在 CLI 版本升级后覆盖。
5. 屏幕缓冲有界。
6. hook 优先于屏幕；hook 抛错/返回 null 时回落屏幕。
7. service：默认 disabled；enabled 但无命令/无会话 → unavailable。
8. service：ready → 写入正文并标 `pty`（换行转 `\r`）；busy → 不写；unknown → 不写。
9. service：配置命令只起一个会话并复用，记录 transport 名。
10. `buildPtyDeliveryText` 携带 chat/message/seq 与回复指引。
11. 集成：结构化成功 → `delivery_mode='structured'`，PTY 不被调用。
12. 集成：结构化 dead-letter + 终端 ready → delivery `delivered`、`mode='pty'`、error 清空、消息状态 delivered、chat 日志有 `through the PTY fallback`。
13. 集成：终端 busy → 保留 dead-letter、error 含 `PTY fallback busy`、消息 failed、日志有 `not used (busy`。
14. 集成：transient 失败 → `retry`，PTY 不被调用（先重试结构化）。
15. 集成：有活动任务 → `queued`，PTY 不被调用。
16. 集成：终端不可用 → dead-letter 保留，error 同时含结构化原因与 `PTY fallback unavailable`。
17. schema：`schemaVersion()>=14` 且 `chat_deliveries` 有 `delivery_mode` 列（2.3/2.4 并入 v15 后断言仍成立）。
18. transport：node-pty 句柄在 `onExit` 后 `alive()=false`（死会话不再复用）。
19. transport：命令不存在时 spawn `'error'` 被消费，引擎不崩，`alive()=false`、`error()` 可读。
20. service：命令起不来时 fail-closed（`not_ready`），引擎存活。

---

## 4. 已知限制（均已核对，不阻断本卡验收）

1. **默认关闭。** `PTY_FALLBACK_ENABLED` 默认 false、`PTY_FALLBACK_COMMANDS` 默认空：不配置时行为与 2.7 之前完全一致，fallback 报 `unavailable`/`disabled`，不会改变任何现有投递。
2. **node-pty 不是本仓库依赖。** 按任务约束「不安装」，本机无 `node-pty`，实际走 **pipe transport**：对按行读 stdin 的 CLI 可用，对全屏 TUI 不可用。代码对 `node-pty` 做了可选探测，后续安装即可自动升级，不需要改代码；node-pty 句柄有 `onExit` 跟踪，命令缺失/改名只会 fail-closed，不会抛未捕获异常。
3. **同步就绪判定。** `attemptChatDelivery` 是同步路径，因此终端当前不 ready（busy/unknown）就拒绝本次兜底并保留 dead-letter，不排队等待；这是有意的 fail-closed，避免在错误屏幕状态盲写。
4. **PTY 投递不建 task、不推进收件游标。** 兜底文本自带 chat/message/seq 与回复指引；消息状态可查，但没有结构化子任务可用于 reply 回填，需要 agent 自行经 MCP 回复。
5. **GUI 未改。** `deliveries[].mode` 已在 API 暴露，前端展示留待前端卡。
6. **触发面窄。** 仅当 `scheduler.createTask` 抛错并最终 dead-letter 时触发；2.3 的队列上限/排队超时会让该场景在真实运行中出现（本卡不依赖 2.3 代码）。

---

## 5. 复现

```powershell
cd C:\Claude\agent-workbench
node scripts/check-syntax.mjs
node --test test/phase2-7-pty.test.js
npm test
```

启用示例（引擎侧，默认不用改）：

```
PTY_FALLBACK_ENABLED=1
PTY_FALLBACK_COMMANDS={"claude":{"command":"claude","args":[]},"dsh":{"command":"dsh","args":["--profile","headless"]}}
```