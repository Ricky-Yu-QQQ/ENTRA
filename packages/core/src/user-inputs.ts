import type { DatabaseSync } from "node:sqlite";

// Sequence allocation and the durable input reservation share a transaction.
// A retry never moves the watermark, even across daemon restarts.
export class UserInputs {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS user_input_seq(
     seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation TEXT NOT NULL, request TEXT NOT NULL,
     UNIQUE(conversation,request));
     CREATE INDEX IF NOT EXISTS input_order ON user_input_seq(conversation,seq)`);
  }
  record(conversation: string, request: string) {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO user_input_seq(conversation,request) VALUES(?,?)",
      )
      .run(conversation, request);
    return Number(
      this.db
        .prepare(
          "SELECT seq FROM user_input_seq WHERE conversation=? AND request=?",
        )
        .get(conversation, request)!.seq,
    );
  }
  latest(conversation: string) {
    return Number(
      this.db
        .prepare(
          "SELECT max(seq) AS n FROM user_input_seq WHERE conversation=?",
        )
        .get(conversation)?.n ?? 0,
    );
  }
  current(conversation: string, authorizedUserSeq: number) {
    return authorizedUserSeq === this.latest(conversation);
  }
}
