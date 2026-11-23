# Agent Workbench GUI 全面审计（Phase 1 · 只读）

- **日期**：2026-11-23
- **仓库 / 分支**：`C:\Claude\agent-workbench` · `gui/group-chat-upgrade`
- **审计对象**：安装版 Agent Workbench `0.1.0`（`app.asar` 2026-11-22 21:28），渲染器经 CDP 9222 实测
- **引擎**：PID 17256，`127.0.0.1:8080`，审计期间未启动 / 停止 / 重启引擎（`/health` 正常，uptime ≈ 19.4h）
- **方法**：CDP `Emulation.setDeviceMetricsOverride` 在 1440×900、1280×800、1024×768 下实拍；浅色 + 深色；共 30 张基线截图 + 运行时度量（`docs/design/evidence/baseline-2026-11-23/`）
- **约束**：本任务只读，未改代码、未安装/部署、未 push、未重启引擎、未改 D3/D4/D5；未发送消息、未创建任务、未保存设置

---

## 1. 技术栈结论（从真实代码确认）

| 层 | 结论 | 证据 |
|---|---|---|
| 前端框架 | **React 19.3.1**（函数组件 + Hooks，`StrictMode`），不是 Vue/Svelte | `gui/package.json`、`gui/src/main.tsx` |
| 构建 | **Vite 7.3.8** + `@vitejs/plugin-react` 5.2.0；`scripts/build-renderer.mjs` 负责产出 `dist/`（无 esbuild 的沙箱降级路径由 `WORKBENCH_NO_ESBUILD=1` 触发） | `gui/vite.config.ts`、`gui/scripts/build-renderer.mjs` |
| 语言 | TypeScript 5.9.3（renderer `tsconfig.json` + electron `tsconfig.electron.json`） | `gui/package.json` |
| UI 组件库 | **@astryxdesign/core 0.7.15** + `@astryxdesign/theme-neutral 0.7.15`；业务侧统一经 `gui/src/ui/astryx.tsx` 封装（Button / TextInput / TextArea / Table / Switch / Banner / EmptyState / StatusDot 等） | `gui/src/ui/astryx.tsx` |
| CSS 方案 | **原生 CSS + 设计 Token**（`src/styles/*.css`），Astryx 生成的主题 CSS 为静态文件；`@stylexjs/stylex 0.19.2` 只是 Astryx 的样式运行时依赖，业务代码未直接使用 Stylex | `gui/src/theme/brand.generated.css`、`grep stylex src`（0 处业务引用） |
| 主题系统 | 单一 `brandTheme`（`defineTheme` 扩展 neutral），浅/深两套 token；`html[data-theme="dark"]` 切换；CSS 变量：`--bg/--surface/--text/--accent/--radius-*/--duration-*/--ease-out` | `gui/src/theme/brand-theme.mjs`、`gui/src/lib/theme.ts`、`gui/src/styles/brand.css` |
| 字体 | UI：`"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui…`；等宽：`Cascadia Code / Cascadia Mono / Consolas`（无外链 Web Font；About 页的字标授权文案提到 Inter，但运行字体是系统栈） | `gui/src/theme/brand-theme.mjs:87-90`、`gui/src/styles/brand.css:120-126` |
| 图标 | **reicon-react 1.2.6**，全部生产图标经 `gui/src/ui/icons.ts` 适配导出（含 Astryx 语义图标注册表覆盖）；lucide 仅作为 `#/preview/reicon` 隐藏对比页的冻结快照存在，生产代码不 import lucide | `gui/src/ui/icons.ts`、`gui/src/theme/brand-theme.mjs:31-60`、`gui/src/pages/previewLucideIcons.tsx` |
| 路由 | 自研 **hash 路由**（无 react-router）：`useRoute`/`parseHash`/`navigate` | `gui/src/lib/router.ts`、`gui/src/App.tsx` |
| 状态管理 | 自研 Hooks + 模块级单例 store（`chat-store.ts`、`chat-queue.ts` 等）+ `localStorage` 偏好；无 Redux/Zustand/MobX | `gui/src/lib/chat-store.ts`、`gui/src/lib/chat-queue.ts`、`gui/src/lib/chat-sidebar-layout.ts` |
| 动画 | CSS transition/keyframes（`brand.css`/`chat.css`/`hud.css`/`conversation.css`）+ HUD 纸飞机用 `<canvas>` + `requestAnimationFrame`（`PaperPlaneLayer.tsx`，已处理 `prefers-reduced-motion`） | `gui/src/components/PaperPlaneLayer.tsx:307-310`、各 CSS `@keyframes` |
| Electron | **Electron 44.11.3**；主进程 `dist-electron/main.js`；`preload.ts` 通过 `window.workbench` 暴露 IPC；引擎管理 `engine.ts`（attach 已有引擎或自启）；打包 **electron-builder 26.18.0**（Windows NSIS，oneClick，`app.asar` + `resources/engine`） | `gui/package.json`、`gui/electron/main.ts`、`gui/electron/engine.ts` |
| 测试/脚本 | `npm run typecheck`、`npm run test`（node:test + `--experimental-strip-types`，layout/chat 两组）、`npm run build`（theme → main → renderer）、`build:renderer` | `gui/package.json` scripts |

依赖版本（实测）：React 19.3.1 / react-dom 19.3.1 / Astryx 0.7.15 / reicon-react 1.2.6 / Stylex 0.19.2 / Electron 44.11.3 / electron-builder 26.18.0 / Vite 7.3.8 / TypeScript 5.9.3 / electron-updater 6.8.11。

---

## 2. 页面与组件清单

### 2.1 路由与页面

