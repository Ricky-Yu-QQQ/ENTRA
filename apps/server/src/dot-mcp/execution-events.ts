import { randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { deliver, Subscription } from "./webhook.js";

const request = z.object({
  name: z.literal("entra.pending"),
  arguments: z.object({}).strict().optional(),
  ttlMs: z.number().int().positive().optional(),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string().url().max(4096).startsWith("https://"),
    secret: z
      .string()
      .regex(/^whsec_[a-zA-Z0-9+/]{32,86}={0,2}$/)
      .optional(),
  }),
});

const stored = z.object({
  id: z.string().uuid(),
  url: request.shape.delivery.shape.url,
  secret: request.shape.delivery.shape.secret.unwrap(),
  expires: z.number().int().positive(),
}).strict();

// Separate from legacy webhook subscriptions. Only the authenticated pull
// operation can read the queued text or write an answer.
export class ExecutionNotifications {
  private timer?: NodeJS.Timeout;
  private sending?: Promise<void>;
  private changing = false;
  private closed = false;
  constructor(
    private db: DatabaseSync,
    private binding: string,
    private pending: () => object,
    private post: typeof deliver,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS execution_dot_listener(
 binding TEXT PRIMARY KEY, subscription TEXT NOT NULL, confirmed TEXT, retry INTEGER NOT NULL DEFAULT 0)`);
  }
  private current() {
    const row = this.db
      .prepare("SELECT * FROM execution_dot_listener WHERE binding=?")
      .get(this.binding);
    if (!row) return;
    const sub = stored.parse(JSON.parse(String(row.subscription)));
    if (sub.expires > Date.now())
      return { sub, confirmed: row.confirmed, retry: Number(row.retry) };
  }
  async change(method: string, params: unknown) {
    const {
      delivery: { url, secret },
      ttlMs,
    } = request.parse(params);
    if (this.closed || this.changing) throw Error("Subscription unavailable");
    this.pending();
    const old = this.current()?.sub;
    if (old && old.url !== url) throw Error("Unsubscribe before switching");
    if (method === "events/unsubscribe") {
      this.db
        .prepare("DELETE FROM execution_dot_listener WHERE binding=?")
        .run(this.binding);
      return {};
    }
    const key = secret ?? old?.secret;
    const bytes = Buffer.from(key?.slice(6) ?? "", "base64");
    if (
      !key ||
      bytes.length < 24 ||
      bytes.length > 64 ||
      bytes.toString("base64").replace(/=+$/, "") !==
        key.slice(6).replace(/=+$/, "")
    )
      throw Error("Invalid secret");
    const sub: Subscription = {
      id: old?.id ?? randomUUID(),
      url,
      secret: key,
      expires: Date.now() + Math.min(ttlMs ?? 86400000, 86400000),
    };
    this.changing = true;
    try {
      const challenge = randomUUID();
      const reply = await this.post(
        sub,
        randomUUID(),
        JSON.stringify({ type: "verification", challenge }),
      );
      if (
        reply.status < 200 ||
        reply.status >= 300 ||
        !timingSafeEqual(
          Buffer.from(challenge),
          Buffer.from(z.string().uuid().parse(JSON.parse(reply.body).challenge)),
        )
      )
        throw Error("Invalid challenge");
      if (this.closed || Date.now() >= sub.expires) throw Error("Expired");
      this.pending();
      this.db
        .prepare(
          "INSERT OR REPLACE INTO execution_dot_listener(binding,subscription) VALUES(?,?)",
        )
        .run(this.binding, JSON.stringify(sub));
      this.tick();
      return {
        id: sub.id,
        refreshBefore: new Date(sub.expires).toISOString(),
        cursor: null,
        truncated: false,
      };
    } finally {
      this.changing = false;
    }
  }
  start() {
    this.timer = setInterval(() => this.tick(), 1000).unref();
    this.tick();
  }
  async stop() {
    this.closed = true;
    clearInterval(this.timer);
    await this.sending;
  }
  private tick() {
    if (this.closed || this.sending) return;
    this.sending = this.notify()
      .catch(() => { /* Leave the durable request pending for the next check. */ })
      .finally(() => {
        this.sending = undefined;
      });
  }
  private async notify() {
    const row = this.current();
    if (!row || row.retry > Date.now()) return;
    const { messageId } = this.pending() as { messageId?: string };
    if (!messageId || row.confirmed === messageId) return;
    const serialized = JSON.stringify(row.sub);
    const update = this.db.prepare(
      "UPDATE execution_dot_listener SET retry=? WHERE binding=? AND subscription=?",
    );
    if (!update.run(Date.now() + 1000, this.binding, serialized).changes)
      return;
    const response = await this.post(
      row.sub,
      messageId,
      JSON.stringify({
        name: "entra.pending",
        eventId: messageId,
        data: { messageId },
      }),
    );
    if (this.closed || Date.now() >= row.sub.expires) return;
    this.pending();
    if (response.status === 410)
      this.db
        .prepare(
          "DELETE FROM execution_dot_listener WHERE binding=? AND subscription=?",
        )
        .run(this.binding, serialized);
    else if (response.status >= 200 && response.status < 300)
      this.db
        .prepare(
          "UPDATE execution_dot_listener SET confirmed=?,retry=0 WHERE binding=? AND subscription=?",
        )
        .run(messageId, this.binding, serialized);
  }
}
