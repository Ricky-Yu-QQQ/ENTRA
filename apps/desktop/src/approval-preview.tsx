import { For, Show } from "solid-js";
import { GitHubOperationSchema, type Approval } from "@entra/contracts";
import { t } from "./preferences";

type Request = Pick<Approval, "summary" | "commandOrArgs" | "toolName">;

function object(raw: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}

export function connectorPreview(request: Request): {
  title: string; scope?: string; fields: Record<string, unknown> & { account: string; repository?: string }; content: string;
} | undefined {
  const data = object(request.commandOrArgs);
  if (!data || typeof data.account !== "string" || typeof data.exact !== "string") return;
  if (data.connector === "gmail" && request.toolName === "gmail_send") {
    const [to, subject, , ...body] = data.exact.split("\n");
    return { title: t("发送 Gmail 邮件", "Send Gmail message"), content: body.join("\n"),
      fields: { account: data.account, to, subject }, scope: t("发送邮件（所有收件人）", "Send email to any recipient") };
  }
  if (data.connector !== "github" || !request.toolName.startsWith("github_") || typeof data.repository !== "string") return;
  const op = GitHubOperationSchema.safeParse(data.operation);
  const scopes = { issues: t("Issue 与评论", "Issues and comments"), pulls: t("创建、修改与评审 PR", "Create, edit and review PRs"),
    code: t("提交与推送代码", "Commit and push code"), merge: t("合并 PR", "Merge PRs"),
    deleteBranch: t("删除远端分支", "Delete remote branches") };
  const scope = op.success ? scopes[op.data] : undefined;
  const action = request.summary.split(" · ")[1];
  const pr = data.operation === "pulls";
  const verbs = new Map([
    ["create",pr ? t("创建 PR","Open PR") : t("创建 Issue","Open issue")], ["edit",pr ? t("修改 PR","Edit PR") : t("修改 Issue","Edit issue")],
    ["close",pr ? t("关闭 PR","Close PR") : t("关闭 Issue","Close issue")], ["reopen",pr ? t("重新打开 PR","Reopen PR") : t("重新打开 Issue","Reopen issue")], ["assign",t("指派负责人","Assign users")],
    ["add_labels",t("添加标签","Add labels")], ["remove_label",t("移除标签","Remove label")], ["review",t("提交 PR 评审","Review PR")],
    ["request_review",t("邀请评审","Request review")], ["merge",scopes.merge], ["put",t("提交文件","Commit file")], ["delete",t("删除文件","Delete file")],
  ]);
  const title = data.operation === "deleteBranch" ? t("删除远端分支","Delete remote branch")
    : request.summary.startsWith("Comment on ") ? t("发表评论","Post comment")
    : request.summary.startsWith("Create GitHub issue") ? t("创建 Issue","Open issue")
    : request.summary.startsWith("Close GitHub PR") ? t("关闭 PR","Close PR")
    : request.summary.startsWith("Close GitHub issue") ? t("关闭 Issue","Close issue")
    : verbs.get(action) ?? request.summary;
  const endpoint = request.toolName === "github_write_issue" ? null : data.exact.match(/^(POST|PATCH|DELETE|PUT) (\/repos\/[^\n]+)\n/u);
  const content = data.exact.slice(endpoint?.[0].length ?? 0);
  const target = endpoint?.[2].slice(("/repos/" + data.repository).length) ?? request.summary.match(/#\d+$/u)?.[0];
  const fields = { account: data.account, repository: data.repository, ...(target && {target}) };
  const args = endpoint || request.toolName === "github_attach_file" || request.toolName === "github_delete_branch" ? object(content) : undefined;
  return { title, scope, fields: { ...args, ...fields }, content: args ? "" : content };
}

function Fields(p: { values: Record<string, unknown> }) {
  const titles = new Map(Object.entries({
    owner:"所有者", repo:"仓库", issue_number:"Issue 编号", state:"状态",
    account:"账号", repository:"仓库", to:"收件人", subject:"主题", title:"标题", body:"正文", target:"目标",
    base:"目标分支", head:"来源分支", branch:"分支", sha:"提交 SHA", draft:"草稿", reviewers:"评审人", event:"评审结果", merge_method:"合并方式",
    command:"命令", path:"路径", file_path:"文件", cwd:"工作目录", description:"说明", message:"提交说明", labels:"标签", assignees:"负责人",
  }));
  return <dl class="approval-fields"><For each={Object.entries(p.values)}>{([key,value]) =>
    <><dt>{t(titles.get(key) ?? key,key)}</dt><dd dir="auto">{typeof value === "string" ? value : JSON.stringify(value,null,2)}</dd></>
  }</For></dl>;
}

export function ApprovalPreview(p: { request: Request; preview: ReturnType<typeof connectorPreview> }) {
  const raw = () => p.request.commandOrArgs;
  const args = () => object(raw());
  const command = () => String(args()?.command ?? raw()).trim();
  const operation = () => {
    const tool = p.request.toolName;
    if (tool === "github.update_issue") return t("修改 GitHub Issue","Update GitHub issue");
    if (tool === "fileChange") return t("修改文件","Modify files");
    if (tool === "permissions") return t("申请额外权限","Request additional permissions");
    if (tool === "commandExecution" || args()?.command || /^(bash|shell|terminal)$/iu.test(tool)) {
      const simple = command().match(/^(git status|git diff|git push|git commit|npm test|npm install|mkdir|rm|mv|cp|ls|cat|curl)(?:\s|$)/u);
      if (simple && !/[|;&<>`$\n]/u.test(command())) {
        const actions = new Map(Object.entries({
          "git status":"查看 Git 工作区状态", "git diff":"查看代码差异", "git push":"向远端推送代码", "git commit":"创建 Git 提交",
          "npm test":"运行项目测试", "npm install":"安装依赖", mkdir:"创建目录", rm:"删除文件或目录", mv:"移动或重命名文件",
          cp:"复制文件", ls:"列出目录内容", cat:"读取文件", curl:"发起网络请求",
        }));
        return t(actions.get(simple[1]) ?? simple[1], "Run " + simple[1]);
      }
      const program = command().match(/^[\w./-]+/u)?.[0]?.split("/").pop();
      return t("运行命令","Run command") + (program ? " · " + program : "");
    }
    return tool.replaceAll("_", " ");
  };
  return <Show when={p.preview} fallback={<>
    <strong>{operation()}</strong>
    <Show when={p.request.summary && !/^Approve (Codex )?.+\?$/u.test(p.request.summary) && p.request.summary !== raw()}>
      <p>{p.request.summary}</p>
    </Show>
    <Show when={args()} fallback={<Show when={raw()}><code dir="ltr">{raw()}</code></Show>}>
      {values => <>
        <Fields values={values()} />
        <details><summary>{t("查看原始请求","View original request")}</summary><code>{p.request.toolName}{"\n"}{raw()}</code></details>
      </>}
    </Show>
  </>}>{preview => <>
    <Fields values={preview().fields} />
    <Show when={preview().content}><div class="approval-content" dir="auto">{preview().content}</div></Show>
    <details><summary>{t("查看原始请求","View original request")}</summary><code>{p.request.toolName}{"\n"}{raw()}</code></details>
  </>}</Show>;
}
