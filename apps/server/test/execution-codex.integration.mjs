// ENTRA_TEST_CODEX=/absolute/path/to/codex node --import tsx --test apps/server/test/execution-codex.integration.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createFixtureServer } from "./v40-app.ts";
import {
  candidateStorage,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.ts";
import { runCheckpoint } from "../../../packages/providers/test/codex-checkpoint-fixture.mjs";

for (const mode of ["plan", "default"]) {
  test(
    "application acknowledges before Codex controlled work in " + mode,
    { skip: !process.env.ENTRA_TEST_CODEX, timeout: 20000 },
    async (t) => {
      const storage = candidateStorage();
      const db = storage.sqlite;
      const finished = Promise.withResolvers();
      const app = createFixtureServer({
        execution: {
          storage,
          scope,
          authorize: () => true,
          classify: () => "work",
          runner: async (ctx) => {
            try {
              const body = await runCheckpoint(t, mode, (tool, args) => {
                if (tool === "send_to_user") {
                  assert.equal(ctx.acknowledge(args.content), "accepted");
                } else {
                  ctx.beforeBusiness();
                  assert.equal(
                    db
                      .prepare(
                        "SELECT count(*) n FROM messages WHERE role='assistant'",
                      )
                      .get().n,
                    1,
                  );
                }
              });
              finished.resolve();
              return { type: "answer", body };
            } catch (error) {
              finished.reject(error);
              throw error;
            }
          },
        },
      });
      try {
        const headers = { authorization: "Bearer " + app.authToken };
        const path = "/api/conversations/main/";
        const response = await app.inject({
          method: "POST",
          url: path + "prompt",
          headers,
          payload: { runId: randomUUID(), content: "initial request" },
        });
        assert.equal(response.statusCode, 202);
        await finished.promise;
        await new Promise((resolve) => setImmediate(resolve));
        const history = (
          await app.inject({ url: path + "messages", headers })
        ).json();
        assert.deepEqual(
          history.messages.map((m) => m.content),
          ["initial request", "I will inspect the fixture", "Done"],
        );
      } finally {
        await app.close();
        db.close();
      }
    },
  );
}
