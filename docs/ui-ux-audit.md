# 栖页（BooBox）全页面布局、UI 与操作逻辑审查报告

> 审查日期：2026-12-26  
> 审查范围：全部 7 个页面组件（含 `/preview` 复用模式与 4 个设置子页）、全局壳层、弹层/抽屉/对话框及跨页交互状态流  
> 审查方式：基于当前仓库源码（HEAD `1b22dbd`）静态通读与交叉核对  
> 修订状态：2026-12-26 已完成大部分 P0/P1/P2 修复与死代码清理；「后台队列双轨反馈心智模型」按用户决定保持现状不改

---

## 一、项目结构与运行机制总览

栖页是面向 Windows + Android 的本地小说阅读器（Tauri v2 + React 19 + TypeScript + Tailwind v4 + Radix UI + Zustand + SQLite）。前端路由与壳层结构如下：

| 路由 | 页面组件 | 壳层与导航 | 主要职责 |
|---|---|---|---|
| `/` | `src/pages/Bookshelf.tsx` | `AppShell`（桌面侧栏 / 移动底栏） | Hero 续读卡、自定义分组、网格/列表视图、批量更新目录、长按单书操作 |
| `/search` | `src/pages/Search.tsx` | `AppShell` | 书架即时匹配、搜索历史、多源并行检索、直加书架与可选分组 |
| `/book/:id` | `src/pages/BookDetail.tsx` | `AppShell`（移动端隐藏底栏） | 书籍信息、刷新目录、补齐缓存、换源、书签、目录预览、悬浮听书/阅读栏 |
| `/preview` | `src/pages/BookDetail.tsx` (`preview`) | `AppShell`（移动端隐藏底栏） | 搜索结果的临时预览（只读、内存级目录预览、加入书架） |
| `/read/:bookId` | `src/pages/Reader.tsx` | 独立全屏 `ReadingSessions` | 分页/滚动/仿真翻页、排版与字体、目录抽屉、选词工具条、换源预览、TTS 朗读保活 |
| `/sources` | `src/pages/Sources.tsx` | `AppShell` | 书源列表（按校验通过/未通过/全部筛选）、粘贴/URL/扫码导入、全量检测 |
| `/sources/:id` | `src/pages/SourceDetail.tsx` | `AppShell`（移动端隐藏底栏） | 书源校验与日志、批量管理名下书籍、超时/人机验证/登录/规则摘要 |
| `/settings` | `src/pages/Settings.tsx` | `AppShell` | 外观模式、默认阅读纸色、各子页入口、应用更新 |
| `/settings/:section` | `src/pages/Settings.tsx` | `AppShell`（移动端隐藏底栏） | 4 个子页：`tts`（朗读）、`storage`（正文与缓存）、`guard`（站点守卫）、`backup`（备份与同步） |

**当前关键设计机制：**
- **双端适配**：桌面端左侧固定 `236px` 侧栏；移动端底部悬浮胶囊导航（详情与子页自动隐藏）。Android 状态栏通过原生桥写入 `--android-status-bar` 与 `--android-status-bar-bg` 做 edge-to-edge 留白和图标明暗同步，`body[data-scroll-locked]` 做了 Radix 锁滚动补偿。
- **返回手势体系**：Android 系统返回通过 `window.__BBAndroidBack` → `registerBackInterceptor` 栈（后注册优先）→ `window.history.state?.idx` 站内回退 → `fallbackBackPath`。
- **阅读会话保活**：`ReadingSessions`（`src/App.tsx`）会保持正在朗读的 `ReaderPage` 不销毁，切回其他页面时通过 `createPortal` 显示左侧悬浮控制条。
- **后台任务双轨反馈**：书架批量更新与书源全量检测走 `inline` 模式（按钮锚定 `InlineTaskTip` + 顶部 `2px` 呼吸线 `AmbientActivityLine`）；离线缓存走 `BackgroundTaskCenter` 浮条且默认隐藏。
- **主题联动**：阅读器配色随应用外观模式走（深色强制 `reader-night`，浅色才应用日间/羊皮/护眼三档纸色）。

---

## 二、问题分级汇总

