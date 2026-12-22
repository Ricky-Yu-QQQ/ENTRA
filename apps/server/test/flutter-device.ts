// Opt-in test fixture. Run from the repository root using node --import tsx.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { PairingService } from "@entra/core";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import {
  candidate,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { createFixtureServer } from "./v40-app.js";

const root = mkdtempSync(join(tmpdir(), "flutter-device-"));
const path = join(root, "execution.sqlite");
candidate(path).close();
const storage = new EntraDatabase(path, { execution: true });
const identity = new PairingService(storage, root);
const { pairing } = identity.createSession({
  tailnetEndpoint: "100.64.0.1:3192",
});
const { device, deviceToken } = identity.redeemSession({
  pairCode: pairing.pairCode,
  name: "Flutter",
  platform: "android",
  tailnetNodeName: "fixture.example.ts.net",
});
const app = createFixtureServer({
  execution: {
    storage,
    scope,
    copy: new LocalFileStore(root),
    authorize: (s) =>
      s.conversationId === scope.conversationId && s.agentId === scope.agentId,
    allowDevice: (id) => id === device.id,
    classify: () => "question",
    runner: async (ctx) => {
      if (ctx.inputs[0].body === "hold") await once(ctx.signal, "abort");
      return { type: "answer", body: "answer" };
    },
  },
});
try {
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  for (const step of ["send", "resume"]) {
    const child = spawn(
      "./scripts/flutter",
      ["test", "--no-pub", "test/execution_device_test.dart"],
      {
        env: {
          ...process.env,
          ENTRA_FLUTTER_STEP: step,
          ENTRA_FLUTTER_TEST_PORT: new URL(url).port,
          ENTRA_FLUTTER_TEST_TOKEN: deviceToken,
        },
        stdio: "inherit",
        timeout: 120000,
      },
    );
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
  }
  assert.deepEqual(
    storage.sqlite
      .prepare("SELECT state FROM turns WHERE source='chat' ORDER BY rowid")
      .all()
      .map((row) => row.state),
    ["COMPLETED", "CANCELLED"],
  );
} finally {
  await app.close();
  storage.close();
  rmSync(root, { recursive: true, force: true });
}
