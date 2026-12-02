# Flutter 客户端

## 页面、状态与文案

- `lib/ui/` 负责页面，`lib/ui/widgets/` 放复用控件。控件接收数据和回调，工作区操作通过 `WorkspaceController`，平台存储与网络访问通过 `lib/services/`。
- 颜色、文字层级与桌面工作台尺寸统一取自 `lib/theme/entra_theme.dart`。字体固定为本地打包的 Inter 4.1，中文走主题的字库回退。共享的选中、悬停、焦点和禁用状态应能在深色和浅色主题下辨认。新控件优先复用已有的导航、消息、菜单和表单控件。
- 桌面对话采用黑色外框、一条会话顶栏、列表和消息共用的圆角画布。输入框贴近画布底边。手机保留单栏列表、返回路径和足够大的触控目标。
- 新界面文案在 `lib/l10n/app_strings.dart` 同时提供中英文。账号、对话、运行器和序列号显示真实状态。验证中文时检查字形和换行。
- 切换主题、语言和面板时保留当前选择、滚动与输入草稿。动效尊重系统与用户的减少动态效果设置。图标按钮提供操作名称，输入区支持键盘和中文输入法。

## 常用验证

在仓库根目录可使用 `./scripts/flutter` 执行客户端命令。脚本使用已配置的 Flutter SDK 并进入 `apps/client`。

- 用 `./scripts/flutter analyze` 检查 Dart 代码。按功能运行 widget 测试，例如 `./scripts/flutter test test/ui_redesign_test.dart`。
- 用 `./scripts/flutter run -d chrome --dart-define=ENTRA_DEMO=true` 在独立示例工作区验证交互。验证登录、连接或权限时使用真实守护进程和隔离测试数据。
- 对照桌面和窄屏的实际渲染。聊天相关改动检查无会话、已有消息、输入草稿、发送或停止、切换会话与面板展开。触及的管理页同时检查滚动与键盘操作。
- 当守护进程通过 `ENTRA_WEB_DIR` 提供 Web 客户端时，用 `./scripts/flutter build web --no-web-resources-cdn` 构建到本工作区的 `apps/client/build/web`，再刷新该守护进程的网址。
