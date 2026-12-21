# 执行调度与任务验收的集成验证

#311 第 9 节 B 接续阶段 A 的 99b098a。三个独立 worktree 按 #303、#312、#314 堆叠。候选 v40 只用于隔离验证，不能在已有 v39 守护进程上并行启动。请从合成数据或获授权的脱敏基线重新创建候选库。阶段 A 的临时 v40 没有本阶段的新表。

## 无气泡授权

在相同主会话、相同运行和非零历史边界下，创建草稿和新工作区时，旧代码已调用 planTask，随后 requested 查不到计划，事务回滚。独立 messageWorkspace 能提交，taskStatus 在第一条回复前查不到。将历史边界改为零，或在同一运行写入边界后的回复，按 ID 查询恢复。这两条路径的共同偏离点在 listRequestedTasks 对发起运行消息的强制要求。现场所有失败参数并未逐项还原。

修复只为同 Bot、同会话、仍在运行且 active_run_id 匹配、尚未产生任何消息的发起运行放行。已经存在消息的运行仍按原历史边界过滤。v40 的任务归属用发起 Turn、会话、当前授权范围和代次核验，无需依赖气泡。

## 离线入口

- TurnScheduler 处理事件去重、按线程领取、输入顺序、追加确认、撤回、重试和失效尝试。过期租约必须确认旧执行已终止并且可以安全重试。运行器抛出未知错误时保留认领记录等待核对。
- ExecutionRuntime.runNext 每次从授权范围领取一个回合。应用层需从可信身份解析 scope、工作区和审批结果。resumeApproved 只接收已确认的审批和可安全恢复的原会话。旧版原生审批事件和签名验证还需在总切换时接入。
- WorkReview 将需求修订、执行关联、不可变结果、待验收队列和交付凭据分别持久化。结果到达不关闭任务。用户新输入可优先处理，未处置结果进入 FOR_REVIEW。失效批次仅在无其他待处理结果时撤回。
- 私有主会话以消息落库凭据完成交付。已受理重试返回同一个 ID。外部回执接口需可信适配器核实，未确认时禁止重发。内部依赖以目标工作区持久化输入作为凭据。仅在全部工作已结清且允许自动归档时归档 Bot 工作区。

## 复核

```sh
npm run gen:contracts
git diff --exit-code -- apps/client/lib/contracts/entra_contracts.g.dart
npx vitest run packages/core/test/task-engine.test.ts packages/core/test/turn.test.ts packages/core/test/turn-runtime.test.ts packages/core/test/review.test.ts packages/storage/test/execution-upgrade.test.ts apps/server/test/execution-runtime.test.ts
npm run check:pr -- --base origin/integration/311-phase-a
```

测试包括模拟提供方、SQLite 文件重开、拒绝写入故障注入、重复交付、并发结果、用户抢先修订、迟到回执、重试耗尽、权限撤销与归档。当前在线启动、旧 HTTP 和 MCP 工具、设备、自动化时钟与运行器仍沿用旧调度。接通旧历史恢复、真实运行器事件和工具鉴权、跨主机消息、附件、客户端消费与回退前不得独立切换。详见阶段 A 的验收清单。
