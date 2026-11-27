# Phase 1.5 交叉评审（Claude 复审 dsh 结构化结果提交）

> 评审对象：`6b5ce26` fix(executor): Phase 1.5 — dsh emits explicit structured result (Q1=B)
> 及后续证据提交 `a82043c`、`1699c75`、`abefb9c`（评审时 HEAD `abefb9c`）
> 评审基线：分支 `gui/group-chat-upgrade`；产品代码基线 `074d00c`（1.4/1.6 之后）
> 评审日期：2026-11-27 · 评审人：Claude · 派发：Muse 群聊 seq 161（task `b26c214c`；第二轮复核 task `6a7146b5`，见 §7）
> 性质：**只读评审 + 源码逐行核对 + 回归复跑 + 记录回放**。未改产品代码、未安装、未重启引擎、未 push、未触碰生产库、未改前端。
> 结论分级：**[源码验证]** / **[实测]** / **[文档确认]** / **[推测]**（推测均显式标注）。
>
> 范围内说明：提交序列里 `3248640`（1.4 restart recovery FAILED projection）夹在
> `a82043c` 与 `1699c75` 之间，但它属于 1.4 的调度器修复，不在本轮 1.5 卡片的待审范围；
> 本轮按 HEAD `abefb9c` 上 1.5 相关代码行核对。

---

## 0. 总 verdict

**PASS（0 条阻断；2 条文档行号 errata，3 条观察项）。**

| 评审项 | verdict | 关键证据 |
|---|---|---|
| 1. 结构化结果契约 | **PASS** | `RESULT_CONTRACT` 追加于 `dsh.js:210`；`parseDshResult` `dsh.js:74-116` 对空 stdout/无块/未闭合/非法 JSON/空 summary/未知 status/模板回显一律返回 `result=null` **[源码验证+实测]** |
| 2. 语义（Q1=B） | **PASS** | success+exit0→COMPLETED；failed/blocked→FAILED 保留 summary；exit≠0 不被 success 块升级；无块→FAILED/`no_result` 且不自动回复 **[源码验证+实测]** |
| 3. 与 1.4 衔接 | **PASS** | files 落 `tasks.files_modified_json`（空则保留旧值）；完成日志 `run=` 与 `result=<source>/<status>` 同一行 **[源码验证+实测]** |
| 4. 回归 | **PASS** | typecheck 62/0；`npm test` 198/197/1（唯一失败为既有 P0-1）；`phase1-15` 15/15 ×6 次 **[实测]** |
| dsh 两个问题 | 已给意见（§5） | ① 建议小幅补 `blocked` 可辨识性；② 并入 Run/租约层，另开一张跟踪卡 |
| 文档 `PHASE1_15_DSH_RESULT_2026-11-27.md` | **PASS**（E1/E2 行号 errata） | 结论与源码一致；两处 `file:line` 引用在 HEAD 上已漂移 |

---

## 1. 方法与边界

1. 打开 `6b5ce26` 完整 diff，并逐行核对 HEAD `abefb9c` 的当前工作树；行号均按 HEAD 标注。
2. 复跑后端回归：`npm run typecheck`、`npm test`、`node --test test/phase1-15.test.js`（单文件连跑 6 次）。
3. 用 `parseDshResult()` **回放**文档 §9 记录的真实 dsh stdout，独立复核其解析结论。
4. 阅读消息层收口（`messages.js`）与 1.4 Run 落库（`scheduler.js:_finishRun`）以确认"不自动回复"和"Run 是否带 status/files"。
5. **未覆盖（第一轮）**：真实 dsh CLI 第一轮**未重跑**（真实模型调用/额度消耗；文档 §9 已如实声明该探针为"实现期实测"）；GUI 未重跑（`git diff 074d00c abefb9c -- gui gui/electron package.json` 为空，`src/` 外本次不含前端改动）。**第二轮已补跑真实 dsh CLI 探针并复现成功，见 §7。**

