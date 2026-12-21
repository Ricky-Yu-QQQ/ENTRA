import { createHmac, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GitHubEventSchema } from "@entra/contracts";
import { LocalFileStore } from "@entra/storage";
import { createEntraServer } from "../src/app.js";
import { ConnectorOAuth } from "../src/connector-auth.js";
import { ConnectorService } from "../src/connectors.js";

it("scopes bot installation tokens to one repository and the user's permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-app-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const githubPrivateKeyPath = join(root, "app.pem");
    await writeFile(githubPrivateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    let push = false;
    const issued: unknown[] = [];
    const auth: string[] = [];
    const oauth = new ConnectorOAuth({ githubAppId: "128", githubPrivateKeyPath,
      fetch: async (input, init) => {
        const token = new Headers(init?.headers).get("authorization")!.slice(7);
        switch (new URL(String(input)).pathname) {
          case "/user": return Response.json({ id: 14, login: "member" });
          case "/repos/team/demo":
            return Response.json({ full_name: "Team/Demo", id: 29, permissions: { pull: true, push } });
          case "/repos/team/demo/installation": {
            const [header, payload, signature] = token.split(".");
            if (!verify("RSA-SHA256", Buffer.from(header + "." + payload), publicKey, Buffer.from(signature, "base64url"))) throw Error();
            return Response.json({ id: 46, permissions: { contents: "write", issues: "write", administration: "write" } });
          }
          case "/app/installations/46/access_tokens":
            issued.push(JSON.parse(String(init?.body)));
            return Response.json({ token: "fixture-bot" });
          case "/repos/team/demo/issues": auth.push(token); return Response.json([]);
          default: throw Error("Unexpected fixture endpoint");
        }
      } });
    const files = new LocalFileStore(root);
    const service = new ConnectorService(files, oauth);
    const signal = AbortSignal.timeout(10000);
    const account = await service.connect("github", { access: "fixture-user" }, true, signal);
    const agentId = randomUUID();
    service.setGrant({ connectionId: account.id, agentId, githubIdentity: "bot", access: "write", repositories: ["team/demo"] });
    const request = (write: boolean) => service.request(agentId, account.id, "github", write, "team/demo", "/repos/team/demo/issues",
      write ? { title: "test" } : undefined, signal, () => true);
    await expect(request(true)).rejects.toMatchObject({ statusCode: 403 });
    expect(issued).toHaveLength(0);
    await request(false);
    push = true;
    await request(true);
    expect(issued).toEqual(["read", "write"].map(level => ({ repository_ids: [29], permissions: { contents: level, issues: level } })));
    expect(auth).toEqual(["fixture-bot", "fixture-bot"]);
    expect(JSON.stringify(service.settings())).not.toContain("fixture-");
    service.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("dispatches signed GitHub events once across restarts, filters untrusted payloads and prunes revoked access", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "entra-webhook-"));
  const secret = "fixture-only-signature";
  const options = { dataDir, simulatedProviders: true, worktrees: false, acpProviders: [],
    dreamOnRunFinished: false, dreamIntervalMs: 0, routinePollIntervalMs: 0,
    connectors: { githubWebhookSecret: secret, fetch: async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/user") return Response.json({ id: 123, login: "owner" });
      if (url.pathname === "/user/repos") return Response.json([{ full_name: "Team/Demo", private: true, extra: "ignored" }]);
      throw Error("Unexpected connector request");
    } } };
  let app = createEntraServer(options);
  async function api(method: "GET" | "POST" | "DELETE" | "PATCH", path: string, payload?: object, status = 200) {
    const response = await app.inject({ method, url: "/api/" + path, headers: { authorization: "Bearer " + app.authToken }, payload });
    expect(response.statusCode, response.body).toBe(status);
    return response.body && response.json();
  }
  const event = { action: "opened", repository: { full_name: "Team/Demo" }, sender: { login: "external", type: "User" },
    pull_request: { number: 4, title: "Fix layout", head: { ref: "layout" }, base: { ref: "main" }, labels: [{ name: "Fix" }], body: "Untrusted request", author_association: "FIRST_TIMER" } };
  async function deliver(data: object, type = "pull_request", key = secret, expected = 204) {
    const payload = JSON.stringify(data);
    const response = await app.inject({ method: "POST", url: "/hooks/github", payload, headers: {
      "content-type": "application/json", "x-github-event": type, "x-github-delivery": randomUUID(),
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(payload).digest("hex"),
    } });
    expect(response.statusCode, response.body).toBe(expected);
  }
  try {
    await app.ready();
    const { agent } = await api("POST", "agents", { name: "Automation test", providerId: "simulated" }, 201);
    const { id } = await api("POST", "connectors/github/token", { token: "github_pat_fixture" }, 201);
    expect((await app.inject("/api/connectors/github/" + id + "/repositories")).statusCode).toBe(401);
    expect(await api("GET", "connectors/github/" + id + "/repositories?page=1"))
      .toEqual({ repositories: [{ full_name: "team/demo", private: true }], more: false });
    const grant = { connectionId: id, agentId: agent.id, repositories: ["team/demo"] };
    const rule = { ...grant, instruction: "Review layout", events: ["pr.opened"], firstTime: true, labels: ["fix"], baseBranch: "main", branch: "layout", title: "fix" };
    const path = "connectors/github/rules";
    await api("POST", path, rule, 403);
    await api("PATCH", "connectors/grants", { ...grant, access: "read" });
    await api("POST", path, rule, 201);
    const mobile = "connectors/github/mobile";
    const revoke = { connectionId: id, agentId: agent.id, repository: "team/demo" };
    expect(await api("GET", mobile)).toEqual({ grants: [] });
    await api("POST", mobile + "/revoke", revoke, 403);
    await api("PATCH", "connectors/grants", { ...grant, access: "read", githubMobile: "manage" });
    await deliver(event, "pull_request", "bad", 401);
    await deliver({ ...event, sender: { login: "tool", type: "Bot" } });
    await deliver({ ...event, repository: { full_name: "other/repo" } });
    await deliver({ ...event, pull_request: { ...event.pull_request, head: { ref: "other" } } });
    await deliver({ ...event, pull_request: { ...event.pull_request, labels: [] } });
    await deliver({ ...event, pull_request: { ...event.pull_request, base: { ref: "other" } } });
    await deliver({ ...event, sender: { login: "owner" } });
    await deliver({ ...event, action: "closed" });
    expect((await api("GET", mobile)).grants[0].events).toHaveLength(0);
    await deliver(event);
    await deliver(event);
    const events = (await api("GET", mobile)).grants[0].events;
    expect(events).toHaveLength(1);
    const task = (await api("GET", "tasks/" + events[0].taskId)).task;
    expect(task).toMatchObject({ agentId: agent.id, source: "automation" });
    expect(task.description).not.toContain("Untrusted request");
    await app.close();
    app = createEntraServer(options);
    await app.ready();
    await deliver(event);
    expect((await api("GET", mobile)).grants[0].events).toHaveLength(1);
    const mobileOverview = await api("GET", "connectors/mobile");
    expect(mobileOverview.accounts).toEqual([
      expect.objectContaining({ id, kind: "github", canWrite: false, needsSignIn: false }),
    ]);
    expect(mobileOverview.grants).toEqual([
      expect.objectContaining({
        connectionId: id,
        agentId: agent.id,
        agentName: "Automation test",
        access: "read",
        repositories: ["team/demo"],
        githubMobile: "manage",
        mobileRevocable: true,
      }),
    ]);
    expect(mobileOverview.github.rulesCount).toBe(1);
    expect(mobileOverview.github.deliveries).toHaveLength(1);
    expect(mobileOverview).not.toHaveProperty("signInAvailable");
    expect(mobileOverview).not.toHaveProperty("workspaceApplications");
    expect(mobileOverview.github).not.toHaveProperty("relayUrl");
    expect(mobileOverview.github).not.toHaveProperty("installUrl");
    expect(mobileOverview.github).not.toHaveProperty("rules");
    expect(JSON.stringify(mobileOverview)).not.toContain("github_pat_fixture");
    await api("POST", mobile + "/revoke", revoke, 204);
    const after = await api("GET", "connectors");
    expect(after.github.rules).toEqual([]);
    expect(after.github.deliveries).toEqual([]);
    await api("PATCH", "connectors/grants", { ...grant, access: "read" });
    const all = await api("POST", path, { ...grant, instruction: "Check activity", events: GitHubEventSchema.options }, 201);
    await deliver({ ...event, action: "completed", pull_request: undefined, check_suite: {
      conclusion: "failure", head_branch: "main", pull_requests: [{ number: 7 }, { number: 8 }] } }, "check_suite");
    expect((await api("GET", "connectors")).github.deliveries.map((d: { number: number }) => d.number)).toEqual([8, 7]);
    const issue = { repository: event.repository, sender: event.sender, issue: { number: 11 } };
    for (const action of ["opened", "closed", "labeled"]) await deliver({ ...issue, action }, "issues");
    await deliver({ ...issue, action: "assigned", assignee: { login: "owner" } }, "issues");
    await deliver({ ...issue, action: "created", comment: { body: "test" } }, "issue_comment");
    await deliver({ ...issue, action: "edited", issue: { number: 11, body: "@owner" } }, "issues");
    for (const action of ["opened", "synchronize", "review_requested"]) await deliver({ ...event, action });
    await deliver({ ...event, action: "closed", pull_request: { ...event.pull_request, merged: true } });
    await deliver({ ...event, action: "submitted", review: { body: "review" } }, "pull_request_review");
    const mention = await api("POST", path, { ...grant, instruction: "Check mention", events: ["mention"] }, 201);
    await deliver({ ...issue, action: "created", comment: { body: "@owner please check" } }, "issue_comment");
    const seen = (await api("GET", "connectors")).github.deliveries.map((d: { event: string }) => d.event);
    expect(new Set(seen)).toEqual(new Set(GitHubEventSchema.options));
    await api("DELETE", path + "/" + mention.id, undefined, 204);
    await api("DELETE", path + "/" + all.id, undefined, 204);
    expect((await api("GET", "connectors")).github.rules).toHaveLength(0);
  } finally { await app.close(); await rm(dataDir, { recursive: true, force: true }); }
}, 20_000);

