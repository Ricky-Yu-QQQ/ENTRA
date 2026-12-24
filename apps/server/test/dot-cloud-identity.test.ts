import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { workspaceItemId, type Agent, type ConnectorSettings } from "@entra/contracts";
import { EntraDatabase, LocalFileStore } from "@entra/storage";
import { PairingService } from "@entra/core";
import { createEntraServer } from "../src/app.js";
import { ConnectorOAuth } from "../src/connector-auth.js";
import { ConnectorService } from "../src/connectors.js";
import type { DotBridge } from "../src/dot-mcp/bridge.js";
import { computeMeshPrincipalId, computeMeshProof, verifyDotCloudIdentity } from "../src/dot-mcp/identity.js";
import { loadWorker, saveWorker } from "../src/dot-mcp/personal-worker.js";
import { WorkspaceHosts } from "../src/workspace-hosts.js";
import { nativeRunnerFixture } from "./native-runner-fixture.js";

const bridges: DotBridge[] = [];
let workerIssuer = "https://entra-dot-0123456789abcdef.example.workers.dev";
let workerKey = "K".repeat(43);

vi.mock("../src/dot-mcp/personal-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/dot-mcp/personal-worker.js")>()),
  linkWorker: (bridge: DotBridge) => {
    bridges.push(bridge);
    return { online: () => true, stop() {} };
  },
  deployWorker: async () => ({
    issuer: workerIssuer,
    key: workerKey,
    enabled: true,
  }),
}));

const gmailFetch = async (input: URL | Request | string) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith("/users/me/profile")) return Response.json({ emailAddress: "ops@example.test" });
  if (url.pathname === "/user") return Response.json({ id: 77, login: "entra-test" });
  return new Response(null, { status: 404 });
};

async function api(
  app: ReturnType<typeof createEntraServer>,
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
  payload?: object,
) {
  const res = await app.inject({
    method,
    url: "/api/" + path,
    headers: { authorization: "Bearer " + app.authToken },
    payload,
  });
  return res;
}

async function apiOk<T = any>(
  app: ReturnType<typeof createEntraServer>,
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
  payload?: object,
): Promise<T> {
  const res = await api(app, path, method, payload);
  expect(res.statusCode, `${method} ${path} -> ${res.body}`).toBeLessThan(300);
  return res.body ? res.json() : (null as T);
}

async function pairOAuthSession(app: ReturnType<typeof createEntraServer>, bridge: DotBridge, issuer: string) {
  const { code: pin } = await apiOk<{ code: string }>(app, "dot/pairing", "POST", {});
  const redirectUri = "https://chatgpt.com/connector/oauth/entra354";
  const reg = await bridge.mcp.inject({
    method: "POST",
    url: "/register",
    payload: { redirect_uris: [redirectUri] },
  });
  expect(reg.statusCode).toBe(201);
  const { client_id } = reg.json();
  const codeVerifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    state: "s354",
    redirect_uri: redirectUri,
    client_id,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
  });
  const approve = await bridge.mcp.inject({
    method: "POST",
    url: "/authorize?" + query.toString(),
    headers: { origin: issuer, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ pin }).toString(),
  });
  expect(approve.statusCode).toBe(303);
  const code = new URL(approve.headers.location!).searchParams.get("code")!;
  const tokenRes = await bridge.mcp.inject({
    method: "POST",
    url: "/token",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }).toString(),
  });
  expect(tokenRes.statusCode).toBe(200);
  const tokens = tokenRes.json() as { access_token: string; refresh_token: string };
  return { ...tokens, client_id };
}

async function withTrackedConnectors<T>(dataDir: string, work: (service: ConnectorService) => Promise<T> | T): Promise<T> {
  const files = new LocalFileStore(dataDir);
  const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
  const pairing = new PairingService(db, dataDir);
  const hosts = new WorkspaceHosts(db, pairing, {
    port: () => undefined,
    endpoint: async () => undefined,
    pingTailnet: async () => null,
    embeddedAddress: () => {},
    listAgents: () => [],
    handle: () => { throw Error("unused"); },
    changed: () => {},
    deviceChanged: async () => {},
  });
  const service = new ConnectorService(files, new ConnectorOAuth({ fetch: gmailFetch }));
  service.attachWorkspace(hosts, () => [], () => false, () => {});
  try {
    return await work(service);
  } finally {
    service.close();
    db.close();
  }
}