| 级别 | 数量 | 核心影响 |
|---|---|---|
| **P0（功能/逻辑严重错误或操作失效）** | 4 项 | 触屏无法操作、Android 返回穿透弹层、快捷键/手势文案与行为直接矛盾 |
| **P1（明显布局、对比度或操作逻辑不合理）** | 21 项 | 样式缺失（未定义变量）、深色对比度不达标、视觉层级倒置、交互重复/误触/丢失进度 |
| **P2（体验打磨与一致性问题）** | 12 项 | 文案术语、无障碍语义、嵌套滚动、长列表性能、空态引导等 |
| **清理建议（死代码与冗余）** | 5 类 | 零引用旧对话框组件、未使用函数与导入 |

---

## 三、全局壳层、弹层与跨页面问题

### 1. [P0 · 已修复] Android 系统返回拦截覆盖不全
- **涉及位置**：
  - 原已接入：`src/components/ui/sheet.tsx:31`、`CatalogPreviewSheet.tsx:127`、`SourcePreviewSheet.tsx:83`、`SourceSwitchSheet.tsx:66`、`Reader.tsx:321`（仅 `moreOpen`）
  - **原未接入**：`TocDrawer`（`Reader.tsx:2464`）、`ReaderSettingsSheet`（`Reader.tsx:2638`）、`FontPickerDialog.tsx`、`Dialog`（含 `ConfirmDialog`、`LoginDialog`，位于 `src/components/ui/dialog.tsx`）、`MimoGuideDialog`（`src/components/MimoTts.tsx:123`）、阅读页工具栏展开态（`barsVisible`）
- **修复情况**：已在 `Dialog`（通过 `DialogDismissContext`）、`ReaderDrawer`（`TocDrawer`）、`ReaderSettingsSheet`、`FontPickerDialog`、`MimoGuideDialog` 以及阅读页 `barsVisible` 上全部补齐 `registerBackInterceptor`。

### 2. [P1 · 已修复] 站内「返回」判断混用 `window.history.length > 1` 与 `window.history.state?.idx > 0`
- **涉及位置**：`src/pages/BookDetail.tsx`、`src/pages/SourceDetail.tsx`（对比 `src/pages/Settings.tsx`、`src/App.tsx`）
- **修复情况**：在 `src/lib/backNavigation.ts` 新增统一的 `goBack(navigate, fallback)` 工具（严格基于 `window.history.state?.idx > 0`），并替换 `BookDetail` 与 `SourceDetail` 的返回按钮逻辑。

### 3. [P1 · 已修复] 阅读页后台朗读悬浮条遮挡桌面端固定侧栏
- **涉及位置**：`src/pages/Reader.tsx`、`src/App.tsx`
- **原问题**：朗读中切回书架/设置等页面时，左侧 `fixed left-0 top-1/2 z-50` 竖条没有书名/封面/回跳入口，桌面端直接压住 `236px` 固定导航栏。
- **修复情况**：参考移动端听书胶囊方案重构为**不透明纸面底横向胶囊**：
  - 左侧圆形封面（静止，省电）→ 点击回到阅读页；
  - 中间 SVG 章节进度环 + 播放/暂停按钮（缓冲态改为旋转弧线）；
  - 右侧独立 `×` 停止朗读按钮；
  - 使用 `var(--ux-surface)` 不透明底色避免 WebView 模糊失效透字；
  - 由 `ReadingSessions` 传入实时 `hostPathname`，移动端自动避让底部导航栏与详情页操作栏，桌面端固定于右下角（不再遮挡 `236px` 侧栏）。

### 4. [P1 · 已修复] 深色模式下多处主按钮硬编码 `text-white` 导致对比度不足
- **涉及位置**：`src/App.tsx`、`src/pages/Reader.tsx`、`src/components/CatalogPreviewSheet.tsx`、`src/components/SourcePreviewSheet.tsx`、`src/components/ReaderTools.tsx`、`src/components/FontPickerDialog.tsx`
- **修复情况**：已全部统一替换为 `text-[var(--ux-on-accent)]`，确保浅/深色模式下均符合设计令牌与对比度要求。

