# 执行与业务任务分离的切换验收

[总设计 #311](https://github.com/Ricky-Yu-QQQ/ENTRA/issues/311) 第 9 节。普通守护进程使用 v41。#328、#329 已合入，#346 补充启动保护与运行中纠偏。见 [v1.3.24 至 v1.3.25 的升级基数和子单结论](https://github.com/Ricky-Yu-QQQ/ENTRA/issues/311#issuecomment-8016851937)。

## v41 启动和恢复

1. 停止旧进程并保留原数据目录。首次演练使用隔离副本，包含数据库、附件和会话依赖。不要把 v40 测试副本覆盖到原目录。普通入口拒绝 ENTRA_EXECUTION_SANDBOX=1 和带 execution.sqlite 的目录。
2. 使用 Node 24 运行 `node --import tsx scripts/preflight-execution.mts 数据目录`。命令只读打开源库，在临时副本预演旧库升级。已是 v41 时检查核心结构、完整性和外键。预检只覆盖数据库，完整的文件核对在正式升级的备份阶段执行。v39 先检查未排空的执行、审批、等待、旧委派、未确认投递和外部动作。只有符合检查点约束、尚未尝试且无租约的排队聊天允许随迁。拒绝时回到原版本核对未决项，不能手工改状态或重放不明副作用。
3. 非空旧库在数据目录生成 .pre-upgrade-*.verified 快照。核验数据库完整性、外键、计数和引用附件后，在事务内再次检查未决工作、迁移并提交 v41。备份包含敏感数据，需限制访问并单独保护外部凭据和原生会话目录。升级前失败时核对旧版本号和原记录再恢复旧进程。
4. 升级后沿原会话核对消息、选择、附件、运行器身份和请求 ID。新写入发生后如需停机，隔离调度并保全整个新目录与副作用凭证。按请求和回执逐项对账，保持只读并前向修复。禁止直接用旧快照覆盖新写入。
5. CLI 先探测旧 v2，收到 404 后才探测 /api/runtime/capabilities。桌面、Android 和 Flutter 按连接缓存能力，先探测 /api/runtime/capabilities，仅收到 404 时探测旧 v2。重连或更换授权后重新协商。两次 404 才按旧客户端方式处理，CLI 不回退到无回执模式。拒绝错配回执，核对原请求后再决定是否重试。

## 停机对账

对 v39 及更早版本升级后已有写入的目录，停止当前进程后运行 `node --import tsx scripts/reconcile-execution.mts 数据目录 .pre-upgrade-XXXXXX.verified`，用实际快照目录名替换示例。命令获取守护进程锁，保全 v41 数据库和引用附件，在独立 .recovery-*.verified 目录写入 reconciliation.json。仅输出差异计数和待核对数量。current 与 previous 分别是新旧投影独有的行数，修改一条记录会在两列各计一次。需在隔离环境按原请求、结果、授权和外部回执逐项核对。工具不会执行降级、恢复运行器或重放消息。早于 v39 的基线由对账工具在临时副本自动迁移后比较。保留原始快照。

## 交互与验收边界

- Routine 在隐藏的专属自动化线程运行。保留线程、Turn、Run 和输出关联以便恢复与审计，普通会话列表不展示该线程。检查执行历史时应能追溯到原 Routine。
- 首次回执前允许查询。写入或删除记忆、订阅或取消在线通知、登记或取消等待、派工均要求先在原会话确认。回执和消息同一事务提交，首次回滚后可换措辞重试一次。已确认的回执不可改写。
- 工作区执行完成后进入待验收。原会话按任务、版本和结果消息明确验收后才显示已交付。群聊派发、补充要求保留原有时间和标签。取消待验收项目保留执行证据，停止催办。私密同伴任务要等原发送方收到回信，再通知任务完成并按策略归档。
- 历史附件按授权线程和历史起点检查，按文件名搜索后可使用 read_attachment 分页读取。更新任务与工作区消息可携带当前会话已授权的附件。重试跨主机回信时重新检查文件范围。

## 确认与运行器边界

| 入口 | 执行前约束 | 验证环境 |
| --- | --- | --- |
| Codex、Antigravity、Grok 经 ENTRA MCP | 受理原回合确认后才放行建单、派工、工作区修改、连接器、后台作业和计划写入。失败重试复用同一发布键 | 隔离驱动替身 |
| 工作区、内部私信、结果验收和定时唤醒 | 按来源选择接收方，内部验收禁止向用户会话输出正文 | 隔离双进程 |
| 运行器自带命令、文件工具 | Codex 与 ACP 通过权限请求回调检查首次确认。无人值守、已自动授权或只提供事后事件的模式无法拦截。检查 /api/runtime/capabilities 的 nativeActionGate、unattendedNativeActions 和 unmountedMcp。需要强制确认时，使用每次请求权限的模式并确认已挂载 ENTRA MCP | 保留真实运行器验收 |

## 检视与验收

普通路径运行 `npm test`，只用普通守护进程和 v41 的结果验收切换。历史夹具单独运行 `npm run test:historical`。所有写入场景都使用隔离数据目录。

| 范围 | 复验入口 | 通过条件 |
| --- | --- | --- |
| F-01、02、12、13 | `packages/storage/test/execution-cutover.test.ts`、`apps/server/test/server.test.ts` | 空库和已有库重启一致。Turn 调度、Run 记录尝试，旧视图只读。静默例程仅保留运行记录，审批仍可打开。被拒绝的预检不复制附件 |
| F-03、04、18 | `apps/server/test/desktop.test.ts`、`dot-mcp.test.ts` | 重启后仍能引用旧消息和纯文件消息，派工或回复只传授权文件。长消息保留尾标。越界输入明确拒绝 |
| F-05、06、14 | `packages/core/test/local-review.test.ts`、`apps/server/test/background-waits.test.ts` | 验收匹配任务、修订和结果消息。追问及旧结果不能关单。all 可收集待审结果，success 与依赖等待正式交付。失败后可在原范围重新领取 |
| F-07、08、15、16 | `apps/server/test/desktop.test.ts`、`background-waits.test.ts`、`packages/contracts/test/channel-routing.test.ts` | 分开核对确认、进展、最终答复和失败。检查原生回调、只读连接器和工作区审批。侧聊不会要求调用未提供的工具 |
| F-09、10、17、19 | `apps/server/test/workspace.test.ts`、`peer-mail.test.ts`、`desktop.test.ts` | 双守护进程下旧承诺可交付，新自动委派拒绝。撤权后不可继续领取。检查接收方主聊、事件、任务和文件权限。交接后取消不唤醒父会话，恢复在原工作区继续 |
| F-11 | `npm run test:desktop-ui:coverage`、Android 单元测试与 lint、`./scripts/flutter test` | 核对探测失败、取消、排队、追加和回执身份。待验收不能当作已交付 |

保留真实双机、手机和原生运行器矩阵。记录每端版本、原请求、停止、恢复、权限、验收及取消结果。不得在记录中粘贴设备令牌、运行器凭据和原始私聊。#327 单独排期。

Antigravity 真机复验时启用权限确认，先在原会话调用 `send_to_user(kind=ack)`，确认只产生一条回执，再执行需授权的操作。若 ACP 发出权限回调，核对已挂载的 ENTRA 服务、工具名及 `rawInput.variant` 是否为 `UseTool`。若未发出回调，单独记录实际回执与后续权限结果。取消后旧回调必须失效，未挂载的服务不得借用放行规则。只留脱敏字段，禁止采集回执正文和原始参数。

## 配对重连与关闭条件（基线 b3b1487）

运行 `npm test -- apps/server/test/workspace.test.ts -t "recovers a quoted"`。在同一台机器上用两个独立目录启动普通服务，配对后让模拟运行器停在待审批，在发送端排队一条带引用和附件的消息。关闭发送端，用原目录重新启动并等待重新上线。修复前队列回读缺少引用目标。复验时核对以下结果。

- 原 Run 仍待审批。首次分页与无新消息的增量请求返回相同队列。仅在当前会话可见范围内提供引用 ID 和可选分段索引，不传检查点引用原文。
- 原请求重试返回相同回执，去掉引用后复用请求 ID 返回 409。通过配对接口下载附件并比对原字节。
- 停止原 Run 后队列清空，历史仅增加一条对应用户输入，引用和附件 ID 保持不变。

### 1cb4a68 本地复验（macOS 26.7.3 arm64，Node 24.22.1）

上述重连用例通过。复核消息路由时，确认传给队列的可见 ID 集合来自隐私过滤后的同会话历史，分页与增量裁剪不改变授权范围。此次改动只补充回读字段，未调整客户端显示、持久化格式或重放规则。

| 入口 | 结果与边界 |
| --- | --- |
| 服务、契约和存储 11 个文件 | 首轮 135/143 通过。8 项状态或结果断言失败，涉及群聊、待审批、后台任务、转发和设备撤权。以 `--maxWorkers=1` 复测相关 9 项全部通过 |
| 桌面服务、Dot、等待、业务验收和路由 5 个文件 | 首轮 24/45 通过。桌面服务 14 项整例超时、7 项运行状态或响应等检查失败。串行复测相关 22 项全部通过。两组复测逐名覆盖原失败项，未放宽时限或断言。运行器为测试替身 |
| Android 1.3.3（9） | Gradle 离线测试（单 worker），UiAlignment、MobileWorkspace、RemoteChatCatchup、JournalCursor、WorkspaceCache、PairingFlow、MessageTranscript 共 32 项通过，无跳过。覆盖配对、审批身份、重连补读、历史引用和附件规则。未验证实体手机界面 |
| 原生 Codex 0.180.0-alpha.5.1 | 禁用网络，使用临时空白主目录，经 CodexAppServerDriver 完成握手和只读线程创建。返回 `auth_required`，未运行模型回合或真实审批。未使用宿主凭据 |

[#236](https://github.com/Ricky-Yu-QQQ/ENTRA/issues/236) 已按模型配置方案关闭。[#319](https://github.com/Ricky-Yu-QQQ/ENTRA/issues/319) 已归档 Linux 原生窗口模拟双流逐帧对照。两者不再等待子单处理。统一候选仍需独立复审，并在真实双机和移动端使用实际运行器复验。按端记录候选 SHA、系统、客户端和运行器版本、断线点、审批决定、引用分段、附件字节比对结果、唯一交付回执及归档后可见性。使用合成内容和本轮匿名编号，另记撤权后拒读和旧审批失效结果。缺少实机证据时保持 #311 开放。

## 历史记录（v40，以下命令和启动说明不适用于当前守护进程）

## 两个入口的边界

默认 createEntraServer 继续使用现行数据库、调度器和工具。显式注入 execution 才会在创建旧文件存储之前返回独立的应用实例。候选入口要求 v40、原始私聊范围和回环来源。注入测试使用内存库和临时凭证，守护进程隔离模式使用持久副本和独立的本地身份。私聊与同伴使用不同凭证。宿主负责声明允许的工作区、同伴身份、代次、审批、定时触发证据和运行器。客户端的请求体不能自行指定这些权限。

私聊提交按请求 ID 保存原文、Turn 和输入。运行尝试使用独立 Run ID，取消时只能命中当前尝试或其原请求。确认消息写入当前会话后才允许受控业务动作。工作区结果由父会话验收，原文不随业务状态写入用户主聊。向同伴交付前须取得与目标、回复内容匹配的受理凭据。收到过期结果、失去权限或副作用不明时不得推定已完成。隔离入口一旦调度异常暂停接单，需核对执行凭据。

显式指定 webDir 后，隔离应用通过临时 PairingService 身份、LocalAuth 会话和受限静态文件目录向同源浏览器提供一个私聊。桌面测试直接读取当前会话索引、提交输入、监听 /ws 和重载历史。未启用默认桌面启动切换。群组、记忆、更新和用量等附属页面尚未接入。

## 相对冻结版 35ecf69 的复验范围

| 提交 | 证据与边界 |
| --- | --- |
| d40503e、8bef1ca | 消息和 EventJournal 在同一事务提交，故障注入时两者同时回滚。共用正式 WebSocket 回放逻辑，隔离端按当前会话、代次、授权及可见消息复核。桌面检查用户输入、确认与答复各一帧，重载无重复。 |
| 4126a9d、de20362 | 显式配置轮询后，RoutineScheduler 把到期时刻和输入共同提交。更新失败时不丢时刻、不调用运行器。两个受控工作区同时等待时可独立处理新的主聊输入。 |
| c4f8e93、7a547a6、55cc6e9 | 接收端在内存库提交后丢弃首条 HTTP 回执，5622 单元消息以同一 ID 重试且仅执行一次。原协议补证回复绑定 actionId，空终态和后台通知不满足消息等待。对要求答复的成功任务，只有对应的答复落库后才确认结果。 |
| 4902c7d | 本地工作区、父会话审阅、用户下载分开授权。按已关闭交付索引取文件，复核内容摘要。拒绝等长替换、撤权和无关 ID。跨主机文件仍关闭。 |
| 57a342a | 启动核实 v40 与外键开关，未知或存活的在途执行暂停。仅在宿主确认安全、进程死亡且租约已过期时重试。已验证同一内存库重建应用，未验证真实进程回收。 |

通信复现使用独立的原委派和补证 ID。原委派迟到消息不结束补证等待。e451470 的委派和等待模块与冻结候选都将无正文终态当成 reply，同时按原委派主键拒绝补证显式回复。修复后覆盖状态先到、答复先到、重放、冲突、错误主机、空终态和自动返回。测试只能确定本地处理缺陷，无法推断远端是否生成了正文。旧记录中已被当作正文保存的通用通知未做追溯改写。

## 阶段和提交

| 阶段 | 主要提交与单号 | 证据 |
| --- | --- | --- |
| A | #312 9484eae、8dba16f，#313 d23eb70、266f7ed、bcbc69f、059df24，#317 ace87c6、e8bc00c、7d6f6b1、99b098a | [契约和离线升级](execution-phase-a.md) |
| B | #303 5eaeccc，#312 57c3383，#314 2b11306 | [调度、授权和关闭](execution-phase-b.md) |
| C | #305 90fe1df，#297 56cd3ac，#300 9a62a22、28462c2，#302 d601646，#315 4ea3ac6、582088e，#317 0966589、8e4f014 | [通信和交接](execution-phase-c.md) |
| D | #316 d3afe48、b37afdc，#236 dec3ffc，#309 ecbb1cd、9c55a21，#310 e00fcf7 | [来源提示、真实进程与桌面](execution-phase-d.md) |
| 桌面回归 | #308 fbd993d、9ac490e，#319 29fa12b | [消息交接](stream-continuity-308.md)、[阅读锚点](stream-reader-319.md) |
| #311 联调 | d044e7e、4b3a208、fe64509、a7c40d5、895eeb6、0597e73、aa939b4、e8c987d | 私聊、桌面、Codex、双实例、审批与定时、长度错误、进程中断 |

## 验收矩阵

| 第 9 节场景 | 隔离证据 | 放行前缺口 |
| --- | --- | --- |
| 追加、撤回、模型、审批 | turn-runtime、chat-followups、execution-app 验证确认追加、撤销、过期尝试、重建应用后同 Run 审批恢复、重复恢复拒绝、取消后忽略迟到回答 | 候选 HTTP 已支持排队和领取前撤回。运行中原生追加确认、切换模型、审批 UI、停止外部进程未贯通 |
| 并行及用户抢先 | review、execution-runtime 验证按修订和消息 ID 验收、晚到结果、失败重试及交付去重。execution-app 在子工作区执行期间保持待处理，核验后主聊仅出现交付文案 | 并行合成工作区和抢先主聊已验证，仍需并行真实运行器及多目标客户端复核 |
| A→B→工作区→B→A | execution-pair 用两个真实 HTTP 监听端和独立内存库，重复请求只执行一次，B 主聊无内部结果，A 无镜像任务。execution-mail 覆盖确认丢失和撤权 | 候选连接使用预置身份和回环密钥。正式配对目录、跨机器断线重连及文件传输待接通 |
| 交接、取消和完成 | review、execution-runtime、execution-app 核对持久化交接、同修订恢复、取消、迟到内容隔离 | 子进程停止、原生会话和真实副作用的三方竞争未实测 |
| 字段与长结果 | fields 覆盖各字段 N−1/N/N+1。execution-app、execution-pair 检查超限时不落库。execution-runtime 检查 32000 单元原文和末尾换行，旧结果按消息 ID 续读 5622 单元 | 真实模型完整上下文容量、跨端文件权限及旧端协商待验证 |
| 自动化、重启和旧群 | execution-app 在宿主确认到期后按事件去重，无变化不回复、不建任务。存储和旧守护进程覆盖回执、计时恢复与群聊 | 隔离轮询已验证，关联目标的定时规则、旧群排空和整机重启后未知操作对账待验 |
| 离群、撤权、离线和旧版 | workspace、collaboration、desktop 使用旧配对服务。execution-mail、execution-protocol 验证候选撤权、回执、旧能力拒绝 | 候选指定群路由和真实成员授权、跨版本重连与跨端回执展示待接通 |

## 双机复验条件

在双方都确认的隔离隧道上，只转发专用回环端口。每端使用新的内存库和一次性身份，不沿用工作区配对。接收端测试进程在 ready 前调用 `dropFirstReceipt(app, db, requestId)`，只对该 ID 的第一条已受理响应断开连接。这个函数位于测试目录，生产请求无法打开此行为。保留无故障对照组。

1. 发送 5622 个 UTF-16 单元。对照组首次应为 accepted。故障组发送端看到 unknown 时，接收端应已有一条关联输入。
2. 以相同请求 ID 和正文重试，确认 accepted、单次执行、单次交付。改变正文或伪造来源应被拒绝。
3. 结束原委派后追加独立的补证请求。原任务的迟到消息和无正文终态都不能结束消息等待。补证答复先到和后到各测一次，核实返回的 requestId 和 result_ack 均属于补证，主聊不含工作区原文。
4. 候选协议和旧委派协议分开验收。第 3 步使用正式委派服务。双机复验后关闭临时监听、销毁身份并核对工作区无新增数据文件。

## 恢复、回退和复跑

合成空库、v38 与 v39 投影均由测试生成。execution-crash 在独立子进程的 WAL 库上于版本提交前后直接退出。重新打开时分别核对 v39 无候选表和 v40 不降级，检查旧写入口拒绝、完整性、外键和对照记录。execution-upgrade 覆盖历史关联、占位引用、未确认回执及无新写入的备份恢复。占位只证明引用和可达性。另已在授权的 v38 脱敏投影上完成升级、中断恢复、旧版拒写和无新增写入回退。未检查附件正文或执行真实投递。已有新写入时先冻结调度、保留增量和外部凭据，逐项核对，未验证无损恢复前保持只读。

使用 Node 24，在独立检出内运行以下命令。Codex 测试只使用临时 HOME、受限 PATH 和回环 Responses 接收端。

```sh
npm ci --ignore-scripts
npm run gen:contracts
git diff --exit-code -- apps/client/lib/contracts/entra_contracts.g.dart
npm run typecheck
npm test -- --maxWorkers=3
ENTRA_TEST_CODEX="$(command -v codex)" node --import tsx --test apps/server/test/execution-codex.integration.mjs packages/providers/test/codex-checkpoint.integration.mjs
npm run test:desktop-ui:coverage
```

Linux 需要隔离的 X11 与 D-Bus 会话、WebKitGTK 2.52.6 和本次构建的 Tauri 窗口。先运行 `npm run test:desktop-linux -- --case local-stream-scroll` 验证基础滚动。再按 #308 和 #319 的记录分别回放历史交接及双流工具组场景，关闭加速合成，保留屏幕逐帧、锚点和滚动写入三组独立证据。基础脚本没有覆盖这两单的全部原生场景。

尚未实现的统一切换包括默认调度入口、全部消息类型和事件接入、完整旧协议排空、CLI 的其他写操作、移动端及 Dot 的完整候选读写、运行中副作用恢复与跨主机权限接线。验证环境还需两台允许互相投递合成消息的隔离主机、独立运行器测试身份与移动设备。以上条件达成前保留一个草稿入口，禁止将单项 CI 当作统一分支检查。

## 统一评审入口

核对时 main 为 e451470。以下六个 PR 的头提交都已包含在本地统一分支，自动合并均关闭。每次旧 CI 各有 7 项成功，Android 单测和 lint 跳过。#318 已合入 main。保留现有提交和分支历史，统一分支尚未推送。

| PR | base ← head | 提交 | 已触发 CI | 状态 |
| --- | --- | --- | --- | --- |
| #320 | main ← phase/312 | 8dba16f | [50779753152](https://github.com/Ricky-Yu-QQQ/ENTRA/actions/runs/50779753152) | 唯一草稿 |
| #321 | phase/312 ← phase/313 | 059df24 | [50780157164](https://github.com/Ricky-Yu-QQQ/ENTRA/actions/runs/50780157164) | 已关闭 |
| #322 | phase/313 ← phase/317 | 99b098a | [50780370317](https://github.com/Ricky-Yu-QQQ/ENTRA/actions/runs/50780370317) | 已关闭 |
| #323 | integration/311-phase-a ← phase-b/303 | 5eaeccc | [50782085227](https://github.com/Ricky-Yu-QQQ/ENTRA/actions/runs/50782085227) | 已关闭 |
| #324 | phase-b/303 ← phase-b/312 | 57c3383 | [50782093039](https://github.com/Ricky-Yu-QQQ/ENTRA/actions/runs/50782093039) | 已关闭 |
| #325 | phase-b/312 ← phase-b/314 | 2b11306 | [50783546664](https://github.com/Ricky-Yu-QQQ/ENTRA/actions/runs/50783546664) | 已关闭 |

## 本地结果

代码 e8c987d，Node 24。契约重生成无差异，工作区及 UI 测试类型检查通过。Vitest 58 个文件、524 项通过，dot-login 的 Windows 专项跳过。Codex 两种模式各有原生工具调用及应用回读两项，共 4 项通过。[能力矩阵](runtime-tool-matrix.md)中的 5 份候选输入经对应 Schema 校验。

Chromium UI 全套 221 项通过，行覆盖率 97.1423%，分支 85.2741%。macOS 初次锁屏时，页面完成加载且按钮匹配，WKWebView 隐藏，focusWindow 失败。解锁后在 c4f8e93 上沿用已有原生测试壳和重新打包的默认守护进程，4 项均进入目标断言并通过。覆盖展开收起、工作区合批、主聊排队和工作区转追加。未覆盖 v40 原生切换。

隔离复测命令如下。运行前确认原生测试壳与可交互的 macOS 会话已就绪。

```sh
node --test --test-name-pattern='expands a workspace process|batches two workspace reports|keeps a streaming main reply|queues workspace Enter' apps/desktop/native-tests/run.mjs
npx vitest run apps/server/test/{execution-*,follow-up-result,workspace-replies,wait-deadline}.test.ts
(cd apps/desktop && npx playwright test execution.pw.ts stream-continuity.pw.ts stream-reader.pw.ts --trace off --workers=1)
```

### 冻结版后的本地结果

- 55cc6e9 全量 Vitest 共 60 个文件，540 项通过，1 项跳过。服务器类型检查、补证关联与回执测试通过。
- 57a342a 工作区类型检查通过。真实 Codex 进程配合回环替身完成 4 项。Chromium 同源桌面、消息交接和阅读锚点共 12 项通过，锚点测试 553 帧无偏移。
- 55cc6e9 的 WebKit 同源桌面和锚点共 2 项通过，锚点测试 660 帧无偏移。尚不能据此排除 Linux 原生上跳。相对冻结版未修改桌面产品源码、Tauri 壳及存储迁移源码。最终复验时需记录 Linux 构建所用的精确提交及实际 WebKitGTK 版本。

## 持久副本与写入协商

在独立 HOME 下指定 ENTRA_EXECUTION_SANDBOX=1、HOST=127.0.0.1、独立端口和专用 ENTRA_DATA_DIR。只允许合成的 execution.sqlite，禁止放入现用库或复用配对。守护进程只读检查 v39/v40 版本与唯一的活动模拟会话。v39 激活事务遇到未决旧任务、回执或等待时拒绝提交。拒绝后需要旧协议逐项核验和排空，不能直接把记录改成已完成。脱敏历史投影中仍有未决记录，隔离激活被阻止，未投递、未清除。

    npx vitest run apps/server/test/{persistent-execution,execution-device,execution-mail}.test.ts packages/storage/test/{activation,execution-crash}.test.ts
    node --test --test-name-pattern='persistent execution copy' apps/desktop/native-tests/run.mjs

- f51af53、d6ff4d2、f14ab15 验证迁移冲突回滚、错误绑定不升级、进程强停后重开、同 ID 提交仅执行一次。强停发生在结果落库后。执行中断恢复还需外部操作凭证。
- dc11988 在 macOS 原生窗口使用候选守护进程发送、重载并回读。运行器仅返回固定模拟答复。先前默认入口的四个工作区场景仍需接通候选调度后重测。
- f427a23、e14bb16、a4f18e5 验证配对和宿主双重授权、撤销、旧写入返回 426、独立 CLI 协商、Android 请求头。使用 node --import tsx apps/server/src/execution-cli.ts 时，从受保护的标准输入传入 JSON 对象，字段为 port、conversationId、token、runId 和 content。失败后先核验原请求，重试保持 runId 与正文不变。
- fd84dd4 验证发送后撤权时保留去重凭据，同时阻止回执泄露。仍使用合成同伴，未通过生产配对目录发送。

## 363a9bb 后的增量核验

| 范围 | 已验证行为 | 边界 |
| --- | --- | --- |
| #313 bbc64fd、7aec0b7 | 未收齐、未审阅和待激活的邮件均阻断切换。旧库重开后 PeerMail.tick 使用原 ID 重试丢失的 result_ack，确认后才可激活。并发重试超时不会覆盖已送达状态 | 使用合成对端。历史库的真实未决责任没有被改写，仍须按原始证据对账 |
| #311 94da2c5、ea2ed60 | 显式数据目录已有独立 v40 execution.sqlite 时，普通重启直接恢复该副本。没有首次激活授权的 v39 副本拒绝启动。未核验在途执行时 /health 返回 executionPaused，写入返回 503，原 Run 保留 | 现用 entra.sqlite 未切换。缺少死亡和副作用证据时不能重试 |
| #315 d6afb7b | 两个回环应用使用 WorkspaceHosts.connectorDirectory 接口。移除主机、更改本机或工作区时，相同密钥均无法继续发信 | 测试注入目录和传输。未在真实配对主机间验证 |
| #313 2a7aadb、0d0fe88、7495ca5 | 设备可解绑自身。Android 在私聊发送前读取能力，要求版本 2、完整结果和至少 8000 单元，核对 202、原请求和 Turn ID。能力路由不存在时兼容旧端 | 使用离线单测和隔离 API，未完成真机联调 |
| #313 8d3838b、3c58f09 | Dot 初始化声明旧版能力，工具调用携带不兼容的执行要求时拒绝落库。常规服务端入口支持 --execution-submit，无需启动第二个守护进程 | Dot 尚未提供 v2 调度与回执。CLI 目前覆盖私聊提交 |
| #312 9efd6e0、9991800 | 排队输入在领取时与事件一起发布。重复撤回幂等，已领取的请求拒绝撤回。取消首个 Run 后下一条只发布一次 | 空闲时接受桌面默认的 steer 参数，无法确认运行中追加时返回 409，尚未接入原生追加 |

CLI 可用 node --import tsx apps/server/src/index.ts --execution-submit，输入同前。Dot 客户端在 initialize 返回的 capabilities.experimental 中读取 entra/execution。使用 tools/call 时通过 params._meta 中同名字段声明要求，如 {"version":2}。当前旧桥返回 EXECUTION_UPGRADE_REQUIRED，客户端须停止该次写入。

原生复测使用已有 macOS 壳和重新打包的 94da2c5 守护进程。在四个原场景各启用 execution 和 codex 隔离夹具，并先确认 /health 的 execution 为 2。四次均在创建测试 Bot 时收到 403，尚未进入过程展开、报告合批、主聊排队或工作区追加断言。候选仅支持已绑定的单个模拟会话。另一次私聊重测已匹配按钮，但 WKWebView 隐藏且无法获得焦点。需要在可聚焦会话中复测，不沿用历史通过数。

## c380691 至 f9a794e 的隔离入口验收

同一组本机 HTTP 请求中，错误令牌返回 401，合法管理员可读 Bot 列表。原入口创建 Bot 返回 201，旧候选返回 403。首次偏离在候选路由与固定会话授权，早于窗口交互和运行器启动。现在隔离目录仅在原生测试显式启用且命令匹配同级测试程序时接受多会话。主聊、用户工作区和 Bot 工作区分别核验所属关系。设备仅见已授权的初始会话，建 Bot、跨会话读取及追踪请求仍被拒绝。普通本机库没有切换。

- 守护入口使用合成身份创建四组主聊及侧聊，重启后复查权限和历史。过程记录 300 步，摘要不含命令输出，详情按消息和版本读取。
- 两个工作区先后输出过程与正文。旧拼接得到 32021 个字符。现在按工作区消息项区分正文，各保留 32000 个字符和尾标。复核收件箱有两项时展示已收到结果，匹配修订和结果消息并完成交付后展示已交付。自动归档工作区退出调度，避免下一请求因归档授权失效返回 503。
- 主聊 Enter 携带 steer。答复期间输入排队，汇总审批期间输入立即可见，随后独立执行。用户工作区对同一排队输入并发追加仅一次生效。未确认的投递不自动重发。
- 无头 Chromium 首轮过程和追加通过。报告与主聊的审批在 HTTP 历史中存在，页面只读了实时审批集合。接入当前本地 v2 历史且按审批 ID 去重后，四项通过。无头测试直接打开会话，没有验证原生窗口聚焦、侧栏导航和 WKWebView 绘制。

在仓库根目录执行以下命令。最后一条要求可交互的 macOS 会话及包含当前前端的原生测试壳，空间不足时不要重构建。

```sh
npx vitest run apps/server/test/{execution-*,persistent-execution}.test.ts
npm run build:web -w @entra/desktop
node --test apps/desktop/native-tests/execution-headless.mjs
ENTRA_NATIVE_EXECUTION_TESTS=1 node --test --test-name-pattern='expands a workspace process|batches two workspace reports|keeps a streaming main reply|queues workspace Enter' apps/desktop/native-tests/run.mjs
```

仍受保护的边界包括真实库默认入口、真实运行器授权与崩溃后审批恢复、Dot v2 写入、真实双机授权和历史未决责任排空。不能用隔离夹具通过作为切换依据。

## 362a862 后的入口与恢复证据

本轮仍使用独立 v40 execution.sqlite。普通的 entra.sqlite、真实投递、已有生产配对与身份均不参与。

- 3ea21f6 在主机显式提供 ENTRA_EXECUTION_MAIN 和 ENTRA_EXECUTION_RUNNER 时，守护入口从已配置的主聊与绝对可执行路径核验 Codex 提供方。此模式拒绝原生测试选项，未继承模拟设备权限。测试先移除模拟主聊，关闭测试开关，再用原主聊和新建 Bot 分别提交并重启回读。运行器为本机协议替身。该路径要求现有目录和授权匹配，不能直接接管任意历史库。
- f5106b3 对 result_ack 和 channel_ack 在传输返回后再次核对工作区和对端。配对失效时继续保留未知状态，重启仍拦截升级，合成对端重新授权后以相同参数重试。没有改写历史库未决项。
- b58b1ee 区分 Dot 与普通模拟提供方。仅有本地绑定的专用 Dot 入口可以拉取待处理私聊并提交结果。详见能力矩阵。
- bcc49b1 在调用驱动前持久记录审批边界。强制终止隔离守护进程后，原会话可回读 interruptedApprovals，其他会话不可见。旧审批返回 409，未核验时新提交返回 503。该证据不能证明原进程死亡或命令未执行，不能自动重放。
- 9cd16c2 原生四项启用 ENTRA_NATIVE_EXECUTION_TESTS=1 时核对打包资源和实际页面脚本、样式名称，再断言业务行为。只匹配入口引导脚本不足以确认版本。无头验证使用同一页面检查，运行命令如下。

```sh
ENTRA_NATIVE_EXECUTION_TESTS=1 node --test apps/desktop/native-tests/{candidate-assets.test,execution-headless}.mjs
npx vitest run apps/server/test/{execution-dot,execution-multi,persistent-execution,peer-mail,dot-mcp}.test.ts
```

现有原生壳没有匹配本轮构建。必须在可聚焦的 macOS 会话中使用含当前资源的测试壳复测。真实运行器会话恢复、历史责任的实际对账、旧库完整切换、Dot 订阅模式及跨主机验收仍待完成。

## macOS 候选原生复测与后续增量

在 ece1009fac8f5e1e17dfa8326ec35d39ef5f349b 上，四项测试均通过。每项单独启动 Tauri 隔离壳和本轮守护进程，核验实际脚本和样式、WKWebView 可见且聚焦、原生 connection_info 与专用回环端口一致、守护进程 execution 为 2。机器人身份和 Codex 协议对端为合成夹具。

- 主脚本 index-DmmXF4Qd.js 的 SHA-256 为 b0fca39e07f66541a7ec46db3c73a81705eebbd3f1d4f6b4c0434bdfea80b565。测试壳打包签名前 SHA-256 为 5670583dbfa83ecb701febaa21e1772c74213de1237bd7fb54d8a6ee9cd51fe1。
- 过程展开首轮未显示用时。原用户输入先于领取发布，历史中 runId 为空，无法与助手消息计算耗时。按会话、Bot、范围和代次从已领取尝试关联输入后，展示用时、展开、读取命令详情及收起通过。原始事件保持不变。
- 两份工作区结果在审批前显示已收到，交付后分别显示已交付。主聊排队和汇总期间追加、侧聊排队转追加也通过。
- 复用壳前先验证本机指纹。以下命令要求 ENTRA_DESKTOP_NATIVE_BINARY 已指向匹配的调试壳。当前版本模式不准备旧版升级测试夹具，不能用于验证旧版升级。

```sh
: "${ENTRA_DESKTOP_NATIVE_BINARY:?select the verified native test binary}"
export ENTRA_DESKTOP_NATIVE_BINARY ENTRA_NATIVE_CURRENT_ONLY=1 ENTRA_NATIVE_EXECUTION_TESTS=1
for scenario in 'expands a workspace process' 'batches two workspace reports' 'keeps a streaming main reply' 'queues workspace Enter'; do
  node --test --test-name-pattern="$scenario" apps/desktop/native-tests/run.mjs || exit 1
done
```

后续 0d022ee 增加专用 Dot 私聊订阅，ed76f67 在显式配置的独立 Codex 入口接通指定规则的只读无变化检查，27fe6b9 补充无头测试的发送前断言和延迟对照。这些增量未重新计入上述原生版本。并行运行无头测试三轮和延迟 Bot 列表 650 毫秒的对照均未重现此前超时。不能认定历史超时根因已经查明。

### 规则交付与启动恢复

独立 v40 入口配置 ENTRA_EXECUTION_MAIN 和 ENTRA_EXECUTION_RUNNER 后，启动即检查到期状态，随后按 ENTRA_ROUTINE_INTERVAL_MS 轮询。缺省为 60000 毫秒，0 禁用。按规则所属 Bot 的唯一授权主聊领取，派发前后复查规则，关闭工具、审批和追加。无变化返回 `{"silent":true}`，变化返回 `{"silent":false,"body":"变化摘要"}`。只接受限定字段，收件会话由服务端决定。历史与事件仅展示有对应规则、触发事件和运行记录的助手回复。ENTRA_EXECUTION_ROUTINE 可限定单条规则。关联目标须为本地用户所有、处于活动状态、反向关联规则且未指定其他 Bot。执行前后复核触发时绑定的目标。跨主机通知待验。

守护进程持有独占锁时，在领取事务内登记尚未派发的运行，启动运行器前消耗记录。重启时仅在租约已过期且记录仍在时重试。回环监听就绪后再挂载工具。已有同一 Run 的会话完成凭据时只恢复结果发布，审批中或无凭据时暂停。管理员通过会话历史 interruptedRuns 核对运行标识、尝试号和阶段。旧回执遇 409 只重试原回执，拒绝状态不能替代送达凭据。旧协议的 Bot 通知、回复、群写入和回执在传输返回时复查工作区及同伴。失去配对的未决项保持未知，升级仍受阻。未对实际历史库补写凭据。

69dcdeb 和 ee5fb33 分别重打守护进程并复用上述已验证的独立 Tauri 壳，过程展开、报告合批、主聊排队、工作区追加各 4/4 通过。ee5fb33 综合回归 65 个文件，558 通过、1 跳过。运行器为本机合成协议进程。真实身份的会话重连和外部副作用仍待核验。

### Flutter 设备读写

3d837ab 在私聊提交前验证版本 2、Turn、完整结果和至少 8000 单元。旧端仅在能力接口返回 404 且本次连接未协商成功时兼容。候选写入验证 202、请求 ID 和 Turn ID。切换连接后清除取消目标。未确认的提交不自动重发，也不能用于取消旧请求。

使用 Flutter 3.50.3、Dart 3.14.3、Node 24，设置独立 HOME 和 PUB_CACHE，确保 FLUTTER_ROOT 和 PATH 指向同一个 SDK。在仓库根目录执行以下命令。

```sh
./scripts/flutter pub get
./scripts/flutter analyze --no-pub
./scripts/flutter test --no-pub
node --import tsx apps/server/test/flutter-device.ts
```

客户端单测和控件测试 119 项通过。默认分析报告 38 条旧 Material API 弃用提示，与 ee5fb33 相同，未调整检查级别。最后一条命令用本地临时 v40 库和合成配对启动应用，Flutter 客户端通过回环 HTTP 读取会话、发送、回读、取消、撤权并确认撤权后拒读。发送和恢复分别启动 Flutter 进程，每轮 6 项通过，包含相同的 5 项协议单测。服务端核对执行状态依次为 COMPLETED 和 CANCELLED。测试运行器只返回合成内容。已配置主聊还须指定有效设备 ENTRA_EXECUTION_DEVICE 并将 ENTRA_EXECUTION_DEVICE_MAIN 绑定到该主聊。历史仅向原设备返回其运行中请求的取消目标。未覆盖真实设备网络或真机 UI。