async function seedLegacyGmailGrant(dataDir: string, connectionId: string, agentId: string, access: "read" | "write" = "read") {
  await withTrackedConnectors(dataDir, (service) => {
    service.setGrant({ connectionId, agentId, access, repositories: [] });
  });
}

async function connectGmailAccount(dataDir: string) {
  return withTrackedConnectors(dataDir, (service) =>
    service.connect(
      "gmail",
      { access: "gmail-fixture-token", expiresAt: Date.now() + 3600_000 },
      true,
      AbortSignal.timeout(5000),
    ),
  );
}

it("verifies shared cloud Dot identity across hosts, preserves it across offline/restart, and isolates Gmail grants", async () => {
  bridges.length = 0;
  workerIssuer = "https://entra-dot-0123456789abcdef.example.workers.dev";
  workerKey = "K".repeat(43);
  const root = mkdtempSync(join(tmpdir(), "entra-dot-identity-"));
  const fixture = await nativeRunnerFixture(root);
  const dirA = fixture.dataDir;
  const dirB = join(root, "B");
  const start = (name: string, dataDir: string) =>
    createEntraServer({
      ...fixture.options,
      dataDir,
      workspaceName: name,
      simulatedProviders: true,
      acpProviders: [],
      worktrees: false,
      dreamIntervalMs: 0,
      routinePollIntervalMs: 0,
      connectors: { fetch: gmailFetch },
    });

  let appA = start("HostA", dirA);
  let appB = start("HostB", dirB);
  try {
    const endpointA = await appA.listen({ host: "127.0.0.1", port: 0 });
    const endpointB = await appB.listen({ host: "127.0.0.1", port: 0 });
    const portA = Number(new URL(endpointA).port);
    const portB = Number(new URL(endpointB).port);

    await apiOk(appA, "dot/worker", "POST", { account: "a".repeat(32), token: "test-only".repeat(4) });
    const { invite } = await apiOk(appA, "workspace/invites", "POST", { endpoint: endpointA });
    await apiOk(appB, "workspace/join", "POST", invite);
    await vi.waitFor(async () => expect(await apiOk(appB, "dot/worker")).toMatchObject({ shared: true, enabled: true }), {
      timeout: 10000,
    });

    const workerA = loadWorker(dirA)!;
    const dotId = workerA.mesh!.agentId;
    const hostA = (await apiOk(appA, "workspace")).hostId;
    const hostB = (await apiOk(appB, "workspace")).hostId;
    const expectedPrincipal = computeMeshPrincipalId(workerA.mesh!.workspace, workerA.issuer, workerA.mesh!.authKey);

    // Pair OAuth S1 on A and replicate connection state to B.
    const bridgeA = bridges[0]!;
    const bridgeB = bridges[1]!;
    const session1 = await pairOAuthSession(appA, bridgeA, workerA.issuer);
    bridgeB.restoreConnection(bridgeA.connection());

    // Refresh token keeps the same session ID and authEpoch.
    const refreshRes = await bridgeA.mcp.inject({
      method: "POST",
      url: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: session1.client_id,
        refresh_token: session1.refresh_token,
      }).toString(),
    });
    expect(refreshRes.statusCode).toBe(200);

    // Verify workspace directory groups A & B into one verified cloud Dot without leaking proof/keys.
    const assertGroupedVerified = async (app: typeof appA) => {
      const ws = await apiOk(app, "workspace");
      const raw = JSON.stringify(ws);
      expect(raw).not.toContain('"proof"');
      expect(raw).not.toContain(workerA.mesh!.authKey);
      expect(raw).not.toContain(workerA.key);
      const dots = ws.hosts.flatMap((h: { agents: Agent[] }) => h.agents.filter((a) => a.providerId === "external-dot-mcp"));
      expect(dots).toHaveLength(1);
      expect(dots[0].cloudIdentity).toMatchObject({
        status: "verified",
        source: "dot_worker_mesh",
        principalId: expectedPrincipal,
        issuer: workerA.issuer,
        accountLabel: "entra-dot-0123456789abcdef.example.workers.dev",
      });
      expect(dots[0].cloudIdentity.authEpoch).toMatch(/^[a-f0-9]{24}$/);
      expect(dots[0].cloudIdentity.hosts).toHaveLength(2);
      expect(dots[0].connectorCapabilities).toEqual([]);
      return dots[0].cloudIdentity.authEpoch as string;
    };

    const epochA = await vi.waitFor(async () => assertGroupedVerified(appA), { timeout: 10000 });
    const epochB = await vi.waitFor(async () => assertGroupedVerified(appB), { timeout: 10000 });
    expect(epochA).toBe(epochB);

    // Connect Gmail on A and join on B; verify connector settings expose matching principal & zero Gmail capability for Dot.
    const savedConn = bridgeA.connection();
    const localBotA = (await apiOk(appA, "agents", "POST", { name: "Mail Helper A", providerId: "simulated" })).agent as Agent;
    await appA.close();
    const gmailAccount = await connectGmailAccount(dirA);
    appA = start("HostA", dirA);
    await appA.listen({ host: "127.0.0.1", port: portA });
    const bridgeA2 = bridges.at(-1)!;
    bridgeA2.restoreConnection(savedConn);

    await vi.waitFor(
      async () => {
        const ws = await apiOk(appB, "workspace");
        expect(ws.hosts.find((h: { id: string; online: boolean }) => h.id === hostA)?.online).toBe(true);
        const s = await apiOk<ConnectorSettings>(appB, "connectors");
        expect(s.availableAccounts?.some((a) => a.id === gmailAccount.id)).toBe(true);
      },
      { timeout: 12000 },
    );
    await apiOk(appB, `connectors/accounts/${gmailAccount.id}/join`, "POST", {});

    await vi.waitFor(
      async () => {
        const s = await apiOk<ConnectorSettings>(appA, "connectors");
        expect(JSON.stringify(s)).not.toContain('"proof"');
        const localDot = s.localBots?.find((b) => b.id === dotId);
        const hostEntry = s.connectorHosts?.find((h) => h.id === hostB);
        expect(hostEntry?.accounts).toContain(gmailAccount.id);
        const remoteDot = hostEntry?.bots.find((b) => b.id === workspaceItemId(hostB, dotId));
        expect(localDot?.cloudIdentity).toMatchObject({ status: "verified", principalId: expectedPrincipal, authEpoch: epochA });
        expect(remoteDot?.cloudIdentity).toMatchObject({ status: "verified", principalId: expectedPrincipal, authEpoch: epochA });
        expect(localDot?.connectorCapabilities).toEqual([]);
        expect(remoteDot?.connectorCapabilities).toEqual([]);
      },
      { timeout: 12000 },
    );

    // Capability enforcement: Gmail grants for local & remote Dot are rejected; normal internal Bot succeeds.
    const remoteDotId = workspaceItemId(hostB, dotId);
    expect(
      (await api(appA, "connectors/grants", "PATCH", { connectionId: gmailAccount.id, agentId: dotId, access: "read", repositories: [] }))
        .statusCode,
    ).toBe(400);
    expect(
      (await api(appA, "connectors/grants", "PATCH", { connectionId: gmailAccount.id, agentId: remoteDotId, access: "read", repositories: [] }))
        .statusCode,
    ).toBe(400);
    expect(
      (await api(appA, "connectors/grants", "PATCH", { connectionId: gmailAccount.id, agentId: localBotA.id, access: "read", repositories: [] }))
        .statusCode,
    ).toBe(200);

    // Offline + restart persistence: stop B, restart A -> A keeps verified association from snapshot.
    await appB.close();
    await appA.close();
    appA = start("HostA", dirA);
    await appA.listen({ host: "127.0.0.1", port: portA });
    const bridgeA3 = bridges.at(-1)!;
    bridgeA3.restoreConnection(savedConn);
    const wsOffline = await apiOk(appA, "workspace");
    const offlineDot = wsOffline.hosts.flatMap((h: { agents: Agent[] }) => h.agents.filter((a) => a.providerId === "external-dot-mcp"));
    expect(offlineDot).toHaveLength(1);
    expect(offlineDot[0].cloudIdentity).toMatchObject({ status: "verified", principalId: expectedPrincipal, authEpoch: epochA });
    expect(offlineDot[0].cloudIdentity.hosts.find((h: { hostId: string }) => h.hostId === hostB)?.online).toBe(false);

    // Restart B and verify reconnect keeps association verified.
    appB = start("HostB", dirB);
    await appB.listen({ host: "127.0.0.1", port: portB });
    bridges.at(-1)!.restoreConnection(savedConn);
    await vi.waitFor(
      async () => {
        const ws = await apiOk(appA, "workspace");
        const dot = ws.hosts.flatMap((h: { agents: Agent[] }) => h.agents.filter((a) => a.providerId === "external-dot-mcp"))[0];
        expect(dot.cloudIdentity.hosts.find((h: { hostId: string }) => h.hostId === hostB)?.online).toBe(true);
      },
      { timeout: 12000 },
    );

    // Seed legacy Gmail grants on BOTH local Dot and remote Dot, then verify per-host revoke isolation.
    await appA.close();
    await seedLegacyGmailGrant(dirA, gmailAccount.id, dotId, "read");
    await seedLegacyGmailGrant(dirA, gmailAccount.id, remoteDotId, "write");
    appA = start("HostA", dirA);
    await appA.listen({ host: "127.0.0.1", port: portA });
    const bridgeA4 = bridges.at(-1)!;
    bridgeA4.restoreConnection(savedConn);

    let settings = await apiOk<ConnectorSettings>(appA, "connectors");
    expect(settings.grants.map((g) => g.agentId).sort()).toEqual([dotId, localBotA.id, remoteDotId].sort());
    // Revoke remote Dot only -> local Dot remains intact.
    await apiOk(appA, "connectors/grants/revoke", "POST", { connectionId: gmailAccount.id, agentId: remoteDotId });
    settings = await apiOk<ConnectorSettings>(appA, "connectors");
    expect(settings.grants.some((g) => g.agentId === dotId)).toBe(true);
    expect(settings.grants.some((g) => g.agentId === remoteDotId)).toBe(false);

    // Re-seed remote Dot and revoke local Dot only -> remote Dot remains intact.
    await appA.close();
    await seedLegacyGmailGrant(dirA, gmailAccount.id, remoteDotId, "read");
    appA = start("HostA", dirA);
    await appA.listen({ host: "127.0.0.1", port: portA });
    const bridgeA5 = bridges.at(-1)!;
    bridgeA5.restoreConnection(savedConn);
    await apiOk(appA, `connectors/grants/${gmailAccount.id}/${encodeURIComponent(dotId)}`, "DELETE");
    settings = await apiOk<ConnectorSettings>(appA, "connectors");
    expect(settings.grants.some((g) => g.agentId === dotId)).toBe(false);
    expect(settings.grants.some((g) => g.agentId === remoteDotId)).toBe(true);

    // Re-seed local Dot grant, then test direct OAuth re-pair (S1 -> S2) revokes old Dot permissions.
    await appA.close();
    await seedLegacyGmailGrant(dirA, gmailAccount.id, dotId, "read");
    appA = start("HostA", dirA);
    await appA.listen({ host: "127.0.0.1", port: portA });
    const bridgeA6 = bridges.at(-1)!;
    bridgeA6.restoreConnection(savedConn);
    expect((await apiOk<ConnectorSettings>(appA, "connectors")).grants.some((g) => g.agentId === dotId)).toBe(true);

    await pairOAuthSession(appA, bridgeA6, workerA.issuer);
    await vi.waitFor(
      async () => {
        const s = await apiOk<ConnectorSettings>(appA, "connectors");
        expect(s.grants.some((g) => g.agentId === dotId)).toBe(false);
        expect(s.grants.some((g) => g.agentId === localBotA.id)).toBe(true);
      },
      { timeout: 8000 },
    );

    // Keep unused references cleanly scoped.
    expect(bridgeA2).toBeTruthy();
    expect(bridgeA3).toBeTruthy();
    expect(bridgeA4).toBeTruthy();
    expect(bridgeA5).toBeTruthy();
  } finally {
    await Promise.allSettled([appA.close(), appB.close()]);
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);

