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
