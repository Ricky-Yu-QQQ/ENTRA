import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UserspaceTailnet } from "../../src/workspace-tailnet.js";

export const fixtureLoginUrl = "https://login.tailscale.com/a/entra-test";

export async function createTailnetFixture(root: string) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const fixture = "#!" + process.execPath + "\nconst root = " + JSON.stringify(root) + ";\n" + String.raw`
const { createServer } = require("node:http");
const { connect } = require("node:net");
const { basename, join } = require("node:path");
const { existsSync, readFileSync, unlinkSync } = require("node:fs");
const status = () => JSON.parse(readFileSync(join(root, "status.json"), "utf8"));
if (basename(process.argv[1]) === "tailscale") {
  function ready() { return status().BackendState === "Running"; }
  const timer = setInterval(() => { if (ready()) clearInterval(timer); }, 50);
} else {
  const path = process.argv.find((arg) => arg.startsWith("--socket=")).slice(9);
  const server = createServer((request, response) => {
    if (request.url !== "/localapi/v0/status?peers=false" || request.headers.host !== "local-tailscaled.sock") {
      response.writeHead(404).end();
    } else response.end(JSON.stringify(status()));
  });
  server.on("upgrade", (request, socket) => {
    const target = new URL(readFileSync(join(root, "target"), "utf8"));
    if (request.url !== "/localapi/v0/dial" || request.headers.host !== "local-tailscaled.sock" ||
        request.headers.upgrade !== "ts-dial" || request.headers["dial-host"] !== target.hostname ||
        Number(request.headers["dial-port"]) !== Number(target.port) || status().BackendState !== "Running") {
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const notReady = join(root, "fail-next-dial");
    if (existsSync(notReady)) {
      unlinkSync(notReady);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const peer = connect({ host: "127.0.0.1", port: Number(target.port) });
    socket.on("error", () => peer.destroy());
    socket.on("close", () => peer.destroy());
    peer.on("error", () => socket.destroy());
    peer.once("connect", () => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: ts-dial\r\n\r\n");
      socket.pipe(peer).pipe(socket);
    });
  });
  server.listen(path);
}
`;
  await Promise.all(["tailscale", "tailscaled"].map((name) => writeFile(join(bin, name), fixture, { mode: 0o700 })));
  async function setStatus(BackendState: string, AuthURL?: string) {
    const next = join(root, "status-next.json");
    await writeFile(next, JSON.stringify({ BackendState, AuthURL }));
    await rename(next, join(root, "status.json"));
  }
  await setStatus("NeedsLogin", fixtureLoginUrl);
  return {
    setStatus,
    login: () => setStatus("Running"),
    failNextDial: () => writeFile(join(root, "fail-next-dial"), ""),
    target: (endpoint: string) => writeFile(join(root, "target"), endpoint),
    create: () => new UserspaceTailnet(() => root, "x64", async () => bin),
  };
}
