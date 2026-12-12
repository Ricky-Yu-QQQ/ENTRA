# Bot Studio

ENTRA 桌面端和原生 Android 共用这个目录里的球形 Bot 渲染器。也可以单独打开画室，预览各个造型和动作。

从仓库根目录执行以下命令。新检出先用 Node 24 运行 `npm ci`。

```sh
cd apps/desktop/tools/bot-motion
node build.mjs
open build/Bot-Studio.html
```

Three.js 使用仓库锁定的版本，由工作区的 esbuild 打包，保留 MIT 许可。可以把生成的单个 HTML 文件复制到其他设备，在支持 WebGL 2 的浏览器中离线打开。页面不加载远程素材。

## 操作

- 画室默认展示「纯色斜望」。桌面和 Android 统一使用斜望眼，读取旧形象时也沿用这一眼型。工作台待机时会眨眼、跟随鼠标，思考和执行时可播放随机动作。画室和编辑器的大图预览在待机时也可试播动作。
- 轻点球体触发回弹，横向拖动查看侧面和背面。选择预设后仍可分别切换形状、颜色、材质、眼镜和配饰。
- 可选短绒、长绒和纯色。纯色款搭配扁平配饰，绒毛款搭配立体配饰。可选石墨耳机、奶白耳机或无配饰，眼镜独立选择。切换材质不会改变配饰款式或镜框间距。
- 点击单个动作可重播或打断当前动作。「连续演示」轮播全部状态。开启系统的减少动态效果选项时，首次打开将暂停。
- 「随机动作」默认开启，在待机、聆听、思考和执行时从「动作库」中抽取短动作。每轮打乱顺序，选中多个时，相邻两轮交界也会避免连着播放同一项。手动切换状态会打断当前动作，出错、休眠、待确认、完成、转圈、变形和连续演示期间不插入随机动作。
- 「动作库」可勾选 16 个动作，设置两次动作之间的等待时间（默认 3–6 秒）。浏览器允许本地存储时会记住开关、勾选和间隔。清空后不再抽取。播放键可单独预览未勾选的动作，点击「随机来一个」仅从勾选项中抽取。若当前状态不能穿插，手动预览会回到待机。
- 「导出 PNG」保存当前姿态的 1536 × 1536 透明头像。舞台背景、落影和状态提示留在预览页。
- 24、40、64 px 预览共用当前帧，单位是 CSS 像素。

## 状态接口

在页面控制台调用 `window.botStudio.setState('thinking')`。可用值为 `idle`、`listening`、`thinking`、`working`、`waiting`、`success`、`error`、`sleep`、`spin` 和 `morph`。`getState()` 读取当前状态，`getLook()` 返回外观副本。画室里的状态由演示控制。

`getPool()` 返回勾选的短动作 ID，`getTrick()` 返回当前短动作 ID 或 `null`。`playTrick()` 手动随机抽一次，`playTrick('flip')` 预览前空翻。短动作使用同一套模拟时钟，暂停时计时也会冻结。

`motion.js` 复用旧画室的 Spring，按 120 Hz 固定步长更新姿态。`outlines.js` 读取旧画室的轮廓缓存。身体表面和绒毛共用形变权重，眼镜、头带和耳罩随三维模型一起转动。参考了 [grok-icon-study 的动效研究说明](https://github.com/blessonism/grok-icon-study) 和 [Dots 的公开形象](https://openai.com/index/introducing-dots/)，本目录不包含它们的代码、角色素材或提取数据。

## 客户端

桌面端的 `src/avatar.tsx` 按需加载 `portrait.js`。每个窗口只有一个 WebGL 场景，静态头像命中缓存时直接复用画面。Android 的 `bundleAvatars` 任务用同一个模块生成 APK 内的 `assets/avatars.html`。Compose 通过本地 WebView 请求透明帧，隐藏或退到后台时停止请求。无法使用 WebGL 2 时两端分别回退到 SVG 和原生画布。

新建和编辑入口都会把形象写入 `avatarDesign`。未设置 `tricks` 时可抽取全部 16 个动作，空数组表示一个也不抽。`trickInterval` 为 `off` 时停止自动抽取并保留勾选。默认间隔为 3 到 6 秒。

助手列表、聊天顶栏和助手资料显示同一个 Bot 的整体状态，优先提示需要确认的会话。开始运行时思考，产生文字、工具调用或界面后切到执行。完成或出错后短暂保留表情，取消或开始重试会打断当前动作。离线或助手暂停时休眠。

输入框左上方的小头像只跟随当前会话。思考和执行时显示一行摘要，优先取正在进行的步骤名称，尚无步骤时摘取同一次运行的用户消息。等待批准、停止或结束时整行收起，不为其他会话的后台任务占位。

## 验证

构建后在本目录运行 `node verify.mjs`。如缺少测试浏览器，先用工作区 Playwright 安装 Chromium 和 WebKit。测试会检查弹簧过渡、动作轮播与打断、出错和休眠的宽高比、随机抽取去重、勾选与恢复、外观重置、触摸和鼠标交互、减少动态效果、离线加载与桌面 PNG 导出。截图写入 `build/`。


执行 Android 的 `:app:assembleDebug` 后可以在本目录验证 APK 内的离线渲染器。脚本用 Chromium 测试打包结果和小尺寸动画，把对照图写到 `build/android-portraits.png`。设备上的 WebView 和 Compose 联调仍需真机或模拟器。

```sh
node verify-android.mjs ../../../android/app/build/outputs/apk/debug/app-debug.apk
```
