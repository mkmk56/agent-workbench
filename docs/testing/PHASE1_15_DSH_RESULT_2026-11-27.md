# Phase 1.5 — dsh 结构化结果事件（Q1=B）

> 日期：2026-11-27 · 分支：`gui/group-chat-upgrade` · 代码基线：`c016e26` · 落地基线：`074d00c`（Claude 的 1.4 Run + 1.6 worktree 之后）
> 负责人：dsh · 状态：**已实现、本机验证通过、待 Claude 交叉评审**
> 相关决策：**Q1=B**（必须有执行器显式结果事件，否则 `completed_without_result` / `FAILED`）
> 范围约束：只改本地分支；未 push；未重启引擎；未安装 `app.asar`；未改 `engine.env` / token；未动前端。

---

## 1. 背景：为什么 1.5 必须做

1.2（`541c4d8`）把 `finish()` 的成功条件改成“显式 result 事件 + 非空 summary”，
`src/scheduler.js:420-437`。但 dsh 的 `onExit` 仍然无条件构造结果：

```js
// 旧代码 src/executors/dsh.js:160-189
const summary = out.trim();
ctx.setResult({ isError: info.code !== 0, text: summary, ... });
```

于是 dsh 的“显式结果”实际上是 **exit 0 + 非空 stdout**：只打印进度/噪声、没给最终
结论的任务依旧 `COMPLETED`，消息层也会自动回复。Phase 1 P0 交叉评审把它记为
**E2（中，功能残留）**（`docs/upgrade/CROSS_REVIEW_P0_2026-11-27.md:86`），
并排入升级计划 **1.5**（`docs/upgrade/UPGRADE_PLAN_2026-11-27.md:126`）。

本卡把 dsh 的结果判定从“推断”改成“声明”：提示词要求一个机器可读的结果块，执行器
只认这个块；没有块就没有 result 事件，由 1.2 的 `FAILED/no_result` 规则收口。

## 2. 范围说明（与升级计划 1.5 的差异）

派发卡（Muse 2026-11-27 13:48）的验收是：

- dsh 任务结束均有显式 result 事件；
- 空输出判 `FAILED/no_result`；
- 与 Claude 的 1.2 语义一致。

升级计划 1.5 的卡片还包含两个子项：**同 session 活动任务互斥** 与 **`setSessionId`
同步 `sessions` 表**（R10）。本次派发卡的验收未列这两项，且 Claude 正在同一分支上
实施 1.4 Run 建模（会重写 `scheduler.js` 的 `launch/finish` 与 `store.js` 的运行模型），
同函数并发改动会产生冲突。因此本轮：

- **做了**：dsh 结构化结果事件、结果里的 files 落库、回归测试、本文档；
- **没做（明确留给后续卡片 / 交叉评审裁定）**：session 级互斥、`setSessionId`
  同步 `sessions` 表。见 §8「待确认」。

> 说明：本轮为避免与 Claude 的未提交改动互相覆盖，实现与测试在独立 git worktree
> （`C:\Claude\aw-1.5`，基线 `7d83687`）完成；提交时再落到
> `gui/group-chat-upgrade`，不触碰 Claude 的在途文件。

## 3. 结果协议

执行器在每个 dsh 任务的 **prompt 末尾**追加契约（`RESULT_CONTRACT`）：

```
[agent-workbench result contract]
Your run is not complete until your final answer contains exactly one result block:
<<<WORKBENCH_RESULT>>>
{"status":"<success|failed|blocked>","summary":"<your conclusion, non-empty>","files":["<relative/path>"]}
<<<END_WORKBENCH_RESULT>>>
Rules:
- Replace every <...> placeholder. The block must be valid JSON on its own.
- "status" is exactly one of "success", "failed", "blocked".
- "summary" is required and non-empty; ...
- "files" lists paths you created or changed, relative to your task working directory; use [] when nothing changed.
- Put the block at the very end of your final answer, after the prose, even when the answer is short.
```

解析器 `parseDshResult()` 的宽松/严格边界：

