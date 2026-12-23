import { historicalText } from "./run-history.js";
import { createHash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { encodePromptData } from "@entra/cognition";
import { threadHistoryRoles, type EntraDatabase } from "@entra/storage";

const categories = ["goal", "constraint", "decision", "progress", "evidence", "pending"] as const;
type Category = typeof categories[number];
export interface SummaryEntry { category: Category; text: string; messageIds: string[] }
interface SourceMessage { id: string; seq: number; role: string; content: string }
interface SummarySnapshot {
  through_seq: number; source_hash: string; summary: string;
}
export interface ThreadSummary { throughSeq: number; throughMessageId: string; entries: SummaryEntry[] }
export interface ThreadSummaryInput { previous: SummaryEntry[]; messages: SourceMessage[] }
export type ThreadSummarizer = (input: ThreadSummaryInput) => Promise<unknown>;

const recentCount = 12;
const compactionBytes = 32 * 1024;
const sourceBytes = 24 * 1024;
const summaryBytes = 6 * 1024;
const summaryEntries = 12;
const kinds: readonly [Category, RegExp][] = [
  ["pending", /待办|还需要|尚未|未完成|\b(?:pending|todo|blocked|remaining)\b/iu],
  ["constraint", /必须|不得|约束|\b(?:must|required|constraint)\b/iu],
  ["decision", /约定|决定|\b(?:agreed|decided|decision)\b/iu],
  ["evidence", /通过|失败|文件|测试|\b(?:passed|failed|test|commit)\b/iu],
  ["goal", /目标|计划|\b(?:goal|objective|plan)\b/iu],
];

export class ThreadCompactions {
  private readonly jobs = new Map<string, Promise<void>>();

  constructor(private readonly database: EntraDatabase, private readonly summarize?: ThreadSummarizer) {}

  schedule(threadId: string, scopeKey: string, floor: number, underPressure: boolean): void {
    if (this.jobs.has(threadId)) return;
    const job = yieldTurn().then(() => this.compact(threadId, scopeKey, floor, underPressure))
      .catch((error: unknown) => console.error("Could not build a thread continuation summary", error))
      .finally(() => this.jobs.delete(threadId));
    this.jobs.set(threadId, job);
  }

  async settle(): Promise<void> {
    await Promise.allSettled(this.jobs.values());
  }

  read(threadId: string, scopeKey: string, floor: number, before = Number.MAX_SAFE_INTEGER): ThreadSummary | undefined {
    const snapshots = this.database.sqlite.prepare(`
      SELECT through_seq, source_hash, summary FROM thread_compactions
      WHERE thread_id = ? AND scope_key = ? AND history_floor = ? AND through_seq <= ? ORDER BY through_seq DESC
    `).iterate(threadId, scopeKey, floor, before) as Iterable<SummarySnapshot>;
    const endpoint = this.database.sqlite.prepare("SELECT id FROM messages WHERE conversation_id = ? AND seq = ?");
    for (const saved of snapshots) {
      if (saved.source_hash !== this.hash(threadId, floor, saved.through_seq)) continue;
      const message = endpoint.get(threadId, saved.through_seq);
      if (typeof message?.id === "string") {
        return { throughSeq: saved.through_seq, throughMessageId: message.id, entries: JSON.parse(saved.summary) as SummaryEntry[] };
      }
    }
    return undefined;
  }

  inherit(threadId: string, scopeKey: string, summary: ThreadSummary, sources: Map<string, string>): void {
    const entries = summary.entries.flatMap((entry) => {
      const messageIds = entry.messageIds.flatMap((id) => sources.get(id) ?? []);
      return messageIds.length ? [{ ...entry, messageIds }] : [];
    });
    if (!entries.length) return;
    const through = this.database.getMessage(sources.get(summary.throughMessageId) ?? "")?.seq;
    if (!through) return;
    this.write(threadId, scopeKey, 0, through, this.hash(threadId, 0, through), entries);
  }

  transfer(threadId: string, from: string, to: string): void {
    if (from !== to) this.database.sqlite.prepare("UPDATE OR REPLACE thread_compactions SET scope_key = ? WHERE thread_id = ? AND scope_key = ?")
      .run(to, threadId, from);
  }

  private async compact(threadId: string, scopeKey: string, floor: number, underPressure: boolean): Promise<void> {
    const boundary = this.database.sqlite.prepare(`
      SELECT seq FROM messages WHERE conversation_id = ? AND seq > ? AND ${threadHistoryRoles} AND (content <> '' OR json_array_length(artifacts)>0)
      ORDER BY seq DESC LIMIT 1 OFFSET ?
    `).get(threadId, floor, recentCount);
    if (typeof boundary?.seq !== "number") return;
    const previous = this.read(threadId, scopeKey, floor, boundary.seq);
    const from = previous?.throughSeq ?? floor;
    const count = this.database.sqlite.prepare(`
      SELECT count(*) AS count, sum(length(CAST(content AS BLOB))) AS bytes
      FROM messages WHERE conversation_id = ? AND seq > ? AND seq <= ? AND ${threadHistoryRoles}
    `).get(threadId, from, boundary.seq);
    if (Number(count?.count) < (previous ? 8 : 1) || (!underPressure && Number(count?.bytes) < compactionBytes)) return;

    const allowed: SourceMessage[] = [];
    let remaining = sourceBytes;
    const rows = this.database.sqlite.prepare(`
      SELECT id, seq, role, substr(${historicalText}, 1, 3000) AS content FROM messages
      WHERE conversation_id = ? AND seq > ? AND seq <= ? AND ${threadHistoryRoles} AND (content <> '' OR json_array_length(artifacts)>0)
      ORDER BY seq
    `).iterate(threadId, from, boundary.seq) as Iterable<SourceMessage>;
    for (const row of rows) {
      const size = Buffer.byteLength(encodePromptData(row));
      if (size > remaining) break;
      remaining -= size;
      allowed.push(row);
    }
    if (!allowed.length) return;
    const through = allowed.at(-1)!.seq;
    const sourceHash = this.hash(threadId, floor, through);
    const input = { previous: previous?.entries ?? [], messages: allowed };
    let proposed: SummaryEntry[] | undefined;
    if (this.summarize) {
      try {
        proposed = this.validate(await this.summarize(input), input);
      } catch (error) {
        console.error("Could not obtain a model summary for this thread", error);
      }
    }
    // An incremental answer may only describe the new range. Omission alone
    // cannot supersede an earlier constraint. An explicit citation can.
    const next = proposed ?? this.localSummary(input);
    const cited = new Set(next.flatMap(entry => entry.messageIds));
    const retained = input.previous.filter(entry => entry.category === "constraint" &&
      !entry.messageIds.some(id => cited.has(id)));
    const entries = this.fit([...retained, ...next]);
    // Keep the old boundary if there is no room to represent any new source.
    if (!entries.some(entry => entry.messageIds.some(id => allowed.some(row => row.id === id)))) return;
    if (!entries.length) return;
    this.database.transaction(() => {
      const baseline = this.database.sqlite.prepare(`
        SELECT access_key, history_after_seq FROM cognition_prompt_baselines WHERE conversation_id = ?
      `).get(threadId);
      if (baseline?.access_key !== scopeKey || baseline.history_after_seq !== floor || this.hash(threadId, floor, through) !== sourceHash) return;
      this.write(threadId, scopeKey, floor, through, sourceHash, entries);
    });
  }

  private validate(value: unknown, input: ThreadSummaryInput): SummaryEntry[] | undefined {
    if (!value || typeof value !== "object" || !("entries" in value) || !Array.isArray(value.entries)) return;
    const known = new Set([...input.messages.map(({ id }) => id), ...input.previous.flatMap(({ messageIds }) => messageIds)]);
    const entries: SummaryEntry[] = [];
    for (const entry of value.entries.slice(0, summaryEntries)) {
      if (!entry || !categories.includes(entry.category) || typeof entry.text !== "string" ||
          !entry.text.trim() || !Array.isArray(entry.messageIds) || !entry.messageIds.length ||
          entry.messageIds.some((id: unknown) => typeof id !== "string" || !known.has(id))) return;
      entries.push({ category: entry.category, text: entry.text.trim().slice(0, 1000), messageIds: entry.messageIds.slice(0, 8) });
    }
    return entries.length ? entries : undefined;
  }

  private localSummary({ previous, messages }: ThreadSummaryInput): SummaryEntry[] {
    return [...messages].reverse().map(({ id, content }) => {
      const lines = content.trim().split(/[\r\n]+|(?<=[。！？])|(?<=[.!?])\s+/u);
      const selected = kinds.find(([, pattern]) => lines.some((line) => pattern.test(line)));
      const text = (selected ? lines.find((line) => selected[1].test(line))! : lines[0]).trim().slice(0, 400);
      return { category: selected?.[0] ?? "progress", text, messageIds: [id] } satisfies SummaryEntry;
    }).concat(previous).sort((left, right) =>
      Number(left.category === "progress") - Number(right.category === "progress"));
  }

  private fit(entries: SummaryEntry[]): SummaryEntry[] {
    const kept: SummaryEntry[] = [];
    let remaining = summaryBytes;
    for (const item of entries) {
      const size = Buffer.byteLength(encodePromptData(item)) + 1;
      if (!item.text || size > remaining) continue;
      kept.push(item);
      remaining -= size;
      if (kept.length === summaryEntries) break;
    }
    return kept;
  }

  private hash(threadId: string, floor: number, through: number): string {
    const digest = createHash("sha256");
    const rows = this.database.sqlite.prepare(`
      SELECT id, seq, role, ${historicalText} AS content FROM messages WHERE conversation_id = ? AND seq > ? AND seq <= ?
      AND ${threadHistoryRoles} ORDER BY seq
    `).iterate(threadId, floor, through);
    for (const row of rows) digest.update(JSON.stringify(row)).update("\n");
    return digest.digest("hex");
  }

  private write(threadId: string, scope: string, floor: number, through: number, sourceHash: string, entries: SummaryEntry[]): void {
    this.database.sqlite.prepare(`
      INSERT INTO thread_compactions (thread_id, scope_key, history_floor, through_seq, source_hash, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id, scope_key, history_floor, through_seq) DO UPDATE SET
      source_hash = excluded.source_hash, summary = excluded.summary, created_at = excluded.created_at
    `).run(threadId, scope, floor, through, sourceHash, JSON.stringify(entries), new Date().toISOString());
  }
}