### 5. [不调整 · 按现状保留] 后台任务「双轨反馈」心智模型 & Toast 顶部避让
- **涉及位置**：`src/components/InlineTaskTip.tsx`、`src/components/BackgroundTaskCenter.tsx`、`src/components/Toast.tsx:128`
- **订正与结论**：
  - 原报告中「把 `2px` 顶部呼吸线改为可点击入口」的建议**不具备移动端可操作性**（`2px` 线无法点击，且紧贴 Android 状态栏下沿，扩热区会与系统下拉手势及顶部返回按钮冲突），**已撤回**。
  - 按用户确认，后台队列当前的双轨反馈机制（`InlineTaskTip` + `AmbientActivityLine` + 默认隐藏的 `BackgroundTaskCenter`）**保持现状不改**。
  - `ToastViewport` 仍维持现状（已通过 `tests/frontend/preview-toast-clearance.test.mjs` 保护 `/preview` 顶部避让）。

### 6. [P2 · 已修复] `AppShell` 滚动恢复依赖缺失
- **涉及位置**：`src/components/AppShell.tsx`
- **修复情况**：已将 `location.search` 加入 `useLayoutEffect` 依赖数组。

---

## 四、逐页检查明细

### 1. 书架页（`src/pages/Bookshelf.tsx`）

| 级别 | 位置 | 问题描述 | 改进建议 |
|---|---|---|---|
| **P0** | L833 vs L889 | **列表视图缺失长按手势**：网格视图实现了 `onPointerDown` 480ms 长按唤起操作弹层（L837），但列表视图仅绑定了 `onContextMenu`（L889）。而 `src/main.tsx` 全局禁用了默认右键菜单，Android 触屏用户在列表视图下无法可靠打开「刷新目录 / 改分组 / 换源 / 移出书架」。 | 将长按逻辑抽成复用的 Hook/事件绑定函数，同时接入网格和列表卡片，或在列表卡片右侧增加「`⋯`」更多按钮。 |
| **P1** | L506, L586-L625 | **分裂式刷新按钮在「全部」分组下出现等价重复项**：当 `group === "全部"` 时，下拉菜单同时显示「更新分类（全部 · N 本）」和「更新全部（全部书籍 · N 本）」，点击效果完全一致；主按钮仅显示图标，新用户不易判断点击会更新当前分组还是全部。 | 当 `group === "全部"` 时隐藏或合并下拉项（直接单按钮更新全部）；其余分组下可微调文案/tooltip 明确作用范围。 |
| **P1** | L121, L1086 | **`newGroup` 输入状态跨弹层共享**：L121 的 `newGroup` 同时用于「管理分组」弹层和单书「加入分组」弹层，关闭时未清空，导致在另一个弹层里打开时会残留上次草稿。 | 关闭弹层时清空 `newGroup`，或拆分为两个独立的局部组件状态。 |
| **P1** | L1007, L1038 | **原生复选框混用 + 删除分组无二次确认**：「全部」分组的「在书架显示」开关使用了原生 `<input type="checkbox">`，与全站统一的 Radix `<Switch>` 风格不一致；删除自定义分组（L1038）点垃圾桶后立即执行无确认，误触成本高。 | 替换为 `<Switch>`；删除分组前接入 `ConfirmDialog`（或至少提供带书籍数量的确认提示）。 |
| **P2** | L237, L725 | **Hero 卡片固定占屏 + 吸顶分组栏无分隔线**：`hero` 固定取全书架首本在读书籍，切换到其他分组后仍占据顶部大面积区域；`groupBarRef` 吸顶后仅使用 `bg-[var(--ux-page)]`，无底边框/阴影，滚动时易与下方书封混在一起。 | 吸顶态增加 `border-b` 或柔和阴影；可考虑仅在「全部」分组或宽屏下展示大 Hero，或支持收起。 |

---

### 2. 搜索页（`src/pages/Search.tsx` & `src/store/search.ts`）

