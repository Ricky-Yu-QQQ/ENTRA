import { encodePromptData } from "@entra/cognition";
import type { TaskRun } from "@entra/contracts";
import type { EntraDatabase } from "@entra/storage";
import type { ThreadSummary } from "./thread-compactions.js";

export const historicalText = `CASE WHEN json_array_length(artifacts)>0 THEN
  coalesce((SELECT json_group_array(json_object('id',json_extract(value,'$.id'),'name',json_extract(value,'$.name')))
  FROM json_each(messages.artifacts)), '[]') || char(10) || content ELSE content END`;
const recentLimit = 12;
const summaryLimit = 8;
const summaryBudget = 4 * 1024;
const decision = /必须|验收|约定|决定|定为|约束|\b(?:must|required|agreed|decided|acceptance|constraint)\b/iu;
const pending = /待办|待验证|尚未|未完成|还需要|阻塞|\b(?:pending|blocked|remaining|todo|still need)\b/iu;
interface HistoryExcerpt {
  messageId: string;
  seq: number;
  role: "user" | "assistant" | "system";
  excerpt: string;
}

interface HistoryCheckpoint {
  history_after_seq: number;
  before_seq: number;
  source_ids: string;
}

export class RunHistory {
  constructor(private readonly database: EntraDatabase) {
    database.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS cognition_history_checkpoints (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        history_after_seq INTEGER NOT NULL,
        before_seq INTEGER NOT NULL,
        source_ids TEXT NOT NULL
      )
    `);
  }

  recover(
    run: TaskRun, input: string, historyAfterSeq: number, verifiedScope: boolean, deliveredReplyIds?: ReadonlySet<string>,
    compacted?: ThreadSummary,
  ): string {
    return this.database.transaction(() => {
      const continuation = verifiedScope ? compacted : undefined;
      const olderFloor = continuation?.throughSeq ?? historyAfterSeq;
      const historyFilter = this.database.threadHistoryFilter("messages");
      const recent = this.database.sqlite.prepare(`
        SELECT id AS messageId, seq, role, substr(${historicalText}, 1, 1000) AS excerpt
        FROM messages
        WHERE conversation_id = ? AND run_id IS NOT ? AND seq > ?
          AND ${historyFilter} AND (content <> '' OR json_array_length(artifacts)>0)
        ORDER BY seq DESC LIMIT ?
      `).all(run.conversationId, run.id, olderFloor, recentLimit) as unknown as HistoryExcerpt[];
      if (!recent.length && !continuation) return input;

      const beforeSeq = recent.at(-1)?.seq;
      const summary = verifiedScope && beforeSeq !== undefined && beforeSeq > olderFloor + 1
        ? this.summarize(run, olderFloor, beforeSeq) : [];
      const outstanding = (message: HistoryExcerpt) => !deliveredReplyIds?.has(message.messageId);
      return [
        "<conversation_recovery>",
        encodePromptData({ ...(continuation && { continuation }), summary: summary.filter(outstanding),
          recent: recent.reverse().filter(outstanding).map((message) =>
          message.seq > historyAfterSeq ? message : { role: message.role, excerpt: message.excerpt }) }),
        "</conversation_recovery>",
        "",
        "Current user request:",
        input,
      ].join("\n");
    });
  }

  private summarize(run: TaskRun, historyAfterSeq: number, beforeSeq: number): HistoryExcerpt[] {
    const { sqlite } = this.database;
    const checkpoint = sqlite.prepare(`
      SELECT history_after_seq, before_seq, source_ids FROM cognition_history_checkpoints WHERE conversation_id = ?
    `).get(run.conversationId) as HistoryCheckpoint | undefined;
    const reusable = checkpoint?.history_after_seq === historyAfterSeq && checkpoint.before_seq <= beforeSeq;
    const prior: string[] = reusable ? JSON.parse(checkpoint.source_ids) : [];
    const historyFilter = this.database.threadHistoryFilter("messages");
    const readPrior = sqlite.prepare(`
      SELECT id AS messageId, seq, role, substr(${historicalText}, 1, 4000) AS excerpt
      FROM messages WHERE id = ? AND conversation_id = ? AND seq > ? AND seq < ? AND run_id IS NOT ?
        AND ${historyFilter} AND (content <> '' OR json_array_length(artifacts)>0)
    `);
    const previous = prior.flatMap((id) => {
      const row = readPrior.get(id, run.conversationId, historyAfterSeq, beforeSeq, run.id) as HistoryExcerpt | undefined;
      return row ? [row] : [];
    });

    const fromSeq = reusable && previous.length === prior.length ? checkpoint.before_seq : historyAfterSeq + 1;
    const incoming = sqlite.prepare(`
      SELECT id AS messageId, seq, role, substr(${historicalText}, 1, 4000) AS excerpt
      FROM messages WHERE conversation_id = ? AND seq >= ? AND seq < ? AND run_id IS NOT ?
        AND ${historyFilter} AND (content <> '' OR json_array_length(artifacts)>0)
      ORDER BY seq ASC
    `).iterate(run.conversationId, fromSeq, beforeSeq, run.id) as unknown as Iterable<HistoryExcerpt>;
    const selected = new Map<string, ReturnType<typeof summarizeMessage>>();
    // Keep the first visible user instruction even when many later messages tie on score.
    let retainedFirstUser = false;
    const consider = (row: HistoryExcerpt) => {
      const candidate = summarizeMessage(row);
      if (row.role === "user" && !retainedFirstUser && candidate.message.excerpt) {
        candidate.score += 8;
        retainedFirstUser = true;
      }
      if (!candidate.message.excerpt) return;
      selected.set(row.messageId, candidate);
      if (selected.size > summaryLimit) {
        const last = [...selected.values()].sort(compareSummaries).at(-1)!;
        selected.delete(last.message.messageId);
      }
    };
    previous.forEach(consider);
    for (const row of incoming) consider(row);

    sqlite.prepare(`
      INSERT INTO cognition_history_checkpoints (conversation_id, history_after_seq, before_seq, source_ids)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (conversation_id) DO UPDATE SET history_after_seq = excluded.history_after_seq,
        before_seq = excluded.before_seq, source_ids = excluded.source_ids
    `).run(run.conversationId, historyAfterSeq, beforeSeq, JSON.stringify([...selected.keys()]));

    let remaining = summaryBudget - 2;
    const result: HistoryExcerpt[] = [];
    for (const { message } of [...selected.values()].sort(compareSummaries)) {
      const size = Buffer.byteLength(encodePromptData(message)) + Number(result.length > 0);
      if (size > remaining) continue;
      result.push(message);
      remaining -= size;
    }
    return result.sort((left, right) => left.seq - right.seq);
  }
}

function summarizeMessage(message: HistoryExcerpt) {
  const lines = message.excerpt.trim().split(/[\r\n]+|(?<=[。！？])|(?<=[.!?])\s+/u);
  const chosen = lines.find((line) => decision.test(line)) ?? lines.find((line) => pending.test(line)) ?? lines[0];
  const score = (decision.test(chosen) ? 4 : pending.test(chosen) ? 2 : 0) + Number(message.role === "user");
  const excerpt = Array.from(chosen.trim()).slice(0, 320).join("");
  return { message: { ...message, excerpt }, score };
}

function compareSummaries(left: ReturnType<typeof summarizeMessage>, right: ReturnType<typeof summarizeMessage>) {
  return right.score - left.score || right.message.seq - left.message.seq;
}
