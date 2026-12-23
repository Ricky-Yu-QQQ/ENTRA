import { writeRequestHint } from "./external-write.js";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { ServiceError } from "@entra/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { branch, repositoryArgs, writing, type GitHubTools } from "./github-tools.js";
import type { Call } from "./connector-tools.js";

const exec = promisify(execFile);
const commit = z.string().regex(/^[0-9a-f]{40}$/u);
type Target = { connectionId: string; repository: string; branch: string };

async function isolated<T>(work: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "entra-gh-"));
  try { return await work(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

// Never launch authenticated commands in a checkout. Local config, filters and
// hooks belong to the repository, not to the account that approved the call.
async function command(dir: string, signal: AbortSignal, program: "git" | "gh", args: string[], token?: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: dir, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: token ? "https" : "file",
    GH_CONFIG_DIR: dir, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
  };
  if (program === "gh") env.GH_TOKEN = token;
  else {
    args = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-c", "http.followRedirects=false", "-c", "credential.helper=",
      "-c", "protocol.ext.allow=never", "-c", "fetch.fsckObjects=true", ...args];
    if (token) {
      env.GIT_CONFIG_COUNT = "1";
      env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
      env.GIT_CONFIG_VALUE_0 = "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64");
    }
  }
  try {
    const { stdout } = await exec(program, args, { cwd: dir, env, signal, timeout: 90000, maxBuffer: 512 * 1024 });
    return stdout.trim();
  } catch {
    throw new ServiceError(502, program + " could not complete the operation. Check the installation, branch, permissions and working tree.");
  }
}

async function checkoutPath(root: string, agentId: string, target: Target) {
  const scope = createHash("sha256").update(JSON.stringify([agentId, target.connectionId, target.repository])).digest("hex").slice(0, 16);
  return join(await realpath(root), "entra-github-" + scope);
}

async function checkCheckout(path: string, signal: AbortSignal) {
  for (const directory of [path, join(path, ".git")]) {
    if (!(await lstat(directory).catch(() => undefined))?.isDirectory() || await realpath(directory) !== directory) {
      throw new ServiceError(409, "Clone this repository with github_git first.");
    }
  }
  // A checkout may have been edited since clone. Reject includes, filters, custom
  // merge drivers and alternate transports before invoking local Git operations.
  const config = join(path, ".git", "config");
  if (!(await lstat(config).catch(() => undefined))?.isFile()) throw new ServiceError(409, "Invalid checkout config.");
  const keys = await isolated(dir => command(dir, signal, "git", [
    "config", "--no-includes", "--file", config, "--name-only", "--null", "--list",
  ]));
  const allowed = /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|remote\.origin\.(url|fetch|tagopt)|branch\..+\.(remote|merge)|user\.(name|email))$/iu;
  if (keys.split("\0").some(key => key && !allowed.test(key))) {
    throw new ServiceError(409, "Unsupported local Git configuration. Use a clean ENTRA checkout.");
  }
}

