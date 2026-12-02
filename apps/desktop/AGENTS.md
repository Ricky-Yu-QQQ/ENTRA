# ENTRA 桌面开发约定

桌面壳使用 Tauri 2，系统 WebView 和浏览器运行同一套 SolidJS 工作台。启动端口、数据目录和打包方式见[桌面端说明](README.md)。跨端改动同时遵循[仓库开发约定](../../AGENTS.md)。

## 原生命令与权限

- 业务操作沿用守护进程的 HTTP 接口和事件流。页面通过 `src/api.ts` 发请求或订阅事件，Tauri 分支调用 Rust，浏览器分支使用同源 HTTP 和 WebSocket。桌面壳与守护进程可独立升级，扩展响应时要处理旧服务缺少字段的情况，例如会话快照中的游标。
- 增删自定义 Tauri 命令时，同步检查 `src-tauri/src/daemon.rs` 的实现、`src-tauri/src/main.rs` 的注册、`src-tauri/build.rs` 的命令清单、`src-tauri/capabilities/main.json` 的窗口授权，以及 `src/api.ts` 的调用方。Rust 校验来自 WebView 的参数。窗口权限或 `src-tauri/tauri.conf.json` 的 CSP 有变化时，分别验证一个应该放行和一个应该拒绝的请求。
- 原生请求只发往选定端口的 `127.0.0.1` 守护进程。保留 HTTP 方法和 `/api/` 路径校验、禁用重定向的设置以及固定的 `/ws` 端点。选择了工作区数据目录时先验证守护进程签名，认证模式才读取本地令牌。手动输入的令牌只保存在 Rust 会话内存。浏览器在认证模式下使用同源 HttpOnly 会话，本机调试走未转发的回环端口。
- 消息里的 Markdown 关闭原始 HTML，外部链接只接受 HTTP(S)。桌面交给系统浏览器打开。调整可打开的链接时，一起核对 `src/markdown.tsx` 和 opener 的权限范围。

## SolidJS 工作台

- 新增控件前先查 `src/ui.tsx`。普通下拉、筛选和 A2UI 表单使用 `src/select.tsx`。字体固定为本地打包的 Inter 4.1，颜色取自 `src/theme.css` 的语义变量，面板尺寸取自 `src/workspace.css`。检查深浅主题的选中与键盘焦点，图标按钮提供操作名称，中英文文案走 `src/preferences.ts` 的 `t()`。
- 助手由用户创建，多个助手可以选择同一个运行时。新建对话的顶栏操作放在对话页，有助手可选时显示。
- Solid 的 API 以本仓库锁定的版本为准。沿用 `src/workspace.ts` 的做法，独立值用 signal，关联记录用 `solid-js/store`，派生值从已有状态计算。会话切换后，迟到的请求结果只归原会话。工作区卸载时用 `onCleanup` 关闭事件订阅、清理重连计时器和监听器。
- 打开工作区先取会话快照，只重建尚未结束的回复。重连沿用 `followJournal` 的游标与去重逻辑，由守护进程确认任务、审批和消息的最终状态。改聊天时，按涉及的流程验证发送与停止、审批与拒绝、重连后补齐消息，以及切换会话后恢复各自的草稿。

## 本机验证

- 在仓库根目录按改动选检查。前端类型用 `npm run typecheck -w @entra/desktop`。Rust 命令和权限用 `cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml`，再从实际窗口触发命令。切换运行时的回归用 `npm test -- --maxWorkers=1 apps/server/test/desktop.test.ts`。
- 共用交互在 Tauri 窗口和同源浏览器各走一次。修改标题栏时核对 `src-tauri/tauri.macos.conf.json` 的覆盖值，在系统窗口检查拖动、原生窗口按钮和相邻控件。修改输入框时检查中文输入法确认、Enter 发送和 Shift+Enter 换行。
- 修改共享控件、创建助手流程或配色时运行 `npm run test:desktop-ui`，查看深浅主题及窄窗口截图。
- 做视觉对照时固定窗口尺寸、主题、脱敏会话和面板状态，将前后截图放在 `apps/desktop/build/ui-review/`。已有相同尺寸的基线截图可直接复用。内存紧张时串行运行检查，会写入数据的联调用独立数据目录，自动化测试从本用例的临时目录解析原生运行时。