| 级别 | 位置 | 问题描述 | 改进建议 |
|---|---|---|---|
| **P1** | `Search.tsx:295`, `search.ts:45` | **修改搜索词立即清空结果并取消在途请求**：输入框 `onChange` 直接调用 `editSearch`，而 `editSearch` 会立刻 `cancelActiveRequest()` 并重置 `items`/`timings`。用户在查看多源搜索结果时，哪怕不小心退格一个字或想微调关键词，都会瞬间丢失已等待十几秒的全部结果。 | 将「输入中草稿 `keyword`」与「当前结果集 `lastQuery`」解耦，仅在重新点击搜索/回车时取消旧请求并覆盖结果。 |
| **P1** | `Search.tsx:148, 335, 512` | **联想浮层 `lookupOpen` 与「输入中」视图内容高度重复**：聚焦时弹出 `lookupOpen` 下拉浮层遮盖下方内容，失焦后又立刻渲染页面内几乎相同的「匹配的历史记录 + 书架中匹配」列表。点击空白或收起键盘时页面结构明显跳动。 | 统一为单一形态：桌面端保留下拉浮层即可，或移动端直接用流式列表展示实时匹配，避免两套重复视图来回切换。 |
| **P1** | `Search.tsx:165-190` | **加入书架双重反馈且多一步打断**：点击书签按钮后书已立即加入「未分组」并弹出 toast，紧接着又弹出「已加入书架」选分组 `Sheet`（标题与 toast 重复）。连续搜书加书时每次多一次关闭；且 `BookDetail` 预览模式（L291）刻意去掉了 toast，两处交互不一致。 | 要么统一去掉 `toast.success` 仅靠轻弹层/行内状态反馈，要么改成轻量的「已加入 · 点此分组」Snackbar/按钮动作，不强制弹全宽底部 Sheet。 |
| **P2** | `Search.tsx:695-715` | **已入架结果卡右上角直接放红色删除图标**：搜索结果里「已在书架」状态显示为 `Trash2` 按钮，紧贴整张卡片点击区（进详情），用户容易把操作理解错或误点。 | 右上角改为只读/切换感的「已在书架」图标（如 `Check` / `BookCheck`），删除操作放在详情页或弹出确认菜单里更稳妥。 |
| **P2** | `Search.tsx:471-496` | **历史管理态 `<button>` 内嵌 `<span role="button">`**：违反 HTML 交互元素嵌套规范（影响读屏与键盘焦点）；且管理模式下点击文字本身也会直接删除该条历史，无提示易误删。 | 将历史项容器改为 `<div>` 或 `<span>`，把删除按钮独立成 sibling `<button>`，避免嵌套按钮语义。 |

---

### 3. 书籍详情与搜索预览页（`src/pages/BookDetail.tsx`）

| 级别 | 位置 | 问题描述 | 改进建议 |
|---|---|---|---|
| **P1** | L634 | **书名主标题颜色层级倒置**：正式详情页 `h1` 书名使用了次要文字色 `text-[var(--ux-ink-2)]`，而下方的「刷新目录」「补齐缓存」「全部章节」按钮却使用了一级主色 `text-[var(--ux-ink)]`，主标题反而显得灰暗（预览模式 `h1` 使用的是正确的 `--ux-ink`）。 | 将 L634 的 `h1` 改为 `text-[var(--ux-ink)]`。 |
| **P1** | L82, L147, L813-L833 | **书签功能不完整且存在死代码**：详情页渲染了书签列表，但**整个页面没有任何添加/删除书签的按钮**——源码中 `toggleBookmark`（L147）和 `bookmark` 状态（L82）从未在 JSX 中被调用。换源保留的 `origin` 书签渲染为 `disabled` 按钮，用户既无法删除也不清楚来自哪个原书源。 | 补齐添加/删除书签入口（如右上角或书签卡内），为 `origin` 书签提供「移除」操作和来源说明；或清理不再使用的死状态。 |
| **P1** | L368-L545 vs L605-L990 | **预览模式与正式详情页布局/操作不统一**：预览模式在桌面与移动端均为左右卡片、有大号「目录」按钮、加入书架无 toast；正式详情页移动端居中布局、底部悬浮胶囊「听书 + 继续阅读」、默认倒序预览 `4` 章（而 `CatalogPreviewSheet` 在搜索预览下默认正序）。 | 统一核心头部信息区与操作反馈规则，或在 `CatalogPreviewSheet` 内显式提供正/倒序切换按钮。 |
| **P2** | L663 | **元信息标签行缺少 `flex-wrap`**：分类、字数、分组、换源 4 个元素排在单行 `flex items-center gap-1` 中且无换行，窄屏（360px）或分类/分组名偏长时会被严重压缩截断。 | 增加 `flex-wrap` 和 `gap-y-1.5`，保持各标签最小可读宽度。 |
| **P2** | L866 | **目录预览嵌套滚动**：展开更多后，`max-h-[520px] overflow-y-auto` 会嵌在主滚动容器内形成双层滚动，移动端上下滑动容易「卡在」内层滚动容器里。 | 既然已有「打开完整目录」的虚拟列表弹窗，内联预览区可适当限制条目（如最多 20 条）或去掉 `max-h` 改为随整页自然滚动。 |

