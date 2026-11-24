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

## 6. Phase B 实施记录（2026-11-25，P2 打磨）

依据 `docs/design/GUI_AUDIT.md` §5 与 `DESIGN_PLAN.md` §4 Phase B。基线 HEAD `5b9b309`（Claude 的 D3/D4/D5 在 `93dfbe9`/`d793cf5`）。**只动 gui/ 与设计文档**，未碰后端 `src/`。

| 项 | 实现 | 证据（CDP 实测，2026-11-25） |
|---|---|---|
| P2-3 文件页 | 去掉 240px 群聊列，改顶部工具条内紧凑下拉（`.files-page__chat-picker`）；卡片动作改底部一行；1440 下 4 列等高卡 | `filesPicker=1`、`filesGrid=4`、`cardActionsDirection=row`、`cardHeights=[183]` |
| P2-4 留白/重心 | `.content` 改 flex 列 + 页面级空态居中（空态不再贴着工具条） | `stateViews` 在各页按需出现，`overflowX=0` |
| P2-8 按钮三级 | Primary 深墨填充（`--btn-primary-*`）、Secondary 描边、Ghost 纯文字；禁用整控件降透明度并去掉 hover/active；保存类按钮不再全宽灰底 | 群设置保存按钮宽 70/128/118px，`bg` 分别为白/深墨/透明；主按钮 `rgb(30,33,38)` |
| P2-9 About 可见标题 | 品牌区可见 `h1`（24px/32px），保留 `sr-only` 语义 | `aboutH1 = 关于 Agent Workbench / 248×32 / 24px` |
| P2-10 弹层动效与焦点 | 抽屉 `panel-in-right 180ms`；头像菜单 `menu-in 150ms`；`role=dialog` + `aria-modal=true` + 焦点圈定 + Esc/关闭后焦点归还 | `drawer.ariaModal=true`、`focusInside=true`、`animation=panel-in-right 0.18s`；`drawerEscape.open=false`、`menuEscape.focusLabel=更多操作` |
| P2-11 阅读列 | `.chat-page` 主列 `max-width: var(--reading-col)`（800px） | `readingCol=800`、`readingVar=800px`、`bubbleMax=min(720px, 78%)` |
| P2-12 导航选中态 | 设置/帮助改为真按钮，与六个分区同一套选中语言 | `navSelected=设置`、`navSelected=帮助（关于）`、`navSelectedCount=1` |
| P2-13 空/加载态 | `components/StateViews.tsx` 统一 `page` / `inline` 两档 | 各页 `stateViews` 计数一致 |
| P2-14 头像去身份色 | 成员抽屉头像用中性 `--avatar-ink` 底，不再消费引擎 `member.color` | `avatar.bg=rgb(30,33,38)`、`inline=null` |
| P2-1 深色说明条 | 「发现」说明条提亮到 `--text-secondary` | `contrast=5.06`（原 4.24） |
| P2-2 版本文案 | 关于页改为「本地 v0.1.0 · 远端 尚未检查 · 频道 稳定（stable）」 | `aboutUpdate` 原文 |
| P2-6/P2-7 性能 | 按计划只记录：任务表首屏 40/200 并分页加载；日志等宽字号 11→12px | `tasksFooter=显示 40 / 200 个任务`、任务行 40、等宽元素 `fs=12px`（全页仅 10px 的 HUD 计数徽标保留） |

未改动：P1-4 回撤后的旧版 HUD（固定 `left:104px`、`pointer-events:none`、150ms 隐藏、无淡入）、Token 层、暗色气泡配色、P1-9 字标。

## 7. 追加项 A：浅色模式气泡可见（2026-11-25 用户改决定）

2026-11-18 的 grill Q2/Q4 决定是「浅色 agent 消息融入页面、无气泡外壳」。用户 2026-11-25 改主意：浅色也要看到气泡。改动只在 `brand-theme.mjs` 的 `--color-bubble-*` 浅色值与 `chat.css` §10 的级联，**暗色 token 一个字节没动**。

