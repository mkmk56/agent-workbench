# Phase 1 GUI 收尾 — CANCELLING 状态补齐（Q-C）

> Date: 2026-11-27 · Branch: `gui/group-chat-upgrade` · Base HEAD for the card: `068c06e`
> Owner: dsh · Status: **implemented, locally verified, awaiting cross-review (claude)**
> Code commit: `115fa91` · Evidence commit: this file + probe + JSON + screenshots
> Scope: GUI renderer only (`gui/src/**`, `gui/test/**`, `gui/package.json`). No engine
> backend code touched; no push, no engine restart, no `app.asar` install, no
> `engine.env`/token change.

Card: 交叉评审里 dsh 认领的那一条。引擎在「取消已被接受、kill 尚未确认」的窗口里
把 `state` 持久化为 `CANCELLING`（Q-C，见 `src/state.js:53`、`deriveState` 第
76–80 行），而 GUI 的 `EngineState` 联合类型没有这个成员，导致窗口期内状态文本为空
或错标。

---

## 1. Defect（改前，`068c06e`）

改前 `gui/src/types.ts` 的 `EngineState` 只到 `'CANCELLED'`（`git show
068c06e:gui/src/types.ts`，第 5–16 行；`CANCELLING` 出现次数 0，`labels.ts` /
`hud.ts` 同样为 0）。三个可观察后果，按渲染路径逐条列出：

| 位置 | 改前代码 | 症状 |
| --- | --- | --- |
| 任务详情页头 | `TaskDetailPage.tsx` `ENGINE_STATE_LABELS[task.state]` | 查表得到 `undefined`，整段状态文本渲染为空 |
| 任务面板（inspector） | `TaskInspector.tsx` `ENGINE_STATE_LABELS[task.state]` | 同上，空白 |
| 任务列表状态徽标 | `labels.ts` `toTaskStatus()` 无分支 → 落到 `return 'running'` | 窗口期内显示「运行中」，与真实语义相反（已请求取消） |
| HUD 执行器槽 | `hud.ts` `ACTIVE_STATES` 不含 `CANCELLING` | 该任务不算活跃，槽位显示「空闲」，活跃计数少 1 |
| 列表筛选/副标题 | `TasksPage.tsx` 无 `cancelling` 段 | 只能从「全部」里找到，计数不单列 |

`ENGINE_STATE_LABELS` 与 `STATUS_LABELS` 都是 `Record<EngineState, string>` /
`Record<TaskStatus, string>`；联合类型里没有 `CANCELLING`，所以 TypeScript 不会报缺
键——这正是「类型看不见的状态」在运行时变成空白的原因。

引擎侧不在本卡范围：`CANCELLING` 的持久化与收敛写在 `src/state.js`
（`ORCH_STATE.CANCELLING`、`PROCESS_STATE.CANCELLING`），属 Claude 的 1.4 / Q-C 提
交。本卡只做 GUI 侧的类型、标签、列表、HUD、操作可用性。

## 2. 改动清单（`115fa91`，行号以 HEAD 为准）

| 文件 | 行 | 内容 |
| --- | --- | --- |
| `gui/src/types.ts` | 5 | `TaskStatus` 增加 `'cancelling'` |
| `gui/src/types.ts` | 26 | `EngineState` 增加 `'CANCELLING'`（注释写明非终态，`CANCELLED` 只在进程退出后写入） |
| `gui/src/lib/labels.ts` | 17 | `STATUS_LABELS.cancelling = '取消中'` |
| `gui/src/lib/labels.ts` | 42 | `ENGINE_STATE_LABELS.CANCELLING = 'CANCELLING · 取消中'` |
| `gui/src/lib/labels.ts` | 77–79 | 新纯函数 `isCancellingEngineState(state)` |
| `gui/src/lib/labels.ts` | 85–87 | `toTaskStatus('CANCELLING') → 'cancelling'`（放在 `CANCELLED` 之前，避免被默认分支吞掉） |
| `gui/src/lib/labels.ts` | 72–74 | `isTerminalEngineState()` 保持 `CANCELLING` 非终态（不改动，轮询继续） |
| `gui/src/lib/hud.ts` | 61 | `ACTIVE_STATES` 加入 `CANCELLING`（槽位仍算活跃、仍占位） |
| `gui/src/lib/hud.ts` | 167–175 | 执行器槽：`statusText = '取消中'`，`detail` 说明「取消请求已发出，等待进程退出确认」 |
| `gui/src/lib/hud.ts` | 246–255 | Muse 槽：全部活跃任务都在取消中 → 「取消中」，否则「N 个任务进行中（其中 M 个取消中）」 |
| `gui/src/pages/TasksPage.tsx` | 44 | `STATUS_TONE.cancelling = 'neutral'`（中性色，不用「运行中」绿） |
| `gui/src/pages/TasksPage.tsx` | 148–152 | 仅当有该状态任务时，才插入「取消中 N」筛选段 |
| `gui/src/pages/TasksPage.tsx` | 181 | 副标题追加「· N 个取消中」 |
| `gui/src/pages/TaskDetailPage.tsx` | 56 / 169 / 301 / 305 | 徽标色、`cancelling` 判定、取消按钮 `isDisabled` + tooltip「取消请求已发出，正在等待进程退出确认」 |
| `gui/src/components/TaskInspector.tsx` | 56 / 322 / 390 / 394 | 同上（inspector 内取消按钮在窗口期内禁用，避免二次请求） |
| `gui/test/task-status.test.ts` | 1–71 | 4 条规格测试：状态表无空标签、CANCELLING 与 CANCELLED 区分、非终态、既有状态映射不回归 |
| `gui/package.json` | 19 | `test:chat` 注册 `test/task-status.test.ts` |

