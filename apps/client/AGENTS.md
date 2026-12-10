# Flutter 客户端

移动端的界面和交互约定见[架构说明](../../docs/ARCHITECTURE.md#43-原生移动客户端)。

## 页面与状态

`lib/ui/` 负责页面，`lib/ui/widgets/` 放复用控件。控件接收数据和回调，工作区操作通过 `WorkspaceController`，平台存储与网络访问通过 `lib/services/`。

## 常用验证

在仓库根目录可使用 `./scripts/flutter` 执行客户端命令。脚本使用已配置的 Flutter SDK 并进入 `apps/client`。

- 用 `./scripts/flutter analyze` 检查 Dart 代码。按功能运行 widget 测试，例如 `./scripts/flutter test test/ui_redesign_test.dart`。
- 用 `./scripts/flutter run -d chrome --dart-define=ENTRA_DEMO=true` 在独立示例工作区验证交互。验证登录、连接或权限时使用真实守护进程和隔离测试数据。
- 对照桌面和窄屏的实际渲染。聊天相关改动检查无会话、已有消息、输入草稿、发送或停止、切换会话与面板展开。触及的管理页同时检查滚动与键盘操作。
- 单独调试 Flutter 浏览器界面时，用 `./scripts/flutter build web --no-web-resources-cdn` 构建到 `apps/client/build/web`，并在调试守护进程上显式设置 `ENTRA_WEB_DIR`。桌面网页与 macOS 工作台的对照预览使用 [SolidJS 构建](../desktop/README.md)。