---

### 4. 阅读器页（`src/pages/Reader.tsx` 及配套组件）

| 级别 | 位置 | 问题描述 | 改进建议 |
|---|---|---|---|
| **P0** | `Reader.tsx:3060` vs `1535-1540` | **键盘快捷键提示文案与实际行为矛盾**：排版面板底部写着「键盘 `← / →` **翻章** · `Esc` 返回阅读」，但实际 `keydown` 监听器绑定的是 `advancePage(-1/+1)`（**翻页**），且 `Esc` 只关闭已打开的弹层/抽屉，并不会退出阅读页返回详情。 | 将文案修正为「键盘 `← / →` 翻页 · `Esc` 关闭弹层」。 |
| **P0** | `Reader.tsx:1905` | **滚动模式页脚提示与实际手势不符**：在 `!paged`（滚动模式）末尾写着「点屏幕正中显示工具栏 · 点其他位置或**左滑**翻下一页」，滚动模式是纵向连续滚动而非左滑翻页，且未体现用户自定义的九宫格热区配置。 | 滚动模式文案改为「向上/向下滚动阅读 · 点击菜单热区呼出工具栏」。 |
| **P1** | `Reader.tsx:2744` | **`ReaderSettingsSheet` 固定半屏高、无遮罩、无恢复默认**：固定 `h-[min(50dvh,440px)]` 要容纳 7 个大分区，用户需要滚动很长才能看到「翻页动画」；无半透明背景遮罩（仅依赖底层 `handleTap` 关闭），且缺少「恢复默认排版」按钮。 | 提高上限至 `min(62dvh, 520px)` 或改为带 Tab（主题/文字/布局/翻页）的紧凑结构，增加轻遮罩和「恢复默认」入口。 |
| **P1** | `ReaderTools.tsx:207` | **选词自绘工具条未避让 Android 状态栏**：`top` 计算仅用 `margin = 10`，当用户选中第一行文字时，工具条向上弹出可能顶进 `--android-status-bar` 透明状态栏下方，与系统时间/图标重叠。 | 顶部安全边距改为 `Math.max(10, statusBarHeightCss() + 8)`（或从 CSS 变量读取）。 |
| **P1** | `Reader.tsx:1927` | **悬浮朗读控制条未考虑正文下边距**：隐藏工具栏时的悬浮朗读条固定在 `bottom-[max(26px,env(safe-area-inset-bottom))]`，当用户把 `pageMarginBottom` 调得很小时会压住最后一行正文或进度区。 | 朗读开启期间可为正文容器留出临时底边距，或允许拖拽/折叠为角标气泡。 |
| **P1** | `SourceSwitchSheet.tsx:27-57` | **换源搜索污染「搜索」页全局会话**：`SourceSwitchSheet` 直接复用 `useSearchSession`（`editSearch` / `searchAll`），用户在阅读页换源搜索后，切回主「搜索」Tab 会发现原有关键词和搜索结果被覆盖或清空。 | 为换源搜索拆出独立的 session/store 实例（或复用纯请求逻辑但隔离状态）。 |
| **P1** | `FontPickerDialog.tsx`、`ReaderDrawer`、`ReaderSettingsSheet`、`CatalogPreviewSheet`、`SourcePreviewSheet`、`Sheet` | **弹层体系碎片化**：项目里存在 6 套独立手写的弹层容器，`z-index`（`z-50` / `z-[70]` / `z-[76]` / `z-[78]` / `z-[100]`）、圆角、关闭按钮大小、安全区留白、动画与返回键拦截各不相同。 | 逐步收敛为统一的 `Sheet` / `Dialog` 原语（通过 `themeClass` / `height` 变体支持阅读器场景）。 |
| **P2** | `Reader.tsx:2464-2595` | **`TocDrawer` 未做虚拟滚动且缺快捷跳转**：长篇数千章时打开抽屉会一次挂载全部章节按钮（而 `CatalogPreviewSheet` / `SourcePreviewSheet` 已有虚拟列表），移动端首开易卡顿；且缺少「到顶/到底」快捷按钮。 | 复用 `CatalogPreviewSheet` 的虚拟列表实现并补充到顶/到底按钮。 |
| **P2** | `ReaderTools.tsx:14` | **默认九宫格点击热区不符合直觉**：除中心格为「菜单」外，其余 **8 格全部默认「下一页」**，没有「上一页」。首次阅读的用户点左侧想回看上一页，反而会向后翻页。 | 常见默认建议为：左侧 3 格（或左上/左中）设为「上一页」，中格「菜单」，右侧设为「下一页」。 |

