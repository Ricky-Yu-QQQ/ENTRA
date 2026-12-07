import { createHash, randomUUID } from "node:crypto";
import { canAccessSkill, SkillSchema, SkillScopeSchema, type Agent, type Skill, type TaskRun } from "@entra/contracts";
export { canAccessSkill } from "@entra/contracts";
import type { EntraDatabase, LocalFileStore, SkillUsageEvent, SkillVersion } from "@entra/storage";
import { CognitionServiceError } from "./cognition-error.js";

export class SkillAccessError extends CognitionServiceError {
  constructor(message: string) {
    super(403, message);
    this.name = "SkillAccessError";
  }
}

export type WriteSkillInput = Pick<Skill, "slug" | "name" | "description" | "scope" | "ownerId" | "markdownContent">
  & Partial<Pick<Skill, "sourceTaskId">> & { userModified?: boolean };

export interface SkillValidationOptions {
  samplePrompt?: string;
  expectedKeyword?: string;
}

export interface SkillValidationResult {
  skill: SkillWithMirrorStatus;
  passed: boolean;
  details: string[];
}

type SkillFilter = Partial<Pick<Skill, "scope" | "ownerId">>;
type UsageMetadata = Partial<Pick<SkillUsageEvent, "agentId" | "taskId" | "runId">> & { version?: number };
export type SkillWithMirrorStatus = Skill & { mirrorStatus: "synced" | "pending" | "failed" };