设计取舍：

- **不把 `CANCELLING` 当终态。** 终态会让详情页停止轮询，而窗口期的结局可能是
  `CANCELLED` 也可能是 `stop_unverified` 冻结（Q-B/Q13）。终态判定只在
  `isTerminalEngineState()` 里，那里没有 `CANCELLING`。
- **列表徽标不沿用「运行中」。** 用户理解的「运行中」与「已请求取消、等进程退出」
  是两件事；单列 `取消中` 且用中性色，避免误读成正常推进。
- **窗口期内禁用取消入口。** 二次点击只会重入同一窗口；按钮 tooltip 说明原因，而不是
  无声禁用。

## 3. 验证

验证在同一台机器、同一工作区、**当前 HEAD `b9b560e`**（Claude 的 1.6 修复与 blocked
文案在本卡期间合入，改动 `gui/src/lib/labels.ts`、`gui/src/pages/TaskDetailPage.tsx`，
与 `CANCELLING` 逻辑无冲突；合入后本卡全部验收重跑）上完成。

### 3.1 GUI typecheck — 0 错

```
> agent-workbench-gui@0.1.0 typecheck
> tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.electron.json
exit code 0
```

### 3.2 GUI 测试 — 全过

```
> npm run test:layout && npm run test:chat
ℹ tests 16   ℹ pass 16   ℹ fail 0     (layout)
ℹ tests 185  ℹ pass 185  ℹ fail 0     (chat; 181 baseline + 4 new)
```

4 条新测试即 `test/task-status.test.ts`；其中「every engine state has a non-empty
label」把 `EngineState` 全部 10 个成员逐个断言非空标签，作为「空白状态」这一类回归的
守门测试。

### 3.3 renderer 构建

```
> node scripts/build-renderer.mjs
dist/assets/index-DGLyWVyr.js  1,534.21 kB │ gzip: 484.78 kB
✓ built in 13.18s
```

### 3.4 运行时探针（真实 renderer bundle + mock IPC）

单元测试无法覆盖 HUD 槽位文案：`gui/src/lib/hud.ts` 用无扩展名的相对导入
（`./chat`、`./engine`、`./hud-counters`、`./agent-status`），`node --experimental-strip-types`
无法加载它（现有 GUI 测试同样不导入 `hud.ts`）。因此用仓库已有的「mock
`window.workbench` + CDP 驱动真实构建产物」手法做端到端观察：

```powershell
cd gui; npm run build:renderer
npx vite preview --port 4173 --strictPort
# 一个带 --remote-debugging-port=9333 的浏览器，已打开 http://127.0.0.1:4173
node docs/testing/scripts/can-status-probe.mjs '#/tasks' <out.png>
node docs/testing/scripts/can-status-probe.mjs '#/tasks/task_cancelling_0001' <out.png>
```

mock 返回三条任务：`task_cancelling_0001`（dsh / `CANCELLING`）、
`task_running_0002`（claude / `WORKING`）、`task_cancelled_0003`（dsh /
`CANCELLED`）。结果（`docs/testing/evidence/phase1-gui-cancelling-*.json`）：

**任务列表**（`#/tasks`，`errors: []`）

- 行单元格：`GUI 收尾：CANCELLING 状态补齐 #task_cancelling_0001 CANCELLING |
  dsh | 取消中 | 01:10 | …` —— 状态列是「取消中」，不是空白，也不是「运行中」。
