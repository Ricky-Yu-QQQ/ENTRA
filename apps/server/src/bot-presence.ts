import { randomUUID } from "node:crypto";
import { parseWorkspaceItemId, type TaskRun } from "@entra/contracts";
import { ServiceError, type TaskEngine } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import type { WorkspaceHosts } from "./workspace-hosts.js";

export class BotPresence {
  private running?: Promise<void>;
  private stopped = false;
  constructor(
    private db: EntraDatabase,
    private hosts: WorkspaceHosts,
    private tasks: TaskEngine,
    private dot: (id: string) => boolean,
  ) {}

  local(id: string) {
    const agent = this.db.getAgent(id);
    if (!agent) return "rejected";
    const available =
      agent.providerId === "external-dot-mcp" ? this.dot(id) : this.db.getProvider(agent.providerId)?.status === "ready";
    return agent.status !== "paused" && available ? "online" : "offline";
  }

  async status(target: string) {
    const address = parseWorkspaceItemId(target);
    if (!address) return this.local(target);
    const directory = await this.hosts.overview(true);
    const host = directory.hosts.find((h) => h.id === address.hostId);
    if (!host || host.id === this.hosts.id) return "rejected";
    if (!host.online) return "offline";
    try {
      const value = await this.hosts.call(host.id, "bot_presence", { id: address.id });
      return value === "online" || value === "offline" ? value : "rejected";
    } catch (error) {
      return error instanceof ServiceError && error.statusCode === 503 ? "offline" : "rejected";
    }
  }

  async call(run: TaskRun, target: string, action: string, authorize: () => boolean) {
    const workspace = this.hosts.connectorDirectory().workspace;
    const key = [workspace, run.agentId, run.conversationId, target];
    const status = action === "unwatch_presence" ? undefined : await this.status(target);
    if (
      !authorize() ||
      this.stopped ||
      workspace !== this.hosts.connectorDirectory().workspace ||
      this.db.getConversation(run.conversationId)?.activeRunId !== run.id
    )
      throw new ServiceError(409, "Run ended");
    if (action === "unwatch_presence")
      this.db.sqlite.prepare("DELETE FROM bot_watches WHERE workspace=? AND agent=? AND thread=? AND target=?").run(...key);
    if (action === "watch_presence" && status === "offline") {
      const count = this.db.sqlite.prepare("SELECT COUNT(*) AS n FROM bot_watches WHERE thread=?").get(run.conversationId);
      if (Number(count?.n) >= 64) throw new ServiceError(429, "Too many presence watches");
      this.db.sqlite.prepare("INSERT OR IGNORE INTO bot_watches VALUES (?,?,?,?,?)").run(randomUUID(), ...key);
    }
    const watching = !!this.db.sqlite
      .prepare("SELECT 1 FROM bot_watches WHERE workspace=? AND agent=? AND thread=? AND target=?")
      .get(...key);
    return { botId: target, status, online: status === undefined ? undefined : status === "online", watching };
  }

  tick() {
    if (this.running || this.stopped) return;
    this.running = this.poll()
      .catch(() => {})
      .finally(() => {
        this.running = undefined;
      });
  }
  async stop() {
    this.stopped = true;
    await this.running;
  }

  private async poll() {
    const workspace = this.hosts.connectorDirectory().workspace;
    const rows = this.db.sqlite.prepare("SELECT * FROM bot_watches WHERE workspace=?").all(workspace);
    const checked = new Map<string, string>();
    for (const row of rows) {
      const target = String(row.target),
        agentId = String(row.agent),
        conversationId = String(row.thread);
      const status = checked.get(target) ?? (await this.status(target));
      checked.set(target, status);
      if (this.stopped || this.hosts.connectorDirectory().workspace !== workspace) return;
      if (status === "offline" || this.local(agentId) === "offline") continue;
      this.db.transaction(() => {
        if (!this.db.sqlite.prepare("DELETE FROM bot_watches WHERE id=?").run(row.id).changes) return;
        if (
          status !== "online" ||
          this.db.getConversation(conversationId)?.agentId !== agentId ||
          this.db.getThread(conversationId)?.archivedAt
        )
          return;
        this.tasks.createTask(
          {
            agentId,
            conversationId,
            autoStart: true,
            title: "Bot online",
            source: "automation",
            description:
              "A Bot you watched is now online. Decide whether the original authorized request still needs a retry. No message was resent.\n" +
              JSON.stringify({ event: "entra.bot_online", botId: target }),
          },
          { id: String(row.id) },
        );
      });
    }
  }
}
