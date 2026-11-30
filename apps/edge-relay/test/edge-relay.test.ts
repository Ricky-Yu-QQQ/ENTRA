import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import worker, { createEdgeRelayApp, EdgeRelayDurableObject, InMemoryRelayQueue, type DurableObjectState, type RelayPage } from "../src/index.js";

const origin = "https://edge.example.test";
const now = Date.parse("2026-06-01T12:00:00Z");
const timestamp = String(now / 1000);
const env = { WEBHOOK_SECRET: "webhook-signing-key", RELAY_SECRET: "relay-bearer-key" };
const authorization = `Bearer ${env.RELAY_SECRET}`;
const app = (queue?: InMemoryRelayQueue) => createEdgeRelayApp({ queue, now: () => now });

function signature(timestamp: string, body: string | Buffer, path = "/webhook/github", method = "POST") {
  return createHmac("sha256", env.WEBHOOK_SECRET).update(`${timestamp}.${method}.${path}.`).update(body).digest("hex");
}

function webhook(body: string, {
  signedAt = timestamp, source = "github", digest = signature(signedAt, body, `/webhook/${source}`),
}: { signedAt?: string; digest?: string; source?: string } = {}) {
  return new Request(`${origin}/webhook/${source}`, {
    method: "POST", body, headers: { "X-Entra-Timestamp": signedAt, "X-Entra-Signature": digest },
  });
}

function push(body?: string, bearer = authorization) {
  return new Request(`${origin}/push/trigger`, { method: "POST", body, headers: { Authorization: bearer } });
}

function poll(cursor?: string, bearer = authorization) {
  const url = new URL("/relay/poll", origin);
  if (cursor !== undefined) url.searchParams.set("cursor", cursor);
  return new Request(url, { headers: { Authorization: bearer } });
}

async function page(relay: ReturnType<typeof app>, cursor?: string): Promise<RelayPage> {
  const response = await relay.fetch(poll(cursor), env);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return await response.json() as RelayPage;
}

describe("Edge relay worker", () => {
  it("serves public health from the default worker", async () => {
    const response = await worker.fetch(new Request(`${origin}/health`), {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: "entra-edge-relay" });
    expect((await worker.fetch(new Request(`${origin}/unknown`), {})).status).toBe(404);
  });

  it("authenticates the method, source path and raw UTF-8 bytes and rejects repeats", async () => {
    const relay = app();
    const body = '{ "repository": "entrée" }\n';
    const signed = signature(timestamp, body);
    const response = await relay.fetch(webhook(body, { digest: signed.toUpperCase() }), env);
    expect(response.status).toBe(202);
    const { id } = await response.json() as { id: string };
    expect(await page(relay)).toMatchObject({
      events: [{ id, source: "github", payload: { repository: "entrée" }, receivedAt: new Date(now).toISOString() }],
    });
    expect((await relay.fetch(webhook(body, { digest: signed, source: "other" }), env)).status).toBe(403);
    expect((await relay.fetch(webhook(body, { digest: signature(timestamp, body, "/webhook/github", "GET") }), env)).status).toBe(403);
    expect((await relay.fetch(webhook(body, { digest: signed }), env)).status).toBe(403);
    expect((await page(relay)).events).toHaveLength(1);
  });

  it("rejects missing credentials, malformed signatures, tampering and stale or future timestamps", async () => {
    const relay = app();
    const body = '{"valid":true}';
    expect((await relay.fetch(new Request(`${origin}/webhook/github`, { method: "POST", body }), env)).status).toBe(401);
    expect((await relay.fetch(webhook(body), { ...env, WEBHOOK_SECRET: "" })).status).toBe(401);
    expect((await relay.fetch(webhook(body, { digest: "sha256=abc" }), env)).status).toBe(403);
    expect((await relay.fetch(webhook(body + " ", { digest: signature(timestamp, body) }), env)).status).toBe(403);
    const stale = String(now / 1000 - 301);
    const future = String(now / 1000 + 301);
    for (const signedAt of [stale, future, "not-a-timestamp"]) {
      expect((await relay.fetch(webhook(body, { signedAt }), env)).status).toBe(403);
    }
    expect((await relay.fetch(webhook(body, {
      signedAt: String(now / 1000 - 1), digest: signature(timestamp, body),
    }), env)).status).toBe(403);
    expect((await page(relay)).events).toEqual([]);
  });

  it("authenticates push and poll with the relay secret and permits an empty wake event", async () => {
    const relay = app();
    for (const guess of ["", "Bearer wrong", `Bearer ${env.WEBHOOK_SECRET}`]) {
      expect((await relay.fetch(push("{}", guess), env)).status).toBe(401);
      expect((await relay.fetch(poll(undefined, guess), env)).status).toBe(401);
    }
    expect((await relay.fetch(push(), {})).status).toBe(401);
    const response = await relay.fetch(push(), env);
    expect(response.status).toBe(202);
    const { id } = await response.json() as { id: string };
    expect((await page(relay)).events).toEqual([
      { id, source: "push", payload: null, receivedAt: new Date(now).toISOString() },
    ]);
  });

  it("retains unacknowledged pages, applies backpressure and reports stale cursors", async () => {
    const relay = app(new InMemoryRelayQueue(3, 2));
    const { nextCursor: start } = await page(relay);
    for (let value = 1; value <= 3; value++) {
      expect((await relay.fetch(push(JSON.stringify({ value })), env)).status).toBe(202);
    }
    expect((await relay.fetch(push("4"), env)).status).toBe(429);
    const first = await page(relay, start);
    expect(first.events.map(({ payload }) => payload)).toEqual([{ value: 1 }, { value: 2 }]);
    expect(await page(relay, start)).toEqual(first);
    const second = await page(relay, first.nextCursor);
    expect(second.events.map(({ payload }) => payload)).toEqual([{ value: 3 }]);
    expect((await relay.fetch(poll(start), env)).status).toBe(409);
    expect((await relay.fetch(push("4"), env)).status).toBe(202);
    const third = await page(relay, second.nextCursor);
    expect(third.events.map(({ payload }) => payload)).toEqual([4]);
    expect(await page(relay, third.nextCursor)).toEqual({ events: [], nextCursor: third.nextCursor });
    expect((await relay.fetch(poll("bad cursor"), env)).status).toBe(400);
    expect((await app().fetch(poll(second.nextCursor), env)).status).toBe(409);
  });

  it("rejects declared and streamed bodies over 64 KiB and accepts exactly 64 KiB", async () => {
    const relay = app();
    const over = "é".repeat(32 * 1024) + "x";
    expect((await relay.fetch(webhook(over), env)).status).toBe(413);
    expect((await relay.fetch(push(over), env)).status).toBe(413);
    const declared = webhook("small");
    declared.headers.set("Content-Length", "65537");
    expect((await relay.fetch(declared, env)).status).toBe(413);
    expect((await page(relay)).events).toEqual([]);
    const boundary = "é".repeat(32 * 1024);
    expect((await relay.fetch(webhook(boundary), env)).status).toBe(202);
    expect((await page(relay)).events).toMatchObject([{ payload: boundary }]);
  });

  it("rejects malformed JSON advertised as JSON and accepts other content verbatim", async () => {
    const relay = app();
    const invalid = webhook("{");
    invalid.headers.set("Content-Type", "application/json; charset=utf-8");
    expect((await relay.fetch(invalid, env)).status).toBe(400);
    expect((await relay.fetch(webhook("text/plain payload"), env)).status).toBe(202);
    expect((await page(relay)).events).toMatchObject([{ payload: "text/plain payload" }]);
  });
});

