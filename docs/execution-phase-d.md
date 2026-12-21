# D 阶段验证记录

基线 56d496e。新运行逻辑在离线 v40 候选入口，现行守护进程不切换调度。桌面兼容旧消息。统一验收前不发布。

## 首次确认与沉默

#236 的原群现场以服务端写入时间为准。请求到启动 21 毫秒，到首次业务读取 65.097 秒，到首次确认调用 347.189 秒，调用到写入 13 毫秒。首次读取早于确认写入 282.105 秒。未测客户端绘制时间。重试可解释部分启动开销，无法解释执行已开始而尚未调用发送工具。原有规则写在提示词，发送失败重试只覆盖已调用的情况。

在候选入口用相同请求分别改变发送服务受理状态。改前未确认即可创建任务。改后在原始会话、代际、请求与成员范围内保存调用、受理和首次受控动作时间。回执未知仅查询，明确拒绝最多发送两次。耗尽后继续阻止受控工作，只有核实受理才放行。再次构造运行时不丢失已有凭证。服务返回时间和核对时间不等同于客户端显示时间。

#316 的每条动态提醒来自 turn_inputs 的来源与授权范围。来源正文不进入指令。用户问题、明确接手、允许沉默由宿主判定。后台、工作区、同伴和自动化不套用用户开场。未答复回合仅允许一次补充提醒，已有任务派发、对外投递或可见答复时跳过。提醒凭据在调用前落库，崩溃后不会无限重试。

## 接入能力与缺口

| 路径 | 已验证 | 仍待验证 |
| --- | --- | --- |
| 候选执行入口 | 注入可信分类与回执服务后，任务查询、创建、修改、委派可在执行前拦截 | 真实发送服务接线、客户端暂停和恢复入口、原生文件及命令执行前回调。未提供回执服务的旧接入没有此保证 |
| Codex 0.179.0-alpha.5.1 动态工具 | 本地 Responses 替身、只读沙箱、never，plan 和 default 可调用动态确认和业务工具 | 不经过 HTTP MCP 审批，不能证明正式入口可用 |
| 同版 Codex 正式私聊 HTTP MCP | 本地 Responses 替身、隔离持久库，plan、default 和不改写模式的入口均逐次审批。受理写入一次后允许派发，拒绝确认、审批通过后服务返回 503 或拒绝派发均无任务。撤权、重复和其他会话隔离已测 | 审批卡验证见下文。模型自主选择、真实用户操作、其他 CLI 版本及原生文件命令拦截仍需独立验证 |
| Antigravity ACP 1.5.30 | 隔离初始化成功，声明 HTTP MCP 能力 | 新建会话返回认证错误 -32000，无法核实规划、执行期工具。现场版本 1.5.32 还需复测 |
| 其他提供方 | 模拟驱动回归通过 | 未逐一实测，暂按只能观察处理 |

### 正式主聊审批卡

在 35069ae 上通过 Chromium 输入合成私聊请求，连接隔离持久库、真实 Codex app-server 和本地 Responses 替身。plan、default 和未指定模式分别测试同意和拒绝，共 6 项通过。决策由浏览器测试点击实际审批卡。等待审批时没有发送回执，批准确认后仅落库一次。派发另行审批，拒绝确认后即使批准派发也不会创建任务。相同请求走普通文本答复时未触发工具审批。

正式入口调用 `send_to_user(kind=ack)` 会要求用户操作，常规首次确认的自动化要求仍未满足。不得将动态工具结果或测试点击计入自动确认。上述对照只验证界面可达性和受理边界，未验证真实模型的工具选择，也未将普通文本转换为已受理的确认。

```sh
ENTRA_TEST_CODEX="$(command -v codex)" node --import tsx --test packages/providers/test/codex-checkpoint.integration.mjs apps/server/test/execution-{codex,mcp}.integration.mjs
npx vitest run apps/server/test/{wake,execution-*,workspace-replies,wait-deadline}.test.ts packages/{providers,contracts,storage}/test packages/core/test/{turn,turn-runtime,review,task-engine}.test.ts --maxWorkers=3 --minWorkers=1
```

35b3e04 与原版共用同一驱动。私聊候选登记工具成功后，never 使调用在到达服务端前被拒绝。细粒度审批要求先协商 experimentalApi，且目录原先只接收命令审批。仅为挂载私聊工具的只读会话开启 MCP 询问，限定服务器和本轮工具，保留独立决策与执行前授权检查。测试中通过管理接口提交合成决定，未接入外部模型或投递。原版 e451470 的 Codex 驱动和 LocalRunMcp 配合同一只读沙箱及合成请求也复现了工具已列出、调用被 never 拒绝、无服务端写入。原版其他权限模式和完整应用路径未做等价实测。

## 桌面历史和群聊

#309 的两个原本地测试文件保持原样，仅在新 worktree 应用差异。历史夹具原先拦截全部会话，导致错误成员身份，改成限定目标并重新载入。原委派卡在响应式更新中重复创建会重复加载记忆预览。改为展开后按稳定任务关系挂载，首次读取失败仍禁用审批，明确重试成功后才可批准。

#310 私聊、群聊共用 TaskRow。保留旧摘要数据，删除渲染节点。群聊用成员身份和既有授权快照决定入口，非成员行禁用。旧生命周期与候选任务状态分开处理，后者为合成快照测试。正式快照接入、真实不同权限账户及原生桌面窗口仍待总验收。没有修改移动端。

```sh
npm run typecheck -w @entra/desktop -w @entra/server
npm run test:ui -w @entra/desktop -- channel-history.pw.ts composer.pw.ts workspace.pw.ts -g "keeps ordered public|public handoff progress|only the member and task|keeps historical|retries a failed follow-up|waits for the target host memory|imports an invitation and keeps peer chats"
```
