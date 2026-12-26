# ENTRA 桌面端

Tauri 2 在系统 WebView 中运行 SolidJS 工作台。macOS 使用 WKWebView，Linux 使用 WebKitGTK，Windows 使用 WebView2。桌面应用与 Android 共用 ENTRA 守护进程的助手、会话和任务。桌面应用管理它启动的守护进程，退出应用时一起关闭。Windows 上关闭窗口会隐藏到托盘。本机若还有正在运行或等待回复的任务，先完成或取消，再退出。

## Windows x64 免安装版

在 Windows 10/11 x64 上将整个 ZIP 解压到本机目录，双击 `ENTRA.exe`。保留同目录的 `daemon` 和随包 DLL，电脑上无需另装 Node.js。点击关闭按钮后任务继续在后台运行。单击托盘图标恢复窗口，右键选择「退出 ENTRA」安全退出。后台的任务结束、失败和待确认操作会触发系统通知，通知不包含对话内容。

- **Portable** 使用系统 WebView2，适合已经有运行时的电脑。
- **Offline** 包含固定版 WebView2。请解压至本地磁盘。Windows 10 使用 120 及以上固定版时，按[微软分发说明](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution#the-fixed-version-runtime-distribution-mode)为 `WebView2` 子目录配置应用容器读取和执行权限。固定版随应用手动更新。离线包仍需联网下载 CLI、登录和使用在线模型。

默认配置和工作区保存在 `%LOCALAPPDATA%\ENTRA`。需要随目录携带时，在首次启动前于 `ENTRA.exe` 旁创建空文件 `portable.flag`，工作区、桌面连接配置和浏览器数据将放在同级 `data` 下。请选择仅本人可访问、可写的目录。切换模式不会自动复制已有数据。移动前从托盘退出，保留整个 `data` 和标记文件。外部项目、自选 CLI 路径及宿主机登录仍依赖原机器，换机后可能需要重新配置。升级时退出旧版，解压新包后迁入标记文件和 `data`，默认模式直接打开新版本即可。

在 Windows 构建时安装 Visual Studio C++ Build Tools、Windows SDK、Rust MSVC x64 和官方 Node.js 24。执行 `npm ci`、`npm run build:desktop`，在 `apps/desktop/build/windows/` 获取 ZIP。构建前将环境变量 `ENTRA_WEBVIEW2_DIR` 设为解压后的官方 x64 Fixed Version 运行时目录（包含 `msedgewebview2.exe`），即可额外生成 Offline 包。运行 `./apps/desktop/scripts/windows-smoke.ps1` 在独立目录验证解压、启动、关闭到托盘、守护进程退出和移动后重开。

## 从源码运行

安装 Node 24、Rust stable 和系统构建工具。macOS 使用 Xcode Command Line Tools，Linux 需要 WebKitGTK 4.1 和 OpenSSL 等原生开发库。[Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)

首次检出后，在仓库根目录运行 `npm ci`。之后运行 `npm run dev:desktop` 即可打开工作台。桌面端会连接已有守护进程，端口空闲时会自动启动认证模式的守护进程。默认端口是 `3192`，源码运行默认使用仓库内的 `.entra-data`。Tauri 开发界面使用 `127.0.0.1:3310`。

只运行守护进程时，使用 `npm run dev:server`。独立启动的服务由其启动者管理，桌面退出后仍可提供服务。若要通过浏览器访问，可先运行 `npm run build:web`。`npm run dev:local` 用于无需令牌的回环调试，端口须未被 Tailscale Serve 转发。配对和远程访问使用认证模式。

已有守护进程时，直接指定它的端口和数据目录。以下示例使用 `3299`，路径替换为实际的 ENTRA 数据目录。

```sh
ENTRA_DESKTOP_PORT=3299 ENTRA_DATA_DIR=/path/to/entra-data npm run dev:desktop
```

原生层根据所选数据目录验证守护进程签名，仅在认证模式下读取本地令牌。应用记住成功连接的端口与数据目录。通过 `npm run dev:desktop` 启动的开发版按启动端口单独保存连接设置，使用 `development/<端口>/workspace.json`。测试时仍需指定独立数据目录和空闲端口。连接页输入的令牌只在本次进程中使用。桌面自动启动的守护进程将日志写到数据目录下的 `daemon.log`。

## 打包和浏览器入口

从仓库根目录运行 `npm run build:desktop`。macOS 应用位于 `apps/desktop/src-tauri/target/release/bundle/macos/ENTRA.app`。macOS 和 Linux 都在目标架构的主机上使用官方 Node.js 24 二进制发行包打包，守护进程与 Node.js 一同放入应用。

Mac 本地构建会复用同一个 `ENTRA.app` 输出路径。安装时使用一个固定位置，例如 `~/Applications/ENTRA.app`，并在该位置替换旧包。应用内更新也会替换当前启动的 `.app`。为本次打包准备的守护进程临时目录会在构建结束后清理。

在 Linux 上打开已安装的 ENTRA 或运行 AppImage 即可进入工作台。首次启动默认将数据保存在应用的本地数据目录下的 `workspace`（通常是 `~/.local/share/dev.entra.desktop/workspace`）。应用已有的工作区配置会继续使用。

macOS App 与正式网页使用同一份 SolidJS 前端。`npm run build:web` 会生成 `apps/desktop/dist`，守护进程启动时自动发现该构建。要和 App 对照界面，打开同一个守护进程地址，两个入口会读取同一组 Bot 和会话。`ENTRA_WEB_DIR` 可为独立调试指定其他构建。浏览器通过同源 `/ws` 接收实时事件。认证模式下，浏览器使用 HttpOnly 会话 Cookie。

运行 `npm run preview:web` 会构建网页并在随机回环端口启动示例工作区。打开终端显示的地址即可使用模拟助手。按 Ctrl+C 停止预览并清理临时数据。

在桌面「设置 → A2UI 组件图鉴」可试用聊天里的交互组件。也可直接打开守护进程地址下的 `/a2ui.html`，示例表单和审批只在本页回显。

## 桌面更新

`latest.json` 位于 GitHub 仓库的 Releases → 最新稳定版 → Assets。Mac 和 Linux 桌面端启动约 12 秒后检查清单，之后每小时检查一次。也可以在「设置 → 桌面更新」立即检查。官方 Mac 应用和 Linux AppImage 支持「更新并重启」，由 Tauri 核对更新包签名和签名中的版本。源码版和系统包会提供发行版入口。[ENTRA Releases](https://github.com/Ricky-Yu-QQQ/ENTRA/releases) · [最新版本的更新清单](https://github.com/Ricky-Yu-QQQ/ENTRA/releases/latest/download/latest.json)

安装更新前，桌面应用在本机空闲时关闭随包守护进程，重启后启动新版。仍有进行中的任务时，完成或取消后可重试。在首次打开新版桌面时，空闲的旧随包守护进程会自动切换。如果旧守护进程仍在执行任务，可在「设置 → 桌面更新」查看两端版本，待任务结束后点「重启守护进程」。工作区数据保存在同一目录，新进程启动时会回收已退出的带使用记录的旧运行时副本。

发布前在仓库 Actions 变量中配置 `ENTRA_UPDATER_PUBLIC_KEY`，在 Secrets 中配置对应的 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。使用同一套密钥签发后续版本，供已安装的应用验证。macOS 包默认使用临时代码签名。使用 Developer ID 签名和公证时，配置 `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`、`APPLE_ID`、`APPLE_PASSWORD` 和 `APPLE_TEAM_ID`。[Tauri 更新签名](https://v2.tauri.app/plugin/updater/#signing-updates) · [macOS 签名与公证](https://v2.tauri.app/distribute/sign/macos/)

同步更新桌面端和随包守护进程的版本，通过 PR 合入 `main` 后，将对应的 `vX.Y.Z` 标签指向合入后的提交。TypeScript 与 Chromium、Linux 原生、macOS 原生和 Windows 免安装包检查在 PR 合入前运行。发布工作流构建 Apple Silicon（arm64）的 macOS DMG、Linux x86_64 的 AppImage 和 Windows x64 的 Portable ZIP，并将安装包、更新包、签名及 `latest.json` 放到同一份 GitHub Release 草稿。工作流将清单地址改为 GitHub Release 的公开下载地址。工作流成功后，将这份 Release 发布为最新稳定版，发布事件会触发匿名下载和签名比对。首次使用应用内更新前，安装一次带有更新公钥的官方包。

发布前需要重建单个系统时，可在 GitHub Actions 手动运行 Desktop release，选择发行标签和 `macos`、`linux` 或 `windows`。Windows 仅更新草稿中的 Portable ZIP 和对应的 `.sha256` 文件，不写入自动更新清单。

## 新建助手和连接 Runtime

在「对话」列表搜索框旁点击「＋」。填写名称和职责，在右侧预览助手形象并选择实际模型。运行时可由多个助手共用，可用模型和推理档位由 CLI 提供。聊天顶栏也可以切换模型，继续当前会话。

在「运行时」点「检查」确认 CLI 是否能连接。Windows 通过 PATH 中的绝对目录查找原生 `.exe`，也可以手动指定可执行文件。仅安装了 npm 的 `.cmd` 启动脚本时，请使用运行时页面的安装入口。守护进程优先按自己的 `PATH` 查找 `codex`、`grok` 或 `opencode`。macOS 找不到 `codex` 时会尝试 Codex 或 ChatGPT 桌面应用内置的 CLI。运行时详情会显示检查到的 CLI 来源和版本。

在「设置 → 用量 → 账号额度」查看各设备当前登录账号的 5 小时与每周剩余百分比。时间按查看设备的本地时区显示。打开额度页或点击刷新时，工作区向在线主机分别查询 Codex、Grok 和 Antigravity。多个 Bot 共用同一账号时只展示一份。跨设备不合计，同一账号可能在多台设备上显示。没有上报的时间窗口标为「未提供」。Google 的 Gemini 和 Claude/GPT 分开显示，需使用支持 `agy usage --json` 的 CLI。

在「运行时」里按主机和运行时设置权限。当前运行结束后可更改，下次新建或恢复会话生效，影响使用该运行时的所有 Bot。默认沿用各运行时原策略。Codex 可选工作区写入、只读、完全访问（容器仍受工作区限制），Grok 可选询问或 YOLO，Antigravity 可选沙箱或跳过确认，OpenCode 可选询问或允许。完全访问或允许可能直接执行命令、改文件，仅在可信环境确认开启，可随时恢复默认。旧守护进程和自定义运行器可能不提供这些选项。原生应用审批单独配置，ENTRA 连接器仍按各账号和 Bot 授权。

Antigravity 使用 Google 官方独立 CLI 的 `agy acp`，沿用守护进程账号的 CLI 登录态。未登录时，在「运行时」点击「连接 Antigravity」，在浏览器完成 Google 授权，将授权码粘贴回连接窗口。凭据由 CLI 管理。也可在宿主机运行 `agy acp --login` 后点击「检查 Antigravity」。创建或切换助手时可选择账号提供的 Gemini 4 Hydrogen（`gemini-4-hydrogen`）等模型。

在 Windows x64、macOS 和使用 glibc 的 Linux x64、arm64 主机上，可在「运行时」直接安装和更新 Codex、Grok、Antigravity 与 OpenCode。ENTRA 下载并校验官方发行包，显示下载进度，完成安装后自动检查运行时。有新版时工作台会显示提醒，也可在运行时列表查看版本。运行时详情的「配置 CLI」可选择现有可执行文件或恢复自动查找。 [Codex 发行包](https://github.com/openai/codex/releases) · [Grok Build 安装说明](https://docs.grok.com/build/overview) · [Antigravity CLI](https://github.com/google-antigravity/antigravity-cli/releases) · [OpenCode CLI](https://opencode.ai/docs/)

内置运行器默认使用「宿主机环境」。升级时，旧版保存的 L2 运行器档案会迁到宿主机环境。若宿主机尚无本地授权，ENTRA 会继续使用旧档案的授权，授权副本存放在 ENTRA 的数据目录。需要登录时，可在「运行时」点「连接 Codex」或「连接 Grok」。

宿主机模式在数据目录的 `homes/.host/` 下保存 ENTRA 的运行时文件。

从新建助手中的模型选择器打开「运行时」后，可以用「返回新建助手」继续填写原先的草稿。

## 阅读聊天和任务

左上角的会话数包含主聊天和未归档的工作台。悬停可查看运行中、待处理和未读的会话，单击可打开完整列表。设置中的「显示与语言」提供「Bot 回复底色」开关（主聊天与群聊默认开启，后台工作台保持无底色）和「聊天字号」档位选择，保存在当前设备上。

点击聊天中间的任务提示可打开详情。点击「任务输入」回到主聊天的派发消息，点击结果或更新的标题行可定位到工作台里的对应消息。尚未产生结果时可以先打开工作台。

图片预览支持滚轮、触控板捏合和拖动。双击可切换放大与适应窗口，也可以用 `Ctrl` 或 `⌘` 加 `+`、`-`、`0` 调整或重置缩放。粘贴无文件名的截图时会按本地时间命名。

悬停在 Markdown 链接上会先显示网址。继续停留时，守护进程会尝试访问公开的 HTTP 或 HTTPS 页面及其封面图，不附带用户的登录信息。无法获取预览时仍显示网址。

## 连接 GitHub 和 Gmail

从桌面侧栏底部或工作区菜单打开「连接器」。选择账号权限（默认只读），按提示完成授权。Gmail 在浏览器里选择 Google 账号，已配置 GitHub App 的 GitHub 连接使用设备代码。账号权限是 Bot 可用权限的上限。只读账号要启用写入时，点「重新授权」。

已连接的应用点「管理 → 添加另一个账号」，可选填「工作」「个人」等标签。只有授权成功后才会保存新账号。标签可以修改，原始账号名会保留。重新授权时请选择原来的账号。

连接后点「授权 Bot」，已授权的 Bot 点「编辑权限」。Gmail 授权后可搜索和阅读邮件。「发送邮件」与 GitHub 使用相同的三列单选，默认「禁止」，可切换为「需审批」或「免审批」。免审批允许该 Bot 向任意收件人发送邮件。审批卡默认只允许本次操作，勾选以后免审批并确认保存，才会改动对应账号、Bot 和操作的权限。可随时编辑或撤销。

- GitHub 可使用仅选中所需仓库的细粒度访问令牌。使用 GitHub App 登录时，在 App 中开启 Device Flow，将客户端 ID 设为守护进程的 ENTRA_GITHUB_CLIENT_ID。启用短期令牌刷新时另设 ENTRA_GITHUB_CLIENT_SECRET。[GitHub App Device Flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)
- Gmail 需要在 Google Cloud 启用 Gmail API 并注册桌面 OAuth 客户端。将 ID 和密钥设为 ENTRA_GMAIL_CLIENT_ID、ENTRA_GMAIL_CLIENT_SECRET。在运行 ENTRA 守护进程的电脑上打开 Google 登录页，以便回到本机回环地址。发布使用受限 Gmail 权限的应用时，按 Google 的授权要求完成验证。[Google 桌面 OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) · [Gmail 权限](https://developers.google.com/workspace/gmail/api/auth/scopes)
- Outlook 已停用。旧账号可在连接器目录中前往 Microsoft 撤权。个人账号在应用权限页移除访问权限，工作或学校账号在「我的应用」中管理权限，管理员授予的权限请联系管理员。断开旧账号只清理当前主机的凭据，其他主机需分别清理。

每项服务首次启用浏览器登录前，在工作区任意一台电脑通过首次连接提示或「连接设置 → 配置 OAuth」保存应用参数。界面保存的配置会加密同步到工作区的其他电脑。守护进程环境变量只提供主机默认值，不会单独发布到工作区。GitHub 还可以从「连接设置 → 使用令牌」连接。页面保存的参数优先，修改它们后用新客户端重新登录。凭据和 Bot 授权保存在守护进程数据目录下的 connectors 加密文件中。操作记录可通过 /api/connectors/activity 查看。

Codex 和 Grok Build 会话通过 ENTRA 的本地 MCP 使用这些连接。「运行时自带连接器」对本机所有使用该运行时的 Bot 生效，默认免审批，包括 GitHub 创建、合并 PR 等写入。自带账号与 ENTRA 的账号授权分开管理。选择「需审批」可恢复运行时的工具询问，选择「禁止」会分别关闭 ENTRA 会话里的 Codex Apps 或 Grok Build 托管 MCP。空闲时可以切换，下一次打开或恢复会话时应用。此设置的范围是上述运行时的原生集成，项目和宿主机另行安装的自定义 MCP 由各自的配置管理。[Codex 配置](https://learn.chatgpt.com/docs/config-file/config-reference) · [Grok Build 配置](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md)

### 工作区共享连接器

同一工作区的主机通过签名加密通道同步 GitHub 和 Gmail 登录配置，包括在界面保存的客户端 ID、客户端密钥、租户及 GitHub App 标识和 Worker 地址。只将可信电脑加入工作区。即使尚未连接账号，新电脑同步后也能选择「连接账号」直接打开浏览器。旧版本需要升级守护进程才能在加入账号前接收配置。

配置分别保存在各台电脑的加密文件中。原电脑离线后，其他已同步电脑可以继续提供配置。在任一台电脑更改或清除应用配置都会同步，受影响的 OAuth 账号需要重新登录。清除后各台电脑恢复自己的环境变量默认值。退出某个账号会保留工作区的登录配置。

工作区也会自动发现在线成员已连接的 GitHub 和 Gmail 账号。打开对应连接器，点「加入连接器」。只要有一台已加入的主机在线，就可以从它获取配置和授权。无需重新输入 Client ID、Worker 地址或访问令牌。每台主机按账号选择是否加入。已配对手机继续使用 Bot 所在主机的授权。

- 只把可信电脑加入工作区。工作区主机管理员可以主动加入发现的账号，加入后才会获得该账号的凭据和权限记录。凭据通过签名加密通道传递，加密保存在各自的数据目录，GitHub App 的 Worker 私钥留在 Worker。已有本地同名账号以服务商用户身份判断冲突，不会直接覆盖。
- 从任一已加入的主机点「授权 Bot」，远端 Bot 名称旁显示主机名。可跨机编辑仓库、可写范围和自动化。写入遵循各 Bot 的审批设置。离线时可修改已缓存的 Bot 权限，网络恢复后生效。不同 Bot 的修改独立同步，同时编辑同一授权时保留版本较新的一份。
- 「本机退出」只移除本机副本。「工作区主机 → 撤销访问」会阻止该主机再次加入，直到恢复允许。「全部断开」会同步断开所有副本。离线机器在重新同步前可能仍持有有效授权。设备丢失时还应在服务商处撤销或轮换凭据。
- Webhook 事件按所有匹配规则分发，执行任务的主机由 Bot 身份决定。无需另选接收主机。任一已同步规则的在线成员收到事件，就可以为离线 Bot 暂存投递记录。每台主机保留最近 512 条跨机投递记录。若全部订阅端离线，Worker 不保留原始通知。

### GitHub 仓库与自动化

- 默认用个人令牌直连 GitHub。需要独立 Bot 身份、自动接收提及和 CI 事件时，请按[使用 Cloudflare 免费方案配置个人 GitHub App](../edge-relay/GITHUB.md)部署自己的 Worker。在「连接设置 → 配置 Cloudflare 中转」填写客户端 ID、应用标识和自己的 Worker 地址。桌面包不预置项目维护者的应用或中转。
- 使用个人 Worker 时，令牌续期、应用身份和订阅事件经过该 Worker。个人令牌始终直连 GitHub。断线会重连。其他已加入主机收到的事件可以通过工作区补发。
- 在「连接器 → GitHub → 授权 Bot」勾选仓库。搜索默认过滤已加载列表，点「搜索 GitHub 公开仓库」才向 GitHub 发送关键词。GitHub App 登录时，列表会标记未授权仓库、缺失的写权限和未开启的 Issues。按提示前往 GitHub 调整后点「刷新权限」。每个仓库默认只读。协作预设会开启 Issue、评论和 PR 操作，关闭代码推送、合并和删除远端分支。删除远端分支需单独授权，要求守护进程可运行 Git，GitHub App 拥有 Contents 写权限。默认分支和受保护分支不可删除。审批后若分支有新提交，删除会失败。创建和关闭 Issue 分别审批。通过 Issue 接口操作 PR 也遵循 PR 权限。每项操作可在「禁止」「需审批」「免审批」三列中单选。选择「免审批」后，该 Bot 在此仓库执行该类操作时可直接写入。
- 如果选择在本机签发 GitHub App 令牌，在主机配置 ENTRA_GITHUB_APP_ID、ENTRA_GITHUB_APP_PRIVATE_KEY_FILE（受保护的 PEM 路径）和 ENTRA_GITHUB_APP_SLUG，重启服务并安装应用到指定仓库。在授权中切换「操作身份」。每次操作先检查用户权限，再为单个仓库签发[安装令牌](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)。私钥应放在运行器不可读的位置。
- 按需授予 Contents、Issues、Pull requests 权限，CI 查询用 Actions、Checks 和 Commit statuses 读权限。修改工作流文件另需 Workflows 写权限。评审和合并须提供提交 SHA。github_attach_file 可将当前会话可见的附件提交为仓库中的新文件，审批时展示文件名、大小、目标路径、分支及 SHA-256。发布链接遵循评论权限。配置工作目录且主机安装 Git 后，可克隆、快进拉取或推送指定提交。本地检出变更仍需审批，推送遵循代码写入权限。安装 gh 后可通过 github_gh 查询仓库、Issue、PR 和工作流运行。ENTRA 使用本地 MCP，不向运行器下发令牌或开放任意 CLI 参数。
- 不使用 Worker 而直接接收 GitHub Webhook 时，请在主机设置独立随机密钥 ENTRA_GITHUB_WEBHOOK_SECRET。只对外反代 HTTPS 的 POST /hooks/github，保留原文和[签名头](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)，不要开放管理 API。GitHub Webhook 使用相同密钥和 JSON 格式，按需订阅 issues、issue_comment、pull_request、pull_request_review、check_suite。在授权项下点「添加自动化」，选择仓库和事件，填写任务要求。可按标题、来源及目标分支、标签、机器人和首次贡献者筛选。缺少对应字段的通知不会命中该筛选。通过「最近触发的任务」查看结果。撤销仓库权限会移除相关规则范围，已创建的任务保留。任务中的 GitHub 写入仍需审批。
- 「已配对设备」默认不共享。管理员开启后，Android 设置可查看对应仓库、权限与近期任务状态，或确认撤销单个仓库。

## 加入多机工作区

各台电脑使用认证模式启动 ENTRA 守护进程。用同一个 Tailnet 连接这些电脑，并让每台电脑提供可达的 ENTRA 地址。任何在线成员都可以邀请其他电脑。

1. 在任意在线成员上打开「设置 → 设备与配对 → 工作区主机 → 邀请主机」，生成二维码。地址留空时优先使用 MagicDNS 域名，例如 `http://desktop.example.ts.net:3192`。没有可用的 `*.ts.net` 域名时使用 Tailscale IP。
2. 在另一台电脑打开「加入工作区」。上传二维码图片、粘贴截图，或粘贴邀请内容。
3. 核对名称和地址，点「确认加入」。Ubuntu x64 和 arm64 的加入端可以由 ENTRA 准备并运行内置 Tailscale。出现登录提示时，在浏览器选择邀请主机所在的 Tailnet。入网和设备审批完成后，ENTRA 会沿用原邀请继续配对。邀请五分钟内有效，绑定到第一个完成配对的主机。

ENTRA 可以复用已经启用 TCP Serve 的系统 Tailscale。Ubuntu 的内置 Tailscale 使用应用私有的登录状态和用户态连接，加入时只监听本机 ENTRA 的端口，守护进程重启后恢复。Linux 安装包内置该组件，从源码运行时会在首次使用时准备它。

加入失败时，确认页会标明身份校验或邀请兑换阶段，并区分连接在收到 HTTP 响应前关闭、端口拒绝连接和请求超时。内置 Tailscale 连不到邀请主机时，可以重新登录并选择 Tailnet。也可核对邀请主机的 TCP Serve 端口。加入端的 `daemon.log` 记录失败阶段和可识别的连接错误码。可以用原邀请重试，直至邀请过期。

同一个 Bot 名单会显示在各台电脑上。直接打开 Bot 的原有对话，或点输入栏旁的「委派任务」。Bot 也能通过 `assistant_search` 按主机或职责找人，再用 `delegate_task` 派发。执行主机保存任务和日志，源对话显示进度、审批、结果和任务链接。

打开远端 Bot 时，聊天先显示本机保存的内容，再向对端同步。首次读取最多显示最近 30 条消息，向上滚动到顶部或点「查看更早消息」可以继续加载。打开某条回复的「查看 Trace」才会读取该回复的详细步骤。对端离线时，仍可查看本机缓存中保留的消息页和轨迹。首次读取失败可以点「重试」，保持会话打开也会自动重试临时连接错误。

两端守护进程都升级后会自动启用压缩和分块传输。旧版本对端可能仍会返回完整历史。移除成员或退出工作区后，本机守护进程会清理相应的远端聊天缓存。

主机离线时，其余在线成员继续互相聊天和委派。发给离线主机的委派在来源守护进程等待送达。重连后沿用同一个委派，接收方确认取消和执行结果。已配对工作区升级后，请让各台设备同时在线一次，完成成员地址同步。

Bot 侧栏和资料会显示它所在的主机。在「设置 → 设备与配对 → 工作区主机」可以改名、退出工作区或移除其他成员。改名与撤销会同步到其他主机。主机名的初始值来自 `ENTRA_WORKSPACE_HOST_NAME` 或系统主机名。

## 界面回归

### 提 PR 前在本机预检

在仓库根目录使用 `.nvmrc` 指定的 Node 版本。首次检出或锁文件变化后运行 `npm ci`，首次运行界面测试时安装 Chromium。桌面改动可以在推送前按 [Desktop tests](../../.github/workflows/desktop-tests.yml) 的顺序检查。

```sh
npx playwright install chromium
npm test -- --maxWorkers=1 && npm run test:desktop-ui:coverage
```

在 macOS 上继续运行下文的 `npm run test:desktop-native:coverage`，覆盖 AppKit 点击、Rust 单元测试和事件订阅参数。只跑 Chromium 不能验证原生窗口。Linux WebKitGTK 和 Windows 便携包需在对应系统验证。PR 会自动运行完整工作流，通常无需先在同一分支手动触发一遍。

### Chromium

CI 将 TypeScript 测试与 Chromium 覆盖率分开并行运行，两项结果汇总到原有的必需检查。Chromium 在 CI 默认使用两个 Playwright 工作进程，本地默认一个。每个进程独立启动临时守护进程，标记 `@fresh-daemon` 的用例另起空工作区。用 `CI=true npm run test:desktop-ui:coverage` 在本地复现并行配置。

只跑界面用例时，在根目录运行 `npm run test:desktop-ui`。也可设置 `ENTRA_UI_CHROME_CHANNEL=chrome` 使用已安装的 Chrome。测试使用临时工作区和本地协议样本，覆盖表单恢复、模型档位、聊天草稿、浅色和深色下拉，以及渐变边框。截图保存在 `apps/desktop/build/ui-review/browser-regression`。

在仓库根目录运行 `npm run test:desktop-ui:coverage`，用 Chromium 的执行记录统计 `apps/desktop/src` 下的运行时代码。门槛按 Istanbul 的可执行行和分支计算，明细写入 `coverage/entra-desktop-ui/coverage-summary.json` 和 `lcov.info`。同目录的 `index.html` 展示 V8 源码覆盖情况，把部分执行的源码行单独标出。

### Linux 原生点击和画面检查

Ubuntu 24.04 上安装 [Desktop tests 工作流](../../.github/workflows/desktop-tests.yml)中的 WebKitGTK、X11、AT-SPI、Python 和 OCR 依赖，运行以下命令。用例通过真实 Tauri 窗口点击和输入，同时核对 AT-SPI 状态和 X11 屏幕像素。截图按渲染设置和用例保存在 `apps/desktop/build/ui-review/linux-native`。

- 新建助手用例先开关设置，再检查名称占位文字、焦点边框、输入值 `42` 和 Codex 菜单项。菜单收起后草稿仍然可见。 [Issue #9 的画面对照](https://github.com/Ricky-Yu-QQQ/ENTRA/issues/9#issuecomment-7522646888)
- 远端 Bot 用例启动隔离的已配对守护进程，在 Linux 窗口输入新名称后直接点击附件，确认附件页可用且名称保存到了远端。再打开和关闭头像编辑，验证画面、焦点和附件入口都能恢复。 [Issue #9 的资料页现象](https://github.com/Ricky-Yu-QQQ/ENTRA/issues/9)

```sh
xvfb-run -a -s '-screen 0 1440x1080x24' dbus-run-session -- npm run test:desktop-linux
```

在独立的 GNOME/X11 会话中，可以传入实际 AppImage，对照该机器的显示环境。启动文件需保留测试传入的端口和 XDG 路径。测试继承调用方的 WebKitGTK 渲染设置，可以用相同的包分别以 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 和 `0` 运行。画面检查全程保持窗口尺寸一致。GitHub Actions 使用 Xvfb，GNOME 合成器和 GPU 驱动路径用原设备复查。

```sh
WEBKIT_DISABLE_DMABUF_RENDERER=0 npm run test:desktop-linux -- --app /path/to/ENTRA.AppImage --case new-agent
# 在支持 pidfd 的 Linux 测试机上模拟本次测试窗口的渲染进程退出，检查草稿恢复和取消。
ENTRA_TEST_RENDERER_EXIT=1 npm run test:desktop-linux -- --case new-agent
```

### macOS 原生点击和 Rust 覆盖率

在已登录图形会话的 Mac 上运行 `npm run test:desktop-native`。测试构建独立的 Tauri 应用，使用 AppKit 向实际 WKWebView 窗口发送鼠标和键盘事件，检查资料编辑、附件、旧守护进程交接和退出流程。迁移用例从 `v1.1.0` 的源码构建旧守护进程，并将应用和工作区保存在临时目录。检出时需要保留该版本的 Git 历史。截图保存在 `apps/desktop/build/ui-review/native-regression`。

安装指定版本的 Rust 编译器和 LLVM 后，在仓库根目录采集合并覆盖率。

```sh
rustup toolchain install nightly-2026-12-08 --profile minimal --component llvm-tools-preview
npm run test:desktop-native:coverage
```

Rust 覆盖率合并单元测试与原生应用的执行记录，使用编译器记录的分支结果。`coverage/entra-rust/summary.json` 保留各自结果和合并结果，`lcov.info` 提供逐行明细。Chromium 和 macOS Rust 检查均要求行覆盖率至少 95%，分支覆盖率至少 85%。GitHub Actions 的 **Desktop tests** 工作流也运行这两个检查。

桌面工作台的尺寸、配色和动效见 Stitch 的[深色设计](../../DESIGN.md)和[浅色设计](../../DESIGN.light.md)。

## 开发边界

- `src/workspace.ts` 管理会话、草稿和实时事件。页面读取 `@entra/contracts` 类型，任务状态取自守护进程。
- `src/theme.css` 管理本地 Inter 4.1 和深浅配色。`src/workspace.css` 管理窗口布局，`src/messages.css` 管理聊天组件样式。
- `src-tauri/capabilities/main.json` 声明主窗口可调用的命令。`src-tauri/src/daemon.rs` 将请求限定到指定的本机 ENTRA 服务。桌面窗口的系统权限与 Agent 的工具权限分别管理。
- 在独立工作区验证发送、取消、重连、审批和切换运行时。桌面截图保存在忽略的 `apps/desktop/build/ui-review` 目录。

## 消息里的本机和远端文件

管理员可在 Bot 已保存的回复中打开 Markdown 的 `file:///` 链接。来源守护进程按原消息和运行记录校验。直接连接本机时默认允许本轮工作树或会话目录。可在来源守护进程启动前用 `ENTRA_MESSAGE_FILE_ROOTS` 指定额外授权目录，使用系统路径分隔符，Linux 和 macOS 用 `:`，Windows 用 `;`。跨主机读取仅使用来源主机显式配置的目录。授权目录会允许已连接工作区的管理员读取消息引用的文件，请只指定可共享目录。拒绝隐藏路径、目录内符号链接、多硬链接、上级路径和网络文件地址。

图片语法会自动请求受支持的位图，普通链接仅在点击时生成附件副本。沿用单附件 4 MiB 上限。文本、图片及系统支持的音视频可预览，其他文件通过保存按钮下载。远端不可用时不读取本地同名文件。
