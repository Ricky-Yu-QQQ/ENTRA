import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { installedSkillIds } from "@entra/cognition";
import type { Agent, ProviderCapabilities, ProviderProfile, RunnerLogin, RunnerQuota, RuntimeModel } from "@entra/contracts";
import {
  AcpDriver, AntigravityAcpDriver, CodexAppServerDriver, GrokAcpDriver, ProviderRegistry, SimulatedProviderDriver,
  ensureIsolatedHome, hostRunnerHome, isExecutable, resolveRunnerExecutable, protectedHostPaths, RunnerStartupError,
  type AgentProvider, type AntigravityLogin, type DeviceLogin, type StdioProviderOptions,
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
  modelName?: Agent["modelName"];
  workspaceRuntime?: Agent["workspaceRuntime"];
  memoryRuntime?: Agent["memoryRuntime"];
  avatarId?: Agent["avatarId"];
  avatarDesign?: Agent["avatarDesign"];
  reasoningEffort?: Agent["reasoningEffort"];
  role?: string;
  workspacePath?: string;
  projectId?: string | null;
  memoryScopes?: Agent["memoryScopes"];
}

export type AgentWithSkills = Agent & { readonly skillIds: string[] };

interface RunnerLoginAttempt {
  start: Promise<DeviceLogin | AntigravityLogin>;
  submit?: (code: string) => void;
  state: RunnerLogin;
  done: Promise<void>;
}

const DEFAULT_PROVIDERS = [
  { id: "codex-app-server", name: "Codex App Server", kind: "codex-app-server", command: "codex", args: ["app-server"] },
  { id: "grok-acp", name: "Grok ACP", kind: "grok-acp", command: "grok", args: ["agent", "stdio"] },
  { id: "opencode-acp", name: "OpenCode", kind: "opencode-acp", command: "opencode", args: ["acp"] },
  { ...AntigravityAcpDriver.defaults, kind: "antigravity-acp" },
  { id: "simulated", name: "Simulated", kind: "simulated", command: "", args: [] },
] satisfies Pick<ProviderProfile, "id" | "name" | "kind" | "command" | "args">[];

const UNKNOWN_CAPABILITIES: ProviderCapabilities = {
  nativeSystemPrompt: false, projectInstructions: false, supportsResume: false, supportsSteer: false,
  supportsMcp: false, supportsMediaInput: false, reportsCacheMetrics: false,
};

const LEGACY_STARTER_AGENTS = [
  { id: "codex-engineer", name: "Codex Engineer", role: "Engineer", providerId: "codex-app-server" },
  { id: "grok-builder", name: "Grok Builder", role: "Builder", providerId: "grok-acp" },
];

const defaultMemoryScopes: Agent["memoryScopes"] = ["user.public", "project.shared", "agent.private"];
const defaultSkillScopes: Agent["skillScopes"] = ["user.global", "project.shared", "agent.private"];

const forbiddenWorkspaces = ["/etc", "/System", "/usr", "/bin"];
const maxRunnerAuthBytes = 1024 * 1024;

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

function runnerDirectory({ id, isolationMode }: Pick<ProviderProfile, "id" | "isolationMode">): string {
  const segment = homeSegment(id);
  return isolationMode === "host" ? `.host/${segment}` : segment;
}

function withSkillIds(agent: Agent, skillIds: string[]): AgentWithSkills {
  // Agent callers can spread the stored fields into EntraDatabase.upsertAgent.
  return Object.defineProperty(agent, "skillIds", { value: skillIds }) as AgentWithSkills;
}

// Reserved storage identity for the required agents.provider_id foreign key. Never register a driver.
export const dotProviderId = "external-dot-mcp";

export class AgentService {
  private readonly registry: ProviderRegistry;
  private readonly simulatedProviders: boolean;
  private readonly trustedWorkspaces?: readonly string[];
  private readonly injectedSimulatedProvider?: AgentProvider;
  private readonly scopedProviders = new Map<string, AgentProvider>();
  private readonly runnerLogins = new Map<string, RunnerLoginAttempt>();
  private readonly runnerChecks = new Map<string, Promise<ProviderProfile>>();
  private readonly configuringRunners = new Set<string>();
  private readonly quotaReads = new Map<AgentProvider, Promise<RunnerQuota>>();
  private readonly modelCatalogs = new Map<string, { version: string; expires: number; result: Promise<RuntimeModel[]> }>();
  private initialization?: Promise<void>;
  private readonly startupStop = new AbortController();
  private readonly startupChecks = new Map<string, Promise<ProviderProfile>>();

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

  async stopStartupChecks(): Promise<void> {
    this.startupStop.abort();
    await Promise.allSettled(this.startupChecks.values());
  }