---

### 5. 书源列表页（`src/pages/Sources.tsx`）

| 级别 | 位置 | 问题描述 | 改进建议 |
|---|---|---|---|
| **P1** | L98, L400-L418 | **默认仅展示「校验通过」且「全部」入口隐藏**：新用户打开书源页默认筛选 `status = 1`（校验通过），若名下书源尚未检测或全失败会显示空列表；「全部」状态没有显式按钮，需**再次点击当前已选中的标签**才能取消筛选（依赖移动端不存在的 hover `title`）。 | 增加显式的「全部」标签；或当没有任何校验通过的书源时自动回退到「全部」视图。 |
| **P1** | L482 | **停用书源卡片整卡 `opacity-60`**：右侧启用 `Switch` 开关跟着整卡一起变淡，降低了开关本身的可交互感与状态辨识度。 | 仅降低图标与标题区域的透明度，保持开关控件保持 `opacity-100` 清晰可点。 |
| **P1** | L241-L246, L380-L382 | **覆盖确认中断整批导入且无逐项明细**：「取消则本次全部不导入」粒度过粗；弹窗期间通过 `open={importOpen && !pending}` 临时隐藏导入弹层，上下文丢失，用户也看不到具体哪几条规则会覆盖哪些已有书源。 | 若后端支持，展示将要覆盖的书源名称清单，并允许「仅导入新增 / 全部覆盖 / 取消」。 |
| **P2** | L385-L390 | **筛选输入框缺少清空按钮**：与搜索页、目录弹窗不同，书源页筛选框既没有搜索图标也没有右侧 `×` 清空按钮。 | 补充前置搜索图标与非空时的清空 `×` 按钮。 |
| **P2** | L420-L438 | **「检测全部书源」视觉权重弱且易换行错位**：在 `flex-wrap` 行中使用纯文字按钮 + `ml-auto`，窄屏（`<360px`）下易被挤到第二行并贴靠不齐。 | 与上方筛选框或标题区右侧对齐，或改为带边框的紧凑胶囊按钮，避免和筛选 tab 挤在同一折行里。 |

---

### 6. 书源详情页（`src/pages/SourceDetail.tsx`）

| 级别 | 位置 | 问题描述 | 改进建议 |
|---|---|---|---|
| **P1** | L284, L949 | **批量更换书源默认可能选中「已停用」书源**：`openBatch` 默认 `setTargetSourceId(otherSources[0]?.id ?? "")`，没有优先过滤或排后已停用书源，也未阻止用户确认切换到停用源。 | 默认优先选中第一个 `enabled` 的书源；已停用书源置灰禁用或增加二次确认。 |
| **P1** | L535, L820 (`sheet.tsx:158`) | **校验按钮禁用无原因说明 + 书源改名限制 20 字**：全量检测进行中时（`!!total`）单源「校验」按钮静默禁用，用户不知为何不可点；改名复用的 `PromptSheet` 硬编码 `maxLength={20}`，长名称书源编辑时会丢失尾部字符。 | 禁用时显示轻量说明（如「全量检测中」）；给 `PromptSheet` 增加可选 `maxLength` 参数并在书源改名时放宽至 50~60 字。 |
| **P1** | L317-L360, L905-L925 | **批量更新目录弹层关闭即丢失进度 Tip**：`InlineTaskTip` 挂在 `Sheet` 内的按钮上（`placement="above"`），若用户按提示关掉弹层再回来，必须重新点开「该书源下的书籍 → 批量管理」弹层才能查看或停止任务。且未校验书源在「更新目录」tab 上没有提前提示/引导。 | 在「该书源下的书籍」外层行上直接展示当前正在进行的批量进度摘要与入口；未校验书源在 `toc` 模式给出引导提示。 |
| **P2** | L505-L515 | **脚本权限开关文案偏开发者术语且无确认**：出现 `QuickJS`、`匿名 HTTPS GET` 等术语，且打开「允许脚本补充请求」涉及网络请求授权，建议增加简明风险提示或确认。 | 改为面向普通用户的说明，保留技术细节在折叠区或提示中。 |