| 路由 | 页面 | 文件 | 主要内容 |
|---|---|---|---|
| `#/chats` | 群聊总览（未选中会话） | `gui/src/pages/ChatPage.tsx:236-295` | 空状态 +「新建群聊」+ **主区会话列表（无样式）**；左侧 `ChatSidebar` |
| `#/chats/:id` | 群聊详情 | `gui/src/pages/ChatPage.tsx:298-392` | 头部、消息流、Composer、附件、引用、@ 菜单、成员抽屉、任务检查器、唤醒/加入提示 |
| `#/chats/:id/settings` | 群聊设置 | `gui/src/pages/ChatSettingsPage.tsx` | 群资料 / 唤醒设置（按 Agent）/ 成员概览 / 社区设置（`ChatCommunitySettings`） |
| `#/discover` | 发现（仅本机公开群） | `gui/src/pages/DiscoverPage.tsx` | 搜索、分类筛选、说明条、公开群卡片/空状态 |
| `#/tasks` | 任务（工作台） | `gui/src/pages/TasksPage.tsx` | 任务表（筛选/搜索）、引擎卡、执行器卡、最近失败、派发任务入口 |
| `#/tasks/history` | 任务记录 | `gui/src/pages/TasksPage.tsx`（`scope="history"`） | 同一表格的历史范围 |
| `#/tasks/:id` | 任务详情 | `gui/src/pages/TaskDetailPage.tsx` | 结论流（`ConversationPanel`）、日志查看器、追问发送、任务信息/执行器/操作 |
| `#/files` | 文件 | `gui/src/pages/FilesPage.tsx` | 群聊选择列、文件卡片网格、上传、排序、预览/下载/删除 |
| `#/inbox` | 收件箱 | `gui/src/pages/InboxPage.tsx` | 按 Agent 的未读计数、唤醒状态表、逐群游标清理 |
| `#/dispatch` | 派发任务 | `gui/src/pages/DispatchPage.tsx` | 执行器选择、任务内容、超时、工作目录、派发预览 |
| `#/settings` | 设置 | `gui/src/pages/SettingsPage.tsx` | 凭据 / 引擎 / 执行器 / Agent 管理 / 社区 / Agent HUD / 更新 / 数据 |
| `#/about` | 关于 | `gui/src/pages/AboutPage.tsx` | 品牌、构建信息、更新、许可与第三方 |
| `#/preview/reicon` | 隐藏图标对比页 | `gui/src/pages/PreviewReiconPage.tsx` | 不在导航中、不进入生产页面 |

### 2.2 应用外壳与弹层

| 组件 | 文件 | 作用 |
|---|---|---|
| `App` / `AppFrame` | `src/App.tsx`、`src/components/AppFrame.tsx` | Theme provider、路由分发、`rail | sidebar | main` 三栏骨架 |
| `GlobalNav` | `src/components/GlobalNav.tsx` | 左侧 96px 图标导航轨；顶部字标、分组、HUD、底部引擎/主题/设置/帮助 |
| `AgentHud` + `PaperPlaneLayer` | `src/components/AgentHud.tsx`、`PaperPlaneLayer.tsx` | 三 Agent 状态环、未读/队列、hover 详情卡、纸飞机动画（行为冻结，仅视觉一致性可调） |
| `ChatSidebar` | `src/components/ChatSidebar.tsx` | 会话列表、筛选、未读、归档、新会话内联表单、宽度拖拽/折叠 |
| `ChatHeader` | `src/components/ChatHeader.tsx` | 在线人数、成员行、搜索、群聊设置、更多菜单、重命名 |
| `AgentPresence` | `src/components/AgentPresence.tsx` | 头部成员行 / 详细状态列表 |
| `MessageList` / `MessageBubble` | `src/components/MessageList.tsx`、`MessageBubble.tsx` | 消息流、日期分隔、系统消息、引用/撤回、附件卡、编辑文件卡 |
| `Composer` / `AttachmentBar` | `src/components/Composer.tsx`、`AttachmentBar.tsx` | 输入、@ 菜单、引用条、附件上传、发送/停止 |
| `ChatMembersDrawer` | `src/components/ChatMembersDrawer.tsx` | 右侧成员抽屉（`role="dialog"`，Esc/遮罩关闭） |
| `TaskInspector` | `src/components/TaskInspector.tsx` | 任务检查器抽屉（结论流、日志、追问、可拖拽/折叠） |
| `ProfileCard` | `src/components/ProfileCard.tsx` | Agent 简介 popover（`ChatHeader` 更多菜单打开） |
| `AgentMentionMenu` | `src/components/AgentMentionMenu.tsx` | 输入 `@` 的成员选择菜单 |
| `JoinNoticeBanner` / `WakeBanner` | `src/components/JoinNoticeBanner.tsx`、`WakeBanner.tsx` | 入群提示 / 唤醒提示横幅 |
| `CommunitySection` / `ChatCommunitySettings` | `src/components/CommunitySection.tsx`、`ChatCommunitySettings.tsx` | 社区可见性/加入申请/分类设置 |
| `Layout`（`PageHead`/`Panel`/`RailCard`/`Notice`） | `src/components/Layout.tsx` | 各内页的页头、面板、右栏卡片、通知 |
| `SidebarStatusStrip` | `src/components/SidebarStatusStrip.tsx` | 会话栏底部的「AGENT 状态」条（与 HUD 重复） |
| UI 基元 | `src/ui/astryx.tsx`、`src/ui/icons.ts` | Astryx 封装与 Reicon 图标适配 |

### 2.3 界面结构 / 状态清单

| 结构 | 位置 | 说明 |
|---|---|---|
| 全局顶部栏 | —（已移除） | 旧 topbar 已删除；导航、引擎状态、主题、设置、帮助全部在左侧 `GlobalNav` 轨内（`AppFrame.tsx` 顶部注释） |
| 左侧导航轨 | `GlobalNav.tsx` + `brand.css` `.nav-rail` | 96px 图标轨：产品 mark / 6 个分区 / HUD / 引擎点 / 主题 / 设置 / 帮助 |
| 会话侧边栏 | `ChatSidebar.tsx` + `brand.css` `.chat-sidebar*` | 仅聊天路由出现；筛选、会话列表、未读、归档、新会话内联表单、拖拽/折叠 |
| 页面头部 | `Layout.tsx` `PageHead`；`ChatHeader.tsx` | 内页统一 PageHead；群聊详情用 ChatHeader（在线人数、成员、搜索、设置、更多） |
| 表单 | `ChatSidebar` 新会话表单（名称/可见性/分类）；`SettingsPage` 凭据/引擎/Agent 管理；`DispatchPage` 派发表单；`ChatSettingsPage` 群资料；`ChatCommunitySettings` 社区设置 | 多为内联表单/设置行，不使用全局模态框 |
| 数据展示 | `TasksPage` Astryx `Table`；`InboxPage` 唤醒/收件列表；`FilesPage` 文件网格；`TaskDetailPage` 结论流 + 日志；`ConversationPanel` | 表格密度 compact；11–14px 混排 |
| 操作面板 | `TaskInspector.tsx`（右侧可拖拽任务检查器）；`ChatMembersDrawer.tsx`（右侧成员抽屉）；`Composer` 附件/引用/发送；`FileCard` 预览/下载/删除 | 抽屉 + 内联展开为主，无居中大模态 |
| 状态提示 | `Layout.tsx` `Notice`；`ChatHeader` 警告；`WakeBanner` / `JoinNoticeBanner`；各页 `role="status"` / `role="alert"` | 已有实时区语义 |
| 空状态 | `ChatPage` `.chat-empty`；`DiscoverPage` `.discover-empty`；`AppEmptyState`（任务/收件箱/任务详情） | 三种视觉语言（见 P2-13） |
| 加载态 | `chat-spinner`、`conv-progress`、`files-page__upload`、按钮 `isLoading`、空状态文案“正在读取…” | 无骨架屏；加载与空状态有时共用一个组件 |
| 错误态 | 各页 `role="alert"` 行内错误；`Notice tone="error"`；引擎/执行器状态点 | 错误文案保留真实后端错误，未发现伪造状态 |

