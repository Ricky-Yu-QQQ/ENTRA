import { defineConfig } from "@playwright/test";

const port = process.env.ENTRA_UI_TEST_PORT || "33727";
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./ui-tests",
  testMatch: "**/*.pw.ts",
  outputDir: process.env.ENTRA_UI_V8_DIRECTORY ? "./build/ui-review/browser-coverage" : "./build/ui-review/browser-regression",
  workers: 1,
  use: {
    baseURL,
    viewport: { width: 990, height: 865 },
    channel: process.env.ENTRA_UI_CHROME_CHANNEL || undefined,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node --import tsx ui-tests/server.mts",
    url: baseURL + "/health",
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
