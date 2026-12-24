import { connectorOperationId, externalWrite, writeRequestHint } from "./external-write.js";
import { createHash } from "node:crypto";
import { ConnectorRepositorySchema, repositoryAccess, type GitHubOperation, type ConnectorKind } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { githubWriteNames, registerGitHubTools } from "./github-tools.js";
import type { ConnectorService } from "./connectors.js";
import type { LocalRunMcpContext } from "./local-mcp.js";
import { deriveConnectorCapabilities } from "./dot-mcp/identity.js";

// Reads check the Bot grant at invocation. Writes additionally check the operation policy in write().
export const connectorHandledTools = [
  "connector_accounts", "github_read_issues", "github_read_pull_requests", "github_repository", "github_gh",
  "gmail_search", "gmail_read", "outlook_search", "outlook_read",
  "github_write_issue", ...githubWriteNames, "gmail_send", "outlook_send",
];
export const localRunConnectorCapabilities = deriveConnectorCapabilities(connectorHandledTools);
const connectionId = z.string().uuid();
const readLimit = z.number().int().min(1).max(10).default(5);
const issueNumber = z.number().int().min(1).safe();
const line = z.string().trim().min(1).max(240).regex(/^[^\r\n]+$/u);
const description = z.string().trim().min(1).max(4000);
const readOnly = { readOnlyHint: true, openWorldHint: true };
export type Reply = (work: () => unknown | Promise<unknown>) => Promise<CallToolResult>;
export type Call = { requestId?:string; id: string; kind: ConnectorKind; tool: string; signal: AbortSignal; repository?: string };
export type Delivery = { localOnly?: boolean; valid?: () => boolean; summary: string; exact: string; path: string; body?: unknown; method?: string;
  verify?: () => Promise<void>; result?: (value: unknown) => unknown; execute?: (authorized: () => boolean) => Promise<unknown> };

// Derive the operation from the validated server-side dispatch, never from model-supplied permissions.
function githubOperation(call: Call, delivery: Delivery): GitHubOperation | undefined {
  switch (call.tool) {
    case "github_write_issue": case "github_manage_issue": return "issues";
    case "github_write_pull_request": return delivery.path.endsWith("/merge") ? "merge" : "pulls";
    case "github_delete_branch": return "deleteBranch";
    case "github_commit_file": case "github_attach_file": case "github_create_branch": case "github_git_push": return "code";
    default: return undefined;
  }
}

function encode(value: string) { return encodeURIComponent(value); }