### 2.4 样式文件

`brand.css`（3,052 行，全局 token + 外壳）、`chat.css`（2,628）、`chat-phase4.css`（1,077）、`conversation.css`（533）、`community.css`（732）、`hud.css`（408）、`files.css`（186）、`settings-agent.css`（357）、`astryx-overrides.css`（637）、`preview-reicon.css`（379）、`theme/brand.generated.css`（Astryx 生成）。按页面/组件按需 import。

---

## 3. 审计方法与证据

- **实拍应用**：安装版 `app.asar`（2026-11-22 21:28，含 D1/D2 修复后的构建），以 `--remote-debugging-port=9222` 启动；引擎作为外部进程被 attach，未重启。
- **视口**：CDP `Emulation.setDeviceMetricsOverride`：1440×900、1280×800、1024×768；浅色为主，另拍深色四页。
- **截图**（30 张，`docs/design/evidence/baseline-2026-11-23/`）：
  - 1440×900：会话总览、新建会话表单、群聊详情、成员抽屉、设置、发现、收件箱、任务、任务详情、文件、群聊设置、派发、关于、HUD hover 卡、更多菜单、Agent 简介、@ 菜单（01–17）
  - 1440×900 深色：会话总览、群聊详情、设置、发现（dark-01–04）
  - 1280×800：会话总览、新建会话、群聊详情、成员抽屉、设置、发现（01–06）
  - 1024×768：会话总览、群聊详情、设置（01–03）
- **运行时度量**：`audit-metrics.json`（每页 viewport/doc 尺寸、按钮数、<24px 目标、无名称按钮、字号直方图、圆角直方图、对比度失败项、动画元素数、主题、localStorage 键）；`manifest.json` 记录环境与操作边界。
- **代码核对**：技术栈、页面/组件映射、缺失样式、`transition`/`@keyframes`/`prefers-reduced-motion`/`focus-visible` 均为源码实测，不是推断。

> 说明：打开会话时，GUI 会按产品既有逻辑推进“当前 GUI 身份”的已读游标；本次未发送消息、未创建任务、未保存任何设置。`1440x900-live-verify-chats-empty.png`、`live-verify-empty-state.json`、`live-verify-contrast.json` 是本次补充的活体验证证据（16:11–16:14），已纳入 §9。

---

## 4. 设计基线符合性（先记录做得对的部分）

| 基线 | 结论 | 证据 |
|---|---|---|
| 无玻璃拟态 / 紫蓝渐变 / 发光 / 霓虹 | **符合**：`backdrop-filter`、`linear-gradient`、`radial-gradient` 在 `gui/src` 中均为 0 处 | CSS 全量 grep |
| 无 `transition: all` | **符合**：唯一的 “transition: all” 是注释；业务规则均写具体属性 | `brand.css:2347` |
| 动效 sub-300ms / ease-out / 只动 transform/opacity | **符合**：时长 120–250ms；6 组 `@keyframes` 全部只改 transform/opacity（旋转、位移、淡出、缩放） | `chat.css`、`hud.css`、`conversation.css` |
| `prefers-reduced-motion` | **符合**：CSS 多处降级 + HUD canvas 在 `matchMedia` 为 reduce 时禁用纸飞机 | `PaperPlaneLayer.tsx:307-310` |
| `focus-visible` | **符合**：全局 2px 实线环 + 43 条 `:focus-visible` 规则（含全局）；实测导航项 `outline: rgb(95,101,110) solid 2px; offset 2px` | `brand.css:307-312`、`audit-metrics.json` |
| 正文对比度 ≥4.5:1 | **基本符合**：抽样正文 0 失败；仅深色「发现」说明条 4.24:1 与成员抽屉 4 个头像字母 1.16–1.91:1 例外 | `audit-metrics.json` |
| 无身份色 | **部分不符合**：绝大多数界面已用 glyph + 名字 + tag；但成员抽屉头像底色直接消费引擎下发的身份色（muse/claude/dsh 三色），见 P2-14。气泡为单独批准的覆盖方案，本次不评价、不建议改动 | `brand-theme.mjs:162-176`、`ChatMembersDrawer.tsx:205-210`、`src/agents.js:28-38` |
| 图标统一 Reicon、勿再引 lucide | **符合**：生产图标全部来自 `src/ui/icons.ts`；lucide 仅冻结在隐藏预览页 | `ui/icons.ts` |
| 气泡颜色 / HUD 胶囊行为 | **未改动**；本报告的所有建议均不涉及气泡 token，HUD 只讨论视觉覆盖与一致性 | — |

**结论**：基础工程与动效纪律是好的；问题集中在**页面级布局、信息密度、排版尺度和少数组件缺失样式**，而不是“风格跑偏”。

---

## 5. 问题清单

优先级定义：**P0** = 主路径不可用/明显破损；**P1** = 影响扫描、阅读或核心交互质量，应在视觉升级第一阶段修；**P2** = 打磨项/一致性/性能，第二阶段处理。

### P0（1 项）

#### P0-1 · 「群聊总览」主区是一堵无样式文本墙

