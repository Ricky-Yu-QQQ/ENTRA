import { processEvent } from "./process-view.js";
import {
  maxChatAttachmentBytes, maxChatRequestBytes, WorkspaceHostIdSchema, WorkspaceInviteSchema, WorkspaceItemIdSchema, WorkspaceSelectionSchema, type TaskEvent, type PairingPayload,
} from "@entra/contracts";
import { ServiceError, type EventJournal } from "@entra/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { z } from "zod";
import type { WorkspaceDelegations } from "./workspace-delegations.js";
import { redeemWorkspaceBody, renameWorkspaceHostBody, WorkspaceJoinError, type WorkspaceHosts } from "./workspace-hosts.js";
import { redeemWorkspacePath, workspaceSocketPath, type WorkspaceCall } from "./workspace-wire.js";

const id = z.string().uuid();
const hostParams = z.object({ id: WorkspaceHostIdSchema });
const delegationParams = z.object({ id });
const joinAttemptInput = z.object({ invite: WorkspaceInviteSchema, switchTailnet: z.boolean().default(false) }).strict();
const brief = z.string().max(4000).trim().min(1);
const profileDiagnosticTiming = {
  durationMs: z.number().int().min(0).max(3_600_000),
  focused: z.boolean(),
};
const profileDiagnostic = z.union([
  z.object({ ...profileDiagnosticTiming, field: z.enum(["name", "description"]),
    phase: z.enum(["focused", "focus_retried", "focus_failed", "unmounted"]) }).strict(),
  z.object({ ...profileDiagnosticTiming, field: z.literal("avatar"), phase: z.enum(["opened", "closed"]),
    visible: z.boolean() }).strict(),
]);
const attachmentIds = z.array(id).max(4).default([]);
const cursor = z.object({
  compact: z.literal("1").optional(),
  lastSeq: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  journalGeneration: z.string().max(128).optional(),
  lastEventId: z.string().max(128).optional(),
}).strict();

const getRoutes = [
  /^conversations\/[\w.-]+\/notifications$/u,
  /^(?:execution|runtime)\/capabilities$/u,
  /^channels(?:\/[\w.-]+)?$/u,
  /^usage$/u,
  /^conversations\/[\w.-]+\/usage$/u,
  /^conversations(?:\/[\w.-]+\/messages(?:\/[\w.-]+\/(?:assistant-chat|trace))?)?$/u,
  /^agents(?:\/[\w.-]+\/(?:artifacts|instructions|skills|dream\/runs))?$/u,
  /^tasks(?:\/[\w.-]+(?:\/events)?)?$/u,
  /^runs\/[\w.-]+\/trace$/u,
  /^approvals\/[\w.-]+\/memory$/u,
  /^artifacts\/[\w.-]+$/u,
  /^providers(?:\/[\w.-]+\/models)?$/u,
  /^memory-runtimes$/u,
  /^providers\/(?:codex-app-server|grok-acp|antigravity-acp)\/quota$/u,
  /^workspace\/delegations$/u,
  /^(?:memories|outcomes|routines)$/u,
  /^routines\/[\w.-]+\/runs$/u,
];
const postRoutes = [
  /^conversations\/usage$/u,
  /^(?:conversations|channels)\/[\w.-]+\/notifications\/(?:read|delivery)$/u,
  /^message-files$/u,
  /^conversations\/[\w.-]+\/replies\/[\w.-]+\/retry$/u,
  /^channels\/[\w.-]+\/(?:messages|retry|stop|continue)$/u,
  /^agents\/workspace-create$/u,
  /^conversations(?:\/[\w.-]+\/(?:prompt|resolve-steer|withdraw-queued|steer-queued|cancel|side-threads|a2ui-action))?$/u,
  /^conversations\/[\w.-]+\/messages\/[\w.-]+\/reprocess$/u,
  /^tasks(?:\/[\w.-]+\/(?:start|cancel|resume|retry|updates|check-action))?$/u,
  /^(?:outcomes|routines(?:\/[\w.-]+\/trigger)?)$/u,
  /^approvals\/[\w.-]+\/resolve$/u,
  /^workspace\/delegations(?:\/[\w.-]+\/(?:cancel|retry|follow-up))?$/u,
];
const patchRoutes = [/^channels\/[\w.-]+$/u, /^conversations\/[\w.-]+\/(?:archive|runtime)$/u, /^agents\/[\w.-]+(?:\/(?:provider|workspace-runtime|memory-runtime|instructions))?$/u,
  /^(?:outcomes|routines)\/[\w.-]+$/u];
