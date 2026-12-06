# ENTRA Android

原生 Android 工作台使用 Kotlin、Jetpack Compose 和 Material 3。首页显示助手与群聊，底部是会话搜索。点聊天标题进入资料，助手各自的任务、自动化任务、记忆、记忆整理、技能和指令集中在助手资料。目标、例程和设置从工作区抽屉打开。栏目顺序与 Mac 共用 [工作台清单](../../packages/contracts/workbench.json)。

## 构建与安装

安装 JDK 17 或更新版本，以及 Android SDK 36。在 Android Studio 打开本目录，或设置 `JAVA_HOME`、`ANDROID_HOME` 后从本目录执行：

```sh
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
./gradlew :app:installDebug
```

APK 位于 `app/build/outputs/apk/debug/app-debug.apk`。调试版本使用 `dev.entra.entra_client.nativepreview`，可与 Flutter 版并存。Go Tailnet 库使用现有 arm64 构建，联调请选择 arm64 设备或模拟器。现有 Tailnet 库还需验证 16 KB 内存页设备。

## 配对与迁移

在桌面端「设备与配对」生成二维码。在 Android 扫描后，已入网的设备会直接配对。需要登录时自动打开 Tailscale 的浏览器登录页，入网后使用同一个二维码完成配对。返回 ENTRA 即可进入会话列表。也可以手动粘贴配对信息。

在「设置 → 设备与配对」撤销本机授权。守护进程确认撤销后，手机清除凭据，Mac 的设备列表同步更新。同一安装再次向同一工作区扫码时复用设备记录，并轮换访问令牌。设备标识保存在应用私有数据中。

相同应用签名下，正式版本使用原 Android 应用标识，并沿用 Flutter 版的设备凭据文件和 Tailnet 状态目录。发布前需要用实际发布密钥和已有安装验证原地升级。调试版本通过单独配对连接隔离工作区。

`platform` 内的设备凭据和 Tailnet 封装也供 Flutter 基线使用。新的工作台接入现有设备权限、HTTP 接口、WebSocket 日志游标和 A2UI 动作路由。
