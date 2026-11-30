import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Agent, ProviderCapabilities, ProviderProfile } from "@entra/contracts";
import {
  CodexAppServerDriver, GrokAcpDriver, ProviderRegistry, SimulatedProviderDriver, ensureIsolatedHome,
  type AgentProvider,
} from "@entra/providers";
import type { EntraDatabase, LocalFileStore } from "@entra/storage";
import { ServiceError } from "./service-error.js";

export interface AgentServiceOptions {
  simulatedProviders?: boolean;
  registry?: ProviderRegistry;
  trustedWorkspaces?: readonly string[];
}

export interface CreateAgentInput {
  name: string;
  providerId: string;
  role?: string;
  description?: string;
  workspacePath?: string;
}

const DEFAULT_PROVIDERS = [
  { id: "codex-app-server", name: "Codex App Server", kind: "codex-app-server", command: "codex", args: ["app-server"] },
  { id: "grok-acp", name: "Grok ACP", kind: "grok-acp", command: "grok", args: ["agent", "stdio"] },
  { id: "simulated", name: "Simulated", kind: "simulated", command: "", args: [] },
] satisfies Pick<ProviderProfile, "id" | "name" | "kind" | "command" | "args">[];

const UNKNOWN_CAPABILITIES: ProviderCapabilities = {
  nativeSystemPrompt: false, projectInstructions: false, supportsResume: false, supportsSteer: false,
  supportsMcp: false, supportsMediaInput: false, reportsCacheMetrics: false,
};

const STARTER_AGENTS = [
  { id: "codex-engineer", name: "Codex Engineer", role: "Engineer", providerId: "codex-app-server" },
  { id: "grok-builder", name: "Grok Builder", role: "Builder", providerId: "grok-acp" },
];

const forbiddenWorkspaces = [
  ...[".ssh", ".aws", ".codex", ".grok"].map((name) => join(homedir(), name)),
  "/etc", "/System", "/usr", "/bin",
];

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(canonicalPath(parent), relative(parent, path));
  }
}

