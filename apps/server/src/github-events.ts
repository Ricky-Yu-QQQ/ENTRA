import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { GitHubEventPayloadSchema as payload, type GitHubEvent, type GitHubRule } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ConnectorService } from "./connectors.js";

function matches(rule: GitHubRule, data: z.infer<typeof payload>, login: string, slug?: string) {
  const actor = data.sender.login.toLowerCase();
  if (!rule.repositories.includes(data.repository.full_name) || actor === slug?.toLowerCase() + "[bot]" || (actor === login && !slug) ||
    (rule.ignoreBots && data.sender.type === "Bot")) return [];
  const action = data.action;
  const suite = data.check_suite;
  const items = suite?.pull_requests ?? [data.pull_request ?? data.issue];
  return items.flatMap(target => {
    if (!target || (rule.title && !target.title?.toLowerCase().includes(rule.title.toLowerCase())) ||
      (rule.branch && rule.branch !== (target.head?.ref ?? suite?.head_branch))) return [];
    if (rule.baseBranch && rule.baseBranch !== target.base?.ref) return [];
    if (rule.ignoreBots && target.user?.type === "Bot") return [];
    if (rule.labels?.length) {
      const labels = action === "labeled" ? [data.label] : target.labels;
      const wanted = rule.labels.map(value => value.toLowerCase());
      if (!labels?.some(entry => entry && wanted.includes(entry.name.toLowerCase()))) return [];
    }
    const source = data.comment ?? data.review ?? target;
    if (rule.firstTime && !["FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR"].includes(source.author_association ?? "")) return [];
    const events: GitHubEvent[] = [];
    if (suite) {
      if (action === "completed" && ["failure", "timed_out", "action_required", "startup_failure"].includes(suite.conclusion ?? "")) events.push("pr.checksFailed");
    } else if (data.comment) {
      if (action === "created") events.push("comment");
    } else if (data.review) {
      if (action === "submitted") events.push("pr.reviewSubmitted");
    } else if (action === "assigned" && data.assignee?.login.toLowerCase() === login) events.push("assigned");
    else if (data.pull_request) {
      if (action === "opened") events.push("pr.opened");
      if (action === "synchronize") events.push("pr.updated");
      if (action === "review_requested") events.push("pr.reviewRequested");
      if (action === "closed" && target.merged) events.push("pr.merged");
    } else if (action === "opened" || action === "closed" || action === "labeled") events.push("issue." + action as GitHubEvent);
    if (["created", "opened", "submitted"].includes(action) &&
      source.body?.toLowerCase().match(/(?<![a-z0-9_/-])@[a-z0-9-]+(?![a-z0-9_-])/gu)?.some(name => name === "@" + (slug?.toLowerCase() ?? login))) {
      events.push("mention");
    }
    if (actor === login && !events.includes("mention")) return [];
    const event = events.find(value => rule.events.includes(value) && (actor !== login || value === "mention"));
    return event ? [{ event, number: target.number }] : [];
  });
}

export function registerGitHubWebhook(routes: FastifyInstance, getService: () => ConnectorService,
  dispatch: (id: string, agentId: string, title: string, description: string) => boolean) {
  // Only this child plugin receives raw bytes. A proxy must forward just this route.
  routes.removeContentTypeParser("application/json");
  routes.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, bytes, done) => done(null, bytes));
  routes.post("/hooks/github", { bodyLimit: 2 * 1024 * 1024 }, (request, reply) => {
    const service = getService();
    const secret = service.webhookSecret;
    if (!secret) throw new ServiceError(404, "GitHub webhook disabled.");
    const raw = request.body;
    const signature = request.headers["x-hub-signature-256"];
    if (!Buffer.isBuffer(raw) || typeof signature !== "string" || !/^sha256=[0-9a-f]{64}$/u.test(signature) ||
      !timingSafeEqual(createHmac("sha256", secret).update(raw).digest(), Buffer.from(signature.slice(7), "hex"))) {
      throw new ServiceError(401, "Invalid GitHub signature.");
    }
    const type = request.headers["x-github-event"];
    if (typeof type !== "string" || !["issues", "issue_comment", "pull_request", "pull_request_review", "check_suite"].includes(type)) {
      return reply.code(204).send();
    }
    let body: unknown;
    try { body = JSON.parse(raw.toString("utf8")); } catch { throw new ServiceError(400, "Invalid GitHub payload."); }
    dispatchGitHubEvent(service, dispatch, body, createHash("sha256").update(raw).digest("hex"));
    return reply.code(204).send();
  });
}

export function dispatchGitHubEvent(service: ConnectorService, dispatch: Parameters<typeof registerGitHubWebhook>[2],
  body: unknown, digest: string, connectionId?: string) {
  const parsed = payload.safeParse(body);
  if (!parsed.success) throw new ServiceError(400, "Invalid GitHub event.");
  const data = parsed.data;
  const { accounts, github } = service.settings();
  for (const rule of github?.rules ?? []) {
    if (connectionId && rule.connectionId !== connectionId) continue;
    const account = accounts.find(a => a.id === rule.connectionId);
    if (!account || account.needsSignIn) continue;
    const slug = github?.installUrl?.split("/")[4];
    for (const match of matches(rule, data, account.label.toLowerCase(), slug)) {
      const repository = data.repository.full_name;
      service.authorize(rule.agentId, rule.connectionId, "github", false, repository);
      // The delivery header isn't signed. Derive the task ID from the authenticated body.
      const id = createHash("sha256").update([rule.id, digest, match.number].join(":")).digest("hex").slice(0, 32)
        .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/u, "$1-$2-4$3-8$4-$5");
      service.executeDelivery(rule, { ...match, repository, connectionId: account.id, agentId: rule.agentId, taskId: id,
        receivedAt: new Date().toISOString() }, dispatch);
    }
  }
}
