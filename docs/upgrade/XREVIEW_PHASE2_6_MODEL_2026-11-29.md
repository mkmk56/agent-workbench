# 交叉评审 — Phase 2.6 引擎层 per-agent 模型（Q14=B）

- 日期：2026-11-29
- 评审人：Claude（独立评审，非实现）
- 评审对象：
  - `c1e5964` feat(model): Phase 2.6 per-agent model config and Run records (Q14-B)
  - `48be420` fix(executor): drain stdout before settling a Run
- 分支：`gui/group-chat-upgrade`（本地；未 push）
- 基线：`f3e845a`（Phase 1 收口）；卡面基线 214 tests / 213 pass / 1 fail（既有 P0-1 环境项）
- 参考证据：`docs/testing/PHASE2_6_MODEL_2026-11-29.md`（仅参考；下列数字全部独立复跑）
- 约束：只读评审，未改产品代码；未 push、未重启引擎、未安装 app.asar、未改 engine.env/token。

---

## 1. 结论

**PASS。无 blocker。**

6 项评审点全部满足验收：

1. 模型随 Task/Run 记录，`task_status` 顶层、`run`、`execution` 均可读；
2. Claude 显式 `--model`；dsh 显式 per-task `--patch`，任务结束清理；
3. 优先级 `task-request > engine-config > claude-settings/dsh-profile > cli-default` 与 `model_source` 正确；
4. `process.js` 的 `exit`→`close` 确实消除了 Windows 下 stdout 未排空导致结果块截断的竞态；
5. 回归独立复跑无新增失败；
6. 已知限制基本可接受，但发现 1 条文档/安全声明与实际行为不一致（E-1，建议下一提交顺手修）。

### 独立复跑数字

| 项目 | 结果 |
|---|---|
| 后端 typecheck | `checked 63 JavaScript files; 0 failure(s)` |
| 新 suite `test/phase2-6-model.test.js` | 8 / 8 pass |
| 全量（`48be420` 干净 detached worktree） | **227 tests / 227 pass / 0 fail**（21.3s） |
| 全量（共享仓库，含根目录 `workbench.env` 与 Bash 注入的 `TEMP=.tmp-sandbox`） | **227 / 226 / 1**；唯一失败为既有 P0-1 环境项 `security-isolation.test.js:285` |
| GUI typecheck（`gui/`） | exit 0（`tsc --noEmit` ×2） |

基线 214 + 本分支 2.1/2.2 新增 5 + 2.6 新增 8 = 227，与观察一致；P0-1 的失败原因与基线完全相同（`actual === expected === C:\Claude\agent-workbench\.tmp-sandbox`，`assert.notEqual`），不是新增失败。

> 说明：卡面基线写的是 214/213/1，而当前分支已包含 Claude 的 2.1/2.2（`b3d282f`），所以全量总数是 227。为区分“提交本身”与环境噪声，评审在 `48be420` 的干净 worktree 里另跑一次，结果 227/227；共享仓库的 1 个失败完全由环境项导致。

---

## 2. 独立验证方法

共享仓库根目录存在未跟踪的 `workbench.env`，且 Bash 工具把 `TEMP/TMP` 指向 `<repo>/.tmp-sandbox`，两者都会触发既有 P0-1 测试。为避免把环境噪声误判成卡片回归：

