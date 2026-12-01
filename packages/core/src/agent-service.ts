import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { installedSkillIds } from "@entra/cognition";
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
  projectId?: string | null;
  memoryScopes?: Agent["memoryScopes"];
}

export type AgentWithSkills = Agent & { readonly skillIds: string[] };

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

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const workspaceProjectId = (path: string) => `workspace-${digest(realpathSync.native(path))}`;

function homeSegment(id: string): string {
  return /^[a-z0-9][a-z0-9-]{0,79}$/u.test(id) ? id : `~${digest(id)}`;
}

function withSkillIds(agent: Agent, skillIds: string[]): AgentWithSkills {
  // Agent callers can spread the stored fields into EntraDatabase.upsertAgent.
  return Object.defineProperty(agent, "skillIds", { value: skillIds }) as AgentWithSkills;
}

export class AgentService {
  private readonly registry: ProviderRegistry;
  private readonly simulatedProviders: boolean;
  private readonly trustedWorkspaces?: readonly string[];
  private readonly injectedSimulatedProvider?: AgentProvider;
  private readonly scopedProviders = new Map<string, AgentProvider>();
  private initialization?: Promise<void>;

  constructor(
    private readonly database: EntraDatabase,
    readonly files: LocalFileStore,
    options: AgentServiceOptions = {},
  ) {
    this.registry = options.registry ?? new ProviderRegistry();
    this.injectedSimulatedProvider = options.registry?.get("simulated");
    this.simulatedProviders = options.simulatedProviders ?? process.env.ENTRA_SIMULATED_PROVIDERS === "1";
    this.trustedWorkspaces = options.trustedWorkspaces?.map((path) => canonicalPath(resolve(path)));
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS cognition_native_homes (
        path TEXT PRIMARY KEY,
        access_key TEXT NOT NULL
      )
    `);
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

  listAgents(): AgentWithSkills[] {
    const skills = this.database.listSkills();
    return this.database.listAgents().map((agent) => withSkillIds(agent, installedSkillIds(agent, skills)));
  }

  getAgent(id: string): AgentWithSkills {
    const agent = this.database.getAgent(id);
    if (!agent) throw new ServiceError(404, `Agent ${id} was not found`);
    return withSkillIds(agent, installedSkillIds(agent, this.database.listSkills()));
  }

  getProvider(id: string): AgentProvider {
    const profile = this.database.getProvider(id);
    const provider = this.registry.get(id);
    if (!profile || !provider || profile.status !== "ready") {
      throw new ServiceError(503, `Provider ${id} is unavailable`);
    }
    return provider;
  }

  createAgent(input: CreateAgentInput): AgentWithSkills {
    return withSkillIds(this.insertAgent(randomUUID(), input), []);
  }

  selectProvider(agent: Agent, providerId: string): Agent {
    this.getProvider(providerId);
    this.database.markAgentProviderSelected(agent.id);
    return this.database.upsertAgent({ ...agent, providerId, modelName: null, updatedAt: new Date().toISOString() });
  }

  getAgentProvider(agent: Agent, projectId: string | null | undefined, accessKey: string) {
    const registered = this.getProvider(agent.providerId);
    const profile = this.database.getProvider(agent.providerId)!;
    const providerDirectory = homeSegment(profile.id);
    const projectScope = projectId ? (projectId === "default" ? `~${digest(projectId)}` : homeSegment(projectId)) : "default";
    const directory = `${providerDirectory}/${homeSegment(agent.id)}-${projectScope}`;
    const home = this.files.resolvePath("homes", directory);
    const binding = this.database.sqlite.prepare("SELECT access_key FROM cognition_native_homes WHERE path = ?").get(home);
    if (binding?.access_key !== accessKey && lstatSync(home, { throwIfNoEntry: false })) {
      if (this.database.sqlite.prepare("SELECT 1 FROM agent_sessions WHERE isolated_home_dir = ? AND status = 'active'").get(home)) {
        throw new ServiceError(409, "Another session is still using the previous memory scope");
      }
      const retired = this.files.ensureDirectory("homes", ".retired");
      renameSync(home, join(retired, randomUUID()));
      this.database.sqlite.prepare("UPDATE agent_sessions SET status = 'invalid' WHERE isolated_home_dir = ?").run(home);
      this.scopedProviders.delete(home);
    }
    this.files.ensureDirectory("homes", directory);
    if (binding?.access_key !== accessKey) {
      this.database.sqlite.prepare(`
        INSERT INTO cognition_native_homes (path, access_key) VALUES (?, ?)
        ON CONFLICT(path) DO UPDATE SET access_key = excluded.access_key
      `).run(home, accessKey);
    }

    if (profile.kind !== "simulated") this.copyAuth(profile.isolatedHomeDir, directory, profile.kind);
    // The in-process simulated driver may be injected for testing. Native drivers always use the scoped home.
    let provider = this.scopedProviders.get(home);
    if (!provider) {
      provider = profile.kind === "simulated" && registered instanceof SimulatedProviderDriver
        && this.injectedSimulatedProvider === registered
        ? registered : this.createDriver({ ...profile, isolatedHomeDir: home });
      if (!provider) throw new ServiceError(503, `Provider ${profile.id} cannot open an isolated session`);
      this.scopedProviders.set(home, provider);
    }
    return { provider, home };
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

  private insertAgent(id: string, input: CreateAgentInput, assignProject = true): Agent {
    if (!this.database.getProvider(input.providerId)) {
      throw new ServiceError(404, `Provider ${input.providerId} was not found`);
    }
    const name = input.name.trim();
    if (!name) throw new ServiceError(400, "Agent name is required");
    const projectId = input.projectId?.trim();
    if (input.projectId != null && !projectId) throw new ServiceError(400, "Project ID is required");
    const workspacePath = input.workspacePath === undefined
      ? this.files.ensureDirectory("worktrees", id)
      : this.validateWorkspace(input.workspacePath);
    const memoryScopes = input.memoryScopes ?? ["user.public", "project.shared", "agent.private"];
    const now = new Date().toISOString();
    return this.database.upsertAgent({
      id, name, providerId: input.providerId, role: input.role ?? "Assistant", description: input.description ?? "",
      workspacePath, memoryScopes,
      projectId: projectId ?? (assignProject && memoryScopes.includes("project.shared") ? workspaceProjectId(workspacePath) : null),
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
          this.insertAgent(starter.id, { ...starter, providerId }, false);
          continue;
        }
        const agent = this.database.getAgent(starter.id);
        const selected = this.database.hasSelectedAgentProvider(starter.id);
        if (!selected && agent && agent.providerId !== providerId
          && (agent.providerId === starter.providerId || agent.providerId === "simulated")) {
          this.database.upsertAgent({ ...agent, providerId, updatedAt: new Date().toISOString() });
        }
      }
      // Existing external workspaces gain membership for new conversations. Keep old conversation scopes intact.
      for (const agent of this.database.listAgents()) {
        if (agent.projectId || !agent.memoryScopes.includes("project.shared") ||
            agent.workspacePath === this.files.resolvePath("worktrees", agent.id)) continue;
        let workspacePath: string;
        try {
          workspacePath = this.validateWorkspace(agent.workspacePath);
        } catch (error) {
          if (error instanceof ServiceError) continue;
          throw error;
        }
        this.database.upsertAgent({
          ...agent, workspacePath, projectId: workspaceProjectId(workspacePath), updatedAt: new Date().toISOString(),
        });
      }
    });
  }

  private async initializeProfile(profile: ProviderProfile): Promise<ProviderProfile> {
    if (profile.kind === "acp-generic" && !this.registry.get(profile.id)) return { ...profile, status: "unavailable" };
    const directory = `${homeSegment(profile.id)}/.profile`;
    const isolatedHomeDir = await ensureIsolatedHome(this.files.ensureDirectory("homes", directory));
    const updatedAt = new Date().toISOString();
    if (profile.status === "disabled") return { ...profile, isolatedHomeDir };
    if (this.simulatedProviders && profile.kind !== "simulated") {
      return { ...profile, isolatedHomeDir, status: "unavailable", updatedAt };
    }
    const provider = this.registry.get(profile.id) ?? this.createDriver({ ...profile, isolatedHomeDir });
    try {
      if (!provider) return { ...profile, isolatedHomeDir, status: "unavailable", updatedAt };
      if (profile.kind !== "simulated" && isolatedHomeDir !== profile.isolatedHomeDir) {
        this.copyAuth(profile.isolatedHomeDir, directory, profile.kind);
      }
      const { authStatus, authMethods: _authMethods, ...capabilities } = await provider.initialize();
      if (!this.registry.get(provider.id)) this.registry.register(provider);
      return { ...profile, isolatedHomeDir, capabilities, status: authStatus ?? "ready", updatedAt };
    } catch {
      return { ...profile, isolatedHomeDir, status: "unavailable", updatedAt };
    }
  }

  private copyAuth(sourceHome: string, destination: string, kind: ProviderProfile["kind"]): void {
    const file = `${destination}/auth.json`;
    if (lstatSync(this.files.resolvePath("homes", file), { throwIfNoEntry: false })) return;
    const nativeDirectory = kind === "codex-app-server" ? ".codex" : ".grok";
    for (const directory of [sourceHome, join(sourceHome, nativeDirectory)]) {
      if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;
      let fd: number;
      try {
        fd = openSync(join(directory, "auth.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Provider auth.json must be a regular file");
        this.files.write("homes", file, readFileSync(fd));
        return;
      } finally {
        closeSync(fd);
      }
    }
  }

  private createDriver(profile: ProviderProfile): AgentProvider | undefined {
    const { id, command, args, isolatedHomeDir, isolationMode } = profile;
    const options = { id, command, args, isolatedHomeDir, isolationMode };
    switch (profile.kind) {
      case "codex-app-server": return new CodexAppServerDriver(options);
      case "grok-acp": {
        const preset = (args.length === 1 && args[0] === "acp")
          || (args.length === 2 && args[0] === "agent" && args[1] === "stdio");
        return new GrokAcpDriver({ ...options, args: preset ? undefined : args });
      }
      case "simulated": return new SimulatedProviderDriver({ id, isolatedHomeDir });
    }
  }
}