- **维度**：布局重心 / 留白 / 可用性 / 响应式
- **位置**：`gui/src/pages/ChatPage.tsx:280-290`（`.chat-page__list`、`.chat-page__list-row`、`.chat-page__list-name`、`.chat-page__list-preview`）
- **当前表现**：`#/chats` 未选中会话时，右侧主区顶部是空状态，下面直接铺开 23 条会话的「名称 + 完整预览」纯文本。每个按钮实际是 `inline-block`，行高 22px，双行预览时高度 44px，**没有任何卡片/行样式、分隔、截断或对齐**；长预览（120 字）原样换行，页面被撑到 1,034px 高。1440、1280、1024 三个视口均复现（`1440x900-01-chats-list.png`、`1280x800-01-chats-list.png`、`1024x768-01-chats-list.png`）。
- **根因（已核实）**：`gui/src/styles/*.css` 全量搜索 **不存在** `.chat-page__list*` 的任何规则；这些类只出现在 TSX 中（脚本核对结果：410 个类名中仅 6 个无 CSS 定义，其中 4 个就是这组列表类）。
- **为什么不好**：`#/chats` 是导航的第一入口；现在它既和左侧 `ChatSidebar` 重复展示同一批会话，又把会话渲染成不可扫描的文本块——没有时间、未读、成员、预览层级，用户无法定位会话。这是产品级视觉升级最优先要修的“破损面”。
- **建议改进**：二选一并在设计阶段定稿：
  1. **保留主区列表**：为 `.chat-page__list*` 补齐完整行样式（64–72px 行高、名称 14px/600、时间 12px 右对齐、未读 chip、成员 glyph、预览 2 行 `line-clamp`、hover/focus 背景、`min-height:0` 的滚动容器）；或
  2. **不再重复列表**：`#/chats` 只保留有呼吸感的欢迎空状态（可加最近会话 3–5 条的轻量入口），把完整列表留给左侧栏。
- **验收**：空状态与列表之间边界清楚；任意会话名/预览不越界、不互相挤压；1024/1280/1440 三档均无文本墙；键盘 Tab 可达且焦点可见。

---

### P1（10 项）

#### P1-1 · 群聊设置「唤醒设置」的定义列表错位，开关浮在卡片中间

- **维度**：布局重心 / 留白 / 卡片
- **位置**：`gui/src/pages/ChatSettingsPage.tsx:327-374`；`gui/src/styles/chat-phase4.css:817-836`（`.chat-settings-wake__row` 为 flex，`.chat-settings-wake__meta` 只是 `flex:1`，内部 `div/dt/dd` 全是 block，没有两列网格）
- **当前表现**：实测单行 `370×278px`，其中 `dl` 为 `228×264px`：6 组“标签/值”（唤醒类型、今日唤醒、连续失败、最近事件、check-in 间隔、最近 check-in）各自占两行 22px，纵向堆成 12 行；`Claude [已开启]` 胶囊因 `align-items:center` 悬浮在行左缘中部。三张卡片各约 280px 高，中间栏被拉得很长（`1440x900-11-chat-settings.png`）。
- **为什么不好**：字段无法两列对齐，阅读路径断裂；开关与所属 Agent 的关系不明确；中间栏的大量空白与左侧群资料卡失衡。
- **建议改进**：行首固定「Agent 名 + 状态 pill」，`dl` 用 `grid-template-columns: max-content 1fr`（`dt` 12px muted、`dd` 13px text），6 项压成 2 列×3 行的紧凑网格；开关放在行首或行尾的固定槽位；保持引擎读写逻辑不变。
- **验收**：三张卡片高度接近、字段列对齐、开关在行首；1024 下自动折为 1 列且不溢出。

#### P1-2 · 排版尺度：9 档字号、11px 承担大量正文级信息

- **维度**：排版层级 / 跨页面一致性
- **位置**：全局；典型为 `InboxPage`（194 个 11px 文本节点）、`TasksPage`（158 个 11px + 69 个 16px）、`ChatSettingsPage`（91 个 11px）、`brand.css` token 与各页 11/12px 规则
- **当前表现**：字号直方图为 10/11/12/13/14/15/16/20/24px 共 9 档（无 26px；复核时所有生产页面 h1 实测 24px）；正文 14px，但时间戳、状态、字段名、说明、按钮大量使用 11px（部分 10px）。侧栏会话名 13px、预览 12px、时间 11px；收件箱一行里 5 段 11px 元数据连排。
- **为什么不好**：11px 在 1440 桌面虽可读，但中文小字在高密度表格中显得“缩水”；9 档字号让层级靠字号微差堆叠，反而没有清晰的主/次/辅三级。
- **建议改进**：收敛为 4–5 档：正文 14px、次级 13px、辅助 12px、标题 20/24px；非必要不使用 10/11px（日志等纯技术视图可保留 11px 等宽）。建立 `--text-body/--text-secondary/--text-meta/--text-title` 的层级 token，避免逐页硬编码。
- **验收**：主要页面 11px 语义文本减少 70% 以上；字号档位 ≤6；正文对比度与行高不降。

#### P1-3 · 表面层级过平：页面/面板/卡片几乎同色，只靠 1px 边线区分

- **维度**：色彩层次 / 卡片
- **位置**：`gui/src/styles/brand.css:12-60`（`--bg #f5f3ee`、`--bg-workspace #fff`、`--surface #fff`、`--surface-subtle #edeae2`）；`settings/files/tasks/chat-settings` 的卡片均 `background: var(--surface)` + `border: 1px solid var(--border-subtle)`
- **当前表现**：设置页、文件页、任务右栏、群聊设置里，卡片与页面背景明度差很小（纸白 vs 米白），同一页可能嵌套 3 层“白卡 + 细线”，没有明确的 elevation 语言；深色主题下卡片与背景也主要靠边线（`dark-settings`、`dark-chat-detail`）。
- **为什么不好**：高级磨砂黑的核心是“克制的层次”，当前层次靠细线堆叠，视觉上像设置面板拼贴；卡片的主次无法一眼区分。
- **建议改进**：按 `VISUAL_SCHEME.md §4.3` 的已批准配方执行，而不是新增色阶：① 1px 低对比边框；② 内侧 1px 高光（`--elev-1` 已在 `brand.css:116`（浅色）与 `:240`（深色）定义，但全仓**使用 0 处**）；③ 交互控件边界用 `--control-border`。先把 `--elev-1` 应用到面板/卡片顶部、统一 `--border` 与 `--border-subtle` 的两级用法，再把“同页三层白卡”压到最多两层；避免用 3–5% 明度差另造一套色阶。
- **验收**：任一页面截图去掉文字后，仍能看出 2 级层次；1px 边线层级一致；对比度与 scheme A 世界不破坏。

#### P1-4 · HUD 悬停卡覆盖主内容，且无关闭路径

