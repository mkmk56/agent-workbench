# 玻璃 + 加载模式落地（2026-11-26）

> 执行：dsh（引擎内任务）。仓库 `C:\Claude\agent-workbench`，分支 `gui/group-chat-upgrade`，起点 HEAD `80db814`。
> 决定来源：老大 2026-11-26 17:04 定（Muse 派发）。**只改 `gui/` + 设计文档**，不碰后端 `src/`。
> 交付要求：在 MOG 上出前后对比（截图），**不安装**；等交叉评审 + 老大点头再装。

---

## 1. 范围

| 项 | 做 | 不做 |
|---|---|---|
| 玻璃 | 卡片、侧栏（导航 rail + 会话列）、锁定/受限态 | 气泡、HUD、页面底色、登录/弹窗等其它表面 |
| 加载 | 扫光骨架屏、平滑进度条、模糊到清晰 | 其它加载表现（不改既有空态/错误态语言） |
| 动效红线 | sub-300ms、ease-out、transform/opacity、prefers-reduced-motion | 渐变、辉光、玻璃滥用、layout 属性动画 |

气泡保持实色身份底（Muse `#1B1D20`/`#2E3237`、Claude `#241D19`/`#5C4436`、dsh `#1A1F26`/`#3D4E5E`、用户 `#202226`/`#34383E`，字 `#F2F3F4`）；页面底色仍为纯黑 `#090A0B` / 纸白 `#F5F3EE`。

---

## 2. 玻璃

### 2.1 Token（`gui/src/theme/brand-theme.mjs` → `gui/src/styles/brand.css`）

```css
/* 深色（配方原值） */
--glass-filter: blur(28px) saturate(170%);
--glass-fill: rgb(255 255 255 / 10%);
--glass-ring: inset 1px 1px 0 #fff8;
--glass-fill-hover: rgb(255 255 255 / 16%);

/* 浅色：同一 filter，tint 提高 */
--glass-fill: rgb(255 255 255 / 62%);
--glass-ring: inset 1px 1px 0 rgb(255 255 255 / 95%);
--glass-fill-hover: #e7e3d9;
```

- **为什么浅色不是 10%**：10% 白叠在 `#F5F3EE` 纸底上几乎不可见（实测差 ≤ 4/255），玻璃等于没上。浅色取 62% 白：压在纸底上得到约 `#FBFAF8`，与纯白 `--surface` 有可见层次，而 `inset 1px` 亮边负责"玻璃边"。深色仍严格用配方原值。
- **实测落点**：深色卡片/侧栏 ≈ `#212223`（比 `--surface #141619` 亮一步）；浅色 ≈ `#FBFAF8`。
- **对比度（新底上重算，均 ≥4.5:1）**：深色正文 `#F2F3F4` 14.3:1、次要 `#88919C` 5.0:1；浅色正文 `#1E2126` 15.5:1、次要 `#62656B` 5.6:1。
- **hover**：只在 `@media (hover: hover) and (pointer: fine)` 内，`.chat-recent__card:hover` 用 `--glass-fill-hover`——深色比静止态更亮（`#212223 → #303031`，沿用玻璃前的"hover 抬升"方向），浅色沿用产品既有"hover 变暖变深"（`#E7E3D9`）。不再切回不透的 `--surface-hover`，避免 hover 时突然掉出玻璃观感。

### 2.2 落到的表面

| 选择器 | 位置 |
|---|---|
| `.nav-rail` | 左侧图标栏 |
| `.chat-sidebar` | 会话列 |
| `.section` / `.panel` / `.rail-card` | 设置/任务/收件箱等 `--surface` 卡片 |
| `.executor-card` / `.screen-card` | 执行器与页面卡片 |
| `.chat-recent__card`（`chat.css`） | 欢迎页"最近会话"卡片 |
| `.file-card`（`chat.css`） | 文件卡片 |
| `.glass-lock` | 锁定/受限遮罩（见 2.4） |

`@supports not (backdrop-filter… )` 时全部退回 `--surface` + `--elev-1`，即玻璃前的样子。

### 2.3 第 5 步（折射）

配方第 5 步只有注释、无完整 SVG。实现：`gui/index.html` 里一个零尺寸 SVG 定义 `#workbench-glass-refract`（`feTurbulence type=fractalNoise baseFrequency="0.015 0.03" numOctaves="2"` + `feDisplacementMap scale="8"`），**只**用在 `.glass-lock`。

理由：`filter: url(...)` 位移的是元素自身与 backdrop 的合成结果，带文字的表面一旦套用，字也会被扭曲；锁定遮罩是叠在内容之上的空层（锁图标与文案在兄弟层），折射只作用在模糊底上，安全。卡片/侧栏因此停在"模糊 + 叠白 + 亮边"四步，这也和预览图的实际观感一致。

