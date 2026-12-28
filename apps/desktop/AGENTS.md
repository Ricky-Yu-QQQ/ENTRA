# ENTRA 桌面开发约定

桌面壳使用 Tauri 2，系统 WebView 和浏览器运行同一套 SolidJS 工作台。启动端口、数据目录和打包方式见[桌面端说明](README.md)。跨端改动同时遵循[仓库开发约定](../../AGENTS.md)。

界面约定见 Stitch 的[深色设计](../../DESIGN.md)和[浅色设计](../../DESIGN.light.md)。

## 原生命令与权限

- 业务操作沿用守护进程的 HTTP 接口和事件流。页面通过 `src/api.ts` 发请求或订阅事件，Tauri 分支调用 Rust，浏览器分支使用同源 HTTP 和 WebSocket。桌面壳与守护进程可独立升级，扩展响应时要处理旧服务缺少字段的情况，例如会话快照中的游标。
- 增删自定义 Tauri 命令时，同步检查 `src-tauri/src/daemon.rs` 的实现、`src-tauri/src/main.rs` 的注册、`src-tauri/build.rs` 的命令清单、`src-tauri/capabilities/main.json` 的窗口授权，以及 `src/api.ts` 的调用方。Rust 校验来自 WebView 的参数。窗口权限或 `src-tauri/tauri.conf.json` 的 CSP 有变化时，分别验证一个应该放行和一个应该拒绝的请求。
- 原生请求只发往选定端口的 `127.0.0.1` 守护进程。保留 HTTP 方法和 `/api/` 路径校验、禁用重定向的设置以及固定的 `/ws` 端点。选择了工作区数据目录时先验证守护进程签名，认证模式才读取本地令牌。手动输入的令牌只保存在 Rust 会话内存。浏览器在认证模式下使用同源 HttpOnly 会话，本机调试走未转发的回环端口。
- 消息里的 Markdown 关闭原始 HTML，外部链接只接受 HTTP(S)。桌面交给系统浏览器打开。调整可打开的链接时，一起核对 `src/markdown.tsx` 和 opener 的权限范围。

## SolidJS 工作台

- 新增控件前先查 `src/ui.tsx`。助手由用户创建，多个助手可以选择同一个运行时。
- Solid 的 API 以本仓库锁定的版本为准。沿用 `src/workspace.ts` 的做法，独立值用 signal，关联记录用 `solid-js/store`，派生值从已有状态计算。会话切换后，迟到的请求结果只归原会话。工作区卸载时用 `onCleanup` 关闭事件订阅、清理重连计时器和监听器。
- 打开工作区先取会话快照，只重建尚未结束的回复。重连沿用 `followJournal` 的游标与去重逻辑，由守护进程确认任务、审批和消息的最终状态。改聊天时，按涉及的流程验证发送与停止、审批与拒绝、重连后补齐消息，以及切换会话后恢复各自的草稿。

## 统一预览工作区与安全边界

- 所有文件、媒体、本地 HTML/localhost 演示和外部网页阅读模式统一在 `src/preview/` 的 `RightPane` 单槽位中渲染，并通过插件注册表（`src/preview/index.ts`、`src/preview/types.ts`）按优先级匹配：Image、SVG、PDF、Video、Audio、Web Reader、HTML Sandbox、Diff、JSON/JSONL、CSV/TSV、Markdown/Mermaid、Code、Binary Fallback。
- **快捷键与生命周期隔离**：`Escape`、方向键和面板内 `Cmd/Ctrl+F` 必须经过 `shouldIgnorePreviewShortcut` 过滤（避开输入框、IME 组合态和打开的 `<dialog>`）。会话切换、关闭预览或页面卸载（`pagehide`）时，立即中止挂起请求、撤销 `blob:` URL、对音视频执行 `pause()`/`removeAttribute("src")`/`load()`，并调用 `DELETE /api/message-files/streams/:id` 回收临时流句柄。
- **安全约束**：
  - SVG 图形态先经 `sanitizeSvgMarkup` 清理，再以 `blob:` URL 放入 `<img>` 渲染，严禁将未净化 `<svg>` 直接注入主 DOM。
  - PDF 使用本地打包的 `pdfjs-dist` worker（`?url` 产出同源 `.mjs` 资源，零外部 CDN），`getDocument` 保持 `isEvalSupported: false` 并 `.slice()` 避免 detach 源缓冲区。
  - 真实 UUID 制品与本地 `file:///` 音视频必须走 Range 流式端点（Tauri 用 `entra-media://localhost` / Windows `http://entra-media.localhost`，浏览器用同源 `/api/artifacts/:id` 或 `/api/message-files/streams/:id`），禁止大媒体走 base64 `data:` URL。
  - 本地 `.html` 与 `http://127.0.0.1` / `http://localhost` 预览严格使用 `<iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer">`，严禁添加 `allow-same-origin`、`allow-top-navigation` 或 `allow-popups`。
  - 消息和外部网页阅读模式（`POST /api/web-reader`）统一保持 `markdown-it` `html: false`，外部链接仅允许无凭据 `http(s)://`，并在 `login_required` / `anti_bot_blocked` / `unextractable_content` / `blocked_address` 等状态下提供一键外部浏览器打开入口。

## 本机验证

- 在仓库根目录按改动选检查。前端类型用 `npm run typecheck -w @entra/desktop`。Rust 命令和权限用 `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml`，再从实际窗口触发命令。切换运行时的回归用 `npm test -- --maxWorkers=1 apps/server/test/desktop.test.ts`。
- 共用交互在 Tauri 窗口和同源浏览器各走一次。修改标题栏时核对 `src-tauri/tauri.macos.conf.json` 的覆盖值，在系统窗口检查拖动、原生窗口按钮和相邻控件。修改输入框时检查中文输入法确认、Enter 发送和 Shift+Enter 换行。
- 修改共享控件、创建助手流程、预览器或配色时运行 `npm run test:desktop-ui:coverage`（确保行覆盖率 >= 95%、分支覆盖率 >= 85%）。
- 内存紧张时串行运行检查。会写入数据的联调用独立数据目录，自动化测试从本用例的临时目录解析原生运行时。
