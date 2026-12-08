import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject,
} from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Device, PairingPayload } from "@entra/contracts";
import type { DeviceRecord, EntraDatabase } from "@entra/storage";
import { ServiceError } from "./service-error.js";

export const maxPairingTtlSeconds = 5 * 60;
const maxPairingPayloadBytes = 2048;

export function isPairCode(value: unknown): value is string {
  // A 32-byte value has four significant bits in its final unpadded base64url character.
  return typeof value === "string" && value.length === 43 && /^[\w-]{42}[AEIMQUYcgkosw048]$/u.test(value);
}

export class InvalidPairingCodeError extends ServiceError {
  constructor() {
    super(400, "Pairing code is invalid, expired, or already used");
  }
}

interface StoredServerIdentity {
  serverPubKey: string;
  privateKey: string;
  fingerprint: string;
}

type ServerIdentity = Omit<StoredServerIdentity, "privateKey"> & { privateKey: KeyObject };

export interface CreatePairingSessionInput {
  tailnetEndpoint: string;
  tailscaleAuthKey?: string;
  ttlSeconds?: number;
}

export type RedeemPairingSessionInput = Pick<Device, "name" | "platform" | "tailnetNodeName"> & {
  pairCode: string;
  pairingKey?: string;
  previousTokenHash?: string;
};

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function readIdentity(path: string): ServerIdentity {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw new Error("Unsafe server identity file");
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    const identity: StoredServerIdentity = JSON.parse(readFileSync(fd, "utf8"));
    const privateKey = createPrivateKey({ key: Buffer.from(identity.privateKey, "base64url"), format: "der", type: "pkcs8" });
    const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    if (privateKey.asymmetricKeyType !== "ed25519"
      || identity.serverPubKey !== publicKey.toString("base64url") || identity.fingerprint !== sha256(publicKey)) {
      throw new Error("Invalid server identity file");
    }
    return { ...identity, privateKey };
  } finally {
    closeSync(fd);
  }
}

function loadIdentity(dataDir: string): ServerIdentity {
  const path = join(dataDir, "server-identity.json");
  try {
    return readIdentity(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
  const identity: StoredServerIdentity = {
    serverPubKey: publicKeyDer.toString("base64url"),
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
    fingerprint: sha256(publicKeyDer),
  };
  const temporary = join(dataDir, `.server-identity-${randomUUID()}`);
  try {
    writeFileSync(temporary, JSON.stringify(identity) + "\n", { flag: "wx", mode: 0o600, flush: true });
    // Publish the completed file without replacing an identity created by another process.
    linkSync(temporary, path);
    return { ...identity, privateKey };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return readIdentity(path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function publicDevice({ tokenHash: _tokenHash, pairingKeyHash: _pairingKeyHash, ...device }: DeviceRecord): Device {
  return device;
}

export class PairingService {
  readonly serverPubKey: string;
  readonly fingerprint: string;
  private readonly privateKey: KeyObject;
  private readonly publicKeyRaw: string;

  constructor(private readonly database: EntraDatabase, dataDir: string) {
    const { serverPubKey, fingerprint, privateKey } = loadIdentity(dataDir);
    this.serverPubKey = serverPubKey;
    this.fingerprint = fingerprint;
    this.privateKey = privateKey;
    this.publicKeyRaw = createPublicKey(privateKey).export({ format: "jwk" }).x!;
  }

  signChallenge(nonce: string): { serverPubKey: string; publicKeyRaw: string; nonce: string; signature: string } {
    const signature = sign(null, Buffer.from(`entra-pair-v1:${nonce}`, "utf8"), this.privateKey).toString("base64url");
    return { serverPubKey: this.serverPubKey, publicKeyRaw: this.publicKeyRaw, nonce, signature };
  }

  createSession({
    tailnetEndpoint, tailscaleAuthKey, ttlSeconds = maxPairingTtlSeconds,
  }: CreatePairingSessionInput): { pairing: PairingPayload; sessionId: string } {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > maxPairingTtlSeconds) {
      throw new ServiceError(400, `Pairing TTL must be between 1 and ${maxPairingTtlSeconds} seconds`);
    }
    const sessionId = randomUUID();
    const pairCode = randomBytes(32).toString("base64url");
    const now = Date.now();
    const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();
    const pairing: PairingPayload = { version: 1, tailnetEndpoint, pairCode, serverPubKey: this.serverPubKey, expiresAt };
    if (tailscaleAuthKey !== undefined) pairing.tailscaleAuthKey = tailscaleAuthKey;
    if (Buffer.byteLength(JSON.stringify(pairing), "utf8") > maxPairingPayloadBytes) {
      throw new ServiceError(400, `Pairing payload exceeds ${maxPairingPayloadBytes} bytes`);
    }
    this.database.createPairingSession({
      id: sessionId, pairCodeHash: sha256(pairCode), createdAt: new Date(now).toISOString(), expiresAt,
    });
    return { pairing, sessionId };
  }

  redeemSession({
    pairCode, name, platform, tailnetNodeName, pairingKey, previousTokenHash,
  }: RedeemPairingSessionInput): { device: Device; deviceToken: string; serverPubKey: string } {
    if (!isPairCode(pairCode)) throw new InvalidPairingCodeError();
    if (pairingKey !== undefined && !isPairCode(pairingKey)) throw new ServiceError(400, "Invalid device pairing key");
    const pairCodeHash = sha256(pairCode);
    const pairingKeyHash = pairingKey === undefined ? undefined : sha256(pairingKey);
    const deviceToken = randomBytes(32).toString("base64url");
    const device = this.database.transaction(() => {
      const now = new Date().toISOString();
      const session = this.database.getPairingSessionByCodeHash(pairCodeHash);
      if (!session || session.consumedAt !== null || session.expiresAt <= now) throw new InvalidPairingCodeError();
      let previous = pairingKeyHash === undefined ? undefined : this.database.getDeviceByPairingKey(platform, pairingKeyHash);
      if (!previous && pairingKeyHash !== undefined && previousTokenHash && /^[0-9a-f]{64}$/u.test(previousTokenHash)) {
        const legacy = this.database.getDeviceByTokenHash(previousTokenHash);
        if (legacy?.platform === platform && legacy.pairingKeyHash === null) previous = legacy;
      }
      // Redeeming a new QR rotates the bearer token even when the device row is reused.
      const id = previous?.id ?? randomUUID();
      const record = this.database.upsertDevice({
        id, name, platform, tailnetNodeName: tailnetNodeName ?? previous?.tailnetNodeName,
        tokenHash: sha256(deviceToken), pairingKeyHash, revoked: false, createdAt: previous?.createdAt ?? now, lastSeenAt: now,
      });
      if (!this.database.consumePairingSession(pairCodeHash, id, now)) throw new InvalidPairingCodeError();
      return publicDevice(record);
    });
    return { device, deviceToken, serverPubKey: this.serverPubKey };
  }

  listDevices(): Device[] {
    return this.database.listDevices().map(publicDevice);
  }

  revokeDevice(id: string): Device {
    const device = this.database.revokeDevice(id);
    if (!device) throw new ServiceError(404, "Device was not found");
    return publicDevice(device);
  }

  verifyDeviceToken(token: string, allowed: (id: string) => boolean = () => true): Device | undefined {
    return this.database.transaction(() => {
      const device = this.database.getDeviceByTokenHash(sha256(token));
      if (!device || device.revoked || !allowed(device.id)) return;
      return publicDevice(this.database.upsertDevice({ ...device, lastSeenAt: new Date().toISOString() }));
    });
  }
}
