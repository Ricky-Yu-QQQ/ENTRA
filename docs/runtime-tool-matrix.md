# ENTRA 接入能力核验（#251）

同一主机、同一 Bot 角色和审批策略，临时目录、隔离 PATH、模拟原生协议。表内“通过”指测试替身和真实本地 MCP 服务之间的验证。没有使用生产账号，真实模型自主选择工具、远端版本和超时后的网络恢复均待实测。

| 接入 | 新建 / 恢复注入 | 主聊天 | 群聊 | 自有工作台 | Bot 私信 |
|---|---|---|---|---|---|
| Codex App Server | 本地 HTTP，轮换通过 | 列举和调用通过 | 当前群受限 | 派发、进度通过 | 显式回复通过 |
| Grok ACP | 协商 HTTP，轮换通过 | 列举和调用通过 | 当前群受限 | 派发、进度通过 | 显式回复通过 |
| Antigravity ACP | 协商 HTTP，否则 stdio 转本地 HTTP，新建和恢复列举通过 | send_to_agent 可发现 | 同一权限过滤，待实测 | 同一权限过滤，待实测 | 正反向、同接入调用通过 |
| OpenCode ACP | 无本地 ENTRA 绑定，新建和恢复相同 | 缺失 | 缺失 | 缺失 | 不能用本地显式回复 |
| 外部 ACP | 外部配置不授予本地令牌，新建和恢复相同 | 缺失 | 缺失 | 缺失 | 不能用本地显式回复 |
| simulated | 无 MCP | 不支持 | 不支持 | 不支持 | 不支持 |
| Dot MCP | 外部桥接，原生会话恢复不适用 | 按桥接协议 | 按群授权 | 本地工具不适用 | entra_reply 绑定 messageId，待实测 |

L3 Docker 不注入本机服务。运行时与工具服务分别校验传输能力和当前授权。未声明 HTTP 的 Grok 会跳过可选服务。第三方自配工具不在本表中。无本地绑定不代表没有内联技能、提示或原生工具。

| 能力与来源 | 可核对的结果及限制 |
|---|---|
| local-run-tools 的 send_to_agent / get_delivery | 原发送线程查询 requestId，投递、执行、显式回复分列。仅原请求方可查询。回传用原 Bot 和 replyTo，同文 duplicate、异文 rejected。失败或无调用时不转发正文，查到 pending、failed 或 awaiting_explicit_reply。无需回复的通知不唤醒收件人。跨主机回执沿用 deliveryId。 |
| send_to_user / 群聊 | 当前会话的发布授权，群发受成员和目标校验。主聊确认失败重试去重通过。群聊和私信独立，群发不构成回执。 |
| start_task / update_task / report_workspace_progress | 主聊天管理自有任务，工作台最终回复自动回到原会话。主聊天只展示关联入口，排队中的多个结果共用一轮处理。主 Bot 正在输出时不插入，用户消息优先。越权目标拒绝。 |
| wait_for / start_background / background_waits | 私聊和工作台可登记、查询、取消等待。CI 沿用 GitHub 仓库授权。主机命令每次确认，沙箱禁用。重启后恢复定时和状态检查，已启动的命令中断时不重放。 |
| task_result | 主会话按来源和历史边界读取任务的最终执行结果，最多 4000 字符，完整内容按需查看工作台。 |
| history_search / history_read / 附件 | 授权范围内查询，跨 Bot 不提供任意线程。私信附件按请求暂存，回收通过。 |
| memory_search / skill_search / skill_read | 受当前角色及会话限制，发现通过，Antigravity 各项写入与审批待实测。 |

复核入口为 apps/server/test/runner-startup.test.ts 的 checks agy、desktop.test.ts 的 mounts scoped、passes private assistant messages 和 keeps the main。前者由模拟 ACP 进程启动 stdio 并调用 tools/list，私信测试用当前运行的 MCP 令牌调用 tools/call，分别断言发件会话仅一条关联回复、无关会话为空。没有把工具注册视为真实模型调用。
