import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { deliveryDecision } from "../src/notification-delivery.js";

it("applies channel intent, device permissions outcomes and local overnight boundaries", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE channel_messages(id, channel_id, seq, created_at);
      CREATE TABLE channel_notifications(message_id, intent, version, read_at);
      CREATE TABLE channel_notification_attempts(message_id, device, state, updated_at, PRIMARY KEY(message_id, device));
      INSERT INTO channel_messages VALUES ('m', 'room', 1, '2026-12-25T13:00:00Z');
      INSERT INTO channel_notifications VALUES ('m', 'attention', 1, NULL);
    `);
    const decide = (time: string, mode: "quiet" | "standard" | "active" = "standard", client = randomUUID(), result?: "denied") =>
      deliveryDecision(db, "room", "user", {
        messageId: "m", version: 1, client, mode, zone: "Asia/Shanghai", start: 1320, end: 480, result,
      }, new Date(`2026-12-${time}+08:00`), "channel").decision;
    expect(decide("25T21:59", "quiet")).toBe("quiet");
    expect(decide("25T21:59")).toBe("deliver");
    expect(decide("25T22:00")).toBe("dnd");
    expect(decide("26T07:59", "active")).toBe("dnd");
    expect(decide("26T08:00")).toBe("deliver");
    db.exec("UPDATE channel_notifications SET intent='progress'");
    expect(decide("26T08:00")).toBe("progress");
    const client = randomUUID();
    expect(decide("26T08:00", "active", client)).toBe("deliver");
    expect(decide("26T08:00", "active", client, "denied")).toBe("denied");
    expect(decide("26T08:00", "active", client)).toBe("duplicate");
    db.exec("UPDATE channel_notifications SET intent='ack'");
    expect(decide("26T08:00", "active")).toBe("quiet");
  } finally {
    db.close();
  }
});