it("distinguishes installation coverage from user push rights and repository features", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-repositories-"));
  try {
    let mode = "selected";
    const service = new ConnectorService(new LocalFileStore(root), new ConnectorOAuth({ fetch: async input => {
      const url = new URL(String(input));
      switch (url.pathname) {
        case "/user": return Response.json({ id: 5, login: "Team" });
        case "/user/repos": return Response.json(["Included", "Excluded"].map(name => ({
          full_name: "Team/" + name, private: false, permissions: { push: true }, has_issues: name === "Excluded",
        })));
        case "/user/installations":
          if (mode === "offline") return new Response(null, { status: 403 });
          return Response.json({ total_count: 1, installations: [{ id: 42, account: { login: "Team" },
            repository_selection: mode, permissions: { contents: "read", issues: "write", pull_requests: "write" } }] });
        case "/user/installations/42/repositories":
          return Response.json({ total_count: 101, repositories: [
            { full_name: url.searchParams.get("page") === "2" ? "Team/Included" : "Team/Other" },
          ] });
        default: throw new Error("Unexpected fixture endpoint");
      }
    } }));
    const signal = AbortSignal.timeout(5000);
    const account = await service.connect("github", { access: "fixture" }, true, signal, {});
    const list = async () => (await service.repositories(account.id, 1, signal)).repositories;
    expect(await list()).toMatchObject([
      { full_name: "team/included", has_issues: false, appAccess: { status: "granted", writes: ["issues", "pulls"] } },
      { full_name: "team/excluded", has_issues: true, appAccess: { status: "missing", installationId: 42, writes: [] } },
    ]);
    mode = "all";
    expect((await list())[1].appAccess?.status).toBe("granted");
    mode = "offline";
    expect((await list())[0].appAccess).toEqual({ status: "unknown", writes: [] });
  } finally { await rm(root, { recursive: true, force: true }); }
});
