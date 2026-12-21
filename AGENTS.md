# ENTRA 开发约定

## 开始修改前

先用用户的语言确认要解决的具体问题。阅读对应模块、调用方和已有测试，复用同一行为的实现。改动涉及多个端时，一并检查它的读取、写入和逆向操作，例如配对与撤销、发送与取消、切换运行器后恢复对话。交付时说明实际验证的入口、结果和仍需验证的部分。

[架构说明](docs/ARCHITECTURE.md) 描述产品边界。桌面端使用 `apps/desktop` 的 Tauri、SolidJS 和 CSS，启动与打包见 [桌面端说明](apps/desktop/README.md)。Flutter 改动还应阅读 [客户端约定](apps/client/AGENTS.md)。项目内可复用的 AI 技能统一放在 `.agents/skills/`，Claude 通过 `.claude/skills` 读取同一份内容。

桌面界面采用 Stitch 的[深色设计](DESIGN.md)和[浅色设计](DESIGN.light.md)。

## 数据与模块边界

- 修改桌面和 Android 共用的工作台功能时，对照 [Android 原生工作台](apps/android/README.md) 一起检查入口、状态和交互。栏目与头像色值复用 `packages/contracts/workbench.json`，手机布局遵循 [Android 设计](DESIGN.android.md)。交付时说明两端验证结果和保留的差异。桌面 `v*.*.*` 发版仅在 Android 相关文件发生改动且配置了签名 Secrets 时构建并发布正式版 APK；无改动时沿用上一版 `android-latest.json`，不会触发 Android OTA。
- 修改桌面工作台或它调用的接口时，先读[桌面开发约定](apps/desktop/AGENTS.md)。Tauri 与浏览器共用 SolidJS 页面，守护进程请求统一走 `apps/desktop/src/api.ts`。新增原生命令要一起更新 Rust 注册、窗口权限和前端调用方，只授权给需要它的窗口。
- `packages/contracts` 定义跨端模型。修改契约时同步检查 TypeScript 校验、Dart 描述和已有数据的默认值，运行 `npm run gen:contracts` 并检查生成的差异。
- `packages/storage` 管理 SQLite 和本地文件。迁移须覆盖已有数据和空库初始化，保留用户的身份、历史消息、记忆、文件与授权关系。
- `packages/core` 管理 Agent、任务和事件，`packages/cognition` 管理记忆与技能，`packages/providers` 封装运行器。切换模型或重连后仍使用原有 Agent 身份。任务状态以服务端记录为准。
- 在 HTTP、WebSocket、设备和 CLI 边界校验外部输入。设备令牌、配对码和运行器凭据只交给需要它们的适配器。日志、截图和测试样本使用脱敏数据。
- 联调时确认工作目录、实际端口和数据目录。复用目标进程，使用独立数据目录测试有写入的流程。停止临时服务时只操作本次启动的进程。

## 开发与验证

- TypeScript 工作区使用 Node 24、npm 和根目录的 `package-lock.json`。新检出运行 `npm ci`。从源码启动守护进程用 `npm run dev:server`。
- 按改动范围运行检查，例如 `npm run typecheck -w @entra/server` 或 `npm test -- packages/contracts/test/contracts.test.ts`。格式化只针对本次修改的源文件。
- 自动化测试启动原生运行器时，将 `PATH` 限定在该用例的临时目录，使用测试提供的可执行文件。
- 通过用户实际操作的入口验证改动。测试异步行为时等待事件或完成状态，覆盖失败、重试和已有数据。UI 改动保留可对照的实际画面，截图放在忽略的构建目录。
- 修复类型和静态检查揭示的问题。确实需要放宽规则时，说明具体的边界与原因。让命名和类型表达行为，注释记录容易误改的约束。用户明确要求时再提交、推送或开 PR。
- 提单与提 PR 遵循 `.github/ISSUE_TEMPLATE/` 与 `.github/PULL_REQUEST_TEMPLATE.md`。
- 提 PR 前可运行 `npm run check:pr` 做按改动范围的本地预检；改动桌面 UI 默认值、样式或共享交互后，应运行 `npm run test:desktop-ui:coverage` 核对旧断言和覆盖率门槛；合并 `main` 后复跑受影响套件再推送。