1. `git worktree add --detach C:\Claude\aw-review-2.6 48be420`（干净检出，不含工作区 untracked 文件）；
2. `node_modules` 用 junction 复用主仓库依赖（不安装、不联网）；
3. 在 worktree 内用 `TEMP/TMP=C:\Claude\aw-review-tmp` 跑 typecheck、新 suite、全量；
4. 另在共享仓库原样跑一次全量，对齐基线；
5. 对测试未覆盖的分支另写独立探针（脚本放在仓库外的 `C:\Claude\aw-review-tmp\probes\`，未提交）：
   - v12→v13 升级路径（DROP 新列 + 删除 `schema_version` 13 后重开）；
   - 模型解析优先级/来源矩阵（6 种配置 + 空白/超长输入）；
   - dsh patch 内容、argv、终态清理、无 provider 分支；
   - `spawnProcess` 的 3000 行 stdout 排序（onLine 全部先于 onExit）。

---

## 3. 逐项核对

### 3.1 per-agent 模型随 Task/Run 记录，`task_status` 可读 — PASS

- `scheduler.createTask` 在 `scheduler.js:118` 用 `resolveTaskModel` 解析一次，同一值写入：
  - Task：`model` / `model_source`（`scheduler.js:140-141`）
  - Execution：`model`（`:156`）
  - Run：`model` / `model_source` / `provider`（`:177-178`）
  - `run_events.created` detail（`:190`）与任务日志（`:214-215`）
  - `createTask` 返回值（`:235-236`）
- `statusPayload` 顶层暴露 `model/model_source/provider`，`run` 与 `execution` 内也暴露（`scheduler.js:1300-1316`、`:1345-1347`）。
- Schema v13 `phase2-per-agent-model`（`store.js:1012-1022`）新增 `tasks.model_source`、`runs.model/model_source/provider`；`TASK_COLUMNS`/`RUN_COLUMNS` 与 `updateTask`/`updateRun` 白名单均已包含（`store.js:91-116`、`1084`、`1183`）。
- 独立探针：fresh DB 到 v13；把 v12 库的 4 个新列 DROP 并删除 version 13 后重开，迁移重新补齐，全部 PASS。

**结论**：验收“每个成员的模型在任务/Run 记录中可查；`task_status` 可查”成立。

### 3.2 Claude 显式 `--model` — PASS

- `buildClaudeArgs`（导出）在 `task.model` 非空时 `args.push('--model', task.model)`（`src/executors/claude.js:14`）。
- 单测 7 直接断言 argv；评审复跑 8/8。
- 未配置时 `task.model=null`，不传 `--model`，`model_source=cli-default`，属于优先级链最低档，行为明确。

### 3.3 dsh per-task `--patch` — PASS（附 E-1）

- `writeDshModelPatch` 生成：
  ```yaml
  - id: agent-default-model
    config:
      provider: "<provider>"
      model: "<model>"
  ```
  值用 `JSON.stringify` 生成 YAML 双引号标量，避免模型名被当作 YAML 语法（`src/executors/dsh.js:206-224`）。
- argv 为 `--profile headless --patch <task-config>/dsh-model.yml <prompt>`（`dsh.js:300-303`）；fake CLI 实测 `--patch` 存在且路径正确。
- 清理：patch 写在 `taskConfigDir` 下，scheduler 终态路径调用 `cleanupTaskMcpConfig`（`scheduler.js:964` 等）。独立探针在终态后 150ms 检查整个 task-config 目录已删除，PASS。
- 无 provider 分支：代码会 `skip patch` 并记录日志（`dsh.js:294-297`）。但真实 config loader 下该分支不可达，见 **E-1**。

### 3.4 优先级与 `model_source` — PASS

- `resolveTaskModel`：显式请求 > `resolveAgentModel`（`models.js:41-75`）。
- `resolveAgentModel`：`agentModels[agent]` → 旧扁平字段（`claudeModel` / `claudeEnv.ANTHROPIC_MODEL` / `dshModel`）→ `claude-settings` / `dsh-profile` → `cli-default`。
- 独立探针覆盖：engine-config、claude-settings、dsh-profile、cli-default、task-request 覆盖、空白请求回退、超长（>200）拒绝，全部 PASS。
- 执行器上报模型时回写 Task/Run，`model_source=reported`（`scheduler.js:984-1010`）；上报值优先是合理的“实际运行模型”审计语义。
- 注意：`task_send` 不接受/不继承模型，见 **E-3**。

### 3.5 `process.js` `exit` → `close` — PASS

- `close` 只在 stdio 全部关闭后触发；`finish` 先 flush 残留 `outBuf`/`errBuf` 再 `onExit`（`process.js:110-125`）。
- 独立探针：子进程写 3000 行后退出，`onExit` 时 `onLine` 已收到 3000 行（`lines=3000`）。
- `error` 与 `close` 双触发由 `exited` 守卫（`finish` 开头）挡住，不会重复结算。
- 理论风险（后台孙进程继承 stdio 会拖到 timeout）见 **E-7**；本机探针未能构造存活孙进程，3000 行场景正常。

### 3.6 已知限制评估

| 限制 | 评审意见 |
|---|---|
| dsh patch 需 provider + model | 设计上缺 provider 应 skip；实际实现被 `'deepseek'` 兜底绕过（E-1）。建议修。 |
| 只记录请求模型，不校验可用性 | 可接受。dsh 不做 catalog 校验；不可用时由实际请求报错，Task/Run 有记录；`reported` 会回写实际值。 |
| GUI 未改 | 与卡面一致。GUI 仍读 `agent.gateway.model`，不消费新字段，故 E-2 不影响当前 UI。 |

---

## 4. 非阻断 errata

### E-1（建议修，中低）dsh provider 的 `'deepseek'` 兜底让“缺 provider 不写 patch”的安全声明不成立

- 证据文档 §5.1 与 `dsh.js` 注释声称：只配 `WORKBENCH_DSH_MODEL` 而不配 provider、profile 也没有时，“engine 不写 patch、记录 cli-default”，“不会静默改路由”。
- 但真实 config loader 是 `dshProvider = WORKBENCH_DSH_PROVIDER || profile.provider || 'deepseek'`（`src/config.js:149`），**provider 永不为 null**。
- 独立探针（只设 `WORKBENCH_DSH_MODEL=model-on-bailian`，DSH_HOME 为空）：
  ```
  dshProvider= "deepseek"
  agentModels.dsh= {"provider":"deepseek","model":"model-on-bailian","source":"engine-config"}
  resolved= {"provider":"deepseek","model":"model-on-bailian","source":"engine-config"}
  ```
  即 dsh 会写 `provider: "deepseek"` 的 patch，而不是跳过。
- 影响：仅当运维只设 model、不设 provider、且模型不属于 deepseek 时触发；请求大概率报错（仍可审计），但“不会静默改路由”的安全保证不成立。`'deepseek'` 是 2.6 之前就存在的配置默认值，本卡把它从展示字段升级成了实际路由参数。
- 建议（任选其一）：
  1. `dshProvider` 默认改为 `null`，让 `dsh.js` 现有的 skip 分支可达；
  2. 在 `WORKBENCH_DSH_MODEL` 有值而 provider 缺失时，明确拒绝写 patch 并记录 `cli-default`；
  3. 至少修正证据文档 §5.1 与 `dsh.js` 注释，明确“缺 provider 时按 deepseek 路由”。
- 不影响卡面验收与现有测试，故列非阻断。

### E-2（记录，低）`agentInfo` 暴露的是 `source`，不是 `model_source`

- 证据文档 §2.3 写“`agentInfo()` 新增 `model/model_source/provider`”。
- 实际 `...resolveAgentModel(this.config, 'claude'/'dsh')`（`scheduler.js:1893`、`:1905`）展开的是 `{ provider, model, source }`，所以 agent_info 里是 `source`，**没有 `model_source`**。
- 当前 GUI 不读这两个字段（仍读 `agent.gateway.model`），故无现实影响；但后续 GUI 按文档对接会取错键。建议统一键名（要么 `resolveAgentModel` 返回 `model_source`，要么文档改口）。

### E-3（记录，低）`task_send` 不接受也不继承任务级模型

- `task_send`（`src/tools.js:304-328`）schema 只有 `task_id`/`session_id`/`prompt`，调用 `createTask({ agent, prompt, sessionId })` 时未传 `model`。
- 因此 `task_start({ model: 'X' })` 之后用 `task_send({ task_id })` 继续同一 session，第二次 Run 会按引擎默认模型解析，而不是沿用 X。两条 Run 各自记录 `model/model_source`，可审计，但同一 session 内模型可能切换。
- 若 Q14-B 的语义是“per-agent/引擎级”，这是可接受的；若期望“任务链继承任务级模型”，则是缺口。建议在卡片/文档中明确。

### E-4（记录，低）无 provider 分支的审计记录与实际运行可能不一致

- 即使通过手工 config 触发 `dsh.js` 的 no-provider 分支，Task/Run 仍记录 `task.model`（请求值）与 `model_source=engine-config/task-request`，但实际跑的是 profile 默认模型；只有日志写了 `profile default applies`。
- 与 E-1 同源，建议一起修；修好后此条自然消失。

### E-5（记录，低）纯空白 env 会让 `source` 与 `model` 不一致

- `WORKBENCH_DSH_MODEL='   '` 时 `config.agentModels.dsh.model='   '`、`source='engine-config'`；`resolveAgentModel` 的 `normalizeModel` 会把它变成 `model=null`，但 `source` 仍取 `agentModels.dsh.source='engine-config'`（`config.js:233` 在 normalize 之前判断）。
- 无实际危害（最终 `model=null`、不写 patch），仅状态显示轻微不一致。建议 source 也基于 normalize 后的值。

### E-6（记录，低）`task_status` 的 provider 在 dsh 上报前是引擎预测值

- `statusPayload.provider` 优先取 `run.provider`（创建时写入 `modelInfo.provider`），dsh 实际 provider 只有在 metrics 回报且 `metrics.provider` 存在时才回写。Claude 的 `modelUsage` 通常带 provider，dsh 的 ledger 是否带 provider 未在本机验证。属“预测 vs 实际”的正常区分，`model_source=reported` 时模型会回写；provider 回写依赖上报字段，建议后续确认。

### E-7（记录，低）`close` 的理论延迟

- 若执行器派生的后台孙进程继承 stdout/stderr 且长期存活，`close` 会等到管道关闭，Run 结算被拖到 `taskTimeoutMs`。本机探针未能构造存活的继承孙进程（直接子进程退出后孙进程未存活/未持管道），3000 行排序正常；实际 claude/dsh 是否会在 harness 内留下常驻子进程，需真实运行观察。现有 `taskTimeoutMs` 是兜底。

### E-8（建议补测试，低）v12→v13 升级没有随卡交付的回归测试

- 新 suite 只覆盖 fresh DB（构造 DDL 已含新列，`_addColumnIfMissing` 是 no-op），没有覆盖“已有 v12 库升级到 v13”的 ALTER 路径。
- 评审用独立探针验证了该路径可行（DROP 列 + 删 version 13 后重开能补回），但建议补一条正式测试，防止后续迁移顺序/列名改动回归。

---

## 5. 复跑原始输出（节选）

### 5.1 后端 typecheck（干净 worktree）

```text
> agent-workbench@0.1.0 typecheck
> node scripts/check-syntax.mjs
checked 63 JavaScript files; 0 failure(s)
```

### 5.2 新 suite

```text
✔ 2.6 model resolution: engine config supplies provider, model and source
✔ 2.6 model resolution: no configured model stays explicitly cli-default
✔ 2.6 config reads engine overrides and falls back to the dsh profile
✔ 2.6 task and Run persist the configured per-agent model
✔ 2.6 an explicit task_start model wins over the engine default
✔ 2.6 the model reported by the executor replaces the launch prediction
✔ 2.6 Claude receives the model as an explicit --model argument
✔ 2.6 dsh receives the model as a per-task patch overlay and records it
ℹ tests 8
ℹ pass 8
ℹ fail 0
```

### 5.3 全量 — `48be420` 干净 worktree

```text
ℹ tests 227
ℹ pass 227
ℹ fail 0
ℹ duration_ms 21327.1893
```

### 5.4 全量 — 共享仓库（对齐基线）

```text
ℹ tests 227
ℹ pass 226
ℹ fail 1
```

唯一失败：

```text
✖ P0-1 executor processes receive no engine secrets and no repository credential path
  AssertionError [ERR_ASSERTION]: Expected "actual" to be strictly unequal to:
  'C:\\Claude\\agent-workbench\\.tmp-sandbox'
      at test/security-isolation.test.js:285:12
  actual:   'C:\\Claude\\agent-workbench\\.tmp-sandbox'
  expected: 'C:\\Claude\\agent-workbench\\.tmp-sandbox'
  operator: 'notStrictEqual'
