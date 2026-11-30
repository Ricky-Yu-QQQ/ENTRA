interface DurableObjectId { toString(): string }

export interface EdgeRelayEnv {
  WEBHOOK_SECRET?: string;
  RELAY_SECRET?: string;
  RELAY_STORE?: {
    idFromName(name: string): DurableObjectId;
    get(id: DurableObjectId): { fetch(request: Request): Promise<Response> };
  };
}

export interface RelayEvent {
  id: string;
  source: string;
  payload: unknown;
  receivedAt: string;
}

export interface RelayPage {
  events: RelayEvent[];
  nextCursor: string;
}

interface ReplayKey {
  signature: string;
  expiresAt: number;
  now: number;
}

type EnqueueResult = "queued" | "replayed" | "full";

/** Shared implementations can persist cursor ordering and perform replay checks atomically with enqueue. */
export interface RelayQueue {
  enqueue(event: RelayEvent, replay?: ReplayKey): EnqueueResult | Promise<EnqueueResult>;
  poll(cursor: string | null): RelayPage | Promise<RelayPage>;
}

const defaultCapacity = 128;
const defaultPageSize = 32;
const defaultReplayCapacity = 4096;

function cursorPosition(cursor: string | null, epoch: string, floor: number, last: number): number {
  const match = /^([^:]+):(0|[1-9][0-9]*)$/u.exec(cursor ?? "");
  const after = cursor === null ? 0 : match?.[1] === epoch ? Number(match[2]) : NaN;
  if (!Number.isSafeInteger(after) || after < floor || after > last) {
    throw new RequestError(409, "Relay cursor gap");
  }
  return after;
}

export class InMemoryRelayQueue implements RelayQueue {
  private entries: { seq: number; event: RelayEvent }[] = [];
  private readonly signatures = new Map<string, number>();
  private seq = 0;
  private floor = 0;
  private epoch?: string;

  constructor(private readonly capacity = defaultCapacity, private readonly pageSize = defaultPageSize,
    private readonly replayCapacity = defaultReplayCapacity) {
    if (![capacity, pageSize, replayCapacity].every((size) => Number.isSafeInteger(size) && size > 0)) {
      throw new Error("Relay queue limits must be positive integers");
    }
  }

  enqueue(event: RelayEvent, replay?: ReplayKey): EnqueueResult {
    if (replay) {
      for (const [signature, expiresAt] of this.signatures) {
        if (expiresAt < replay.now) this.signatures.delete(signature);
      }
      if (this.signatures.has(replay.signature)) return "replayed";
    }
    if (this.entries.length >= this.capacity || (replay && this.signatures.size >= this.replayCapacity)) return "full";
    if (replay) this.signatures.set(replay.signature, replay.expiresAt);
    this.entries.push({ seq: ++this.seq, event });
    return "queued";
  }

  poll(cursor: string | null): RelayPage {
    this.epoch ??= crypto.randomUUID();
    const after = cursorPosition(cursor, this.epoch, this.floor, this.seq);
    this.floor = after;
    this.entries = this.entries.filter(({ seq }) => seq > after);
    const page = this.entries.slice(0, this.pageSize);
    return { events: page.map(({ event }) => event), nextCursor: `${this.epoch}:${page.at(-1)?.seq ?? after}` };
  }
}

type SqlValue = string | number | null;
// The subset of Cloudflare's Durable Object interfaces used by the Worker.
export interface DurableObjectState {
  storage: {
    sql: { exec<T extends Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): { toArray(): T[] } };
    transactionSync<T>(callback: () => T): T;
  };
}

