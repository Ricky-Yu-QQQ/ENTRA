import type { DatabaseSync } from "node:sqlite";

// Rebuildable data only. Never write peer messages into the local conversation or journal.
export class PeerChatCache {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS peer_chat_cache (
      workspace TEXT NOT NULL, host TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
      value TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(workspace, host, kind, key)
    )`);
  }

  read(workspace: string, host: string, kind: string, key: string): unknown {
    const row = this.db.prepare("SELECT value FROM peer_chat_cache WHERE workspace=? AND host=? AND kind=? AND key=?")
      .get(workspace, host, kind, key);
    if (typeof row?.value !== "string") return;
    try { return JSON.parse(row.value); } catch { return; }
  }

  write(workspace: string, host: string, kind: "history" | "trace" | "index" | "usage", key: string, data: unknown) {
    const value = JSON.stringify(data);
    const bytes = Buffer.byteLength(value);
    const limit = (kind === "trace" ? 64 : kind === "history" ? 32 : kind === "index" ? 8 : 4) * 1024 * 1024;
    if (bytes > limit / 2) return;
    this.db.prepare("INSERT OR REPLACE INTO peer_chat_cache VALUES (?,?,?,?,?,?)")
      .run(workspace, host, kind, key, value, bytes);
    this.db.prepare(`DELETE FROM peer_chat_cache WHERE rowid IN (
      SELECT id FROM (SELECT rowid AS id, sum(bytes) OVER (ORDER BY rowid DESC) AS total
      FROM peer_chat_cache WHERE kind=?) WHERE total > ?
    )`).run(kind, limit);
  }

  delete(workspace: string, host: string, kind: string, key: string) {
    this.db.prepare("DELETE FROM peer_chat_cache WHERE workspace=? AND host=? AND kind=? AND key=?")
      .run(workspace, host, kind, key);
  }

  clearScope(kind: string, scope: string) {
    const prefix = scope + ":";
    this.db.prepare("DELETE FROM peer_chat_cache WHERE kind=? AND substr(key, 1, length(?))=?")
      .run(kind, prefix, prefix);
  }

  clear(host?: string) {
    if (host) this.db.prepare("DELETE FROM peer_chat_cache WHERE host=?").run(host);
    else this.db.exec("DELETE FROM peer_chat_cache");
  }
}