| 发送者 | 浅色 fill | 浅色 hairline border | 浅色名字色 | 名字在页面底 | 名字在本气泡底 | 正文在气泡底 | fill vs 页面 | border vs 页面 |
|---|---|---|---|---|---|---|---|---|
| Muse | `#E9E3D6` | `#D1C9B6` | `#333A43` | 10.37:1 | 8.99:1 | 12.63:1 | 1.15 | 1.49 |
| Claude | `#F7E3D2` | `#E0BFA3` | `#8A4A2B` | 6.12:1 | 5.45:1 | 12.97:1 | 1.12 | 1.56 |
| dsh | `#E2EBF3` | `#B6C8D9` | `#2F556E` | 7.16:1 | 6.58:1 | 13.39:1 | 1.09 | 1.55 |
| 用户 | `#FFFFFF`（保持原白底面板） | `#D8D5CC`（不变） | `#1E2126`（不变） | 14.56:1 | 16.14:1 | 16.14:1 | — | 1.32 |

- 浅色名字取深色 hue 的加深版（暗色的 `#C08A6B`/`#7E96AC` 在新 fill 上只有 2.9:1/2.8:1，不能用）。全部文本用途（气泡内正文、muted 引用、@ 提及、引用块、成员卡）均 ≥4.5:1；最紧的是 Muse 气泡内 muted 文本 4.57:1。
- 级联：原来的「浅色透明融合」规则（`.chat-msg:not(.chat-msg--user) .chat-bubble`）删除，per-sender 规则从 `html[data-theme="dark"]` 前缀改为两主题通用；特异性与顺序不变，所以**暗色渲染结果逐项相同**（实测 `muse #1B1D20`、`claude #241D19`、`dsh #1A1F26`、`user #202226`，边框/名字色全部与改前一致）。
- 失败态不变：`.chat-bubble--failed` 仍走 `--error-subtle` + `--error` 边框（浅色实测 `rgb(249,229,226)` / `rgb(168,90,82)`）。撤回态仍是虚线边框 + muted 斜体，只跟随气泡底色。
- 用户的自己的消息保持白底面板（fill/border/name 三个 token 未变）。

## 8. 追加项 B：动效清单（同一批）

红线自查：无 `transition: all`、无 `scale(0)`（用 `scale(0.98)`）、无 `ease-in`、无宽/高/边距/定位动画、全部 sub-300ms、`prefers-reduced-motion` 全量降级。

| # | 项 | 实现 | 实测 |
|---|---|---|---|
| B1 | Toast 堆叠（唯一 authored moment） | `lib/toast.ts`（队列/max 3/逐条计时）+ `components/ToastStack.tsx`（真弹簧 rAF）+ `brand.css` §13 | 300px 卡、圆角 20、min-height 64；3 张时 `translateY(-14px)/-28px` + `scale(.96)/.92`，z-index 10/9/8；弹簧 stiffness 380 / damping 34 / mass 1 从 +12px 起振，**271ms 内静止**（含轮询延迟）；退出 220ms `cubic-bezier(0.4,0,1,1)` `translateX(60px)`；第 4 条即时淘汰最旧；4s 自动消失后 DOM 归零 |
| B2 | 新消息入场 | `lib/message-entrance.ts`（纯函数选择器）+ `.chat-msg--enter` 170ms `opacity 0→1` + `translateY(4px)→0` | 只有「接在上一屏最后一行之后」的新行播放；首屏、load-earlier 前插、切群、重渲染都不播（7 条单测）；reduced-motion 换 `chat-msg-enter-fade`（只 opacity） |
| B3 | 路由切换 200ms 淡入 | `AppFrame` 给页面包一层 `.content__route`（按 route+id 作 key），CSS `route-fade-in 200ms var(--ease-out)` | 实测 `animationName=route-fade-in`、`0.2s`、`cubic-bezier(0.22,1,0.36,1)`；reduced-motion 下 `animation=none` |
| B4 | 按钮 hover 150ms + active scale 0.98 | `.btn` 与聊天/列表内按钮统一：颜色 150ms `--ease-out`、`transform` 70ms；`:active` `scale(0.98)` 且 `transition-duration:70ms`（按下快、松开慢） | 实测 `transitionDuration = 0.15s / 0.07s` |
| B5 | 发送中/加载脉冲 + HUD 状态淡入 | `.chat-composer__send.is-sending`、`.state-view--loading .state-view__desc` 做 opacity 脉冲（1.4s 自定义 bezier）；HUD 状态徽标按 `state` 重挂 `hud-state-in 180ms` | 计算样式命中；reduced-motion 下 `animation:none`（HUD 只保留 opacity 淡入） |