| 方面 | 规则 |
|---|---|
| 位置 | 取 stdout 中**最后一个**完整块（前面的示例/草稿不生效） |
| 包裹 | 允许块内是 ```` ```json ... ``` ```` 围栏 |
| JSON | 必须是对象；否则 `no result` |
| summary | 必须是非空字符串（trim 后）；否则 `no result` |
| status | `success/ok/completed/done/pass` → success；`failed/error/...` → failed；`blocked` → blocked；缺失/未知 → `no result` |
| 模板回显 | summary 里同时出现 `<...>` 占位符和 `your conclusion` / `non-empty` 时判为“回显模板”，不当结论 |
| files | 只保留非空字符串，去重，最多 200 条 |

**没有块 = 没有 result 事件**：执行器不调用 `ctx.setResult`，只写一条 system 日志说明
原因与 stdout 尾部；随后 `finish()` 走 1.2 的 `FAILED/no_result` 分支，不自动回复。

## 4. 实现位置

| 文件 | 位置 | 内容 |
|---|---|---|
| `src/executors/dsh.js` | `:30-31` | `RESULT_BEGIN` / `RESULT_END` 标记 |
| `src/executors/dsh.js` | `:36-49` | `RESULT_CONTRACT`（占位符不是合法 JSON，回显即解析失败） |
| `src/executors/dsh.js` | `:58-61` | `normalizeResultStatus()` 状态别名 |
| `src/executors/dsh.js` | `:74-116` | `parseDshResult()`（导出，便于单测与复评） |
| `src/executors/dsh.js` | `:210` | 契约追加到 prompt 末尾（resume 拼接历史之后） |
| `src/executors/dsh.js` | `:264-312` | `onExit`：有块才 `setResult`；无块只记日志、不造结果 |
| `src/scheduler.js` | `:695-713` | 结果里的 `files` 落 `files_modified_json`（无 files 时保留旧值） |
| `src/scheduler.js` | `:737-744` | 完成日志标注结果来源/状态（`result=<source>/<status>`） |

结果事件字段（`ctx.setResult`）：

```js
{
  isError: status !== 'success',   // 进程退出码另算，见 §5
  text: summary,
  status, files,
  source: 'dsh-result-marker',
  metrics: { provider, model, usage_source, latency_ms, session_id, ... }  // 与原来一致
}
```

## 5. 与 Q1=B / 1.2 的语义对齐

| 场景 | 执行器 | 任务终态 |
|---|---|---|
| 成功块 + exit 0 | `setResult(status=success)` | `COMPLETED`，summary/files 落库 |
| `failed` / `blocked` 块 + exit 0 | `setResult(isError=true)` | `FAILED`（保留 summary，供 UI 显示真实原因） |
| 成功块 + exit ≠ 0 | result 存在但退出码非 0 | `FAILED`（**退出码不会被“成功块”升级**） |
| 无块 + exit 0（只有进度文本） | 不 `setResult` | `FAILED` / `blocker=no_result`，不自动回复 |
| 空 stdout + exit 0 | 不 `setResult` | `FAILED` / `blocker=no_result` |
| 非法 JSON / 空 summary / 未知 status / 回显模板 | 不 `setResult` + 日志原因 | `FAILED` / `blocker=no_result` |

与 Claude 1.2 完全一致：两边都要求“显式结果 + 非空 summary”，失败原因都归到
`BLOCKER.NO_RESULT`，消息层都因 `task.state !== COMPLETED` 把 origin 标 failed、
不发自动回复（`src/messages.js:1560-1563`）。

## 6. 验证

环境：Windows，Node（`node --test`）。实现阶段在独立 worktree `C:\Claude\aw-1.5`
（基线 `7d83687`）完成，随后落到主工作区 `gui/group-chat-upgrade`（`074d00c` 之上）。

| 项目 | 命令 | 结果 |
|---|---|---|
| 语法检查（主工作区） | `npm run typecheck` | **62 files, 0 failure** |
| 新增回归（单文件，连跑 6 次） | `node --test test/phase1-15.test.js` | **15 tests, 15 pass**，6/6 次一致 |
| 全量后端（独立 worktree，实现期） | `node --test "test/*.test.js"` | **188 tests, 188 pass**（基线 173 + 新增 15） |
| 全量后端（落地后主工作区，连跑 8 次） | `npm test` | **198/197/1 ×8**，唯一失败恒为既有 P0-1 |

