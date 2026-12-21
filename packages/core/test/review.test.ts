import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { candidate, input, scope } from "./turn-runtime-fixture.js";
import { TurnScheduler } from "../src/turn-runtime.js";
import { WorkReview } from "../src/review.js";
const side = { ...scope, conversationId: "side" };
const other = { ...scope, conversationId: "other" };
function setup(db = candidate()) {
  const q = new TurnScheduler(db, () => true);
  const review = new WorkReview(
    q,
    (id, proof, outcome) =>
      proof === (outcome === "accepted" ? "ack-" : "unsent-") + id,
  );
  const claim = (s = scope) => q.claim(s, "worker", "p")!;
  return { db, q, review, claim };
}
it("creates from a hidden run, persists the original answer and closes only on verified delivery after a crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-"));
  try {
    const path = join(dir, "test");
    const { db, q, review: r, claim } = setup(candidate(path));
    q.enqueue({ ...input, source: "resume" });
    const start = claim();
    const id = r.start(start, side, "k", "Verify", "test");
    expect(r.start(start, side, "k", "Verify", "test")).toBe(id);
    expect(r.status(start, id).revision).toBe(1);
    q.finish(start, "complete");
    const work = claim(side);
    const body = "中".repeat(32000) + "\n";
    r.record(work, "answer", body);
    expect(db.prepare("SELECT status FROM business_tasks").get()?.status).toBe(
      "IN_PROGRESS",
    );
    expect(r.wake(scope)).toBeTruthy();
    expect(r.wake(scope)).toBeUndefined();
    const check = claim();
    expect(r.results(check)).toMatchObject([
      { taskId: id, body, messageId: "answer", revision: 1 },
    ]);
    const refs = [{ taskId: id, revision: 1, messageId: "answer" }];
    const key = r.prepare(check, refs, "Verified");
    expect(r.prepare(check, refs, "Verified")).toBe(key);
    expect(r.take(check, key)).toEqual({
      id: key,
      body: "Verified",
      conversationId: "main",
    });
    expect(() => r.close(check, key)).toThrow();
    db.close();
    const resumed = setup(new DatabaseSync(path));
    const service = resumed.review;
    expect(service.take(check, key)).toBeUndefined();
    expect(() => service.confirm(key, "wrong")).toThrow();
    service.confirm(key, "ack-" + key);
    service.close(check, key);
    service.close(check, key);
    expect(service.status(check, id).status).toBe("COMPLETED");
    expect(resumed.db.prepare("SELECT * FROM turns").all()).toHaveLength(3);
    expect(resumed.db.prepare("SELECT * FROM tasks").all()).toHaveLength(0);
    resumed.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("keeps stale answers as history, rejects cross-thread review and avoids auto-wake loops", () => {
  const { db, q, review: r, claim } = setup();
  q.enqueue(input);
  const start = claim();
  const id = r.start(start, side, "k", "Verify", "first");
  const first = claim(side);
  r.revise(start, id, 1, "second");
  expect(() => r.revise(start, id, 1, "race")).toThrow();
  r.record(first, "old", "v1");
  expect(r.wake(scope)).toBeUndefined();
  r.record(claim(side), "fresh", "v2");
  q.finish(start, "complete");
  q.enqueue({ ...input, ...other });
  const stranger = claim(other);
  expect(() => r.status(stranger, id)).toThrow();
  r.wake(scope);
  const check = claim();
  expect(r.results(check).map((x) => x.messageId)).toEqual(["fresh"]);
  expect(() =>
    r.prepare(check, [{ taskId: id, revision: 1, messageId: "old" }], "reply"),
  ).toThrow();
  r.end(check);
  expect(r.wake(scope)).toBeUndefined();
  expect(db.prepare("SELECT status FROM business_tasks").get()?.status).toBe(
    "FOR_REVIEW",
  );
  expect(db.prepare("SELECT * FROM work_results").all()).toHaveLength(2);
  db.close();
});
it("combines out-of-order results, fences cancelled revisions and preserves unrelated work", () => {
  const { q, db, review: r, claim } = setup();
  q.enqueue(input);
  const start = claim();
  const a = r.start(start, side, "a", "A", "check a");
  const b = r.start(start, other, "b", "B", "check b");
  r.record(claim(other), "b", "B");
  r.record(claim(side), "a", "A");
  q.finish(start, "complete");
  r.wake(scope);
  const check = claim();
  const refs = r.results(check).map(({ taskId, revision, messageId }) => ({
    taskId,
    revision,
    messageId,
  }));
  expect(refs.map((x) => x.taskId)).toEqual([b, a]);
  const key = r.prepare(check, refs, "combined");
  r.cancel(check, a, 1);
  expect(() => r.take(check, key)).toThrow();
  expect(r.status(check, b).status).toBe("IN_PROGRESS");
  expect(r.status(check, a).status).toBe("CANCELLED");
  const only = r.prepare(check, [refs[0]], "only B");
  expect(r.take(check, only)).toBeTruthy();
  r.confirm(only, "ack-" + only);
  r.close(check, only);
  expect(r.status(check, b).status).toBe("COMPLETED");
  db.close();
});

it("cancels queued and active work, ignores late output and keeps unrelated turns", () => {
  const { db, q, review: r, claim } = setup();
  q.enqueue(input);
  const main = claim();
  const first = r.start(main, side, "a", "one", "go");
  const queued = r.start(main, side, "b", "two", "go");
  const unrelated = r.start(main, side, "c", "three", "go");
  const worker = claim(side);
  r.cancel(main, queued, 1);
  r.cancel(main, first, 1);
  expect(() => r.record(worker, "late", "late")).toThrow();
  const next = claim(side);
  expect(q.inputs(next)[0].sourceId).toBe(unrelated);
  expect(r.wake(scope)).toBeUndefined();
  db.close();
});
it("exposes unhandled results even when a normal scheduler finish bypasses the review tool", () => {
  const { db, q, review: r, claim } = setup();
  q.enqueue(input);
  const main = claim();
  const id = r.start(main, side, "a", "one", "go");
  q.finish(main, "complete");
  r.record(claim(side), "report", "ok");
  r.wake(scope);
  q.finish(claim(), "complete");
  q.enqueue({ ...input, eventId: "user" });
  const later = claim();
  expect(r.status(later, id).status).toBe("FOR_REVIEW");
  expect(r.results(later)).toHaveLength(1);
  db.close();
});
it("delivers an accepted internal dependency once and retries only a provably unsent final answer", () => {
  const { db, q, review: r, claim } = setup();
  q.enqueue(input);
  const main = claim();
  const id = r.start(main, side, "a", "one", "go");
  q.finish(main, "complete");
  r.record(claim(side), "report", "artifact");
  r.wake(scope);
  const check = claim();
  const ref = { taskId: id, revision: 1, messageId: "report" };
  const b = r.handoff(check, ref, other, "b", "two", "use result");
  expect(r.status(check, id).status).toBe("COMPLETED");
  q.finish(check, "complete");
  const worker = claim(other);
  expect(q.inputs(worker)[1].body).toContain("artifact");
  r.record(worker, "final", "done");
  r.wake(scope);
  const finish = claim();
  const key = r.prepare(
    finish,
    [{ taskId: b, revision: 1, messageId: "final" }],
    "done",
  );
  r.take(finish, key);
  expect(() => r.retryDelivery(key, "untrusted")).toThrow();
  r.retryDelivery(key, "unsent-" + key);
  expect(r.take(finish, key)?.id).toBe(key);
  r.confirm(key, "ack-" + key);
  r.close(finish, key);
  expect(
    db.prepare("SELECT * FROM turns WHERE source='workspace'").all(),
  ).toHaveLength(2);
  db.close();
});

it("never starts a superseded queued revision or closes from a stale delivery receipt", () => {
  const { q, review: r, claim, db } = setup();
  q.enqueue(input);
  const origin = claim();
  const id = r.start(origin, side, "key", "build", "v1");
  r.revise(origin, id, 1, "v2");
  q.finish(origin, "complete");
  const worker = claim(side);
  expect(q.inputs(worker)[0].body).toBe("v2");
  r.record(worker, "m2", "output");
  r.wake(scope);
  const check = claim();
  const delivery = r.prepare(
    check,
    [{ taskId: id, revision: 2, messageId: "m2" }],
    "sent",
  );
  r.take(check, delivery);
  r.revise(check, id, 2, "v3");
  r.confirm(delivery, "ack-" + delivery);
  expect(() => r.close(check, delivery)).toThrow();
  expect(r.status(check, id)).toMatchObject({
    revision: 3,
    status: "IN_PROGRESS",
  });
  db.close();
});
it("does not publish stale content if an already prepared delivery is cancelled while its acknowledgement is missing", () => {
  const { q, review: r, claim, db } = setup();
  q.enqueue(input);
  const origin = claim();
  const a = r.start(origin, side, "a", "build", "v1");
  const b = r.start(origin, other, "b", "test", "v1");
  q.finish(origin, "complete");
  r.record(claim(side), "a", "first");
  r.record(claim(other), "b", "second");
  r.wake(scope);
  const check = claim();
  const refs = [
    { taskId: a, revision: 1, messageId: "a" },
    { taskId: b, revision: 1, messageId: "b" },
  ];
  const key = r.prepare(check, refs, "combined");
  r.take(check, key);
  r.cancel(check, a, 1);
  r.confirm(key, "ack-" + key);
  r.close(check, key);
  expect(r.status(check, b).status).toBe("COMPLETED");
  expect(r.status(check, a).status).toBe("CANCELLED");
  db.close();
});

it("archives only opted-in Bot workspaces after all deliveries settle", () => {
  const { db, q, review: r, claim } = setup();
  db.exec(`INSERT INTO conversation_spaces VALUES ('space');
 INSERT INTO conversation_threads(id,space_id,kind,workspace_origin,auto_archive) VALUES
 ('main','space','main',NULL,0),('side','space','side','bot',1),('other','space','side','user',0)`);
  q.enqueue(input);
  const main = claim();
  const ids = [side, side, other].map((s, i) =>
    r.start(main, s, "key" + i, "job", "check"),
  );
  q.finish(main, "complete");
  for (const [i, s] of [side, side, other].entries())
    r.record(claim(s), "result" + i, "ok");
  const archived = () =>
    db
      .prepare(
        "SELECT id FROM conversation_threads WHERE archived_at IS NOT NULL",
      )
      .all();
  expect(archived()).toEqual([]);
  r.wake(scope);
  const check = claim();
  ids.forEach((taskId, i) => {
    const key = r.prepare(
      check,
      [{ taskId, revision: 1, messageId: "result" + i }],
      "ok",
    );
    r.take(check, key);
    r.confirm(key, "ack-" + key);
    r.close(check, key);
    expect(archived()).toEqual(i === 0 ? [] : [{ id: "side" }]);
  });
  db.close();
});

it("withdraws a queued review when an intervening user revision supersedes its only result", () => {
  const { db, q, claim, review: r } = setup();
  q.enqueue(input);
  const original = claim();
  const id = r.start(original, side, "work", "check", "v1");
  q.finish(original, "complete");
  r.record(claim(side), "old", "v1 ready");
  r.wake(scope);
  q.enqueue({ ...input, eventId: "change", body: "v2", priority: "high" });
  const update = claim();
  r.revise(update, id, 1, "v2");
  q.finish(update, "complete");
  expect(claim()).toBeUndefined();
  db.close();
});
