import test from "node:test";
import assert from "node:assert/strict";
import { run, excerpt } from "./ci.mjs";
const sha = "a".repeat(40);
const waiting = { id: 42, head_sha: sha, status: "queued" };
test("watch emits only the final result", async () => {
  const runs = [waiting, { ...waiting, status: "in_progress" }, { ...waiting, status: "completed", conclusion: "success" }];
  const output = [];
  assert.equal(await run(["watch", "42", sha], () => runs.shift(), async () => {}, line => output.push(line)), 0);
  assert.equal(output.length, 1);
  assert.match(output[0], /completed success/);
});
test("pending status, mismatched SHA and bad IDs are never success", async () => {
  assert.equal(await run(["status", "42", sha], () => waiting, undefined, () => {}), 3);
  await assert.rejects(run(["watch", "42", "b".repeat(40)], () => waiting), /mismatch/);
  await assert.rejects(run(["logs", "../1"]), /Usage/);
});
test("only unsuccessful jobs and first failing step", async () => {
  const output = [];
  assert.equal(await run(["watch", "42", sha], path => path.includes("jobs") ?
    { jobs: [{ conclusion: "success" }, { id: 77, name: "linux", conclusion: "failure", steps: [{ name: "test", conclusion: "failure" }] }] } :
    { ...waiting, status: "completed", conclusion: "failure" }, undefined, line => output.push(line)), 1);
  assert.deepEqual(output.slice(1), ["77 linux failure test"]);
});
test("bounded excerpt removes terminal codes, repeat lines and common secrets", () => {
  assert.equal(excerpt("✓ retries failed requests\nerror token=sample\n\u001b[31mfailed\u001b[0m\nfailed\nnoise"), "failed");
  assert.ok(excerpt(("error" + "x".repeat(400) + "\n").repeat(100)).length <= 240);
});
test("watch returns pending after the deadline without treating it as failure", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const output = [];
  assert.equal(await run(["watch", "42", sha], () => waiting,
    async () => t.mock.timers.tick(3600001), line => output.push(line)), 3);
  assert.equal(output.length, 1);
  assert.match(output[0], /queued/);
});
test("native failure excerpts show the failed case and source instead of Rust dependencies", () => {
  const log = ["Downloaded thiserror v2", "Compiling objc2-exception-helper", "test recovery_error ... ok",
    "✖ macOS batches two reports", "AssertionError: mismatch", "at TestContext (file:///apps/native-tests/run.mjs:686:10)"];
  assert.deepEqual(excerpt(log.join("\n")).split("\n"), log.slice(3));
});
