import { join } from "node:path";
import { AcpDriver } from "./acp-driver.js";
import type { StdioProviderOptions } from "./types.js";

export class GrokAcpDriver extends AcpDriver {
  constructor(options: StdioProviderOptions) {
    super({
      ...options,
      command: options.command ?? "grok",
      name: "Grok ACP",
      buildArgs: options.args === undefined
        ? (home) => ["agent", "stdio", "--leader-socket", join(home, "leader.sock")]
        : undefined,
    }, true);
  }
}
