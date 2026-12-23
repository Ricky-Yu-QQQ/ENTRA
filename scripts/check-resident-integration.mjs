import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const rows = JSON.parse(readFileSync("build/resident/integration.json", "utf8"));
for (const scenario of ["peer", "handoff", "idle-plain", "idle-memory", "memory"]) {
  assert.equal(rows.find(row => row.scenario === scenario)?.status, "passed", scenario);
}
assert.equal(rows.find(row => row.scenario === "isolation")?.status,
  process.platform === "darwin" ? "passed" : "skipped");