---

### 7. 设置页及 4 个子页（`src/pages/Settings.tsx`、`AppUpdate.tsx`、`MimoTts.tsx`、`ReadingRules.tsx`）

| 级别 | 位置 | 问题描述 | 改进建议 |
|---|---|---|---|
| **P1** | `Settings.tsx:917` | **未定义 CSS 变量 `--ux-bg`**：正文与缓存 →「书源运行模式」未选中按钮使用了 `bg-[var(--ux-bg)]`，`src/index.css` 中无此定义，导致未选中态背景透明、与卡片底色融为一体，对比度与按钮边界感缺失。 | 改为 `bg-[var(--ux-surface-2)]`。 |
| **P1** | `Settings.tsx:242-265` | **深色外观下「默认阅读纸色」仍可点击切换且显示选中勾**：阅读页在深色外观下已明确禁用三档纸色并半透明提示「自动跟随外观」，而设置主页仍允许自由点选并移动勾选态，用户容易误以为点选「护眼」就会立刻生效。 | 与阅读页保持一致：深色外观解析态下禁用并降低透明度，附上简短说明。 |
| **P1** | `Settings.tsx:1821-1998` | **备份与恢复页层级与按钮语义重叠**：① 低频的 `LegadoImport`（导入 Legado ZIP）放在页面最顶部，把高频「本地备份 / WebDAV」挤到下方；且「从本地读取 → 选择其他文件…」同样支持选 `.zip`，入口重复。② WebDAV 卡片同时存在「备份到云端」「从云端拉取」「立即与云端同步」三个按钮，普通用户难区分「拉取（覆盖恢复）」与「同步（自动合并）」。③ 「清理旧备份」按钮悬在卡片外的标题栏右上角，与卡片内的「保留天数」步进器视觉割裂，且默认为「永久」时点击才弹 toast 报错。 | 调整顺序为「WebDAV 同步 → 本地备份 → 迁移/导入 Legado」；明确区分文案（如「恢复历史备份」vs「立即增量同步」）；把「清理旧备份」收进保留天数所在卡片内，在「永久」态直接禁用并注明原因。 |
| **P1** | `Settings.tsx:538, 565, 662` | **朗读设置细节问题**：① `providerCards` 只列了 `["hojo40", "mimo", "system"]`，但 `providerLabel`、`Reader.tsx`、`SpeechStyle` 仍残留 `hojo80` 分支，状态不一致。② 点击「删除模型文件」（L662）直接删除数十 MB 离线模型，**无二次确认**。③ 阅读页 `VoicePicker` 与设置页 `TtsSection` 能力不对称（`VoicePicker` 无试听、无 MiMo/Hojo 风格调整）。 | 清理或明确 `hojo80` 支持状态；删除模型接入 `ConfirmDialog`；视需要把「试听」或风格入口补齐到 `VoicePicker`。 |
| **P2** | `Settings.tsx:1369` | **「按站点指定检测器」只可删不可增/改**：整块卡片只有「删除」操作，没有任何新增或编辑入口，空态也未说明规则从何处产生。 | 补充「添加站点规则」入口，或明确注明「该规则会在……时自动生成」。 |
| **P2** | `Settings.tsx:300-318, 325-344` | **`SettingsLinkRow` 混用纯字符 `"›"` 与图标 `ChevronRight`**：L300/307/314/318 在 `value` 字符串里硬拼接 `"›"` 字符，导致与右侧 Lucide `ChevronRight` 图标粗细和垂直居中不一致（L342 甚至因此从未渲染过）。 | 统一由 `ChevronRight` 负责箭头渲染，`value` 只传纯文本值。 |

---

## 五、死代码与可维护性清理建议（已执行）

