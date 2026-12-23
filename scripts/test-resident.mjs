import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";
const { values } = parseArgs({
  options: {
    fault: { type: "string" },
    output: { type: "string" },
    scenario: { type: "string" },
  },
});
if (values.scenario && values.scenario !== "idle-compaction")
  throw Error("Unknown resident scenario");
if (
  values.fault &&
  !["duplicate-write", "missing-evidence"].includes(values.fault)
)
  throw Error("Unknown replay fault");
const dir = values.output ?? "build/resident";
mkdirSync(dir, { recursive: true });
const output = dir + "/report.json";
rmSync(output, { force: true });
rmSync(dir + "/summary.md", { force: true });
const run = spawnSync(
  process.execPath,
  [
    "node_modules/vitest/vitest.mjs",
    "run",
    "packages/core/test/core.test.ts",
    "-t",
    "resident idle-compaction",
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      ENTRA_RESIDENT_REPORT: output,
      ENTRA_RESIDENT_FAULT: values.fault,
    },
  },
);
const rows = JSON.parse(readFileSync(output, "utf8"));
writeFileSync(
  dir + "/summary.md",
  [
    "# Simulated idle-compaction",
    "",
    "|Case|Status|Background calls|Next calls|Injected bytes|Evidence|Reason|",
    "|---|---|---|---|---|---|---|",
    ...rows.map((r) =>
      [
        r.caseId,
        r.status,
        r.background.requests,
        r.nextTurn.requests,
        r.injectedBytes,
        r.matchedEvidenceIds.join(","),
        r.skipReason ?? r.firstDivergence,
      ]
        .map((x) => x ?? "unknown")
        .join("|"),
    ),
  ].join("\n") + "\n",
);
if (
  run.status !== 0 ||
  rows.length !== 6 ||
  rows.some((r) => r.status === "fail")
)
  process.exitCode = 1;
