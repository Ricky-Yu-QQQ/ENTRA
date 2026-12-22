import { firstReceipt } from "./first-receipt.js";
import { createHash } from "node:crypto";
import type { OutcomeManager, RoutineScheduler } from "@entra/cognition";
import { OutcomeStatusSchema, RoutineScheduleSchema } from "@entra/contracts";
import { type AssistantMessaging, type EventJournal, type TaskEngine, ServiceError } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { LocalRunMcpContext } from "./local-mcp.js";

export type PlanningRunTools = {
  outcomes: OutcomeManager;
  tasks: Pick<TaskEngine, "taskSummary">;
  routines: RoutineScheduler;
  journal: EventJournal;
  messaging: AssistantMessaging;
};

const id = z.string().trim().min(1).max(128);
const title = z.string().trim().min(1).max(160);
const note = z.string().trim().min(1).max(4000);
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const write = { ...readOnly, readOnlyHint: false };

export function registerPlanningTools(server: McpServer, context: LocalRunMcpContext, database: EntraDatabase,
  reply: (work: () => unknown) => Promise<CallToolResult>): void {
  const { run, planning } = context;
  if (!planning) return;
  const { outcomes, routines, journal, messaging } = planning;
  const stableId = (kind: string, fields: unknown) => createHash("sha256")
    .update(JSON.stringify([run.id, kind, fields])).digest("hex");
  const checkGoal = (goalId: string) => {
    const goal = database.getOutcome(goalId);
    if (!goal || goal.agentId !== run.agentId) throw new ServiceError(404, "The outcome was not found for this Bot.");
    return goal;
  };
  const announce = (append: Parameters<AssistantMessaging["publishMessage"]>[0], key: string,
    reference: { outcomeId: string } | { routineId: string }, name: string) => {
    const conversation = database.getConversation(run.conversationId);
    const agent = database.getAgent(run.agentId);
    if (!conversation || !agent) throw new ServiceError(404, "The conversation was not found.");
    messaging.publishMessage(append, conversation, { requestId: key, kind: "reply", peerAgentId: agent.id, peerName: agent.name,
      ...reference }, name, new Date().toISOString(), { id: key });
  };

  server.registerTool("list_outcomes", {
    description: "List this Bot's goals, with their associated tasks and automations.",
    inputSchema: z.object({}).strict(), annotations: readOnly,
  }, () => reply(() => ({ outcomes: outcomes.listOutcomes(undefined, run.agentId).slice(0, 30) })));

  server.registerTool("outcome_status", {
    description: "Read a goal, its acceptance criteria and the current status of linked tasks and automations.",
    inputSchema: z.object({ id }).strict(), annotations: readOnly,
  }, ({ id }) => reply(() => {
    const outcome = checkGoal(id);
    const tasks = outcome.taskIds.flatMap(taskId => {
      if (database.getTask(taskId)?.agentId !== run.agentId) return [];
      const { title, status, updatedAt } = planning.tasks.taskSummary(taskId);
      return [{ taskId, title, status, updatedAt }];
    });
    const automations = outcome.routineIds.flatMap(routineId => {
      const routine = database.getRoutine(routineId);
      return routine?.agentId === run.agentId ? [{ routineId, title: routine.title, enabled: routine.enabled }] : [];
    });
    return { outcome, tasks, automations };
  }));

  server.registerTool("save_outcome", {
    description: "Create a goal only for an explicit user request to track an outcome (including a release plan), or sustained work spanning days or sessions with distinct milestones and acceptance criteria. Multiple Bots, tasks, steps or a long runtime alone never qualify. If uncertain, use ordinary tasks first. Supply title, aim and creationReason. For long_term include at least two distinct milestones and acceptance criteria in needs. Use taskIds and routineIds to record the full set of linked work, and record the evidence in results.",
    inputSchema: z.object({ creationReason: z.enum(["user_requested", "long_term"]).optional(),
      milestones: z.array(title).min(2).max(12).optional(), id: id.optional(), title: title.optional(), aim: note.optional(), status: OutcomeStatusSchema.optional(),
      needs: z.array(note).max(12).optional(), results: z.array(note).max(12).optional(),
      taskIds: z.array(id).max(24).optional(), routineIds: z.array(id).max(24).optional() }).strict(), annotations: write,
  }, ({ id: outcomeId, creationReason, milestones, ...changes }) => reply(() => journal.commit((append) => {
    firstReceipt(database,context.run).check();
    if (!outcomeId && !creationReason) throw new ServiceError(400, "Specify user_requested or long_term when creating a goal.");
    if (!outcomeId && creationReason === "long_term") {
      if (!milestones || new Set(milestones).size < 2 || !changes.needs?.length) {
        throw new ServiceError(400, "Long-term goals require distinct milestones and acceptance criteria.");
      }
      changes.needs = [...new Set([...milestones, ...changes.needs])];
    }
    const key = stableId("goal-notice", [outcomeId, changes]);
    const goalId = outcomeId ?? stableId("goal", [changes.title, changes.aim]);
    const saved = database.getOutcome(goalId);
    if (saved || outcomeId) checkGoal(goalId);
    if (saved && database.getMessage(key)) return { outcome: saved };
    for (const taskId of changes.taskIds ?? []) {
      const task = database.getTask(taskId);
      if (task?.agentId !== run.agentId || task.source !== "task" || database.isInternalTask(taskId) ||
          database.findAssistantMessage({ taskId })?.targetTaskId) throw new ServiceError(404, "A linked task is outside this Bot's tracked work.");
    }
    for (const routineId of changes.routineIds ?? []) {
      if (database.getRoutine(routineId)?.agentId !== run.agentId) throw new ServiceError(404, "A linked automation is outside this Bot.");
    }
    if (!saved) {
      if (!changes.title || !changes.aim) throw new ServiceError(400, "A new goal needs a title and aim.");
      outcomes.createOutcome({ title: changes.title, aim: changes.aim, agentId: run.agentId }, goalId);
    }
    const outcome = outcomes.updateOutcome(goalId, { ...changes, actor: `bot:${run.agentId}` });
    announce(append, key, { outcomeId: outcome.id }, outcome.title);
    return { outcome };
  })));

  server.registerTool("create_automation", {
    description: "Create a recurring automation for this Bot when the user explicitly requests it. For event rules the host must have an Edge Relay mapping.",
    inputSchema: z.object({ title, prompt: note, intervalMinutes: z.number().int().positive().default(60),
      schedule: RoutineScheduleSchema.optional(), outcomeId: id.optional(), enabled: z.boolean().optional() }).strict(), annotations: write,
  }, (input) => reply(() => journal.commit((append) => {
    firstReceipt(database,context.run).check();
    if (input.outcomeId) checkGoal(input.outcomeId);
    const routineId = stableId("automation", input);
    const saved = database.getRoutine(routineId);
    if (saved) return { routine: saved };
    const routine = routines.createRoutine({ ...input, agentId: run.agentId }, routineId);
    announce(append, stableId("automation-notice", routineId), { routineId }, routine.title);
    return { routine };
  })));
}
