import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { WorkspaceHosts } from "../workspace-hosts.js";
import type { DotBridge } from "./bridge.js";
import { config, mesh, type PersonalWorker } from "./personal-worker.js";

const request = z.object({ kind: z.literal("dot-config"), workspace: mesh.shape.workspace, known: mesh.shape.stamp.optional() }).strict();
const shared = config.extend({ mesh }).strict();

export function revision(hosts: WorkspaceHosts, previous?: PersonalWorker) {
  const { workspace, self } = hosts.connectorDirectory();
  const time = Math.max(Date.now(), Number(previous?.mesh?.stamp.slice(0, 16) ?? 0) + 1);
  return { workspace, agentId: previous?.mesh?.agentId ?? randomUUID(), authKey: previous?.mesh?.authKey ?? randomBytes(32).toString("base64url"),
    stamp: String(time).padStart(16, "0") + "-" + self };
}

// Pull secrets only inside connectorReply's signed and encrypted response. Requests,
// cached host directories and workspace snapshots contain no Worker credentials.
export function shareDot(hosts: WorkspaceHosts, current: () => PersonalWorker | undefined,
  apply: (value?: PersonalWorker) => void, bridge: () => DotBridge | undefined) {
  const pending = new Set<string>();
  return {
    exchange(peer: string, input: unknown) {
      if (!request.safeParse(input).success) return bridge()?.replica?.exchange(peer,input) ?? null;
      const { workspace, known } = request.parse(input);
      const value = current();
      if (workspace !== hosts.connectorDirectory().workspace || value?.mesh?.workspace !== workspace ||
          known && known >= value.mesh.stamp) return null;
      return value;
    },
    tick() {
      const { workspace, peers } = hosts.connectorDirectory();
      const local = current();
      if (local && !local.mesh) return; // Legacy single-host deployment.
      if (local?.mesh && local.mesh.workspace !== workspace) apply();
      bridge()?.syncReplicas();
      for (const { id, online } of peers) {
        if (!online || pending.has(id)) continue;
        pending.add(id);
        void hosts.connectorCall(id, { kind: "dot-config", workspace, known: current()?.mesh?.stamp })
          .then(raw => {
            if (!raw || hosts.connectorDirectory().workspace !== workspace) return;
            const incoming = shared.parse(raw);
            const here = current();
            if (incoming.mesh.workspace !== workspace || here && (!here.mesh || here.mesh.stamp >= incoming.mesh.stamp)) return;
            apply(incoming);
          }).catch(() => { /* Offline or older peer. Retry on the next workspace tick. */ })
          .finally(() => pending.delete(id));
      }
    },
  };
}
