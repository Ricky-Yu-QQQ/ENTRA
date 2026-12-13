import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const globalInstructionFiles = ["AGENTS.md", "AGENTS.override.md", "Agents.md", "AGENT.md", "CLAUDE.md",
  "Claude.md", "CLAUDE.local.md"];
const userInstructionPaths = (home: string) => [
  ...globalInstructionFiles.map((name) => join(home, name)),
  ...[".agents", ".claude", ".cursor"].map((name) => join(home, name)),
];

export function isWithin(path: string, root: string): boolean {
  const child = relative(root, path);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

export function protectedHostPaths(home: string): string[] {
  return [...new Set([
    ...[".ssh", ".aws", ".codex", ".grok", ".gemini"].map((name) => join(home, name)),
    ...userInstructionPaths(home),
    hostRunnerHome(home, "codex"),
    hostRunnerHome(home, "grok"),
    join(resolve(process.env.XDG_DATA_HOME || join(home, ".local", "share")), "opencode"),
  ])];
}

export function runtimeInstructionPaths(home: string, provider: "codex" | "grok"): string[] {
  return [
    ...userInstructionPaths(home),
    join(home, "skills"),
    ...(provider === "grok" ? [join(home, "rules")] : ["/etc/codex/skills"]),
  ];
}

export function hostRunnerHome(home: string, provider: "codex" | "grok"): string {
  const configured = provider === "codex" ? process.env.CODEX_HOME : process.env.GROK_HOME;
  return resolve(configured || join(home, `.${provider}`));
}

/** Resolve aliases even when the final path has yet to be created. */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    return join(canonicalPath(parent), basename(absolute));
  }
}