  initialize(onSettled?: (profile: ProviderProfile) => void): Promise<void> {
    return this.initialization ??= this.initializeProfiles(onSettled).catch((error: unknown) => {
      this.initialization = undefined;
      throw error;
    });
  }

  listProviders(): ProviderProfile[] {
    return this.database.listProviders().filter(profile => profile.id !== dotProviderId && (this.simulatedProviders || profile.kind !== "simulated"))
      .map(profile => this.startupChecks.has(profile.id) ? { ...profile, startupPending: true } : profile);
  }

  listRunnerAuthImports(): string[] {
    if (this.simulatedProviders) return [];
    return this.listProviders().filter((profile) =>
      profile.isolationMode !== "host" &&
        (profile.status === "auth_required" || profile.status === "ready") && this.localAuthFile(profile.kind),
    ).map(({ id }) => id);
  }

  async importRunnerAuth(id: string): Promise<ProviderProfile> {
    while (this.runnerChecks.has(id)) await this.runnerChecks.get(id)?.catch(() => undefined);
    const profile = this.nativeRunner(id);
    if (profile.isolationMode === "host") {
      throw new ServiceError(409, "This runner uses the host CLI sign-in. Check the runtime to refresh its status.");
    }
    const login = this.runnerLogins.get(id);
    const running = this.database.sqlite.prepare(`
      SELECT 1 FROM task_runs JOIN conversations ON conversations.active_run_id = task_runs.id
      WHERE task_runs.provider_id = ? LIMIT 1
    `).get(id);
    if (this.simulatedProviders || !["auth_required", "ready"].includes(profile.status) || running ||
      (login && loginInProgress(login.state))) {
      throw new ServiceError(409, "The runner is unavailable for import or a sign-in is in progress");
    }
    const source = this.localAuthFile(profile.kind);
    if (!source) throw new ServiceError(404, "No supported local CLI authorization was found");
    const operation = this.verifyRunnerAuth(profile, source);
    this.runnerChecks.set(id, operation);
    try {
      return await operation;
    } finally {
      this.runnerChecks.delete(id);
    }
  }

  runnerLogin(id: string): RunnerLogin {
    const profile = this.nativeRunner(id);
    return this.runnerLogins.get(id)?.state ?? { status: profile.status === "ready" ? "ready" : "idle" };
  }

  async startRunnerLogin(id: string): Promise<RunnerLogin> {
    while (this.runnerChecks.has(id)) await this.runnerChecks.get(id)?.catch(() => undefined);
    let profile = this.nativeRunner(id);
    const pending = this.runnerLogins.get(id);
    if (profile.isolationMode === "host" && profile.status === "auth_required"
      && !(pending && loginInProgress(pending.state))) {
      // Another app or terminal may have signed the host CLI in since the last check.
      profile = await this.checkRunner(id);
    }
    const current = this.runnerLogins.get(id);
    if (current && loginInProgress(current.state)) {
      await current.start.catch(() => undefined);
      return current.state;
    }
    if (profile.status === "ready") return { status: "ready" };
    const driver = this.registry.get(id);
    if (profile.status !== "auth_required"
      || !(driver instanceof CodexAppServerDriver || driver instanceof GrokAcpDriver || driver instanceof AntigravityAcpDriver)) {
      throw new ServiceError(409, "Check that the runner is installed and available before signing in");
    }
    const start = driver instanceof AntigravityAcpDriver ? driver.startLogin() : driver.startDeviceLogin();
    const attempt: RunnerLoginAttempt = {
      start,
      state: { status: "starting" },
      done: start.then(async (login) => {
        if ("submit" in login) {
          attempt.submit = login.submit;
          attempt.state = { status: "authorization", verificationUrl: login.verificationUrl, attemptId: randomUUID() };
        } else {
          attempt.state = { status: "pending", verificationUrl: login.verificationUrl, userCode: login.userCode };
        }
        attempt.state = await login.completion
          && this.database.upsertProvider(await this.initializeProfile(profile)).status === "ready"
          ? { status: "ready" } : { status: "failed" };
      }).catch(() => { attempt.state = { status: "failed" }; }),
    };
    this.runnerLogins.set(id, attempt);
    await start.catch(() => undefined);
    return attempt.state;
  }

  submitRunnerLogin(id: string, attemptId: string, code: string): RunnerLogin {
    const attempt = this.runnerLogins.get(id);
    if (!attempt?.submit || attempt.state.status !== "authorization" || attempt.state.attemptId !== attemptId) {
      throw new ServiceError(409, "This sign-in request is no longer active.");
    }
    attempt.state = { status: "starting" };
    attempt.submit(code);
    return attempt.state;
  }