export function registerConnectorTools(mcp: McpServer, context: LocalRunMcpContext, service: ConnectorService, reply: Reply,
  workspace?: string, visibleAttachment?: (messageId: string, artifactId: string) => boolean, beforeWrite?: () => void, database?: import("@entra/storage").EntraDatabase) {
  const { agentId, id: runId } = context.run;
  const permitted = service.forBot(agentId);
  if (!permitted.length) return;
  const read = <T>(call: Call, path: string) => service.request<T>(agentId, call.id, call.kind, false, call.repository,
    path, undefined, call.signal, () => context.authorize(true));
  function audit(call: Call, status: "completed" | "failed" | "denied") {
    service.record({ agentId, runId, connectionId: call.id, tool: call.tool, status });
  }
  async function track<T>(call: Call, work: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await work();
    } catch (error) {
      audit(call, error instanceof ServiceError && [403, 409].includes(error.statusCode) ? "denied" : "failed");
      throw error;
    }
    audit(call, "completed");
    return result;
  }
  async function write(call: Call, delivery: Delivery) {
    beforeWrite?.();
    const current = context.connectorFence?.();
    if (current && !current()) throw new ServiceError(409,"Process the latest user input before writing.");
    service.authorize(agentId, call.id, call.kind, !delivery.localOnly, call.repository);
    const entry = permitted.find(({ account }) => account.id === call.id);
    if (!entry) throw new ServiceError(403, "This connector account is not available.");
    const { account } = entry;
    let { grant } = entry;
    let operation = githubOperation(call, delivery);
    // GitHub shares issue numbers and endpoints with PRs. Resolve the actual
    // target before consulting policy, including when a model uses an issue tool.
    const issuePath = operation === "issues" && delivery.path.match(/^(\/repos\/[^/]+\/[^/]+\/issues\/(\d+))(?:\/|$)/u);
    if (issuePath) {
      const target = z.object({ number: z.literal(Number(issuePath[2])), pull_request: z.object({}).optional() })
        .parse(await read(call, issuePath[1]!));
      if (target.pull_request) operation = "pulls";
    }
    const policy = operation ? repositoryAccess(call.repository!, grant)[operation] ?? "deny"
      : call.tool === "gmail_send" && grant.autoApproveWrites ? "auto" : "ask";
    if (policy === "deny" || (call.tool === "github_create_repository" && grant.githubAccess)) {
      throw new ServiceError(403, "This operation is not allowed in this repository.");
    }
    const authorized = () => (!current || current()) && context.authorize(true) && (delivery.valid?.() ?? true) && service.forBot(agentId).some(item => item.grant === grant);
    if (!authorized()) throw new ServiceError(409, "The grant changed. Try again.");
    const identity = call.kind === "github" ? " · " + (grant.githubIdentity === "bot" ? "GitHub App [bot]" : "GitHub user") : "";
    const key = createHash("sha256").update(JSON.stringify([call.id, call.tool, call.repository, delivery.path, delivery.body, delivery.method, delivery.exact, identity])).digest("hex");
    const operationId=connectorOperationId(agentId,key,call.requestId);
    const attemptKey=operationId+":"+key;
    const attempts = context.connectorWrites;
    const existing = attempts.get(attemptKey);
    if (existing) return existing;
    const action = track(call, async () => {
      if (delivery.verify) {
        await delivery.verify();
        if (!authorized()) throw new ServiceError(409, "Connector access changed.");
      }
      const remember = operation || call.tool === "gmail_send" ? () => {
        if (call.signal.aborted || !authorized()) throw new ServiceError(409, "Connector access changed.");
        const githubAccess = operation ? grant.repositories.map(repo => {
          const rule = repositoryAccess(repo, grant);
          return repo === call.repository ? { ...rule, [operation]: "auto" as const } : rule;
        }) : undefined;
        service.setGrant({ ...grant, githubAccess, autoApproveWrites: operation ? undefined : true });
        grant = service.forBot(agentId).find(item => item.account.id === call.id)!.grant;
      } : undefined;
      const approved = policy === "auto" || await context.requestConnectorApproval({
        toolName: call.tool, summary: operation === "pulls" && issuePath
          ? delivery.summary.replace("GitHub issue ", "GitHub PR ").replace("github manage issue", "github manage PR") : delivery.summary,
        commandOrArgs: JSON.stringify({ connector: call.kind, account: account.label + identity,
          repository: call.repository, operation: operation ?? (call.tool === "gmail_send" ? "send" : undefined),
          exact: delivery.exact }), riskLevel: "high",
      }, call.signal, remember);
      if (!approved || !authorized()) throw new ServiceError(403, "The connector operation was declined or cancelled.");
      if (delivery.verify && policy !== "auto") await delivery.verify();
      if (!delivery.localOnly) await context.workspace?.verifyOrigin(context.run);
      beforeWrite?.();
      if (call.signal.aborted || !authorized()) throw new ServiceError(409, "Connector access changed.");
      const merge = call.tool === "github_write_pull_request" && delivery.path.match(/\/pulls\/(\d+)\/merge$/u);
      const sha = (delivery.body as {sha?:string}|undefined)?.sha;
      const source = {agent:agentId,account:call.id};
      const check = call.tool==="gmail_send" ? {...source,type:"gmail" as const} :
        merge && call.repository && sha ? {...source,type:"merge" as const,repository:call.repository,number:Number(merge[1]),sha} : undefined;
      if (database && check?.type==="gmail") {
        const raw = Buffer.from((delivery.body as {raw:string}).raw,"base64url");
        delivery.body={raw:Buffer.concat([Buffer.from("Message-ID: <"+operationId+"@entra.invalid>\r\n"),raw]).toString("base64url")};
      }
      const send = async () => {
      const value = delivery.execute ? await delivery.execute(authorized) : await service.request(agentId, call.id, call.kind, true, call.repository,
        delivery.path, delivery.body, call.signal, authorized, delivery.method);
      if (call.kind !== "github") return { sent: true };
      const result = delivery.execute ? value : delivery.result ? delivery.result(value) : githubItem.parse(value);
      return operation && result && typeof result === "object" && !Array.isArray(result)
        ? { ...result, entraApproval: { operation, decision: policy === "auto" ? "automatic" : "approved" } }
        : result;
      };
      if (delivery.localOnly || !database) return send();
      const taskId = context.run.taskId;
      const requestId = operationId;
      return externalWrite(database, {kind:call.tool,requestId,digest:key,taskId,check}, send);
    });
    attempts.set(attemptKey, action);
    if (delivery.localOnly) {
      const clear = () => attempts.delete(attemptKey);
      void action.then(clear, clear);
    }
    return action;
  }

  mcp.registerTool("connector_accounts", {
    description: "List the ENTRA-managed GitHub, Gmail, and Outlook accounts available to this Bot. Use their connection IDs and GitHub repository grants.",
    inputSchema: z.object({}).strict(), annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => reply(() => service.forBot(agentId).map(({ account, grant }) => ({
    connectionId: account.id, service: account.kind, account: account.label,
    access: grant.access, ...(grant.access === "write" && { autoApproveWrites: grant.autoApproveWrites === true }),
    ...(account.kind === "github" && { identity: grant.githubIdentity ?? "user" }), ...(grant.repositories.length && { repositories: grant.repositories }),
    ...(grant.githubAccess && { githubAccess: grant.githubAccess }),
    ...(grant.writeRepositories && { writeRepositories: grant.writeRepositories }),
  }))));

  const has = (kind: ConnectorKind, writing = false) => permitted.some(({ account, grant }) =>
    account.kind === kind && (!writing || account.canWrite && grant.access === "write"));
  if (has("github")) {
    registerGitHubTools(mcp, { service, agentId, workspace, visibleAttachment, reply, read, write, track,
      active: () => context.authorize(true), canWrite: has("github", true) });
    for (const [collection, tool, label] of [
      ["issues", "github_read_issues", "Issues"], ["pulls", "github_read_pull_requests", "pull requests"],
    ] as const) {
      mcp.registerTool(tool, {
        description: "List or read GitHub " + label + " in an approved repository. Use connector_accounts to find repositories.",
        inputSchema: z.object({ connectionId, repository: ConnectorRepositorySchema, number: issueNumber.optional(), limit: readLimit }).strict(),
        annotations: readOnly,
      }, ({ connectionId: id, repository, number, limit }, { signal }) => {
        const call: Call = { kind: "github", id, repository, tool, signal };
        return reply(() => track(call, async () => {
          const path = "/repos/" + repository + "/" + collection;
          if (number) return githubItem.parse(await read(call, path + "/" + number));
          const results = z.array(githubItem).parse(await read(call, path + "?state=all&per_page=" + limit));
          return { items: results.slice(0, limit) };
        }));
      });
    }
    if (has("github", true)) {
      const repo = { requestId:z.string().uuid().optional(), connectionId, repository: ConnectorRepositorySchema };
      const tool = "github_write_issue";
      mcp.registerTool(tool, {
        description: "Create an issue, comment on an issue, or close an issue in a granted GitHub repository." + writeRequestHint,
        inputSchema: z.object({ ...repo, action: z.enum(["create", "comment", "close"]),
          number: issueNumber.optional(), title: line.optional(), body: description.optional() }).strict(),
        annotations: { openWorldHint: true, destructiveHint: true },
      }, (input, { signal }) => reply(() => {
        const args = z.discriminatedUnion("action", [
          z.object({ ...repo, action: z.literal("create"), title: line, body: description.optional() }).strict(),
          z.object({ ...repo, action: z.literal("comment"), number: issueNumber, body: description }).strict(),
          z.object({ ...repo, action: z.literal("close"), number: issueNumber }).strict(),
        ]).parse(input);
        const { connectionId: id, repository, action } = args;
        const path = "/repos/" + repository + "/issues";
        const call: Call = { requestId:args.requestId,kind: "github", id, repository, tool, signal };
        if (action === "create") return write(call, { summary: "Create GitHub issue in " + repository,
          exact: args.title + (args.body ? "\n\n" + args.body : ""), path, body: { title: args.title, body: args.body } });
        const issue = repository + "#" + args.number;
        if (action === "comment") return write(call, { summary: "Comment on " + issue,
          exact: args.body, path: path + "/" + args.number + "/comments", body: { body: args.body } });
        return write(call, { summary: "Close GitHub issue " + issue, exact: issue,
          path: path + "/" + args.number, body: { state: "closed" }, method: "PATCH" });
      }));
    }
  }
  for (const kind of ["gmail", "outlook"] as const) {
    if (!has(kind)) continue;
    const gmail = kind === "gmail";
    const label = gmail ? "Gmail" : "Outlook";
    const searchTool = kind + "_search";
    const readTool = kind + "_read";
    const sendTool = kind + "_send";
    mcp.registerTool(searchTool, {
      description: "Find messages in an assigned " + label + " mailbox. Use the returned IDs with " + readTool + ".",
      inputSchema: z.object({ connectionId, query: z.string().trim().max(300).default(""), limit: readLimit }).strict(),
      annotations: readOnly,
    }, ({ connectionId: id, query, limit }, { signal }) => {
      const call: Call = { id, kind, tool: searchTool, signal };
      return reply(() => track(call, async () => {
        if (gmail) {
          const items = gmailSearch.parse(await read(call, "/users/me/messages?" + new URLSearchParams({ q: query, maxResults: String(limit) })));
          return { messages: items.messages.slice(0, limit) };
        }
        const params = new URLSearchParams({ $top: String(limit), $select: "id,subject,from,receivedDateTime,bodyPreview" });
        if (query) params.set("$search", '"' + query.replace(/["\\]/gu, " ") + '"');
        return { messages: outlookSearch.parse(await read(call, "/me/messages?" + params)).value.slice(0, limit) };
      }));
    });
    mcp.registerTool(readTool, {
      description: "Read a message by ID from the assigned " + label + " mailbox.",
      inputSchema: z.object({ connectionId, messageId: z.string().min(1).max(512).regex(/^[a-z0-9_+=-]+$/iu) }).strict(),
      annotations: readOnly,
    }, ({ connectionId: id, messageId }, { signal }) => {
      const call: Call = { id, kind, tool: readTool, signal };
      return reply(() => track(call, async () => gmail
        ? readGmail(await read(call, "/users/me/messages/" + encode(messageId) + "?format=full"))
        : outlookMessage.parse(await read(call, "/me/messages/" + encode(messageId) + "?$select=id,subject,from,receivedDateTime,bodyPreview,body"))));
    });
    if (!has(kind, true)) continue;
    mcp.registerTool(sendTool, {
      description: "Send a plain-text " + label + " email from the assigned account." + writeRequestHint,
      inputSchema: z.object({ connectionId, requestId:z.string().uuid().optional(), to: z.array(z.string().trim().email().max(320)).min(1).max(10), subject: line, body: description }).strict(),
      annotations: { openWorldHint: true, destructiveHint: true },
    }, ({ connectionId: id, requestId,to, subject, body }, { signal }) => reply(() => {
      const exact = to.join(", ") + "\n" + subject + "\n\n" + body;
      const call: Call = { id, kind, requestId,tool: sendTool, signal };
      if (gmail) {
        const subjectHeader = mimeSubject(subject);
        const text = Buffer.from(body).toString("base64").match(/.{1,76}/gu)?.join("\r\n");
        const raw = Buffer.from(["To: " + to.join(",\r\n "), "Subject: " + subjectHeader, "MIME-Version: 1.0",
          'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", text].join("\r\n")).toString("base64url");
        return write(call, { summary: "Send Gmail message", exact, path: "/users/me/messages/send", body: { raw } });
      }
      const message = { subject, body: { contentType: "Text", content: body },
        toRecipients: to.map((address) => ({ emailAddress: { address } })) };
      return write(call, { summary: "Send Outlook message", exact, path: "/me/sendMail", body: { message } });
    }));
  }
}

function mimeSubject(subject: string): string {
  const words: string[] = [];
  let word = "";
  for (const char of subject) {
    if (Buffer.byteLength(word + char) > 45) {
      words.push(word);
      word = "";
    }
    word += char;
  }
  words.push(word);
  return words.map((value) => "=?UTF-8?B?" + Buffer.from(value).toString("base64") + "?=").join("\r\n ");
}

const excerpt = z.string().transform((value) => value.slice(0, 6000));
const githubItem = z.object({
  id: z.number().optional(), number: z.number().optional(), title: excerpt.optional(), state: z.string().optional(),
  html_url: z.string().optional(), body: excerpt.nullish(),
  head: z.object({ sha: z.string(), ref: z.string() }).optional(), base: z.object({ ref: z.string() }).optional(),
  merged: z.boolean().optional(), draft: z.boolean().optional(), mergeable: z.boolean().nullish(),
});
const gmailSearch = z.object({ messages: z.array(z.object({ id: z.string(), threadId: z.string() })).default([]) });
const outlookMessage = z.object({
  id: z.string(), subject: excerpt.nullish(), receivedDateTime: z.string().optional(),
  from: z.object({ emailAddress: z.object({ name: z.string().optional(), address: z.string().optional() }) }).nullish(),
  bodyPreview: excerpt.optional(), body: z.object({ content: excerpt }).optional(),
});
const outlookSearch = z.object({ value: z.array(outlookMessage) });
const mimePart = z.object({
  mimeType: z.string().optional(), body: z.object({ data: z.string().optional() }).optional(), parts: z.array(z.unknown()).optional(),
});

function plainText(payload: unknown, depth = 0): string | undefined {
  if (depth > 6) return;
  const parsed = mimePart.safeParse(payload);
  if (!parsed.success) return;
  const part = parsed.data;
  if (part.mimeType === "text/plain" && part.body?.data) {
    return Buffer.from(part.body.data, "base64url").toString("utf8").slice(0, 6000);
  }
  for (const child of part.parts ?? []) {
    const text = plainText(child, depth + 1);
    if (text) return text;
  }
}

function readGmail(value: unknown) {
  const message = z.object({ id: z.string(), threadId: z.string(), snippet: excerpt.optional(),
    payload: mimePart.extend({ headers: z.array(z.object({ name: z.string(), value: excerpt })).default([]) }) }).parse(value);
  const headers = message.payload.headers.filter(({ name }) => ["from", "to", "subject", "date"].includes(name.toLowerCase()));
  return { id: message.id, threadId: message.threadId, headers, text: plainText(message.payload) ?? message.snippet ?? "" };
}