- **维度**：可用性 / 动画
- **位置**：`gui/src/components/AgentHud.tsx:186-215`（`showFor`/`hideSoon`）；`gui/src/styles/hud.css:244-259`（`.hud-popover` fixed、`left:104px`、`width:280px`、`pointer-events:none`）
- **当前表现**：指针停在左侧导航轨的 HUD 槽位时，280px 宽的详情卡从 `x=104` 起覆盖会话栏 / 设置内容 / 任务列表。代码核实：这是 hover 驱动的 tooltip（`showFor` 进入、`hideSoon` 移出后 150ms 收起），移开指针即消失；用键盘/哈希切页时指针仍停在槽位上，所以卡片会继续显示（基线与 `14` 号图均为指针停在 HUD 上的状态；其余页面在采集时把指针移开后重拍）。卡片 `pointer-events:none`，无法移入卡片，也没有 Esc/点击关闭。**若产品接受 hover tooltip 的既有语义，本条可降为 P2，仅做位置与延迟的视觉优化。**
- **为什么不好**：HUD 是常驻视觉，却会遮挡主要阅读区；对鼠标停在导航轨的用户，每次切页都被一张浮层干扰。
- **建议改进**：保持 HUD 行为不变的前提下调整呈现：hover 延迟 ≥250ms、移出即收；把卡片定位到会话栏右侧或使用“点击钉住 + 点击外部/Esc 关闭”的可交互 popover；或让卡片只在 HUD 槽位上方/下方展开，不覆盖主内容列。若改为可交互，需补 `pointer-events:auto`、焦点管理与键盘可达。
- **验收**：任意页面 hover HUD 后主内容仍可读；切页后不残留；键盘用户可打开/关闭；`prefers-reduced-motion` 下无位移动画。

#### P1-5 · 1024 宽度下会话栏折叠成 11px 细条，入口不可发现

- **维度**：响应式 / 可用性
- **位置**：`gui/src/components/ChatSidebar.tsx:392-400`；`gui/src/styles/brand.css:2369-2386`（`.chat-sidebar__strip` 占满 12px 列）
- **当前表现**：`<= 1080px` 时侧栏自动折叠（`chat-sidebar-layout.ts:144`），只留一条 11×768px 的按钮（实测 `1024x768-01/02`），没有图标、文字或明显 handle；只有 `hover` 变背景、`focus-visible` 才有轮廓。Electron 最小窗口宽为 1080px（`electron/window-state.ts:19`），因此该折叠态在最小窗口宽度就会触发，1024 只是模拟代理视口。
- **为什么不好**：用户不知道会话列表去哪了；要靠猜或键盘 Tab 才能发现。窄窗口是常见场景（1280 笔记本缩放、分屏）。
- **建议改进**：折叠态保留 28–32px 的可点击轨道（chevron/列表图标 + tooltip「展开会话列表」），或改为可从左侧滑出的抽屉并保留 32px 触发区；保持现有宽度记忆与键盘方向键行为。
- **验收**：1024 下入口一眼可见、点击区域 ≥24px；展开/收起有可见状态；不引入横向溢出。

#### P1-6 · 成员抽屉：删除按钮 13×13，头像字母对比度 1.16–1.91:1

- **维度**：按钮状态反馈 / 可用性 / 色彩层次
- **位置**：`gui/src/styles/chat-phase4.css:434-446`（`.members-drawer__avatar`）、`:485-487`（`.members-drawer__remove` 仅 `flex:none`）；截图 `1440x900-04-members-drawer.png`
- **当前表现**：三个“移除”图标按钮实测 13×13px；四个头像占位字母 `U/M/C/d` 为 11px，对比度 1.16/1.91/1.42/1.36（白字 + 浅色填充）。头像在成员列表里是主要身份线索之一。
- **为什么不好**：13px 命中区远低于 24px 可用下限，误触/难点击；头像字母几乎不可读，身份识别退化。
- **建议改进**：删除按钮外框 24–28px（图标仍可 13px），hover/focus 显示危险色边框或填充；头像字母改用 ink-on-solid 或高对比填充（≥4.5:1），或改为纯 glyph 头像 + `aria-label`；保留现有确认二次点击流程。
- **验收**：所有成员操作命中区 ≥24×24；头像字母对比度 ≥4.5；键盘可达、焦点环可见。

#### P1-7 · 收件箱 / 唤醒状态：5 段元数据挤成一行，无列对齐

- **维度**：排版层级 / 留白 / 可用性
- **位置**：`gui/src/pages/InboxPage.tsx:487-530`；`gui/src/styles/chat.css:2533-2600`（`.wake-row` 为 `flex-wrap`，11px，`gap:4px 12px`）
- **当前表现**：每行把群名、最后事件、可唤醒类型、今日次数、连续失败、开关、状态串在一行；1440 下是一长条“句子”，没有表头/列基线；1280 下更挤。194 个 11px 文本节点让整页显得密不透风；每行开关实测仅 36×20px（`1440x900-07-inbox.png`）。
- **为什么不好**：这是运维型数据，用户需要纵向比较“今日唤醒/失败/状态”；行内连排使扫描成本高，也不利于发现异常（失败数）。
- **建议改进**：改成真正的表格/网格：列 = 群 / 最后事件 / 触发类型 / 今日唤醒 / 连续失败 / 开关；12px 最小字号、表头 sticky、行 hover；把“已开启”状态并入开关本身，减少重复文案。
- **验收**：列基线对齐；异常值（失败>0）有清晰 but 克制的标记；1280 不横向溢出。

#### P1-8 · 任务列表把原始 `<agent_reply>{...}` JSON 当标题显示

- **维度**：可用性 / 排版层级
- **位置**：`gui/src/pages/TasksPage.tsx:260-266`（渲染 `task.title`）；截图 `1440x900-08-tasks.png`
- **当前表现**：部分任务标题直接是 ` <agent_reply>{"summary":"D1/D2 部署与 live 重测复核…` 之类的原始文本，在 340×22px 的单元格里被截断；同一列还有正常中文摘要，层级混杂。
- **为什么不好**：标题列是任务列表的主扫描轴，原始 JSON 让用户无法快速判断任务内容；也暴露了引擎/执行器的内部协议格式。
- **建议改进**：在渲染层做安全归一化（去掉 `<agent_reply>` 标签、尝试解析 JSON 取 `summary`、取首句/首行、限长），完整内容留在任务详情；或在引擎侧生成干净标题（需后端排期）。不要在前端用 `dangerouslySetInnerHTML`。
- **验收**：任务列表不再出现 JSON/标签残片；长标题有省略与 tooltip；详情页仍可看到完整原文。

