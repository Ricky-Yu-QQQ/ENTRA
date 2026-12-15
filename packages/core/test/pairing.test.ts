import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PairingPayloadSchema } from "@entra/contracts";
import { EntraDatabase } from "@entra/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PairingService, TailscaleService } from "../src/index.js";

const endpoint = "100.64.0.1:3192";
const phone = { name: "Phone", platform: "android", tailnetNodeName: "phone.example.ts.net" } as const;
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

describe("PairingService", () => {
  let dataDir: string;
  let database: EntraDatabase;
  let service: PairingService;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T10:00:00Z"));
    dataDir = mkdtempSync(join(import.meta.dirname, ".entra-pairing-"));
    database = new EntraDatabase(join(dataDir, "entra.sqlite"));
    service = new PairingService(database, dataDir);
  });

  afterEach(() => {
    vi.useRealTimers();
    database.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("persists its identity and stores only the pairing code digest", () => {
    const { pairing, sessionId } = service.createSession({ tailnetEndpoint: endpoint, tailscaleAuthKey: "tskey-auth-test" });
    expect(PairingPayloadSchema.parse(pairing)).toEqual({
      version: 1, tailnetEndpoint: endpoint, tailscaleAuthKey: "tskey-auth-test",
      serverPubKey: service.serverPubKey, pairCode: expect.stringMatching(/^[\w-]{43}$/u),
      expiresAt: "2026-03-01T10:05:00.000Z",
    });
    expect(database.getPairingSession(sessionId)).toEqual({
      id: sessionId, pairCodeHash: sha256(pairing.pairCode), expiresAt: pairing.expiresAt,
      createdAt: "2026-03-01T10:00:00.000Z", consumedAt: null, deviceId: null,
    });
    const next = service.createSession({ tailnetEndpoint: endpoint }).pairing;
    expect(next.pairCode).not.toBe(pairing.pairCode);
    expect(next).not.toHaveProperty("tailscaleAuthKey");

    const path = join(dataDir, "server-identity.json");
    const publicKey = Buffer.from(pairing.serverPubKey, "base64url");
    expect(createPublicKey({ key: publicKey, format: "der", type: "spki" }).asymmetricKeyType).toBe("ed25519");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      serverPubKey: pairing.serverPubKey, fingerprint: sha256(publicKey), privateKey: expect.any(String),
    });
    const restarted = new PairingService(database, dataDir);
    expect(restarted.serverPubKey).toBe(service.serverPubKey);
    expect(restarted.fingerprint).toBe(service.fingerprint);
  });

  it("signs the exact challenge with the same Ed25519 key after restart", () => {
    const nonce = "client-nonce-☀";
    const challenge = new PairingService(database, dataDir).signChallenge(nonce);
    expect(challenge).toEqual(service.signChallenge(nonce));
    expect(challenge).toMatchObject({ nonce, serverPubKey: service.serverPubKey });
    expect(Buffer.from(challenge.publicKeyRaw, "base64url")).toHaveLength(32);
    const rawPublicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: challenge.publicKeyRaw } });
    expect(rawPublicKey.export({ format: "der", type: "spki" }).toString("base64url")).toBe(challenge.serverPubKey);
    const signature = Buffer.from(challenge.signature, "base64url");
    expect(signature).toHaveLength(64);
    expect(verify(null, Buffer.from(`entra-pair-v1:${nonce}`), rawPublicKey, signature)).toBe(true);
    expect(verify(null, Buffer.from(nonce), rawPublicKey, signature)).toBe(false);
  });

  it("enforces the serialized payload budget before persisting a session", () => {
    const input = { tailnetEndpoint: endpoint, tailscaleAuthKey: "x" };
    const { pairing } = service.createSession(input);
    const budget = 2048 - Buffer.byteLength(JSON.stringify(pairing)) + 1;
    const atLimit = service.createSession({ ...input, tailscaleAuthKey: "x".repeat(budget) }).pairing;
    expect(Buffer.byteLength(JSON.stringify(atLimit))).toBe(2048);
    expect(() => service.createSession({ ...input, tailscaleAuthKey: "é".repeat(budget) })).toThrow(/2048 bytes/u);
    expect(database.listPairingSessions()).toHaveLength(2);
  });

  it("rejects malformed and noncanonical codes before starting a database transaction", () => {
    const transaction = vi.spyOn(database, "transaction");
    for (const pairCode of ["A".repeat(42), "A".repeat(43) + "\n", "A".repeat(42) + "B", "+" + "A".repeat(42)]) {
      expect(() => service.redeemSession({ ...phone, pairCode })).toThrow(/invalid/u);
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it("atomically redeems a code once and verifies a persistent device token until revocation", () => {
    const { pairing, sessionId } = service.createSession({ tailnetEndpoint: endpoint });
    const { device, deviceToken, serverPubKey } = service.redeemSession({ ...phone, pairCode: pairing.pairCode });
    expect(serverPubKey).toBe(pairing.serverPubKey);
    expect(device).toEqual({
      ...phone, id: expect.any(String), revoked: false, createdAt: "2026-03-01T10:00:00.000Z",
      lastSeenAt: "2026-03-01T10:00:00.000Z",
    });
    expect(deviceToken).toMatch(/^[\w-]{43}$/u);
    expect(database.getDevice(device.id)?.tokenHash).toBe(sha256(deviceToken));
    expect(database.getPairingSession(sessionId)).toMatchObject({ consumedAt: device.createdAt, deviceId: device.id });
    expect(() => service.redeemSession({ ...phone, pairCode: pairing.pairCode })).toThrow(/already used/u);
    expect(service.listDevices()).toEqual([device]);

    const secondConnection = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      const restarted = new PairingService(secondConnection, dataDir);
      vi.setSystemTime(new Date("2026-03-01T10:00:20Z"));
      expect(restarted.verifyDeviceToken("invalid")).toBeUndefined();
      expect(restarted.verifyDeviceToken(deviceToken)).toEqual({ ...device, lastSeenAt: "2026-03-01T10:00:20.000Z" });
      expect(service.revokeDevice(device.id)).toMatchObject({ id: device.id, revoked: true });
      vi.setSystemTime(new Date("2026-03-01T10:00:30Z"));
      expect(restarted.verifyDeviceToken(deviceToken)).toBeUndefined();
      expect(restarted.listDevices()).toEqual([{ ...device, revoked: true, lastSeenAt: "2026-03-01T10:00:20.000Z" }]);
    } finally {
      secondConnection.close();
    }
  });

  it("rejects expired and unknown codes without committing devices", () => {
    const { pairing, sessionId } = service.createSession({ tailnetEndpoint: endpoint, ttlSeconds: 1 });
    vi.setSystemTime(new Date(pairing.expiresAt));
    for (const pairCode of [pairing.pairCode, "A".repeat(43)]) {
      expect(() => service.redeemSession({ ...phone, pairCode })).toThrow(/invalid, expired, or already used/u);
    }
    expect(database.getPairingSession(sessionId)).toMatchObject({ consumedAt: null, deviceId: null });
    expect(service.listDevices()).toEqual([]);
    expect(() => service.createSession({ tailnetEndpoint: endpoint, ttlSeconds: 301 })).toThrow(/TTL/u);
  });

  it("reuses the authorized installation and links a revoked legacy row with its prior token digest", () => {
    const redeem = (input: { pairingKey?: string; previousTokenHash?: string } = {}) =>
      service.redeemSession({ ...phone, ...input, pairCode: service.createSession({ tailnetEndpoint: endpoint }).pairing.pairCode });
    const legacy = redeem();
    service.revokeDevice(legacy.device.id);
    const pairingKey = "A".repeat(43);
    const linked = redeem({ pairingKey, previousTokenHash: sha256(legacy.deviceToken) });
    expect(linked.device).toEqual(legacy.device);
    expect(linked.device).not.toHaveProperty("pairingKeyHash");
    expect(service.verifyDeviceToken(legacy.deviceToken)).toBeUndefined();

    vi.setSystemTime(new Date("2026-03-01T10:00:30Z"));
    const refreshed = redeem({ pairingKey });
    expect(refreshed.device).toEqual({ ...legacy.device, lastSeenAt: "2026-03-01T10:00:30.000Z" });
    expect(service.verifyDeviceToken(linked.deviceToken)).toBeUndefined();
    expect(service.verifyDeviceToken(refreshed.deviceToken)?.id).toBe(legacy.device.id);
    expect(service.listDevices()).toHaveLength(1);

    const other = redeem({ pairingKey: "C".repeat(42) + "A" });
    expect(other.device.id).not.toBe(legacy.device.id);
    expect(service.listDevices()).toHaveLength(2);
  });
});