const relay = z.object({
  method: z.enum(["GET", "POST", "PATCH"]),
  resource: z.string().min(1).max(1024).regex(/^[\w.%?&=+/~-]+$/u),
  body: z.record(z.unknown()).optional(),
}).strict();
const relayOnWire = relay.extend({ admin: z.boolean().default(false) });

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new ServiceError(400, "Invalid workspace request");
  return result.data;
}

function logJoinFailure(request: FastifyRequest, { stage, code, transportCode }: WorkspaceJoinError): void {
  request.log.warn({ stage, code, transportCode }, "Workspace join failed");
}

export function runWorkspaceRequest(call: WorkspaceCall, app: FastifyInstance, journal: EventJournal, delegations: WorkspaceDelegations,
  originHostId: string, visible: (event:TaskEvent)=>boolean): unknown {
  if (call.action === "events") {
    const query = parse(cursor, call.data);
    const snapshot = journal.snapshot();
    const reset = query.lastSeq > snapshot.maxSeq ||
      !!query.journalGeneration && query.journalGeneration !== snapshot.journalGeneration ||
      !!query.lastEventId && query.lastSeq > 0 && journal.eventIdAt(query.lastSeq) !== query.lastEventId;
    const events: TaskEvent[] = [];
    let after = query.lastSeq;
    while (!reset && after < snapshot.maxSeq && events.length < 100) {
      const batch = journal.listEventsSince(after, {limit:100});
      if (!batch.length || batch.at(-1)!.seq <= after) break;
      events.push(...batch.filter(visible).slice(0,100-events.length));
      after = batch.at(-1)!.seq;
    }
    return { ...snapshot, reset, events: query.compact ? events.map(processEvent) : events };
  }
  if (call.action === "api") return relayWorkspaceApi(app, call.data);
  return delegations.handle(call, originHostId);
}

