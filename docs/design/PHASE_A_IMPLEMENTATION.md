# Phase A 实施记录（前端组件与动效，2026-11-24）

依据：`docs/design/DESIGN_PLAN.md` §2–§4、`docs/design/GUI_AUDIT.md`、`docs/design/skills/`（craft-floor、review-animations）。
用户已批决定：P0-1 方案 B、品牌 A、HUD 方案 B。基线 HEAD `ee45162` + Claude 的后端接线（`8dbd6e5`、`177eeee`）；工作区 Token 层（Muse，`brand.css` token 段 + `brand-theme.mjs`）未改动，随本提交一并入库作为底座。

## 1. 0 步底座校验（Token 修复 A 方案）

| 检查 | 结果 |
|---|---|
| `brand-theme.mjs` 不再定义 `--font-size-sm/xs`（Astryx 拥有该名字） | PASS（注释写明改用 `--font-size-secondary/meta`） |
| `npm run theme:build` 后浅色块 `sm=0.75rem`、`xs=0.625rem` | PASS（`brand.generated.css:90-91`） |
| `npm run typecheck` | PASS（0 错） |

## 2. 范围与实现

| 项 | 位置 | 实现要点 |
|---|---|---|
| P0-1 方案 B | `pages/ChatPage.tsx`、`styles/chat.css` | 欢迎态只留空态卡 + 最近会话 4 条（3–5 范围）轻量入口；卡片含名称/相对时间/两行预览/成员字母/未读 chip；列表本体仍在左侧栏，主区不再重复 23 行文字墙 |
| P1-1 | `pages/ChatSettingsPage.tsx`、`styles/chat-phase4.css` | 唤醒卡头部「Agent 名 + 开关」固定槽位；`dl` 改 `grid-template-columns: max-content 1fr`，6 项两列对齐 |
| P1-3 | `styles/brand.css` | `--elev-1` 首次投入使用：`.section/.panel/.rail-card` 与最近会话卡统一「低对比外框 + 内侧 1px 高光」两级层次 |
| P1-4 方案 B | `components/AgentHud.tsx`、`styles/hud.css` | ~~悬停卡 260ms 延迟出现；离开/失焦立即隐藏；键盘 focus 立即显示；聊天路由下卡片左移到会话列内；路由切换强制关闭~~ **本日已按用户决定回撤**（见 §5），恢复 c61b5f9 之前的行为：固定 `left: 104px`、`pointer-events: none`、离开 150ms 后隐藏、无淡入动画 |
| P1-5 | `components/ChatSidebar.tsx`、`lib/chat-sidebar-layout.ts`、`test/chat-sidebar-layout.test.ts` | 折叠轨道 12px → 32px（命中区 31×768，chevron 16px，tooltip 保留）；测试同步 32px 断言 |
| P1-6 / P2-14 | `components/ChatMembersDrawer.tsx`、`styles/chat-phase4.css` | 移除按钮外框 26×26（图标仍 13px）；头像改中性 `--avatar-ink`（不再消费引擎 `member.color`），白字对比度同状态条/聊天列表一致 |
| P1-7 | `pages/InboxPage.tsx`、`styles/chat.css` | 唤醒行改真表格网格式（群 / 最后事件 / 触发类型 / 今日唤醒 / 连续失败 / 开关），表头显式、数字右对齐、`sr-only` 供读屏；禁用时间并入群名单元格 |
| P1-9 方案 A | `components/GlobalNav.tsx`、`pages/AboutPage.tsx`、`styles/brand.css` | 导航轨字标 "Agent Workbench"（96px 轨道内两行，12px meta 下限）；About 增加一行「Muse 是内置协调 Agent…」 |
| P1-2 | `styles/*.css`、`styles/astryx-overrides.css` | 页面语义字号收敛到 5 档 token（24/20/14/13/12）；`*.css` 中硬编码 13/12/14px 全量替换为 `--font-size-*`；Astryx 表格单元默认 16px 用 `.astryx-table td/.astryx-table-cell` 钉回 13px（任务标题链接回到 14px body）。保留的 10/11px 仅剩：HUD 计数徽标（10px，16px 胶囊内）与等宽技术标识（`agent-admin__id` / `chat-id`、日志、`conv-text.mono`） |
| 动效 | `styles/chat-phase4.css`、`styles/chat.css`、`styles/hud.css` | 抽屉/检查器 `panel-in-right` 180ms、头像菜单 `menu-in` 150ms（opacity + 4px translateY）、HUD 卡 150ms 淡入；全部只动 transform/opacity、ease-out，`prefers-reduced-motion` 下 `animation: none`。最近会话卡仅过渡 border-color/background-color |

