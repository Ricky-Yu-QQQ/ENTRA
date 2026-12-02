import { join } from "node:path";
import { AcpDriver } from "./acp-driver.js";
import type { StdioProviderOptions } from "./types.js";

export class GrokAcpDriver extends AcpDriver {
  constructor(options: StdioProviderOptions) {
    super({
      ...options,
      command: options.command ?? "grok",
      name: "Grok ACP",
      // ENTRA supplies the authorized workspace rules and skill references for these sessions.
      providerEnv: {
        GROK_CLAUDE_RULES_ENABLED: "0",
        GROK_CURSOR_RULES_ENABLED: "0",
        GROK_CODEX_RULES_ENABLED: "0",
        ...options.providerEnv,
      },
      buildArgs: options.args === undefined
        ? (home) => ["agent", "stdio", "--leader-socket", join(home, "leader.sock")]
        : undefined,
    }, true);
  }
}
