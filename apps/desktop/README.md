# ENTRA 桌面端

Tauri 2 在系统 WebView 中运行 SolidJS 工作台。macOS 使用 WKWebView，Linux 使用 WebKitGTK。桌面应用与 Android 共用 ENTRA 守护进程的助手、会话和任务。退出窗口后，守护进程继续处理任务。

## 从源码运行

安装 Node 24、Rust stable 和系统构建工具。macOS 使用 Xcode Command Line Tools，Linux 需要 WebKitGTK 4.1 等原生开发库。[Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)

首次检出后，在仓库根目录运行 `npm ci`。之后运行 `npm run dev:desktop` 即可打开工作台。桌面端会连接已有守护进程，端口空闲时会自动启动认证模式的守护进程。默认端口是 `3192`，源码运行默认使用仓库内的 `.entra-data`。Tauri 开发界面使用 `127.0.0.1:3310`。

只运行守护进程时，使用 `npm run dev:server`。若要通过浏览器访问，可先运行 `npm run build:web`。`npm run dev:local` 用于无需令牌的回环调试，端口须未被 Tailscale Serve 转发。配对和远程访问使用认证模式。

已有守护进程时，直接指定它的端口和数据目录。以下示例使用 `3299`，路径替换为实际的 ENTRA 数据目录。

```sh
ENTRA_DESKTOP_PORT=3299 ENTRA_DATA_DIR=/path/to/entra-data npm run dev:desktop
```

原生层根据所选数据目录验证守护进程签名，仅在认证模式下读取本地令牌。应用记住成功连接的端口与数据目录。连接页输入的令牌只在本次进程中使用。桌面自动启动的守护进程将日志写到数据目录下的 `daemon.log`。

## 打包和浏览器入口

从仓库根目录运行 `npm run build:desktop`。macOS 应用位于 `apps/desktop/src-tauri/target/release/bundle/macos/ENTRA.app`。Linux 在目标架构的主机上安装原生依赖，使用官方 Node.js 24 二进制发行包打包。构建会将守护进程与 Node.js 一同放入应用。

在 Linux 上打开已安装的 ENTRA 或运行 AppImage 即可进入工作台。首次启动默认将数据保存在应用的本地数据目录下的 `workspace`（通常是 `~/.local/share/dev.entra.desktop/workspace`）。应用已有的工作区配置会继续使用。关闭窗口后，守护进程继续处理任务和接收委派。

macOS App 与正式网页使用同一份 SolidJS 前端。`npm run build:web` 会生成 `apps/desktop/dist`，守护进程启动时自动发现该构建。要和 App 对照界面，打开同一个守护进程地址，两个入口会读取同一组 Bot 和会话。`ENTRA_WEB_DIR` 可为独立调试指定其他构建，例如 Flutter 客户端预览。浏览器通过同源 `/ws` 接收实时事件。认证模式下，浏览器使用 HttpOnly 会话 Cookie。

在桌面「设置 → A2UI 组件图鉴」可试用聊天里的交互组件。也可直接打开守护进程地址下的 `/a2ui.html`，示例表单和审批只在本页回显。

## 新建助手和连接 Runtime

在「对话」列表搜索框旁点击「＋」。填写名称和职责，在右侧预览助手形象并选择实际模型。运行时可由多个助手共用，可用模型和推理档位由 CLI 提供。聊天顶栏也可以切换模型，继续当前会话。

在「运行时」点「检查」确认 CLI 是否能连接。守护进程优先按自己的 `PATH` 查找 `codex`、`grok` 或 `opencode`。macOS 找不到 `codex` 时会尝试 Codex 或 ChatGPT 桌面应用内置的 CLI。运行时详情会显示检查到的 CLI 来源和版本。