以下零引用旧文件与冗余逻辑已在本次修复中清理：

1. **已删除的零引用旧对话框/组件**：
   - `src/components/AddDetectorDialog.tsx`
   - `src/components/GuardRuleDialog.tsx`
   - `src/components/ImportSourceDialog.tsx`
   - `src/components/TtsSetupDialog.tsx`
   - `src/components/ui/misc.tsx`
2. **已合并/清理的冗余代码**：
   - `src/pages/BookDetail.tsx`：移除未使用的 `bookmark` 状态与 `toggleBookmark` 死代码，并为书签列表补齐移除按钮。
   - `src/pages/Reader.tsx`：合并两个重复的 `window.addEventListener("keydown", ...)` 监听器。
3. **后续可选清理**：
   - `src/components/PageHeader.tsx` 中 `PageHeader` 和 `IconButton` 目前仅剩 `EmptyState` 在 `Reader.tsx` 使用。
   - `Settings.tsx` / `Reader.tsx` / `SpeechControls.tsx` 中残留的 `hojo80` 分支需确认是否保留。

---

## 六、修复进度总览

- **已完成**：
  - 全局：返回拦截全覆盖、`goBack` 统一判定、深色对比度 `text-[var(--ux-on-accent)]`、`AppShell` 滚动依赖修正、后台听书悬浮胶囊（圆形封面 + 进度环 + `×` + 不透明纸面底 + 避让底栏与侧栏）。
  - 书架：网格与列表统一长按手势、全部视图去掉重复刷新下拉项、分组 `newGroup` 独立清空、原生 checkbox 改 `<Switch>`、删除分组加 `ConfirmDialog`、吸顶分组栏补底边线。
  - 搜索与换源：草稿输入与结果集解耦（微调关键词不中断/不清空结果）、`SourceSwitchSheet` 使用独立搜索会话、加入书架去掉重复 toast、历史管理去嵌套按钮、已入架图标改 `BookmarkCheck`。
  - 书籍详情：`h1` 恢复 `--ux-ink`、元信息标签支持 `flex-wrap`、补齐书签移除按钮并清理死状态、去掉内联目录预览双层嵌套滚动。
  - 阅读器：修正 `← / →` 翻页与滚动模式文案、`ReaderSettingsSheet` 增高 + 轻遮罩 +「恢复默认排版」、`ReaderTools` 避让 Android 状态栏、九宫格默认左侧「上一页」、合并 `keydown` 监听。
  - 书源列表与详情：显式「全部」筛选（无通过源时自动回退全部）、筛选框补搜索图标与清空按钮、停用卡片保留开关满不透明度、批量换源优先选中启用源并禁用停用源、校验禁用态加提示、改名上限放宽至 60 字。
  - 设置与子页：修复 `--ux-bg` → `--ux-surface-2`、深色外观下禁用默认阅读纸色保持一致、统一 `SettingsLinkRow` 的 `ChevronRight`、备份页调整顺序为「WebDAV 同步 → 本地备份 → 导入 Legado」并明确「恢复历史备份 / 立即增量同步」语义、`清理旧备份` 归入保留天数行且永久态禁用、删除本地 TTS 模型补 `ConfirmDialog`。
  - 清理 5 个零引用旧组件文件，精简 `PageHeader.tsx`（仅保留仍在使用的 `EmptyState`）。
  - `TocDrawer` 改为虚拟列表并补齐「到顶 / 到底 / 定位」按钮。
  - `Settings.tsx` 站点守卫新增「添加站点规则」/ 点击编辑弹窗（复用现有 `api.setSiteGuardRule`），并展示检测器友好名称。
  - `SourceDetail.tsx` 外层「该书源下的书籍」行直接显示批量更新目录实时进度（`done/total`）。
- **按决定保持现状 / 涉及后端兼容暂留**：
  - 后台队列双轨反馈机制（用户明确保持现状）。
  - `ToastViewport` 仅避让 `/preview`（与既有单测保持一致）。
  - `hojo80` 分支保留（后端 `src-tauri/src/tts/hojo80.rs` 仍支持，用于兼容已有设置数据）。
  - `Sources.tsx` 逐项覆盖确认（需后端 `import_legado_source` 接口先返回完整冲突列表及逐项参数）。