async function relayWorkspaceApi(app: FastifyInstance, input: unknown) {
  const { method, resource, body, admin } = parse(relayOnWire, input);
  const [path, query] = resource.split("?", 2);
  const patterns = method === "GET" ? getRoutes : method === "POST" ? postRoutes : patchRoutes;
  if (path.split("/").some((segment) => segment === "." || segment === "..") ||
      !patterns.some((pattern) => pattern.test(path)) ||
      path.startsWith("artifacts/") && query !== "encoding=base64") {
    throw new ServiceError(403, "This operation is outside the workspace connection");
  }
  if ((path === "message-files" || path === "memory-runtimes" || path.endsWith("/memory-runtime") || path.endsWith("/quota") || path.endsWith("/instructions") || path === "agents/workspace-create" ||
      method !== "GET" && /^(?:outcomes|routines)(?:\/|$)/u.test(path)) && !admin) {
    throw new ServiceError(403, "Admin credentials required");
  }
  if (!app.authToken) throw new ServiceError(409, "Workspace relay requires authenticated daemon mode");
  const started = performance.now();
  const response = await app.inject({
    method, url: "/api/" + resource, payload: method === "GET" ? undefined : body ?? {},
    headers: { authorization: `Bearer ${app.authToken}`, "x-entra-receipt": "1" },
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    let message = "The host could not complete this operation";
    try {
      const body = response.json<{ message?: unknown }>();
      if (typeof body.message === "string" && response.statusCode < 500) message = body.message;
    } catch { /* Non-JSON errors are represented by their HTTP status. */ }
    throw new ServiceError(response.statusCode, message);
  }
  const result = response.body ? response.json() : null;
  if (path.endsWith("/prompt") && result?.message) result.processingMs = Math.round(performance.now() - started);
  return result;
}

function accessScopeFor(request: FastifyRequest): string {
  return request.authPrincipal?.kind === "device" ? `device:${request.authPrincipal.deviceId}` : "admin";
}

export function registerWorkspaceRoutes(routes: FastifyInstance, options: {
  hosts(): WorkspaceHosts;
  delegations(): WorkspaceDelegations;
  endpoint(): Promise<string>;
  pairDevice(endpoint: string): PairingPayload;
  requireAdmin(request: FastifyRequest): void;
  requireAuthenticatedMode(): void;
}): void {
  const { hosts, delegations, requireAdmin, requireAuthenticatedMode } = options;
  routes.get<{ Querystring: { cached?: string } }>("/api/workspace", async (request, reply) =>
    reply.header("Cache-Control", "no-store").send({
      ...await hosts().overview(request.query.cached === "1"),
      accessScope: accessScopeFor(request),
    }));
  routes.get("/api/workspace/tailscale", async (request, reply) => {
    requireAdmin(request);
    return reply.header("Cache-Control", "no-store").send({ hosts: await hosts().measureTailnetConnections() });
  });
  routes.post("/api/workspace/diagnostics/profile-editor", { bodyLimit: 1024 }, (request, reply) => {
    requireAdmin(request);
    request.log.info(parse(profileDiagnostic, request.body), "Remote Bot profile editor");
    return reply.code(204).send();
  });
  routes.post("/api/workspace/mobile", async (request, reply) => {
    if (request.authPrincipal?.kind !== "device") throw new ServiceError(403, "Device credentials required");
    return reply.header("Cache-Control", "no-store").send(await hosts().mobileDirectory(request.authPrincipal.deviceId));
  });
  routes.post("/api/workspace/mobile/invites", async (request, reply) => {
    requireAuthenticatedMode();
    if (request.authPrincipal?.kind !== "device") throw new ServiceError(403, "Android device credentials required");
    const { target } = parse(z.object({ target: z.enum(["host", "device"]) }).strict(), request.body);
    const directory = await hosts().mobileDirectory(request.authPrincipal.deviceId);
    const endpoint = directory.hosts.find(({ id }) => id === directory.hostId)?.endpoint ?? await options.endpoint();
    const invitation = target === "host" ? hosts().invite(endpoint) : options.pairDevice(endpoint);
    const text = JSON.stringify(invitation);
    const qr = await QRCode.toDataURL(text, { width: 320, margin: 4 });
    return reply.header("Cache-Control", "no-store").code(201).send({ invitation, qr });
  });
  routes.post("/api/workspace/invites", async (request, reply) => {
    requireAdmin(request);
    requireAuthenticatedMode();
    const { endpoint } = parse(z.object({ endpoint: z.string().trim().min(1).max(320).optional() }).strict(), request.body ?? {});
    const invite = hosts().invite(endpoint ?? await options.endpoint());
    return reply.header("Cache-Control", "no-store").code(201).send({ invite });
  });
  routes.post(redeemWorkspacePath, { bodyLimit: 4096 }, (request, reply) => {
    requireAuthenticatedMode();
    return reply.header("Cache-Control", "no-store").send(hosts().redeem(parse(redeemWorkspaceBody, request.body)));
  });
  routes.get(workspaceSocketPath, { websocket: true }, (socket) => hosts().accept(socket));
  routes.post("/api/workspace/join", { bodyLimit: 4096 }, async (request, reply) => {
    requireAdmin(request);
    requireAuthenticatedMode();
    const invite = parse(WorkspaceInviteSchema, request.body);
    try {
      await hosts().join(invite);
    } catch (error) {
      if (error instanceof WorkspaceJoinError) logJoinFailure(request, error);
      throw error;
    }
    return reply.code(204).send();
  });
  routes.post("/api/workspace/join/attempts", { bodyLimit: 4096 }, (request, reply) => {
    requireAdmin(request);
    requireAuthenticatedMode();
    const { invite, switchTailnet } = parse(joinAttemptInput, request.body);
    const attempt = hosts().beginJoin(invite, switchTailnet, (error) => logJoinFailure(request, error));
    return reply.header("Cache-Control", "no-store").code(202).send(attempt);
  });
  routes.get("/api/workspace/join/attempts/:id", (request, reply) => {
    requireAdmin(request);
    return reply.header("Cache-Control", "no-store").send(hosts().joinProgress(parse(delegationParams, request.params).id));
  });
  routes.delete("/api/workspace/join/attempts/:id", async (request, reply) => {
    requireAdmin(request);
    await hosts().cancelJoin(parse(delegationParams, request.params).id);
    return reply.code(204).send();
  });
  routes.delete("/api/workspace/membership", async (request, reply) => {
    requireAdmin(request);
    await hosts().leave();
    return reply.code(204).send();
  });
  routes.delete("/api/workspace/hosts/:id", (request, reply) => {
    requireAdmin(request);
    hosts().revoke(parse(hostParams, request.params).id);
    return reply.code(204).send();
  });
  routes.patch("/api/workspace/hosts/:id", async (request, reply) => {
    requireAdmin(request);
    const { id } = parse(hostParams, request.params);
    const { name } = parse(renameWorkspaceHostBody, request.body);
    await hosts().rename(id, name);
    return reply.code(204).send();
  });
  routes.post("/api/workspace/selection", async (request, reply) => {
    await hosts().select(parse(WorkspaceSelectionSchema, request.body));
    return reply.code(204).send();
  });
  routes.get("/api/workspace/hosts/:id/chat-cache", (request, reply) => {
    const { conversation } = parse(z.object({ conversation: WorkspaceItemIdSchema.optional() }).strict(), request.query);
    return reply.header("Cache-Control", "no-store").send({ cached: hosts().cachedChat(parse(hostParams, request.params).id, conversation) });
  });
  routes.post("/api/workspace/hosts/:id/relay", { bodyLimit: maxChatRequestBytes }, (request) => hosts().relay(parse(hostParams, request.params).id, {
    ...parse(relay, request.body), admin: request.authPrincipal?.kind === "admin", accessScope: accessScopeFor(request),
  }));
  routes.get("/api/workspace/hosts/:id/events", (request) => hosts().call(parse(hostParams, request.params).id, "events", parse(cursor, request.query)));
  routes.get("/api/workspace/hosts/:hostId/artifacts/:artifactId", async (request, reply) => {
    const { hostId, artifactId } = parse(z.object({ hostId: WorkspaceHostIdSchema, artifactId: id }), request.params);
    const { content } = parse(z.object({ content: z.string().max(Math.ceil(maxChatAttachmentBytes / 3) * 4) }), await hosts().call(hostId, "api", {
      method: "GET", resource: `artifacts/${artifactId}?encoding=base64`,
    }));
    return reply.header("Cache-Control", "no-store").header("Content-Disposition", "attachment")
      .header("X-Content-Type-Options", "nosniff").type("application/octet-stream").send(Buffer.from(content, "base64"));
  });
  routes.get("/api/workspace/delegations", (request) => {
    const { conversationId } = parse(z.object({ conversationId: WorkspaceItemIdSchema }).strict(), request.query);
    return { delegations: delegations().list(conversationId) };
  });
  routes.post("/api/workspace/delegations", async (request, reply) => {
    const input = parse(z.object({
      conversationId: WorkspaceItemIdSchema, target: z.string().max(193), message: brief, artifactIds: attachmentIds, requestId: id,
    }).strict(), request.body);
    const delegation = await delegations().userDelegate(input.conversationId, input.target, input.message, input.artifactIds, input.requestId);
    return reply.code(202).send({ delegation });
  });
  routes.post("/api/workspace/delegations/:id/follow-up", (request) => {
    const input = parse(z.object({ message: brief, artifactIds: attachmentIds, requestId: id }).strict(), request.body);
    return { delegation: delegations().followUp(parse(delegationParams, request.params).id, input.message, input.artifactIds, input.requestId) };
  });
  for (const action of ["cancel", "retry"] as const) {
    routes.post("/api/workspace/delegations/:id/" + action, (request) => ({
      delegation: delegations().change(parse(delegationParams, request.params).id, action),
    }));
  }
}
