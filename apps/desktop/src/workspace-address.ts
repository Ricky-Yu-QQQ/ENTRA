import { parseWorkspaceItemId, workspaceItemId, type Agent, type WorkspaceHost, type WorkspaceSelection } from "@entra/contracts";

export type WorkspaceDirectory = {
  hostId: string;
  workspaceId: string;
  accessScope?: string;
  mesh?: true;
  shared?: boolean;
  hosts: (WorkspaceHost & { agents: Agent[] })[];
  selection: WorkspaceSelection | null;
};

let localHostId = "";
export function setLocalWorkspaceHost(id: string) {
  localHostId = id;
}

export function workspaceAddress(hostId: string, id: string) {
  return hostId === localHostId ? id : workspaceItemId(hostId, id);
}

const bodyRoutes = new Set(["agentId", "conversationId"]);
const referenceFields = new Set([
  "agentId", "authorAgentId", "leadAgentId", "peerAgentId", "conversationId", "peerConversationId", "peerMessageId",
  "runId", "expectedRunId", "activeRunId", "traceRunId", "taskId", "approvalId", "outcomeId", "routineId", "channelId",
  "spaceId", "parentThreadId", "branchMessageId", "replyToMessageId", "targetMessageId",
  "targetRunId", "messageId", "editableMessageId", "focusMessageId",
]);
const referenceLists = new Set(["memberIds", "targetAgentIds", "waitingConversationIds", "artifactIds", "taskIds", "routineIds", "unavailableConversationIds"]);
const idMaps = new Set(["notifications", "previews", "replySeqs", "replyParts", "replyPositions", "replyTargets", "traceRefs", "promptFailures", "usages"]);
const opaqueFields = new Set([
  "a2uiSurfaces", "surface", "args", "output", "parameters", "interaction", "availableDecisions", "traceSteps", "avatarDesign", "cloudIdentity",
]);

export function routedRequest(resource: string, body: unknown) {
  // Connector grants and rules are local replica edits, including for offline Bots.
  if (resource.startsWith("connectors/")) return { resource, body };
  const [path, query = ""] = resource.split("?", 2);
  const segments = path.split("/");
  // The daemon translates channel members relative to the owning host.
  if (segments[0] === "channels") return { resource, body };
  const params = new URLSearchParams(query);
  const fields = body && typeof body === "object" && !Array.isArray(body) ? Object.entries(body) : [];
  const bodyScope = fields.flatMap(([key, value]) => bodyRoutes.has(key) || (path === "message-files" || path === "message-files/streams") && key === "messageId" ? [value] : []);
  const scope = [...segments, ...params.values(), ...bodyScope]
    .map(parseWorkspaceItemId).find(Boolean);
  if (!scope) return { resource, body };
  const unqualify = (value: unknown): unknown => {
    const address = parseWorkspaceItemId(value);
    return address?.hostId === scope.hostId ? address.id : value;
  };
  for (const [key, value] of params) params.set(key, String(unqualify(value)));
  const supplied = fields.length ? Object.fromEntries(fields.map(([key, value]) => [key,
    referenceFields.has(key) ? unqualify(value) : referenceLists.has(key) && Array.isArray(value) ? value.map(unqualify) : value])) : body;
  const url = segments.map(unqualify).join("/") + (params.size ? "?" + params.toString() : "");
  return { hostId: scope.hostId, resource: url, body: supplied };
}

export function addressWorkspaceData<T>(hostId: string, value: T): T {
  const qualify = (value: unknown): unknown => {
    if (typeof value !== "string") return value;
    const address = parseWorkspaceItemId(value);
    return address ? workspaceAddress(address.hostId, address.id) : workspaceAddress(hostId, value);
  };
  const visit = (value: unknown, parent?: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => visit(item, parent));
    if (!value || typeof value !== "object") return value;
    const fields = value as Record<string, unknown>;
    if (parent && idMaps.has(parent)) return Object.fromEntries(Object.entries(fields).map(([id, item]) => [qualify(id), parent === "notifications" || parent === "replyTargets" ? visit(item) : item]));
    const recordId = "agentId" in fields || "authorAgentId" in fields || "conversationId" in fields || "mimeType" in fields || "spaceId" in fields ||
      "workspacePath" in fields || "leadAgentId" in fields || "taskId" in fields || "runId" in fields ||
      "seq" in fields && ("type" in fields || "role" in fields) ||
      parent === "participants" || parent === "sender" || parent === "recipient" || parent === "outcomes";
    return Object.fromEntries(Object.entries(fields).map(([key, item]) => {
      if (key === "id" && recordId && !("cancellationPending" in fields) || referenceFields.has(key)) return [key, qualify(item)];
      if (referenceLists.has(key) && Array.isArray(item)) return [key, item.map(qualify)];
      return [key, opaqueFields.has(key) ? item : visit(item, key)];
    }));
  };
  return visit(value) as T;
}

export function isLocalWorkspaceHost(hostId: string): boolean {
  return hostId === localHostId;
}