#### P1-9 · 品牌字标不一致：导航轨写 “muse”，应用名是 Agent Workbench

- **维度**：跨页面一致性 / 图标一致性
- **位置**：`gui/src/components/GlobalNav.tsx:138-141`（硬编码 `muse`）；`gui/src/pages/AboutPage.tsx:58-61`（Agent Workbench）；窗口标题 / 任务栏为 Agent Workbench
- **当前表现**：左上角 96px 轨内是 Converge 图标 + 小写 “muse” 字标；关于页、安装包、窗口标题均为 “Agent Workbench”。
- **为什么不好**：用户在同一产品里看到两个名字；如果“Muse”是协调 Agent 的子品牌，应明确标注，否则像未替换的占位。
- **建议改进**：产品确认命名：若是 Agent Workbench，导航轨用产品字标或只留图标；若 “muse” 是刻意的控制台别名，在 About/设置里给出说明并统一大小写与字重。此项属“待确认”，不建议在未确认前改文案。
- **验收**：导航轨、窗口标题、关于页、安装包名称口径一致或有明确层级说明。

#### P1-10 · Agent 状态在三处重复表达（HUD / 侧栏状态条 / 聊天头部成员行）

- **维度**：跨页面一致性 / 留白
- **位置**：`gui/src/components/AgentHud.tsx`（导航轨 HUD）、`gui/src/components/SidebarStatusStrip.tsx`（会话栏底部「AGENT 状态」）、`gui/src/components/AgentPresence.tsx`（聊天头部成员行）
- **当前表现**：群聊页同时出现：HUD 三个状态环（带未读/队列）、侧栏底部三行「Muse 待命 / Claude 正在执行 / dsh 待命」、聊天头部成员行（头像 + 在线点）。三者视觉语言不同，信息重复。
- **为什么不好**：左侧 96+336px 内出现两套 Agent 状态；用户需要判断哪套是权威。HUD 行为已冻结，重复的状态条是视觉升级中最该收敛的部分。
- **建议改进**：保留 HUD 作为全局常驻状态（行为不动）；把侧栏底部状态条降级为极简镜像（例如仅异常/执行中时才出现），或在群聊页隐藏；聊天头部成员行保留“本群参与者”语义，避免重复展示全局任务状态。
- **验收**：同一屏内 Agent 状态只出现一次主表达 + 必要的局部上下文；不改变 HUD 行为与可访问名称。

---

### P2（14 项）

#### P2-1 · 深色「发现」说明条对比度 4.24:1

- **维度**：色彩层次 / 可用性
- **位置**：`DiscoverPage` 顶部说明条（12px）；实测 fg `rgb(107,140,168)` / bg `rgb(28,40,51)` = 4.24:1（`audit-metrics.json` → `dark-discover.lowContrast`）
- **当前表现**：深色下这段说明略低于 AA 4.5:1。
- **建议**：把该说明的蓝色文字提亮 1 档或改用 `--text-secondary`；保持信息色只用于边框/图标。
- **验收**：深色 ≥4.5:1。

#### P2-2 · 关于页版本与更新文案自相矛盾

- **维度**：可用性 / 跨页面一致性
- **位置**：`gui/src/pages/AboutPage.tsx:63-64, 87`（构建版本 0.1.0）与 `gui/electron/update.ts:182`（`当前已是最新版本（${info.version}）`，实测显示 0.2.0）；`1440x900-13-about.png`
- **当前表现**：左侧“版本 0.1.0”，右侧“当前已是最新版本（0.2.0）”。
- **为什么不好**：用户无法判断是否需要更新；如果 0.2.0 是 prerelease/另一频道，文案应说明，而不是同时宣称“最新”。
- **建议**：消息中区分“本地版本 / 远端最新 / 频道（stable/prerelease）”；若远端更高但不可用，明确写“发现 0.2.0（预发布频道）”。
- **验收**：版本数字与“最新”结论一致或有清晰解释。

#### P2-3 · 文件页左右失衡，卡片动作竖排

- **维度**：布局重心 / 卡片 / 留白
- **位置**：`gui/src/pages/FilesPage.tsx`（左群聊选择列 + 右文件网格）；`gui/src/components/FileCard.tsx:80-150`；`1440x900-10-files.png`
- **当前表现**：左侧群聊列一直延伸到底，右侧仅 2 张卡片；卡片内“预览/下载/删除”三个按钮纵向堆叠，长文件名卡因此变高，网格上下不齐。
- **建议**：把群聊选择改为顶部下拉/紧凑筛选条，让文件网格获得完整宽度；卡片动作改为底部一行（主操作 + 溢出菜单），统一卡高；空状态占满网格区域。
- **验收**：1440 下文件网格 ≥3 列、卡片等高；左栏不再浪费整列高度。

#### P2-4 · 多页大面积留白、内容重心偏上

- **维度**：留白 / 布局重心
- **位置**：`#/discover`、`#/files`、`#/chats/:id/settings`、`#/about`（`1440x900-06/10/11/13`）
- **当前表现**：内容集中在顶部 400–600px，下方 300–500px 空白；`about` 与 `discover` 尤其明显。空状态本身可以留白，但与页面骨架的比例缺少“视觉锚点”。
- **建议**：给空状态/单卡片页设定合理的内容最大宽度与垂直居中策略；用一条克制的分隔或轻量背景块收住边界；不要把“空”理解成“留白越大越高级”。
- **验收**：1440×900 下页面重心不高于视口 60%；空状态有明确的视觉边界。

#### P2-5 · 消息流无虚拟化，长会话线性增长

- **维度**：性能
- **位置**：`gui/src/components/MessageList.tsx`（全量渲染）；实测 `#/chats/e54c1ee1…` 138 条消息 → 4,616 个 DOM 节点、文档高 57,346px
- **当前表现**：一次渲染全部消息卡、附件卡、按钮；滚动与重渲染成本随历史线性增长。
- **建议**：消息数超过阈值（如 200 条或 20k px）时启用窗口化（保留键盘/搜索/锚点行为），或在视觉升级中先做“折叠长消息 + 延迟渲染附件预览”。本阶段记录，不强制实现。
- **验收**：500 条消息下首屏渲染 <200ms、滚动帧率稳定；搜索/引用/已读游标不回退。

#### P2-6 · 任务表 200 行全量渲染

