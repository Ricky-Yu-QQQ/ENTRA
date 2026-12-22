import { defineConfig } from "vitest/config";

const historical = process.env.ENTRA_HISTORICAL_TESTS === "1";
const isolated = [
  "apps/server/test/execution-app.test.ts",
  "apps/server/test/execution-device.test.ts",
  "apps/server/test/execution-dot.test.ts",
  "apps/server/test/execution-files.test.ts",
  "apps/server/test/execution-history.test.ts",
  "apps/server/test/execution-mail.test.ts",
  "apps/server/test/execution-pair.test.ts",
  "apps/server/test/execution-protocol.test.ts",
  "apps/server/test/execution-runtime.test.ts",
  "apps/server/test/persistent-execution.test.ts",
  "apps/server/test/wake.test.ts",
  "packages/core/test/review.test.ts",
  "packages/core/test/turn-runtime.test.ts"
];

export default defineConfig({
  test: {
    exclude: historical ? [] : isolated,
    include: historical ? [...isolated, "apps/server/test/execution-multi.test.ts"] : ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    setupFiles: ["packages/providers/test/isolate-runner-installations.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
});