---

## 2. 回归基线（本机实测）

| 命令 | 结果 | 与基线对比 |
|---|---|---|
| `npm run typecheck` | `checked 62 JavaScript files; 0 failure(s)` | 一致，0 错 |
| `npm test` | `tests 198 / pass 197 / fail 1` | 基线 198/197/1 一致，无新增失败 |
| 唯一失败 | `test/security-isolation.test.js:180`（断言在 `:285`）：`TEMP` 值等于 `.tmp-sandbox` | 与既有 P0-1 环境项同一条，非本次引入 |
| `node --test test/phase1-15.test.js` | **15/15 pass**，连跑 6 次（首轮 + 复跑 5 次）均 15/15 | 与提交自述一致 |

文档 §9 真实探针回放 **[实测]**：把文档记录的真实 stdout（`pong` + 结果块）喂给当前 `parseDshResult()`，得到
`{"result":{"status":"success","summary":"Replied with the single word pong as requested.","files":[]},"reason":null}`，
与文档 §9 声称的解析结论逐字一致。该回放只证明"记录的输出按当前解析器可得 success"，**不**证明模型合规率（样本 1，文档已如此声明）。
第二轮直接用当前模块里的 `RESULT_CONTRACT` 重新调用真实 `dsh --profile headless`，再次得到合规块（exit 0，解析为 `success`），详见 §7。

---

## 3. 逐项核对

### 3.1 结构化结果契约 — PASS

**契约注入 [源码验证]**
- 标记 `RESULT_BEGIN`/`RESULT_END`：`src/executors/dsh.js:30-31`。
- 契约文本 `RESULT_CONTRACT`：`src/executors/dsh.js:36-49`；占位符 `<...>` 不是合法 JSON 值，回显即解析失败。
- 追加位置：`src/executors/dsh.js:210` —— `${task.resume ? stitchPrompt(...) : task.prompt}${RESULT_CONTRACT}`。resume 时历史在前、契约在最后，符合"模型最后读到的指令"。
- e2e 通过桩 dsh 读 argv 断言 `argv.includes(RESULT_BEGIN)`（`test/phase1-15.test.js:243-246`），证明契约确实进入传给 dsh 的 prompt **[实测]**。

**解析器 `parseDshResult` [源码验证]**（`dsh.js:74-116`）
- 空/空白 stdout → `reason='stdout is empty'`（:76）。
- 无 BEGIN → `'no WORKBENCH_RESULT block'`（:79）；`end < begin` → `'not terminated'`（:80）。
- `lastIndexOf(BEGIN)` / `lastIndexOf(END)` → **最后一块生效**；前面回显的示例/草稿不生效（:77-78）。契约写"exactly one"、解析器对"多个"取最后一块，属于对表现层的宽容、已声明（文档 §3），不构成缺陷。
- 围栏 JSON：`^```(?:json)?\s*([\s\S]*?)\s*```$`（:83-84）。
- 非对象、空/非字符串 summary、未知 status 均拒绝（:92-107）；模板回显（summary 同时含 `<...>` 与 `your conclusion`/`non-empty`）拒绝（:100-102）。
- files 仅收非空字符串、去重、上限 200（:109-113）。

**无块 → 无结果事件 [源码验证]**：`onExit` 仅在 `parsed.result` 存在时 `ctx.setResult`（`dsh.js:275-303`）；否则只写两条 system 日志（原因 + stdout 尾部，`dsh.js:304-310`），**不造结果**。随后调度器走 1.2 规则（`scheduler.js:670-687`）判 `FAILED/blocker=no_result`；消息层在 `task.state !== 'COMPLETED'` 时把 origin 标 `failed` 且直接 return、不发自动回复（`messages.js:1566-1570`）。**[实测]** 由 `phase1-15` 的 no-block/empty 用例覆盖终态与日志；"不自动回复"为结构性保证（state 门），由 1.2 路径覆盖，本卡 e2e 未单独接消息层断言（见 E5）。

