# 17 - P12：待发截图应用内 Canvas 轻标注弹窗施工图（候选草案）

> 目标版本：`v0.2.0` | 目标周期：按需连续自动推进（3 个垂直切片 `P12.1`–`P12.3`，单阶段 10–15 分钟内自证闭环；前置 `P12.PLAN [PLAN] [CHECKPOINT]`，中途 `P12.2` 与收口 `P12.3` 设 `[CHECKPOINT]`） | 当前状态：**已签认（G-P12-01 ~ G-P12-03 全部按选项 A 批准，解锁 P12.1–P12.2 编码）**
> **2026-12-19 监控台签认**：受用户授权，G-P12-01 ~ G-P12-03 全部批准按选项 A（推荐）执行，解锁 P12.1–P12.2（纯前端零新依赖、不改 PatchbayCore/DiffService/LocalGatewayServer/Database）。
> 前置契约：[../architecture.md](../architecture.md) · 需求来源：[../roadmap/04-远期扩展Backlog.md](../roadmap/04-远期扩展Backlog.md) · 返回索引：[../Roadmap.md](../Roadmap.md)

---

## 一、P12 交付目标、现状核查与系统边界

### 1.1 核心痛点与能力范围

用户将报错截图、UI 异常或含敏感信息的终端截屏粘贴/拖入 Patchbay 输入框后，常需快速圈出重点区域、编号步骤、补充简短文字说明或给 Token/路径/账号区域打马赛克再发给 Agent。目前 Patchbay 仅支持在 `ComposerAttachmentBar` 中缩略图预览与 `ComposerAttachmentLightbox` 大图查看，缺少应用内轻量标注闭环，用户不得不切出到外部截图软件重新编辑、复制、删旧重贴。

- **In Scope（P12 必交付）**：
  1. **纯前端零依赖 Canvas 2D 矢量标注引擎**：完整矢量命令栈，支持 **箭头（Arrow）**、**矩形框（Rect）**、**自由画笔（Pen）**、**编号圆点（Numbered Callout）**、**文字标注（Text）** 与 **马赛克打码（Mosaic/Blur）** 六类工具；支持完整 **Undo / Redo 栈**、**清空全部（可撤销）** 与 **颜色 / 线宽切换**。
  2. **高 DPI 坐标映射与原图分辨率零失真导出**：精确处理 Windows `devicePixelRatio`（100% / 125% / 150% / 200%+）与弹窗视口缩放/平移；导出时在原图 `naturalWidth × naturalHeight` 离屏 Canvas 1:1 重放矢量命令并输出 PNG（零分辨率衰减），复现既有 `transport.stageImageAttachment` 写入全新临时附件文件，**绝不覆盖磁盘原文件**，并支持一键 **「还原原图」**。
  3. **安全、防 OOM 与资源生命周期护栏**：单图分辨率与像素上限防 OOM（单边 `<= 8192` 且总像素 `<= 8192 × 8192 = 67,108,864`）、导出字节上限对齐通道限制（本地 `20 MB` / 远端 `10 MB`）、关闭/取消/卸载彻底释放 `ObjectURL` 与离屏 Canvas 位图内存、键盘快捷键（`Ctrl+Z` / `Ctrl+Y` / `Esc` / `Enter` / 工具热键）与 IME 合成态严格隔离，绝不穿透到底层 `ChatPane`、`PromptComposer` 或 Lightbox。
  4. **零后端 / 零 DB / 零新依赖 / 零主仓冲突**：不引入任何第三方图形/标注 npm 包，不修改 SQLite Schema、IPC/WS 协议或主进程核心服务，复用现有会话附件暂存与校验管线。
- **Non-Goals（明确不做 / 延后）**：
  1. 不做重型图片编辑器（不做多图层面板、滤镜调色、自由裁剪旋转、矢量选中后任意形变控制点或魔棒抠图）。
  2. 不对已发送的历史聊天消息图片（`ChatImageLightbox`）做就地改写（历史消息保持不可变，仅针对 Composer 中**待发送**截图附件提供标注与还原）。
  3. 不持久化矢量标注工程文件到 SQLite 或业务仓库，不修改 `StagedAttachment` 共享持久化契约与 `protocol/v1` 网关契约。
  4. 不触碰移动端 `MobileChatTab`（P12 聚焦桌面端 Composer 待发截图工作流；移动端浏览器触控标注留待后续按需评估）。