describe("TailscaleService", () => {
  const port = 3192;
  const args = ["serve", "--tcp=3192", "tcp://127.0.0.1:3192"];
  const command = ["tailscale", ...args].join(" ");
  const macCli = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  const serveStatusArgs = ["serve", "status", "--json"];
  const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });

  it("reports the path taken by a Tailscale ping and handles unavailable samples", async () => {
    const exec = vi.fn()
      .mockResolvedValueOnce({ stdout: "pong from dev (100.64.0.2) via [2001:db8::12]:41641 in 9ms\n" })
      .mockResolvedValueOnce({ stdout: "pong from dev (100.64.0.2) via DERP(tok) in 110ms\n" })
      .mockResolvedValueOnce({ stdout: "pong from dev (100.64.0.2) via peer-relay(192.0.2.3:7777:vni:1) in 14ms\n" })
      .mockResolvedValueOnce({ stdout: "pong from dev (100.64.0.2) via DISCO in 12ms\n" })
      .mockRejectedValueOnce(new Error("timed out"));
    const service = new TailscaleService({ platform: "darwin", exec });
    const host = "dev.example.ts.net";
    expect(await service.ping(host)).toEqual({ path: "direct", latencyMs: 9 });
    expect(await service.ping(host)).toEqual({ path: "derp", latencyMs: 110 });
    expect(await service.ping(host)).toEqual({ path: "peer-relay", latencyMs: 14 });
    expect(await service.ping(host)).toBeNull();
    expect(await service.ping(host)).toBeNull();
    expect(await service.ping("--icmp")).toBeNull();
    expect(exec).toHaveBeenCalledTimes(5);
    expect(exec).toHaveBeenCalledWith(macCli, ["ping", "--c=1", "--until-direct=false", "--timeout=2s", "--", host]);
  });

  it("reads the tailnet address, MagicDNS and foreground raw TCP configuration", async () => {
    const exec = vi.fn()
      .mockResolvedValueOnce({ stdout: JSON.stringify({
        BackendState: "Running", TailscaleIPs: ["fd7a:115c:a1e0::1", "100.64.0.1"],
        Self: { DNSName: "desktop.example.ts.net." }, CurrentTailnet: { MagicDNSEnabled: true },
      }) })
      .mockResolvedValue({ stdout: JSON.stringify({
        TCP: { [port]: { HTTPS: true } },
        Foreground: { session: { TCP: { [port]: { TCPForward: "127.0.0.1:3192" } } } },
      }) });
    const service = new TailscaleService({ platform: "linux", exec });
    expect(await service.getStatus(port)).toEqual({
      installed: true, running: true, tailnetIp: "100.64.0.1", magicDns: "desktop.example.ts.net",
      serveTcpActive: true, port, commandHint: command,
    });
    expect(exec.mock.calls).toEqual([["tailscale", ["status", "--json"]], ["tailscale", serveStatusArgs]]);
    expect(await service.canBootstrapLocalSession(port)).toBe(false);
  });

  it("reports missing or stopped clients and distinguishes HTTPS and unrelated forwards", async () => {
    const exec = vi.fn()
      .mockRejectedValueOnce(missing())
      .mockRejectedValueOnce(missing())
      .mockResolvedValueOnce({ stdout: JSON.stringify({ BackendState: "Stopped" }) })
      .mockResolvedValueOnce({ stdout: JSON.stringify({
        BackendState: "Running", Self: { TailscaleIPs: ["fd7a:115c:a1e0::1"], DNSName: "desktop.example.ts.net." },
        CurrentTailnet: { MagicDNSEnabled: false },
      }) })
      .mockResolvedValueOnce({ stdout: JSON.stringify({
        TCP: { [port]: { HTTPS: true }, 4100: { TCPForward: "127.0.0.1:4200" } },
      }) })
      .mockRejectedValue(missing());
    const service = new TailscaleService({ platform: "darwin", exec });
    const offline = { running: false, tailnetIp: null, magicDns: null, serveTcpActive: null, port };
    expect(await service.getStatus(port)).toMatchObject({ ...offline, installed: false });
    expect(await service.getStatus(port)).toMatchObject({ ...offline, installed: true });
    expect(await service.getStatus(port)).toMatchObject({
      ...offline, installed: true, running: true, tailnetIp: "fd7a:115c:a1e0::1", serveTcpActive: false,
    });
    expect(exec).toHaveBeenNthCalledWith(1, macCli, ["status", "--json"]);
    expect(exec).toHaveBeenNthCalledWith(2, "tailscale", ["status", "--json"]);
  });

  it("uses the alternate CLI for Serve when the preferred CLI is missing", async () => {
    const exec = vi.fn(async (file: string, args: string[]) => {
      if (file === "tailscale") throw missing();
      if (args[0] === "status") return { stdout: JSON.stringify({ BackendState: "Running" }) };
      if (args[1] === "status") {
        return { stdout: JSON.stringify({ TCP: { [port]: { TCPForward: `127.0.0.1:${port}` } } }) };
      }
      return { stdout: "TCP available" };
    });
    const service = new TailscaleService({ platform: "linux", exec });
    expect(await service.getStatus(port)).toMatchObject({ installed: true, running: true, serveTcpActive: true });
    expect(await service.canBootstrapLocalSession(port)).toBe(false);
    expect(await service.enableTcpServe(port)).toMatchObject({ active: true, command: [macCli, ...args].join(" ") });
  });

  it("permits local debug on a port that neither CLI forwards", async () => {
    const exec = vi.fn().mockRejectedValue(missing());
    const service = new TailscaleService({ platform: "darwin", exec });
    expect(await service.canBootstrapLocalSession(port)).toBe(true);
    expect(exec.mock.calls).toEqual([[macCli, serveStatusArgs], ["tailscale", serveStatusArgs]]);
    exec.mockRejectedValueOnce(missing()).mockResolvedValueOnce({ stdout: "{}" });
    expect(await service.canBootstrapLocalSession(port)).toBe(true);
    exec.mockResolvedValueOnce({ stdout: "{}" }).mockResolvedValueOnce({ stdout: "invalid JSON" });
    expect(await service.canBootstrapLocalSession(port)).toBe(false);
    exec.mockResolvedValueOnce({ stdout: "{}" }).mockResolvedValueOnce({ stdout: JSON.stringify({
      Services: { "svc:entra": { TCP: { 8443: { TCPForward: `[::1]:0${port}`, TerminateTLS: "entra" } } } },
    }) });
    expect(await service.canBootstrapLocalSession(port)).toBe(false);
    exec.mockResolvedValueOnce({ stdout: "{}" }).mockResolvedValueOnce({ stdout: JSON.stringify({
      Foreground: { session: { Web: { "host.test:443": { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } } } } },
    }) });
    expect(await service.canBootstrapLocalSession(port)).toBe(false);
  });

  it("enables Serve with only the exact TCP command and can retry a failed invocation", async () => {
    const exec = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("permission denied"), { stderr: "permission denied\n" }))
      .mockResolvedValueOnce({ stdout: "TCP available\n" });
    const service = new TailscaleService({ platform: "linux", exec });
    expect(await service.enableTcpServe(port)).toEqual({ active: false, command, output: "permission denied" });
    const pending = service.enableTcpServe(port);
    expect(service.enableTcpServe(port)).toBe(pending);
    expect(await pending).toEqual({ active: true, command, output: "TCP available" });
    expect(exec.mock.calls).toEqual([["tailscale", args], ["tailscale", args]]);
    expect(() => service.enableTcpServe(65536)).toThrow(/Invalid TCP port/u);
    expect(await service.canBootstrapLocalSession(port)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps the foreground CLI alive until the service closes", async () => {
    const directory = mkdtempSync(join(import.meta.dirname, ".entra-tailscale-"));
    const service = new TailscaleService({ platform: "linux" });
    try {
      writeFileSync(join(directory, "tailscale"), [
        "#!/bin/sh",
        'printf "%s\\n" "$*" "$$" "Press Ctrl+C to exit."',
        "exec /bin/sleep 30",
        "",
      ].join("\n"), { mode: 0o700 });
      vi.stubEnv("PATH", directory);
      const result = await service.enableTcpServe(port);
      expect(result).toMatchObject({ active: true, command });
      const [invocation, pid] = result.output.split("\n");
      expect(invocation).toBe(args.join(" "));
      expect(Number(pid)).toBeGreaterThan(0);
      expect(() => process.kill(Number(pid), 0)).not.toThrow();
      await service.close();
      expect(() => process.kill(Number(pid), 0)).toThrow(/ESRCH/u);
    } finally {
      vi.unstubAllEnvs();
      await service.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
