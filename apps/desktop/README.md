# ENTRA 桌面端

Tauri 2 在系统 WebView 中运行 SolidJS 工作台。macOS 使用 WKWebView，Linux 使用 WebKitGTK。桌面应用与 Android 共用 ENTRA 守护进程的助手、会话和任务。退出窗口后，守护进程继续处理任务。

## 从源码运行

安装 Node 24、Rust stable 和系统构建工具。macOS 使用 Xcode Command Line Tools，Linux 需要 WebKitGTK 4.1 等原生开发库。[Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)

在仓库根目录运行 `npm ci`。用 `npm run dev:server` 启动守护进程，再在另一终端运行 `npm run dev:desktop`。默认守护进程端口为 `3192`，数据目录为仓库中的 `.entra-data`。开发界面使用 `127.0.0.1:3310`。

已有守护进程时，直接指定它的端口和数据目录。以下示例使用 `3299`，路径替换为实际的 ENTRA 数据目录。

```sh
ENTRA_DESKTOP_PORT=3299 ENTRA_DATA_DIR=/path/to/entra-data npm run dev:desktop
```

原生层验证守护进程签名后读取本地令牌，记住成功连接的端口与数据目录。首次双击应用也可以在连接页填写端口和 `local-token`，手动输入的令牌只在本次进程中使用。守护进程独立安装、启动和升级。

## 打包和浏览器入口

从仓库根目录运行 `npm run build:desktop`。macOS 应用位于 `apps/desktop/src-tauri/target/release/bundle/macos/ENTRA.app`。Linux 在安装原生依赖的 Linux 主机上打包。

`npm run build:web` 会生成 `apps/desktop/dist`。启动守护进程时会自动发现该构建。也可以显式设置 `ENTRA_WEB_DIR`。浏览器从守护进程地址打开，使用同源的 HttpOnly 会话和 `/ws` 事件流。

## 开发边界

- `src/workspace.ts` 管理会话、草稿和实时事件。页面读取 `@entra/contracts` 类型，任务状态取自守护进程。
- `src/workspace.css` 管理颜色、排版和窗口尺寸。1200 × 820 的桌面对照使用 38 px 顶栏、52 px 导航、280 px 会话列表和 360 px 上下文面板。
- `src-tauri/capabilities/main.json` 声明主窗口可调用的命令。`src-tauri/src/daemon.rs` 将请求限定到指定的本机 ENTRA 服务。桌面窗口的系统权限与 Agent 的工具权限分别管理。
- 在独立工作区验证发送、取消、重连、审批和切换运行器。桌面截图保存在忽略的 `apps/desktop/build/ui-review` 目录。
