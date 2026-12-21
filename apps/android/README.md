# ENTRA Android

原生 Android 工作台使用 Kotlin、Jetpack Compose 和 Material 3。首页以无分割线列表呈现助手与群聊，搜索与设置移到底栏。点顶栏品牌打开工作区抽屉，进入目标和自动化。聊天右上角菜单可以切换、新建和归档单助手工作台，也能进入模型设置和助手能力。深浅主题与布局见 [Stitch 手机端设计](../../DESIGN.android.md)，栏目与桌面共用 [工作台清单](../../packages/contracts/workbench.json)。

## 与桌面对齐

桌面和网页共用 SolidJS，Android 使用 Compose。修改共用功能时，先核对工作台清单和共享资源，再分别验证两端的操作入口、加载、离线、失败重试和切换会话。单聊的上下文用量在手机右上角「更多操作 → 上下文用量」中查看，使用与桌面相同的会话接口。旧版守护进程缺少该接口时，面板会提示更新。

## 构建与安装

安装 JDK 17 或更新版本、Android SDK 36 和 Android NDK。先在仓库根目录用 Node 24 执行 `npm ci`。Gradle 会把桌面端共用的 Three.js 头像渲染器打包为离线资源。在 Android Studio 打开本目录，或设置 `JAVA_HOME`、`ANDROID_HOME` 后从本目录执行。构建会准备内置 Tailnet 库，并可复用本机 Go 1.27.4 或更新版本。

```sh
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
./gradlew :app:installDebug
```

APK 位于 `app/build/outputs/apk/debug/app-debug.apk`。调试版本使用 `dev.entra.entra_client.nativepreview`，可与 Flutter 版并存。Go Tailnet 库使用 arm64 构建，联调请选择 arm64 设备或模拟器。还需验证 16 KB 内存页设备。

## 图标

启动器和工作区图标在构建时直接读取桌面端的 [应用图标](../desktop/src-tauri/icons/icon.png) 和 [工作区图标](../desktop/src/assets/workspace-icon.jpeg)。界面按钮使用桌面端同版本的 Kubai Line 图标，运行时使用桌面端的深浅主题 SVG。Android 打包使用已生成的图片，更新图标后在仓库根目录重新生成并提交。

```sh
npm ci
npx playwright install chromium
node apps/android/scripts/generate-icons.mjs
node apps/android/scripts/generate-icons.mjs --check
```

## 差分 OTA 与 GitHub Release 更新

正式版（`dev.entra.entra_client`）支持与桌面端共用 `v*.*.*` GitHub Release 自动检查并下载更新。发版流水线仅在检测到 Android 相关文件（`apps/android/`、`apps/server/native-tailnet/`、`packages/contracts/workbench.json`、共享头像/启动器/品牌资源等）相对上一正式版发生改动时重新构建并签名 APK；无改动时直接沿用上一版的 `android-latest.json`，避免手机收到无意义更新。需要在仓库 Secrets 配置 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS` 和 `ANDROID_KEY_PASSWORD` 才会触发 CI 签名构建。

注意：早期使用调试签名的 Flutter 版或 `nativepreview` 调试包与正式签名密钥不同，无法直接覆盖安装；首次切换到正式版需卸载旧包后重新安装并配对，之后的 GitHub Release 正式版可原地在线升级。

调试预览版（`dev.entra.entra_client.nativepreview`）仍通过指定工作区的守护进程分发，只有连接该工作区的设备才能获取更新。正式版在有更高版本或同版本差分包时也会并行探测已连接的工作区。需要与桌面显示相同版本号时，发布命令可传入 `--version-name`，升级顺序仍由 Android 的 `versionCode` 决定。

手机先覆盖安装一次支持 OTA 的 APK，再从「设置 → 更新与守护进程」安装后续版本。在线时通过工作区连接收到更新提示，打开应用时也会检查。允许安装应用的权限和最终安装确认使用 Android 系统界面。

在 Mac 的仓库根目录运行 `npm run android:publish`，使用当前工作区的守护进程和相同的 Android 签名。命令会递增版本号、构建、签名校验并发布。可以用 `-- --version-name 1.2.1` 指定显示版本，或用 `-- --apk /path/to/ENTRA.apk` 发布已签名的包。`--port` 和 `--data-dir` 分别指定工作区端口和数据目录，默认 `3192` 和 `.entra-data`。请保留生成现有预览包的调试签名密钥。

发布命令为最近三个已发布的版本生成差分包。手机校验本机 APK 的版本号与 SHA-256 后下载对应补丁，在本地重建并校验 APK 和签名。没有匹配补丁时，更新页显示需下载完整包及其大小。发布文件保存在工作区数据目录的 `android-updates` 中，配对设备通过原有认证连接下载。

## 配对与迁移

在桌面端「设备与配对」生成二维码。在 Android 扫描后，已入网的设备会直接配对。需要登录时自动打开 Tailscale 的浏览器登录页，入网后使用同一个二维码完成配对。返回 ENTRA 即可进入会话列表。也可以手动粘贴配对信息。

扫任意在线成员的设备配对码即可访问工作区。首页合并各个主机的 Bot 与会话，Android 直连所选 Bot 的主机。已发现的设备下线时，其余在线设备的 Bot 仍可使用。首次升级后打开一次应用，让它保存工作区地址。

Android 启动时先从本机加密缓存恢复会话列表，再连接各主机。断网时仍可查看已同步的消息，重连后更新历史。缓存按配对和主机隔离，最多使用 32 MiB，旧记录会逐步淘汰。撤销本机授权后清理会话缓存。

在「设置 → 设备与配对 → 邀请加入工作区」可以为电脑或手机生成二维码，也可以分享邀请内容。要让 Bot 做事，在首页打开它的对话并发送消息。任务在 Bot 所在的电脑执行，回复出现在同一对话里。

在「设置 → 设备与配对」撤销本机授权。守护进程确认撤销后，手机清除凭据，其他主机同步撤销记录。同一安装再次向同一台主机扫码时复用设备记录，并轮换访问令牌。设备标识保存在应用私有数据中。

相同应用签名下，正式版本使用原 Android 应用标识，并沿用 Flutter 版的设备凭据文件和 Tailnet 状态目录。若手机当前安装的是旧调试签名 Flutter 版，因签名密钥不同无法覆盖安装，需卸载旧包后安装新正式版并重新配对；后续同签名正式版即可原地升级。调试版本通过单独配对连接隔离工作区。

`platform` 内的设备凭据和 Tailnet 封装也供 Flutter 基线使用。新的工作台接入现有设备权限、HTTP 接口、WebSocket 日志游标和 A2UI 动作路由。
