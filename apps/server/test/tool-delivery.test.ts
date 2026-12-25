import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { deliverOnce } from "../src/tool-delivery.js";

it("replays the transport receipt, separates requests from calls and keeps identical messages independent", async () => {
  const db = new DatabaseSync(":memory:");
  const scope = { conversation: "main", run: "run", call: 1 };
  const data = ["bot", "normal", "hello"];
  const send = vi.fn(async (requestId: string) => ({
    requestId,
    status: "delivered",
  }));
  const [one, two] = await Promise.all(
    [1, 2].map(() => deliverOnce(db, scope, undefined, data, send)),
  );
  expect(one).toEqual(two);
  expect(send).toHaveBeenCalledTimes(1);
  const request = one.requestId;
  expect(request).toBeTruthy();
  await expect(
    deliverOnce(db, { ...scope, call: 2 }, request, data, send),
  ).rejects.toThrow("DUPLICATE_DELIVERY");
  await expect(
    deliverOnce(db, { ...scope, call: 2 }, request, ["other", ...data], send),
  ).rejects.toThrow("REQUEST_ID_CONFLICT");
  await expect(
    deliverOnce(db, { ...scope, call: 2 }, "other", data, send),
  ).resolves.toMatchObject({ requestId: "other" });
  await expect(
    deliverOnce(db, { ...scope, call: undefined }, undefined, data, send),
  ).rejects.toThrow("MISSING_DELIVERY_ID");
  expect(send).toHaveBeenCalledTimes(2);
  db.close();
});
