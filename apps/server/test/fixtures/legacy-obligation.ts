import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { workspaceItemId, parseWorkspaceItemId } from "@entra/contracts";

// Insert a commitment made by an earlier writer. Only the daemon's actual
// queue, host transport and acknowledgement paths can deliver it.
export function seedObligation(
  root: string,
  host: string,
  input: {
    requestId: string;
    conversationId: string;
    target: string;
    message: string;
  },
  targetName = "Peer",
  origin?: { originRunId: string; sourceTaskId: string },
) {
  const sql = new DatabaseSync(join(root, "entra.sqlite"));
  try {
    const { requestId: id, conversationId, target, message } = input;
    const peer = parseWorkspaceItemId(target)!;
    const agent = sql
      .prepare(
        "SELECT a.id,a.name FROM agents a JOIN conversations c ON c.agent_id=a.id WHERE c.id=?",
      )
      .get(conversationId)!;
    const agentId = String(agent.id);
    const now = new Date().toISOString();
    const state = {
      id,
      conversationId,
      agentId,
      targetHostId: peer.hostId,
      targetAgentId: peer.id,
      sourceName: agent.name,
      targetName,
      message,
      status: "PENDING_DELIVERY",
      attemptCount: 0,
      cancellationPending: false,
      followUps: [],
      artifactIds: [],
      ancestors: [workspaceItemId(host, agentId)],
      expectsReply: true,
      ...origin,
      respondToReply: !!origin,
      updatedAt: now,
    };
    sql.exec("BEGIN IMMEDIATE");
    sql
      .prepare("INSERT INTO workspace_outgoing VALUES(?,?,?,?,?)")
      .run(id, conversationId, agentId, id, JSON.stringify(state));
    sql
      .prepare(
        `INSERT INTO messages(id,conversation_id,seq,role,content,created_at,assistant_interaction)
      SELECT ?,?,coalesce(max(seq),0)+1,'system',?,?,? FROM messages WHERE conversation_id=?`,
      )
      .run(
        randomUUID(),
        conversationId,
        message,
        now,
        JSON.stringify({
          requestId: id,
          workspaceDelegationId: id,
          kind: "sent",
          peerName: targetName,
          peerAgentId: target,
        }),
        conversationId,
      );
    sql.exec("COMMIT");
    return input;
  } finally {
    sql.close();
  }
}