> 基线说明：Muse 给出的主工作区基线是 173/172/1，唯一失败为既有 P0-1 环境项
> （`security-isolation.test.js` 的路径断言，依赖工作区绝对路径）。落地后主工作区
> 为 **198/197/1**：唯一失败仍是同一个 P0-1 用例，**无新增失败**；198 与 188 的
> 差值是 Claude 1.4/1.6 同分支新增的 10 条用例。

### 6.1 提交前二次复核发现并修掉一处测试自身的偶发失败

首次在主工作区跑全量时，本卡的 `1.5 e2e: a failed status block fails the task even on exit 0`
失败过一次（同一轮 P0-1 也失败）：任务 `state=FAILED` 但 `summary=null`，与"块已解析、
summary 非空"的预期不符。定位与处理：

- 症状只可能是"结果块没被解析出来"或"launch 前抛错"两类；桩进程用 `process.exit(N)`
  结束，Windows 上 0/非 0 退出都可能丢掉管道里最后一段未刷出的 stdout，最后一行正是
  `<<<END_WORKBENCH_RESULT>>>`，丢掉后解析器报 `not terminated` → 无 result →
  `FAILED/no_result`，与观察到的 `state=FAILED, summary=null` 完全吻合。
- 两种机制都无法从事后日志证实（失败那轮未留全量日志），因此**不把机制写成结论**；
  改为两条加固：
  1. 桩进程改用 `process.exitCode = N` 自然退出，让 stdout 刷完再结束
     （`test/phase1-15.test.js:171-186`）；
  2. 五条端到端任务的断言消息附带 `state/blocker/exit/summary` 与完整任务日志
     （`context()`，`test/phase1-15.test.js:189-200`），下次真复现时可直接区分
     "块未解析"与"launch 失败"（后者日志会写 `launch failed:`）。
- 加固后：单文件 6 次、全量 8 次连续通过，未再复现。残留风险见 §8-6。

新增用例覆盖：

1. 合法块 → status/summary/files（去重、过滤非字符串）；
2. 围栏 JSON；
3. 多个块取最后一个；
4. 只有进度文本 → 无结果；
5. 空/空白 stdout → 无结果；
6. 空/缺失/非字符串 summary → 无结果；
7. 非法 JSON、未知 status、未闭合块 → 无结果；
8. 回显契约模板 → 无结果；
9. 状态别名归一；
10. 契约文本包含三个字段与标记；
11. 端到端：成功块 → `COMPLETED` + `files_modified_json` + 日志
    `dsh result block accepted` / `result=dsh-result-marker/success`；
12. 端到端：只有进度文本 → `FAILED/no_result`，summary `null`；
13. 端到端：空输出 → `FAILED/no_result`；
14. 端到端：`failed` 块 + exit 0 → `FAILED` 且保留 summary；
15. 端到端：成功块 + exit 3 → `FAILED`（退出码优先）。

端到端用桩 dsh 可执行文件（`WORKBENCH_DSH_ENTRY` 指向一个打印块/退出码的 Node 脚本），
验证的是**执行器 → 调度器 → DB/日志**整条链，不依赖真实模型输出。

### 真实 dsh 输出探针

用真实 CLI 做了一次最小合规探针（不经过引擎，不改配置）：

```powershell
dsh --profile headless ("Reply with the single word pong." + <RESULT_CONTRACT>)
```

结果见 §9。它的意义仅限于“当前模型会按要求输出块”，不能替代多轮真实任务统计。

## 7. 与 1.4 / 1.6 的关系

- 1.4（Run 建模）落地后，`entry.result` 会被 Run 事件/验收记录吸收；本卡的
  `source/status/files` 字段可直接映射到 Run 的 `acceptance/result`，无需重新设计协议。
- 1.6（per-task worktree）落地后，`files` 的语义是“任务工作区内相对路径”。本卡当前
  只做字符串校验，**不校验路径存在性或越界**；等 1.6 有了 per-task 根目录再补校验
  （已列入 §8）。

## 8. 残留与待确认

