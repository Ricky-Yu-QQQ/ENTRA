// Opt in with ENTRA_TEST_CODEX=/absolute/path/to/codex node --test packages/providers/test/codex-checkpoint.integration.mjs
import { test } from "node:test";
import { runCheckpoint } from "./codex-checkpoint-fixture.mjs";
const binary = process.env.ENTRA_TEST_CODEX;
for (const mode of ["plan", "default"]) {
  test(
    "Codex exposes acknowledgement and execution tools in " + mode,
    { skip: !binary, timeout: 20000 },
    async (t) => {
      await runCheckpoint(t, mode);
    },
  );
}