### 1.2 真实源码现状基线（2026-12-19 于 `patchbay-runner` `a352f92` 核实）

| 模块 / 文件 | 实测行数（`split('\n').length`） | 门禁上限与关键事实 | P12 接入策略 |
|---|---|---|---|
| `src/renderer/components/ChatPane.tsx` | **`1,650`**（原始 Hooks：`38`） | `tests/g3-chat-pane-hooks.test.ts` 硬门禁：**`<= 1,650` 行、`<= 40` 个原始 Hook**（当前余量 `0` 行！） | **严禁膨胀！**仅在 `<PromptComposer>` 透传 `onReplaceAttachment` 回调并同步将 `L1514-L1516` 的 3 行 `onBtwSubmit` 匿名箭头折叠为单行 `onBtwSubmit={msgActions.handleBtwSubmit}`，实现 **净变化 `-1` 行（`1,650 → 1,649`），Hooks 保持 `38`** |
| `src/renderer/components/PromptComposer.tsx` | **`975`** | `tests/g3-prompt-composer-split.test.ts` 硬门禁：**`<= 1,000` 行**（余量 `25` 行） | 仅薄透传附件替换/还原 props 至 `ComposerAttachmentBar` 与 `useComposerAttachmentLightbox`（增量 `<= 8` 行，确保 **`<= 985` 行**） |
| `src/renderer/components/composer/ComposerAttachmentBar.tsx` | **`509`** | 已拥有 `useComposerAttachmentLightbox`、`ComposerAttachmentBar` 与 `ComposerAttachmentLightbox` | 新增悬浮「标注」/「还原原图」微入口与 `React.lazy(() => import('../annotator/ImageAnnotatorModal'))` 条件挂载 |
| `src/renderer/hooks/useSessionComposer.ts` | **`497`** | 管理 `attachmentState`（`filesBySession`、`previewUrls`）、`stageImageFiles`、`removeAttachment`、`replaceAttachments` | 扩展单附件原地替换（`replaceStagedAttachment`）、原图与矢量命令内存映射（`annotatedOriginById`）与一键还原（`restoreOriginalAttachment`），随删除/发送/会话清空同步回收 |
| `src/renderer/components/chat/useChatMessageActions.ts` | **`2,922`** | 实例化 `useSessionComposer` 并暴露动作给 `ChatPane.tsx` | 透出 `handleReplaceAttachment`、`handleRestoreOriginalAttachment` 与 `annotatedOriginalIds` |
| `src/core/files/FileTreeService.ts:L1590-L1626` | **`1,654`** | 既有 `stageImageAttachment` 自动在 `%APPDATA%\patchbay\sessions\<id>\tmp\` 用 `{ flag: 'wx' }` 写唯一新文件，**天然不覆盖原文件且不触碰业务仓** | **零改动直接复用！**（经既有 `transport.stageImageAttachment` 调用） |
| `src/core/services/TurnExecutionService.ts:L650-L685` | **`2,256`** | `validateSessionAttachments` 校验 `absPath` 位于 `sessionTmpDir(sessionId)` 且文件存在 | **零改动自动兼容！** |
| `src/core/gateway/RemotePolicyGuard.ts:L634-L668` | **`866`** | 既有 `stageImageAttachment` 远端放行校验，单张 base64 解码上限 **`10 MB`** | **零改动自动兼容！**（前端导出器在远端模式下按 `10 MB` 限额校验） |
| `src/renderer/components/ModalShell.tsx` + `src/renderer/utils/modalEscapeStack.ts` + `modalOverlay.ts` | `216` / `110` / `45` | 提供 Portal、`aria-modal="true"`、焦点陷阱与 LIFO `Escape` 栈；`hasBlockingModalOpen()` 自动阻断全局与 `ChatPane` 快捷键 | **零改动直接复用！**标注弹窗使用 `ModalShell`（`zIndexVar="confirm"` 或顶层 `modal` 压在 Lightbox 之上） |

### 1.3 零冲突与硬红线清单

P12 全程**严禁修改**以下文件与目录（并在 `P12.3` 纳入自动化验证）：
- `src/core/services/PatchbayCore.ts`（零改动）
- `src/core/diff/DiffService.ts`（零改动）
- `src/core/gateway/LocalGatewayServer.ts`（零改动）
- `src/core/db/Database.ts`（零改动）
- `src/shared/transport.ts`、`src/shared/types.ts`、`protocol/v1/*`（零改动，不改变 `StagedAttachment` 与任何 IPC/WS 契约）
- `package.json`（零新依赖）
- `src/core/adapters/codex/generated/`（严禁手改）
- 用户业务仓库磁盘目录（所有临时附件文件仅由既有 `stageImageAttachment` 落盘至 `%APPDATA%\patchbay\sessions\<session-id>\tmp\`，严守不变量 #1）

---

## 二、待拍板关键决策清单（`G-P12-01 ~ G-P12-03`）

> 以下 3 项产品交互与导出策略决策须在启动 `P12.1` 编码前由监控台/用户拍板。**未特别指定时按推荐选项（A）执行。**

| 编号 | 决策主题 | 选项 A（推荐） | 选项 B | 影响切片与权衡依据 |
|---|---|---|---|---|
| **`G-P12-01`** | **已标注图片的二次编辑模式（无损矢量重编 vs 位图压平叠加）** | **(推荐) 内存保留原图引用 + 矢量命令栈**：会话草稿期内在 `useSessionComposer` 内存 `Map` 中保留 `{ original, originalPreviewUrl, ops }`；再次点击「标注」时在**原图**上恢复全部矢量命令，可继续撤销/清空或一键「还原原图」；发送/移除/清会话时自动回收 | 仅保留原图引用用于「还原原图」，保存后丢弃矢量命令栈；再次点击「标注」时在已导出的 PNG 上位图叠加新标注（不可撤销上次标注） | `P12.2`；矢量命令数组仅几十个坐标对象（数 KB），原图已在预览缓存中，选项 A 几乎零额外内存开销，却支持反复微调且绝不二次压缩画质 |
| **`G-P12-02`** | **高分辨率原图导出格式与超体积降级策略** | **(推荐) 原图分辨率 PNG 优先 + 超限自适应 JPEG 兜底**：默认导出原图分辨率无损 `image/png`（文件名为 `<stem>-annotated.png`）；若超出通道体积上限（本地 `20 MB` / 远端 `10 MB`），自动降级 `image/jpeg`（质量 `0.92` → `0.82`）并 Toast 提示；仍超限则友好报错拦截 | 严格仅导出 `image/png`，一旦导出体积超过 `20 MB`（本地）/ `10 MB`（远端）直接报错阻断保存 | `P12.1` / `P12.2`；4K/5K 桌面高分屏无损 PNG 可能偶发超过远端 `10 MB` 或本地 `20 MB` 限制，选项 A 兼顾常规场景像素无损与极端大图可用性 |
| **`G-P12-03`** | **标注入口与马赛克打码交互形态** | **(推荐) 双入口直达 + 矩形框选马赛克**：待发缩略图卡片悬浮提供「标注」微按钮（已标注项带微标与「还原原图」按钮），同时 Lightbox 顶栏提供「标注」与「还原原图」按钮；马赛克采用**矩形框选区域打码**（拖拽精确覆盖敏感行/Token/账号块） | 仅在打开 Lightbox 大图后的顶栏提供「标注」入口（缩略图卡片不增加按钮），马赛克采用自由画笔涂抹区域打码 | `P12.1` / `P12.2`；粘贴截图后用户高频诉求是“快速圈出重点或打码敏感字段并发送”，缩略图悬浮直达省去中转步骤；矩形框选打码边缘整齐、渲染确定且无逐帧重算卡顿 |

---

## 三、纯前端零依赖 Canvas 2D 矢量标注架构设计

### 3.1 目录与模块化拆分（彻底隔离 `ChatPane.tsx` 与 `PromptComposer.tsx`）

```text
src/renderer/utils/imageAnnotation/           # 纯 TS 算法与 Canvas 2D 渲染核心（零 React，Node Vitest 可全覆盖）
  ├── annotationTypes.ts                      # 工具类型、矢量命令联合类型、色板/线宽预设、视口与 OOM 常量
  ├── annotationGeometry.ts                   # 高 DPI / 缩放双向坐标映射、OOM 校验、笔迹抽稀、箭头与编号计算
  ├── annotationHistory.ts                    # 不可变 Undo/Redo 命令栈（上限 100 步）、清空与脏状态判定
  └── annotationCanvasRenderer.ts             # Canvas 2D 矢量重放（含确定性马赛克）、1:1 原图导出与资源释放

src/renderer/components/annotator/            # 独立懒加载 UI 模块（React.lazy 按需分包，不污染首屏 chunk）
  ├── useImageAnnotator.ts                    # 绘制指针状态机、文字 IME 浮层状态、快捷键隔离、ObjectURL 清理
  ├── AnnotatorToolbar.tsx                    # 工具/色板/线宽/缩放/Undo/Redo/清空/还原原图/保存工具栏
  ├── AnnotatorTextOverlay.tsx                # 精准锚定画布坐标的浮动文字输入框（IME 安全、防穿透）
  └── ImageAnnotatorModal.tsx                 # 基于 ModalShell 的独立标注弹窗壳与高 DPI Canvas 舞台

src/renderer/styles/04b-image-annotator.css   # 独立标注弹窗样式（仅随 ImageAnnotatorModal 懒加载）
```

### 3.2 矢量命令栈模型（`annotationTypes.ts` & `annotationHistory.ts`）

所有几何坐标统一以**原图像素坐标系**（`[0, naturalWidth] × [0, naturalHeight]`）存储，线宽与字号按**原图基准缩放因子**（`imageScale = Math.max(1, Math.min(naturalWidth, naturalHeight) / 900)`）计算并随命令固化，确保 400px 局部截图与 3840×2160 4K 截屏拥有一致的视觉粗细与可读性：

```ts
export type AnnotationTool = 'arrow' | 'rect' | 'pen' | 'number' | 'text' | 'mosaic'
export type AnnotationStrokePreset = 'sm' | 'md' | 'lg' // 对应基准线宽 3 / 5 / 8 px × imageScale

export interface ImagePoint {
  x: number // 原图像素 X，钳位在 [0, naturalWidth]
  y: number // 原图像素 Y，钳位在 [0, naturalHeight]
}

export type AnnotationOp =
  | { id: string; tool: 'arrow'; color: string; strokeWidth: number; start: ImagePoint; end: ImagePoint }
  | { id: string; tool: 'rect'; color: string; strokeWidth: number; x: number; y: number; width: number; height: number }
  | { id: string; tool: 'pen'; color: string; strokeWidth: number; points: readonly ImagePoint[] }
  | { id: string; tool: 'number'; color: string; index: number; center: ImagePoint; radius: number }
  | { id: string; tool: 'text'; color: string; position: ImagePoint; fontSize: number; text: string }
  | { id: string; tool: 'mosaic'; x: number; y: number; width: number; height: number; blockSize: number }
```

- **高对比度 6 色板**：红 `#ef4444`（默认）、琥珀 `#f59e0b`、翠绿 `#22c55e`、天蓝 `#38bdf8`、紫 `#a855f7`、纯白 `#ffffff`（配合暗色描边阴影）。
- **编号圆点自增规则**：`nextCalloutNumber(ops)` 始终取当前 `ops` 中 `tool === 'number'` 的最大 `index + 1`（无则从 `1` 开始），Undo 撤销编号 3 后下一次点击仍生成 `3`，清空后归 `1`。
- **自由画笔抽稀**：绘制中按屏幕距离阈值（`>= 1.5px / zoom`）过滤抖动点，单条笔迹点数上限 `4,000` 点防极端长拖拽卡顿，渲染使用二次贝塞尔中点平滑连接。
- **不可变历史栈（`annotationHistory.ts`）**：
  - `MAX_ANNOTATION_HISTORY = 100`；支持 `pushOp`、`undo`、`redo`、`clearAll`（作为一条可 Undo 状态压栈）、`resetToOps`、`hasUnsavedChanges`（对比初始快照 `initialOps` 与当前 `present`）。

### 3.3 高 DPI 视口渲染与坐标映射（`annotationGeometry.ts`）

1. **视口变换结构**：
   - `fitScale = Math.min(stageWidth / naturalWidth, stageHeight / naturalHeight, 1)`（小图默认 `100%` 不模糊放大，大图自适应完整显示）；
   - 用户可在 `0.25x`–`4.0x` 间缩放（`Fit` / `100%` / `Ctrl+滚轮` / `+` `-` 按钮），缩放大于视口时允许滚动或按住 `Space` 拖拽平移。
   - CSS 显示尺寸 `displayWidth = Math.round(naturalWidth * effectiveScale)`、`displayHeight = Math.round(naturalHeight * effectiveScale)`；
   - Backing Store 物理像素尺寸 `backingWidth = Math.round(displayWidth * clampedDpr)`、`backingHeight = Math.round(displayHeight * clampedDpr)`，其中 `clampedDpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3)`，同时强制单边 backing pixel 不超过 `MAX_VIEWPORT_CANVAS_SIDE = 8192`（超高缩放时自动限制 backing DPR 而保持清晰映射）。
2. **精确双向映射（纯函数可单测）**：
   - **指针 → 原图像素**：
     `x = clamp(((clientX - rect.left) / rect.width) * naturalWidth, 0, naturalWidth)`
     `y = clamp(((clientY - rect.top) / rect.height) * naturalHeight, 0, naturalHeight)`
     （直接用 `canvas.getBoundingClientRect()` 实际 CSS 宽高归一化，天然免疫 Windows 125%/150% 非整数缩放舍入漂移与滚动偏移！）
   - **原图像素 → 浮层 CSS 定位（供 `AnnotatorTextOverlay` 使用）**：
     `cssX = (point.x / naturalWidth) * displayWidth`，`cssY = (point.y / naturalHeight) * displayHeight`，同步按 `fontSize * effectiveScale` 缩放编辑框字体，做到“所见即所绘”。

### 3.4 马赛克打码与原图 1:1 导出管线（`annotationCanvasRenderer.ts`）

1. **确定性零依赖像素块马赛克**：
   - 将目标区域 `(x, y, width, height)` 按 `blockSize`（默认随 `strokePreset` 对应 `10 / 16 / 24 px × imageScale`，最小 `8px`）划分为网格，从**干净原图离屏缓冲**采样每个网格区域像素（`getImageData` 区域均值或双线性降采样再关闭 `imageSmoothingEnabled = false` 放大回贴），保证：
     - 同一区域多次渲染结果 100% 确定且无边框黑边；
     - 叠在其他矢量标注下方或按命令时间序重放，Undo 撤销马赛克立即还原干净原图；
     - 在预览态与原图 1:1 导出态表现完全一致。
2. **文字标注高可读性绘制**：
   - 支持多行换行（`\n`）与长行按剩余画布宽度自动折行；绘制时先描半透明深/浅对比描边（或柔和圆角底衬 `rgba(15, 17, 23, 0.72)`，浅色文字配深底、深色文字配浅底），确保无论截图背景是亮色网页还是暗色 IDE 均清晰锐利。
3. **1:1 原图分辨率导出与内存释放**：
   - 创建临时离屏 Canvas（`width = naturalWidth`, `height = naturalHeight`），绘制原图并按序重放 `ops`；
   - 通过 `canvas.toBlob`（或 `toDataURL` 兼容回退）编码为 `image/png`；按 `G-P12-02` 选项 A 校验字节上限（本地 `20 MB` / 远端 `10 MB`），超限时尝试 `image/jpeg`（`0.92` → `0.82`）；
   - 生成 DataURL 后立即置零离屏 Canvas（`exportCanvas.width = 0; exportCanvas.height = 0`）并调用现有 `transport.stageImageAttachment({ sessionId, fileName: buildAnnotatedFileName(original.fileName, outputExt), mimeType: outputMime, base64Data })`，写全新临时文件而不动磁盘原图。

---

## 四、安全、防 OOM、资源释放与快捷键隔离契约

| 防线维度 | 硬约束与实现细节 |
|---|---|
| **防 OOM 尺寸/像素上限** | 加载原图后立即校验 `naturalWidth > 0 && naturalHeight > 0`、`Math.max(naturalWidth, naturalHeight) <= 8192` 且 `naturalWidth * naturalHeight <= 67_108_864`（`8192 × 8192`）；超限或损坏图拒绝进入 Canvas 绘制，给出清晰中文 Toast 并安全关闭弹窗 |
| **格式与跨域污点守卫** | SVG（`image/svg+xml`）与非光栅附件不显示「标注」入口；动画 GIF 打开时顶部显示轻提示“GIF 标注后将导出为静态 PNG，原文件可一键还原”；捕获 `SecurityError`（Canvas tainted）给出降级提示 |
| **ObjectURL 与 Canvas 零泄漏** | 独立 `createManagedObjectUrlRegistry()`（或 `Set<string>` ref）：任何由 Blob 派生的 `blob:` URL 在弹窗关闭、取消、替换图片或组件卸载的 `useEffect` cleanup 中 100% `URL.revokeObjectURL()`；离屏 Canvas 导出结束即 `width = 0; height = 0`；附件被删除、发送完成或切换清除时同步从 `annotatedOriginById` 删除对应条目，防止历史原图 DataURL 常驻内存 |
| **键盘快捷键零穿透** | 1. 弹窗基于 `ModalShell` 渲染，自动加入 `modalEscapeStack` 并使 `hasBlockingModalOpen()` 返回 `true`，天然屏蔽 `ChatPane`（`Ctrl+F` 等）与 `App` 全局快捷键；<br>2. 弹窗内部注册局部 `keydown` 处理并执行 `e.stopPropagation()`：`Ctrl+Z`（Undo）、`Ctrl+Y` / `Ctrl+Shift+Z`（Redo）、`1`–`6`（工具切换，仅非文字输入态）；<br>3. `Esc` 严格分层：(a) 文字编辑框打开时仅取消/收起当前文字输入（不关弹窗）；(b) 正在拖拽绘制时仅取消当前未落笔图形；(c) 存在未保存修改时弹轻量丢弃确认；(d) 无未保存修改时通过 `ModalShell` LIFO 栈仅关闭标注弹窗，**绝不连带关闭下层 Lightbox**；<br>4. `Enter` 隔离：文字编辑框聚焦且非 IME 合成态（`!isComposing && keyCode !== 229`）时 `Enter` 提交当前文字、`Shift+Enter` 换行；非文字编辑态下 `Ctrl+Enter`（以及焦点在画布舞台时的 `Enter`）触发保存并应用，且 `e.preventDefault(); e.stopPropagation()` 绝不穿透至 `PromptComposer` 触发消息发送 |
| **并发与防重入** | 「完成保存」期间置 `saving = true` 并传 `busy={saving}` 给 `ModalShell`（锁定遮罩点击与 `Esc` 误关）；保存中若会话切换或组件卸载，用 `mountedRef` + `requestSeq` 丢弃过期回调，避免串写到错误会话 |

---

## 五、3 个垂直切片详细施工清单（`P12.1`–`P12.3`）

### P12.1 纯前端零依赖 Canvas 2D 矢量标注引擎、高 DPI 坐标映射与命令栈核心

- **目标文件**：
  - `src/renderer/utils/imageAnnotation/annotationTypes.ts`（新增）
  - `src/renderer/utils/imageAnnotation/annotationGeometry.ts`（新增）
  - `src/renderer/utils/imageAnnotation/annotationHistory.ts`（新增）
  - `src/renderer/utils/imageAnnotation/annotationCanvasRenderer.ts`（新增）
- **具体任务**：
  1. 定义 6 类矢量命令类型、6 色高对比度预设、3 档线宽预设与防 OOM 常量（`MAX_ANNOTATE_DIMENSION = 8192`、`MAX_ANNOTATE_PIXELS = 67_108_864`、`MAX_ANNOTATION_HISTORY = 100`）。
  2. 实现 `annotationGeometry.ts`：高 DPI `clampedDpr` 与视口自适应缩放计算、`clientPointToImagePoint` / `imagePointToCssPoint` 精确双向映射（含钳位与非整数 Windows DPI 缩放支持）、单图分辨率/像素防 OOM 校验 `validateAnnotatableImageDimensions`、自由画笔点抽稀与上限截断、箭头翼点三角几何、矩形规范化（含 `Shift` 等比正方形）与编号圆点自增计算 `getNextCalloutNumber`、已标注文件名生成器 `buildAnnotatedFileName`。
  3. 实现 `annotationHistory.ts`：不可变 Undo/Redo 历史栈（`createAnnotationHistory`、`pushAnnotationOp`、`undoAnnotation`、`redoAnnotation`、`clearAnnotations`、`isAnnotationDirty`），支持容量截断与重复清空幂等。
  4. 实现 `annotationCanvasRenderer.ts`：纯 Canvas 2D 矢量重放（箭头、矩形、平滑自由画笔、带高对比度编号圆点、带对比衬底多行文字、确定性网格采样马赛克）、1:1 原图分辨率离屏导出函数 `exportAnnotatedImage`（支持 PNG 优先 + 超通道上限自适应 JPEG 降级）、以及 `releaseCanvasBitmap` / `ManagedObjectUrlPool` 资源释放工具。
- **定向单测**：`tests/p12-annotation-engine.test.ts`（纯算法与模拟 Canvas2D 上下文单测：坐标双向映射在 DPR 1/1.25/1.5/2/3 与不同缩放比下的精度误差 `< 1e-6`、OOM 边界 `8192×8192` 通过与 `8193×100`/`10000×10000`/`0×0` 拦截、画笔抽稀与 4000 点上限、编号自增与撤销回退、Undo/Redo/Clear/100 步截断、6 类工具 Canvas 2D 绘制调用序列与马赛克块均值确定性、PNG 超限降级 JPEG 与体积超限拒收、`ManagedObjectUrlPool` 释放计数）。
- **验收**：`npm run typecheck && npm run test:run -- tests/p12-annotation-engine.test.ts`

---

### P12.2 `[CHECKPOINT]` 独立懒加载标注弹窗、工具栏、键盘隔离与无损替换/一键还原接线

- **目标文件**：
  - `src/renderer/components/annotator/useImageAnnotator.ts`（新增）
  - `src/renderer/components/annotator/AnnotatorToolbar.tsx`（新增）
  - `src/renderer/components/annotator/AnnotatorTextOverlay.tsx`（新增）
  - `src/renderer/components/annotator/ImageAnnotatorModal.tsx`（新增）
  - `src/renderer/styles/04b-image-annotator.css`（新增）
  - `src/renderer/utils/composerHelpers.ts`（新增纯辅助函数：单附件原地替换与原图映射清理）
  - `src/renderer/hooks/useSessionComposer.ts`（新增 `replaceStagedAttachment`、`restoreOriginalAttachment`、`annotatedOriginById` 状态管理与回收）
  - `src/renderer/components/chat/useChatMessageActions.ts`（透出 `handleReplaceAttachment`、`handleRestoreOriginalAttachment`、`annotatedOrigins`）
  - `src/renderer/components/composer/ComposerAttachmentBar.tsx`（缩略图悬浮「标注」/「还原原图」按钮、已标注微标、Lightbox 顶栏「标注」/「还原原图」按钮、`React.lazy` 挂载 `ImageAnnotatorModal`）
  - `src/renderer/components/PromptComposer.tsx`（薄透传 props，增量 `<= 8` 行，严守 `<= 1,000` 行）
  - `src/renderer/components/ChatPane.tsx`（透传 1 个回调 + 折叠 `onBtwSubmit` 3 行→1 行，净增 `<= 0` 行，严守 `<= 1,650` 行与 `<= 40` hooks）
- **具体任务**：
  1. 实现 `useImageAnnotator.ts`：完整 Pointer Events 绘制状态机（`setPointerCapture` 防拖出画布丢释放事件）、`Shift` 等比矩形/`Space` 拖动画布平移、文字工具点击定位与 IME 安全提交、分层 `Esc`/`Enter`/`Ctrl+Z`/`Ctrl+Y`/`1–6` 键盘隔离、原图 OOM 校验与 `ManagedObjectUrlPool` 关闭/卸载释放。
  2. 实现 `AnnotatorToolbar.tsx`、`AnnotatorTextOverlay.tsx` 与 `ImageAnnotatorModal.tsx`：基于 `ModalShell` 独立呈现，支持色板/线宽/缩放/Undo/Redo/清空/还原原图/保存应用、未保存变更关闭确认、导出期 `busy` 保护；GIF 附件顶部轻提示。
  3. 接线无损附件替换与一键「还原原图」：保存时调用既有 `transport.stageImageAttachment` 落盘全新临时文件，通过 `replaceStagedAttachment` 原地替换列表槽位并记录 `{ original, originalPreviewUrl, ops }`；点击「还原原图」瞬间切回原始 `StagedAttachment` 与原预览图，不覆盖原文件且不额外触发 IPC；附件移除/提交/清空时自动清理对应映射项。
  4. 按 §1.2 行数保护策略接入 `ComposerAttachmentBar`、`PromptComposer` 与 `ChatPane`（`React.lazy` + `Suspense` 条件挂载，不增加首屏 chunk 体积），确认 `ChatPane.tsx <= 1,650` 行（hooks `<= 40`）且 `PromptComposer.tsx <= 1,000` 行。
- **定向单测**：`tests/p12-annotator-ui-and-composer.test.ts`（覆盖 `replaceStagedAttachment` 原地保序替换与一键 `restoreOriginalAttachment` 还原、二次标注读取原图与矢量快照、删除/发送/切会话自动清理 `annotatedOriginById`、`AnnotatorToolbar`/`ImageAnnotatorModal` 静态渲染与快捷键隔离逻辑、`React.lazy` 懒挂载与零 `dangerouslySetInnerHTML`/`key={index}`/无 selector store 订阅、以及 `ChatPane.tsx` 与 `PromptComposer.tsx` 行数门禁回归）。
- **验收**：`npm run typecheck && npm run test:run -- tests/p12-annotator-ui-and-composer.test.ts tests/p12-annotation-engine.test.ts tests/g3-chat-pane-hooks.test.ts tests/g3-prompt-composer-split.test.ts tests/chat-attachments-paste-and-lists.test.ts && npm run build`

---

### P12.3 `[CHECKPOINT]` 边界硬化、快捷键/内存防泄漏回归与 P12 全量收口

- **目标文件**：
  - `tests/p12-annotator-hardening-and-closure.test.ts`（新增）
  - `AGENTS.md`（路由表补 `17-P12` 入口与最新交接指针）
  - `docs/roadmap/02-人工实机核验清单.md`（登记 `M-P12.1`，不进入自动队列）
  - `docs/handoff/P12.3-canvas-annotation-closure.md`（新增）
- **具体任务**：
  1. 补充端到端边界与防回归测试 `tests/p12-annotator-hardening-and-closure.test.ts`：
     - 完整验证高频连画/连续 Undo-Redo-Clear/多张待发截图独立原图还原互不串扰；
     - 验证超 `8192×8192` OOM 拒收、远端 `10 MB` vs 本地 `20 MB` 导出体积策略、关闭/取消/卸载 100% 释放 ObjectURL；
     - 验证键盘分层隔离（文字输入 IME 合成态 `Enter`/`Esc`、非输入态 `Ctrl+Z`/`Ctrl+Y`/`Ctrl+Enter`/`Esc` 均不穿透至 `ChatPane` / `PromptComposer` / Lightbox）；
     - 静态架构与零冲突守卫：校验 `ChatPane.tsx <= 1,650`（hooks `<= 40`）、`PromptComposer.tsx <= 1,000`、`PatchbayCore.ts < 1,800`，且 `PatchbayCore.ts` / `DiffService.ts` / `LocalGatewayServer.ts` / `Database.ts` / `package.json` / `src/shared/transport.ts` 零业务改动、`ImageAnnotatorModal` 产物独立分包。
  2. 执行 `npm run lint` 确保新增所有 TS/TSX 零 ESLint 报错（`react-hooks`、`no-floating-promises` 等全绿）。
  3. 在 `docs/roadmap/02-人工实机核验清单.md` 登记 `M-P12.1`，更新 `AGENTS.md` 与 `docs/Roadmap.md`，产出 `docs/handoff/P12.3-canvas-annotation-closure.md` 并停机于 `[CHECKPOINT]`。
- **验收**：`npm run typecheck && npm run lint && npm run test:run && npm run build`

---

## 六、人工实机核验预登记（不进入自动队列）

- **`M-P12.1`**（`P12.3` 收口后由人工在 Windows 实机抽检，不写入 `- [ ] **ID**` 自动行）：
  1. 在 Windows `125%` / `150%` 缩放屏下将截图粘贴入 Composer，分别从缩略图悬浮按钮与 Lightbox 顶栏打开标注弹窗，依次绘制箭头、矩形框、自由画笔、编号圆点（1→2→3）、中文输入法文字标注与马赛克打码，核验鼠标落点无偏移、字迹清晰；
  2. 验证 `Ctrl+Z` / `Ctrl+Y` 撤销重做、文字输入中按 `Esc` 不关闭弹窗、非输入态按 `Esc` 不连带关闭 Lightbox 且不触发主聊天框快捷键；
  3. 点击保存后核对发送给 `agy` / `codex` 的图片保持原图分辨率清晰锐利，确认原文件未被覆盖，点击「还原原图」可秒级切回未标注原图；再次点击「标注」可基于原图继续编辑或撤销前次标注。

---

> **2026-12-19 监控台签认**：受用户授权，G-P12-01 ~ G-P12-03 全部批准按选项 A（推荐）执行，解锁 P12.1–P12.2（纯前端零新依赖、不改 PatchbayCore/DiffService/LocalGatewayServer/Database）。