  async cancelRunnerLogin(id: string): Promise<RunnerLogin> {
    this.nativeRunner(id);
    const attempt = this.runnerLogins.get(id);
    if (attempt) {
      await attempt.start.then((login) => login.cancel(), () => undefined);
      await attempt.done;
      if (this.runnerLogins.get(id) === attempt) this.runnerLogins.delete(id);
    }
    return this.runnerLogin(id);
  }

  async stopRunnerLogins(): Promise<void> {
    await Promise.all([...this.runnerLogins.keys()].map((id) => this.cancelRunnerLogin(id)));
  }

  checkRunner(id: string): Promise<ProviderProfile> {
    const profile = this.nativeRunner(id);
    const current = this.runnerLogins.get(id);
    if (current && loginInProgress(current.state)) return Promise.resolve(profile);
    const checking = this.runnerChecks.get(id);
    if (checking) return checking;
    const probe = this.initializeProfile(profile).then((updated) => {
      this.runnerLogins.delete(id);
      return this.database.upsertProvider(updated);
    }).finally(() => this.runnerChecks.delete(id));
    this.runnerChecks.set(id, probe);
    return probe;
  }

  async configureRunnerExecutable(id: string, command: string | null,
    installation?: { version: string; previousCommand: string }): Promise<ProviderProfile> {
    const preset = DEFAULT_PROVIDERS.find((runner) => runner.id === id && runner.kind !== "simulated");
    if (!preset) throw new ServiceError(404, "Native runner not found");
    while (this.runnerChecks.has(id)) await this.runnerChecks.get(id)?.catch(() => undefined);
    const profile = this.nativeRunner(id);
    const login = this.runnerLogins.get(id);
    const running = this.database.sqlite.prepare(`
      SELECT 1 FROM task_runs JOIN conversations ON conversations.active_run_id = task_runs.id
      WHERE task_runs.provider_id = ? LIMIT 1
    `).get(id);
    if (this.simulatedProviders || profile.status === "disabled" || running || (login && loginInProgress(login.state))) {
      throw new ServiceError(409, "The runner cannot be configured while disabled, running, or signing in");
    }
    if (installation && profile.command !== installation.previousCommand) {
      throw new ServiceError(409, "The runner configuration changed during the download. Retry to apply the update.");
    }
    if (command !== null && (!isAbsolute(command) || !isExecutable(command))) {
      throw new ServiceError(422, "Choose an executable file by its absolute path on the ENTRA daemon host");
    }
    this.configuringRunners.add(id);
    const operation = this.changeRunnerExecutable(profile, command ?? preset.command, installation?.version).finally(() => {
      this.configuringRunners.delete(id);
      this.runnerChecks.delete(id);
    });
    this.runnerChecks.set(id, operation);
    return operation;
  }

  private async changeRunnerExecutable(profile: ProviderProfile, command: string, installedVersion?: string): Promise<ProviderProfile> {
    const candidate = { ...profile, command, version: installedVersion ?? null };
    const driver = this.createDriver(candidate)!;
    const updated = await this.initializeProfile(candidate, driver);
    if (installedVersion !== undefined && updated.status === "unavailable") {
      await driver.close().catch(() => undefined);
      throw new ServiceError(502, "The downloaded runner failed its startup check. The existing configuration was kept.");
    }
    const scoped = [...this.scopedProviders].filter(([, provider]) => provider.id === profile.id);
    const previous = this.registry.get(profile.id);
    await Promise.all([previous?.close(), ...scoped.map(([, provider]) => provider.close())]);
    const saved = this.database.upsertProvider(updated);
    for (const [home] of scoped) this.scopedProviders.delete(home);
    this.registry.unregister(profile.id);
    if (saved.status === "ready" || saved.status === "auth_required") this.registry.register(driver);
    else await driver.close().catch(() => undefined);
    this.runnerLogins.delete(profile.id);
    this.modelCatalogs.delete(profile.id);
    return saved;
  }

  private nativeRunner(id: string): ProviderProfile {
    const profile = this.database.getProvider(id);
    if (!profile || !DEFAULT_PROVIDERS.some((preset) => preset.kind !== "simulated" && preset.kind === profile.kind)) {
      throw new ServiceError(404, "Native runner not found");
    }
    return profile;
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
    if (id === dotProviderId) throw new ServiceError(409, "External Bots have no local runtime");
    if (this.configuringRunners.has(id)) throw new ServiceError(409, "The runner is being configured");
    const profile = this.database.getProvider(id);
    const provider = this.registry.get(id);
    if (!profile || !provider || profile.status !== "ready") {
      throw new ServiceError(503, `Provider ${id} is unavailable`);
    }
    return provider;
  }

