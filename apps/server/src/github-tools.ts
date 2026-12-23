import { writeRequestHint } from "./external-write.js";
import { createHash } from "node:crypto";
import { ConnectorRepositorySchema } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Call, Delivery, Reply } from "./connector-tools.js";
import type { ConnectorService } from "./connectors.js";
import { registerGitTools } from "./github-git.js";

export const githubWriteNames = [
  "github_manage_issue", "github_write_pull_request", "github_create_repository", "github_create_branch",
  "github_commit_file", "github_attach_file", "github_git", "github_git_push", "github_delete_branch",
];
export interface GitHubTools {
  service: ConnectorService;
  agentId: string;
  workspace?: string;
  visibleAttachment?: (messageId: string, artifactId: string) => boolean;
  canWrite: boolean;
  active(): boolean;
  reply: Reply;
  read<T>(call: Call, path: string): Promise<T>;
  write(call: Call, delivery: Delivery): Promise<unknown>;
  track<T>(call: Call, work: () => Promise<T>): Promise<T>;
}

const line = z.string().trim().min(1).max(240).regex(/^[^\p{Cc}]+$/u);
const body = z.string().min(1).max(8000);
const number = z.number().int().positive().safe();
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
export const branch = line.max(180).regex(/^[a-zA-Z0-9_][a-zA-Z0-9./_-]*$/u)
  .refine(name => !name.includes("..") && name.split("/").every(part => part && !part.startsWith(".") &&
    !part.endsWith(".") && !part.endsWith(".lock")), "Invalid branch name");
const file = line.refine(path => !path.includes("\\") && path.split("/").every(segment =>
  segment && ![".", "..", ".git"].includes(segment.toLowerCase())), "Use a repository-relative path");
const filePath = (value: string) => value.split("/").map(encodeURIComponent).join("/");
const users = z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}$/iu)).min(1).max(10);
const labels = z.array(line.max(50)).min(1).max(10);
const excerpt = z.string().transform(value => value.slice(0, 4000));
const author = z.object({ login: z.string() });
const item = z.object({
  id: z.number().optional(), number: number.optional(), html_url: z.string().optional(), state: z.string().optional(),
  title: excerpt.nullish(), body: excerpt.nullish(), user: author.nullish(), name: z.string().optional(),
  head: z.object({ sha, ref: z.string() }).optional(), base: z.object({ ref: z.string() }).optional(),
  merged: z.boolean().optional(), sha: sha.optional(), message: excerpt.optional(),
  commit: z.object({ sha: sha.optional(), message: excerpt.optional() }).optional(),
  ref: z.string().optional(), object: z.object({ sha }).optional(), full_name: z.string().optional(),
  labels: z.array(z.object({ name: z.string() })).optional(), assignees: z.array(author).optional(),
});
const result = (value: unknown) => z.union([item, z.array(item)]).parse(value);
export const repositoryArgs = { connectionId: z.string().uuid(), repository: ConnectorRepositorySchema };
const readOnly = { readOnlyHint: true, openWorldHint: true };
export const writing = { readOnlyHint: false, openWorldHint: true, destructiveHint: true };
const page = { page: number.max(10000).default(1), limit: number.max(30).default(10) };
const fileInfo = z.object({ name: z.string(), type: z.string(), path: z.string(), size: z.number(), sha });
const check = z.object({ id: number, name: z.string().nullable(), status: z.string(), conclusion: z.string().nullable(),
  html_url: z.string().nullish(), head_sha: sha.optional(), details_url: z.string().nullish() });
const createCall = (tool: string, args: { connectionId: string; repository: string; requestId?:string }, signal: AbortSignal): Call =>
  ({ kind: "github", id: args.connectionId, requestId:args.requestId,repository: args.repository, tool, signal });

