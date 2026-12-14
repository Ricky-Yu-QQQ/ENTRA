# 用 Cloudflare 免费方案连接自己的 GitHub App

只要让 Bot 查仓库、读写代码、处理 Issue 或 PR，可以直接在「连接器 → GitHub → 连接账号」填写[细粒度个人访问令牌](https://github.com/settings/personal-access-tokens/new)。只选择需要的仓库和权限。此模式直接访问 GitHub，不需要 Cloudflare。

需要独立的 `[bot]` 身份、收到 `@提及` 或 CI 失败时自动创建任务，再按下面的步骤配置。每个用户使用自己的 GitHub 账号、GitHub App 和 Cloudflare 账号。桌面包不内置中转地址或应用凭据。配置保存在当前守护进程的工作区，同一主机上的 Bot 仍需逐个授权。

## 1. 部署个人 Worker

准备一个 GitHub 个人账号、Cloudflare 免费账号、Node.js 24 和这个项目的源码。在仓库根目录执行以下命令。首次登录会打开浏览器，请确认所选 Cloudflare 账号属于你。

```sh
npm ci
npx wrangler@4 login
npx wrangler@4 whoami
npx wrangler@4 deploy -c apps/edge-relay/wrangler.github.toml
```

记下输出的 HTTPS 地址，例如 `https://entra-github.yourname.workers.dev`。后续请替换成你自己的实际地址，**不要填写别人的 Worker**。若尚未创建 [workers.dev 子域名](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)，按提示创建。若账号内已经有名为 `entra-github` 的其他服务，部署前请先修改配置文件中的 `name`。尚未上传密钥时请求会返回 503。

这里使用独立的 `wrangler.github.toml`，和通用中转服务分开。配置采用 SQLite Durable Objects 和可休眠的 WebSocket。无需购买域名、开公网端口或开通付费计划。[Workers 免费额度](https://developers.cloudflare.com/workers/platform/limits/)与 [Durable Objects 免费额度](https://developers.cloudflare.com/durable-objects/platform/pricing/)分别计算，各自有每天 10 万次请求等限制。配额按 Cloudflare 账号计算，还包括 CPU 和运行时长等限制。免费额度用尽会导致请求失败。大量仓库或频繁触发时请关注控制台用量。

## 2. 创建个人 GitHub App

在浏览器所在的电脑执行，最后两个参数分别替换为步骤 1 的地址和 GitHub 登录名（不带 @）。

```sh
node apps/edge-relay/register-github.mjs https://entra-github.yourname.workers.dev your-login
```

1. 打开终端输出的本机一次性链接，有效期一小时。核对登录账号和中转地址，点「去 GitHub 确认注册」。应用名若已被占用可换一个。
2. GitHub 确认后会返回本机。打开应用设置，勾选 **Enable Device Flow** 并保存。安装范围保持 **Only on this account**。检查 Webhook 已启用，地址为自己的 Worker 地址加 `/github/events`，格式为 JSON。
3. 查看终端打印的私有目录，通常位于 `~/.config/entra/github-app-xxxxxx`。里面的 `worker.json` 包含私钥、客户端密钥、Webhook 密钥、客户端 ID 和所有者 ID。不要分享到聊天、提交到仓库或放在 Bot 可读目录。`client.json` 只含下一步要用的三个公开配置值。

脚本通过 [GitHub App 注册清单](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) 创建私有应用。配置包含 Contents、Issues、Pull requests 读写及 Actions、Checks、Commit statuses 只读。需要的事件有 issues、issue_comment、pull_request、pull_request_review 和 check_suite。只支持该个人账号及其名下的仓库。若回调失败，请先到 [GitHub Apps 设置](https://github.com/settings/apps) 检查应用是否已创建，避免重复注册。

## 3. 上传密钥并连接桌面端

将 DIR 替换成步骤 2 输出的实际目录。在仓库根目录执行以下命令。

```sh
DIR="$HOME/.config/entra/github-app-xxxxxx"
npx wrangler@4 secret bulk "$DIR/worker.json" -c apps/edge-relay/wrangler.github.toml
cat "$DIR/client.json"
```

打开「连接器 → GitHub → 连接设置 → 配置 Cloudflare 中转」。按下表填写，**不要把 worker.json 的内容填入客户端**。

| 桌面端字段 | client.json 字段 | 示例 |
| --- | --- | --- |
| 客户端 ID | ENTRA_GITHUB_CLIENT_ID | GitHub 给出的 Client ID，和数字 App ID 不同 |
| 应用标识 | ENTRA_GITHUB_APP_SLUG | entra-your-login |
| 自己的 Worker 地址 | ENTRA_GITHUB_RELAY_URL | https://entra-github.yourname.workers.dev |

保存后点「安装 GitHub App 并选择仓库」，建议先只选一个测试仓库。回到 ENTRA 点「连接账号」，按设备码提示登录。给需要使用的 Bot 授权指定仓库，按需选择个人或 GitHub App 身份。写入仍会逐次审批。独立运行守护进程时也可用上述三个同名环境变量配置，修改后重启进程，界面保存的应用设置优先。

## 4. 在其他电脑上使用

同一工作区只需要在界面配置一次。应用标识、客户端 ID 和 Worker 地址会自动同步到可信电脑，私钥和 Webhook 密钥留在 Worker。其他电脑可直接用浏览器登录不同账号。如需共用已连接的账号，在其他主机打开「连接器 → GitHub」，找到已发现的账号，点「加入连接器」。加入时至少一台已有副本的主机需要在线，之后每台主机可以独立运行和继续分享。只邀请可信主机，加入后会在本机加密保存账号凭据。无需复制配置文件或上传 Worker 密钥。

在任一已加入的主机上可给其他主机的 Bot 修改仓库授权和添加自动化。多个 Bot 可以监听同一事件，按各自规则创建任务。若某个 Bot 的主机离线，其他已同步规则的成员收到事件后可保留跨机投递记录，待其重新连接后补发。详见[工作区共享连接器](../desktop/README.md#工作区共享连接器)。

## 5. 验证和停用

- 在仓库授权下添加「提到我」规则，任务要求可以填「总结本次问题，不在 GitHub 发布回复」。在新 Issue、PR、评论或评审中输入 `@你的应用标识`。在「最近触发的任务」查看结果。仅安装应用不会自动回复。
- 没有触发时，检查应用安装范围、规则、登录账号和 GitHub App 的 Advanced → Recent Deliveries。刚注册时的首次 ping 可能早于密钥上传，上传后可重新投递。204 表示 Worker 已处理通知，还要确认桌面端在线、规则匹配。掉线会重连。若所有订阅端都离线，Worker 不会补发，请在 GitHub 重新投递。
- 用户身份读写和设备码登录直接访问 GitHub。Worker 为签发仓库令牌、订阅事件及续期处理 GitHub 用户令牌或刷新令牌。Worker 验证签名、账号与仓库所有者，只转发规则所需字段，不存储事件正文。个人令牌不会交给 Worker。
- 停用时移除自动化、断开对应账号，点「连接设置 → 清除应用配置」。若还设置了主机环境变量，也应移除后重启。可改用个人令牌。完全停用时再从 GitHub 卸载应用并在 Cloudflare 删除自己部署的 Worker。
