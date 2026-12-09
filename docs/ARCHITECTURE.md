# ENTRA 1.0 架构设计与实施规格书

**版本**：1.0  
**日期**：2026-12-01  
**项目定位**：个人自主可控的多 Agent 工作平台（Personal & Multi-Agent Workspace）  
**目标平台**：macOS / Linux（Tauri 2 + SolidJS）、Android（Kotlin + Jetpack Compose）、iOS（SwiftUI + UIKit），共用单机 TypeScript Daemon。现有 Flutter 客户端是原生移动端的迁移基线。

---

## 1. 项目定位与核心原则

ENTRA 1.0 是一个**全新、自主可控、面向个人长期使用的多 Agent 工作平台**。它吸收了多 CLI 协同、认知记忆体系、开放 Agent 协议以及低噪声工作台交互的工程实践。核心服务在本机运行，界面采用 ENTRA 的设计系统。

### 四大架构原则
1. **认知与执行分离**：Agent 的逻辑身份、记忆、Skills 和长期目标由平台统一持有；切换底层 CLI / 模型运行器（如从 Grok Build 切到 Codex CLI）不丢失 Agent 身份与历史经验。
2. **记忆与运行器分离**：三层记忆与知识资产独立于原生 CLI 会话持久化，原生 Session 仅作为单次运行上下文。
3. **任务状态与聊天记录分离**：严格区分 `Conversation`（连续对话）、`Task`（业务目标）、`Run`（一次执行）、`Attempt`（失败重试）与 `AgentSession`（CLI 原生会话），任务状态绝不依赖聊天记录推测。
4. **宿主机执行与独立助手状态**：内置运行器使用守护进程账号的 CLI 配置和登录态。ENTRA 保存助手身份、消息和记忆。

---

## 2. 总体技术栈（收口基线）

ENTRA 守护进程在各主机本地运行。随桌面启动的守护进程随应用退出，独立部署的守护进程由主机管理。桌面与 Web 可以汇总同一个工作区内的 Bot，移动设备可以连接各自配对的守护进程。

| 层次 | 技术选型 | 说明 |
|---|---|---|
| **桌面与 Web** | **Tauri 2 + SolidJS / TypeScript / CSS** | `apps/desktop` 提供三栏工作台。桌面使用系统 WebView，浏览器从守护进程同源加载相同界面。 |
| **Android 目标** | **Kotlin + Jetpack Compose** | 原生工作台沿用现有 Android 扫码、凭据与 Tailnet 集成。 |
| **iOS 目标** | **Swift + SwiftUI / UIKit** | SwiftUI 负责原生导航与页面。按需用 UIKit 实现消息列表和输入等系统交互。 |
| **移动端迁移基线** | **Flutter + Dart** | `apps/client` 提供现有 Android 工作台、配对和重连流程。 |
| **设计系统** | **ENTRA 语义色彩、排版与状态** | 桌面与各移动客户端落地同一套语义，控件遵循各平台约定。 |
| **Android 内置 Tailnet** | **Go `tsnet` AAR + Kotlin** | 现有 Flutter 客户端用 `MethodChannel` 调用 Kotlin。原生目标可直接调用 Kotlin，沿用不占系统 VPN 槽位的传输方案。 |
| **后端服务** | **TypeScript + Node.js（或 Bun）+ Fastify + WebSocket** | 常驻守护进程负责编排、协议适配、运行器启动、认知记忆、事件推送与设备配对 |
| **跨端协议与模型** | **`packages/contracts`** | Dart 模型沿用现有生成流程。Kotlin 和 Swift 客户端对照同一套契约与协议样例校验解码和状态更新。 |
| **数据与文件存储** | **SQLite（WAL + FTS5）+ Drizzle ORM + 本地文件系统** | 零外部运维依赖、一键备份；Markdown 记忆、`SKILL.md`、Transcript JSONL 与 Artifacts 直接落盘；Drizzle 保留后续平滑迁移 PostgreSQL 的能力 |
| **执行驱动（首版）** | **`GrokAcpDriver`（ACP） + `CodexAppServerDriver`（JSON-RPC）** | 对外统一为内部 `AgentProvider` 接口，不强迫 Codex 退化为 ACP；预留通用 `AcpDriver` 扩展更多 CLI |
| **事件与动态 UI** | **AG-UI 兼容超集事件流 + A2UI v0.9.1 组件白名单** | 移动端用各自的界面组件渲染相同的审批、表单、文件与执行状态。 |
| **组网与认证** | **Tailscale（`tailscale serve --tcp`）+ 一次性二维码配对** | 零邮箱、零 SMTP、零域名、零 VPS；通过一次性 `pairCode` 换取可吊销的持久化 `deviceToken` |
| **边缘预留（可选）** | **`EdgeRelayAdapter`（Cloudflare Workers Free）** | 解耦预留外部 Webhook、离线推送唤醒或临时公网入口，不启用时零依赖 |

