import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./ui-tests",
  testMatch: "**/*.pw.ts",
  outputDir: process.env.ENTRA_UI_V8_DIRECTORY ? "./build/ui-review/browser-coverage" : "./build/ui-review/browser-regression",
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 1,
  use: {
    viewport: { width: 990, height: 865 },
    channel: process.env.ENTRA_UI_CHROME_CHANNEL || undefined,
    trace: "retain-on-failure",
  },
});