找不到 CLI 时，点「安装并配置」。可填写守护进程主机上的可执行文件绝对路径，桌面应用也可浏览该文件。macOS 和使用 glibc 的 Linux 支持下载 OpenCode v1 官方发行版，适用于 x64 和 arm64。ENTRA 校验发行包后将 CLI 安装到守护进程的数据目录，再自动检查。运行时详情的「配置 CLI」可恢复自动查找。 [OpenCode v1 CLI](https://opencode.ai/v1/docs/cli/)

内置运行器默认使用「宿主机环境」。CLI 从守护进程所属系统账号的 Home、`CODEX_HOME`、`GROK_HOME` 和 XDG 目录加载配置和登录态。宿主机 CLI 已登录时，ENTRA 检查后直接显示「可用」。需要登录时，在「运行时」点「连接 Codex」或「连接 Grok」，也可在同一台主机的终端登录后点「检查」。两处使用同一份 CLI 登录态。

宿主机模式在数据目录的 `homes/.host/` 下保存 ENTRA 的运行时文件。

从新建助手中的模型选择器打开「运行时」后，可以用「返回新建助手」继续填写原先的草稿。

## 加入多机工作区

各台电脑使用认证模式启动 ENTRA 守护进程。选择一台常在线的电脑作为工作区入口，启用 Tailscale TCP Serve 或提供另一台电脑可以访问的 HTTPS 地址。已在同一个 Tailnet 的电脑共用这个入口。

1. 在入口电脑打开「设置 → 设备与配对 → 工作区主机 → 邀请主机」，生成二维码。
2. 在另一台电脑打开「加入工作区」。上传二维码图片、粘贴截图，或粘贴邀请内容。
3. 核对名称和地址，点「确认加入」。邀请五分钟内有效，绑定到第一个完成配对的主机。

同一个 Bot 名单会显示在两台电脑上。直接打开 Bot 的原有对话，或点输入栏旁的「委派任务」。Bot 也能通过 `assistant_search` 按主机或职责找人，再用 `delegate_task` 派发。执行主机保存任务和日志，源对话显示进度、审批、结果和任务链接。

主机离线时，委派会在来源守护进程等待送达。重连后沿用同一个委派，接收方确认取消和执行结果。入口电脑可以在「工作区主机」移除已配对主机。

Bot 侧栏和资料会显示它所在的主机。打开「设置 → 设备与配对 → 工作区主机」可改名。入口电脑可修改工作区内任意主机的名称，加入的电脑可修改自己的名称。名称保存在 ENTRA，初始值来自 `ENTRA_WORKSPACE_HOST_NAME` 或系统主机名。

## Ubuntu 24.04 的 L2 沙箱自检

本节适用于显式配置了 L2 沙箱的运行器。

在运行守护进程的 Ubuntu 主机安装或更新发行版的 `bubblewrap` 与 `apparmor` 软件包。确认守护进程的 `PATH` 找到 `/usr/bin/bwrap`，并用 `sudo aa-status` 检查发行版的 `bwrap-userns-restrict` 配置已加载。Ubuntu 24.04 的更新已启用该配置。部署使用其他受信的 bwrap 路径时，由管理员按 Ubuntu 文档为该路径配置 AppArmor 权限。

用启动守护进程的同一系统账户和服务环境运行以下自检。退出码为 0 表示 bwrap 能建立该沙箱。

```bash
bwrap --unshare-all --share-net --cap-drop ALL --proc /proc --dev /dev \
  --ro-bind /usr /usr --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 \
  -- /usr/bin/true
```

若提示 `setting up uid map: Permission denied`，用 `sudo journalctl -k` 查对应时刻的 AppArmor 拒绝记录，再检查 bwrap 路径与配置是否匹配。自检通过后，在「运行时」重新点「检查」。npm/nvm 安装的 Codex 会在宿主侧找到平台原生包，并在原有 L2 沙箱中运行。

[Ubuntu 24.04 的用户命名空间限制](https://documentation.ubuntu.com/release-notes/24.04/) · [Ubuntu 24.04.2 中的 bwrap 配置更新](https://documentation.ubuntu.com/release-notes/24.04/2/)

## 界面回归

首次运行执行 `npx playwright install chromium`，然后在根目录运行 `npm run test:desktop-ui`。也可设置 `ENTRA_UI_CHROME_CHANNEL=chrome` 使用已安装的 Chrome。测试使用临时工作区和本地协议样本，覆盖表单恢复、模型档位、聊天草稿、浅色和深色下拉，以及渐变边框。截图保存在 `apps/desktop/build/ui-review/browser-regression`。

桌面工作台的尺寸、配色和动效见 [DESIGN.md](../../DESIGN.md)。

## 开发边界

- `src/workspace.ts` 管理会话、草稿和实时事件。页面读取 `@entra/contracts` 类型，任务状态取自守护进程。
- `src/theme.css` 管理本地 Inter 4.1 和深浅配色。`src/workspace.css` 管理窗口布局，`src/messages.css` 管理聊天组件样式。
- `src-tauri/capabilities/main.json` 声明主窗口可调用的命令。`src-tauri/src/daemon.rs` 将请求限定到指定的本机 ENTRA 服务。桌面窗口的系统权限与 Agent 的工具权限分别管理。
- 在独立工作区验证发送、取消、重连、审批和切换运行时。桌面截图保存在忽略的 `apps/desktop/build/ui-review` 目录。