### 核心数据库实体（收口至 ~10 张核心表）

基于 SQLite（WAL + FTS5）与 Drizzle ORM，核心实体聚焦个人工作流必要模型，全部使用 UUID 主键并保留来源与版本追踪：

| 表名 | 核心职责 |
|---|---|
| `devices` | 已配对客户端设备、`deviceToken` 哈希、Tailnet 节点信息、吊销状态 |
| `providers` | 运行器配置（`grok-acp`、`codex-app-server` 等）、Profile 目录、能力声明 |
| `agents` | Agent 长期逻辑身份、角色、绑定 Provider、记忆/Skill 作用域、工具权限 |
| `conversations` | 用户与 Agent 的连续对话线程、所属 Workspace、当前 `compactionEpoch` |
| `messages` | 对话消息、结构化组件载荷、附件引用与顺序号 |
| `tasks` | 业务任务、持久化状态机（`CREATED` → `QUEUED` → `RUNNING` / `WAITING_*` → `COMPLETED` / `FAILED` / `CANCELLED`） |
| `task_runs` | 单次 Run 与 Attempt 记录、关联 `agent_sessions`、Trace 汇总指标（TTFT / 速度 / Cache 命中率）、产物清单 |
| `agent_sessions` | CLI 原生 Session ID、断点恢复能力、隔离 Home 路径与 Worktree 绑定 |
| `task_events` | 按 `seq` 单调递增的事件日志，支持断线补拉与全链路审计 |
| `memories` | `user.public` / `project.shared` / `agent.private` 三层记忆（含版本与 `memory_sources` 证据溯源） |
| `outcomes` | 长期目标（`active` / `blocked` / `completed` / `paused`）、关联 Routines 与 Tasks |
| `skills` | 技能元数据、作用域、`skill_versions` 版本历史、验证状态与使用观测指标 |
| `approvals` | 人工审批与参数确认记录（关联 Task / Run / 外部动作幂等键） |

### 会话线程与协作

- 每个 Bot 的第一条私聊建立主聊天和私聊空间。Bot 工作区沿用 `side` 类型和 `conversations.id`，人可以新建或从消息 Fork，Bot 可以从主聊天调用 `start_task` 为实际工作开独立会话。两处分别维护运行状态和历史。旧的同一 Bot 自派任务保留会话 ID 与归档状态，并显示在工作区列表。
- Fork 在选中消息处复制授权历史的快照和附件引用。源位置已有有效续接摘要时，分支重映射摘要内的消息 ID。选中消息对应同一权限范围内已完成的 Codex 或 Grok 原生回合时，分支优先创建并验证原生子会话。原生边界无法验证时，从快照恢复。
- 主聊天发起独立工作后，用一句话说明正在做什么，再结束本轮。`message_workspace` 将补充投进同一个 Bot 的目标工作区，运行中等待下一轮。工作区可用 `report_workspace_progress` 回报进度。进度和结果送回发起会话，记录可跳到对应消息。用户和 Bot 可以归档空闲工作区，恢复后可继续发送消息。
- `assistant_search` 查找其他 Bot。`send_message` 和 `delegate_task` 都投递到收件 Bot 的主聊天。收件 Bot 可以直接回答，也可以在自己的工作区执行独立任务。由收件 Bot 新建或更新工作区后，发件方的委派结果由工作区的执行状态决定。带 `taskId` 的 `send_message` 沿原委派补充说明。群成员线程保留自己的类型，任务清单显示显式任务。
- 群聊由 `channels`、成员关系和有序的 `channel_messages` 持久化。每个成员在一个群里持有独立执行线程。点名、回复、明确指定成员和广播决定谁执行，未指定时交给负责人。多人分工完成后由负责人汇总。归档保留消息，仍有在途工作时等待完成或取消。
- 线程后台摘要在上下文压力或历史累积后生成。写入前复核来源的哈希与授权边界，并按摘要覆盖的最后一条消息保存版本。分支选择所选位置以前最近的有效版本。启用现有 Dream 模型端点时使用该端点做带来源的摘要，默认从本地历史选择原话。冷恢复携带已验证摘要与后续历史。

---

### 多机工作区