export function registerGitHubTools(mcp: McpServer, tools: GitHubTools) {
  const { reply, track, read, write, canWrite } = tools;
  registerGitTools(mcp, tools);
  const repo = {...repositoryArgs,requestId:z.string().uuid().optional()};
  const target = { ...repo, number };
  mcp.registerTool("github_repository", {
    description: "Read a granted repo, directory, text file, branch list, commit history, PR files, reviews, comments or CI. Pass ref for checks and number (run ID) for jobs. List labels, assignees or recent events.",
    inputSchema: z.object({ ...repo, ...page, action: z.enum(["info", "directory", "file", "branches", "commits",
      "pull_files", "reviews", "comments", "runs", "jobs", "labels", "assignees", "events", "checks", "statuses"]), path: file.optional(), ref: branch.optional(),
      number: number.optional(), offset: z.number().int().nonnegative().default(0) }).strict(), annotations: readOnly,
  }, (args, { signal }) => reply(() => {
    const call = createCall("github_repository", args, signal);
    const base = "/repos/" + args.repository;
    const paging = "per_page=" + args.limit + "&page=" + args.page;
    const ref = args.ref && encodeURIComponent(args.ref);
    return track(call, async (): Promise<unknown> => {
      const get = (path: string) => read(call, base + path);
      switch (args.action) {
        case "info": return z.object({ full_name: z.string(), default_branch: z.string(), private: z.boolean(),
          description: excerpt.nullish(), archived: z.boolean(), html_url: z.string() }).parse(await get(""));
        case "directory":
        case "file": {
          if (args.action === "file" && !args.path) throw new ServiceError(400, "Specify the file path.");
          const value = await get("/contents" + (args.path ? "/" + filePath(args.path) : "") + (ref ? "?ref=" + ref : ""));
          if (args.action === "directory") {
            const items = z.array(fileInfo).parse(value);
            return { total: items.length, items: items.slice((args.page - 1) * args.limit, args.page * args.limit) };
          }
          const { content, encoding, ...entry } = fileInfo.extend({ type: z.literal("file"), content: z.string(), encoding: z.literal("base64") }).parse(value);
          const text = new TextDecoder("utf8", { fatal: true }).decode(Buffer.from(content, encoding));
          return { ...entry, text: text.slice(args.offset, args.offset + 12000), nextOffset: text.length > args.offset + 12000 ? args.offset + 12000 : null };
        }
        case "branches": return z.array(z.object({ name: z.string(), protected: z.boolean(), commit: z.object({ sha }) }))
          .parse(await get("/branches?" + paging));
        case "commits": return result(await get("/commits?" + paging + (ref ? "&sha=" + ref : "")));
        case "labels": return z.array(z.object({ name: z.string(), description: excerpt.nullish() })).parse(await get("/labels?" + paging));
        case "assignees": return z.array(author).parse(await get("/assignees?" + paging));
        case "events": return z.array(z.object({ id: z.string(), type: z.string(), created_at: z.string().nullish(), actor: author }))
          .parse(await get("/events?" + paging));
        case "jobs": {
          if (!args.number) throw new ServiceError(400, "Provide the workflow run ID in number.");
          return z.object({ total_count: z.number(), jobs: z.array(check.extend({
            steps: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() })).optional(),
          })) }).parse(await get("/actions/runs/" + args.number + "/jobs?" + paging));
        }
        case "runs": return z.object({ total_count: z.number(), workflow_runs: z.array(check.extend({
          event: z.string(), run_attempt: number.optional(), head_branch: z.string().nullish(),
        })) })
          .parse(await get("/actions/runs?" + paging + (ref ? "&branch=" + ref : "")));
        case "statuses":
        case "checks": {
          if (!ref) throw new ServiceError(400, "Provide ref.");
          const prefix = "/commits/" + ref;
          if (args.action === "checks") return z.object({ total_count: z.number(), check_runs: z.array(check) })
            .parse(await get(prefix + "/check-runs?" + paging));
          return z.object({ state: z.string(), statuses: z.array(z.object({ context: z.string(), state: z.string(),
            target_url: z.string().nullable(), description: excerpt.nullish() })) }).parse(await get(prefix + "/status?" + paging));
        }
        default: {
          if (!args.number) throw new ServiceError(400, "Provide the issue or PR number.");
          if (args.action === "pull_files") return z.array(z.object({ filename: z.string(), status: z.string(),
            additions: z.number(), deletions: z.number(), patch: excerpt.optional() }))
            .parse(await get("/pulls/" + args.number + "/files?" + paging));
          return result(await get((args.action === "reviews" ? "/pulls/" : "/issues/") + args.number + "/" + args.action + "?" + paging));
        }
      }
    });
  }));
  if (!canWrite) return;
  function change(tool: string, args: { connectionId: string; repository: string; action?: string }, signal: AbortSignal,
    method: string, path: string, data?: object, exact?: string) {
    const summary = [tool.replaceAll("_", " "), args.action, args.repository].filter(Boolean).join(" · ");
    return write(createCall(tool, args, signal), { path, method, body: data, result, summary,
      exact: method + " " + path + "\n" + (exact ?? JSON.stringify(data ?? {}, null, 2)) });
  }
  // MCP advertises only object schemas. Validate each action strictly before dispatch.
  mcp.registerTool("github_manage_issue", {
    description: "Manage issues or PRs: edit issue, close, reopen, assign users, add or remove labels." + writeRequestHint,
    inputSchema: z.object({ ...target, action: z.enum(["edit","close","reopen","assign","add_labels","remove_label"]),
      title: line.optional(), body: body.optional(), reason: z.enum(["completed","not_planned"]).optional(),
      assignees: users.optional(), labels: labels.optional(), label: line.max(50).optional() }).strict(), annotations: writing,
  }, (input, { signal }) => reply(() => {
    const a = z.discriminatedUnion("action", [
      z.object({ ...target, action: z.literal("edit"), title: line, body: body.optional() }).strict(),
      z.object({ ...target, action: z.literal("close"), reason: z.enum(["completed", "not_planned"]).optional() }).strict(),
      z.object({ ...target, action: z.literal("reopen") }).strict(),
      z.object({ ...target, action: z.literal("assign"), assignees: users }).strict(),
      z.object({ ...target, action: z.literal("add_labels"), labels }).strict(),
      z.object({ ...target, action: z.literal("remove_label"), label: line.max(50).refine(value => value !== "." && value !== "..") }).strict(),
    ]).parse(input);
    const path = "/repos/" + a.repository + "/issues/" + a.number;
    const send = (method: string, suffix: string, data?: object) => change("github_manage_issue", a, signal, method, path + suffix, data);
    switch (a.action) {
      case "assign": return send("POST", "/assignees", { assignees: a.assignees });
      case "add_labels": return send("POST", "/labels", { labels: a.labels });
      case "remove_label": return send("DELETE", "/labels/" + encodeURIComponent(a.label));
      case "edit": return send("PATCH", "", { title: a.title, body: a.body });
      case "reopen": return send("PATCH", "", { state: "open" });
      case "close": return send("PATCH", "", { state: "closed", state_reason: a.reason });
    }
  }));
  mcp.registerTool("github_write_pull_request", {
    description: "Open, edit, close or reopen a PR, request reviewers, submit a review or merge a specific head SHA. Use github_write_issue for comments." + writeRequestHint,
    inputSchema: z.object({ ...repo, action: z.enum(["create","edit","close","reopen","request_review","review","merge"]),
      number: number.optional(), title: line.optional(), body: body.optional(), head: branch.optional(), base: branch.optional(),
      draft: z.boolean().optional(), reviewers: users.optional(), sha: sha.optional(),
      event: z.enum(["APPROVE","REQUEST_CHANGES","COMMENT"]).optional(), method: z.enum(["merge","squash","rebase"]).optional() }).strict(), annotations: writing,
  }, (input, { signal }) => reply(() => {
    const a = z.discriminatedUnion("action", [
      z.object({ ...repo, action: z.literal("create"), title: line, head: branch, base: branch, body: body.optional(), draft: z.boolean().default(false) }).strict(),
      z.object({ ...target, action: z.literal("edit"), title: line, body: body.optional() }).strict(),
      z.object({ ...target, action: z.literal("close") }).strict(),
      z.object({ ...target, action: z.literal("reopen") }).strict(),
      z.object({ ...target, action: z.literal("request_review"), reviewers: users }).strict(),
      z.object({ ...target, action: z.literal("review"), event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]), sha, body }).strict(),
      z.object({ ...target, action: z.literal("merge"), sha, method: z.enum(["merge", "squash", "rebase"]).default("merge") }).strict(),
    ]).parse(input);
    const path = "/repos/" + a.repository + "/pulls" + ("number" in a ? "/" + a.number : "");
    const send = (method: string, suffix: string, data: object) => change("github_write_pull_request", a, signal, method, path + suffix, data);
    switch (a.action) {
      case "create":
        if (a.head === a.base) throw new ServiceError(400, "Choose different source and target branches for the PR.");
        return send("POST", "", { title: a.title, head: a.head, base: a.base, draft: a.draft, body: a.body });
      case "edit": return send("PATCH", "", { title: a.title, body: a.body });
      case "close": return send("PATCH", "", { state: "closed" });
      case "reopen": return send("PATCH", "", { state: "open" });
      case "request_review": return send("POST", "/requested_reviewers", { reviewers: a.reviewers });
      case "review": return send("POST", "/reviews", { commit_id: a.sha, body: a.body, event: a.event });
      case "merge": return send("PUT", "/merge", { sha: a.sha, merge_method: a.method });
    }
  }));
  mcp.registerTool("github_create_repository", {
    description: "Create an explicitly pre-granted owner/repo under your user or its organization. Requires user identity and approval." + writeRequestHint,
    inputSchema: z.object({ ...repo, private: z.boolean().default(true), description: line.optional() }).strict(), annotations: writing,
  }, (a, { signal }) => reply(() => {
    const [owner, name] = a.repository.split("/");
    const account = tools.service.forBot(tools.agentId).find(({ account }) => account.id === a.connectionId)?.account;
    const path = owner === account?.label.toLowerCase() ? "/user/repos" : "/orgs/" + owner + "/repos";
    return change("github_create_repository", a, signal, "POST", path, { name, private: a.private, description: a.description, auto_init: true });
  }));
  mcp.registerTool("github_create_branch", {
    description: "Create a branch from an exact commit in a writable repository." + writeRequestHint,
    inputSchema: z.object({ ...repo, branch, sha }).strict(), annotations: writing,
  }, (a, { signal }) => reply(() => change("github_create_branch", a, signal, "POST",
    "/repos/" + a.repository + "/git/refs", { ref: "refs/heads/" + a.branch, sha: a.sha })));
  const visible = tools.visibleAttachment;
  if (visible) mcp.registerTool("github_attach_file", {
    description: "Commit an attachment from this conversation to a new repository file. Use messageId and artifactId from history_read. Use the returned link in a separate comment." + writeRequestHint,
    inputSchema: z.object({ ...repo, branch, path: file, messageId: line, artifactId: line }).strict(), annotations: writing,
  }, (a, { signal }) => reply(() => {
    tools.service.authorize(tools.agentId, a.connectionId, "github", true, a.repository);
    const valid = () => visible(a.messageId, a.artifactId);
    if (!valid()) throw new ServiceError(404, "Attachment unavailable in this conversation.");
    const { artifact, content } = tools.service.readAttachment(a.artifactId);
    const path = "/repos/" + a.repository + "/contents/" + filePath(a.path);
    const digest = createHash("sha256").update(content).digest("hex");
    return write(createCall("github_attach_file", a, signal), { valid, path, method: "PUT",
      summary: "Publish attachment · " + a.repository,
      exact: JSON.stringify({ ...a, name: artifact.name, mimeType: artifact.mimeType, bytes: content.length, sha256: digest }, null, 2),
      body: { message: "Add " + a.path, branch: a.branch, content: content.toString("base64") },
      result: value => z.object({ content: z.object({ html_url: z.string(), sha }) }).parse(value).content,
    });
  }));
  mcp.registerTool("github_commit_file", {
    description: "Commit a UTF-8 file. To update or delete provide its current blob SHA." + writeRequestHint,
    inputSchema: z.object({ ...repo, action: z.enum(["put","delete"]), branch, path: file, message: line,
      content: z.string().max(16000).optional(), sha: sha.optional() }).strict(), annotations: writing,
  }, (input, { signal }) => reply(() => {
    const a = z.discriminatedUnion("action", [
      z.object({ ...repo, action: z.literal("put"), branch, path: file, message: line, content: z.string().max(16000), sha: sha.optional() }).strict(),
      z.object({ ...repo, action: z.literal("delete"), branch, path: file, message: line, sha }).strict(),
    ]).parse(input);
    return change("github_commit_file", a, signal, a.action === "put" ? "PUT" : "DELETE",
    "/repos/" + a.repository + "/contents/" + filePath(a.path),
    { branch: a.branch, message: a.message, sha: a.sha, ...(a.action === "put" && { content: Buffer.from(a.content).toString("base64") }) },
    JSON.stringify({ branch: a.branch, message: a.message, sha: a.sha }) + (a.action === "put" ? "\n" + a.content : ""));
  }));
}
