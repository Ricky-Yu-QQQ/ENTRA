import {
  DeviceSchema, WorkspaceHostIdSchema, WorkspaceHostIdentitySchema, WorkspaceSelectionSchema,
} from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";
import { hostId, identityProof, workspaceEndpoint } from "./workspace-wire.js";

const endpoint = z.string().max(320).refine((value) => {
  try { return workspaceEndpoint(value) === value; } catch { return false; }
});
const valueSchema = z.discriminatedUnion("kind", [
  WorkspaceHostIdentitySchema.extend({
    kind: z.literal("host"), publicKey: identityProof.shape.serverPubKey, revoked: z.boolean(),
  }),
  z.object({ kind: z.literal("endpoint"), id: WorkspaceHostIdSchema, endpoint }),
  z.object({ kind: z.literal("name"), id: WorkspaceHostIdSchema, name: WorkspaceHostIdentitySchema.shape.name }),
  z.object({ kind: z.literal("selection"), selection: WorkspaceSelectionSchema }),
  z.object({
    kind: z.literal("device"),
    device: DeviceSchema.extend({
      id: z.string().uuid(), name: z.string().max(256), platform: z.literal("android"),
      tailnetNodeName: z.string().max(255).nullable().optional(),
      tokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
    }),
  }),
]).refine((value) => value.kind !== "host" || hostId(value.publicKey) === value.id);
export type MeshValue = z.infer<typeof valueSchema>;
type Kind = MeshValue["kind"];
type Value<K extends Kind> = Extract<MeshValue, { kind: K }>;
const record = z.object({
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  author: WorkspaceHostIdSchema,
  value: valueSchema,
}).strict();
type Record = z.infer<typeof record>;
export const workspaceReplicaState = z.object({
  workspaceId: WorkspaceHostIdSchema,
  records: z.array(record).max(4096),
}).strict();

function key(value: MeshValue): string {
  if (value.kind === "selection") return value.kind;
  return value.kind + ":" + (value.kind === "device" ? value.device.id : value.id);
}

export class WorkspaceReplica {
  id: string;
  private revision = 0;
  private readonly records = new Map<string, Record>();

  constructor(private readonly database: EntraDatabase, private readonly author: string, fallbackId: string) {
    const row = database.sqlite.prepare("SELECT id FROM workspace_mesh WHERE singleton = 1").get();
    this.id = row ? WorkspaceHostIdSchema.parse(row.id) : fallbackId;
    for (const row of database.sqlite.prepare("SELECT revision, author, value FROM workspace_mesh_records").all()) {
      const entry = record.parse({ ...row, value: JSON.parse(String(row.value)) });
      this.records.set(key(entry.value), entry);
      this.revision = Math.max(this.revision, entry.revision);
    }
  }

  get<K extends Kind>(kind: K, id?: string): Value<K> | undefined {
    return this.records.get(id === undefined ? kind : kind + ":" + id)?.value as Value<K> | undefined;
  }

  list<K extends Kind>(kind: K): Value<K>[] {
    return Array.from(this.records.values()).flatMap(({ value }) => value.kind === kind ? [value as Value<K>] : []);
  }

  snapshot() {
    return { workspaceId: this.id, records: Array.from(this.records.values()) };
  }

  reset(id: string): void {
    this.database.transaction(() => {
      this.database.sqlite.prepare("DELETE FROM workspace_mesh_records").run();
      this.database.sqlite.prepare("INSERT OR REPLACE INTO workspace_mesh (singleton, id) VALUES (1, ?)").run(id);
    });
    this.database.afterCommit(() => {
      this.records.clear();
      this.revision = 0;
      this.id = id;
    });
  }

  put(value: MeshValue, seed = false): boolean {
    const previous = this.records.get(key(value));
    if (seed && previous || previous && JSON.stringify(previous.value) === JSON.stringify(value)) return false;
    this.merge([{ revision: seed ? 0 : Math.max(Date.now(), this.revision + 1), author: this.author, value }]);
    return true;
  }

  merge(incoming: Record[]): MeshValue[] {
    const changes = new Map<string, Record>();
    for (const next of incoming) {
      const id = key(next.value);
      const previous = changes.get(id) ?? this.records.get(id);
      if (previous && (previous.revision > next.revision ||
        previous.revision === next.revision && previous.author >= next.author)) continue;
      changes.set(id, next);
    }
    if (!changes.size) return [];
    const write = this.database.sqlite.prepare(`
      INSERT OR REPLACE INTO workspace_mesh_records (key, revision, author, value) VALUES (?, ?, ?, ?)
    `);
    this.database.transaction(() => {
      for (const [id, { revision, author, value }] of changes) write.run(id, revision, author, JSON.stringify(value));
    });
    this.database.afterCommit(() => {
      for (const [id, next] of changes) {
        this.records.set(id, next);
        this.revision = Math.max(this.revision, next.revision);
      }
    });
    return Array.from(changes.values(), ({ value }) => value);
  }
}