const slugPattern = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ownerPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.@+-]{0,127}$/u;
const frontmatterField = /^[a-z][a-z0-9_-]*[ \t]*:[ \t]*.*$/iu;
const heading = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/u;
const instructionHeading = /^(?:instructions|steps|workflow|procedure)\b/iu;
const listStep = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\S/mu;
const traversal = /(?:^|[\s"'\x60([{=:/\\])\.\.(?=[\s"'\x60)\]}:/\\]|$)/mu;
const internalDirective = /<\/?instructions_update(?:\s|>|$)|<\/?(?:system|developer)(?:\s|>|$)/iu;
const commonWords = new Set([
  "and", "can", "could", "for", "how", "please", "should", "the", "this", "with", "would", "you",
  "use", "run", "check", "confirm", "review", "verify", "apply", "instruction", "step", "procedure", "workflow",
]);
const mirrorRetryLimit = 3;
const mirrorRetryDelayMs = 1_000;
const repeatableWorkflow = /\b(?:repeatable|workflow|procedure|checklist)\b/iu;
const standingGuidance = /\b(?:each time|every time|from now on|always)\b/iu;
const correction = /(?:^|[\n.!?]\s*)(?:actually\b|correction[,:]|instead[,:]|no,\s+use\b|(?:please )?use .{1,200} instead\b)/iu;
const emptyMetrics: Skill["metrics"] = {
  retrievedCount: 0, loadedCount: 0, usedCount: 0, succeededCount: 0, failedCount: 0, userModifiedCount: 0,
};
const usageTypes = new Set<SkillUsageEvent["type"]>(["retrieved", "loaded", "used", "succeeded", "failed", "user_modified"]);

export class SkillEngine {
  private mirrorTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    private readonly database: EntraDatabase,
    private readonly files: LocalFileStore,
    private readonly onUpdated?: (skill: SkillWithMirrorStatus) => void,
  ) {
    database.transaction(() => {
      database.sqlite.exec(`
        CREATE TABLE IF NOT EXISTS cognition_skill_mirrors (
          skill_id TEXT PRIMARY KEY REFERENCES skills(id) ON DELETE CASCADE,
          attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS cognition_skill_usage_versions (
          event_id TEXT PRIMARY KEY REFERENCES skill_usage_events(id) ON DELETE CASCADE,
          version INTEGER NOT NULL
        );
      `);
      const columns = database.sqlite.prepare("PRAGMA table_info(cognition_skill_mirrors)").all();
      if (!columns.some(({ name }) => name === "attempts")) {
        database.sqlite.exec("ALTER TABLE cognition_skill_mirrors ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
      }
    });
    this.tryFlushMirrors(true);
  }

  listSkills(filter?: SkillFilter): SkillWithMirrorStatus[] {
    return this.database.listSkills(filter).map((skill) => this.withMirrorStatus(skill));
  }

  listAgentSkills(agent: Agent): SkillWithMirrorStatus[] {
    const owners = { "agent.private": agent.id, "project.shared": agent.projectId, "user.global": "user" };
    return [...new Set(agent.skillScopes)].flatMap((scope) => {
      const ownerId = owners[scope];
      return ownerId ? this.listSkills({ scope, ownerId }) : [];
    });
  }

  getSkill(id: string): SkillWithMirrorStatus {
    return this.withMirrorStatus(this.requireSkill(id));
  }

  private requireSkill(id: string): Skill {
    const skill = this.database.getSkill(id);
    if (!skill) throw new CognitionServiceError(404, `Skill ${id} was not found`);
    return skill;
  }

  createOrUpdateSkill({ userModified = true, ...input }: WriteSkillInput, expectedVersion?: number): SkillWithMirrorStatus {
    this.checkLocation(input);
    const path = this.mirrorPath(input);
    this.files.resolvePath("skills", path);
    const id = this.database.transaction(() => {
      this.checkOwner(input.scope, input.ownerId);
      const related = this.database.listSkills({ scope: input.scope }).filter(({ slug }) => slug === input.slug);
      if (related.some(({ ownerId }) => ownerId !== input.ownerId && ownerId.toLowerCase() === input.ownerId.toLowerCase())) {
        throw new CognitionServiceError(409, "The skill path conflicts with another owner's skill");
      }
      const previous = related.find(({ ownerId }) => ownerId === input.ownerId);
      if (expectedVersion !== undefined && (previous?.currentVersion ?? 0) !== expectedVersion) {
        throw new CognitionServiceError(409, "The skill version has changed. Reload the skill before saving.");
      }
      const sourceTaskId = input.sourceTaskId === undefined ? previous?.sourceTaskId : input.sourceTaskId;
      if (sourceTaskId != null) {
        const source = this.database.getTask(sourceTaskId);
        if (!source) throw new CognitionServiceError(404, `Task ${sourceTaskId} was not found`);
        const conversation = source.conversationId ? this.database.getConversation(source.conversationId) : undefined;
        if (!canAccessSkill(input, this.requireAgent(source.agentId)) ||
            (input.scope === "project.shared" && conversation && conversation.projectId !== input.ownerId)) {
          throw new SkillAccessError("The source task is outside this skill's scope");
        }
      }
      const updatedAt = new Date().toISOString();
      const skill = this.database.upsertSkill(SkillSchema.parse({
        ...input, id: previous?.id ?? randomUUID(), updatedAt, validationStatus: "candidate",
        currentVersion: (previous?.currentVersion ?? 0) + 1,
        sourceTaskId,
        installedAgentIds: previous?.installedAgentIds ?? [], metrics: previous?.metrics ?? emptyMetrics,
      }));
      this.saveVersion(skill);
      if (previous && userModified) this.saveUsage(skill, "user_modified", {});
      this.database.sqlite.prepare(`
        INSERT INTO cognition_skill_mirrors (skill_id, attempts) VALUES (?, 0)
        ON CONFLICT(skill_id) DO UPDATE SET attempts = 0
      `).run(skill.id);
      this.onUpdated?.(this.getSkill(skill.id));
      this.database.afterCommit(() => this.tryFlushMirrors());
      return skill.id;
    });
    return this.getSkill(id);
  }

  validateSkill(id: string, options: SkillValidationOptions = {}): SkillValidationResult {
    return this.database.transaction(() => {
      const current = this.requireSkill(id);
      const details = validateMarkdown(current, options);
      const passed = details.length === 0;
      const skill = this.database.upsertSkill({
        ...current, validationStatus: passed ? "verified" : "rejected", updatedAt: new Date().toISOString(),
      });
      const result = this.database.sqlite.prepare(`
        UPDATE skill_versions SET validation_status = ? WHERE skill_id = ? AND version = ?
      `).run(skill.validationStatus, id, skill.currentVersion);
      if (!result.changes) this.saveVersion(skill);
      const updated = this.withMirrorStatus(skill);
      this.onUpdated?.(updated);
      return { skill: updated, passed, details: passed ? ["Skill structure and supplied sample checks passed"] : details };
    });
  }

  installSkill(id: string, agentId: string): SkillWithMirrorStatus {
    return this.setInstalled(id, agentId, true);
  }

  uninstallSkill(id: string, agentId: string): SkillWithMirrorStatus {
    return this.setInstalled(id, agentId, false);
  }

  private setInstalled(id: string, agentId: string, enabled: boolean): SkillWithMirrorStatus {
    return this.database.transaction(() => {
      const skill = this.requireSkill(id);
      const agent = this.requireAgent(agentId);
      if (enabled && !canAccessSkill(skill, agent)) throw new SkillAccessError("The skill is outside this agent's scope");
      if (skill.installedAgentIds.includes(agent.id) === enabled) return this.withMirrorStatus(skill);
      const installed = this.withMirrorStatus(this.database.upsertSkill({
        ...skill, installedAgentIds: enabled ? [...skill.installedAgentIds, agent.id] : skill.installedAgentIds.filter((id) => id !== agent.id),
        updatedAt: new Date().toISOString(),
      }));
      this.onUpdated?.(installed);
      return installed;
    });
  }

  getAgentSkillIds(agentId: string): string[] {
    return installedSkillIds(this.requireAgent(agentId), this.listSkills());
  }

  listVersions(id: string): SkillVersion[] {
    this.getSkill(id);
    return this.database.listSkillVersions(id);
  }

  recordUsage(id: string, type: SkillUsageEvent["type"], metadata: UsageMetadata = {}): SkillWithMirrorStatus {
    return this.database.transaction(() => {
      const skill = this.getSkill(id);
      if (!usageTypes.has(type)) throw new CognitionServiceError(400, "Unknown skill usage type");
      if (type !== "user_modified" || metadata.agentId != null || metadata.taskId != null || metadata.runId != null) {
        const { run, agent, projectId } = this.requireExecution(metadata);
        if (!this.canLoad(skill, agent, projectId)) {
          throw new SkillAccessError("The skill is outside this execution's installed scope");
        }
        const version = metadata.version ?? skill.currentVersion;
        const alreadyLoaded = this.hasUsage(id, version, run.id, "loaded");
        const verified = this.database.listSkillVersions(id).some((item) =>
          item.version === version && item.validationStatus === "verified");
        if (!verified && !alreadyLoaded) throw new CognitionServiceError(409, "The skill version has not been verified");
      }
      if (this.saveUsage(skill, type, metadata)) this.onUpdated?.(this.getSkill(id));
      return this.getSkill(id);
    });
  }

  retrieveForRun(run: TaskRun, prompt: string): Skill[] {
    const metadata = this.runMetadata(run);
    return this.database.transaction(() => {
      const skills = this.listLoadableForRun(run).filter((skill) =>
        matchesDomain(prompt, `${skill.slug} ${skill.name} ${skill.description} ${skill.markdownContent}`));
      for (const skill of skills) this.recordUsage(skill.id, "retrieved", { ...metadata, version: skill.currentVersion });
      return skills;
    });
  }

  listLoadableForRun(run: TaskRun): Skill[] {
    const { agent, projectId } = this.requireExecution(this.runMetadata(run));
    return this.database.listSkills().filter((skill) => skill.validationStatus === "verified" && this.canLoad(skill, agent, projectId));
  }

  markLoaded(run: TaskRun, skills: Skill[]): Skill[] {
    return this.database.transaction(() => {
      const metadata = this.runMetadata(run);
      for (const skill of skills) this.recordUsage(skill.id, "loaded", { ...metadata, version: skill.currentVersion });
      return skills;
    });
  }

  recordRunOutcome(
    run: TaskRun, skills: readonly Skill[], content: string, toolSkillReads: ReadonlySet<string>, status: TaskRun["status"],
  ): void {
    this.database.transaction(() => {
      const metadata = this.runMetadata(run);
      for (const skill of skills) {
        const version = skill.currentVersion;
        if (!toolSkillReads.has(skill.id) && !referencesSkill(content, skill)) continue;
        this.recordUsage(skill.id, "used", { ...metadata, version });
        if (status === "COMPLETED" || status === "FAILED") {
          this.recordUsage(skill.id, status === "COMPLETED" ? "succeeded" : "failed", { ...metadata, version });
        }
      }
    });
  }

  extractCandidatesFromRun(runId: string): SkillWithMirrorStatus[] {
    return this.database.transaction(() => {
      const run = this.database.getTaskRun(runId);
      if (!run || !run.finishedAt || (run.status !== "COMPLETED" && run.status !== "FAILED")) return [];
      const { agent, projectId } = this.requireExecution(this.runMetadata(run));
      const messages = this.database.listMessages(run.conversationId);
      const prompt = messages.find((message) => message.runId === runId && message.role === "user");
      if (!prompt) return [];
      const corrected = correction.test(prompt.content);
      const guidance = corrected || standingGuidance.test(prompt.content);
      if (!corrected && (run.status !== "COMPLETED" || (!guidance && !repeatableWorkflow.test(prompt.content)))) return [];
      const steps = workflowSteps(prompt.content);
      const answer = !steps.length && !guidance ? messages.findLast((message) =>
        message.runId === runId && message.role === "assistant" && workflowSteps(message.content).length > 0) : undefined;
      const assistantEvidence = answer?.id;
      if (!steps.length) {
        steps.push(...(guidance ? [prompt.content.trim().slice(0, 600)] : workflowSteps(answer?.content ?? "")));
      }
      if (!steps.length) return [];
      const previous = corrected && messages.findLast((message) => message.seq < prompt.seq && message.role === "user");
      const name = ((previous || prompt).content.split("\n").find((line) => line.trim()) ?? "")
        .replace(/^#+\s*/u, "").trim().slice(0, 80);
      if (!name) return [];
      const scope = ([
        { scope: "agent.private", ownerId: agent.id },
        ...(projectId ? [{ scope: "project.shared", ownerId: projectId } as const] : []),
      ] as const).find((owner) => canAccessSkill(owner, agent));
      if (!scope) return [];
      const hash = createHash("sha256").update(normalize(steps.join("\n"))).digest("hex").slice(0, 12);
      const slug = `workflow-${hash}`;
      if (this.database.listSkills(scope).some((skill) => skill.slug === slug)) return [];
      const evidence = `user message ${prompt.id}` + (assistantEvidence ? ` and assistant message ${assistantEvidence}` : "");
      const markdownContent = `# ${name}\n\n## Instructions\n\n${steps.map((step) => `- ${step.replace(/\n/g, "\n  ")}`).join("\n")}`
        + `\n\n## Evidence\n\nDerived from ${evidence} in run ${run.id}.\n`;
      return [this.createOrUpdateSkill({
        ...scope, slug, name, description: name, markdownContent, sourceTaskId: run.taskId, userModified: false,
      })];
    }).map((skill) => this.getSkill(skill.id));
  }

  /** Retry filesystem writes left pending after a committed skill update. */
  flushMirrors(): void {
    this.flushPendingMirrors(true);
  }

  flushSkillMirrors(): void {
    this.flushMirrors();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.mirrorTimer);
    this.mirrorTimer = undefined;
  }

  private withMirrorStatus(skill: Skill): SkillWithMirrorStatus {
    const pending = this.database.sqlite.prepare("SELECT attempts FROM cognition_skill_mirrors WHERE skill_id = ?").get(skill.id);
    return { ...skill, mirrorStatus: !pending ? "synced" : Number(pending.attempts) >= mirrorRetryLimit ? "failed" : "pending" };
  }

  private flushPendingMirrors(includeFailed: boolean): void {
    if (this.database.sqlite.isTransaction) {
      this.database.afterCommit(() => this.flushPendingMirrors(includeFailed));
      return;
    }
    const failures = this.database.transaction(() => {
      const pending = this.database.sqlite.prepare(
        "SELECT skill_id, attempts FROM cognition_skill_mirrors WHERE attempts < ? OR ?",
      ).all(mirrorRetryLimit, Number(includeFailed));
      const remove = this.database.sqlite.prepare("DELETE FROM cognition_skill_mirrors WHERE skill_id = ?");
      const increment = this.database.sqlite.prepare("UPDATE cognition_skill_mirrors SET attempts = attempts + 1 WHERE skill_id = ?");
      const errors: unknown[] = [];
      for (const { skill_id, attempts } of pending as { skill_id: string; attempts: number }[]) {
        const skill = this.getSkill(skill_id);
        try {
          this.files.write("skills", this.mirrorPath(skill), skill.markdownContent);
        } catch (error) {
          increment.run(skill_id);
          if (attempts + 1 === mirrorRetryLimit) this.onUpdated?.(this.getSkill(skill_id));
          errors.push(error);
          continue;
        }
        remove.run(skill_id);
        this.onUpdated?.(this.getSkill(skill_id));
      }
      return errors;
    });
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Could not synchronize skill mirrors");
  }

  private tryFlushMirrors(includeFailed = false): void {
    try {
      this.flushPendingMirrors(includeFailed);
    } catch {
      const pending = this.database.sqlite.prepare("SELECT 1 FROM cognition_skill_mirrors WHERE attempts < ? LIMIT 1");
      if (!this.stopped && !this.mirrorTimer && pending.get(mirrorRetryLimit)) {
        this.mirrorTimer = setTimeout(() => {
          this.mirrorTimer = undefined;
          this.tryFlushMirrors();
        }, mirrorRetryDelayMs).unref();
      }
    }
  }

  private requireExecution({ agentId, taskId, runId }: UsageMetadata) {
    if (!agentId || !taskId || !runId) {
      throw new CognitionServiceError(400, "Skill usage requires an agent, task, and run");
    }
    const agent = this.requireAgent(agentId);
    const task = this.database.getTask(taskId);
    const run = this.database.getTaskRun(runId);
    if (!task || !run) throw new CognitionServiceError(404, "The skill usage task or run was not found");
    const conversation = this.database.getConversation(run.conversationId);
    if (task.agentId !== agentId || run.agentId !== agentId || run.taskId !== taskId ||
        task.conversationId !== run.conversationId || conversation?.agentId !== agentId) {
      throw new SkillAccessError("The agent, task, and run do not belong to the same execution");
    }
    return { agent, run, projectId: conversation.projectId };
  }

  private canLoad(skill: Skill, agent: Agent, projectId?: string | null): boolean {
    return canAccessSkill(skill, agent) && skill.installedAgentIds.includes(agent.id)
      && (skill.scope !== "project.shared" || projectId === skill.ownerId);
  }

  private runMetadata(run: TaskRun): UsageMetadata {
    return { agentId: run.agentId, taskId: run.taskId, runId: run.id };
  }

  private hasUsage(id: string, version: number, runId: string, type: SkillUsageEvent["type"]): boolean {
    return !!this.database.sqlite.prepare(`
      SELECT 1 FROM skill_usage_events AS event
      JOIN cognition_skill_usage_versions AS usage ON usage.event_id = event.id
      WHERE event.skill_id = ? AND event.run_id = ? AND event.type = ? AND usage.version = ?
      LIMIT 1
    `).get(id, runId, type, version);
  }

  private saveUsage(skill: Skill, type: SkillUsageEvent["type"], { version = skill.currentVersion, ...ids }: UsageMetadata): boolean {
    if (ids.runId && this.hasUsage(skill.id, version, ids.runId, type)) return false;
    const event = this.database.recordSkillUsage({
      ...ids, id: randomUUID(), skillId: skill.id, type, createdAt: new Date().toISOString(),
    });
    this.database.sqlite.prepare("INSERT INTO cognition_skill_usage_versions (event_id, version) VALUES (?, ?)").run(event.id, version);
    return true;
  }

  private mirrorPath({ scope, ownerId, slug }: Pick<Skill, "scope" | "ownerId" | "slug">): string {
    return `${scope}/${ownerId}/${slug}/SKILL.md`;
  }

  private checkLocation({ slug, ownerId, scope }: Pick<Skill, "scope" | "ownerId" | "slug">): void {
    if (!slugPattern.test(slug)) throw new CognitionServiceError(400, "Invalid skill slug");
    if (!ownerPattern.test(ownerId) || ownerId.endsWith(".")) {
      throw new CognitionServiceError(400, "Invalid skill owner ID");
    }
    if (!SkillScopeSchema.safeParse(scope).success) throw new CognitionServiceError(400, "Invalid skill scope");
  }

  private checkOwner(scope: Skill["scope"], ownerId: string): void {
    if (scope === "user.global" && ownerId !== "user") {
      throw new SkillAccessError("Global skills must belong to the user");
    }
    if (scope === "agent.private" && !canAccessSkill({ scope, ownerId }, this.requireAgent(ownerId))) {
      throw new SkillAccessError("The agent has not enabled private skills");
    }
    if (scope === "project.shared") {
      const members = this.database.listAgents().filter((agent) => agent.projectId === ownerId);
      if (!members.length) throw new CognitionServiceError(404, `Project ${ownerId} was not found`);
      if (!members.some((agent) => canAccessSkill({ scope, ownerId }, agent))) {
        throw new SkillAccessError("No agent in the project has enabled shared skills");
      }
    }
  }

  private requireAgent(agentId: string): Agent {
    const agent = this.database.getAgent(agentId);
    if (!agent) throw new CognitionServiceError(404, `Agent ${agentId} was not found`);
    return agent;
  }

  private saveVersion(skill: Skill): void {
    this.database.createSkillVersion({
      id: randomUUID(), skillId: skill.id, version: skill.currentVersion, markdownContent: skill.markdownContent,
      validationStatus: skill.validationStatus, createdAt: skill.updatedAt,
    });
  }
}

export function installedSkillIds(agent: Agent, skills: readonly Skill[]): string[] {
  return skills.filter((skill) => skill.installedAgentIds.includes(agent.id) && canAccessSkill(skill, agent))
    .map(({ id }) => id);
}

function validateMarkdown(
  { markdownContent: markdown, name, description, slug }: Skill,
  { samplePrompt, expectedKeyword }: SkillValidationOptions,
): string[] {
  const details: string[] = [];
  let body = markdown.trim().replace(/\r\n?/gu, "\n");
  let hasFrontmatter = false;
  if (/^---[ \t]*\n/u.test(body)) {
    const block = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/u.exec(body);
    if (block) {
      const lines = block[1].split("\n").filter((line) => !/^\s*(?:#|$)/u.test(line));
      hasFrontmatter = lines.length > 0 && frontmatterField.test(lines[0]) &&
        lines.every((line) => frontmatterField.test(line) || /^\s+\S/u.test(line));
      body = body.slice(block[0].length);
    }
    if (!hasFrontmatter) details.push("Frontmatter must be closed and contain valid fields");
  }
  const lines = body.replace(/<!--[\s\S]*?-->/gu, "").split("\n");
  const headings = lines.flatMap((line, index) => {
    const match = heading.exec(line);
    return match ? [{ index, level: match[1].length, title: match[2] }] : [];
  });
  const section = headings.find(({ title }) => instructionHeading.test(title));
  const sectionEnd = section && headings.find(({ index, level }) => index > section.index && level <= section.level);
  const instructionLines = section ? lines.slice(section.index + 1, sectionEnd?.index) : lines;
  const instructions = instructionLines.filter((line) => {
    const text = line.trim();
    return !heading.test(line) && !/^(?:[-+*]+|\d+[.)]|`{3,}.*|~{3,}.*)?$/u.test(text);
  }).join("\n").trim();
  if (!headings.length || !instructions) details.push("SKILL.md needs a heading and non-empty instructions");
  if (!hasFrontmatter && !section && !listStep.test(instructions)) {
    details.push("Add frontmatter, an instructions section, or a list of steps");
  }

  let decoded = markdown;
  for (let pass = 0; pass < 2; pass++) {
    decoded = decoded.replace(/%(2e|2f|5c|25)/giu, (encoded) => decodeURIComponent(encoded));
  }
  if (traversal.test(decoded)) details.push("Instructions contain a path traversal");
  const textOutsideDirectives = markdown.replace(/\{\{[ \t]*[a-z][a-z0-9_.-]*[ \t]*\}\}/giu, "");
  if (markdown.includes("\0") || /\{\{|\}\}/u.test(textOutsideDirectives) || internalDirective.test(markdown)) {
    details.push("Instructions contain a malformed or reserved directive");
  }

  if (expectedKeyword !== undefined) {
    const keyword = words(expectedKeyword).join(" ");
    const normalizedInstructions = words(instructions).join(" ");
    if (!keyword || !` ${normalizedInstructions} `.includes(` ${keyword} `)) {
      details.push("The expected keyword did not match the instructions");
    }
  }
  if (samplePrompt !== undefined) {
    const domain = [name, description, slug, headings[0]?.title, instructions].join(" ");
    if (!normalize(samplePrompt)) details.push("The sample prompt is empty");
    else if (!matchesDomain(samplePrompt, domain)) details.push("The sample prompt did not match the skill's domain");
  }
  return details;
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

function words(value: string): string[] {
  return normalize(value).match(/[\p{L}\p{N}]+/gu) ?? [];
}

function matchesDomain(prompt: string, domain: string): boolean {
  const terms = (value: string) => words(value).map((word) => word.replace(/(?<=[a-z]{3})s$/u, ""))
    .filter((word) => word.length >= 3 && !commonWords.has(word));
  const domainTerms = new Set(terms(domain));
  return terms(prompt).some((word) => domainTerms.has(word));
}

function workflowSteps(content: string): string[] {
  return content.split("\n").flatMap((line) => {
    const step = /^\s*(?:[-+*]|\d+[.)])\s+(.+)$/u.exec(line);
    return step ? [step[1].trim().slice(0, 300)] : [];
  }).slice(0, 8);
}

function referencesSkill(content: string, skill: Skill): boolean {
  const text = normalize(content);
  if (text.includes(`/${skill.slug}/skill.md`) || text.includes(`\`${skill.slug}\``)) return true;
  const names = [skill.slug, skill.name].map((value) => normalize(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  return new RegExp(`\\b(?:using|used|applied|followed|following) (?:the )?(?:${names.join("|")})(?=\\s|[.!?,;:]|$)`, "u").test(text);
}
