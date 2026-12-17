import type { TraceAction } from "@entra/contracts";
import { asArray, asString, record, type RpcRecord } from "./stdio-rpc.js";

type Kind = TraceAction["kind"];

// Display classification only. Never execute, expand or evaluate shell input.
export function classifyCommand(raw: string): Kind {
  let command = raw.slice(0, 4096).trim().replace(/^\$ /u, "");
  const shell = /^(?:\S*\/)?(?:zsh|bash|sh) -l?c (['"])(.*)\1$/u.exec(command);
  if (shell) command = shell[2].trim();
  // Skip a literal directory prefix, but don't guess the intent of compound scripts.
  command = command.replace(/^cd\s+(?:'[^']*'|"[^"]*"|[^\s;&|]+)\s*&&\s*/u, "");
  if (/[;&|\n]/u.test(command)) return "commandExecution";
  const words = command.split(/\s+/u);
  while (words.length && /^[A-Za-z_]\w*=/u.test(words[0])) words.shift();
  let bin = words.shift()?.split(/[\\/]/u).at(-1) ?? "";
  if (/^(?:npx|bunx)$/u.test(bin) || (/^(?:npm|pnpm|yarn|bun)$/u.test(bin) && /^(?:exec|dlx)$/u.test(words[0]))) {
    if (words[0] === "exec" || words[0] === "dlx") words.shift();
    while (/^(?:-y|--yes|--no-install|--)$/u.test(words[0])) words.shift();
    bin = words.shift() ?? "";
  }
  if (/^(?:npm|pnpm|yarn|bun)$/u.test(bin)) {
    if (words[0] === "run" || words[0] === "run-script") words.shift();
    if (/^(?:test|vitest|jest|mocha)(?::|$)/u.test(words[0])) return "runTests";
    if (/^(?:build|check|typecheck)(?::|$)/u.test(words[0])) return "checkBuild";
  }
  if (/^(?:vitest|jest|mocha|pytest|py.test)$/u.test(bin) ||
      (/^(?:go|cargo|playwright|dotnet|deno)$/u.test(bin) && words[0] === "test") ||
      (bin === "node" && words[0] === "--test") ||
      (/^python(?:3(?:\.\d+)?)?$/u.test(bin) && words[0] === "-m" && /^(?:pytest|unittest)$/u.test(words[1]))) return "runTests";
  if (/^(?:cargo|go|dotnet)$/u.test(bin) && /^(?:build|check)$/u.test(words[0])) return "checkBuild";
  if (bin === "git" && /^(?:status|diff|log|show)$/u.test(words[0])) return "inspectGit";
  if (["rg", "grep", "find", "fd"].includes(bin)) return "searchFiles";
  if (["cat", "head", "tail", "less", "wc"].includes(bin)) return "readFiles";
  return bin === "ls" ? "listFiles" : "commandExecution";
}

// Omit full paths, arbitrary regexes, credentials and long opaque strings from summaries.
function target(value: unknown, file: boolean) {
  const raw = asString(value);
  const text = file ? raw?.split(/[\\/]/u).at(-1) : raw;
  if (!text || text.length > 48 || !/^[\p{L}\p{N}_.-]+$/u.test(text) ||
      /(?:password|secret|token|api[_-]?key|^sk-|^gh[pousr]_|[A-Za-z0-9]{28})/iu.test(text)) return;
  return text;
}

function commandAction(action: RpcRecord): TraceAction {
  switch (action.type) {
    case "read": return { kind: "readFiles", target: target(action.path ?? action.name, true) };
    case "listFiles": return { kind: "listFiles", target: target(action.path, true) };
    case "search": return { kind: "searchFiles", target: target(action.query, false) };
    default: return { kind: classifyCommand(asString(action.command) ?? "") };
  }
}

export function codexActions(item: RpcRecord): TraceAction[] | undefined {
  if (item.type === "commandExecution") {
    const actions = asArray(item.commandActions);
    if (!actions.length) return;
    return actions.slice(0, 8).map(value => commandAction(record(value)));
  }
  if (item.type !== "mcpToolCall" && item.type !== "dynamicToolCall") return;
  const tool = asString(item.tool)?.toLowerCase().replace(/^mcp__[\w-]+?__/u, "");
  const args = record(item.arguments);
  const number = args.number ?? args.issue_number ?? args.pull_number;
  const suffix = typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? "#" + number : undefined;
  switch (tool) {
    case "github_read_issues": case "github_get_issue": case "github_search_issues":
      return [{ kind: "githubIssues", target: suffix }];
    case "github_read_pull_requests": case "github_get_pull_request":
      return [{ kind: "githubPullRequests", target: suffix }];
    case "gmail_search": case "gmail_search_messages": return [{ kind: "gmailSearch" }];
    case "gmail_read": case "gmail_read_message": return [{ kind: "gmailRead" }];
    case "gmail_send": case "gmail_send_email": return [{ kind: "gmailSend" }];
  }
}
