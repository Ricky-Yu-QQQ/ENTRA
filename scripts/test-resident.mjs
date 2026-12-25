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
    "|Case|Status|Background calls|Next calls|Reported input|Uncached|Covered input|Output|Telemetry gap|Injected bytes|Evidence|Reason|",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map((r) =>
      [
        r.caseId,
        r.status,
        r.background.requests,
        r.nextTurn.requests,
        r.total.input,
        r.total.uncachedInput,
        r.total.coverage,
        r.total.output,
        r.total.gap ?? "",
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

// Keep the CLI fixture and paired daemons separate from simulated cost rows.
if (!values.fault && !values.scenario) {
  const scenarios = {
    peer: "lets a running Bot find and delegate",
    handoff: "delivers workspace reports together during active output",
    "idle-plain": "resident native idle compaction plain",
    "idle-memory": "resident native idle compaction memory",
    memory: "lists only verified adapters",
    isolation: "confines native memory jobs",
  };
  const file = dir + "/integration.json";
  rmSync(file, { force: true });
  const result = spawnSync(process.execPath, [
    "node_modules/vitest/vitest.mjs", "run", "--maxWorkers=1", "--reporter=json",
    ...["desktop", "background-waits", "memory-runtime", "isolated-codex"]
      .map(name => "apps/server/test/" + name + ".test.ts"),
    "-t", Object.values(scenarios).join("|"),
  ], {encoding: "utf8", maxBuffer: 8 * 1024 * 1024});
  const tests = JSON.parse(result.stdout).testResults.flatMap(r => r.assertionResults);
  const report = Object.entries(scenarios).map(([scenario, name]) => {
    const matches = tests.filter(t => t.title.startsWith(name));
    const skipped = scenario === "isolation" && process.platform !== "darwin";
    const status = skipped ? "skipped" :
      matches.length === (scenario === "handoff" ? 3 : 1) && matches.every(t => t.status === "passed") ? "passed" : "failed";
    return {scenario, status, mode: "fixture", skipReason: skipped ? "macOS sandbox required" : null};
  });
  writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
  console.table(report);
  if (result.status !== 0 || report.some(r => r.status === "failed")) process.exitCode = 1;
}