### 2.4 锁定/受限状态

**现状：渲染器里目前没有真实的锁定/受限 UI**（GUI 里最接近的是 composer 的"本轮进行中"禁用态与任务 BLOCKED 状态文案，都不是遮罩；`docs/design/preview/locked-glass-preview.html` 是设计原型）。因此本次交付的是**可用的样式与滤镜配方**，并在证据里用与原型同构的演示节点并排对比旧纯色遮罩与新玻璃配方；等真实锁定态落地时直接套 `.glass-lock` 即可，不必再改 token。

→ 需要 Muse 确认：锁定/受限态的第一个真实入口在哪（归档群？权限不足页？），确认后只需给该遮罩加 `.glass-lock`。

### 2.5 不动的部分（已核对）

- 气泡：`chat.css` 气泡区块零改动；CDP 实测气泡 `backdrop-filter: none`。
- HUD：`hud.css` 未改；`gui/test/glass-loading.test.ts` 新增断言 HUD 样式表不得出现 `backdrop-filter` / `--glass-*`。
- 底色：`--bg` 仍为 `#090a0b` / `#f5f3ee`，未引入渐变（全量 grep 仍为 0 处 `linear-gradient`/`radial-gradient`）。

### 2.6 已知取舍（如实记录）

1. **纯平底色上，blur 没有可模糊的内容**。卡片与侧栏背后是同一块平底色，玻璃的可见差异主要来自叠白 + 亮边；模糊只在有内容滚到底下时才起作用（当前没有这种层叠）。这是"底色保持纯黑、不换柔光底"的直接结果，按要求没有改底色。
2. **成本**：每张卡片一次 `backdrop-filter`，卡片多（文件页/长列表）时是持续合成开销；渲染为静态内容时无帧率问题，滚动时靠 Chromium 合成层处理。若后续要压成本，第一步应是「只给视口内的卡片上玻璃」而不是降 blur。
3. **hover 未做视觉取证**：headless Edge 报告 `hover: none / pointer: coarse`，`:hover` 规则不匹配，`Emulation.setEmulatedMedia` 对 `hover`/`pointer` 不生效；hover 只做了静态核对（规则 + token + 对比度），没有截图。

---

## 3. 加载模式

### 3.1 扫光骨架屏（A）

- `gui/src/components/Skeleton.tsx`：`ChatListSkeleton`（6 行：28px 圆头像 + 两行文本，宽度按 62/48/70/55/66/44% 与 86/72/92/64/80/58% 循环）与 `MessageSkeleton`（4 行气泡占位，交替宽度）。
- 替换点：`ChatSidebar` 的 `LoadingState`（列表）、`MessageList` 的 `LoadingState`（会话流）。行高按真实行尺寸摆，数据落地时列表不跳高。
- 光带：`.skeleton__sweep` 45% 宽、`filter: blur(12px)`（不用渐变），`animation: skeleton-sweep 1500ms linear infinite`，**只动 transform**（`translateX(-130%) → 320%`）。
- 无障碍：容器 `role="status" aria-busy="true" aria-live="polite"` + `.sr-only` 文案（"正在读取群聊…"），占位块 `aria-hidden`。
- reduced-motion：光带 `animation: none; opacity: 0`，占位块静止。

### 3.2 平滑进度条（B）

- `gui/src/components/ProgressBar.tsx` + `gui/src/lib/progress.ts`：`transform: scaleX(value)` + `transition: transform 600ms cubic-bezier(0.33, 1, 0.68, 1)`；**只进不退**由 `clampProgress(previous, next)` 保证（重试/分块回退不倒退），非有限值忽略；`role="progressbar"` + `aria-valuenow/min/max` + 可访问名。
- 替换点：`AttachmentBar` 上传进度（原来是 3px 宽高动画的 `<span style={{width}}>`，属 layout 动画），旧 `.attach-item__progress` 规则已删除。
- reduced-motion：`transition: none`，直接跳到真实值。

### 3.3 模糊到清晰（C）

- `gui/src/components/BlurUpImage.tsx`：初始 `filter: blur(14px); opacity: 0.55` → `filter: none; opacity: 1`，**300ms** `cubic-bezier(0.16, 1, 0.3, 1)`（原视频 700ms 超标，按要求改 300ms）。
- 已接入：附件缩略图、文件卡片预览、消息内图片缩略图。缓存图在 React 挂载前可能已完成加载，组件用 `img.complete && naturalWidth > 0` 兜底，避免永远模糊。
- `filter` 是 transform/opacity 之外唯一被允许的例外，且**只在图片出现时**跑一次。
- reduced-motion：去掉 blur，只留 150ms opacity。

---

## 4. 改动文件

