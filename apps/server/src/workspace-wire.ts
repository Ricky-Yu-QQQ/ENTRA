import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { createHash, createPublicKey, verify } from "node:crypto";
import { isIP } from "node:net";
import { WorkspaceHostIdSchema, unwrapWorkspaceAddress } from "@entra/contracts";
import { ServiceError, botDeliveryTimeoutMs } from "@entra/core";
import { z } from "zod";

export const redeemWorkspacePath = "/api/workspace/redeem";
export const workspaceSocketPath = "/api/workspace/socket";
export const workspacePayloadLimit = 12 * 1024 * 1024;

export const identityProof = z.object({
  serverPubKey: z.string().regex(/^[\w-]{59}$/u),
  signature: z.string().regex(/^[\w-]{86}$/u),
});
export type IdentityProof = z.infer<typeof identityProof>;

export function provesIdentity(proof: IdentityProof, nonce: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(proof.serverPubKey, "base64url"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" &&
      verify(null, Buffer.from(`entra-pair-v1:${nonce}`), key, Buffer.from(proof.signature, "base64url"));
  } catch {
    return false;
  }
}

export function hostId(publicKey: string): string {
  return createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex");
}

export function isTailscaleHostname(name: string): boolean {
  return name.toLowerCase().endsWith(".ts.net");
}

export function isTailnetHost(name: string): boolean {
  const octets = name.split(".").map(Number);
  return (isIP(name) === 4 && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)
    || /^\[?fd7a:115c:a1e0:/iu.test(name) || isTailscaleHostname(name);
}

export function workspaceEndpoint(input: string): string {
  const value = unwrapWorkspaceAddress(input);
  const url = URL.parse(value.includes("://") ? value : `http://${value}`);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || value.length > 320) {
    throw new ServiceError(400, "Enter an ENTRA HTTPS or Tailnet address");
  }
  const name = url.hostname;
  if (url.protocol === "http:" && !isTailnetHost(name) && name !== "127.0.0.1" && name !== "[::1]" && name !== "localhost") {
    throw new ServiceError(400, "Workspace pairing over HTTP requires a Tailnet or loopback address");
  }
  return url.origin;
}

const requestId = z.string().uuid();
export const workspaceCall = z.object({
  hostId: WorkspaceHostIdSchema,
  originHostId: WorkspaceHostIdSchema.optional(),
  action: z.enum(["agents", "api", "events", "directory", "select", "rename_host", "channel_status", "channel_sync", "mail", "result_file", "bot_presence", "wake_sync", "status", "cancel", "retry", "leave", "ping", "mesh_sync", "connector_sync"]),
  data: z.unknown(),
}).strict();
export type WorkspaceCall = z.infer<typeof workspaceCall>;
const requestFrame = z.object({ type: z.literal("request"), id: requestId, call: workspaceCall }).strict();
const responseFrame = z.object({
  type: z.literal("response"), id: requestId, result: z.unknown(),
  error: z.object({ status: z.number().int().min(400).max(599), message: z.string().max(1024) }).optional(),
}).strict();
const compress = promisify(gzip);
const decompress = promisify(gunzip);
const chunkSize = 48 * 1024;
const frameSchema = z.discriminatedUnion("type", [
  requestFrame, responseFrame,
  z.object({ type: z.literal("cancel"), id: requestId }).strict(),
  z.object({ type: z.literal("next"), id: requestId }).strict(),
  z.object({ type: z.literal("chunk"), id: requestId, last: z.boolean(),
    data: z.string().min(1).max(chunkSize * 4 / 3).regex(/^[a-zA-Z0-9+/]+=*$/u) }).strict(),
]);

function streamable(call: WorkspaceCall) {
  if (call.action === "events") return true;
  const data = call.data;
  return call.action === "api" && typeof data === "object" && data !== null &&
    "method" in data && data.method === "GET" && "resource" in data && typeof data.resource === "string" &&
    /^(?:conversations(?:\?|\/)|runs\/|tasks\/)/u.test(data.resource);
}
type WorkspaceFrame = z.input<typeof frameSchema>;

