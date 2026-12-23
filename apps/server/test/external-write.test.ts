import { it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EntraDatabase } from "@entra/storage";
import { externalWrite } from "../src/external-write.js";

it.each(["gmail_send", "github_write_issue"])(
  "never repeats an uncertain %s after restart",
  async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "external-"));
    const path = join(dir, "test.sqlite");
    let db = new EntraDatabase(path);
    const input = { kind, requestId: "one", digest: "digest" };
    const send = vi.fn(async () => {
      throw Error("private body");
    });
    try {
      await expect(externalWrite(db, input, send)).rejects.toThrow("待核实");
      db.close();
      db = new EntraDatabase(path);
      await expect(externalWrite(db, input, send)).rejects.toThrow("待核实");
      await expect(
        externalWrite(db, { ...input, digest: "changed" }, send),
      ).rejects.toThrow("conflict");
      expect(send).toHaveBeenCalledOnce();
      const other = { ...input, requestId: "two" };
      const run = vi.fn(async () => ({ id: 23, body: "private body" }));
      const results = await Promise.allSettled([
        externalWrite(db, other, run),
        externalWrite(db, other, run),
      ]);
      expect(results[0].status).toBe("fulfilled");
      expect(run).toHaveBeenCalledOnce();
      expect(JSON.stringify(db.listExternalActions())).not.toContain(
        "private body",
      );
      expect(
        db
          .listExternalActions()
          .map((x) => x.status)
          .sort(),
      ).toEqual(["completed", "pending"]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("presents an uncertain receipt without exposing payload or enabling retry", async () => {
  const db = new EntraDatabase();
  try {
    const { actionSummary } = await import("../src/external-write.js");
    await expect(
      externalWrite(
        db,
        { requestId: "one", digest: "secret", kind: "gmail_send" },
        async () => {
          throw Error("offline");
        },
      ),
    ).rejects.toThrow("待核实");
    const row = db.listExternalActions()[0];
    const publicRecord = actionSummary(row);
    expect(publicRecord).toEqual({
      actionId: row.id,
      kind: "gmail_send",
      version: 1,
      phase: "unknown",
      canRetry: false,
      lastCheckedAt: null,
    });
    expect(
      actionSummary({
        ...row,
        status: "completed",
        result: { phase: "confirmed", version: 2, receipt: "secret" },
      }),
    ).toEqual({ ...publicRecord, phase: "confirmed", version: 2 });
  } finally {
    db.close();
  }
});

it("deduplicates legacy attempts across turns but keeps explicit operation IDs independent", async () => {
  const { connectorOperationId } = await import("../src/external-write.js");
  expect(connectorOperationId("bot", "digest")).toEqual(
    connectorOperationId("bot", "digest"),
  );
  expect(connectorOperationId("bot", "digest", "one")).not.toBe(
    connectorOperationId("bot", "digest", "two"),
  );
  expect(connectorOperationId("bot", "digest", "one")).toBe(
    connectorOperationId("bot", "changed", "one"),
  );
});
it.each([403, 422])(
  "keeps provider rejection %i distinct from missing receipts",
  async (status) => {
    const db = new EntraDatabase();
    try {
      const { ProviderRejection, actionSummary } = await import(
        "../src/external-write.js"
      );
      const input = {
        requestId: "same",
        digest: "digest",
        kind: "github_write_issue",
      };
      const send = vi.fn(async () => {
        throw new ProviderRejection(status);
      });
      for (let i = 0; i < 2; i++)
        await expect(externalWrite(db, input, send)).rejects.toThrow(
          "HTTP " + status,
        );
      expect(send).toHaveBeenCalledOnce();
      expect(actionSummary(db.listExternalActions()[0])).toMatchObject({
        phase: "rejected",
        version: 2,
      });
      await expect(
        externalWrite(db, { ...input, requestId: "new" }, async () => ({
          id: 3,
        })),
      ).resolves.toEqual({ id: 3 });
    } finally {
      db.close();
    }
  },
);

it.each(["gmail_send", "github_write_pull_request"])(
  "checks an ambiguous %s by read only and fences concurrent clients",
  async (kind) => {
    const db = new EntraDatabase(":memory:");
    try {
      const { checkExternalAction, actionSummary } = await import(
        "../src/external-write.js"
      );
      const sent = vi.fn(async () => {
        throw Error("lost response");
      });
      const requestId = "a".repeat(64);
      const agent = "a",
        account = "conn",
        sha = "b".repeat(40);
      const check =
        kind === "gmail_send"
          ? { agent, account, type: "gmail" as const }
          : {
              agent,
              account,
              type: "merge" as const,
              repository: "org/project",
              number: 32,
              sha,
            };
      await expect(
        externalWrite(db, { kind, digest: "digest", requestId, check }, sent),
      ).rejects.toThrow("待核实");
      const id = db.listExternalActions()[0].id;
      const authorize = vi.fn();
      const request = vi.fn(async (...args: unknown[]) => {
        expect(args[3]).toBe(false);
        expect(args[6]).toBeUndefined();
        expect(args[9]).toBe("GET");
        return kind === "gmail_send"
          ? { messages: [{ id: "g123" }] }
          : { merged: true, head: { sha }, merge_commit_sha: "c".repeat(40) };
      });
      const service = {
        authorize,
        request,
      } as unknown as import("../src/connectors.js").ConnectorService;
      const probe = (version = 1) =>
        checkExternalAction(db, service, id, version);
      request.mockResolvedValueOnce({} as never);
      expect(await probe()).toMatchObject({
        phase: "unknown",
        version: 2,
        canRetry: false,
      });
      await expect(probe()).rejects.toThrow();
      authorize.mockImplementationOnce(() => {
        throw Error("revoked");
      });
      await expect(probe(2)).rejects.toThrow("revoked");
      expect(request).toHaveBeenCalledOnce();
      const results = await Promise.allSettled([probe(2), probe(2)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(actionSummary(db.getExternalAction(id)!)).toMatchObject({
        phase: "confirmed",
        version: 3,
        canRetry: false,
      });
      expect(sent).toHaveBeenCalledOnce();
      expect(request.mock.calls[0][5]).toContain(
        kind === "gmail_send" ? "rfc822msgid" : "pulls/32",
      );
    } finally {
      db.close();
    }
  },
);