- `gui/index.html`：折射滤镜定义（零尺寸 SVG sprite）
- `gui/src/styles/brand.css`：玻璃 token（亮/暗）、`§15` 玻璃与加载模式样式、reduced-motion、`@supports` 降级
- `gui/src/styles/chat.css`：`.chat-recent__card` / `.file-card` 上玻璃 + hover token；删除旧 `.attach-item__progress`
- `gui/src/components/Skeleton.tsx`、`ProgressBar.tsx`、`BlurUpImage.tsx`、`lib/progress.ts`（新增）
- `gui/src/components/ChatSidebar.tsx`、`MessageList.tsx`、`AttachmentBar.tsx`、`FileCard.tsx`、`MessageBubble.tsx`（接入）
- `gui/test/glass-loading.test.ts`、`gui/test/progress.test.ts`（新增）
- `gui/package.json`：`test:chat` 纳入两个新测试文件
- 证据：`docs/design/evidence/glass-loading-2026-11-26/`

---

## 5. 验证

| 项 | 结果 |
|---|---|
| `npm run typecheck` | 0 错（renderer + electron） |
| `npm test` | **181 / 181 PASS**（两个新测试文件合计 14 条玻璃/加载契约断言（本次新增 5 条）） |
| `npm run build` | PASS（仅既有 chunk 体积告警） |
| CDP console | 0 exception / 0 error |

**CDP 实测（headless Edge + vite preview 跑 `gui/dist`，mock `window.workbench`）**

- 深色 `.nav-rail` / `.chat-sidebar` / `.chat-recent__card` = `blur(28px) saturate(1.7)`；`--glass-fill` = `rgb(255 255 255 / 10%)`。
- 浅色同上，`--glass-fill` = `rgb(255 255 255 / 62%)`。
- 气泡（会话详情）`backdrop-filter: none`；HUD 样式表无玻璃。
- 骨架屏：mock 列表挂起时 `.chat-skeleton__row` = 6 行；光带 `1.5s linear infinite skeleton-sweep`。
- 进度条：`transform 0.6s cubic-bezier(0.33, 1, 0.68, 1)`；无 width 过渡。
- 模糊到清晰：未加载 `blur(14px)`、已加载 `none`。
- 锁定遮罩：`backdrop-filter: blur(28px) saturate(1.7)`、tint `rgba(255,255,255,0.1)`、`box-shadow` 内含 `inset 1px 1px`、`filter: url("#workbench-glass-refract")`。
- reduced-motion：`(prefers-reduced-motion: reduce)` 下光带 `animation-name: none`、`opacity: 0`，骨架行数仍为 6。

**做法说明**：截图用 `gui/dist` + vite preview（127.0.0.1:4173）在 headless Edge 里跑，每张图一个全新浏览器进程（复用同一 tab 会让 CDP 读到上一份文档，前两次取证因此出现主题/路由错位，已作废重拍）。**没有安装、没有替换 `app.asar`、没有动正在运行的 GUI/引擎。**

---

## 6. 证据

`docs/design/evidence/glass-loading-2026-11-26/`

- `before/`：改动前同一 harness 的 7 张（1440/1024、亮/暗、骨架态），`capture-before.json`
- `after/`：
  - `chats-{dark,light}-1440x900.png`、`chats-{dark,light}-1024x768.png`（卡片/侧栏玻璃）
  - `chat-{dark,light}-1440x900.png`（气泡未变）
  - `skeleton-chats-{dark,light}-1440x900.png`（扫光骨架屏）
  - `loading-modes-{dark,light}-1440x900.png`（A/B/C 三模式演示节点）
  - `locked-glass-compare-{dark,light}-1440x900.png`（旧纯色遮罩 vs 新玻璃配方，含折射）
  - `reduced-motion-skeleton-1440x900.png`
  - `capture-after.json`（逐张 probe：主题、路由、玻璃计算值、骨架行数、气泡 backdrop、console）

---

## 7. 约束核对

- 只动 `gui/` 与设计文档；后端 `src/`、测试、Token 层未动。
- 未安装/替换 `app.asar`、未 electron-builder、未 push、未重启引擎；未动 `engine.env` / GUI token / Task Scheduler。
- HUD 未动（含 P1-4 旧版悬浮卡行为）；暗色气泡配色未动；未引入新依赖；未改 `package.json` 依赖。
- 运行中的安装版 GUI 未触碰（取证用独立 headless Edge + 本地 dist）。

---

## 8. 待确认

1. 锁定/受限态的真实入口（见 2.4）——确认后一行加 `.glass-lock` 即可。
2. 玻璃在纯平底色上"只叠白不模糊"是否符合预期；若希望模糊可见，需要允许某处内容从侧栏/卡片下方滚过（当前架构没有）。
3. 浅色 tint 62% 的取舍是否接受（10% 在纸底不可见）。