import { fileURLToPath } from "node:url";
import { createFixtureServer } from "../../server/test/v40-app.js";
import {
  candidateStorage,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";

const storage = candidateStorage();
const db = storage.sqlite;
const conversationId = process.argv[2];
db.prepare("UPDATE conversations SET id=? WHERE id='main'").run(conversationId);
const app = createFixtureServer({
  webDir: process.env.ENTRA_UI_TEST_WEB_DIR || fileURLToPath(new URL("../dist/", import.meta.url)),
  execution: {
    storage,
    scope: { ...scope, conversationId },
    authorize: (s) => s.conversationId === conversationId,
    classify: () => "work",
    runner: async (ctx) => {
      ctx.acknowledge!("Accepted for review");
      ctx.beforeBusiness!();
      await new Promise((resolve) => process.once("message", resolve));
      return { type: "answer", body: "Reviewed without a business task" };
    },
  },
});
const url = await app.listen({ host: "127.0.0.1", port: 0 });
process.send!({ url, token: app.authToken });
process.once("SIGTERM", () => process.exit());
