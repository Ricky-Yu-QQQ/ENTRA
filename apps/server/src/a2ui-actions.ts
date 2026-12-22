import { randomUUID } from "node:crypto";
import {
  a2uiId, isBoundedA2uiJson, MessageSchema, validateA2uiSurface, type A2uiAction, type A2uiSurface, type Message,
} from "@entra/contracts";
import { EventJournal, ServiceError, type AppendEvent } from "@entra/core";
import type { EntraDatabase, LocalFileStore } from "@entra/storage";

interface SurfaceInstance {
  surface: A2uiSurface;
  instanceKey: string;
  message?: Message;
  runId?: string | null;
}

type Followup = { taskId: string; runId?: string; queued?: true };

export class A2uiActionJournal extends EventJournal {
  constructor(private readonly storage: EntraDatabase, files: LocalFileStore) {
    super(storage, files);
    storage.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS a2ui_submissions (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        instance_id TEXT NOT NULL,
        surface_id TEXT NOT NULL,
        followup_task_id TEXT NOT NULL REFERENCES ${storage.unified ? "turn_metadata" : "tasks"}(id),
        action TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        UNIQUE (conversation_id, instance_id, surface_id)
      )
    `);
  }

  submit(conversationId: string, input: A2uiAction, dispatch: (prompt: string, sourceRunId?: string | null) => Followup): Followup {
    const action = bindAction(input);
    return this.commit((append) => {
      const conversation = this.storage.getConversation(conversationId);
      if (!conversation) throw new ServiceError(404, `Conversation ${conversationId} was not found`);
      const match = this.findSurface(conversationId, conversation.activeRunId, action);
      if (!match) throw new ServiceError(404, "A2UI surface instance was not found");
      const { surface, message, runId, instanceKey } = match;
      if (surface.submitted || this.isSubmitted(conversationId, instanceKey, surface.surfaceId)) {
        throw new ServiceError(409, "A2UI surface already submitted");
      }
      const defaults = authorizedPayload(surface, action);
      const payload = { ...defaults, ...action.payload };
      if (!isBoundedA2uiJson(payload) || !safeUrls(payload)) {
        throw new ServiceError(400, "A2UI action payload contains invalid data or URLs. URL fields require HTTP or HTTPS.");
      }

      const timestamp = new Date().toISOString();
      const envelope = {
        version: "v0.9.1",
        action: { name: action.actionName, surfaceId: surface.surfaceId, sourceComponentId: action.componentId,
          timestamp, context: payload },
      };
      let followup: Followup;
      try {
        followup = dispatch(`Submitted interface action:\n${JSON.stringify(envelope)}`, runId);
      } catch (cause) {
        if (cause instanceof ServiceError) throw cause;
        throw new ServiceError(503, "Could not dispatch the A2UI follow-up", { cause });
      }
      this.storage.sqlite.prepare(`
        INSERT INTO a2ui_submissions (conversation_id, instance_id, surface_id, followup_task_id, action, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(conversationId, instanceKey, surface.surfaceId, followup.taskId, JSON.stringify(envelope), timestamp);
      const submittedSurface = { ...surface, instanceKey, submitted: true };
      if (message) {
        this.storage.upsertMessage({
          ...message, a2uiSurfaces: message.a2uiSurfaces.map((entry) =>
            entry.surfaceId === surface.surfaceId ? submittedSurface : entry),
        });
      }
      const run = runId ? this.storage.getTaskRun(runId) : undefined;
      append({
        id: randomUUID(), type: "a2ui_surface", conversationId, runId, taskId: run?.taskId, createdAt: timestamp,
        payload: { action, surface: submittedSurface, instanceKey, ...(message && { messageId: message.id }) },
      });
      return followup;
    });
  }

  override commit<T>(write: (append: AppendEvent) => T): T {
    return super.commit((append) => write((event) => {
      if (!event.conversationId) return append(event);
      const markSubmitted = (surface: A2uiSurface) => {
        if (surface.instanceKey && !surface.submitted &&
            this.isSubmitted(event.conversationId!, surface.instanceKey, surface.surfaceId)) {
          return { ...surface, submitted: true };
        }
        return surface;
      };
      if (event.type === "a2ui_surface" && event.payload.surface) {
        const surface = event.payload.surface as A2uiSurface;
        return append({ ...event, payload: { ...event.payload, surface: markSubmitted(surface) } });
      }
      if (event.payload.message) {
        const message = MessageSchema.parse(event.payload.message);
        const surfaces = message.a2uiSurfaces.map(markSubmitted);
        if (surfaces.some((surface, index) => surface !== message.a2uiSurfaces[index])) {
          const updated = this.storage.upsertMessage({ ...message, a2uiSurfaces: surfaces });
          return append({ ...event, payload: { ...event.payload, message: updated } });
        }
      }
      return append(event);
    }));
  }

  private isSubmitted(conversationId: string, instanceKey: string, surfaceId: string): boolean {
    return !!this.storage.sqlite.prepare(`
      SELECT 1 FROM a2ui_submissions WHERE conversation_id = ? AND instance_id = ? AND surface_id = ?
    `).get(conversationId, instanceKey, surfaceId);
  }

  private findSurface(conversationId: string, activeRunId: string | null | undefined, action: A2uiAction): SurfaceInstance | undefined {
    const { surfaceId, instanceKey, targetMessageId, targetRunId } = action;
    if (activeRunId && !targetMessageId && (!targetRunId || targetRunId === activeRunId)) {
      const row = this.storage.sqlite.prepare(`
        SELECT id FROM task_events
        WHERE conversation_id = ? AND run_id = ? AND type = 'a2ui_surface'
          AND coalesce(json_extract(payload, '$.surface.surfaceId'), json_extract(payload, '$.surfaceId')) = ?
        ORDER BY seq DESC LIMIT 1
      `).get(conversationId, activeRunId, surfaceId);
      const event = typeof row?.id === "string" ? this.storage.getEvent(row.id) : undefined;
      const surface = validateA2uiSurface(event?.payload.surface);
      if (surface?.instanceKey && (!instanceKey || instanceKey === surface.instanceKey)) {
        return { surface, instanceKey: surface.instanceKey, runId: activeRunId };
      }
      if (event && !instanceKey) return;
    }

    const row = this.storage.sqlite.prepare(`
      SELECT messages.id FROM messages, json_each(messages.a2ui_surfaces) AS surface
      WHERE conversation_id = ? AND role = 'assistant' AND json_extract(surface.value, '$.surfaceId') = ?
        AND (? IS NULL OR messages.id = ?)
        AND (? IS NULL OR run_id = ?)
        AND (? IS NULL OR coalesce(json_extract(surface.value, '$.instanceKey'), messages.id) = ?)
      ORDER BY messages.seq DESC LIMIT 1
    `).get(conversationId, surfaceId, targetMessageId ?? null, targetMessageId ?? null,
      targetRunId ?? null, targetRunId ?? null, instanceKey ?? null, instanceKey ?? null);
    const message = typeof row?.id === "string" ? this.storage.getMessage(row.id) : undefined;
    const surface = validateA2uiSurface(message?.a2uiSurfaces.find((entry) => entry.surfaceId === surfaceId));
    if (message && surface) return { message, surface, instanceKey: surface.instanceKey ?? message.id, runId: message.runId };
  }
}