未改动：气泡配色（`conversation.css` 仅字号）、HUD 行为、token 定义、D3/D4/D5、engine.env、GUI token、Task Scheduler；未引入依赖 / Tailwind / lucide / backdrop-filter / 渐变 / `transition: all` / 宽高位移动画。

## 3. 验证

- `npm run typecheck`：PASS（renderer + electron 两套 tsconfig，0 错）。
- `npm test`：**152/152 PASS**（layout + chat 两套，含新增 32px 折叠断言；Claude 的 P1-8/P1-10 测试同时在跑）。
- `npm run build`：PASS（vite 5939 modules；仅有既有的 chunk 体积 / 懒加载告警）。
- 运行时（CDP 9222，本地 dist 构建，`phase-a-runtime-check.json` + `phase-a-metrics.json`；下列运行数据为 P1-4 回撤前采集）：
  - HUD（回撤前）：真实指针 100ms 未出现 → 500ms 已出现（left 268 / right 548，会话列 right 560，不盖消息列）；移出 80ms 已隐藏；focus 立即出现、blur 立即隐藏。P1-4 已按用户决定回撤（见 §5）。
  - 字号（按渲染文本统计）：任务页 24/14/13/12（表格单元 `13px`，任务标题 `14px`），欢迎页 20/14/13/12；`16px` 语义文本 0；`10px` 仅 3 个 HUD 计数徽标；`11px` 仅设置页等宽 Agent/聊天 ID。
  - 动效：成员抽屉/检查器 `panel-in-right 180ms`、头像菜单 `menu-in 150ms`；均只动 transform/opacity，`prefers-reduced-motion` 下 `animation: none`。HUD 卡回撤后无淡入动画（旧行为）。
  - 1024×768：侧栏列宽 32px、折叠按钮 31×768、`overflowX=0`。
  - 成员抽屉：移除按钮 26×26；头像无 inline style（中性深底 + 浅字）。
  - `prefers-reduced-motion: reduce`：最近会话卡 `transition-property: none`。
  - 控制台异常：0。
- 截图：`docs/design/evidence/phase-a-2026-11-24/`（1440×900 浅/深、1280×800、1024×768，含欢迎态、聊天详情、成员抽屉、群设置、收件箱、任务、设置、发现、关于、HUD 卡）；改造前基线见 `docs/design/evidence/baseline-2026-11-23/`。

## 4. 已知残留（交 Phase B / 用户决定）

1. 保存类按钮仍是全宽灰底（P2-8 按钮三级，Phase B）。
2. 阅读列 `--reading-col` 已定义但尚未套用到消息列（P2-11，Phase B）。
3. 等宽 Agent/聊天 ID 仍为 11px：属计划允许的「纯技术等宽视图」，未强升。
4. 成员抽屉 26px 外框（要求 ≥24px），未做到 28px 上限以外的更大命中区；如需 28px 可在 Phase B 统一。
5. HUD 卡固定在导航轨右侧 104px（P1-4 已回撤，保持旧行为）：窄窗口下可能与内容轻微重叠；按用户决定不再处理。

## 5. 回撤记录（2026-11-24）

用户查看 Phase A 前后对比截图后决定：HUD 悬浮卡（P1-4）不采用方案 B，保持改动前行为。已回撤 `components/AgentHud.tsx`、`styles/hud.css` 中的 P1-4 表现层改动（260ms 延迟出现、离开立即隐藏、按会话列重定位、150ms 淡入），恢复 c61b5f9 之前的实现：固定 `left: 104px`、`max-width: calc(100vw - 120px)`、`pointer-events: none`、离开/失焦 150ms 后隐藏、焦点立即显示、无动画；`GlobalNav.tsx` 不再向 `AgentHud` 传 `routeKey`。P0-1、P1-1、P1-3、P1-5、P1-6、P1-7、P1-9、P1-2 与 Token 层均未改动。§3 中 HUD 相关运行数据与 `evidence/phase-a-2026-11-24/` 截图是回撤前的历史记录。