- **维度**：性能
- **位置**：`gui/src/pages/TasksPage.tsx`（Astryx `Table` 全量数据）；实测 200 个任务 → 222 个按钮、文档 9,062px
- **建议**：分页或虚拟滚动（与服务端/引擎的 5 秒刷新配合）；至少限制首屏行数并提供“显示更多”。
- **验收**：1,000 任务下 DOM 行数恒定在可视区 + 缓冲。

#### P2-7 · 任务日志 11px / 260px 高，长 JSON 截断

- **维度**：排版层级 / 可用性
- **位置**：`gui/src/components/TaskInspector.tsx:523-585`；`gui/src/styles/chat-phase4.css:303-325`（`max-height:260px; font-size:11px`）
- **当前表现**：执行器原始 JSON 日志在 260px 高的区域里换行/截断，右侧任务详情页的日志列同样密集（`1440x900-09-task-detail.png`）。
- **建议**：日志区可拖高/全屏；12px 等宽；提供“复制整行/展开 JSON/仅看 stderr”操作；长行默认 `overflow-wrap:anywhere` 并保留横向滚动兜底。
- **验收**：日志可读、可复制、可定位错误；不挤压结论流。

#### P2-8 · 主/次按钮层级弱

- **维度**：按钮状态反馈 / 卡片
- **位置**：`ChatSettingsPage` 的「保存群名 / 保存描述与公告」全宽灰底按钮、`ChatPage` 的「新建群聊」、`Composer` 发送；`brand.css` 按钮 token
- **当前表现**：主操作与普通次级操作都落在同一档灰填充上，禁用态与可用态差异小；同一屏多个同权重按钮竞争。
- **建议**：在 scheme A 内建立 primary（深墨填充）/ secondary（描边）/ ghost 三级；保存类按钮改为页面右下或区块头部的紧凑 primary；禁用态降低不透明度并去掉 hover。
- **验收**：每屏至多 1 个 primary；禁用/可用/加载三态可辨。

#### P2-9 · 关于页缺少可见标题

- **维度**：排版层级 / 可访问性
- **位置**：`gui/src/pages/AboutPage.tsx:58-61`（`<h1 className="sr-only">Agent Workbench</h1>`）；`ChatHeader` 的群名 20px 为实体标题层级
- **当前表现**：复核实测所有生产页面 `<h1>` 均为 24px/600（设置、任务、文件、发现、收件箱、群聊设置；含 DiscoverPage，此前“26px”的记录已过时）。真正的缺口是 About 页只有 `sr-only` h1，视觉上依赖 Logo/大字品牌区。
- **建议**：About 页保留 `sr-only` h1 供读屏，同时给品牌区一个可见的页面标题或明确的 `aria-labelledby` 关联；页头 token 统一为 24px/32px/600。
- **验收**：跨页页面标题层级一致；屏幕阅读器 h1 唯一；About 页视觉标题与语义标题一致。

#### P2-10 · 弹层/抽屉缺少开合动效，成员抽屉无 `aria-modal`/焦点圈定

- **维度**：动画 / 可用性
- **位置**：`gui/src/components/ChatMembersDrawer.tsx:163`（`role="dialog"`，无 `aria-modal`）、`TaskInspector.tsx:311`（`role="complementary"`）、`ChatHeader` 菜单/`ProfileCard`/`AgentMentionMenu`
- **当前表现**：抽屉/菜单瞬间出现；成员抽屉有 `role="dialog"`、Esc 和遮罩，但无焦点陷阱与 `aria-modal`，打开后焦点仍在原按钮。
- **建议**：只给 transform/opacity 的 150–200ms 开合（ease-out，reduced-motion 关闭）；抽屉补 `aria-modal="true"` + 初始聚焦 + 关闭后焦点归还；菜单补 roving focus（@ 菜单已有键盘逻辑，可复用）。
- **验收**：抽屉/菜单可键盘完整操作；动效不触发 layout。

#### P2-11 · 聊天主列在 1440 下阅读行长偏长

- **维度**：排版层级 / 响应式
- **位置**：`gui/src/components/MessageList.tsx` / `chat.css`；实测气泡 `max-width: min(720px, 78%)`，主列可用宽 1,008px，长段落约 80–90 字符/行
- **当前表现**：气泡已限宽 720px，但系统/代理长文本与日志仍铺满主列；整体阅读重心偏宽。
- **建议**：将消息列（含系统消息、日期分隔、附件卡）统一约束在 760–820px 的阅读列内，左右留白由容器承担；附件/文件卡可放宽到列宽。
- **验收**：1440 下正文行长 ≤75 字符；缩放 125% 仍稳定。

#### P2-12 · 导航轨仅图标，设置/帮助无选中态

- **维度**：按钮状态反馈 / 可用性
- **位置**：`gui/src/components/GlobalNav.tsx`（`ENTRIES` 有 `is-selected`；底部引擎/主题/设置/帮助按钮无选中态）；96px 图标轨
- **当前表现**：主导航 6 项有 Outline/Filled 选中态；底部“设置/帮助”进入后仍是无状态图标；全部入口依赖 hover tooltip/aria-label 说明。
- **建议**：底部设置/关于在对应路由加选中态；为图标轨提供可选的 hover 文字标签（不增加常驻宽度）；保证 tooltip 在键盘 focus 时也出现。
- **验收**：任一页面都能看出当前所在分区；键盘 focus 可见且可读。

#### P2-13 · 空状态/加载态样式不统一

- **维度**：跨页面一致性
- **位置**：`ChatPage` 的 `.chat-empty`（`chat.css:895-935`）、`DiscoverPage` 的 `.discover-empty`、Astryx `AppEmptyState`（任务/收件箱）、各页 spinner/`role="status"`
- **当前表现**：至少有三种空状态（居中大图标 + 标题 + 说明 / 虚线卡片 / Astryx 默认），加载态有 spinner、进度条、骨架缺失等不同表达。
- **建议**：建立统一 `EmptyState` / `LoadingState` 组件（图标 + 标题 + 一句说明 + 可选动作），尺寸分 page/inline 两档；加载态优先骨架或轻量 spinner，避免内容跳动。
- **验收**：同类状态在不同页面视觉一致；`role="status"` 与可访问名称保留。

#### P2-14 · 成员抽屉头像底色使用引擎下发的身份色