- 筛选段：`全部 3 | 运行中 1 | 取消中 1 | 历史 1 | 成功 0 | 失败 0 | 已取消 1`。
- 副标题：`3 个任务 · 1 个运行中 · 1 个取消中 · 最后更新 …`。
- 截图：`docs/testing/screenshots/phase1-gui-cancelling-01-tasks.png`。

**HUD 槽位**（同一页，`aria-label` 即槽位状态文案）

- `dsh，取消中，1 个活跃任务` —— 取消中任务仍计入活跃（旧代码这里是「空闲」）。
- `Claude，干活中，1 个活跃任务`、`Muse，干活中，2 个活跃任务` —— 其他槽位不受影响。
- 收起态槽位只显示图标，文案在 `aria-label` / 悬浮层，故用属性断言而非像素。

**任务详情**（`#/tasks/task_cancelling_0001`，`errors: []`）

- 头部：徽标「取消中」，副行 `执行器 dsh · 状态 CANCELLING · 取消中 · 派发于 20:00:00`。
- 右栏「任务信息 · 引擎状态」：`CANCELLING`。
- 取消动作：可见的「取消任务」按钮 `aria-disabled="true"` 且带 tooltip（窗口期内不可再发）。
- 截图：`docs/testing/screenshots/phase1-gui-cancelling-02-detail.png`。

两条路由的 `window.__p5errors` 均为空数组，即渲染期无未捕获异常。

### 3.5 后端未动

`git show --stat 115fa91` 只含 `gui/**` 8 个文件；`src/**`、`test/**`（后端测试）均未
出现在该提交里。

## 4. 未验证 / 边界（明确列出）

1. **没有真实引擎在跑。** 探针用 mock IPC 返回引擎形状的数据，验证的是 renderer 的渲染
   与状态映射，不是引擎到 GUI 的整条链路。真实 `CANCELLING → CANCELLED` 的时序、kill
   确认耗时、`stop_unverified` 冻结后的 UI 落点，属 1.4/Q-C 的集成验收，本卡未跑。
2. **Electron 壳未启动。** 探针跑的是 `gui/dist` 的 renderer，没有经过 preload/IPC 真
   链路，也没有安装 `app.asar`（按约束禁止）。
3. **HUD 悬浮层展开态未逐字断言。** 点 HUD 槽位的行为是「跳转到该槽位的当前任务」，
   探针点击后进入详情页；槽位文案通过 `aria-label` 断言。悬浮层内的 `detail` 文案
   （「取消请求已发出，等待进程退出确认」）只有代码级证据（`hud.ts:173–175`），未做像素
   级断言。
4. **inspector 抽屉未打开。** `TaskInspector` 的 `取消中` 徽标与禁用逻辑是同一份
   `isCancellingEngineState()`/`STATUS_TONE` 代码，由 typecheck 的 `Record<TaskStatus,…>`
   完整性 + 详情页同源实现覆盖，没有单独截图。
5. **未知状态的容错没变。** 引擎若新增一个 GUI 不认识的 `EngineState`，`toTaskStatus`
   仍会回落到 `running`、`ENGINE_STATE_LABELS` 仍会渲染空。本卡只补齐 `CANCELLING`；
   把「未知状态」做成显式兜底（如 `UNKNOWN · <raw>`）建议单开卡，避免与 1.4 状态机
   扩展抢同一文件。
6. **`gui/src/types.ts` 的 `EngineState` 与引擎 `src/state.js` 没有生成式同步机制。**
   两边靠人肉对齐；本次能发现空白，是因为交叉评审先看到了引擎持久化 CANCELLING。

## 5. 复现清单

```powershell
cd C:\Claude\agent-workbench\gui
npm run typecheck          # 0 errors
npm test                   # 16/16 layout + 185/185 chat
npm run build:renderer     # ✓ built

# 运行时探针（需要 4173 的 preview + 9333 的 CDP 浏览器）
node ..\docs\testing\scripts\can-status-probe.mjs '#/tasks' can.png
```

## 6. 相关提交

- `115fa91` feat(gui): Phase 1 GUI - show CANCELLING task status (Q-C) —— 本卡代码。
- `bd510bc` / `068c06e` —— 卡片基线与 Q-C 决策记录。
- `b9b560e` —— Claude 的 1.6 B1/B2/B3/E1 + blocked 文案（本卡验证时 HEAD；同改了
  `labels.ts`、`TaskDetailPage.tsx`，已重跑全部 GUI 验收）。