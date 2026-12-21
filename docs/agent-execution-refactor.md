# 执行与业务任务分离的切换验收

[总设计 #311](https://github.com/Ricky-Yu-QQQ/ENTRA/issues/311) 第 9 节。基线 e451470。当前结论为保持隔离，禁止发布。各阶段记录反映当时的实现，后续入口联调以本文为准。

## 两个入口的边界

默认 createEntraServer 继续使用现行数据库、调度器和工具。显式注入 execution 才会在创建旧文件存储之前返回独立的应用实例。候选入口要求内存 v40、原始私聊范围、回环来源及临时凭证。它没有 CLI 开关。私聊与同伴使用不同凭证。宿主负责声明允许的工作区、同伴身份、代次、审批、定时触发证据和运行器。客户端的请求体不能自行指定这些权限。

私聊提交按请求 ID 保存原文、Turn 和输入。运行尝试使用独立 Run ID，取消时只能命中当前尝试或其原请求。确认消息写入当前会话后才允许受控业务动作。工作区结果由父会话验收，原文不随业务状态写入用户主聊。向同伴交付前须取得与目标、回复内容匹配的受理凭据。收到过期结果、失去权限或副作用不明时不得推定已完成。隔离入口一旦调度异常暂停接单，需核对执行凭据。

桌面联调用真实输入框、HTTP 请求和历史读取，导航由常规隔离夹具提供，测试只转发目标会话的 prompt 和 messages。候选历史声明仍在处理时，当前会话续读直到结束。没有在正式桌面启动时选择候选服务。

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
| 追加、撤回、模型、审批 | turn-runtime、chat-followups、execution-app 验证确认追加、撤销、过期尝试、重建应用后同 Run 审批恢复、重复恢复拒绝、取消后忽略迟到回答 | 候选 HTTP 只支持排队。运行中原生追加确认、切换模型、审批 UI、停止外部进程未贯通 |
| 并行及用户抢先 | review、execution-runtime 验证按修订和消息 ID 验收、晚到结果、失败重试及交付去重。execution-app 在子工作区执行期间保持待处理，核验后主聊仅出现交付文案 | 应用入口按绑定范围串行调度。并行真实执行、客户端多目标全量核验仍缺 |
| A→B→工作区→B→A | execution-pair 用两个真实 HTTP 监听端和独立内存库，重复请求只执行一次，B 主聊无内部结果，A 无镜像任务。execution-mail 覆盖确认丢失和撤权 | 候选连接使用预置身份和回环密钥。正式配对目录、跨机器断线重连及文件传输待接通 |
| 交接、取消和完成 | review、execution-runtime、execution-app 核对持久化交接、同修订恢复、取消、迟到内容隔离 | 子进程停止、原生会话和真实副作用的三方竞争未实测 |
| 字段与长结果 | fields 覆盖各字段 N−1/N/N+1。execution-app、execution-pair 检查超限时不落库。execution-runtime 检查 32000 单元原文和末尾换行，旧结果按消息 ID 续读 5622 单元 | 真实模型完整上下文容量、跨端文件权限及旧端协商待验证 |
| 自动化、重启和旧群 | execution-app 在宿主确认到期后按事件去重，无变化不回复、不建任务。存储和旧守护进程覆盖回执、计时恢复与群聊 | 候选时钟、旧群排空、整机重启后未知操作逐项对账未完成 |
| 离群、撤权、离线和旧版 | workspace、collaboration、desktop 使用旧配对服务。execution-mail、execution-protocol 验证候选撤权、回执、旧能力拒绝 | 候选指定群路由和真实成员授权、跨版本重连与跨端回执展示待接通 |

## 恢复、回退和复跑

合成空库、v38 与 v39 投影均由测试生成。execution-crash 在独立子进程的 WAL 库上于版本提交前后直接退出。重新打开时分别核对 v39 无候选表和 v40 不降级，检查旧写入口拒绝、完整性、外键和对照记录。execution-upgrade 覆盖历史关联、占位引用、未确认回执及无新写入的备份恢复。占位只证明引用和可达性。真实历史验收未完成。已有新写入时先冻结调度、保留增量和外部凭据，逐项核对，未验证无损恢复前保持只读。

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

尚未实现的统一切换包括默认调度入口、正式消息和事件总线、完整旧协议排空、设备和 CLI 写入协商、移动端及 Dot 的候选读写、启动恢复与跨主机权限接线。验证环境还需两台允许互相投递合成消息的隔离主机、独立运行器测试身份与移动设备。以上条件达成前保留一个草稿入口，禁止将单项 CI 当作统一分支检查。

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

Chromium UI 全套 221 项通过，行覆盖率 97.1423%，分支 85.2741%。另用已有 macOS 测试壳搭配当前守护进程运行 4 项兼容性检查，均在等待 WKWebView 聚焦且能定位聊天按钮时超时，未到达流式和队列断言。需要当前构建和可聚焦的 WindowServer 会话复核。