  async readRunnerQuota(id: string): Promise<RunnerQuota> {
    const profile = this.nativeRunner(id);
    if (profile.status !== "ready") {
      return { status: profile.status === "auth_required" ? "auth_required" : "unavailable", windows: [] };
    }
    const provider = this.getProvider(id);
    if (!provider.readQuota) return { status: "unsupported", windows: [] };
    const pending = this.quotaReads.get(provider);
    if (pending) return pending;
    const result = provider.readQuota().catch((): RunnerQuota => ({ status: "failed", windows: [] }))
      .finally(() => this.quotaReads.delete(provider));
    this.quotaReads.set(provider, result);
    return result;
  }

  async listProviderModels(id: string): Promise<RuntimeModel[]> {
    const profile = this.database.getProvider(id);
    if (!profile) throw new ServiceError(404, `Provider ${id} was not found`);
    const provider = this.getProvider(id);
    if (!provider.listModels) return [];
    const existing = this.modelCatalogs.get(id);
    if (existing?.version === profile.updatedAt && existing.expires > Date.now()) return existing.result;
    const result = provider.listModels().catch(() => {
      if (this.modelCatalogs.get(id)?.result === result) this.modelCatalogs.delete(id);
      throw new ServiceError(502, "Could not load models for this runtime");
    });
    this.modelCatalogs.set(id, { version: profile.updatedAt, expires: Date.now() + 60_000, result });
    return result;
  }

  createDotAgent(cloudId?: string) {
    if (cloudId && this.database.getAgent(cloudId)) throw new ServiceError(409, "Cloud Bot ID in use");
    if (!this.database.getProvider(dotProviderId)) {
      this.database.upsertProvider({ id: dotProviderId, name: "Dot MCP", kind: "simulated", command: "", args: [],
        isolatedHomeDir: "", isolationMode: "l1-home", capabilities: UNKNOWN_CAPABILITIES, status: "disabled",
        updatedAt: new Date().toISOString() });
    }
    const agent = this.insertAgent({ name: "OpenAI Dot", providerId: dotProviderId, role: "External Bot", memoryScopes: [] }, cloudId);
    return this.database.upsertAgent({ ...agent, skillScopes: [] });
  }

  createAgent(input: CreateAgentInput): AgentWithSkills {
    if (input.providerId === dotProviderId) throw new ServiceError(409, "Dot is managed by its MCP connection");
    return this.insertAgent(input);
  }

  private insertAgent(input: CreateAgentInput, cloudId?: string): AgentWithSkills {
    if (!this.database.getProvider(input.providerId)) {
      throw new ServiceError(404, `Provider ${input.providerId} was not found`);
    }
    const name = input.name.trim();
    if (!name) throw new ServiceError(400, "Agent name is required");
    const projectId = input.projectId?.trim();
    if (input.projectId != null && !projectId) throw new ServiceError(400, "Project ID is required");
    const id = cloudId ?? randomUUID();
    const workspacePath = input.workspacePath === undefined
      ? this.files.ensureDirectory("worktrees", id)
      : this.validateWorkspace(input.workspacePath);
    const memoryScopes = input.memoryScopes ?? defaultMemoryScopes;
    const now = new Date().toISOString();
    return withSkillIds(this.database.upsertAgent({
      id, name, providerId: input.providerId, role: input.role ?? "Assistant", description: "",
      workspaceRuntime: input.workspaceRuntime, memoryRuntime: input.memoryRuntime ?? null,
      modelName: input.modelName ?? null, avatarId: input.avatarId ?? null,
      avatarDesign: input.avatarDesign ?? null, reasoningEffort: input.reasoningEffort ?? null,
      workspacePath, memoryScopes,
      projectId: projectId ?? (memoryScopes.includes("project.shared") ? workspaceProjectId(workspacePath) : null),
      skillScopes: defaultSkillScopes,
      toolPermissions: [], status: "idle", createdAt: now, updatedAt: now,
    }), []);
  }

  updateAgentProfile(id: string, changes: Partial<Pick<Agent, "name" | "avatarId" | "avatarDesign">>): AgentWithSkills {
    return this.database.transaction(() => {
      const { skillIds, ...agent } = this.getAgent(id);
      return withSkillIds(this.database.upsertAgent({
        ...agent, ...changes, updatedAt: new Date().toISOString(),
      }), skillIds);
    });
  }

  setMemoryRuntime(id: string, memoryRuntime: Agent["memoryRuntime"]) {
    const { skillIds, ...agent } = this.getAgent(id);
    if (agent.providerId === dotProviderId) throw new ServiceError(409,"Dot manages its own memory");
    return withSkillIds(this.database.upsertAgent({...agent,memoryRuntime,updatedAt:new Date().toISOString()}),skillIds);
  }