function durableState(db: DatabaseSync): DurableObjectState {
  return {
    storage: {
      sql: { exec<T>(query: string, ...bindings: (number | string | null)[]) {
        const statement = db.prepare(query);
        const rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
        return { toArray: () => rows as T[] };
      } },
      transactionSync<T>(callback: () => T) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const value = callback();
          db.exec("COMMIT");
          return value;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
}

describe("SQLite Durable Object", () => {
  it("routes through the binding, deduplicates concurrent webhooks and preserves queue state after reconstruction", async () => {
    using db = new DatabaseSync(":memory:");
    const state = durableState(db);
    let object = new EdgeRelayDurableObject(state, env);
    const bound = {
      ...env, RELAY_STORE: {
        idFromName(name: string) { expect(name).toBe("relay"); return { toString: () => name }; },
        get() { return object; },
      },
    };
    const signedAt = String(Math.floor(Date.now() / 1000));
    const call = (request: Request) => worker.fetch(request, bound);
    const deliveries = await Promise.all([call(webhook("first", { signedAt })), call(webhook("first", { signedAt }))]);
    expect(deliveries.map(({ status }) => status).sort()).toEqual([202, 403]);
    object = new EdgeRelayDurableObject(state, env);
    expect((await call(webhook("first", { signedAt }))).status).toBe(403);
    for (let index = 1; index < 128; ++index) expect((await call(push(String(index)))).status).toBe(202);
    expect((await call(webhook("retry me", { signedAt }))).status).toBe(429);
    const first = await (await call(poll())).json() as RelayPage;
    expect(first.nextCursor).toMatch(/:32$/u);
    expect(first.events.map(({ payload }) => payload)).toEqual(["first", ...Array.from({ length: 31 }, (_, i) => i + 1)]);
    expect(await (await call(poll())).json()).toEqual(first);
    const second = await (await call(poll(first.nextCursor))).json() as RelayPage;
    expect(second.nextCursor).toMatch(/:64$/u);
    expect((await call(poll())).status).toBe(409);
    expect((await call(webhook("retry me", { signedAt }))).status).toBe(202);
    expect(db.prepare("SELECT last_seq FROM relay_state").get()?.last_seq).toBe(129);
  });
});
