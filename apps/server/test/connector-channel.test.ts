import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PairingService } from "@entra/core";
import { EntraDatabase } from "@entra/storage";
import { expect, it, vi } from "vitest";
import { connectorReply, connectorRequest } from "../src/connector-channel.js";

it("binds encrypted replies to a specific pair of hosts, request and one-time key", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-peer-channel-"));
  const db = new EntraDatabase(join(root, "entra.sqlite"));
  try {
    const origin = new PairingService(db, await mkdtemp(join(root, "one-")));
    const peer = new PairingService(db, await mkdtemp(join(root, "two-")));
    const get = () => connectorRequest(origin, peer.fingerprint, { wanted: ["sample"] });
    const { message, open } = get();
    const exchange = vi.fn(() => ({ token: "private-fixture" }));
    const send = (raw: unknown) => connectorReply(peer, origin.fingerprint, raw, exchange);
    expect(() => send({ ...message, data: {} })).toThrow();
    expect(() => send({ ...message, key: get().message.key })).toThrow();
    expect(() => connectorReply(peer, peer.fingerprint, message, exchange)).toThrow();
    expect(exchange).not.toHaveBeenCalled();
    const reply = send(message);
    expect(JSON.stringify(reply)).not.toContain("private-fixture");
    expect(open(reply)).toEqual({ token: "private-fixture" });
    expect(() => get().open(reply)).toThrow();
    expect(() => open({ ...reply, box: (reply.box[0] === "a" ? "b" : "a") + reply.box.slice(1) })).toThrow();
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
