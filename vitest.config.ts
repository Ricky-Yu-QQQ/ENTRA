import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    setupFiles: ["packages/providers/test/isolate-runner-installations.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
});
