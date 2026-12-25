import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export const deliveryInput = z
  .object({
    messageId: z.string().min(1).max(200),
    version: z.number().int().positive(),
    client: z.string().uuid(),
    mode: z.enum(["quiet", "standard", "active"]),
    foreground: z.boolean().optional(),
    zone: z
      .string()
      .max(100)
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      }),
    start: z.number().int().min(0).max(1439).optional(),
    end: z.number().int().min(0).max(1440).optional(),
    result: z
      .enum(["shown", "denied", "failed", "unsupported", "suppressed"])
      .optional(),
  })
  .strict()
  .refine((input) => (input.start === undefined) === (input.end === undefined));

type Target = { messageId: string; seq: number; version: number };
type Candidates = { standard?: Target; active?: Target };

// Consume the newest unread row for each intent in descending sequence order.
export function includeCandidate(candidates: Candidates, item: Target & { intent: string }) {
  if (item.intent === "ack") return;
  const { messageId, seq, version } = item;
  const target = { messageId, seq, version };
  candidates.active ??= target;
  if (item.intent !== "progress") candidates.standard ??= target;
}

export function conversationNotifications(db: DatabaseSync, visible: (id: string) => boolean) {
  const index = new Map<string, Target & { intent: string; read: boolean; candidates: Candidates }>();
  // Receipts cover a prefix of the conversation. Keep the latest receipt even
  // when all messages have been read, so other devices can clear their badges.
  for (const row of db.prepare(`SELECT m.conversation_id AS thread, n.message_id AS messageId,
      n.intent, n.version, n.read_at AS readAt, max(m.seq) AS seq
      FROM message_notifications n JOIN messages m ON m.id=n.message_id
      GROUP BY m.conversation_id, n.intent ORDER BY seq DESC`).all()) {
    const id = String(row.thread);
    if (!visible(id)) continue;
    const item = { messageId: String(row.messageId), seq: Number(row.seq), version: Number(row.version),
      intent: String(row.intent), read: !!row.readAt };
    if (!index.has(id)) index.set(id, { ...item, candidates: {} });
    if (!item.read) includeCandidate(index.get(id)!.candidates, item);
  }
  return Object.fromEntries(index);
}

export function deliveryDecision(
  db: DatabaseSync,
  thread: string,
  principal: string,
  input: z.infer<typeof deliveryInput>,
  now = new Date(),
  source: "conversation" | "channel" = "conversation",
) {
  const [messages, notifications, attempts, owner] = source === "channel"
    ? ["channel_messages", "channel_notifications", "channel_notification_attempts", "channel_id"]
    : ["messages", "message_notifications", "notification_attempts", "conversation_id"];
  const device = createHash("sha256")
    .update(JSON.stringify([principal, input.client]))
    .digest("hex");
  const item = db
    .prepare(
      `SELECT n.intent,n.message_id,m.seq,m.created_at,n.version,n.read_at
 FROM ${notifications} n JOIN ${messages} m ON m.id=n.message_id
 WHERE m.${owner}=? AND n.message_id=?`,
    )
    .get(thread, input.messageId);
  if (!item || item.read_at || item.version !== input.version)
    return { decision: "stale" };
  const key = [input.messageId, device];
  if (input.result) {
    const changed = db
      .prepare(
        `UPDATE ${attempts} SET state=?,updated_at=? WHERE message_id=? AND device=? AND state='deliver'`,
      )
      .run(input.result, now.toISOString(), ...key);
    return { decision: changed.changes ? input.result : "duplicate" };
  }
  if (
    db
      .prepare(
        `SELECT 1 FROM ${attempts} WHERE message_id=? AND device=?`,
      )
      .get(...key)
  )
    return { decision: "duplicate" };
  if (
    db
      .prepare(
        `SELECT 1 FROM ${messages} m JOIN ${notifications} n ON n.message_id=m.id
 WHERE m.${owner}=? AND m.seq>? AND n.read_at IS NULL
   AND (n.intent IN ('attention','result') OR (? = 'active' AND n.intent = 'progress'))
 LIMIT 1`,
      )
      .get(thread, item.seq, input.mode)
  )
    return { decision: "superseded" };
  const { start, end, zone } = input;
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
  const [h, m] = local.split(":").map(Number);
  const minute = 60 * h + m;
  const dnd =
    start !== undefined &&
    end !== undefined &&
    (start < end
      ? minute >= start && minute < end
      : start > end && (minute >= start || minute < end));
  const age = now.getTime() - Date.parse(String(item.created_at));
  const decision = !(age < 86400000)
    ? "expired"
    : input.foreground
      ? "foreground"
      : item.intent === "ack" || input.mode === "quiet"
        ? "quiet"
        : dnd
          ? "dnd"
          : item.intent === "progress" && input.mode !== "active"
            ? "progress"
            : "deliver";
  const changed = db
    .prepare(
      `INSERT OR IGNORE INTO ${attempts}(message_id,device,state,updated_at) VALUES(?,?,?,?)`,
    )
    .run(...key, decision, now.toISOString());
  return { decision: changed.changes ? decision : "duplicate" };
}
