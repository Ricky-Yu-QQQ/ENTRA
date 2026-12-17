import { expect, it } from "vitest";
import { codexActions, classifyCommand } from "../src/codex-actions.js";

it.each([
  "npm test", "npm run test:desktop-ui", "pnpm vitest", "cargo test", "go test ./...",
  "npx playwright test", "pytest -q", "python3 -m pytest", "cd apps/desktop && npm test",
  "/bin/zsh -lc 'cd apps/desktop && npx playwright test'", "CI=1 node --test",
])("recognizes test invocations without executing %s", command => {
  expect(classifyCommand(command)).toBe("runTests");
});

it("distinguishes build and inspection commands without inferring intent from arguments", () => {
  expect(classifyCommand("npm run build:web")).toBe("checkBuild");
  expect(classifyCommand("git diff --stat")).toBe("inspectGit");
  expect(classifyCommand("ls src")).toBe("listFiles");
  for (const command of ["node layout-report.mjs", "echo npm test", "npm test && deploy", "test -e src", "cat code | bash"]) {
    expect(classifyCommand(command)).toBe("commandExecution");
  }
});

it("prefers Codex actions in order and only carries short safe targets", () => {
  const hint = (commandActions: unknown[]) => codexActions({type:"commandExecution", commandActions});
  expect(hint([
    { type: "read", path: "/private/repo/src/chat.tsx", command: "sed -n '1p' src/chat.tsx" },
    { type: "listFiles", path: "C:\\Users\\someone\\src" },
    { type: "search", query: "RunProcess", command: "custom" },
    { type: "unknown", command: "go test ./..." },
  ])).toEqual([
    {kind:"readFiles",target:"chat.tsx"}, {kind:"listFiles",target:"src"},
    {kind:"searchFiles",target:"RunProcess"}, {kind:"runTests"},
  ]);
  for (const query of ["ghp_private", "my-secret", "access_token", "x".repeat(80), "Bearer abc", "hello\nend"]) {
    expect(hint([{ type:"search",query }])?.[0].target).toBeUndefined();
  }
  expect(hint(Array(20).fill({ type:"read" }))).toHaveLength(8);
  expect(hint([])).toBeUndefined();
});

it("uses known connector tools and never includes mail contents in the summary", () => {
  const item = {type:"mcpToolCall",arguments:{number:208, query:"private", body:"secret"}};
  expect(codexActions({...item,tool:"mcp__entra__github_read_issues"})).toEqual([{kind:"githubIssues",target:"#208"}]);
  expect(codexActions({...item,tool:"gmail_search"})).toEqual([{kind:"gmailSearch"}]);
  expect(codexActions({...item,tool:"other"})).toBeUndefined();
});
