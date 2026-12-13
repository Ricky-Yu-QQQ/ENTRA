import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { RunArtifacts } from "@entra/core";
import { LocalFileStore } from "@entra/storage";
import { ConnectorOAuth } from "../src/connector-auth.js";
import { ConnectorService } from "../src/connectors.js";
import { registerConnectorTools } from "../src/connector-tools.js";
import type { LocalRunMcpContext } from "../src/local-mcp.js";

it.skipIf(process.platform === "win32")("uses scoped MCP tools with real Git and an offline remote", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-git-"));
  const upstream = join(root, "upstream.git");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const git = (cwd: string, ...args: string[]) => execFileSync(realGit,
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
      cwd, encoding: "utf8", env: { HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" },
    }).trim();
  const client = new Client({ name: "test", version: "1" });
  const server = new McpServer({ name: "test", version: "1" });
  try {
    git(root, "init", "-q", "-b", "main", "seed");
    const seed = join(root, "seed");
    const commit = async (dir: string, text: string) => {
      await writeFile(join(dir, "file"), text);
      git(dir, "add", "file");
      git(dir, "commit", "-qm", text);
      return git(dir, "rev-parse", "HEAD");
    };
    const first = await commit(seed, "first");
    git(root, "clone", "-q", "--bare", seed, upstream);
    await writeFile(join(root, "git"), "#!" + process.execPath + "\n" + [
      'const url = "https://github.com/team/demo.git";',
      'const args = process.argv.slice(2);',
      'const env = process.env;',
      'if ((args.includes(url) && !args.includes("set-url")) !== !!env.GIT_CONFIG_VALUE_0 || env.GH_TOKEN) process.exit(2);',
      'delete env.GIT_CONFIG_COUNT; delete env.GIT_CONFIG_VALUE_0; env.GIT_ALLOW_PROTOCOL = "file";',
      'const git = ' + JSON.stringify(realGit) + ';',
      'const remote = ' + JSON.stringify(upstream) + ';',
      'process.exit(require("node:child_process").spawnSync(git, args.map(x => x === url && !args.includes("set-url") ? remote : x), {env, stdio:"inherit"}).status ?? 1);',
    ].join("\n"), { mode: 0o700 });
    await writeFile(join(root, "gh"), "#!" + process.execPath + "\n" +
      'if (!process.env.GH_TOKEN || process.argv[4] !== "team/demo") process.exit(2); console.log("{}");', { mode: 0o700 });
    vi.stubEnv("PATH", root);
    const requests: string[] = [];
    const files = new LocalFileStore(root);
    const attachment = new RunArtifacts(files).importArtifact("example.txt", "file", Buffer.from("example"), "text/plain");
    const service = new ConnectorService(files, new ConnectorOAuth({
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/user") return Response.json({ login: "team", id: 12 });
        requests.push(init?.method + " " + path);
        if (path.endsWith("/contents/example.txt")) {
          expect(JSON.parse(String(init?.body)).content).toBe(Buffer.from("example").toString("base64"));
          return Response.json({ content: { html_url: "https://github.com/team/demo/blob/main/example.txt", sha: first } });
        }
        return Response.json({ id: 1 });
      },
    }));
    const account = await service.connect("github", { access: "fixture-only" }, true, AbortSignal.timeout(3000));
    const agentId = randomUUID();
    const params = { repository: "team/demo", connectionId: account.id };
    service.setGrant({ connectionId: account.id, agentId, access: "write", repositories: [params.repository] });
    let allow = true;
    const approval = vi.fn(async () => allow);
    registerConnectorTools(server, { run: { id: randomUUID(), agentId }, connectorWrites: new Map(),
      authorize: () => true, requestConnectorApproval: approval } as unknown as LocalRunMcpContext,
      service, async work => ({ content: [{ type: "text", text: JSON.stringify(await work()) }] }), root, (message, id) => message === "visible" && id === attachment.id);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    const { tools } = await client.listTools();
    for (const tool of tools.filter(t => t.name.startsWith("github_"))) {
      expect(tool.inputSchema.properties, tool.name).toHaveProperty("repository");
    }
    const call = async (name: string, args: object, denied = false) => {
      const result = await client.callTool({ name, arguments: { ...params, ...args } });
      expect(!!result.isError, JSON.stringify(result.content)).toBe(denied);
      if (!denied) return JSON.parse((result.content as { text: string }[])[0].text);
    };
    await call("github_gh", { action: "repo_view" });
    await call("github_gh", { action: "repo_view", repository: "team/other" }, true);
    expect(approval).not.toHaveBeenCalled();
    const branch = "main";
    const { path, sha } = await call("github_git", { action: "clone", branch });
    expect(sha).toBe(first);
    expect(await readFile(join(path, ".git/config"), "utf8")).not.toContain("fixture-only");
    git(path, "config", "filter.example.clean", "false");
    await call("github_git_push", { branch, sha }, true);
    git(path, "config", "--unset", "filter.example.clean");
    const second = await commit(seed, "second");
    git(seed, "push", "-q", upstream, branch);
    expect((await call("github_git", { action: "pull", branch })).sha).toBe(second);
    const third = await commit(path, "third");
    allow = false;
    await call("github_git_push", { branch: "denied", sha: third }, true);
    expect(git(upstream, "branch", "--list", "denied")).toBe("");
    allow = true;
    await call("github_git_push", { branch, sha: third });
    expect(git(upstream, "rev-parse", "HEAD")).toBe(third);
    expect(approval).toHaveBeenCalledTimes(4);
    await call("github_commit_file", { action: "delete", branch, path: "file", message: "remove" }, true);
    await call("github_manage_issue", { action: "assign", number: 2, assignees: ["member"] });
    await call("github_write_pull_request", { action: "review", event: "COMMENT", number: 3, body: "ok", sha });
    await call("github_create_branch", { branch: "next", sha });
    await call("github_commit_file", { action: "put", branch, path: "file", content: "hello", message: "add" });
    expect(requests).toEqual(["POST /repos/team/demo/issues/2/assignees", "POST /repos/team/demo/pulls/3/reviews",
      "POST /repos/team/demo/git/refs", "PUT /repos/team/demo/contents/file"]);
    const input = { path: "example.txt", branch, artifactId: attachment.id };
    await call("github_attach_file", { ...input, messageId: "hidden" }, true);
    expect(approval).toHaveBeenCalledTimes(8);
    expect((await call("github_attach_file", { ...input, messageId: "visible" })).html_url).toContain("/blob/main/example.txt");
    expect(approval).toHaveBeenCalledTimes(9);
  } finally {
    vi.unstubAllEnvs();
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