Toast 的真实生产者（不是演示代码）：任务详情「复制任务 ID / 复制日志」、任务检查器「复制路径 / 复制日志」由常驻 Notice 改为 toast（失败仍留 Notice）、附件下载成功、群聊归档/恢复成功。Toast 在聊天路由上抬到 84px，避开输入框发送键。

## 9. 验证与证据（2026-11-25）

- `npm run typecheck`：PASS（renderer + electron 两套，0 错）。
- `npm test`：**165/165 PASS**（新增 `test/toast.test.ts` 6 条、`test/message-entrance.test.ts` 7 条）。
- `npm run build`：PASS（仅既有 chunk 体积告警）。
- CDP（本地 dist 构建，1440×900 / 1024×768，亮+暗）：浅色四方气泡 fill/border/名字色与对比度如上表；暗色四方数值与改前一致；1024 侧栏 32px、`overflowX=0`、toast 落在视口内（689–989 / 1024）；控制台 0 异常、0 未捕获异常。
- 截图：`docs/design/evidence/motion-light-bubbles-2026-11-25/`（亮/暗聊天气泡、混合发送者、toast 堆叠 + 2× 放大、1024 视图）与 `docs/design/evidence/phase-b-2026-11-25/`（Phase B 全页，含 `phase-b-metrics.json`）。
- 未做（如实记录）：新消息入场没有在真实群聊里靠「真有人发一条」触发过——该行为由 7 条单测锁定选择器、由 CDP 确认 CSS 动画名/时长；弹簧入场是逐帧测量「静止时刻」(271ms)，没有做帧级录屏。

## 10. 追加项 C：像素溶解主题切换（2026-11-25 同日第三批）

依据用户提供的主题切换动效参考（只借鉴动效做法，像素月亮/太阳为本项目自绘，未复制任何素材）。落点是导航轨底部**原有**的主题按钮槽位（不新增入口），组件 `components/ThemeToggle.tsx`（新）+ `styles/brand.css` §14；`ToastStack.tsx` 内的 `useReducedMotion` 抽到 `lib/useReducedMotion.ts` 供两者共用（行为不变），`GlobalNav.tsx` 只把原 `AppIconButton` 换成该开关。

### 10.1 形态与配色

| 部分 | 亮色 | 暗色 |
|---|---|---|
| 轨道 | 52×28，`--surface-subtle` `rgb(237,234,226)` + `--border` `rgb(216,213,204)`，圆角 14px | 同尺寸；轨底色为暗面 `--surface-subtle`，边框 `--border` |
| 滑块 | 22×22，圆角 8px，纯白 + `0 1px 2px rgba(30,33,38,.16)`，靠右（`translateX(24px)`） | 22×22，`rgba(255,255,255,.14)`，靠左（`translateX(0)`） |
| 图标 | 7×7 像素图 = 17 个 2px 方块（圆盘 + 8 个点状射线），色 `#C2681F` | 月球 18 个 2px 方块（新月，开口朝右上），色 `#CFD8E6` |
| 辉光 | 右上暖橙 `4px -5px 14px rgba(255,148,72,.45)`，`opacity` 1 | 底部冷蓝 `0 6px 14px rgba(96,148,255,.5)`，`opacity` 1 |

辉光只做在滑块上（静态 `box-shadow`，只用 `opacity` 交叉淡入淡出），不做全页泛光、不用渐变背景。

### 10.2 动效时序（CDP 逐帧 rAF 采样，1440×900，本地 dist）