### 3.2 语义 — PASS

- **success 块 + exit 0 → COMPLETED**：`isError = status !== 'success'`（`dsh.js:282`）；`finish()` 在 `code===0 && !result.isError` 且 `result.text` 非空时置 `COMPLETED`（`scheduler.js:670-687`）。**[实测]** `phase1-15` 成功用例断言 `state=COMPLETED`、`summary`、`files_modified_json`、日志 `dsh result block accepted: status=success files=1` 与 `result=dsh-result-marker/success`。
- **failed / blocked 块 → FAILED**：`isError=true` 使 `finish()` 落到 else 分支（`scheduler.js:688-692`），终态 `FAILED`；`summary` 在 `scheduler.js:694` 保留并落库。**[实测]** failed 用例断言 `state=FAILED`、`summary` 保留、日志 `result=dsh-result-marker/failed`。
- **exit≠0 不被 success 块升级**：`code !== 0` 直接进 else 分支（`scheduler.js:688`），`isError=false` 也无法走 COMPLETED 分支。**[实测]** exit=3 用例断言 `state=FAILED`、`exit_code=3`。
- **无块原因与 stdout 尾部入日志**：`dsh.js:307-309`。**[实测]** no-block 用例断言 `without a usable result block: no WORKBENCH_RESULT block` 与 `completed without result`。

### 3.3 与 1.4 的衔接 — PASS

- **files → `tasks.files_modified_json`**：`scheduler.js:695-710`；无 files 时保留 `task.files_modified_json ?? null`（不覆盖旧值）。`statusPayload().files_modified` 从该列解析（`scheduler.js:1073-1074`），e2e 断言 `status.files_modified === ['docs/testing/report.md']` **[实测]**。
- **完成日志同带 `run=` 与 `result=`**：`scheduler.js:737-744`，`finished state=... run=... exit=... result=dsh-result-marker/<status>` 单行。
- **观察（非缺陷）**：`_finishRun()` 落 Run 的 `result_json` 目前只含 `{summary}`（`scheduler.js:557`），Run 层未携带 `status`/`files`。文档 §7 用词是"可直接映射"（未来可映射），并未声称已映射，故不与本轮验收冲突；但与 §5 的问题①相关，见下。

### 3.4 回归与测试证据 — PASS

- typecheck 62/0、`npm test` 198/197/1、`phase1-15` 15/15 ×6 次，全部与提交自述一致 **[实测]**。
- 偶发失败加固：桩进程改用 `process.exitCode = N` 自然退出以刷出管道（`test/phase1-15.test.js:171-184`）；失败断言携带 `state/blocker/exit/summary` 与完整任务日志 `context()`（`:189-195`）。根因未证实这一点，文档 §6.1/§8-6 已如实标注，我同意其"不把未证实机制写成结论"的口径；本轮 6 连跑未复现。

---

## 4. Errata 清单

