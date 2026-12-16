import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { workerSource } from "../src/dot-mcp/worker-source.js";

it("routes chat tools to one owner and strips private Bot replies when the origin goes offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "entra-worker-routing-"));
  const file = join(dir, "worker.mjs");
  writeFileSync(file, workerSource);
  const socket = () => ({ readyState: 1, send: vi.fn<(message: string) => void>() });
  const first = socket(),
    second = socket();
  vi.stubGlobal("WebSocketRequestResponsePair", class {});
  try {
    const { PersonalLink } = await import(/* @vite-ignore */ pathToFileURL(file).href);
    let reserve = true;
    const link = new PersonalLink({
      getWebSockets: () => [first, second].filter((s) => s.readyState === 1),
      getTags: (ws: unknown) => [ws === first ? "a".repeat(16) : "b".repeat(16), ...(reserve ? ["reserve"] : [])],
      storage: { kv: Object.assign(new Map(), { put: Map.prototype.set }) },
      setWebSocketAutoResponse() {},
    });
    const messageId = randomUUID();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "entra_reply", arguments: { messageId, text: "private reply" } },
    });
    const call = () =>
      link.fetch(
        new Request("https://example.invalid/mcp", {
          method: "POST",
          headers: { authorization: "Bearer fixture" },
          body,
        }),
      );
    const pending = call();
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledTimes(1));
    const probe = JSON.parse(first.send.mock.calls[0][0]);
    expect(probe).toEqual({ id: expect.any(String), probe: messageId, replicas: true });
    expect(second.send.mock.calls).toEqual(first.send.mock.calls);
    const claim = JSON.stringify({ id: probe.id, owns: true });
    link.webSocketMessage(first, JSON.stringify({ id: probe.id, owns: true, backup: true }));
    link.webSocketMessage(second, claim);
    link.webSocketMessage(first, claim);
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(second.send.mock.calls[1][0]).body).toBe(body);
    link.webSocketMessage(first, JSON.stringify({ id: probe.id, status: 200, body: "wrong host" }));
    link.webSocketMessage(second, JSON.stringify({ id: probe.id, status: 200, body: "confirmed" }));
    expect(await (await pending).text()).toBe("confirmed");
    const offline = call();
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledTimes(2));
    const { id } = JSON.parse(first.send.mock.calls[1][0]);
    link.webSocketClose(second);
    link.webSocketMessage(first, JSON.stringify({ id, owns: false }));
    expect((await offline).status).toBe(503);
    const resumed = call();
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledTimes(3));
    const next = JSON.parse(first.send.mock.calls[2][0]).id;
    link.webSocketMessage(first, JSON.stringify({ id: next, owns: true, backup: true }));
    link.webSocketClose(second);
    expect(JSON.parse(first.send.mock.calls[3][0]).body).toBe(body);
    link.webSocketMessage(first, JSON.stringify({ id: next, status: 200, body: "taken over" }));
    expect(await (await resumed).text()).toBe("taken over");
    expect(link.pending.size).toBe(0);
    const botId = "b".repeat(16) + "." + "d".repeat(32) + "." + "f".repeat(32);
    link.webSocketMessage(second, JSON.stringify({ messageId, botId }));
    second.readyState = 3;
    const privateReply = call();
    await vi.waitFor(() => expect(first.send).toHaveBeenCalledTimes(5));
    const fallback = JSON.parse(first.send.mock.calls[4][0]);
    expect(fallback.body).not.toContain("private reply");
    expect(JSON.parse(fallback.body).params).toEqual({ name: "entra_get_presence", arguments: { botId } });
    link.webSocketMessage(first, JSON.stringify({ id: fallback.id, status: 200, body: "offline" }));
    expect(await (await privateReply).text()).toBe("offline");
    second.readyState = 1;
    const retry = call();
    await vi.waitFor(() => expect(second.send).toHaveBeenCalledTimes(5));
    const routed = JSON.parse(second.send.mock.calls[4][0]);
    expect(routed.body).toBe(body);
    link.webSocketMessage(second, JSON.stringify({ id: routed.id, status: 200, body: "delivered" }));
    expect(await (await retry).text()).toBe("delivered");
    expect(JSON.parse(first.send.mock.calls.at(-1)![0])).toMatchObject({ id: routed.id, expose: false });
    vi.useFakeTimers();
    const start = Date.now();
    const unanswered = call();
    await vi.waitFor(() => expect(second.send).toHaveBeenCalledTimes(6));
    const registration = JSON.parse(first.send.mock.calls.at(-1)![0]);
    expect(registration).toMatchObject({ registerDelivery: true, provisional: true, requestId: messageId, botId });
    expect(JSON.stringify(registration)).not.toContain("private reply");
    const receipt = { deliveryId: registration.id, status: "pending", requestId: messageId };
    link.webSocketMessage(first, JSON.stringify({ id: registration.id, receipt }));
    let resolved = false;
    void unanswered.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(999 - (Date.now() - start));
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await unanswered).json()).toMatchObject({
      result: { structuredContent: { ...receipt, timing: { pendingMs: 1000 } } },
    });
    expect(JSON.parse(first.send.mock.calls.at(-1)![0])).toMatchObject({ id: registration.id, expose: true });
    await vi.advanceTimersByTimeAsync(298000);
    expect(link.pending.size).toBe(1);
    await vi.advanceTimersByTimeAsync(registration.deadline - Date.now());
    expect(JSON.parse(first.send.mock.calls.at(-1)![0])).toMatchObject({ id: registration.id, settle: "timeout" });
    const count = first.send.mock.calls.length;
    link.webSocketMessage(second, JSON.stringify({ id: registration.id, status: 200, body: "late" }));
    expect(first.send).toHaveBeenCalledTimes(count);
    expect(link.pending.size).toBe(0);

    const lateStart = Date.now();
    const delayed = call();
    await vi.waitFor(() => expect(second.send).toHaveBeenCalledTimes(7));
    const late = JSON.parse(first.send.mock.calls.at(-1)![0]);
    let returned = false;
    void delayed.then(() => {
      returned = true;
    });
    await vi.advanceTimersByTimeAsync(1400 - (Date.now() - lateStart));
    expect(returned).toBe(false);
    link.webSocketMessage(first, JSON.stringify({ id: late.id, receipt: { ...receipt, deliveryId: late.id }, registrationHostMs: 2 }));
    expect(await (await delayed).json()).toMatchObject({
      result: {
        structuredContent: {
          deliveryId: late.id,
          timing: { pendingMs: 1400, cutoffMs: 1000, registrationHostMs: 2 },
        },
      },
    });
    link.webSocketMessage(
      second,
      JSON.stringify({ id: late.id, status: 200, body: JSON.stringify({ result: { structuredContent: { status: "delivered" } } }) }),
    );
    expect(JSON.parse(first.send.mock.calls.at(-1)![0])).toMatchObject({ id: late.id, settle: "delivered" });
    expect(link.pending.size).toBe(0);

    const failed = call();
    await vi.waitFor(() => expect(second.send).toHaveBeenCalledTimes(8));
    const ignored = JSON.parse(first.send.mock.calls.at(-1)![0]);
    await vi.advanceTimersByTimeAsync(8000);
    expect((await failed).status).toBe(503);
    expect(JSON.parse(first.send.mock.calls.at(-1)![0])).toMatchObject({ id: ignored.id, expose: false });
    expect(link.pending.size).toBe(0);

    // An old bridge would publish a timeout for every speculative reservation.
    reserve = false;
    const before = first.send.mock.calls.length;
    const legacy = call();
    await vi.waitFor(() => expect(second.send).toHaveBeenCalledTimes(9));
    expect(first.send.mock.calls.length).toBe(before);
    await vi.advanceTimersByTimeAsync(1000);
    const live = JSON.parse(first.send.mock.calls.at(-1)![0]);
    expect(live).toMatchObject({ registerDelivery: true, provisional: false });
    link.webSocketMessage(first, JSON.stringify({ id: live.id, receipt: { ...receipt, deliveryId: live.id } }));
    expect(await (await legacy).json()).toMatchObject({ result: { structuredContent: { deliveryId: live.id, status: "pending" } } });
    link.webSocketClose(second);
    expect(JSON.parse(first.send.mock.calls.at(-1)![0])).toMatchObject({ id: live.id, settle: "offline" });
    expect(link.pending.size).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
});