| 阶段 | 亮→暗 | 暗→亮 |
|---|---|---|
| 旧图标像素散开淡出（delay = (|x−3|+|y−3|)×10ms，外圈先走） | 0–308ms，像素 opacity 1→0 | 0–315ms |
| 主题切换（`<html data-theme>` 翻转，滑块同时开始滑动） | 336ms | 343ms |
| 新图标像素在散开位置无过渡落位，下一帧释放回位 | enter 354ms → idle 409ms | 同步 |
| 滑块位移 420ms、辉光 420ms 交叉 | 24px → 0 | 0 → 24px |
| **整体静止** | **708ms** | **714ms** |

- 总时长落在任务给的 700–900ms delight 例外区间；只动 `transform` / `opacity`，逐步都是 CSS transition，所以连点会从当前位置反打断，不需要重放。
- 自检：`transition-property` 里出现的 `all` 只有 UA 默认的 `0s`（无动画），脚本判定 `runningTransitionAll=0`；无 `scale(0)`（像素收到 `scale(0.4)`）、无 `ease-in`、无 width/height/top/left 动画。
- `prefers-reduced-motion: reduce`：直接切换，`transition-duration: 1e-05s`、像素 `transform: none`、无位移无溶解（实测点击后 120ms 内主题已翻转、phase 保持 idle）。
- 第 4 步「页面背景淡入」的取舍（评估后回退，不留代码）：试过一版全页颜色过渡（切换期间给页面元素临时挂 `is-theme-crossfade`，`background-color / color / border-color` 240ms ease-out，主题开关自身子树排除以保住像素位移）。同一环境下实测：基线 rAF 73 帧/1.2s、最长 19ms；带该 class 时 17 帧/1.4s、最长帧间隔 **2012ms**（主线程被颜色过渡压死）；把该 class 屏蔽掉重跑同一份构建为 66 帧、最长 150ms。当前页面 DOM 数千节点、气泡等大面积表面都随主题变色，缩窄选择器又会出现「背景淡、卡片跳」的割裂，因此回退为**主题瞬时切换**（`<html data-theme>` 在像素散开时一次翻好），这也符合任务表述里的「页面背景同步（主题本身的切换）」。本文件 §10.2 表格与证据 JSON 都是这个最终版本。

### 10.3 可访问性

- `role="switch"` + `aria-checked`（暗色为 true）；名称**固定**为「深色模式」，状态交给 `aria-checked`，不再按方向在「切换到深色/浅色」之间换名；`title="切换主题"` 仍在键盘 focus 时可见。
- 命中区 52×28（≥24×24），`:focus-visible` 2px `--accent` 描边；原生 button，Enter 实测可切换且焦点保持。

### 10.4 回归（同一份 dist 上重跑）

- Phase B 全页证据重采：`phase-b-metrics.json` 各项与 §6 一致（阅读列 800、成员移除 28×28、头像 `rgb(30,33,38)`、抽屉 `aria-modal` + `panel-in-right 0.18s`、保存键 70/128/118px、文件页 4 列 + 下拉、说明条 5.06:1 亮 / 5.16:1 暗、任务 40/200 分页），`overflowX=0`，控制台 0 error / 0 exception。
- 追加项 A 未受影响：浅色四方气泡 fill 与 §7 表逐项相同，名字在填充上 muse 8.99 / dsh 6.58 / claude 5.45 / user 16.14（≥4.5）。
- 追加项 B 未受影响：路由 `route-fade-in 0.2s`、按钮 0.15s+0.07s；连点 4 次复制 → 栈内 3 张（0/−14/−28px、z 10/9/8、300px 宽、圆角 20、min-height 64），4s 后自动消失为 0；reduced-motion 下路由/气泡/消息条目 `animation-name: none`。
- 证据：`docs/design/evidence/motion-light-bubbles-2026-11-25/` 新增 `1440x900-{light,dark}-06-theme-toggle.png`、`zoom-{light,dark}-theme-toggle.png`、`zoom-theme-dissolve-168/239/309/391/446/540/661/806ms.png`、`theme-switch-frames.json`（两个方向逐帧数据 + reduced-motion + 键盘）、`1440x900-light-07-toast-stack.png` 与 `motion-regression-check.json`。
- 未做：没有录屏；溶解帧是单次切换的连拍（截图本身约 70ms 开销，文件名按实测落点命名，目标点记在 JSON 的 `dissolveFrameTimings`）。

