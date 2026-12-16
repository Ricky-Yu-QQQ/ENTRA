import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import type { PairingService } from "@entra/core";
import { z } from "zod";
import { hostId, identityProof, provesIdentity } from "./workspace-wire.js";

// A single-use signed reply key keeps credentials out of serialized workspace
// frames, including when the peer transport terminates at a local proxy.
const header = z.object({ key: z.string().regex(/^[\w-]{59}$/u), proof: identityProof });
const request = header.extend({ data: z.unknown() });
const response = header.extend({ box: z.string().regex(/^[\w-]+$/u) });

function ephemeral() {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const key = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  return { key, derive(remote: string, context: string) {
    const peer = createPublicKey({ key: Buffer.from(remote, "base64url"), format: "der", type: "spki" });
    if (peer.asymmetricKeyType !== "x25519") throw new Error("Wrong peer key");
    const secret = diffieHellman({ privateKey, publicKey: peer });
    return Buffer.from(hkdfSync("sha256", secret, "", context, 44));
  } };
}

function challenge(peer: string, key: string, data: unknown) {
  return "connector-request-v1:" + peer + ":" + key + ":" + createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

export function connectorRequest(identity: PairingService, peer: string, data: unknown) {
  const local = ephemeral();
  const context = challenge(peer, local.key, data);
  return {
    message: { key: local.key, data, proof: identityProof.parse(identity.signChallenge(context)) },
    open(raw: unknown): unknown {
      const { key, proof, box } = response.parse(raw);
      if (hostId(proof.serverPubKey) !== peer || !provesIdentity(proof, "connector-reply-v1:" + context + ":" + key)) {
        throw new Error("Invalid connector peer");
      }
      const material = local.derive(key, context);
      const bytes = Buffer.from(box, "base64url");
      const cipher = createDecipheriv("aes-256-gcm", material.subarray(0, 32), material.subarray(32));
      cipher.setAuthTag(bytes.subarray(0, 16));
      return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(16)), cipher.final()]).toString("utf8"));
    },
  };
}

export function connectorReply(identity: PairingService, peer: string, raw: unknown, exchange: (data: unknown) => unknown) {
  const { key, data, proof } = request.parse(raw);
  const context = challenge(identity.fingerprint, key, data);
  if (hostId(proof.serverPubKey) !== peer || !provesIdentity(proof, context)) throw new Error("Invalid connector requester");
  const local = ephemeral();
  const material = local.derive(key, context);
  const cipher = createCipheriv("aes-256-gcm", material.subarray(0, 32), material.subarray(32));
  const seal = (value: unknown) => {
    const encrypted = cipher.update(JSON.stringify(value));
    const end = cipher.final();
    return { key: local.key, proof: identityProof.parse(identity.signChallenge("connector-reply-v1:" + context + ":" + local.key)),
      box: Buffer.concat([cipher.getAuthTag(), encrypted, end]).toString("base64url") };
  };
  const result = exchange(data);
  return result instanceof Promise ? result.then(seal) : seal(result);
}
