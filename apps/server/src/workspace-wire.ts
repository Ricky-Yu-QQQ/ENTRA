import { createHash, createPublicKey, verify } from "node:crypto";
import { isIP } from "node:net";
import { WorkspaceHostIdSchema, unwrapWorkspaceAddress } from "@entra/contracts";
import { ServiceError } from "@entra/core";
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
  action: z.enum(["agents", "api", "events", "directory", "select", "rename_host", "dispatch", "status", "follow_up", "cancel", "retry", "leave", "ping", "mesh_sync", "connector_sync"]),
  data: z.unknown(),
}).strict();
export type WorkspaceCall = z.infer<typeof workspaceCall>;
const requestFrame = z.object({ type: z.literal("request"), id: requestId, call: workspaceCall }).strict();
const responseFrame = z.object({
  type: z.literal("response"), id: requestId, result: z.unknown(),
  error: z.object({ status: z.number().int().min(400).max(599), message: z.string().max(1024) }).optional(),
}).strict();
const frameSchema = z.discriminatedUnion("type", [requestFrame, responseFrame]);
type WorkspaceFrame = z.input<typeof frameSchema>;

type PendingCall = {
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

export class WorkspaceWire {
  private readonly pending = new Map<string, PendingCall>();
  private closed = false;
  private incoming = 0;

  constructor(
    private readonly send: (body: string) => void,
    private readonly handle: (call: WorkspaceCall) => unknown | Promise<unknown>,
  ) {}

  async call(call: WorkspaceCall): Promise<unknown> {
    if (this.closed || this.pending.size >= 64) throw new ServiceError(503, "The host connection is unavailable");
    const id = crypto.randomUUID();
    // A quota read can start a CLI and wait for the provider's network response.
    const quota = call.action === "api" && typeof call.data === "object" && call.data !== null &&
      "resource" in call.data && typeof call.data.resource === "string" && /^providers\/[\w-]+\/quota$/u.test(call.data.resource);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ServiceError(503, "The host did not respond"));
      }, quota ? 45_000 : 8_000).unref();
      this.pending.set(id, { resolve, reject, timer });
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
    if (this.incoming >= 64) {
      respond({ type: "response", id: frame.id, error: { status: 503, message: "The host connection is busy" } });
      return;
    }
    this.incoming++;
    void Promise.resolve().then(() => this.handle(frame.call)).then(
      (result) => {
        const reply = { type: "response", id: frame.id, result } as const;
        if (Buffer.byteLength(JSON.stringify(reply)) <= workspacePayloadLimit) respond(reply);
        else respond({ type: "response", id: frame.id, error: { status: 413, message: "The host reply is too large" } });
      },
      (error: unknown) => respond({ type: "response", id: frame.id, error: error instanceof ServiceError
        ? { status: error.statusCode, message: error.message.slice(0, 1024) }
        : { status: 500, message: "The host could not complete the request" } }),
    ).finally(() => { this.incoming--; });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(new ServiceError(503, "The host connection closed"));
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
