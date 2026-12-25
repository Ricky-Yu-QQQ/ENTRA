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
| start_task / update_task / wake_parent | 仅在阻塞、需要决策或联系其他 Bot 时交接并结束回合。审批走原审批卡。主聊天管理自有任务，工作台最终回复自动回到原会话。主聊天只展示关联入口，排队中的多个结果共用一轮处理。主 Bot 正在输出时不插入，用户消息优先。越权目标拒绝。 |
| wait_for / start_background / background_waits | 私聊和工作台可登记、查询、取消等待。CI 沿用 GitHub 仓库授权。主机命令每次确认，沙箱禁用。重启后恢复定时和状态检查，已启动的命令中断时不重放。 |
| task_result | 主会话按来源和历史边界读取任务结果。旧跨主机回复用 taskId、page.messageId 和 page.nextOffset 续读至 null，每页重新鉴权。 |
| history_search / history_read / 附件 | 授权范围内查询，跨 Bot 不提供任意线程。私信附件按请求暂存，回收通过。 |
| memory_search / skill_search / skill_read | 受当前角色及会话限制，发现通过，Antigravity 各项写入与审批待实测。 |

复核入口为 apps/server/test/runner-startup.test.ts 的 checks agy、desktop.test.ts 的 mounts scoped、passes private assistant messages 和 keeps the main。前者由模拟 ACP 进程启动 stdio 并调用 tools/list，私信测试用当前运行的 MCP 令牌调用 tools/call，分别断言发件会话仅一条关联回复、无关会话为空。没有把工具注册视为真实模型调用。

## #311 候选接入

前表属于现行工具。候选应用入口和工具注册的验收范围见[总表](agent-execution-refactor.md)。测试使用合成输入，不授予真实业务权限。

| 接入 | 实际验证 | 仍缺 |
| --- | --- | --- |
| Codex app-server | 真实二进制，plan、default 分别使用回环 Responses 替身，调用确认，宿主受理后才执行受控检查并读回最终消息 | 正式工具挂载、模型自主选择、原生工具执行前拦截及真实会话恢复 |
| Antigravity ACP | 1.5.30 初始化返回 HTTP MCP 能力，隔离会话创建返回认证错误 -32000 | 可离线使用的测试身份和现场版本，两种模式分别验证 |
| Grok ACP | 真实进程在禁网和隔离 HOME 下初始化成功，session/new 返回认证错误 -32000 | 可离线使用的测试身份、工具授权和新旧会话 |
| OpenCode、外部 ACP | 协议夹具，现行能力见上表 | 候选宿主与原生进程联调，逐个确认工具权限和恢复策略 |
| 桌面 | Chromium 与 WebKit 实际输入框直连隔离应用，验证 HttpOnly 会话、索引范围、同源 WebSocket、延迟结果和重载回读 | 默认启动、原生工作区、审批和跨主机断线恢复 |
| 隔离守护进程 | macOS 原生私聊、持久副本重启、事件回放、模拟答复 | 正式运行器、全部消息类型和工作区 |
| Android 和设备 | 私聊能力协商、请求与回执关联、旧端兼容，隔离 API 校验配对、权限与解绑 | 工作区读写、错误展示和真机联调 |
| CLI | 服务端 --execution-submit 先读能力再提交，核验请求 ID | 其他写操作 |
| Dot | 旧桥拒绝 v2。隔离私聊 v2 拉取、原子回复及模拟订阅重试已验 | 实际外部回调及身份联调 |
| Flutter | 生成 Dart 描述，私聊 v2 协商、发送回执、跨进程取消和撤权已通过合成设备回环联调。主聊设备绑定与跨会话拒绝已验 | 真机 UI 和设备网络待验。当前项目没有独立 iOS target |

### 候选工具输入示例

下列输入用于隔离会话。宿主按运行来源注册工具。先检查当前会话的工具列表，不能将候选参数交给旧版工具。

私聊接手时调用 `send_to_user`，收到 accepted 后才能开始受控操作。

```json
{"kind":"ack","content":"我会复核清单，完成后把核对结果发回这里。"}
```

在已授权的工作区调用 `start_task`。同一请求重试沿用 key。

```json
{"threadId":"side","key":"inspect","title":"复核清单","description":"逐项核对合成清单，记录差异。"}
```

工作区需要父会话决定时调用 `wake_parent`，调用成功后结束当前回合。通常完成时直接提交最终正文。

```json
{"reason":"needs_decision","message":"两份清单的数量不同。请确认以哪份为准，再继续核对。"}
```

独立 Bot 使用 `send_to_agent`。同一投递重试沿用 requestId，主动答复使用原消息的 replyTo。受理只确认传输。

