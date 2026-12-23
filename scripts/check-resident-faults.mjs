import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "resident-check-"));
try {
  for (const fault of ["missing-evidence", "duplicate-write"]) {
    const run = spawnSync(
      process.execPath,
      ["scripts/test-resident.mjs", "--fault", fault, "--output", dir],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    const rows = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
    assert.deepEqual(
      rows
        .filter((r) => r.status === "fail")
        .map((r) => [r.caseId, r.firstDivergence]),
      [["B-memory", fault]],
    );
    assert.ok(readFileSync(join(dir, "summary.md"), "utf8").includes(fault));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