// Replay only observational calls. An unanswered write may already have committed.
export function replayable(call: WorkspaceCall) {
  if (["agents", "events", "directory", "status"].includes(call.action)) return true;
  const data = call.data;
  if (call.action !== "api" || !data || typeof data !== "object" || !("method" in data) || !("resource" in data) ||
      typeof data.resource !== "string") return false;
  if (data.method === "GET") return /^(?:conversations|runs|tasks|channels)(?:[/?]|$)/u.test(data.resource);
  return data.method === "POST" && data.resource === "conversations/usage";
}

export type RpcDiagnostic = {
  rpc: string; action: WorkspaceCall["action"]; phase: "client" | "server"; outcome: string;
  durationMs: number; pending: number; handlerMs?: number; queueMs?: number; chunks?: number; stageAtTimeout?: "decode" | "chunks" | "response";
};

type PendingCall = {
  replay?: (next: WorkspaceWire) => void;
  chunks?: Buffer[];
  decoding?: boolean;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

export class WorkspaceWire {
  private readonly pending = new Map<string, PendingCall>();
  private closed = false;
  private readonly waiting = new Map<string, { limit: number; resume(): void }>();
  private samples = 0;
  private incoming = 0;
  private readonly reads = new Map<string, AbortController>();
  private readonly transfers = new Map<string, () => void>();

  constructor(
    private readonly send: (body: string) => void,
    private readonly handle: (call: WorkspaceCall) => unknown | Promise<unknown>,
    private readonly chunks = false,
    private readonly diagnostic?: (event: RpcDiagnostic) => void,
  ) {}

  private record(id: string, action: WorkspaceCall["action"], phase: RpcDiagnostic["phase"], started: number,
    outcome: string, detail?: Pick<RpcDiagnostic, "handlerMs" | "queueMs" | "chunks" | "stageAtTimeout">) {
    const durationMs = Math.round(performance.now() - started);
    // Keep the first burst on each new link, then slow/error calls and periodic recovery samples.
    if (this.diagnostic && (++this.samples <= 64 || outcome !== "ok" || durationMs >= 1000 || this.samples % 100 === 0))
      this.diagnostic({ rpc: id.slice(0, 12), action, phase, outcome, durationMs,
        pending: phase === "client" ? this.pending.size : this.incoming, ...detail });
  }

  async call(call: WorkspaceCall, retryDeadline?: number): Promise<unknown> {
    return this.invoke(call, retryDeadline);
  }

  private pendingStage(id: string, chunks?: Buffer[]) {
    return this.pending.get(id)?.decoding ? "decode" : chunks?.length ? "chunks" : "response";
  }

  private async invoke(call: WorkspaceCall, expires?: number): Promise<unknown> {
    // Keep a control slot even when all 64 data requests are stalled.
    if (this.closed || this.pending.size >= (call.action === "ping" ? 65 : 64)) throw new ServiceError(503, "The host connection is unavailable");
    const id = crypto.randomUUID();
    const started = performance.now();
    // A quota read can start a CLI and wait for the provider's network response.
    const quota = call.action === "api" && typeof call.data === "object" && call.data !== null &&
      "resource" in call.data && typeof call.data.resource === "string" && /^providers\/[\w-]+\/quota$/u.test(call.data.resource);
    const botDelivery = call.action==="mail" && !!call.data && typeof call.data==="object" && "kind" in call.data && call.data.kind==="bot_reply";
    const deadline=botDelivery && call.data && typeof call.data==="object" && "deliveryDeadline" in call.data && typeof call.data.deliveryDeadline==="number"
      ? Math.max(1,Math.min(botDeliveryTimeoutMs,call.data.deliveryDeadline-Date.now())) : botDeliveryTimeoutMs;
    const timeout = expires === undefined ? (botDelivery ? deadline : quota ? 45_000 : 8_000) : expires - started;
    if (timeout <= 0) throw new ServiceError(503, "The host did not respond");
    return new Promise((resolve, reject) => {
      const streamed = this.chunks && streamable(call);
      const timer = setTimeout(() => {
        this.record(id, call.action, "client", started, "timeout", {
          chunks: chunks?.length, stageAtTimeout: this.pendingStage(id, chunks),
        });
        this.pending.delete(id);
        if (streamed) {
          try { this.write({ type: "cancel", id }); } catch { this.close(); }
        }
        reject(new ServiceError(botDelivery ? 504 : 503, "The host did not respond"));
      }, timeout).unref();
      const chunks: Buffer[] | undefined = streamed ? [] : undefined;
      this.pending.set(id, {
        resolve: result => {
          this.record(id, call.action, "client", started, "ok", { chunks: chunks?.length });
          resolve(result);
        },
        reject: error => {
          this.record(id, call.action, "client", started, error instanceof ServiceError ? "error_" + error.statusCode : "error");
          reject(error);
        },
        replay: expires === undefined && replayable(call) ? next => {
          this.record(id, call.action, "client", started, "replaced");
          void next.invoke(call, started + timeout).then(resolve, reject);
        } : undefined,
        timer, chunks,
      });
      try {
        this.write({ type: "request", id, call });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  receive(raw: unknown): void {
    const parsed = frameSchema.safeParse(raw);
    if (this.closed || !parsed.success) return;
    const frame = parsed.data;
    if (frame.type === "cancel") return this.reads.get(frame.id)?.abort();
    if (frame.type === "next") return this.transfers.get(frame.id)?.();
    if (frame.type === "chunk") {
      const pending = this.pending.get(frame.id);
      if (!pending?.chunks || pending.decoding) return;
      const chunk = Buffer.from(frame.data, "base64");
      if ((!frame.last && chunk.length !== chunkSize) || pending.chunks.length > workspacePayloadLimit / chunkSize) {
        return this.close();
      }
      pending.chunks.push(chunk);
      if (!frame.last) {
        try { this.write({ type: "next", id: frame.id }); } catch { this.close(); }
        return;
      }
      pending.decoding = true;
      void decompress(Buffer.concat(pending.chunks), { maxOutputLength: workspacePayloadLimit }).then(bytes => {
        if (this.pending.get(frame.id) !== pending) return;
        const reply = responseFrame.parse(JSON.parse(bytes.toString("utf8")));
        if (reply.id !== frame.id) throw Error("Mismatched response");
        this.receive(reply);
      }).catch(() => {
        if (this.pending.delete(frame.id)) {
          clearTimeout(pending.timer);
          pending.reject(new ServiceError(502, "Invalid compressed response"));
        }
      });
      return;
    }
    if (frame.type === "response") {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(frame.id);
      if (frame.error) pending.reject(new ServiceError(frame.error.status, frame.error.message));
      else pending.resolve(frame.result);
      return;
    }
    const respond = (reply: WorkspaceFrame) => {
      if (!this.closed) {
        try {
          this.write(reply);
        } catch {
          this.close();
        }
      }
    };
    if (this.incoming >= (frame.call.action === "ping" ? 65 : 64) || this.reads.has(frame.id)) {
      this.record(frame.id, frame.call.action, "server", performance.now(), "capacity");
      respond({ type: "response", id: frame.id, error: { status: 503, message: "The host connection is busy" } });
      return;
    }
    this.incoming++;
    const started = performance.now();
    let handlerMs: number | undefined;
    let waitingSince: number | undefined;
    let queueMs: number | undefined;
    let outcome = "ok";
    const read = this.chunks && streamable(frame.call) ? new AbortController() : undefined;
    if (read) this.reads.set(frame.id, read);
    void Promise.resolve().then(() => this.handle(frame.call)).then(async (result) => {
      if (read?.signal.aborted || this.closed) return;
      handlerMs = Math.round(performance.now() - started);
      const reply = { type: "response", id: frame.id, result } as const;
      const text = JSON.stringify(reply);
      const bytes = Buffer.byteLength(text);
      if (bytes > workspacePayloadLimit) throw new ServiceError(413, "The host reply is too large");
      if (!read || bytes < 4096) return respond(reply);
      // Reserve two slots for the selected chat and user-opened traces during background replay.
      const data = frame.call.data;
      const interactive = frame.call.action === "api" && typeof data === "object" && data !== null &&
        "resource" in data && typeof data.resource === "string" &&
        /^(?:conversations\/[\w.-]+\/messages|runs\/[\w.-]+\/trace$)/u.test(data.resource);
      const limit = interactive ? 6 : 4;
      while (this.transfers.size >= limit) {
        waitingSince ??= performance.now();
        if (this.waiting.size >= 8) throw new ServiceError(503, "The host connection is busy");
        await new Promise<void>(resolve => {
          const resume = () => {
            this.waiting.delete(frame.id);
            read.signal.removeEventListener("abort", resume);
            resolve();
          };
          this.waiting.set(frame.id, { limit, resume });
          read.signal.addEventListener("abort", resume, { once: true });
        });
        if (read.signal.aborted || this.closed) return;
      }
      queueMs = waitingSince === undefined ? 0 : Math.round(performance.now() - waitingSince);
      await this.transfer(frame.id, text, read.signal, respond);
    }).catch((error: unknown) => {
      outcome = error instanceof ServiceError ? "error_" + error.statusCode : "error";
      if (!read?.signal.aborted) respond({ type: "response", id: frame.id, error: error instanceof ServiceError
        ? { status: error.statusCode, message: error.message.slice(0, 1024) }
        : { status: 500, message: "The host could not complete the request" } });
    }).finally(() => {
      this.record(frame.id, frame.call.action, "server", started, read?.signal.aborted ? "cancelled" : outcome,
        { handlerMs, queueMs: queueMs ?? (waitingSince === undefined ? undefined : Math.round(performance.now() - waitingSince)) });
      this.incoming--;
      this.reads.delete(frame.id);
    });
  }

  // Only one block per transfer can be in flight. Short calls and heartbeats bypass the queue.
  private async transfer(id: string, text: string, signal: AbortSignal, respond: (frame: WorkspaceFrame) => void) {
    this.transfers.set(id, () => {});
    try {
      const bytes = await compress(text, { level: 3 });
      if (signal.aborted) return;
      await new Promise<void>(resolve => {
        let offset = 0;
        const timer = setTimeout(finish, 10_000).unref();
        function finish() {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        }
        signal.addEventListener("abort", finish, { once: true });
        const send = () => {
          if (offset >= bytes.length || signal.aborted) return;
          const data = bytes.subarray(offset, offset + chunkSize).toString("base64");
          offset += chunkSize;
          const last = offset >= bytes.length;
          respond({ type: "chunk", id, data, last });
          if (last) finish();
        };
        this.transfers.set(id, send);
        send();
      });
    } finally {
      this.transfers.delete(id);
      for (const next of this.waiting.values()) {
        if (this.transfers.size < next.limit) { next.resume(); break; }
      }
    }
  }

  close(replacement?: WorkspaceWire): void {
    if (this.closed) return;
    this.closed = true;
    for (const read of this.reads.values()) read.abort();
    this.transfers.clear();
    for (const { timer, reject, replay } of this.pending.values()) {
      clearTimeout(timer);
      if (replacement && replay) replay(replacement);
      else reject(new ServiceError(503, "The host connection closed"));
    }
    this.pending.clear();
  }

  private write(frame: WorkspaceFrame): void {
    const text = JSON.stringify(frame);
    if (Buffer.byteLength(text) > workspacePayloadLimit) throw new ServiceError(413, "The workspace request is too large");
    this.send(text);
  }
}

export function workspaceFrame(data: unknown): unknown {
  if (typeof data !== "string" || Buffer.byteLength(data) > workspacePayloadLimit) return;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return;
  }
}

// The grace period is only for authenticated peers already reconnecting.
// A replacement may still be handshaking when the old socket rejects its reads.
export async function readAcrossReconnect(call: WorkspaceCall, ready: () => WorkspaceWire | undefined,
  reconnecting: () => boolean): Promise<unknown> {
  const started = performance.now();
  const first = ready();
  const offline = new ServiceError(503, "The target host is offline");
  let failure: unknown = offline;
  const safe = replayable(call);
  if (first) {
    // This wrapper owns the sole replay budget. Suppress wire-level migration
    // for this call so two consecutive replacements cannot replay it twice.
    try { return await first.call(call, safe ? started + 8000 : undefined); }
    catch (error) {
      if (!(error instanceof ServiceError) || error.statusCode !== 503 ||
          !["The host connection closed", "The host connection is unavailable", "The host did not respond"].includes(error.message))
        throw error;
      failure = error;
    }
  }
  if (!safe) throw failure;
  const timedOut = failure instanceof ServiceError && failure.message === "The host did not respond";
  const until = Math.min(started + 10500, performance.now() + 3000);
  while (performance.now() < until) {
    const wire = ready();
    if (wire && (wire !== first || timedOut)) return wire.call(call, Math.min(started + 11000, performance.now() + 8000));
    if (!reconnecting()) break;
    await new Promise<void>(resolve => setTimeout(resolve, 75));
  }
  throw failure;
}
