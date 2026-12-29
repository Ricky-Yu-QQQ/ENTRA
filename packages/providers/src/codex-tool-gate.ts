import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { RpcError, asArray, record, type StdioRpc } from "./stdio-rpc.js";

// Codex runs PreToolUse even for commands that need no approval. Only a
// one-bit decision crosses the loopback connection, never the tool payload.
export async function createCodexToolGate() {
  const permit = randomUUID();
  let allowed = () => false;
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    try { socket.end(allowed() ? permit : "deny"); }
    catch { socket.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing Codex hook port");

  const script = `
    process.stdin.resume();
    const socket = require('node:net').connect(${address.port}, '127.0.0.1');
    let reply = '';
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('data', chunk => { reply += chunk; });
    socket.on('close', () => {
      if (reply !== '${permit}') console.log(JSON.stringify({hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: 'Action paused. Review the latest user input and permissions before retrying.'
      }}));
    });
  `.replace(/\s+/gu, " ");
  const node = process.platform === "win32" ? `"${process.execPath}"` : "'" + process.execPath.replaceAll("'", "'\\''") + "'";
  const command = `${node} -e "${script}"`;
  const handler = { type: "command", command, onFailure: "block", timeout: 5 };
  const flag = `hooks.PreToolUse=[{hooks=[{type="command",command=${JSON.stringify(command)},onFailure="block",timeout=5}]}]`;

  async function lookup(rpc: StdioRpc, scope: { cwds: string[] } | { threadId: string }) {
    const result = record(await rpc.request("hooks/list", scope).catch(error => {
      if (error instanceof RpcError && [-32601, -32602].includes(error.code)) return {};
      throw error;
    }));
    return asArray(result.data).flatMap(entry => asArray(record(entry).hooks)).map(record)
      .find(h => h.source === "sessionFlags" && h.eventName === "preToolUse" && h.enabled === true &&
        h.handlerType === "command" && h.command === command && h.async === false && h.matcher == null);
  }
  return {
    flag,
    close() { allowed = () => false; server.close(); },
    check(callback: () => boolean) { allowed = callback; },
    async config(rpc: StdioRpc, cwd: string) {
      const hook = await lookup(rpc, { cwds: [cwd] });
      if (typeof hook?.key !== "string" || typeof hook.currentHash !== "string") return;
      // Trust only this launch's exact command, without touching persisted hook preferences.
      return { PreToolUse: [{ hooks: [handler] }], state: { [hook.key]: { trusted_hash: hook.currentHash } } };
    },
    async trusted(rpc: StdioRpc, threadId: string, expected: Record<string, { trusted_hash: string }>) {
      const hook = await lookup(rpc, { threadId });
      return hook?.trustStatus === "trusted" && typeof hook.key === "string" &&
        typeof hook.currentHash === "string" && expected[hook.key]?.trusted_hash === hook.currentHash;
    },
  };
}
