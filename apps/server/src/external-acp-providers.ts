import { createHash } from "node:crypto";
import type { Agent, ProviderProfile } from "@entra/contracts";
import { dotProviderId, AgentService, ServiceError } from "@entra/core";
import { AcpDriver, ProviderRegistry, type AcpDriverOptions } from "@entra/providers";
import type { EntraDatabase, LocalFileStore } from "@entra/storage";
import { z } from "zod";

export type ExternalAcpProvider = Omit<AcpDriverOptions, "id" | "isolatedHomeDir"> & { id: string };

const providerSettings = z.array(z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  authMethodId: z.string().min(1).optional(),
  isolationMode: z.enum(["l1-home", "l2-sandbox", "l3-docker"]).optional(),
  providerEnv: z.record(z.string()).optional(),
  requestTimeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
  docker: z.object({
    image: z.string().min(1),
    dockerCommand: z.string().min(1).optional(),
    allowNetwork: z.boolean().optional(),
    network: z.string().optional(),
    pidsLimit: z.number().int().positive().optional(),
    memoryMb: z.number().int().min(6).optional(),
    cpus: z.number().positive().optional(),
  }).strict().optional(),
}).strict());

const unknownCapabilities = {
  nativeSystemPrompt: false, projectInstructions: false, supportsResume: false, supportsSteer: false,
  supportsMcp: false, supportsMediaInput: false, reportsCacheMetrics: false,
};

const builtInIds = new Set([dotProviderId, "grok-acp", "codex-app-server", "opencode-acp", "antigravity-acp", "simulated"]);
const digest = (values: readonly string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
// AgentService uses this segment for profile homes.
const homeSegment = (id: string) => /^[a-z0-9][a-z0-9-]{0,79}$/u.test(id)
  ? id : `~${createHash("sha256").update(id).digest("hex")}`;

export function readExternalAcpProviders(value = process.env.ENTRA_ACP_PROVIDERS): ExternalAcpProvider[] {
  return value ? providerSettings.parse(JSON.parse(value)) : [];
}

export function createAgentService(database: EntraDatabase, files: LocalFileStore, options: {
  simulatedProviders?: boolean;
  trustedWorkspaces?: readonly string[];
  acpProviders?: readonly ExternalAcpProvider[];
}): AgentService {
  const external = options.acpProviders ?? readExternalAcpProviders();
  const stored = new Map(database.listProviders().map((profile) => [profile.id, profile]));
  const profiles = new Map<string, ExternalAcpProvider>();
  for (const entry of external) {
    const existing = stored.get(entry.id);
    if (!entry.id.trim() || builtInIds.has(entry.id) || profiles.has(entry.id) || (existing && existing.kind !== "acp-generic")) {
      throw new Error(`Invalid or duplicate external ACP provider ID: ${entry.id}`);
    }
    profiles.set(entry.id, entry);
  }
  if (profiles.size === 0 && ![...stored.values()].some(({ kind }) => kind === "acp-generic")) {
    return new AgentService(database, files, options);
  }

  const registry = new ProviderRegistry();
  database.transaction(() => {
    for (const entry of profiles.values()) {
      const existing = stored.get(entry.id);
      const isolatedHomeDir = files.ensureDirectory("homes", `${homeSegment(entry.id)}/.profile`);
      const name = entry.name ?? existing?.name ?? entry.id;
      const isolationMode = entry.isolationMode ?? "l1-home";
      const profile: ProviderProfile = {
        id: entry.id, name, kind: "acp-generic", command: entry.command, args: [...(entry.args ?? [])],
        isolatedHomeDir, isolationMode, capabilities: existing?.capabilities ?? unknownCapabilities,
        status: existing?.status ?? "unavailable", updatedAt: new Date().toISOString(),
      };
      database.upsertProvider(profile);
      registry.register(new AcpDriver({ ...entry, name, isolationMode, isolatedHomeDir }));
    }
    for (const profile of stored.values()) {
      if (profile.kind !== "acp-generic" || profiles.has(profile.id)) continue;
      if (profile.status !== "unavailable") {
        database.upsertProvider({ ...profile, status: "unavailable", updatedAt: new Date().toISOString() });
      }
    }
  });

  return new class extends AgentService {
    private readonly scoped = new Map<string, AcpDriver>();

    override getAgentProvider(...[agent, projectId, accessKey]: Parameters<AgentService["getAgentProvider"]>) {
      const provider = profiles.get(agent.providerId);
      if (!provider) return super.getAgentProvider(agent, projectId, accessKey);
      this.getProvider(agent.providerId);
      return this.getExternalProvider(agent, projectId, accessKey, provider);
    }

    private getExternalProvider(agent: Agent, projectId: string | null | undefined, accessKey: string, config: ExternalAcpProvider) {
      const scope = digest([agent.id, projectId ?? "", accessKey]);
      const home = files.ensureDirectory("homes", `${homeSegment(config.id)}/${scope}`);
      let provider = this.scoped.get(home);
      if (!provider) {
        if (!config.command.trim()) throw new ServiceError(503, `Provider ${config.id} has no executable`);
        provider = new AcpDriver({ ...config, isolatedHomeDir: home });
        this.scoped.set(home, provider);
      }
      return { provider, home };
    }
  }(database, files, { ...options, registry });
}
