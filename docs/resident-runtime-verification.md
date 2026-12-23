# 工作区模型选择核验

复现入口为 `npm test -- apps/server/test/desktop.test.ts -t 'uses persisted workspace'`。隔离守护进程使用临时模型目录和登录夹具。断言读取 StdioRpc 请求，不读取用户真实凭据。表中的模型名均为夹具 ID。原生服务实际路由未知。

| 来源与执行主机 | 操作 | 保存值与会话覆盖 | 驱动侧证据 | 结果 |
| --- | --- | --- | --- | --- |
| 本机 | 新建 side 后显式切换 | codex-deep high → codex-fast | turn/start 的 effort 从 high 变成缺省，切换后历史可追溯 | 通过 |
| 本机 | 修改主聊默认 | 已绑定工作区维持 fast，清除覆盖的工作区跟随主聊 | 前者 session 复用，后者新建且 turn/start 使用 medium | 通过 |
| 本机 | 保存默认值后重启 | 独立会话保留 fast | 重启前后原 sessionId 一致 | 通过 |
| 本机 | 重启后归档、重开并再次提问 | 保留独立 fast | 复用之前的 sessionId，turn/start 未携带其他工作区的 effort | 通过 |
| 本机 | 从分支交接 | 默认 codex-deep | thread/start.model 为 codex-deep，读取源历史 | 通过 |
| 本机 | 调度业务任务 | 显式 grok-deep high | session/set_config_option 分别携带 model、reasoning_effort | 通过 |
| 本机 | 第三种运行器 | 新建工作区使用 gemini-4-hydrogen | Antigravity session/set_config_option 命中该值 | 通过 |
| 本机 | 模型缺失或不支持推理等级 | 保留原设置 | 更新接口返回 400 | 通过 |
| 本机 | 原生模型返回不可用后在原工作区重新提问 | codex-deep high，主聊是 medium | 失败原因记录于原任务，重试的 turn/start.effort 为 high | 通过 |
| 桌面源主机 → 配对执行主机 | 切换、提问、重开 | 从 codex-fast 改为 codex-deep high，覆盖只存于执行端 | 运行器夹具返回 codex-deep:high，模型列表离线时重开仍展示已选项 | 通过 |
| 桌面源主机 → 配对执行主机 | 选择目标机缺少的模型 | 原覆盖保持 codex-deep high | 目标机返回 400 和 unavailable，未发起新推理 | 通过 |
| 本机 | 无工作区覆盖的旧记录 | runtimeOverride 为空，保留 Bot 身份 | 清空覆盖后发往 codex-deep medium。旧库升级另由历史套件核对 | 通过 |

远端桌面入口为 `apps/desktop/ui-tests/workspace.pw.ts` 中的 `sets and runs a remote workspace model through the owning daemon`。同机启动两套独立守护进程并配对。委派入口由 `desktop.test.ts` 的 `lets a running Bot find and delegate` 另测，检查远端任务、回执和用量归属。该用例不证明三家真实服务在另一台物理主机上最终选用的模型。