## 11. 收尾修复安装版验收（2026-11-25）

对象：分支 `gui/group-chat-upgrade` HEAD `bdc4c32` 构建出的**安装版** `resources/app.asar`（不是本地 `gui/dist`）。基线旧包 86,179,311 B / sha256 `fd8c3f9a…`，新包 86,190,549 B / sha256 `422ac445…`；旧包备份 `app.asar.pre-cleanup-2026-11-24T19-20-14-080Z.bak`。生产库先 `VACUUM INTO` 备份（855,891,968 B，sha256 `c924085f…`，`quick_check ok`，schema v8）。引擎未重启。

| 验收项 | 实测（CDP 9222，安装版） | Verdict |
|---|---|---|
| 欢迎态 + 最近会话 | 4 张卡（Muse 派发 + 3 个 Phase6 验收群）、`23 个群聊 · 完整列表在左侧` | PASS |
| 字标 | 两行 `Agent` / `Workbench`，96px 轨道内 | PASS |
| 收件箱表格式 | 23 条 `.inbox-row` + 23 行 6 列唤醒表（grid；该页按设计无 HTML `<table>`） | PASS |
| 成员抽屉 | 4 行；头像中性 `rgb(30,33,38)` / `rgb(245,243,238)`、无 inline 身份色；移除键 28×28；`aria-modal=true` | PASS |
| 群聊设置 grid | `.chat-settings-page__grid` display:grid，1440 下 2×420px（6 卡）；唤醒 meta 4 列 grid；保存键 70/128/70px | PASS |
| 1024 侧栏 | 1024×768 下 32px、collapsed、4 卡、`overflowX=0`（亮+暗） | PASS |
| HUD 旧行为（P1-4 回撤） | `left:104px` 固定、inline left 为空、`animation:none`、`pointer-events:none`；focus 立即出现，hover 100ms 出现，离开 80ms 仍在、400ms 消失 | PASS |
| 浅色气泡 | 四方 fill + 1px border 可见；名字对比度 8.99 / 5.45 / 6.58 / 16.14；暗色 fill/token 未变（10.34 / 5.60 / 5.40 / 6.04） | PASS |
| Toast 堆叠 | 4 连点 → 3 张，`0 / -14px·0.96 / -28px·0.92`、z 10/9/8、宽 300/288/276、圆角 20、min-height 64、4s 归零 | PASS |
| 路由淡入 | `route-fade-in 0.2s cubic-bezier(0.22,1,0.36,1)`，60ms 时 opacity=0 | PASS |
| 新消息入场 | live 注入演示节点（不写库）：`chat-msg-enter 0.17s`，`translateY(4px)→0`；reduced-motion 为 `chat-msg-enter-fade`、无 transform、瞬时 | PASS |
| 像素溶解主题切换 | 暗→亮 flip 354ms、亮→暗 337ms；滑块 0↔24px 于 740ms 落定；像素完全散开（opacity 0）后重组、冷暖辉光互换；reduced-motion flip 31ms、无位移 | PASS |
| 控制台 | 0 exception / 0 log error / 0 console error | PASS |
| 后端 P1-8 / P1-10 / D3-D5 + schema v9 | 引擎启动早于 `93dfbe9`，未重启，库仍 v8；不标 PASS | 待引擎重启后复验 |

说明：部署前 9222 上的实例是仓库 `gui/` 的 dev 构建，已停止并用安装版 exe 带 9222 重启，CDP target 确认为 `resources/app.asar/dist/index.html`。未发送群消息、未保存设置；打开会话可能推进已读游标（既有行为）。证据：`docs/design/evidence/cleanup-deploy-2026-11-25/`（截图 + `cleanup-metrics.json` / `theme-switch-timing.json` / `message-entrance.json` / `backend-pending.json`）。群结论卡因 epoch 3 的 agent 消息预算（20 条上限）未能发出，verdict 以上表与 task_status 为准。