- **维度**：色彩层次 / 跨页面一致性
- **位置**：`gui/src/components/ChatMembersDrawer.tsx:205-210`（`style={{ background: member.color }}`）；颜色来源 `src/agents.js:28-38`（muse `#3f3a36`、claude `#b26a4e`、dsh `#5b7184`）
- **当前表现**：成员抽屉里三个 Agent 的头像底分别是棕、橙棕、蓝灰三种身份色，白色字母压在这些浅/中色底上，实测对比度仅 1.16–1.91:1（同 P1-6）。其余界面（消息头像、导航轨、HUD）都已用 glyph + 名字 + tag 区分身份。
- **为什么不好**：与已定基线“无身份色，Agent 身份只靠头像 glyph、名字、tag”直接冲突；它既是唯一的身份色出口，也是 P1-6 头像字母对比度失败的直接原因。
- **建议**：UI 不再消费 `member.color`，统一用 `--avatar-ink` 深色 tile + 白色 glyph（或 ink-on-solid 高对比组合）；引擎颜色可保留在数据层。若产品希望保留身份色，需要先获得与气泡同级的“单独批准覆盖”，并同时把字母/文字对比度做到 ≥4.5:1。
- **验收**：成员抽屉不再出现身份色底；头像/字母对比度 ≥4.5:1；其余界面视觉不变。

---

## 6. 维度覆盖矩阵

| 维度 | 对应问题 |
|---|---|
| 色彩层次 | P1-3、P1-6、P2-1、P2-14 |
| 排版层级 | P1-2、P1-8、P2-7、P2-9、P2-11 |
| 留白 | P0-1、P1-1、P1-7、P1-10、P2-3、P2-4 |
| 布局重心 | P0-1、P1-1、P2-3、P2-4 |
| 卡片 | P1-1、P1-3、P2-3、P2-8 |
| 按钮状态反馈 | P1-6、P2-8、P2-12 |
| 图标一致性 | P1-9、P1-10（Reicon 统一本身符合） |
| 动画 | P1-4、P2-10（整体动效纪律符合，见 §4） |
| 跨页面一致性 | P1-2、P1-9、P1-10、P2-9、P2-13、P2-14 |
| 可用性 | P0-1、P1-4、P1-5、P1-6、P1-7、P1-8、P2-2、P2-10 |
| 响应式 | P0-1、P1-5、P2-11 |
| 性能 | P2-5、P2-6、P2-7 |

---

## 7. 改造优先级建议（给后续“动手”阶段）

**Phase A —— 结构与可读性（先修 P0 + 核心 P1）**
1. 会话总览（P0-1）：补齐或移除主区列表；这是唯一 P0。
2. 群聊设置唤醒卡（P1-1）与收件箱表格化（P1-7）。
3. 排版 token 收敛（P1-2）与表面层级（P1-3）——这两项决定“高级磨砂黑”的底色。
4. HUD 覆盖（P1-4）、1024 折叠入口（P1-5）、成员抽屉命中区/对比度（P1-6）。
5. 任务标题清洗（P1-8）；品牌命名确认（P1-9）；Agent 状态去重（P1-10）。

**Phase B —— 打磨与一致性（P2）**
- 文件页（P2-3）、留白/重心（P2-4）、按钮层级（P2-8）、About 可见标题（P2-9）、空/加载态（P2-13）、成员头像去身份色（P2-14）。
- 弹层动效与焦点管理（P2-10）、聊天下阅读列（P2-11）、导航选中态（P2-12）。
- 性能：消息/任务虚拟化（P2-5/6）、日志可读性（P2-7）。
- 文案：更新频道说明（P2-2）、深色说明条对比度（P2-1）。

**不可触碰（设计基线）**
- 气泡颜色 token（`--color-bubble-*` 及 light/dark 覆盖）不动。
- HUD 胶囊行为、纸飞机行为、未读数/队列语义不动；只做视觉一致性。
- 不引入玻璃拟态、渐变、发光/霓虹、emoji 图标、`transition: all`、width/height/top/left 动画。
- 不新增 lucide；图标继续走 `src/ui/icons.ts`。
- 动效 sub-300ms、ease-out、transform/opacity、`prefers-reduced-motion`；正文 ≥4.5:1；所有交互元素保留 `focus-visible`。

---

## 8. 风险与待确认

1. **品牌命名**：导航轨 “muse” 是否刻意（Muse 控制台）？需要产品确认后再改（P1-9）。
2. **HUD 定位**：HUD 行为冻结，P1-4 的修复只能改呈现方式（延迟、钉住、位置）；需确认是否允许把 hover 卡改成交互式 popover。
3. **版本更新文案**：0.1.0 与 0.2.0 的关系需要更新管理器确认频道/prerelease 语义（P2-2）。
4. **头像字母低对比度**：成员抽屉的 `U/M/C/d` 是占位还是有意设计？若保留字母，应改填充/字色；若只是为了没有 PNG 时兜底，建议统一用 glyph。
5. **数据副作用**：本次审计打开了多个会话，GUI 按既有逻辑推进了当前 GUI 身份的已读游标；未发送消息、未创建任务、未保存设置。复测时请沿用本 manifest 的“只导航、不提交”边界。

---

## 9. 证据索引

`docs/design/evidence/baseline-2026-11-23/`

| 文件 | 内容 |
|---|---|
| `1440x900-01…17-*.png` | 主界面、会话总览、新建会话、群聊详情、成员抽屉、设置、发现、收件箱、任务、任务详情、文件、群聊设置、派发、关于、HUD hover、更多菜单、Agent 简介、@ 菜单 |
| `1440x900-dark-01…04-*.png` | 深色：会话总览、群聊详情、设置、发现 |
| `1280x800-01…06-*.png` | 1280 下的六个主界面 |
| `1024x768-01…03-*.png` | 1024 折叠侧栏、群聊详情、设置 |
| `audit-metrics.json` | 每页视口/文档尺寸、按钮与 <24px 目标、字号/圆角直方图、对比度失败项、动画元素数、主题 |
| `manifest.json` | 应用/引擎版本、启动方式、视口、交互边界、截图数量 |
| `1440x900-live-verify-chats-empty.png` | 复核时补拍的 P0 现场（23 行无样式列表） |
| `live-verify-empty-state.json` | P0 的 DOM 实测：23 行、817×44、`inline-block`、无 `chat-page__list` CSS 规则 |
| `live-verify-contrast.json` | 8 个路由 × 浅/深主题的 WCAG 对比度扫描结果 |

**本次审计未改动任何代码、未部署/安装、未 push、未重启引擎。**