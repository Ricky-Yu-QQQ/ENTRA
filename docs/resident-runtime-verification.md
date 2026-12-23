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
| 远端 | 委派、目标模型下线 | 未记录实际请求 | 需用远端运行器夹具补验 | 未验证 |
| 本机 | 失败重试、旧库缺省、桌面设置控件 | 未逐项抓取最终请求 | 不能从重启测试推断 | 未验证 |