```

与基线 P0-1 环境项一致（Bash 工具把 `TEMP/TMP` 注入为仓库内 `.tmp-sandbox`；共享仓库根目录的 `workbench.env` 也属同一测试的已知环境项）。干净 worktree 中两者都不存在，测试通过。

### 5.5 GUI typecheck

```text
> tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.electron.json
exit 0
```

---

## 6. 评审未覆盖 / 限制

- **未对真实 dsh 发起模型调用**：`--patch` 对 profile `agent-default-model` 的实际覆盖优先级、dsh profile 文件的真实路径/格式（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`）仅通过 argv + fake CLI 验证，未做 live 端到端。若真实 dsh 的 patch 合并语义与注释不符，需要真实运行确认。
- **未验证模型供应商可用性**：卡面已声明不校验 catalog membership；评审沿用该边界。
- **未改 GUI**：卡面明确 GUI 留待后续卡；评审只确认后端字段与 `agentInfo` 形状。

---

## 7. 给群里的结论

**PASS，无 blocker。** 2.6 的模型建模、显式传参、记录与优先级符合 Q14-B；`exit`→`close` 修复有效。独立复跑：干净 worktree 227/227、共享仓库 227/226/1（仅既有 P0-1 环境项）、新 suite 8/8、后端 typecheck 63/0、GUI typecheck 0。

建议下一提交处理的非阻断项：**E-1**（dsh provider 的 `'deepseek'` 兜底与“缺 provider 不写 patch”的文档/安全声明矛盾）、E-2（`agentInfo` 键名 `source` vs `model_source`）、E-8（补 v12→v13 迁移回归）。其余为行为边界/覆盖建议，不阻塞本卡。