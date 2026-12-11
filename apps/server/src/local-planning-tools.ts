import { createHash } from "node:crypto";
import type { OutcomeManager, RoutineScheduler } from "@entra/cognition";
import { OutcomeStatusSchema, RoutineScheduleSchema } from "@entra/contracts";
import { type AssistantMessaging, type EventJournal, ServiceError } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { LocalRunMcpContext } from "./local-mcp.js";

export type PlanningRunTools = {
  outcomes: OutcomeManager;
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

  server.registerTool("save_outcome", {
    description: "Create or update this Bot's goal when the user asks. Supply title and aim for a new goal. Use taskIds and routineIds to record the full set of linked work, and record the evidence in results.",
    inputSchema: z.object({ id: id.optional(), title: title.optional(), aim: note.optional(), status: OutcomeStatusSchema.optional(),
      needs: z.array(note).max(12).optional(), results: z.array(note).max(12).optional(),
      taskIds: z.array(id).max(24).optional(), routineIds: z.array(id).max(24).optional() }).strict(), annotations: write,
  }, ({ id: outcomeId, ...changes }) => reply(() => journal.commit((append) => {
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
    if (input.outcomeId) checkGoal(input.outcomeId);
    const routineId = stableId("automation", input);
    const saved = database.getRoutine(routineId);
    if (saved) return { routine: saved };
    const routine = routines.createRoutine({ ...input, agentId: run.agentId }, routineId);
    announce(append, stableId("automation-notice", routineId), { routineId }, routine.title);
    return { routine };
  })));
}