| 编号 | 严重度 | 位置 | 问题 | 更正 |
|---|---|---|---|---|
| E1 | 低（文档） | `docs/testing/PHASE1_15_DSH_RESULT_2026-11-27.md:121` | 引用 `src/messages.js:1560-1563` 作为"origin 标 failed、不发自动回复"的出处；HEAD 上该区间是 `held/failed` 已答复分支 | 实际逻辑在 `src/messages.js:1566-1570`（`if (task.state !== 'COMPLETED')`） |
| E2 | 低（文档） | 同文档 `:13`（§1） | 引用 `src/scheduler.js:420-437` 作为 1.2 成功条件；HEAD 上该区间是 token 签发/prompt 渲染代码（1.4 重排后已漂移） | 1.2 成功条件在 `src/scheduler.js:670-687` |
| E3 | 观察 | `dsh.js:282` + `scheduler.js:688-692` | `status=blocked` 与 `status=failed` 都落 `FAILED` 且 `blocker=null`，任务层无法区分"agent 自述被阻塞"与进程/结果失败；`_finishRun` 的 `result_json` 也只存 summary（`scheduler.js:557`）。当前只有自由文本 summary 与日志 `result=.../blocked` 可辨 | 属问题①，建议单列小卡（§5） |
| E4 | 观察 | `dsh.js:100-113` | 模板回显守卫只校验 `summary`，未校验 `files`；若 summary 为真实结论而 `files` 含 `<relative/path>` 占位，可能被当文件名落库 | 低危；可在 1.6 路径校验卡一并处理 |
| E5 | 观察 | `test/phase1-15.test.js` | e2e 断言任务终态/blocker，但未接一个带 origin 消息的 chat 任务来断言"确实没有自动回复"；该保证是结构性的（`messages.js:1566`），由 1.2 路径覆盖 | 可选补 1 条消息层集成用例，非阻断 |

> E1/E2 均为**文档行号**问题，源码行为无偏差；E3–E5 为观察项，不改变本次 PASS 结论。

---

## 5. 对 dsh 两个问题的意见

### ① `status=blocked` 现在落 `FAILED` 且 `blocker=null`，UI 分不出"agent 自述被阻塞"

**意见：值得区分，但用小步、不开新顶层状态。** 具体：
- 在 `finish()` 把握手结果 `entry.result.status` 映射为专用 blocker（如新增 `BLOCKER.AGENT_BLOCKED='agent_blocked'`；同理可给自述 `failed` 一个 `agent_failed`），`state` 仍保持 `FAILED`，避免向 wake/messages/recovery 扩散新终态。
- 同时把 `_finishRun()` 的 `result_json` 从 `{summary}` 扩为 `{summary,status,files}`（`scheduler.js:557`），让 Run 层携带 agent 的声明状态；这也正好兑现文档 §7 "可直接映射" 的伏笔。
- UI 侧加 badge/文案"agent 自述被阻塞"，与进程/工具失败区分开。
- 这是产品取舍，建议**单列一张小卡**，不阻断 1.5；在本轮 1.5 里保持现状并在残余项（文档 §8-7）中保留披露即可。

### ② 1.5 另两个子项（同 session 活动任务互斥、`setSessionId` 同步 `sessions` 表，R10）并入 1.4 还是单开卡

**意见：并入 Run/租约层，另开一张有独立验收的跟踪卡；不要重开已落地的 1.4。**
- 1.4 已经落地（`074d00c` 早于 `6b5ce26`），且已有 Run 租约：`lease_owner`/`lease_expires_at` 续约（`scheduler.js:536-541`）、恢复时按 lease 判定归属（`scheduler.js:1239` 起）。"同一 session 只允许一个活动 Run"本质就是**按 session 维度的租约/唯一约束**，放进租约层最自然，能避免在 `launch()/finish()` 里再堆一套并行锁——而这正是 dsh 本轮刻意避开的同函数冲突区。
- `setSessionId` 同步 `sessions` 表（R10）是存储层的小修：当前 `ctx.setSessionId` 只改 `entry.sessionId` 与 `tasks.session_id`（`scheduler.js:374-378`），未调用已有的 `store.ensureSession()`（`store.js:1203`），因此真实 session 可能没有 `sessions` 行。可随同一张卡走，但要有单独验收（`sessions` 行存在、`updated_at` 刷新、`getSession` 非空）。
- 结论：开一张 **1.5b / R10** 卡，内容 = "session 租约（每 session 单活动 Run）+ setSessionId 同步 sessions 表"，挂靠 Run/租约模型；不要把它塞进已完成的 1.4 重开分支，也不要实现第三套锁。

---

## 6. 结论