export function registerGitTools(mcp: McpServer, tools: GitHubTools) {
  const { service, agentId, reply, track, active, workspace } = tools;
  function callFor(tool: string, args: { connectionId: string; repository: string; requestId?:string }, signal: AbortSignal): Call {
    return { kind: "github", id: args.connectionId, requestId:args.requestId,repository: args.repository, tool, signal };
  }
  mcp.registerTool("github_gh", {
    description: "Run a fixed read-only GitHub CLI query in the granted repository. No shell, custom URLs or flags.",
    inputSchema: z.object({ ...repositoryArgs, action: z.enum(["repo_view", "issue_list", "pr_list", "run_list"]) }).strict(),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, (a, { signal }) => reply(() => track(callFor("github_gh", a, signal), () => isolated(dir =>
    service.withGitHub(agentId, a.connectionId, a.repository, false, signal, active, async token => {
      const args = {
        repo_view: ["repo", "view", a.repository, "--json", "nameWithOwner,isPrivate,defaultBranchRef,url"],
        issue_list: ["issue", "list", "--repo", a.repository, "--json", "number,title,state,url"],
        pr_list: ["pr", "list", "--repo", a.repository, "--json", "number,title,state,headRefName,url"],
        run_list: ["run", "list", "--repo", a.repository, "--json", "databaseId,name,status,conclusion,headSha,url"],
      };
      const output = await command(dir, signal, "gh", args[a.action], token);
      if (output.length > 32000) throw new ServiceError(502, "The GitHub CLI response was too large.");
      return JSON.parse(output);
    })))));
  if (tools.canWrite) mcp.registerTool("github_delete_branch", {
    description: "Delete one remote branch by short name and exact current commit SHA from github_repository branches. Default and protected branches are excluded. Requires separate branch deletion permission." + writeRequestHint,
    inputSchema: z.object({ ...repositoryArgs, requestId: z.string().uuid().optional(), branch: branch.refine(name => name !== "HEAD" && !name.startsWith("refs/")),
      sha: commit.refine(value => !/^0+$/u.test(value)) }).strict(), annotations: { ...writing, destructiveHint: true },
  }, (a, { signal }) => reply(async () => {
    const call = callFor("github_delete_branch", a, signal);
    const base = "/repos/" + a.repository;
    const url = "https://github.com/" + a.repository + ".git";
    const ref = "refs/heads/" + a.branch;
    return tools.write(call, {
      path: url, method: "DELETE", summary: "Delete remote branch · " + a.repository + " · " + a.branch,
      exact: JSON.stringify({ branch: a.branch, sha: a.sha }),
      verify: async () => {
        const [repo, head] = await Promise.all([tools.read(call, base), tools.read(call, base + "/branches/" + encodeURIComponent(a.branch))]);
        const info = z.object({ full_name: z.string(), default_branch: z.string().min(1) }).parse(repo);
        const current = z.object({ name: z.string(), protected: z.boolean(), commit: z.object({ sha: commit }) }).parse(head);
        if (info.full_name.toLowerCase() !== a.repository.toLowerCase() || current.name !== a.branch || current.commit.sha !== a.sha)
          throw new ServiceError(409, "Repository or branch changed. List the branches again before deleting.");
        if (info.default_branch === a.branch || current.protected)
          throw new ServiceError(403, "Default and protected branches cannot be deleted.");
      },
      execute: authorized => isolated(async dir => {
        const bare = join(dir, "delete.git");
        await command(dir, signal, "git", ["init", "--bare", bare]);
        return service.withGitHub(agentId, a.connectionId, a.repository, true, signal, authorized, async token => {
          // Bind deletion to the approved tip even if the branch moves after the API check.
          await command(dir, signal, "git", ["--git-dir", bare, "push", "--no-follow-tags", "--recurse-submodules=no",
            "--force-with-lease=" + ref + ":" + a.sha, url, ":" + ref], token);
          return { repository: a.repository, branch: a.branch, sha: a.sha, deleted: true };
        });
      }),
    });
  }));
  if (!workspace) return;
  mcp.registerTool("github_git", {
    description: "Clone a branch into this workspace or fast-forward the same checkout. ENTRA asks before local file changes. Use local git to edit and commit, then github_git_push.",
    inputSchema: z.object({ ...repositoryArgs, action: z.enum(["clone", "pull"]), branch }).strict(), annotations: writing,
  }, (a, { signal }) => reply(async () => {
    const call = callFor("github_git", a, signal);
    const path = await checkoutPath(workspace, agentId, a);
    const ref = "refs/heads/" + a.branch;
    const url = "https://github.com/" + a.repository + ".git";
    return tools.write(call, { path: url, localOnly: true, summary: "Git " + a.action + " · " + a.repository,
      exact: [a.action, ref, path].join("\n"), execute: authorized => isolated(async dir => {
        const bare = join(dir, "mirror.git");
        const git = (...args: string[]) => command(dir, signal, "git", args);
        await git("init", "--bare", bare);
        await service.withGitHub(agentId, call.id, a.repository, false, signal, authorized, token =>
          command(dir, signal, "git", ["--git-dir", bare, "fetch", "--no-tags", "--no-recurse-submodules", url, ref + ":" + ref], token));
        if (!authorized()) throw new ServiceError(403, "Authorization changed.");
        if (a.action === "clone") {
          if (await lstat(path).catch(() => undefined)) throw new ServiceError(409, "Checkout exists. Use pull.");
          await git("clone", "--no-local", "--single-branch", "--branch", a.branch, "--", bare, path);
          await git("-C", path, "remote", "set-url", "origin", url);
        } else {
          await checkCheckout(path, signal);
          if (await git("-C", path, "symbolic-ref", "HEAD") !== ref || await git("-C", path, "status", "--porcelain")) {
            throw new ServiceError(409, "Pull requires a clean checkout on the specified branch.");
          }
          await git("-C", path, "fetch", "--no-tags", "--no-recurse-submodules", bare, ref);
          if (!authorized()) throw new ServiceError(403, "Authorization changed.");
          await git("-C", path, "merge", "--ff-only", "FETCH_HEAD");
        }
        return { path, sha: commit.parse(await git("-C", path, "rev-parse", "HEAD")) };
      }) });
  }));
  if (!tools.canWrite) return;
  mcp.registerTool("github_git_push", {
    description: "Push an exact local commit from the ENTRA checkout to a named branch. No force push, tags or deletes." + writeRequestHint,
    inputSchema: z.object({ ...repositoryArgs, requestId:z.string().uuid().optional(),branch, sha: commit }).strict(), annotations: writing,
  }, (a, { signal }) => reply(async () => {
    service.authorize(agentId, a.connectionId, "github", true, a.repository);
    const path = await checkoutPath(workspace, agentId, a);
    await checkCheckout(path, signal);
    const url = "https://github.com/" + a.repository + ".git";
    const refspec = a.sha + ":refs/heads/" + a.branch;
    return isolated(async dir => {
      const bare = join(dir, "push.git");
      const git = (...args: string[]) => command(dir, signal, "git", args);
      await git("init", "--bare", bare);
      await git("--git-dir", bare, "fetch", "--no-recurse-submodules", "--no-tags", path, a.sha);
      if (await git("--git-dir", bare, "rev-parse", "FETCH_HEAD^{commit}") !== a.sha) throw new ServiceError(409, "Expected a commit.");
      const preview = await git("--git-dir", bare, "show", "--no-ext-diff", "--stat", "--oneline", a.sha);
      return tools.write(callFor("github_git_push", a, signal), { path: url, summary: "Git push · " + a.repository,
        exact: refspec + "\n" + preview.slice(0, 8000),
        execute: authorized => service.withGitHub(agentId, a.connectionId, a.repository, true, signal, authorized, async token => {
          await command(dir, signal, "git", ["--git-dir", bare, "push", "--no-follow-tags", "--recurse-submodules=no", url, refspec], token);
          return { repository: a.repository, branch: a.branch, sha: a.sha };
        }) });
    });
  }));
}
