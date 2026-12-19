import { execFileSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const repo = "Ricky-Yu-QQQ/ENTRA";
function gh(...args) {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8", timeout: 30000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const status = /HTTP (\d{3})/.exec(error.stderr ?? "")?.[1];
    throw new Error("gh failed: " + (error.code ?? (status ? "HTTP " + status : "exit " + error.status)));
  }
}
function api(path) {
  return JSON.parse(gh("api", "repos/" + repo + "/actions/" + path));
}
export function excerpt(log) {
  const lines = stripVTControlCharacters(log).split(/\r?\n/)
    .map(line => line.replace(/^\S+Z\s+/, "").trim())
    .filter(line => line && !/^(?:[✓✔]|(?:Compiling|Downloaded) \S+|test .* \.\.\. ok$)/.test(line) && !/password|token|secret|authorization|private.key|gh[pousr]_|github_pat_|https?:\/\/\S+[@?]|::add-mask|cookie/i.test(line));
  const errors = lines.filter(line => /##\[error\]|\berror[: ]|^fail\b|^failed|\bexception\b|assertionerror|panic|expected:|not ok|fatal|^[✖×❯]|^at .*?\.(?:ts|mjs|js|tsx):\d+/i.test(line));
  return [...new Set((errors.length ? errors : lines.slice(-5)).map(line => line.slice(0, 240)))].slice(0, 10).join("\n") || "No safe excerpt";
}
export async function run([mode, id, sha, ...extra], read = api, pause = sleep, print = console.log) {
  if (!/^[1-9]\d*$/.test(id) || extra.length || !["status", "watch", "logs"].includes(mode)
    || (mode === "logs" ? sha !== undefined : !/^[a-f0-9]{40}$/.test(sha))) {
    throw new Error("Usage: status|watch RUN_ID FULL_SHA or logs JOB_ID");
  }
  if (mode === "logs") {
    print(excerpt(gh("api", "--allow-escape-sequences", "repos/" + repo + "/actions/jobs/" + id + "/logs")));
    return 0;
  }
  const end = Date.now() + 3600000;
  for (;;) {
    const info = read("runs/" + id);
    if (info.head_sha !== sha || String(info.id) !== id) throw new Error("Run or SHA mismatch");
    const done = info.status === "completed";
    if (done || mode === "status" || Date.now() >= end) {
      print([info.name, sha, info.status, info.conclusion, info.html_url].join(" "));
      if (!done) return 3;
      if (info.conclusion === "success") return 0;
      const { jobs } = read("runs/" + id + "/jobs?per_page=100");
      for (const job of jobs.filter(j => !["skipped", "success"].includes(j.conclusion)).slice(0, 8)) {
        print([job.id, job.name, job.conclusion, job.steps?.find(s => s.conclusion === "failure")?.name].join(" ").slice(0, 240));
      }
      return 1;
    }
    await pause(30000);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await run(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