function bindAction(action: A2uiAction): A2uiAction {
  const { instanceKey, targetMessageId, targetRunId, ...payload } = action.payload;
  const bound = { ...action, payload };
  for (const [field, nested] of Object.entries({ instanceKey, targetMessageId, targetRunId }) as
    ["instanceKey" | "targetMessageId" | "targetRunId", unknown][]) {
    if (nested === undefined) continue;
    const value = a2uiId.safeParse(nested);
    if (!value.success || (action[field] !== undefined && action[field] !== value.data)) {
      throw new ServiceError(400, "Invalid A2UI surface binding");
    }
    bound[field] = value.data;
  }
  if (!isBoundedA2uiJson(payload) || !safeUrls(payload)) throw new ServiceError(400, "Invalid A2UI action payload");
  return bound;
}

function authorizedPayload(surface: A2uiSurface, action: A2uiAction): Record<string, unknown> {
  const components = new Map(surface.components.map((component) => [component.id, component]));
  const pending = [{ id: surface.rootId, formAction: undefined as unknown }];
  while (pending.length) {
    const { id, formAction } = pending.pop()!;
    const component = components.get(id);
    if (!component) continue;
    const { type, props } = component;
    const declared = props.actionName;
    const authorized = type === "Approval"
      ? (typeof declared === "string" ? declared === action.actionName : ["approve", "reject"].includes(action.actionName))
      : (type === "Button" || type === "Form") && (declared ?? (type === "Button" ? formAction : undefined)) === action.actionName;
    if (id === action.componentId && authorized) {
      const payload = props.payload;
      return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
    }
    if (type === "Card" || type === "Form") {
      for (const child of component.children ?? []) pending.push({ id: child, formAction: type === "Form" ? declared : formAction });
    }
  }
  throw new ServiceError(400, "A2UI component does not authorize this action");
}

const urlKeys = /^(?:urls?|href|uris?|links?|src|redirecturl|callbackurl)$/iu;
function safeUrls(value: unknown, isUrl = false): boolean {
  if (Array.isArray(value)) return value.every((item) => safeUrls(item, isUrl));
  if (isUrl) {
    if (typeof value !== "string" || /[\x00-\x20\x7f]/u.test(value)) return false;
    const url = URL.parse(value);
    return !!url?.hostname && (url.protocol === "http:" || url.protocol === "https:");
  }
  return value === null || typeof value !== "object" || Object.entries(value).every(([key, item]) =>
    safeUrls(item, urlKeys.test(key) || /(?:Url|URL|Uri|URI|Href|_url|_uri|_href)s?$/u.test(key)));
}
