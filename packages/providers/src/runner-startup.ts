import type { RunnerDiagnostic } from "@entra/contracts";

const messages: Record<RunnerDiagnostic, string> = {
  executable_missing: "The runner executable was not found",
  executable_unusable: "The runner executable could not be launched",
  sandbox_missing: "The operating system sandbox executable was not found",
  sandbox_userns_denied: "The operating system denied the sandbox user namespace",
  sandbox_setup_failed: "The operating system sandbox could not be started",
  launcher_dependency_missing: "A runner launcher dependency was not found",
  startup_timeout: "The runner did not respond in time",
  startup_failed: "The runner could not complete startup",
};

export class RunnerStartupError extends Error {
  constructor(readonly diagnostic: RunnerDiagnostic, message = messages[diagnostic]) {
    super(message);
  }
}

// Classify only known messages, without returning the process output or any paths in it.
export function startupDiagnostic(stderr: string, sandboxed: boolean): RunnerDiagnostic | undefined {
  if (sandboxed && /^bwrap: (?:No permissions to create new namespace|.*(?:uid map|user namespace|new namespace).*(?:Operation not permitted|Permission denied|not allowed))/imu.test(stderr)) {
    return "sandbox_userns_denied";
  }
  if (/Missing optional dependency @openai\/codex-(?:linux|darwin)-(?:x64|arm64)/u.test(stderr)
    || /^\/usr\/bin\/env:.*(?:No such file or directory|not found)/mu.test(stderr)
    || (sandboxed && /^bwrap: execvp .*: No such file or directory/mu.test(stderr))) {
    return "launcher_dependency_missing";
  }
  if (sandboxed && /^(?:bwrap|sandbox-exec):/mu.test(stderr)) return "sandbox_setup_failed";
}