**PASS。** 结构化结果契约、解析严格性、Q1=B 语义、与 1.4 的 files/日志衔接均实现正确且有测试支撑；回归与提交自述一致（typecheck 62/0；198/197/1，唯一失败为既有 P0-1；`phase1-15` 15/15 连跑 6 次）。
仅两处**文档行号**需更正（E1/E2），另有三个不阻断的观察项（E3–E5）与两个设计问题意见（§5）。**无产品代码缺陷，建议放行 Phase 1.5 收口。**

| 验收项 | 结论 |
|---|---|
| dsh 任务结束均有显式 result 事件 | **PASS**（有块才 COMPLETED；桩 5 条 e2e） |
| 空输出 / 无块判 `FAILED/no_result` | **PASS**（e2e + 1.2 路径） |
| 与 Claude 1.2 语义一致 | **PASS**（同一 `BLOCKER.NO_RESULT` 路径；不自动回复 `messages.js:1566`） |
| 不新增测试失败 | **PASS**（198/197/1，唯一失败为既有 P0-1） |
| 未 push / 未重启 / 未安装 / 未改前端 | **遵守**（本轮评审亦未触碰） |

---

## 7. 第二轮独立复核补记（task `6a7146b5`，2026-11-27）

对同一待审提交序列做第二轮独立复跑，**不采信第一轮结论**。产品代码仍为 HEAD `abefb9c`
（第一轮仅新增本报告提交 `f736c24`，未改 `src/`）。

### 7.1 复跑结果（本机实测）

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | `checked 62 JavaScript files; 0 failure(s)` |
| `npm test` | `tests 198 / pass 197 / fail 1`，唯一失败仍是既有 P0-1 环境项（`test/security-isolation.test.js:180`，断言在 `:285`，`TEMP` 等于 `.tmp-sandbox`），无新增失败 |
| `node --test test/phase1-15.test.js` ×6 | 6 轮均 15/15 pass |
| 真实 dsh CLI 探针 | **重跑并复现**：用当前 `RESULT_CONTRACT` 调用 `dsh --profile headless`，exit 0，stdout 为 `pong` + 完整 `<<<WORKBENCH_RESULT>>>` 块；`parseDshResult()` 解析为 `status=success`、`reason=null`。第二次样本的 summary 措辞与文档 §9 记录不同（把 `pong` 加了引号），属模型输出非确定性，协议与解析结论一致；样本仍为 1，不据此声称合规率 |

### 7.2 行号复核

HEAD 上重新核对全部关键引用，均与源码一致：`dsh.js:30-31/36-49/74-116/210/275-303/282/304-310`、
`scheduler.js:670-687/688-692/694/698-710/740-744/557`、`messages.js:1566`。第一轮的 E1/E2
文档行号 errata 仍然成立（`PHASE1_15_DSH_RESULT_2026-11-27.md:13` 与 `:121` 的引用已漂移）。

### 7.3 第二轮新增观察（均不阻断）

- **N1（低，文档/契约一致性）**：`parseDshResult` 接受 `ok/done/completed/pass/error` 等别名
  （`dsh.js:51-56`，有测试覆盖），比契约正文"exactly one of success/failed/blocked"更宽松。
  这不违反 Q1=B（仍要求显式块与非空 summary），但建议后续在契约里注明别名，或收窄为严格三值。
- **N2（低，健壮性）**：解析用 `lastIndexOf(BEGIN)` 与 `lastIndexOf(END)` 配对。若有效块之后
  又出现一个无 `END` 的游离 `BEGIN`，`end < begin` 会把整段 stdout 判为 `not terminated` 而丢弃
  前面的有效块。契约要求"exactly one"，严格拒绝可接受；记录以备将来排查"块被判无效"。
- **N3（低，证据）**：真实探针两次 summary 措辞不同，说明 §9 的样本文本不可逐字复现，但
  "退出 0 + 合规块 + 解析 success"这一结论可复现。

**第二轮 verdict：PASS，结论不变（0 条阻断；E1/E2 文档行号 + E3–E5、N1–N3 观察）。**