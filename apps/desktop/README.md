# ENTRA 桌面端

Tauri 2 在系统 WebView 中运行 SolidJS 工作台。macOS 使用 WKWebView，Linux 使用 WebKitGTK。桌面应用与 Android 共用 ENTRA 守护进程的助手、会话和任务。退出窗口后，守护进程继续处理任务。

## 从源码运行

安装 Node 24、Rust stable 和系统构建工具。macOS 使用 Xcode Command Line Tools，Linux 需要 WebKitGTK 4.1 等原生开发库。[Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)

在仓库根目录运行 `npm ci`。本机调试用 `npm run dev:local` 启动守护进程，再在另一终端运行 `npm run dev:desktop`。也可运行 `npm run build:web`，直接用浏览器打开守护进程地址。默认端口为 `3192`，数据目录为仓库中的 `.entra-data`。Tauri 开发界面使用 `127.0.0.1:3310`。

本机调试允许直接访问未被 Tailscale Serve 转发的回环端口，无需令牌。使用设备配对和远程访问时，用 `npm run dev:server` 启动认证模式。

已有守护进程时，直接指定它的端口和数据目录。以下示例使用 `3299`，路径替换为实际的 ENTRA 数据目录。

```sh
ENTRA_DESKTOP_PORT=3299 ENTRA_DATA_DIR=/path/to/entra-data npm run dev:desktop
```

原生层根据所选数据目录验证守护进程签名，仅在认证模式下读取本地令牌。应用记住成功连接的端口与数据目录。连接页输入的令牌只在本次进程中使用。守护进程独立安装、启动和升级。

## 打包和浏览器入口

从仓库根目录运行 `npm run build:desktop`。macOS 应用位于 `apps/desktop/src-tauri/target/release/bundle/macos/ENTRA.app`。Linux 在安装原生依赖的 Linux 主机上打包。

`npm run build:web` 会生成 `apps/desktop/dist`。启动守护进程时会自动发现该构建。也可以显式设置 `ENTRA_WEB_DIR`。浏览器从守护进程地址打开，通过同源 `/ws` 接收实时事件。认证模式下，浏览器使用 HttpOnly 会话 Cookie。

在桌面「设置 → A2UI 组件图鉴」可试用聊天里的交互组件。也可直接打开守护进程地址下的 `/a2ui.html`，示例表单和审批只在本页回显。

## 新建助手和连接 Runtime

在「对话」列表搜索框旁点击「＋」。填写名称和职责，在右侧预览助手形象并选择实际模型。运行时可由多个助手共用，可用模型和推理档位由 CLI 提供。聊天顶栏也可以切换模型，继续当前会话。

在守护进程所在的机器安装 CLI，确认其 `PATH` 能找到 `codex`、`grok` 或 `opencode`。在「运行时」点「检查」确认可用。OpenCode 装好后即可选用其目录中标为「免费」的模型。[OpenCode CLI](https://opencode.ai/docs/cli/)、[OpenCode 模型](https://opencode.ai/docs/models/)

「运行时」检测到本机支持的授权文件时会显示「导入本机授权」。导入的 OAuth 副本使用当前访问令牌。过期后可重新导入，或用 ENTRA 中的「连接 Codex」和「连接 Grok」完成独立的设备码登录。独立登录的续期由 ENTRA 运行时档案负责，各助手使用访问凭证副本。

从新建助手中的模型选择器打开「运行时」后，可以用「返回新建助手」继续填写原先的草稿。

## 界面回归

首次运行执行 `npx playwright install chromium`，然后在根目录运行 `npm run test:desktop-ui`。也可设置 `ENTRA_UI_CHROME_CHANNEL=chrome` 使用已安装的 Chrome。测试使用临时工作区和本地协议样本，覆盖表单恢复、模型档位、聊天草稿、浅色和深色下拉，以及渐变边框。截图保存在 `apps/desktop/build/ui-review/browser-regression`。

## 开发边界

- `src/workspace.ts` 管理会话、草稿和实时事件。页面读取 `@entra/contracts` 类型，任务状态取自守护进程。
- `src/theme.css` 管理本地 Inter 4.1 和深浅配色。`src/workspace.css` 管理窗口布局。1200 × 820 的桌面对照使用 38 px 顶栏、52 px 导航、280 px 会话列表和 360 px 上下文面板。
- `src-tauri/capabilities/main.json` 声明主窗口可调用的命令。`src-tauri/src/daemon.rs` 将请求限定到指定的本机 ENTRA 服务。桌面窗口的系统权限与 Agent 的工具权限分别管理。
- 在独立工作区验证发送、取消、重连、审批和切换运行时。桌面截图保存在忽略的 `apps/desktop/build/ui-review` 目录。