class SqliteRelayQueue implements RelayQueue {
  constructor(private readonly storage: DurableObjectState["storage"]) {
    const { sql } = storage;
    storage.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS relay_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        epoch TEXT NOT NULL, floor INTEGER NOT NULL, last_seq INTEGER NOT NULL
      )`);
      sql.exec("CREATE TABLE IF NOT EXISTS relay_queue (seq INTEGER PRIMARY KEY, event TEXT NOT NULL)");
      sql.exec("CREATE TABLE IF NOT EXISTS relay_signatures (signature TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)");
      sql.exec("CREATE INDEX IF NOT EXISTS relay_signatures_expiry ON relay_signatures (expires_at)");
      sql.exec("INSERT OR IGNORE INTO relay_state VALUES (1, ?, 0, 0)", crypto.randomUUID());
    });
  }

  enqueue(event: RelayEvent, replay?: ReplayKey): EnqueueResult {
    const { sql } = this.storage;
    return this.storage.transactionSync(() => {
      if (replay) {
        sql.exec("DELETE FROM relay_signatures WHERE expires_at < ?", replay.now);
        if (sql.exec("SELECT 1 FROM relay_signatures WHERE signature = ?", replay.signature).toArray().length) return "replayed";
        const [row] = sql.exec<{ count: number }>("SELECT count(*) AS count FROM relay_signatures").toArray();
        if (row.count >= defaultReplayCapacity) return "full";
      }
      const { floor, last_seq: last } = this.state();
      if (last - floor >= defaultCapacity) return "full";
      sql.exec("INSERT INTO relay_queue (seq, event) VALUES (?, ?)", last + 1, JSON.stringify(event));
      sql.exec("UPDATE relay_state SET last_seq = ? WHERE singleton = 1", last + 1);
      if (replay) sql.exec("INSERT INTO relay_signatures VALUES (?, ?)", replay.signature, replay.expiresAt);
      return "queued";
    });
  }

  poll(cursor: string | null): RelayPage {
    const { sql } = this.storage;
    return this.storage.transactionSync(() => {
      const { epoch, floor, last_seq: last } = this.state();
      const after = cursorPosition(cursor, epoch, floor, last);
      // Sending a committed cursor acknowledges that prefix. The returned page stays
      // queued until a subsequent poll acknowledges it.
      if (after > floor) {
        sql.exec("DELETE FROM relay_queue WHERE seq <= ?", after);
        sql.exec("UPDATE relay_state SET floor = ? WHERE singleton = 1", after);
      }
      const page = sql.exec<{ seq: number; event: string }>(
        "SELECT seq, event FROM relay_queue WHERE seq > ? ORDER BY seq LIMIT ?", after, defaultPageSize,
      ).toArray();
      return {
        events: page.map(({ event }) => JSON.parse(event) as RelayEvent),
        nextCursor: `${epoch}:${page.at(-1)?.seq ?? after}`,
      };
    });
  }

  private state() {
    return this.storage.sql.exec<{ epoch: string; floor: number; last_seq: number }>(
      "SELECT epoch, floor, last_seq FROM relay_state WHERE singleton = 1",
    ).toArray()[0];
  }
}

const encoder = new TextEncoder();
const bodyLimit = 64 * 1024;
const replayWindowMs = 5 * 60 * 1000;

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

function requireBearer(request: Request, secret: string | undefined): void {
  const actual = request.headers.get("Authorization");
  if (!secret || !actual || !equalBytes(encoder.encode(actual), encoder.encode(`Bearer ${secret}`))) {
    throw new RequestError(401, "Unauthorized");
  }
}

function rejectLargeContentLength(request: Request): void {
  if (Number(request.headers.get("Content-Length")) > bodyLimit) throw new RequestError(413, "Payload too large");
}

async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const bytes = new Uint8Array(bodyLimit);
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) return bytes.subarray(0, size);
      if (size + result.value.byteLength > bodyLimit) {
        void reader.cancel().catch(() => undefined);
        throw new RequestError(413, "Payload too large");
      }
      bytes.set(result.value, size);
      size += result.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function parsePayload(request: Request, bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) return null;
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    if (/(?:\/|\+)json(?:\s*;|\s*$)/iu.test(request.headers.get("Content-Type") ?? "")) {
      throw new RequestError(400, "Invalid JSON payload");
    }
    return text;
  }
}

async function verifyWebhook(secret: string, timestamp: string, method: string, pathname: string,
  signature: string, bytes: Uint8Array) {
  const prefix = encoder.encode(`${timestamp}.${method}.${pathname}.`);
  const signed = new Uint8Array(prefix.length + bytes.length);
  signed.set(prefix);
  signed.set(bytes, prefix.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
  const supplied = Uint8Array.from(signature.match(/../gu)!, (pair) => Number.parseInt(pair, 16));
  if (!equalBytes(expected, supplied)) throw new RequestError(403, "Invalid webhook signature");
}

export function createEdgeRelayApp({ queue = new InMemoryRelayQueue(), now = Date.now }: {
  queue?: RelayQueue;
  now?: () => number;
} = {}) {
  return {
    async fetch(request: Request, env: EdgeRelayEnv): Promise<Response> {
      try {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/health") {
          return json({ ok: true, service: "entra-edge-relay" });
        }
        if (request.method === "GET" && url.pathname === "/relay/poll") {
          requireBearer(request, env.RELAY_SECRET);
          const cursor = url.searchParams.get("cursor") || null;
          if (cursor && !/^[A-Za-z0-9_.:~-]{1,512}$/u.test(cursor)) {
            throw new RequestError(400, "Invalid relay cursor");
          }
          return json(await queue.poll(cursor));
        }
        const webhook = /^\/webhook\/([A-Za-z0-9_.-]{1,64})$/u.exec(url.pathname);
        const push = url.pathname === "/push/trigger";
        if (request.method !== "POST" || (!webhook && !push)) {
          return json({ error: "Not found" }, 404);
        }
        const receivedAt = now();
        let bytes: Uint8Array;
        let replay: ReplayKey | undefined;
        if (webhook) {
          const signature = request.headers.get("X-Entra-Signature");
          const timestamp = request.headers.get("X-Entra-Timestamp");
          if (!env.WEBHOOK_SECRET || !signature || !timestamp) throw new RequestError(401, "Missing webhook credentials");
          const signedAt = Number(timestamp) * 1000;
          if (!/^\d{1,12}$/u.test(timestamp) || Math.abs(signedAt - receivedAt) > replayWindowMs) {
            throw new RequestError(403, "Invalid or expired webhook timestamp");
          }
          if (!/^[0-9a-f]{64}$/iu.test(signature)) throw new RequestError(403, "Invalid webhook signature");
          rejectLargeContentLength(request);
          bytes = await readBody(request);
          await verifyWebhook(env.WEBHOOK_SECRET, timestamp, request.method, url.pathname, signature, bytes);
          const verifiedAt = now();
          if (Math.abs(signedAt - verifiedAt) > replayWindowMs) {
            throw new RequestError(403, "Invalid or expired webhook timestamp");
          }
          replay = { signature: signature.toLowerCase(), expiresAt: signedAt + replayWindowMs, now: verifiedAt };
        } else {
          requireBearer(request, env.RELAY_SECRET);
          rejectLargeContentLength(request);
          bytes = await readBody(request);
        }
        const event = {
          id: crypto.randomUUID(), source: webhook?.[1] ?? "push",
          payload: parsePayload(request, bytes), receivedAt: new Date(receivedAt).toISOString(),
        };
        const result = await queue.enqueue(event, replay);
        if (result === "replayed") throw new RequestError(403, "Webhook already received");
        if (result === "full") throw new RequestError(429, "Relay queue is busy");
        return json({ accepted: true, id: event.id }, 202);
      } catch (error) {
        if (error instanceof RequestError) return json({ error: error.message }, error.status);
        return json({ error: "Relay request failed" }, 500);
      }
    },
  };
}

export class EdgeRelayDurableObject {
  private readonly app;

  constructor(ctx: DurableObjectState, private readonly env: EdgeRelayEnv) {
    this.app = createEdgeRelayApp({ queue: new SqliteRelayQueue(ctx.storage) });
  }

  fetch(request: Request): Promise<Response> {
    return this.app.fetch(request, this.env);
  }
}

const fallback = createEdgeRelayApp();
export default {
  fetch(request: Request, env: EdgeRelayEnv): Promise<Response> {
    if (!env.RELAY_STORE) return fallback.fetch(request, env);
    const id = env.RELAY_STORE.idFromName("relay");
    return env.RELAY_STORE.get(id).fetch(request);
  },
};