- 守护进程通过任意在线成员的邀请加入工作区。主机使用持久签名身份和工作区 ID 相互认证，保存并交换成员公钥、可达地址与撤销记录。在线成员之间建立双向连接，聊天和委派按目标主机路由。原邀请主机离线后，已经同步地址的成员可以继续连接，包括各自重启后重连。
- Linux 加入端可按需启动私有的 Tailscale 用户态进程。登录后验证邀请主机签名，并使用应用内的 `tsnet` 监听器，仅将本机 ENTRA 端口提供给同一 Tailnet。已配对的守护进程重启后恢复这条传输。Tailnet 的访问规则仍适用。
- Bot 和会话的路由使用主机指纹与本地 ID。每个守护进程持有自己的 Bot、历史、记忆和运行器登录。桌面和 Web 共用 Bot 名单，按主机保存事件游标，并在打开工作区时恢复最近查看的会话。
- Android 配对一次后保存已认证的工作区主机地址。各主机同步设备令牌摘要和撤销记录。手机从任意在线成员获取设备名单，分别直连各台主机读取 Bot、会话与事件。已配对的手机可以邀请电脑或手机加入。在 Bot 的对话中发送消息后，该 Bot 所在主机执行任务并把回复写回同一会话。断线时保留已缓存的 Bot，标记其主机离线。
- 来源守护进程先保存委派及选中的附件引用。目标主机收到委派后创建本地任务，用来源主机和委派 ID 去重。目标主机确认审批、取消和最终状态。来源守护进程补拉状态，将结果回写原会话。
- 工作区连接通过限定的接口转发 Bot 会话和任务操作。运行器只持有本机、按回合签发的 MCP 凭据，`assistant_search`、`delegate_task` 及 `task_status` 使用现有工具入口。[配对和使用方式](../apps/desktop/README.md#加入多机工作区)

## 3. 系统架构总览

```mermaid
flowchart TB
    subgraph CLIENT["Client Layer"]
        DESKTOP["Tauri Desktop (macOS / Linux)<br/>SolidJS · WebView · Cmd+K"]
        FLUTTER_ANDROID["Flutter Android（现有迁移基线）<br/>单栏响应式 · 原生扫码"]
        TSNET_BRIDGE["Kotlin MethodChannel + Go tsnet AAR<br/>(无 VpnService 冲突)"]
        FLUTTER_ANDROID --> TSNET_BRIDGE
    end

    subgraph TRANSPORT["Transport & Pairing Layer"]
        TS_SERVE["tailscale serve --tcp=<port><br/>(WireGuard 加密直连 · 免邮箱/域名/VPS)"]
        PAIRING["一次性二维码配对<br/>pairCode -> deviceToken"]
        CF_RELAY["(可选预留) EdgeRelayAdapter<br/>Cloudflare Workers Free (Webhook/推送)"]
        DESKTOP <-->|"Rust · HTTP / WebSocket · loopback"| GW
        TSNET_BRIDGE <--> TS_SERVE
        TS_SERVE <--> PAIRING
        CF_RELAY -.->|"仅公网回调/唤醒时启用"| CORE
    end

    subgraph CORE["Platform Core (TypeScript + Fastify + WebSocket)"]
        GW["API & WS Gateway (seq 断线补拉)"]
        AUTH["Device Auth & Token Registry"]
        REGISTRY["Agent Registry"]
        CONV["Conversation Service"]
        TASK["Task & Run State Machine"]
        APPROVAL["Approval & Policy Gate"]
        TS_SERVE --> GW
        GW --> AUTH
        GW --> REGISTRY
        GW --> CONV
        GW --> TASK
        TASK --> APPROVAL
    end

    subgraph COG["Cognitive Layer"]
        COMPOSER["PromptComposer<br/>(稳定指令 + 当轮上下文)"]
        MEM["Memory Service<br/>(user.public / project.shared / agent.private)"]
        DREAM["Dream Agent<br/>(独立轻量模型 · 证据复核 · 版本防覆盖)"]
        OUTCOME["Outcome & Routine Manager"]
        SKILL["Skill Engine<br/>(生成 / 版本 / 验证 / 观测)"]
        CORE --> COMPOSER
        CORE --> MEM
        CORE --> OUTCOME
        CORE --> SKILL
        MEM --> DREAM
    end

    subgraph EXEC["Execution Layer (统一 AgentProvider)"]
        GROK["GrokAcpDriver (ACP)"]
        CODEX["CodexAppServerDriver (JSON-RPC)"]
        ACP_GEN["AcpDriver (预留扩展)"]
        ISO["默认使用宿主机环境<br/>可选独立 Home、Seatbelt、bubblewrap 或 Docker"]
        CORE --> GROK
        CORE --> CODEX
        CORE -.-> ACP_GEN
        GROK --> ISO
        CODEX --> ISO
    end

    subgraph STORAGE["Storage Layer (单机零运维)"]
        SQLITE[("SQLite (WAL + FTS5)<br/>Drizzle ORM")]
        FS[("Local FS<br/>Memory MD / SKILL.md / Transcript / Artifacts")]
        CORE --> SQLITE
        COG --> SQLITE
        COG --> FS
        EXEC --> FS
    end
```

---

## 4. UI 与设计系统规范

界面约定见 [DESIGN.md](../DESIGN.md)。桌面与浏览器共用 [主题](../apps/desktop/src/theme.css) 和 [工作台布局](../apps/desktop/src/workspace.css)。Flutter 的颜色与文字样式由 [EntraTheme](../apps/client/lib/theme/entra_theme.dart) 管理。启动与打包见 [桌面端说明](../apps/desktop/README.md)。

### 4.1 桌面调色板与字体

| 主题变量 | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--frame` | `#0d0d0d` | `#ececea` | 窗口外框、顶栏和导航轨 |
| `--canvas` | `#1a1a1a` | `#fafaf9` | 工作区画布和侧栏 |
| `--bubble` | `#212121` | `#ededeb` | 输入框、助手气泡和选中行 |
| `--control` / `--hover` | `#252525` / `#2b2b2b` | `#e8e8e6` / `#dededc` | 控件底色与悬停 |
| `--line` | `#292929` | `#dededc` | 边框和分隔线 |
| `--text` / `--muted` | `#eaeaea` / `#929292` | `#20201f` / `#646462` | 标题、正文与辅助文字 |
| `--accent` / `--link` | `#8b5cf6` / `#a68aff` | `#8b5cf6` / `#6740b2` | 焦点、强调和链接 |
| `--green` / `--warning` / `--danger` | `#63ce94` / `#e6b76d` / `#f39894` | `#227e4e` / `#80500c` / `#a92f38` | 成功、提醒和错误 |

桌面与 Flutter 均在本地打包 [开源 Inter 4.1](https://github.com/rsms/inter/releases/tag/v4.1)。界面、代码、日志和用量数字继承主题字体，数值列可启用等宽数字。Inter 缺少的中文字形由各端主题的中文字体回退补齐。

新组件通过主题变量获得颜色。Tauri 启动底色在两个窗口配置中使用深色的 `--frame` 值，以覆盖 WebView 绘制前的窗口背景。

### 4.2 桌面工作台布局

助手由用户创建，运行器独立发现和授权。多个助手可以使用同一个运行器，每个助手保留自己的会话、记忆和工作目录。

```text
┌──────────────────────────────────────────────────────────────────────┐
│ ENTRA   Workspace / Project   [Cmd+K Search]   Providers   Device    │
├────────────────┬─────────────────────────────────┬───────────────────┤
│ Agents         │ Conversation                    │ Task & Context    │
│ • Build (Grok) │ User Message                    │ Status / Run      │
│ • Code (Codex) │                                 │                   │
│                │ Agent Response (Streaming)      │ Trace Summary     │
│ Conversations  │ ├─ TraceWaterfall (Inline)      │ • TTFT / tok/s    │
│ Projects       │ │  TTFT · tok/s · Cache Hit %   │ • Cache Hit %     │
│ Tasks          │ └─ Native Cards (Approval/Diff) │                   │
│ Memory / Dream │                                 │ Artifacts / Files │
│ Skills         │                                 │ Active Memory     │
│ Outcomes       │ Composer (Attachments / Mode)   │ Loaded Skills     │
└────────────────┴─────────────────────────────────┴───────────────────┘
```

- **桌面端（macOS / Linux）**：三栏可折叠布局 + `Cmd+K`（Linux `Ctrl+K`）全局命令面板（快速切 Agent、搜索会话/Task/Memory、触发指令）。
- **消息与产物**：为所有回复气泡、Markdown 代码块、工具输出及 Diff 视图内置显式「一键复制」与「独立展开/全屏预览弹窗」。

### 4.3 原生移动客户端

Android 原生客户端位于 [apps/android](../apps/android/README.md)，iOS 按同一主流程验收。入口和交互见 [手机端设计](../DESIGN.md#手机端)。首轮覆盖设备配对、助手与群聊、主会话与侧线程、流式发送与停止、任务查看和审批。通知、系统分享与小组件按各端验证后的系统能力接入。

- **共享守护进程**。两个客户端通过设备配对和现有 HTTP / WebSocket 接口连接 ENTRA Daemon。沿用 Bot、会话、任务和审批的稳定 ID。任务与审批状态以服务端为准，断线后按事件游标补拉并去重，事件日志换代时重建本地视图。
- **工作台入口**。Mac 和 Android 共用 [工作台清单](../packages/contracts/workbench.json) 的栏目归属、顺序、名称和头像色值。桌面用并排面板，手机用原生导航栈。工作台清单也是 iOS 实现的内容基线。
- **平台传输**。Android 可沿用 Kotlin 的扫码、设备凭据和 Go `tsnet` 封装。Android 扫码后启动 Tailnet，未登录时在浏览器打开 Tailscale 的设备登录页。配对请求在内存保留到二维码有效期结束，Tailnet 就绪后自动校验服务端身份并使用原二维码配对。代理连接保留 Tailnet 主机名、TLS 校验与配对签名验证。iOS 的守护进程可达性、配对、系统凭据存储和后台恢复单独验收。
- **组件与契约**。原生客户端用 Compose 或 SwiftUI/UIKit 渲染白名单内的 A2UI 组件，处理同一套动作 ID 和响应。复用 `packages/contracts` 的契约与脱敏样例，校验两端解码、历史分页、事件补拉、审批提交和重试。
- **迁移验收**。工作台的内容与层级以 Mac 为基线，沿用 Flutter 的设备凭据和配对协议。用隔离测试数据、原应用标识和兼容的升级签名验证 Android 原地升级，并读回既有配对和会话。对照扫码与吊销、断网与恢复、发送与停止、审批成功与失败重试。通知和分享重新核对设备权限与目标会话，保留草稿与阅读位置。

---

## 5. 双 CLI 首版接入与协议分工

### 5.1 统一内部 `AgentProvider` 接口（不强塞 Codex 进 ACP）

平台对上层暴露统一的 `AgentProvider` 抽象，但底层允许各运行器使用最保真的原生协议：

| 运行器 | 优先级 | 底层驱动 | 关键能力与保留特性 |
|---|---|---|---|
| **Grok Build** | **P0** | `GrokAcpDriver`（原生 **ACP**） | 对接 `GROK_ACP_FLAVOR`，支持 ACP 初始化能力协商、流式 chunk、tool_call、plan、mode 更新与审批回调 |
| **Codex CLI** | **P0** | `CodexAppServerDriver`（原生 **`codex app-server` JSON-RPC**） | 保留原生线程恢复（Resume）、Turn Steering、精准 Token/Cache 指标、Device Login 与 `-c` 运行配置注入 |
| **通用 ACP Agent** | **P1/预留** | `AcpDriver` | 后续低成本扩展 Claude Code ACP、Antigravity ACP、OpenCode ACP |

```ts
export interface ProviderCapabilities {
  nativeSystemPrompt: boolean;
  projectInstructions: boolean;
  supportsResume: boolean;
  supportsSteer: boolean;
  supportsMcp: boolean;
  supportsMediaInput: boolean;
  reportsCacheMetrics: boolean;
}

export interface AgentProvider {
  readonly id: string;
  initialize(): Promise<ProviderCapabilities>;
  createSession(config: SessionConfig): Promise<AgentSession>;
  prompt(sessionId: string, input: AgentInput): Promise<void>;
  steer?(sessionId: string, input: AgentInput): Promise<void>;
  subscribe(sessionId: string, handler: ProviderEventHandler): Promise<Unsubscribe>;
  cancel(sessionId: string): Promise<void>;
  resume(sessionId: string): Promise<AgentSession>;
  close(sessionId: string): Promise<void>;
}
```

> **能力诚实原则**：若某驱动或会话不支持无损 `resume`，必须在 `ProviderCapabilities` 显式声明 `false`，由平台层在恢复失败时通过「Task 摘要 + 相关记忆」重建新会话，禁止伪造成功。

### 5.2 事件流与动态界面（AG-UI 超集 + 原生交互卡 → A2UI）

- **传输层**：WebSocket 双向通道，所有 Run 事件携带单调递增 `seq`，支持移动端切后台或断网重连后按 `lastSeq` 补拉。
- **事件模型**：兼容 AG-UI 核心语义（`run_started` / `run_finished` / `message_delta` / `tool_call` / `tool_update` / `plan_updated` / `human_interrupt`），并扩展平台核心可观测事件：
  - `trace_metrics`：实时上报 `ttftMs`、`outputTokensPerSec`、`inputTokens`、`cachedInputTokens`、`cacheHitRate`。
  - `approval_requested` / `approval_resolved`：绑定幂等 `approvalId` 的工具/变更审批。
- **交互界面演进**：
  - **Flutter 基线**提供 **`ApprovalCard`**（操作与命令审批）、**`ParamFormCard`**（参数确认）、**`ArtifactDiffCard`**（文件与 Diff 审阅）和 **`TraceWaterfall`**（步骤耗时与模型用量）。
  - **A2UI v0.9.1** 以共享契约约束组件和动作。客户端只渲染已注册的 Catalog 项，拒绝执行任意 HTML/JS，未知项按协议回退。

---

## 6. 运行器执行权限与授权

内置 Codex、Grok 和 OpenCode 默认按守护进程账号的权限运行，配置为 `host`。代码任务可使用独立 Git worktree，任务工作副本与运行器权限分别管理。

| 隔离层级 | 目标 | 具体实现（针对 Grok Build & Codex CLI） | 阶段 |
|---|---|---|---|
| **宿主机环境** | 复用宿主机 CLI 的配置、授权与原生会话目录。 | 传递宿主机的 Home、PATH 和 CLI 环境。CLI 自行检查和管理登录态。 | **内置运行器默认** |
| **L1：宿主机权限与独立 Home** | 为运行器单独管理登录态和原生会话。 | 设置独立的 `HOME`、`CODEX_HOME`、`GROK_HOME` 和 XDG 目录，再通过环境变量白名单启动。 | **显式配置** |
| **L2：OS 沙箱** | 由操作系统限制运行器和子进程的文件访问。 | macOS 使用 `sandbox-exec`，Linux 使用 `bubblewrap`。运行器可写工作区和独立 Home。 | **显式配置** |
| **L3：Docker 容器隔离** | 针对不可信仓库、高危命令或需要隔离网络的场景 | 作为可选 `ExecutionBackend: "docker"` 挂载独立 Home Volume 与 Workspace Volume，不强制作为日常默认模式。 | **M5（可选）** |

宿主机模式由 CLI 持有凭证。ENTRA 通过 CLI 检查状态，缺少登录时调用 CLI 的设备码流程。ENTRA 在数据目录的 `homes/.host/` 下按运行器、助手和项目存放运行时文件，会话检查点保存在数据库里。

ENTRA 为 Codex 会话设置 `project_doc_max_bytes: 0`，为 Grok ACP 会话设置 `agentProfile.agentsMd: false`，由 ENTRA 从选定工作区读取项目规则并注入。两个本机运行器的原生技能发现也由 ENTRA 的本轮技能选择替代。

---

## 7. 认知层与 Prompt Cache 工程体系

保留 Grok-inspired 认知体系的核心价值，同时融入在真实双 CLI 调优中验证过的缓存与提示词纪律：

### 7.1 PromptComposer（保 KV Cache 命中率 + 按需卸载）
1. 保留原生系统提示。ENTRA 的指令通过 Codex 的 `developerInstructions` 或 Grok 创建会话时的 `_meta.rules` 注入。Grok 恢复会话时沿用已保存的规则。通用 ACP 优先使用协商出的原生系统提示能力。
2. 稳定前缀按回复与进度、权限与外部数据、工作区规则与身份、历史、记忆、技能、Bot 私聊和任务结果等用途拼接。本机 MCP 启用时，使用说明在对应段落点名工具。在 12 KiB 的前缀预算内保留可选段落，权限与项目规则为必选。项目的 `AGENTS.md` 内联。超过 8 KiB 的 `docs/ARCHITECTURE.md` 在执行目录有同版本文件时使用版本化引用。
3. 引用消息、侧线程的起点和 Bot 收件箱由当前回合提供。最新消息末尾的 `<instructions_update>` 携带已授权的记忆差量、例程来源和本轮命中的技能。本机 MCP 提供 `skillId` 和版本供 `skill_read` 读取。未挂载本机 MCP 时，本机运行器收到本轮私有目录中的 `SKILL.md` 路径和版本，运行结束后删除临时文件。两种引用各有 4 KiB 预算。通用 ACP 在本轮收到技能正文。
4. `compactionEpoch` 绑定稳定前缀。项目规则、Agent 身份、可见范围或指令来源策略变化时，保留 ENTRA 消息记录并开启新的原生会话。任务继续、停止和重试沿用现有状态机。

运行时正文见 [ENTRA 提示词](../packages/core/src/run-prompt.ts)。

| 使用场景 | 使用说明里的工具 |
| --- | --- |
| 核对旧决定、引用和对话 | `history_search` 定位，`history_read` 读原文。用户指向另一条可访问私聊时，先用 `history_threads` 找线程。 |
| 读取、保存和移除记忆 | `memory_search` 查持久事实和版本，`remember` 保存用户明确要求的私有事实，`forget_memory` 移除用户指定的 Bot 私有条目。 |
| 使用技能 | `skill_search` 查安装项，`skill_read` 读取指定版本。 |
| Bot 短问与任务 | `assistant_search` 找协作者，`send_message` 短问或补充，`delegate_task` 委派独立工作，`start_task` 开自己的任务。 |
| 查询任务进度 | `list_tasks` 分页查看当前线程发起的任务，可按状态筛选。`task_status` 按任务 ID 读取状态和执行次数。 |
| 群聊回合 | `channel_history` 回看、`channel_post` 发公开回复、`channel_assign` 请求群成员协助。 |

### 7.2 三层记忆（Memory Service）
- **三种作用域**：
  - `user.public`：用户基础信息与稳定全局偏好（用户授权 Agent 可读）。
  - `project.shared`：项目知识、技术约束、架构决策（仅项目成员 Agent 可读，跨项目隔离）。
  - `agent.private`：单个 Agent 的独立工作经验与角色习惯（仅当前 Agent 可读）。
- **记忆类型**：`Profile`（稳定事实/偏好）、`Log`（带日期经历/决定）、`Note`（低优先级笔记）、`OutcomeRef`（长期目标引用）。
- **权威隔离铁律**：项目级权威约束以版本化项目文件（如 `ARCHITECTURE.md`、`AGENTS.md`）为准，**禁止自动学习或 Dream Agent 覆盖权威约束**。

### 7.3 Dream Agent（后台记忆整理）
- **运行方式**：事件触发 + 定时触发，使用独立的轻量级后台模型，不启动完整 Coding CLI。
- **强制闭环**：`收集近期 Transcript` → `检索现有记忆` → `生成变更提案` → **`证据复核`（每条增删改必须附来源 Transcript 引用）** → `乐观锁/版本并发检查` → `写入并记录变更审计`。
- **安全边界**：复核不通过不写入；人工编辑绝对优先于自动整理；禁止根据时间推测计划已完成；禁止将 `agent.private` 自动升格为 `user.public` 或 `project.shared`。

### 7.4 Outcomes 与 Skill Engine
- **Outcomes & Routines**：管理持续性长期目标（`aim`、`needs`、`results`、关联 `routineIds` 与 `taskIds`）；Dream Agent 可更新进展引用，但不能无依据标记为 `completed`。
- **Skill 生命周期**：`经验识别` → `生成候选 SKILL.md` → `去重与作用域判定 (User/Project/Agent)` → `版本化保存` → `样例验证` → `按需加载与使用观测（检索/加载/实际使用/成败）`。未通过验证或用户确认的候选 Skill 不自动推广为全局/项目共享技能。

---

## 8. 免邮箱扫码组网与 Cloudflare 预留层

个人版完全去除账号体系、邮箱注册、SMTP 与第三方信令服务器，所有控制权收敛在本地 Daemon 与 Tailscale 私网内。

### 8.1 主链路：Tailscale + 一次性二维码配对

```mermaid
sequenceDiagram
    autonumber
    participant User as 用户 (Mac/Android)
    participant Host as 本机 ENTRA Server
    participant TS as Tailscale serve --tcp
    participant Phone as Android Flutter + Go tsnet

    Host->>TS: 启动 tailscale serve --tcp=3192 转发至 127.0.0.1:3192
    User->>Host: 打开「配对新设备」页面
    Host-->>User: 展示一次性二维码<br/>{tailnetEndpoint, pairCode(5m), serverPubKey, authKey?}
    User->>Phone: Android 端扫描二维码
    Phone->>Phone: 启动内置 Go tsnet 入网 (无 VpnService 冲突)
    Phone->>TS: 经 Tailnet TCP 直连握手并校验证书/serverPubKey
    TS->>Host: 透传连接至本机 Gateway
    Phone->>Host: 提交 pairCode + deviceInfo
    Host-->>Phone: 校验成功，签发 deviceToken (Flutter 基线存入应用私有目录)
    Phone<-->Host: 建立加密 WebSocket 会话 (RPC + AG-UI 事件流 + seq 补拉)
```

- **关键避坑约定**：宿主暴露端口必须使用 **`tailscale serve --tcp=<port>`**，严禁使用 `--http` 虚拟主机模式；因为 Android 内置 `tsnet` 通过本地 loopback TCP 代理接入时请求头为 `Host: 127.0.0.1:<localPort>`，HTTP 模式会直接拦截并返回 404。
- **Mac / Linux 桌面客户端**通过 Rust 适配器连接 `127.0.0.1` 上的守护进程。Android 使用配对后的 `deviceToken` 跨机访问。
- **设备吊销**：服务端本地保留 `devices` 注册表，任意设备丢失可在桌面端一键吊销其 `deviceToken`。

### 8.2 Cloudflare 预留边界（`EdgeRelayAdapter`）

在架构中预留独立的 `EdgeRelayAdapter` 接口与可选部署包 `apps/edge-relay`（基于 Cloudflare Workers Free）：
- **定位**：纯无状态边缘中继，**不保存用户核心数据，不接管主认证与实时对话主链路**。
- **未来启用场景**：
  1. **外部 Webhook 入口**：接收 GitHub / Telegram / 外部自动化平台的 Webhook 事件并安全投递给离线恢复后的本地 Daemon；
  2. **离线推送触发**：本地任务等待人工审批或长任务完成时，经 Worker 触发移动端推送通知；
  3. **临时公网受限入口**：在无法使用 Tailscale 的受限网络环境下作为加密隧道备选入口。

---

## 9. 精简 Monorepo 目录结构

从最初设计的 20 余个分散包收口为 **4 个应用 + 5 个核心包**，兼顾类型边界清晰与早期高速迭代：

```text
ENTRA/
├── apps/
│   ├── server/                 # TypeScript 常驻 Daemon（Fastify + WS + Tailnet 网关 + 扫码配对）
│   ├── desktop/                # Tauri 原生宿主与 SolidJS 桌面 / Web 界面
│   ├── client/                 # Flutter Android 客户端，含 entra_theme 与 tsnet 桥接
│   └── edge-relay/             # (预留) Cloudflare Workers Free 边缘中继（Webhook / 推送触发）
│
├── packages/
│   ├── contracts/              # 唯一契约源（JSON Schema / OpenAPI -> TS Validator + Dart Model 生成）
│   ├── storage/                # SQLite (WAL + FTS5) + Drizzle Schema + 本地文件仓（Memory/Skill/Transcript）
│   ├── providers/              # AgentProvider 接口 + GrokAcpDriver + CodexAppServerDriver + L1/L2 隔离执行器
│   ├── core/                   # Agent Registry + Conversation + Task/Run 状态机 + Approval + 设备授权
│   └── cognition/              # PromptComposer (保 Cache) + Memory + Dream Agent + Outcomes + Skill Engine
│
├── docs/
│   └── ARCHITECTURE.md         # 本文档
└── pnpm-workspace.yaml
```

---

## 10. M1–M5 实施路线与核心验收标准

下表保留原有里程碑的执行范围。原生移植以 [4.3 原生移动客户端](#43-原生移动客户端) 的主流程为验收依据。

| 里程碑 | 实施内容 | 核心验收标准 |
|---|---|---|
| **M1：骨架 + 双 CLI 执行 + 桌面工作台** | • 初始化 Monorepo 与 `contracts` TS/Dart 代码生成<br>• 落地 SQLite + Drizzle 核心表<br>• 实现 `GrokAcpDriver`、`CodexAppServerDriver` 和 `git worktree`<br>• Tauri 桌面端（macOS/Linux）实现工作台、三栏对话与内联 `TraceWaterfall` | 1. 内置运行器可以复用宿主机 CLI 登录态<br>2. Mac/Linux 桌面端可绑定 Grok Build 与 Codex CLI 并发起流式对话<br>3. 前端实时可见 TTFT、Token 速度与 Cache 命中率<br>4. 一键复制与 Diff/Artifact 预览可用 |
| **M2：免邮箱扫码组网 + Android 端打通** | • 实现 `tailscale serve --tcp` 网关与一次性二维码配对协议<br>• Android Flutter 端集成 Kotlin `MethodChannel` + Go `tsnet` AAR 与扫码页<br>• 完善移动端单栏响应式 UI 与断线 `seq` 补拉 | 1. 零邮箱/域名/VPS，Android 扫码后自动入网并取得 `deviceToken`；<br>2. 不占 Android `VpnService` 槽位，与系统代理应用同时运行不互斥；<br>3. 手机端可实时操控本机 Grok/Codex 执行任务并完成审批。 |
| **M3：认知层闭环（Cache 冻结 + 记忆 + Dream）** | • 实现 `PromptComposer`（保留原厂 base + `compactionEpoch` 冻结 + `SKILL.md` 指针）<br>• 实现三层记忆读写与项目隔离检索<br>• 上线后台 `DreamAgent`（证据复核 + 版本并发保护）及 Memory/Dream 管理页 | 1. 多轮对话保持稳定高 Cache 命中率，不破坏原厂工具调用；<br>2. 非项目成员 Agent 无法检索项目私有记忆；<br>3. Dream 能提取长期事实并纠正旧记忆，不把临时要求写入长期偏好，复核失败不落盘，不覆盖人工编辑。 |
| **M4：任务状态机 + Skill Engine + Outcomes** | • 补全 `Task` / `Run` / `Attempt` 持久化与恢复（含取消透传 CLI、失败摘要重建）<br>• 实现候选 Skill 提取、版本化、样例验证与观测统计<br>• 实现 `Outcomes` 与周期 `Routines` | 1. 客户端关闭不影响后台任务推进，重连后状态精确恢复；<br>2. 能从成功/纠偏任务生成候选 `SKILL.md` 并记录检索/加载/实际使用/成败指标；<br>3. 可追踪长期 Outcome 进展与定时 Routine 执行。 |
| **M5：A2UI + Cloudflare 预留 + 扩展能力** | • 接入 A2UI 白名单 Catalog 与 Flutter 基线渲染<br>• 实现 `apps/edge-relay`（Cloudflare Workers Webhook/推送）<br>• 扩展通用 `AcpDriver`（Claude Code / Antigravity）与可选 L3 Docker 后端 | 1. Agent 可动态生成受控表单、表格/图表与审批卡片并回传交互结果；<br>2. 外部 Webhook 可经 CF Worker 安全唤醒本地任务；<br>3. 支持按需切换 Docker 隔离后端与更多 ACP Agent。 |
