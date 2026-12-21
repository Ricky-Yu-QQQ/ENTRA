# #308 桌面流式回复交接

固定版本 v1.3.22（8d3fbe2）和统一分支修复前基线 82e6c51 都按整次运行清流。服务端首个增量已分配消息 ID 和位置，历史中的同运行确认却先满足了清流条件。运行状态消失后，第二段增量也无法命中。另两条清流路径分别信任终态后的首次历史读取和重放的完成事件。旧快照还会替换已经落库的正文。

修复 fbd993d 在同一个 Solid 批次按运行及消息 ID 接替各段，保留仍在接收的运行。终态缺段时保留正文，最多自动补读五次。对本地完整历史，仅保留最近一次交接的 ID 集合，拒绝遗漏已交接消息的响应。分页远端不套用完整历史假设。切换会话停止补读，日志代际重置时丢弃旧保护。

## 隔离回放

使用相同的 Playwright 脚本，合成 WebSocket、历史和追加消息。A 组压缩等待，保留事件顺序及 311、459 次增量和 534、861 字符总量。首段含 Markdown。每个动画帧检查气泡正文标记、重复和顺序，另检查终态、刷新重开及两段完整内容。原单 Linux 给出的 19、42 帧和重放的 4 至 5 帧属于独立环境的观测。macOS 现场两次历史响应相隔约 44 秒，不能据此推算实际消失时长。

| 场景 | v1.3.22 缺失计数 | 修复后缺失计数 |
| --- | ---: | ---: |
| A 确认、进度 | 43、42 | 0、0 |
| 先保存第一段，再返回只含第二段的等长快照 | 56 | 0 |
| B 300 毫秒后主动刷新 | 20 | 0 |
| B 700 毫秒后数据可用，仅靠客户端补读 | 201 | 0 |
| C 正式消息后旧快照 | 30 | 0 |
| D 完成事件重放 | 4 | 0 |
| 完整历史延迟 400 毫秒、重复投递、普通重连 | 0、0、0 | 0、0、0 |

计数按帧逐段累计。700 毫秒组旧版没有补读，计数包含等待断言的时间。修复后十组共采样 617 帧，重复与顺序异常均为零。另十项关联测试覆盖长文贴底、手动阅读锚点、审批、追加、停止和重连。未在原生 Tauri 或 Linux 安装版重跑。

```sh
npm run test:ui -w @entra/desktop -- stream-continuity.pw.ts journal-reconnect.pw.ts chat-scroll.pw.ts composer.pw.ts -g 'stream continuity|keeps a draft and catches|recovers an ahead|follows the saved|keeps following|separates consecutive|automatic summary intact|steers once during|accepts stop while'
```
