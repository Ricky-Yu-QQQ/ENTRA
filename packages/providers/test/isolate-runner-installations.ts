import { vi } from "vitest";

// Test launches resolve fixture CLIs through an explicit path or a test-local PATH.
vi.mock("../src/runner-executable.js", async (importOriginal) => {
  const installed = await importOriginal<typeof import("../src/runner-executable.js")>();
  const resolveRunnerExecutable: typeof installed.resolveRunnerExecutable =
    (command, cwd, path, runner, linuxSandbox, platform, arch, applications = []) =>
      installed.resolveRunnerExecutable(command, cwd, path, runner, linuxSandbox, platform, arch, applications);
  return { ...installed, resolveRunnerExecutable };
});