  setWorkspaceRuntime(id: string, runtime: NonNullable<Agent["workspaceRuntime"]>): AgentWithSkills {
    const { skillIds, ...agent } = this.getAgent(id);
    if (agent.providerId === "external-dot-mcp") throw new ServiceError(409, "External Bots cannot switch runtimes");
    this.getProvider(runtime.providerId);
    return withSkillIds(this.database.upsertAgent({
      ...agent, workspaceRuntime: runtime, updatedAt: new Date().toISOString(),
    }), skillIds);
  }

  selectProvider(agent: Agent, providerId: string, model?: Pick<Agent, "modelName" | "reasoningEffort">): Agent {
    if (agent.providerId === dotProviderId) throw new ServiceError(409, "External Bots cannot switch runtimes");
    this.getProvider(providerId);
    this.database.markAgentProviderSelected(agent.id);
    return this.database.upsertAgent({ ...agent, providerId, modelName: model?.modelName ?? null,
      reasoningEffort: model?.reasoningEffort ?? null, updatedAt: new Date().toISOString() });
  }

  getAgentProvider(agent: Agent, projectId: string | null | undefined, accessKey: string) {
    const registered = this.getProvider(agent.providerId);
    const profile = this.database.getProvider(agent.providerId)!;
    const projectScope = projectId ? (projectId === "default" ? `~${digest(projectId)}` : homeSegment(projectId)) : "default";
    // Resume and fork compare this directory. The host CLI has a separate native session store.
    const directory = `${runnerDirectory(profile)}/${homeSegment(agent.id)}-${projectScope}`;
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

    if (profile.isolationMode !== "host") this.copySessionAuth(profile.isolatedHomeDir, directory, profile.kind);
    // The in-process simulated driver may be injected for testing. Native drivers always get a scoped directory.
    let provider = this.scopedProviders.get(home);
    if (!provider) {
      provider = profile.kind === "simulated" && registered instanceof SimulatedProviderDriver
        && this.injectedSimulatedProvider === registered
        ? registered : this.createDriver({ ...profile, isolatedHomeDir: home });
      if (!provider) throw new ServiceError(503, `Provider ${profile.id} cannot open a session`);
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
        this.files.dataDir, ...forbiddenWorkspaces, ...protectedHostPaths(homedir()),
        ...this.database.listProviders().map(({ isolatedHomeDir }) => isolatedHomeDir),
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

  private async initializeProfiles(onSettled?: (profile: ProviderProfile) => void): Promise<void> {
    const profiles = new Map(this.database.listProviders().filter(p => p.id !== dotProviderId).map((profile) => [profile.id, profile.isolationMode === "l2-sandbox" && credentialPath(profile.kind)
      ? { ...profile, isolationMode: "host" as const } : profile]));
    const previousRoots = new Set<string>();
    if (process.env.ENTRA_PORTABLE === "1") {
      // Only relocate ENTRA-owned paths. User-selected CLIs and external projects stay absolute.
      for (const profile of profiles.values()) {
        if (!DEFAULT_PROVIDERS.some(({ id }) => id === profile.id)) continue;
        const suffix = join("homes", runnerDirectory(profile), ".profile");
        if (!profile.isolatedHomeDir.endsWith(sep + suffix)) continue;
        const root = profile.isolatedHomeDir.slice(0, -suffix.length - 1);
        if (!isAbsolute(root) || root === this.files.dataDir) continue;
        previousRoots.add(root);
        const managed = join(root, "homes", ".runtimes", profile.id);
        const file = relative(managed, profile.command).split(sep).join("/");
        if (/^\d+\.\d+\.\d+-[a-f0-9]{16}\/bin\/[a-z]+\.exe$/u.test(file)) {
          profile.command = this.files.resolvePath("homes", `.runtimes/${profile.id}/${file}`);
        }
      }
    }
    for (const preset of DEFAULT_PROVIDERS) {
      if (profiles.has(preset.id)) continue;
      const isolationMode = preset.kind === "simulated" ? "l1-home" : "host";
      profiles.set(preset.id, {
        ...preset,
        isolatedHomeDir: this.files.resolvePath("homes", runnerDirectory({ id: preset.id, isolationMode })),
        isolationMode,
        capabilities: UNKNOWN_CAPABILITIES, status: "unavailable", updatedAt: new Date().toISOString(),
      });
    }

    // The UI startup budget is shorter than a CLI's handshake budget. Keep the
    // same process alive so slow probes can finish without a second launch.
    const pending = new Map<string, Promise<ProviderProfile>>();
    const initialized = await Promise.all([...profiles.values()].map(async (profile): Promise<ProviderProfile> => {
      const deadline = AbortSignal.any([this.startupStop.signal, AbortSignal.timeout(30_000)]);
      const probe = this.initializeProfile(profile, undefined, deadline);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([probe, new Promise<undefined>(resolve => {
          timer = setTimeout(() => resolve(undefined), 7_000);
        })]);
        if (result) return result;
        pending.set(profile.id, probe);
        return { ...profile, status: "unavailable", diagnostic: "startup_timeout", executableSource: null,
          updatedAt: new Date().toISOString() };
      } finally {
        clearTimeout(timer);
      }
    }));
    if (this.startupStop.signal.aborted) {
      await Promise.allSettled(pending.values());
      return;
    }
    this.database.transaction(() => {
      for (const profile of initialized) this.database.upsertProvider(profile);
      if (previousRoots.size) {
        for (const agent of this.database.listAgents()) {
          if ([...previousRoots].some((root) => agent.workspacePath === join(root, "worktrees", agent.id))) {
            this.database.relocateAgentWorkspace(agent, this.files.resolvePath("worktrees", agent.id));
          }
        }
      }
      this.removeUnusedStarterAgents();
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
    for (const [id, probe] of pending) {
      const check = probe.then(profile => {
        if (this.startupStop.signal.aborted) return profile;
        const saved = this.database.upsertProvider({ ...profile, updatedAt: new Date().toISOString() });
        this.startupChecks.delete(id);
        onSettled?.(saved);
        return saved;
      }).finally(() => {
        this.runnerChecks.delete(id);
        this.startupChecks.delete(id);
      });
      this.runnerChecks.set(id, check);
      this.startupChecks.set(id, check);
      // The normal HTTP check can await the same promise. A background
      // failure must not turn into an unhandled rejection during shutdown.
      void check.catch(() => undefined);
    }
  }

  private removeUnusedStarterAgents(): void {
    for (const starter of LEGACY_STARTER_AGENTS) {
      const agent = this.database.getAgent(starter.id);
      if (!agent || agent.name !== starter.name || agent.role !== starter.role
        || ![starter.providerId, "simulated"].includes(agent.providerId)
        || agent.description || agent.modelName || agent.projectId || agent.toolPermissions.length || agent.status !== "idle"
        || JSON.stringify(agent.memoryScopes) !== JSON.stringify(defaultMemoryScopes)
        || JSON.stringify(agent.skillScopes) !== JSON.stringify(defaultSkillScopes)
        || this.database.hasSelectedAgentProvider(agent.id)) continue;
      // The legacy IDs were reserved by the daemon. Keep any of those rows that have since acquired user data.
      try {
        const managed = this.files.resolvePath("worktrees", agent.id);
        if (managed !== agent.workspacePath || (lstatSync(managed, { throwIfNoEntry: false }) && readdirSync(managed).length)) continue;
      } catch {
        continue;
      }
      if (!this.hasStarterAgentData(agent.id)) this.database.deleteAgent(agent.id);
    }
  }

  private hasStarterAgentData(id: string): boolean {
    const db = this.database.sqlite;
    const linked = db.prepare(`
      SELECT 1 FROM conversations WHERE agent_id = $id
      UNION ALL SELECT 1 FROM tasks WHERE agent_id = $id
      UNION ALL SELECT 1 FROM agent_sessions WHERE agent_id = $id
      UNION ALL SELECT 1 FROM task_runs WHERE agent_id = $id
      UNION ALL SELECT 1 FROM routines WHERE agent_id = $id
      UNION ALL SELECT 1 FROM skill_usage_events WHERE agent_id = $id
      UNION ALL SELECT 1 FROM memories WHERE owner_id = $id
      UNION ALL SELECT 1 FROM outcomes WHERE owner_id = $id
      UNION ALL SELECT 1 FROM skills
        WHERE owner_id = $id OR EXISTS (SELECT 1 FROM json_each(installed_agent_ids) WHERE value = $id)
      UNION ALL SELECT 1 FROM cognition_native_homes WHERE instr(path, $home) > 0
      LIMIT 1
    `).get({ $id: id, $home: sep + id + "-" });
    if (linked) return true;
    const dreamTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'cognition_dream_runs'").get();
    return !!dreamTable && !!db.prepare("SELECT 1 FROM cognition_dream_runs WHERE agent_id = ? LIMIT 1").get(id);
  }

  private async initializeProfile(profile: ProviderProfile, candidate?: AgentProvider, deadline?: AbortSignal): Promise<ProviderProfile> {
    if (profile.kind === "acp-generic" && !this.registry.get(profile.id)) {
      return { ...profile, status: "unavailable", diagnostic: null, executableSource: null };
    }
    const hostMode = profile.isolationMode === "host";
    const directory = `${runnerDirectory(profile)}/.profile`;
    const localDirectory = this.files.ensureDirectory("homes", directory);
    const isolatedHomeDir = hostMode ? localDirectory : await ensureIsolatedHome(localDirectory);
    const updatedAt = new Date().toISOString();
    if (profile.status === "disabled") return { ...profile, isolatedHomeDir };
    if (this.simulatedProviders && profile.kind !== "simulated") {
      return { ...profile, isolatedHomeDir, status: "unavailable", diagnostic: null, executableSource: null, updatedAt };
    }
    const provider = candidate ?? this.registry.get(profile.id) ?? this.createDriver({ ...profile, isolatedHomeDir });
    try {
      if (!provider) return { ...profile, isolatedHomeDir, status: "unavailable", updatedAt };
      const probe = provider.initialize(deadline);
      // Bound the whole startup probe, including process setup and driver-specific version checks.
      const result = deadline ? await Promise.race([probe, new Promise<never>((_, reject) => {
        const timeout = () => reject(new RunnerStartupError("startup_timeout", "Runner startup timed out"));
        if (deadline.aborted) timeout();
        else deadline.addEventListener("abort", timeout, { once: true });
      })]) : await probe;
      const { authStatus, authMethods: _authMethods, version, executableSource, ...capabilities } = result;
      if (!candidate && !this.registry.get(provider.id)) this.registry.register(provider);
      return { ...profile, isolatedHomeDir, capabilities, version: version ?? profile.version, status: authStatus ?? "ready",
        diagnostic: null, executableSource: executableSource ?? null, updatedAt };
    } catch (error) {
      const diagnostic = error instanceof RunnerStartupError ? error.diagnostic : "startup_failed";
      return { ...profile, isolatedHomeDir, status: "unavailable", diagnostic, executableSource: null, updatedAt };
    }
  }

  isolatedCodexLogin() {
    const profile = this.database.getProvider("codex-app-server");
    if (this.simulatedProviders || profile?.kind !== "codex-app-server" || profile.status !== "ready") return;
    const directory = this.files.resolvePath("homes", runnerDirectory(profile) + "/.profile");
    const file = profile.isolationMode === "host" ? this.localAuthFile(profile.kind) : join(directory, "auth.json");
    if (!file) return;
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info || !isRunnerAuthFile(info)) return;
    const executable = resolveRunnerExecutable(profile.command, directory, process.env.PATH, "codex", false);
    return { command: realpathSync(executable.command), snapshot: () => authorizationSnapshot(readRunnerAuth(file), profile.kind) };
  }

  private copySessionAuth(profileHome: string, destination: string, kind: ProviderProfile["kind"]): void {
    const authPath = credentialPath(kind);
    if (!authPath) return;
    const source = join(profileHome, authPath);
    if (!lstatSync(source, { throwIfNoEntry: false })) return;
    const snapshot = authorizationSnapshot(readRunnerAuth(source), kind);
    const target = `${destination}/${authPath}`;
    const existing = lstatSync(this.files.resolvePath("homes", target), { throwIfNoEntry: false })
      ? this.files.read("homes", target) : undefined;
    if (!existing?.equals(snapshot)) this.files.write("homes", target, snapshot);
  }

  private localAuthFile(kind: ProviderProfile["kind"]): string | undefined {
    try {
      const location = kind === "opencode-acp"
        ? join(resolve(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")), "opencode")
        : kind === "codex-app-server" || kind === "grok-acp"
          ? hostRunnerHome(homedir(), kind === "codex-app-server" ? "codex" : "grok")
          : undefined;
      if (!location) return;
      const file = join(realpathSync.native(location), "auth.json");
      if (!containsPath(this.files.dataDir, file) && isRunnerAuthFile(lstatSync(file))) return file;
    } catch {
      // Detection is advisory, including when the CLI home is inaccessible.
    }
  }

  private async verifyRunnerAuth(profile: ProviderProfile, source: string): Promise<ProviderProfile> {
    const contents = authorizationSnapshot(readRunnerAuth(source), profile.kind);
    const authPath = credentialPath(profile.kind)!;
    const directory = homeSegment(profile.id);
    const staging = mkdtempSync(join(this.files.ensureDirectory("homes", directory), ".import-"));
    const candidate = `${directory}/${basename(staging)}/${authPath}`;
    try {
      // Probe the copy before publishing it so a rejected import leaves the runner profile intact.
      this.files.write("homes", candidate, contents);
      const provider = this.createDriver({ ...profile, isolatedHomeDir: staging })!;
      const result = await provider.initialize().catch(() => undefined);
      if (result?.authStatus !== "ready") {
        throw new ServiceError(422, "The runner did not accept the local authorization");
      }
      const { authStatus: _authStatus, authMethods: _authMethods, version, executableSource, ...capabilities } = result;
      this.files.write("homes", `${directory}/.profile/${authPath}`, contents);
      this.runnerLogins.delete(profile.id);
      return this.database.upsertProvider({ ...profile, capabilities, version: version ?? profile.version,
        status: "ready", diagnostic: null, executableSource: executableSource ?? profile.executableSource,
        updatedAt: new Date().toISOString() });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  private createDriver(profile: ProviderProfile): AgentProvider | undefined {
    const { id, command, args, isolatedHomeDir, isolationMode } = profile;
    const options = { id, command, args, isolatedHomeDir, isolationMode, legacyHostAuth: this.legacyHostAuth(profile) };
    switch (profile.kind) {
      case "codex-app-server": return new CodexAppServerDriver(options);
      case "grok-acp": {
        const preset = (args.length === 1 && args[0] === "acp")
          || (args.length === 2 && args[0] === "agent" && args[1] === "stdio");
        return new GrokAcpDriver({ ...options, args: preset ? undefined : args });
      }
      case "antigravity-acp": return new AntigravityAcpDriver(options);
      case "opencode-acp": return new AcpDriver({
        ...options, name: "OpenCode", offersUnauthenticatedModels: true,
        providerEnv: {
          OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_SHARE: "1",
          OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
          ...(isolationMode === "host" ? {} : { OPENCODE_CONFIG_CONTENT: '{"permission":"ask"}' }),
        },
      });
      case "simulated": return new SimulatedProviderDriver({ id, isolatedHomeDir });
    }
  }

  private legacyHostAuth(profile: ProviderProfile): StdioProviderOptions["legacyHostAuth"] {
    const credential = credentialPath(profile.kind);
    if (profile.isolationMode !== "host" || !credential || this.localAuthFile(profile.kind)) return;
    const directory = `${runnerDirectory(profile)}/.legacy-auth`;
    try {
      const file = this.files.resolvePath("homes", `${directory}/${credential}`);
      if (!lstatSync(file, { throwIfNoEntry: false })) {
        const old = this.files.resolvePath("homes", `${homeSegment(profile.id)}/.profile/${credential}`);
        // Keep the existing login in an ENTRA-owned directory without carrying over sandbox configuration.
        this.files.write("homes", `${directory}/${credential}`, readRunnerAuth(old));
      }
      if (!isRunnerAuthFile(lstatSync(file))) return;
      if (profile.kind === "opencode-acp") {
        return { variable: "XDG_DATA_HOME", directory: this.files.resolvePath("homes", `${directory}/.data`) };
      }
      return { variable: profile.kind === "codex-app-server" ? "CODEX_HOME" : "GROK_HOME",
        directory: this.files.resolvePath("homes", directory) };
    } catch { /* A missing or inaccessible old authorization must not block host startup. */ }
  }
}

function loginInProgress(login: RunnerLogin): boolean {
  return login.status === "starting" || login.status === "pending" || login.status === "authorization";
}

function isRunnerAuthFile(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= maxRunnerAuthBytes
    && (process.getuid === undefined || stat.uid === process.getuid()) && (stat.mode & 0o022) === 0;
}

function readRunnerAuth(source: string): Buffer {
  const missing = new ServiceError(404, "No supported local CLI authorization was found");
  try {
    const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (isRunnerAuthFile(fstatSync(fd))) return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw missing;
  }
  throw missing;
}

function credentialPath(kind: ProviderProfile["kind"]): string | undefined {
  if (kind === "opencode-acp") return ".data/opencode/auth.json";
  if (kind === "codex-app-server" || kind === "grok-acp") return "auth.json";
}

function authorizationSnapshot(contents: Buffer, kind: ProviderProfile["kind"]): Buffer {
  let changed = false;
  let value: unknown;
  try {
    value = JSON.parse(contents.toString("utf8"), (key, field: unknown) => {
      if ((key === "refresh_token" || key === "refresh") && typeof field === "string" && field) {
        changed = true;
        // Codex and OpenCode deserialize their credential fields as strings. Grok accepts omission.
        return kind === "grok-acp" ? undefined : "";
      }
      return field;
    });
  } catch {
    throw new ServiceError(422, "Invalid local CLI authorization file");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError(422, "Invalid local CLI authorization file");
  }
  return changed ? Buffer.from(JSON.stringify(value)) : contents;
}