it("revokes grants after disconnect+restart+re-pair and detects stale offline session_mismatch", async () => {
  bridges.length = 0;
  workerIssuer = "https://entra-dot-abcdef0123456789.example.workers.dev";
  workerKey = "M".repeat(43);
  const root = mkdtempSync(join(tmpdir(), "entra-dot-switch-"));
  const fixture = await nativeRunnerFixture(root);
  const dirA = fixture.dataDir;
  const dirB = join(root, "B");
  const start = (name: string, dataDir: string) =>
    createEntraServer({
      ...fixture.options,
      dataDir,
      workspaceName: name,
      simulatedProviders: true,
      acpProviders: [],
      worktrees: false,
      dreamIntervalMs: 0,
      routinePollIntervalMs: 0,
      connectors: { fetch: gmailFetch },
    });

  let appA = start("HostA", dirA);
  let appB = start("HostB", dirB);
  try {
    const endpointA = await appA.listen({ host: "127.0.0.1", port: 0 });
    const endpointB = await appB.listen({ host: "127.0.0.1", port: 0 });
    const portA = Number(new URL(endpointA).port);
    const portB = Number(new URL(endpointB).port);

    await apiOk(appA, "dot/worker", "POST", { account: "b".repeat(32), token: "test-only".repeat(4) });
    const { invite } = await apiOk(appA, "workspace/invites", "POST", { endpoint: endpointA });
    await apiOk(appB, "workspace/join", "POST", invite);
    await vi.waitFor(async () => expect(await apiOk(appB, "dot/worker")).toMatchObject({ shared: true }), { timeout: 10000 });

    const workerA = loadWorker(dirA)!;
    const dotId = workerA.mesh!.agentId;
    const hostB = (await apiOk(appB, "workspace")).hostId;

    const bridgeA = bridges[0]!;
    const bridgeB = bridges[1]!;
    await pairOAuthSession(appA, bridgeA, workerA.issuer);
    bridgeB.restoreConnection(bridgeA.connection());

    await vi.waitFor(
      async () => {
        const ws = await apiOk(appA, "workspace");
        expect(ws.hosts.flatMap((h: { agents: Agent[] }) => h.agents.filter((a) => a.providerId === "external-dot-mcp"))).toHaveLength(1);
      },
      { timeout: 10000 },
    );

    // Seed grant on A while connected under S1.
    await appA.close();
    const gmail = await connectGmailAccount(dirA);
    await seedLegacyGmailGrant(dirA, gmail.id, dotId, "read");
    appA = start("HostA", dirA);
    await appA.listen({ host: "127.0.0.1", port: portA });
    const bridgeA2 = bridges.at(-1)!;
    expect((await apiOk<ConnectorSettings>(appA, "connectors")).grants.some((g) => g.agentId === dotId)).toBe(true);

    // Take B offline, disconnect A, restart A, and re-pair S2.
    await appB.close();
    await apiOk(appA, "dot/disconnect", "POST", {});
    await appA.close();
    appA = start("HostA", dirA);
    await appA.listen({ host: "127.0.0.1", port: portA });
    const bridgeA3 = bridges.at(-1)!;
    await pairOAuthSession(appA, bridgeA3, workerA.issuer);

    // Old grant from S1 must be revoked when S2 pairs after disconnect+restart.
    expect((await apiOk<ConnectorSettings>(appA, "connectors")).grants.some((g) => g.agentId === dotId)).toBe(false);

    // Stale offline B still has S1 epoch -> A must NOT merge B and must show session_mismatch.
    const wsMismatch = await apiOk(appA, "workspace");
    const dotsMismatch = wsMismatch.hosts.flatMap((h: { agents: Agent[] }) =>
      h.agents.filter((a) => a.providerId === "external-dot-mcp").map((a) => ({ hostId: h.id, status: a.cloudIdentity?.status, reason: a.cloudIdentity?.reason })),
    );
    expect(dotsMismatch).toHaveLength(2);
    expect(dotsMismatch.find((d: { hostId: string }) => d.hostId === hostB)).toMatchObject({
      status: "unverified",
      reason: "session_mismatch",
    });

    // Bring B back and sync S2 -> both reunite as verified.
    appB = start("HostB", dirB);
    await appB.listen({ host: "127.0.0.1", port: portB });
    bridges.at(-1)!.restoreConnection(bridgeA3.connection());
    await vi.waitFor(
      async () => {
        const ws = await apiOk(appA, "workspace");
        const dots = ws.hosts.flatMap((h: { agents: Agent[] }) => h.agents.filter((a) => a.providerId === "external-dot-mcp"));
        expect(dots).toHaveLength(1);
        expect(dots[0].cloudIdentity.status).toBe("verified");
      },
      { timeout: 12000 },
    );
    expect(bridgeA2).toBeTruthy();
  } finally {
    await Promise.allSettled([appA.close(), appB.close()]);
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);

it("keeps legacy single-host Dot, missing cloudIdentity, forged proofs, and same-name different principals unverified and separate", async () => {
  const root = mkdtempSync(join(tmpdir(), "entra-dot-unverified-"));
  const dirLegacy = join(root, "legacy");
  const dirReplaced = join(root, "replaced");
  saveWorker(dirLegacy, {
    issuer: "https://entra-dot-1111111111111111.example.workers.dev",
    key: "L".repeat(43),
    enabled: false,
  });

  const legacyApp = createEntraServer({
    dataDir: dirLegacy,
    simulatedProviders: true,
    acpProviders: [],
    worktrees: false,
    dreamIntervalMs: 0,
    routinePollIntervalMs: 0,
    connectors: { fetch: gmailFetch },
  });
  let replacedApp = createEntraServer({
    dataDir: dirReplaced,
    simulatedProviders: true,
    acpProviders: [],
    worktrees: false,
    dreamIntervalMs: 0,
    routinePollIntervalMs: 0,
    connectors: { fetch: gmailFetch },
  });
  try {
    await legacyApp.ready();
    const { agents } = await apiOk<{ agents: Agent[] }>(legacyApp, "agents");
    const legacyDot = agents.find((a) => a.providerId === "external-dot-mcp")!;
    expect(legacyDot.cloudIdentity).toMatchObject({
      source: "dot_legacy",
      status: "unverified",
      reason: "legacy_binding",
      issuer: "https://entra-dot-1111111111111111.example.workers.dev",
    });
    expect(legacyDot.connectorCapabilities).toEqual([]);

    // Verify forged proof, missing identity, and mismatched principal fail closed in verifyDotCloudIdentity.
    const workspace = "w".repeat(64);
    const authKey = "S".repeat(43);
    const issuer = "https://entra-dot-2222222222222222.example.workers.dev";
    const principalId = computeMeshPrincipalId(workspace, issuer, authKey);
    const verifier = { workspace, issuer, authKey, principalId, authEpoch: "c".repeat(24) };
    const goodProof = computeMeshProof(authKey, workspace, "host-b", legacyDot.id, principalId, issuer, "c".repeat(24));

    expect(verifyDotCloudIdentity({ raw: undefined, hostId: "host-b", agentId: legacyDot.id, isLocal: false, verifier })).toEqual({
      source: "dot_legacy",
      status: "unverified",
      reason: "missing_identity",
    });
    expect(
      verifyDotCloudIdentity({
        raw: { source: "dot_worker_mesh", status: "verified", principalId, issuer, authEpoch: "c".repeat(24), proof: "0".repeat(64) },
        hostId: "host-b",
        agentId: legacyDot.id,
        isLocal: false,
        verifier,
      }),
    ).toMatchObject({ status: "unverified", reason: "verification_failed" });
    expect(
      verifyDotCloudIdentity({
        raw: { source: "dot_worker_mesh", status: "verified", principalId: "dot:v1:other", issuer, authEpoch: "c".repeat(24), proof: goodProof },
        hostId: "host-b",
        agentId: legacyDot.id,
        isLocal: false,
        verifier,
      }),
    ).toMatchObject({ status: "unverified", reason: "unverified_source" });
    const verified = verifyDotCloudIdentity({
      raw: { source: "dot_worker_mesh", status: "verified", principalId, issuer, authEpoch: "c".repeat(24), proof: goodProof },
      hostId: "host-b",
      agentId: legacyDot.id,
      isLocal: false,
      verifier,
    });
    expect(verified).toMatchObject({ status: "verified", principalId });
    expect(verified.proof).toBeUndefined();

    // Verify replacing Worker configuration revokes prior Dot's grants across restart.
    await replacedApp.ready();
    const replacedWorkspace = (await apiOk(replacedApp, "workspace")).workspaceId as string;
    await replacedApp.close();

    const oldDotId = randomUUID();
    const newDotId = randomUUID();
    const meshA = { workspace: replacedWorkspace, agentId: oldDotId, authKey: "A".repeat(43), stamp: "0000000000000001-" + replacedWorkspace };
    saveWorker(dirReplaced, { issuer: "https://entra-dot-aaaaaaaaaaaaaaaa.example.workers.dev", key: "A".repeat(43), enabled: false, mesh: meshA });
    replacedApp = createEntraServer({
      dataDir: dirReplaced,
      simulatedProviders: true,
      acpProviders: [],
      worktrees: false,
      dreamIntervalMs: 0,
      routinePollIntervalMs: 0,
      connectors: { fetch: gmailFetch },
    });
    await replacedApp.ready();
    await replacedApp.close();
    const gmail = await connectGmailAccount(dirReplaced);
    await seedLegacyGmailGrant(dirReplaced, gmail.id, oldDotId, "read");

    const db = new EntraDatabase(join(dirReplaced, "entra.sqlite"));
    const oldBinding = db.sqlite.prepare("SELECT thread FROM dot_binding WHERE slot=1").get();
    expect(oldBinding).toBeTruthy();
    db.close();

    // Replace Worker with a different principal / agentId and restart.
    const meshB = { workspace: replacedWorkspace, agentId: newDotId, authKey: "B".repeat(43), stamp: "0000000000000002-" + replacedWorkspace };
    saveWorker(dirReplaced, { issuer: "https://entra-dot-bbbbbbbbbbbbbbbb.example.workers.dev", key: "B".repeat(43), enabled: false, mesh: meshB });
    replacedApp = createEntraServer({
      dataDir: dirReplaced,
      simulatedProviders: true,
      acpProviders: [],
      worktrees: false,
      dreamIntervalMs: 0,
      routinePollIntervalMs: 0,
      connectors: { fetch: gmailFetch },
    });
    await replacedApp.ready();
    const afterReplace = await apiOk<ConnectorSettings>(replacedApp, "connectors");
    expect(afterReplace.grants.some((g) => g.agentId === oldDotId)).toBe(false);
    expect(afterReplace.grants.some((g) => g.agentId === newDotId)).toBe(false);
  } finally {
    await Promise.allSettled([legacyApp.close(), replacedApp.close()]);
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
