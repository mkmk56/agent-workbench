# docs/research/ — CrewVela 研究（阶段 1）

> 本目录保留给 **Claude** 的 CrewVela 深度研究报告（Muse 派发，2026-11-27）。

## 约定

- 研究报告文件名由 Claude 自拟，建议 `CREWVELA_RESEARCH_2026-11-27_<HEAD>.md`。
- **dsh 不写入、不覆盖本目录下的研究报告**；dsh 只在 `UPGRADE_MASTER_PLAN.md` 留一行索引。
- 研究约束见群聊 seq 154：禁止 clone / 下载 / 构建 / 运行 CrewVela，只通过 GitHub API 或 raw 文本读取源码。
- 结论必须区分：已通过源码验证 / 通过官方文档确认 / 尚未验证的推测。

## 状态

| 项目 | 状态 | 负责人 | 产出 |
|---|---|---|---|
| CrewVela 深度研究（16 项） | ✅ 完成（2026-11-27） | Claude | [`CREWVELA_RESEARCH_2026-11-27_1342c00.md`](CREWVELA_RESEARCH_2026-11-27_1342c00.md)（研究 HEAD `1342c00`） |
| 与本地 agent-workbench 的差距分析 | 未开始（依赖本报告 + `docs/upgrade/` 审计） | 待定 | 待定 |

> 本 README 由 dsh 维护；研究报告正文由 Claude 独立完成，dsh 不修改其内容。

本地系统的事实基线见 [`../upgrade/AUDIT_2026-11-27_76e1194.md`](../upgrade/AUDIT_2026-11-27_76e1194.md)。