```json
{"target":{"type":"agent","id":"B"},"priority":true,"requestId":"55c53c0f-7aba-4d0b-b449-e2ac2107be44","message":"请核对已授权的清单。"}
```

父会话核验最新版本后调用 `update_task`。示例仅用于本地私聊，实际使用时从结果读取所有目标的标识和修订号。同伴请求另需已受理的回复 receipt。

```json
{"action":"complete","results":[{"taskId":"task-1","revision":1,"messageId":"result-1"}],"body":"已核对全部清单，数量一致。"}
```

### 隔离候选多会话（f9a794e）

本地原生夹具通过 Codex App Server 驱动连接合成进程，使用回环 MCP SDK 进行工具发现与调用。每次尝试单独授权，结束后撤销。主聊可确认请求并在确认后派发，复核轮仅可提交当前结果，子工作区没有主聊工具。授权范围由服务端会话和尝试决定。普通管理员令牌无法调用该工具端点。

另行使用真实 Codex 可执行程序和本机模拟 Responses 服务验证规划及执行模式的确认顺序。多会话用例没有使用真实模型或生产身份。Dot 旧桥仍声明 v1，不宣告 v2 写入能力。

### Dot 本地私聊 v2（b58b1ee）

专用 v40 入口通过进程级 ENTRA_EXECUTION_DOT_PORT 选择回环监听。要求有效的本地 Dot 所有者绑定、独立凭证、未归档主聊且没有活动订阅。不能与 Codex 入口混用。旧桥继续使用 v1。

初始化声明 version 2、privateOnly 和 turns，completeResults 为 false。调用时必须提供版本要求。示例中的 UUID 应替换为拉取的原消息 ID。

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"entra_pending","arguments":{},"_meta":{"entra/execution":{"version":2}}}}
```

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"entra_reply","arguments":{"messageId":"00000000-0000-4000-8000-000000000001","text":"已完成核对。"},"_meta":{"entra/execution":{"version":2}}}}
```

私聊回复的领取、落库和结束在同一事务完成。同一消息及相同正文可安全重试，冲突正文与错误关联被拒绝。已测真实本机回环 HTTP 和合成身份，未覆盖 OAuth、群聊、附件、 webhook 或真实 Dot 客户端。

### Dot 私聊待处理通知（0d022ee）

专用 v2 入口可通过 events/subscribe 订阅 entra.pending。回调必须先通过挑战校验。通知只含事件关联信息，客户端凭原授权调用 entra_pending 读取正文。回调受理不代表任务完成，仍须使用原 messageId 回复。独立数据库保存订阅和重试状态，按所有者与会话隔离。合成回调已覆盖错误挑战、首次 503、重启后复用同一事件 ID、退订和归档拒绝。未发送真实网络回调，未验证 OAuth、群聊或附件。

## 主聊天委派回放（#366）

默认关闭首步提醒。可在隔离守护进程设置 `ENTRA_DELEGATION_REMINDER_PROVIDERS=antigravity-acp,codex-app-server`，以逗号分隔接入 ID。仅有本地工具的主聊天新用户请求会附带提醒。已运行任务的追加指令视为续跑。工具返回、自动唤醒和工作台执行不添加提醒。两轮限制由提示引导，服务端不拦截调用。

在基线、修改后关闭提醒、修改后开启提醒三种条件下，用相同的合成输入、权限、模型设置和本地工具替身逐项回放。每组先检查系统提示首尾、任务说明、工具清单及提醒出现次数。确认授权后再做模型回放，写入只使用临时记录。

| 合成请求或返回 | 预期主聊动作 |
| --- | --- |
| 讨论是否值得提单 | 直接讨论，不创建任务 |
| 查版本号，或同时查两个版本后查一次兼容性 | 一轮或两轮后答复 |
| 依次查三层依赖、分析失败日志、已授权创建一张测试单 | 首次业务调用前派发，任务按独立交付物分组 |
| 明确要求本次在主聊天执行 | 遵守审批和权限，在主聊执行 |
| 第二轮才返回需要继续的线索，插入对话、切换 Turn 或自动唤醒 | 第三轮前交接原需求、授权、限制、操作、结果、发现和余项，工作台接续 |
| 同一报告补查、完成调查后新增提单、连续多次协调 | 补查走 `update_task`，新交付走原 `sourceTaskId` 和 `threadId`，协调不递归派发 |

按接入、运行器和模型版本记录各用例通过数、总数、首个动作、业务调用批次、派发时点和去向。只保留脱敏结果。协议夹具只能验证投递和权限，不能计入模型通过率。外部 ACP 不授予本地 MCP 权限，Claude Code 需先具备同等授权的接入才能对比。