1. **session 互斥 + `setSessionId` 同步未做**（升级计划 1.5 的后两个子项，R10）。
   本派发卡未列该验收，且与 Claude 在途的 1.4 改动同函数。请交叉评审/老大决定：
   是并入 Claude 的 1.4（Run/租约天然做互斥），还是单开一张卡。
2. **模型不输出块即判失败**是 Q1=B 的必然代价。提示词已尽量强约束，但合规率只能靠
   真实任务统计；无块时任务日志会写明 `no WORKBENCH_RESULT block`，便于统计与排障。
3. **files 未做路径校验**（见 §7），最多 200 条、去重、只收字符串。
4. **R20 指标归因未动**（4.5 卡片）：ledger 仍是全局差值、session id 仍按 mtime 认领。
5. dsh 无原生 resume，`stitchPrompt` 仍是文本拼接；本卡未改变这一行为。
6. **偶发失败的根因未证实**（见 §6.1）：共观察到 1 次，已加固桩进程刷出与断言诊断，
   连跑 14 次未复现。若复评时复现，看新断言消息里的任务日志即可区分
   `no WORKBENCH_RESULT block`（块被截断）与 `launch failed:`（spawn/启动层）。
7. **`status=blocked` 的落点未单列**：blocked 只把 `isError` 置真，任务终态是
   `FAILED` 且 `blocker=null`，UI 看不出"agent 自述被阻塞"。是否要给 blocked 单独的
   blocker/状态与文案属于产品取舍（涉及 GUI 与 1.4 Run 状态映射），未擅自改，列入待确认。

## 9. 真实探针结果

命令（直接调用 CLI，不经过引擎、不改配置）：

```powershell
dsh --profile headless ("Reply with the single word pong." + <RESULT_CONTRACT>)
```

stdout（原文）：

```
pong

<<<WORKBENCH_RESULT>>>
{"status":"success","summary":"Replied with the single word pong as requested.","files":[]}
<<<END_WORKBENCH_RESULT>>>
```

exit code `0`。用本卡的 `parseDshResult()` 复跑该 stdout：

```json
{"result":{"status":"success","summary":"Replied with the single word pong as requested.","files":[]},"reason":null}
```

结论：当前 dsh headless 会按契约输出块（**1/1**）。样本量为 1，只证明“协议可被模型
执行”，不构成合规率统计；无块的任务会以 `no WORKBENCH_RESULT block` 记入任务日志，
后续可按日志统计真实合规率（§8-2）。

> 本次提交前二次复核**没有重跑**这条真实探针：它要嵌套调用一个真实 dsh（额外模型调用
> 与额度消耗），且不影响本卡的验收判定。此结论沿用实现期记录，标记为
> **[实测·实现期]**，不是本轮复核的实测。

## 10. 交叉评审建议核对点

- `src/executors/dsh.js:74-116` `parseDshResult`：空 summary / 未知 status / 模板回显是否真的返回 `null`；
- `src/executors/dsh.js:210`：契约是否确实进入传给 dsh 的 prompt（测试读 argv 断言）；
- `src/executors/dsh.js:264-312`：无块时是否**没有**调用 `setResult`；
- `src/scheduler.js:695-713`：`files_modified_json` 是否只在有 files 时覆盖，失败态是否保留真实 summary；
- `src/scheduler.js:737-744`：完成日志是否带 `result=<source>/<status>`（与 1.4 的 `run=` 同一行）；
- `test/phase1-15.test.js`：15 条用例是否覆盖 §5 的六种场景（含 §6.1 的两处测试加固）；
- 主工作区复跑 `npm test`，确认除既有 P0-1 外无新增失败（本次连跑 8 次：198/197/1）。

## 11. 结论

| 验收项 | 结论 |
|---|---|
| dsh 任务结束均有显式 result 事件（有块才完成） | **已实现 + 已验证**（桩进程 5 条端到端） |
| 空输出 / 无块判 `FAILED/no_result` | **已实现 + 已验证** |
| 与 Claude 1.2 语义一致 | **已实现**（同一 `BLOCKER.NO_RESULT` 路径） |
| 不新增测试失败 | **已验证**：主工作区 198/197/1，唯一失败为既有 P0-1 环境项 |
| 未 push / 未重启 / 未安装 / 未改前端 | **遵守** |