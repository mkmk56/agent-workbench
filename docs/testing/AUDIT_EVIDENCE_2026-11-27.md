# 审计实测证据（2026-11-27 · HEAD 76e1194）

> 本文记录第二阶段审计中实际执行过的命令、结果与只读数据查询。
> 所有命令均**未修改**产品代码、未安装依赖、未重启引擎、未 push。
> 原始日志保存在审计机 `C:\Claude\agent-workbench\workspace\audit-*.log`（未提交，属本地产物）。

## 1. 引擎运行态

```powershell
GET http://127.0.0.1:8080/health
```

```json
{"ok":true,"service":"agent-workbench","version":"0.1.0",
 "uptime_s":160834,
 "wake":{"enabled":true,"running":true,"active_tasks":2,"tracked_tasks":2,
         "pending_events":35,"listeners_online":1,
         "last_sweep_at":1795711528357}}
```

监听进程：`127.0.0.1:8080` → PID 17884（`Get-NetTCPConnection`）。

## 2. 后端（仓库根）

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | `checked 60 JavaScript files; 0 failure(s)` |
| `npm test` | `tests 164 / pass 163 / fail 1` |

唯一失败为**既有 P0-1 环境项**，非本轮引入：

```
✖ P0-1 executor processes receive no engine secrets and no repository credential path
  test/security-isolation.test.js:180:1
  AssertionError: Expected "actual" to be strictly unequal to:
  'C:\\Claude\\agent-workbench\\.tmp-sandbox'
```

与 Muse 在 seq 148 给出的预期一致（当时预期 161/162，现用例数增长到 164，失败项相同）。

## 3. GUI（`gui/`）

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | `tsc --noEmit` × 2 → `TC_EXIT=0` |
| `npm test` | `tests 181 / pass 181 / fail 0`（layout 2 文件 + chat 17 文件） |
| `npm run build` | `✓ built in 30.55s`，`BUILD_EXIT=0` |

构建产物：`dist/assets/index-Bg88wWkg.js` 1,532.84 kB（gzip 484.14 kB），Vite 提示 chunk > 500 kB（仅警告）。
构建后 `git status` 未出现 `gui/src/theme/brand.generated.css` 变更（生成结果与提交一致）。

## 4. SQLite 只读查询（`data/workbench.db`）

方法：`node:sqlite` `new DatabaseSync(path, { readOnly: true })`，仅 `SELECT`。

### 4.1 schema

`schema_version` 9 行全部应用：

| version | name | applied_at |
|---|---|---|
| 1 | legacy-baseline | 2026-11-18T14:05:15.796Z |
| 2 | executions-and-model-calls | 2026-11-18T14:05:15.796Z |
| 3 | delivery-retry-state | 2026-11-18T14:05:15.802Z |
| 4 | message-execution-metrics | 2026-11-18T14:05:15.805Z |
| 5 | rea-phase2-agents-inbox-recall | 2026-11-18T17:40:13.162Z |
| 6 | rea-phase3-wake-listener-checkin | 2026-11-19T17:00:24.179Z |
| 7 | rea-phase4-message-kind-chat-settings | 2026-11-20T14:25:24.568Z |
| 8 | rea-phase5-community | 2026-11-21T16:43:13.618Z |
| 9 | wake-throttle-reason | 2026-11-24T20:05:05.006Z |

36 张表；DB 876,265,472 B（876 MB），WAL 11,268,232 B。

### 4.2 关键行数（2026-11-27）

| 表 | 行数 |
|---|---|
| messages | 332 |
| chats | 23 |
| chat_members | 73 |
| tasks | 375 |
| executions | 178 |
| model_calls | 172 |
| sessions | 347 |
| wake_events | 113 |
| chat_deliveries | 796 |
| logs | **1,450,934** |
| agents | 3 |
| chat_files | 17 |

### 4.3 Agent 独立性证据

```sql
SELECT from_agent, COUNT(*) n, SUM(task_id IS NULL) no_task FROM messages GROUP BY from_agent;
-- claude 90 / no_task 0；dsh 41 / 0；muse 149 / 149；user 52 / 50
```

```sql
SELECT agent, COUNT(*) n FROM tasks GROUP BY agent;          -- claude 212；dsh 163
SELECT agent, COUNT(*) n FROM sessions GROUP BY agent;       -- claude 196；dsh 151
SELECT agent, usage_source, COUNT(*) n FROM executions GROUP BY agent, usage_source;
-- claude: stream 91, pending 2, null 2
-- dsh:    unknown 81, pending 2
```

结论：Claude 与 dsh 各有独立 task/session/execution 记录；Muse 的 149 条消息**全部没有 task_id**，引擎中没有 Muse 的 task/session/execution 行。

### 4.4 投递与唤醒状态

```sql
SELECT status, COUNT(*) n FROM chat_deliveries GROUP BY status;
-- delivered 141, visible 652, queued 2, failed 1
SELECT status, COUNT(*) n FROM wake_events GROUP BY status;
-- delivered 57, pending 35, throttled 5, merged 6, cancelled 6, failed 2, disabled 2
SELECT state, COUNT(*) n FROM tasks GROUP BY state;
-- COMPLETED 315, FAILED 40, CANCELLED 18, WORKING 2
```

## 5. 静态核对（源码）

| 断言 | 证据 |
|---|---|
| MCP Streamable HTTP 无状态 | `src/server.js:407-411` |
| 每任务短期 token | `src/auth.js:93-160`；`src/executors/claude.js:15-23`；`src/executors/dsh.js:128-144` |
| 执行器环境白名单 | `src/executors/process.js:23-79` |
| D4 lookback | `src/wake.js:502-552`（`max(2h, minInterval*6)` 在 `:513`） |
| 日志写放大 | `src/store.js:1003-1035`（INSERT + appendFile + updateTask） |
| 上下文裁剪 | `src/context.js:46-109`（30 条 / 6000 token） |
| 投递后推进游标 | `src/messages.js:1441-1448` |
| 取消 grace 5s | `src/scheduler.js:484-495` |
| Electron 安全项 | `gui/electron/main.ts:1692-1771`（contextIsolation/sandbox/nodeIntegration/webSecurity/singleInstanceLock） |

## 6. 未执行/未验证项（不写成事实）

- 未安装、未替换 `app.asar`、未运行 electron-builder、未跑 CDP 截图（审计只读约束）。
- 未对 Docker/CI 流水线做真实构建（本机无 Docker；README 自述同样未在本机构建）。
- 未对 CrewVela 做任何访问（由 Claude 的第一阶段负责）。
- 未做组件级/端到端 GUI 测试（仓库当前只有纯函数测试）。