export function containsPath(root: string, path: string): boolean {
  const child = relative(root, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`));
}

export class AgentService {
  private readonly registry: ProviderRegistry;
  private readonly simulatedProviders: boolean;
  private readonly trustedWorkspaces?: readonly string[];
  private initialization?: Promise<void>;

  constructor(
    private readonly database: EntraDatabase,
    readonly files: LocalFileStore,
    options: AgentServiceOptions = {},
  ) {
    this.registry = options.registry ?? new ProviderRegistry();
    this.simulatedProviders = options.simulatedProviders ?? process.env.ENTRA_SIMULATED_PROVIDERS === "1";
    this.trustedWorkspaces = options.trustedWorkspaces?.map((path) => canonicalPath(resolve(path)));
  }

  initialize(): Promise<void> {
    return this.initialization ??= this.initializeProfiles().catch((error: unknown) => {
      this.initialization = undefined;
      throw error;
    });
  }

  listProviders(): ProviderProfile[] {
    return this.database.listProviders();
  }

  listAgents(): Agent[] {
    return this.database.listAgents();
  }

  getAgent(id: string): Agent {
    const agent = this.database.getAgent(id);
    if (!agent) throw new ServiceError(404, `Agent ${id} was not found`);
    return agent;
  }

  getProvider(id: string): AgentProvider {
    const profile = this.database.getProvider(id);
    const provider = this.registry.get(id);
    if (!profile || !provider || profile.status !== "ready") {
      throw new ServiceError(503, `Provider ${id} is unavailable`);
    }
    return provider;
  }

  createAgent(input: CreateAgentInput): Agent {
    return this.insertAgent(randomUUID(), input);
  }

  getWorkspacePath(agent: Agent, path = agent.workspacePath): string {
    const managed = this.files.resolvePath("worktrees", agent.id);
    if (path === managed && agent.workspacePath === managed) {
      if (!statSync(managed, { throwIfNoEntry: false })?.isDirectory()) {
        throw new ServiceError(400, "The managed workspace is missing");
      }
      return managed;
    }
    return this.validateWorkspace(path);
  }

  validateWorkspace(path: string): string {
    try {
      const raw = path.startsWith(`~${sep}`) ? `${homedir()}${path.slice(1)}` : path;
      const absolute = resolve(raw);
      const canonical = realpathSync.native(raw);
      const protectedPaths = [
        this.files.dataDir, ...forbiddenWorkspaces, ...this.database.listProviders().map(({ isolatedHomeDir }) => isolatedHomeDir),
      ].flatMap((protectedPath) => {
        const lexical = resolve(protectedPath);
        return [lexical, canonicalPath(lexical)];
      });
      if ([absolute, canonical].some((workspace) => protectedPaths.some((protectedPath) =>
        containsPath(workspace, protectedPath) || containsPath(protectedPath, workspace),
      ))) {
        throw new ServiceError(400, "Workspace path overlaps a protected directory");
      }
      if (this.trustedWorkspaces && !this.trustedWorkspaces.some((root) => containsPath(root, canonical))) {
        throw new ServiceError(400, "Workspace path is outside the trusted workspaces");
      }
      if (statSync(canonical).isDirectory()) return canonical;
    } catch (error) {
      if (error instanceof ServiceError) throw error;
    }
    throw new ServiceError(400, "Workspace path must be an accessible directory");
  }

  private insertAgent(id: string, input: CreateAgentInput): Agent {
    if (!this.database.getProvider(input.providerId)) {
      throw new ServiceError(404, `Provider ${input.providerId} was not found`);
    }
    const name = input.name.trim();
    if (!name) throw new ServiceError(400, "Agent name is required");
    const now = new Date().toISOString();
    return this.database.upsertAgent({
      id, name, providerId: input.providerId, role: input.role ?? "Assistant", description: input.description ?? "",
      workspacePath: input.workspacePath === undefined
        ? this.files.ensureDirectory("worktrees", id)
        : this.validateWorkspace(input.workspacePath),
      memoryScopes: ["user.public", "project.shared", "agent.private"],
      skillScopes: ["user.global", "project.shared", "agent.private"],
      toolPermissions: [], status: "idle", createdAt: now, updatedAt: now,
    });
  }

  private async initializeProfiles(): Promise<void> {
    const profiles = new Map(this.database.listProviders().map((profile) => [profile.id, profile]));
    for (const preset of DEFAULT_PROVIDERS) {
      const existing = profiles.get(preset.id);
      if (existing) {
        if (existing.kind === "grok-acp" && existing.args.length === 1 && existing.args[0] === "acp") {
          profiles.set(existing.id, { ...existing, args: preset.args });
        }
        continue;
      }
      profiles.set(preset.id, {
        ...preset,
        isolatedHomeDir: this.files.ensureDirectory("homes", preset.id),
        isolationMode: preset.kind === "simulated" ? "l1-home" : "l2-sandbox",
        capabilities: UNKNOWN_CAPABILITIES, status: "unavailable", updatedAt: new Date().toISOString(),
      });
    }

    const initialized = await Promise.all([...profiles.values()].map((profile) => this.initializeProfile(profile)));
    this.database.transaction(() => {
      for (const profile of initialized) this.database.upsertProvider(profile);
      const seedAgents = this.database.listAgents().length === 0;
      for (const starter of STARTER_AGENTS) {
        const providerId = this.database.getProvider(starter.providerId)?.status === "ready"
          ? starter.providerId : "simulated";
        if (seedAgents) {
          this.insertAgent(starter.id, { ...starter, providerId });
          continue;
        }
        const agent = this.database.getAgent(starter.id);
        if (agent && agent.providerId !== providerId
          && (agent.providerId === starter.providerId || agent.providerId === "simulated")) {
          this.database.upsertAgent({ ...agent, providerId, updatedAt: new Date().toISOString() });
        }
      }
    });
  }

  private async initializeProfile(profile: ProviderProfile): Promise<ProviderProfile> {
    const isolatedHomeDir = await ensureIsolatedHome(profile.isolatedHomeDir);
    const updatedAt = new Date().toISOString();
    if (profile.status === "disabled") return { ...profile, isolatedHomeDir };
    if (this.simulatedProviders && profile.kind !== "simulated") {
      return { ...profile, isolatedHomeDir, status: "unavailable", updatedAt };
    }
    const provider = this.registry.get(profile.id) ?? this.createDriver({ ...profile, isolatedHomeDir });
    try {
      if (!provider) return { ...profile, isolatedHomeDir, status: "unavailable", updatedAt };
      const { authStatus, authMethods: _authMethods, ...capabilities } = await provider.initialize();
      if (!this.registry.get(provider.id)) this.registry.register(provider);
      return { ...profile, isolatedHomeDir, capabilities, status: authStatus ?? "ready", updatedAt };
    } catch {
      return { ...profile, isolatedHomeDir, status: "unavailable", updatedAt };
    }
  }

  private createDriver(profile: ProviderProfile): AgentProvider | undefined {
    const { id, command, args, isolatedHomeDir, isolationMode } = profile;
    const options = { id, command, args, isolatedHomeDir, isolationMode };
    switch (profile.kind) {
      case "codex-app-server": return new CodexAppServerDriver(options);
      case "grok-acp": return new GrokAcpDriver(options);
      case "simulated": return new SimulatedProviderDriver({ id, isolatedHomeDir });
    }
  }
}
