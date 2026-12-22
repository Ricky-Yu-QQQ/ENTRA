import { it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { LocalFileStore } from "@entra/storage";
import { RunArtifacts } from "@entra/core";
import {
  candidateStorage,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { createFixtureServer } from "./v40-app.js";

it("rechecks workspace, review and recipient rights independently before serving a verified result", async () => {
  const root = mkdtempSync(join(tmpdir(), "entra-files-"));
  const storage = candidateStorage();
  const files = new LocalFileStore(root);
  const store = new RunArtifacts(files);
  const file = store.importArtifact(
    "note.txt",
    "report",
    Buffer.from("isolated"),
    "text/plain",
  );
  const unrelated = store.importArtifact(
    "other",
    "file",
    Buffer.from("other"),
    "text/plain",
  );
  let review = true,
    recipient = false,
    revoked = false;
  const workspace = { ...scope, conversationId: "side" };
  const app = createFixtureServer({
    execution: {
      storage,
      scope,
      authorize: () => true,
      workspaces: [workspace],
      classify: () => "question",
      files: {
        store,
        grant: (s, id, use) =>
          (
            use === "download"
              ? recipient
              : s.conversationId === "side" || review
          )
            ? createHash("sha256").update("isolated").digest("hex")
            : undefined,
        maxBytes: () => 100000,
      },
      runner: async (c) => {
        if (c.wake_parent)
          return { type: "answer", body: "private", artifactIds: [file.id] };
        if (!c.results.length) {
          c.startTask({
            key: "k",
            threadId: "side",
            title: "inspect",
            description: "inspect",
          });
          return { type: "silent" };
        }
        const { taskId, revision, messageId } = c.results[0];
        const finish = () =>
          c.updateTask({
            action: "complete",
            results: [{ taskId, revision, messageId }],
            body: "verified",
          });
        review = false;
        expect(finish).toThrow(/attachment/i);
        revoked = true;
        review = true;
        finish();
        return { type: "silent" };
      },
    },
  });
  try {
    const headers = { authorization: "Bearer " + app.authToken };
    const get = (id = file.id) =>
      app.inject({ url: "/api/artifacts/" + id, headers });
    const history = async () =>
      (await app.inject({ url: "/api/conversations/main/messages", headers }))
        .json()
        .messages.at(-1);
    await app.inject({
      method: "POST",
      url: "/api/conversations/main/prompt",
      headers,
      payload: { runId: randomUUID(), content: "go" },
    });
    await expect.poll(() => revoked).toBe(true);
    expect((await history()).artifacts).toEqual([]);
    expect((await get()).statusCode).toBe(404);
    recipient = true;
    expect((await history()).artifacts).toEqual([file]);
    expect((await get()).body).toBe("isolated");
    expect((await get(unrelated.id)).statusCode).toBe(404);
    expect(
      (await app.inject({ url: "/api/artifacts/" + file.id })).statusCode,
    ).toBe(401);
    recipient = false;
    expect((await get()).statusCode).toBe(404);
    expect((await history()).artifacts).toEqual([]);
    recipient = true;
    files.write("artifacts", file.path, "tampered");
    expect((await get()).statusCode).toBe(404);
  } finally {
    await app.close();
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});
