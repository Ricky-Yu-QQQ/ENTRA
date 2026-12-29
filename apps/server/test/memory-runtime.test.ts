import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { nativeRunnerFixture } from "./native-runner-fixture.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AgentService } from "@entra/core";
import { EntraDatabase } from "@entra/storage";
import { createEntraServer } from "../src/app.js";
import * as isolatedCodex from "../src/isolated-codex.js";

it("lists only verified adapters and isolates automatic private memory by Bot", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-memory-check-"));
  const fixture = await nativeRunnerFixture(root);
  const proposeChanges = vi.fn(async (_input: unknown) => []);
  const adapter = vi.fn(() => ({ proposeChanges }));
  const providerId = "codex-app-server";
  const app = createEntraServer({
    ...fixture.options,
    dreamIntervalMs: 60,
    memoryAdapters: new Map([[providerId, adapter]]),
  });
  const request = async (
    method: "GET" | "POST" | "PATCH",
    path: string,
    payload?: object,
  ) => {
    const result = await app.inject({
      method,
      url: "/api/" + path,
      headers: { authorization: "Bearer " + app.authToken },
      payload,
    });
    expect(result.statusCode, result.body).toBeLessThan(300);
    return result.json();
  };
  try {
    await fixture.install("codex");
    const profile = join(fixture.dataDir, "homes", providerId, ".profile");
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "auth.json"), '{"fixture":true}');
    await app.ready();
    const runtime = { providerId, modelName: "codex-fast" };
    expect((await request("GET","usage")).background).toEqual([]);
    const { models } = await request("GET", "memory-runtimes");
    expect(models).toContainEqual(expect.objectContaining(runtime));
    const make = (name: string, active: boolean) =>
      request("POST", "agents", {
        providerId,
        name,
        greetingLanguage: "en",
        modelName: "codex-deep",
        memoryRuntime: active ? runtime : null,
      });
    const a = await make("A", true);
    const b = await make("B", false);
    const prompt = async (id: string, content: string) => {
      const { runId } = await request(
        "POST",
        "conversations/" + id + "/prompt",
        { content },
      );
      await vi.waitFor(
        async () =>
          expect(
            (await request("GET", "runs/" + runId + "/trace")).run.status,
          ).toBe("COMPLETED"),
        { timeout: 5000 },
      );
    };
    await prompt(b.conversation.id, "private disabled fact");
    await prompt(a.conversation.id, "private enabled fact");
    await vi.waitFor(() => expect(proposeChanges).toHaveBeenCalledOnce(), {
      timeout: 3000,
    });
    expect(adapter).toHaveBeenCalledWith(
      expect.objectContaining(runtime),
      expect.any(AbortSignal),
    );
    expect(proposeChanges.mock.calls[0][0]).toMatchObject({
      destination: { ownerId: a.agent.id, scope: "agent.private" },
    });
    expect(JSON.stringify(proposeChanges.mock.calls)).not.toContain(
      "private disabled fact",
    );
    await request("PATCH", "agents/" + a.agent.id + "/memory-runtime", {
      runtime: null,
    });
    await prompt(a.conversation.id, "after disable");
    await new Promise((resolve) => setTimeout(resolve, 240));
    expect(proposeChanges).toHaveBeenCalledOnce();
    await request("PATCH", "agents/" + a.agent.id + "/memory-runtime", {
      runtime,
    });
    await prompt(a.conversation.id, "after reactivation");
    await vi.waitFor(() => expect(proposeChanges).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    });
    const batch = JSON.stringify(proposeChanges.mock.calls[1]);
    expect(batch).toContain("after reactivation");
    expect(batch).not.toContain("after disable");
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("enforces admin auth, reports empty reasons, clears stale memory configs, and saves explicit workspace/memory defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-memory-meta-"));
  const modelsSpy = vi.spyOn(AgentService.prototype, "listProviderModels").mockResolvedValue([
    { id: "mem-a", name: "Memory A", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" },
    { id: "chat-main", name: "Chat Main", reasoningEfforts: ["medium", "high"], defaultReasoningEffort: "medium" },
    { id: "ws-default", name: "Workspace Default", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
  ]);
  const call = async (
    app: ReturnType<typeof createEntraServer>,
    method: "GET" | "POST" | "PATCH",
    path: string,
    status: number,
    payload?: object,
    token = app.authToken,
  ) => {
    const res = await app.inject({
      method,
      url: "/api/" + path,
      headers: { authorization: "Bearer " + token },
      payload,
    });
    expect(res.statusCode, res.body).toBe(status);
    return res.json();
  };
  const unsupported = createEntraServer({
    dataDir: join(root, "unsupported"),
    simulatedProviders: true,
    worktrees: false,
    dreamIntervalMs: 0,
    routinePollIntervalMs: 0,
  });
  const supported = createEntraServer({
    dataDir: join(root, "supported"),
    simulatedProviders: true,
    worktrees: false,
    dreamIntervalMs: 0,
    routinePollIntervalMs: 0,
    memoryAdapters: new Map([["simulated", () => ({ proposeChanges: async () => [] })]]),
  });
  try {
    await Promise.all([unsupported.ready(), supported.ready()]);
    // Unsupported host reports reason explicitly and rejects non-null memory configs, but allows clearing stale values.
    expect(await call(unsupported, "GET", "memory-runtimes", 200)).toEqual({
      models: [],
      reason: "unsupported_platform",
    });
    const createdUnsupported = await call(unsupported, "POST", "agents", 201, {
      name: "Stale Bot",
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-default", reasoningEffort: "low" },
    });
    const staleDb = new EntraDatabase(join(root, "unsupported", "entra.sqlite"));
    try {
      staleDb.upsertAgent({
        ...createdUnsupported.agent,
        memoryRuntime: { providerId: "simulated", modelName: "removed-model", reasoningEffort: "low" },
      });
    } finally {
      staleDb.close();
    }
    await call(unsupported, "PATCH", `agents/${createdUnsupported.agent.id}/memory-runtime`, 409, {
      runtime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" },
    });
    const cleared = await call(unsupported, "PATCH", `agents/${createdUnsupported.agent.id}/memory-runtime`, 200, {
      runtime: null,
    });
    expect(cleared.agent).toMatchObject({
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-default", reasoningEffort: "low" },
      memoryRuntime: null,
    });

    // Supported host exposes metadata and rejects non-admin paired device tokens.
    expect(await call(supported, "GET", "memory-runtimes", 200)).toEqual({
      models: [
        { providerId: "simulated", modelName: "mem-a", name: "Memory A", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" },
        { providerId: "simulated", modelName: "chat-main", name: "Chat Main", reasoningEfforts: ["medium", "high"], defaultReasoningEffort: "medium" },
        { providerId: "simulated", modelName: "ws-default", name: "Workspace Default", reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
      ],
    });
    const { pairing } = await call(supported, "POST", "pairing/sessions", 201, { tailnetEndpoint: "127.0.0.1:3192" });
    const redeemed = await supported.inject({
      method: "POST",
      url: "/api/pairing/redeem",
      payload: { pairCode: pairing.pairCode, name: "Phone", platform: "android" },
    });
    expect(redeemed.statusCode, redeemed.body).toBe(200);
    const deviceToken = redeemed.json().deviceToken as string;
    await call(supported, "GET", "memory-runtimes", 403, undefined, deviceToken);

    const created = await call(supported, "POST", "agents/workspace-create", 201, {
      requestId: randomUUID(),
      name: "Explicit Defaults Bot",
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-default", reasoningEffort: "high" },
      memoryRuntime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" },
      greetingLanguage: "zh-CN",
    });
    expect(created.agent).toMatchObject({
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "medium",
      workspaceRuntime: { providerId: "simulated", modelName: "ws-default", reasoningEffort: "high" },
      memoryRuntime: { providerId: "simulated", modelName: "mem-a", reasoningEffort: "low" },
    });
    await call(supported, "PATCH", `agents/${created.agent.id}/memory-runtime`, 403, { runtime: null }, deviceToken);
    const inherited = await call(supported, "POST", "agents/workspace-create", 201, {
      requestId: randomUUID(),
      name: "Inherited Workspace Bot",
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "high",
      greetingLanguage: "en",
    });
    expect(inherited.agent.workspaceRuntime).toEqual({
      providerId: "simulated",
      modelName: "chat-main",
      reasoningEffort: "high",
    });
    expect(inherited.agent.memoryRuntime).toBeNull();

    // Empty model list reports no_models; unavailable provider reports runtime_unavailable.
    modelsSpy.mockResolvedValueOnce([]);
    expect(await call(supported, "GET", "memory-runtimes", 200)).toEqual({ models: [], reason: "no_models" });
    const offlineDb = new EntraDatabase(join(root, "supported", "entra.sqlite"));
    try {
      const provider = offlineDb.getProvider("simulated")!;
      offlineDb.upsertProvider({ ...provider, status: "unavailable" });
    } finally {
      offlineDb.close();
    }
    expect(await call(supported, "GET", "memory-runtimes", 200)).toEqual({ models: [], reason: "runtime_unavailable" });
  } finally {
    modelsSpy.mockRestore();
    await Promise.allSettled([unsupported.close(), supported.close()]);
    await rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")(
  "runs macOS isolated auto-consolidation end-to-end for empty, valid, failed, and cancelled runs with zero leaks",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "entra-memory-e2e-"));
    const fixture = await nativeRunnerFixture(root);
    const probeSpy = vi.spyOn(isolatedCodex, "probeCodex").mockResolvedValue(true);
    const logLines: string[] = [];
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString("utf8"));
        callback();
      },
    });
    const canary = {
      stderr: "CANARY_STDERR_SECRET_981",
      stdout: "CANARY_STDOUT_SECRET_982",
      chat: "CANARY_PRIVATE_CHAT_983",
      prompt: "CANARY_PROMPT_BODY_984",
      memory: "CANARY_MEMORY_BODY_985",
      cred: "CANARY_AUTH_TOKEN_986",
      unknownSig: "CANARY_SIG_987",
    };
    const app = createEntraServer({
      ...fixture.options,
      dreamIntervalMs: 60,
      logger: { stream: logStream },
    });
    const request = async (
      method: "GET" | "POST" | "PATCH",
      path: string,
      payload?: object,
    ) => {
      const result = await app.inject({
        method,
        url: "/api/" + path,
        headers: { authorization: "Bearer " + app.authToken },
        payload,
      });
      expect(result.statusCode, result.body).toBeLessThan(300);
      return result.json();
    };
    try {
      // Build a controlled macOS binary in the isolated temp bin directory.
      const binPath = join(root, "bin", "codex");
      const sourcePath = join(root, "controlled-codex.c");
      await writeFile(
        sourcePath,
        String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void print_json_escaped(const char *s) {
  for (; *s; s++) {
    if (*s == '"' || *s == '\\') putchar('\\');
    if (*s == '\n') { fputs("\\n", stdout); continue; }
    if (*s == '\r') { fputs("\\r", stdout); continue; }
    putchar(*s);
  }
}
static int extract_after(const char *buf, const char *key, char *out, size_t max) {
  const char *p = strstr(buf, key);
  if (!p) return 0;
  p += strlen(key);
  size_t i = 0;
  while (*p && *p != '"' && i + 1 < max) out[i++] = *p++;
  out[i] = '\0';
  return i > 0;
}
int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "app-server") == 0) {
      char line[4096];
      while (fgets(line, sizeof line, stdin)) {
        char id[64] = "1";
        const char *idpos = strstr(line, "\"id\":");
        if (idpos) {
          idpos += 5;
          size_t j = 0;
          while (*idpos && *idpos != ',' && *idpos != '}' && j + 1 < sizeof id) id[j++] = *idpos++;
          id[j] = '\0';
        }
        if (strstr(line, "\"method\":\"initialize\"")) {
          printf("{\"id\":%s,\"result\":{\"userAgent\":\"codex-cli 0.180.0\"}}\n", id);
          fflush(stdout);
        } else if (strstr(line, "\"method\":\"model/list\"")) {
          printf("{\"id\":%s,\"result\":{\"data\":[{\"id\":\"codex-fast\",\"displayName\":\"Codex Fast\",\"isDefault\":true,\"supportedReasoningEfforts\":[]}]}}\n", id);
          fflush(stdout);
        } else if (strstr(line, "\"method\":\"account/read\"")) {
          printf("{\"id\":%s,\"result\":{\"account\":{\"type\":\"apiKey\"}}}\n", id);
          fflush(stdout);
        } else if (strstr(line, "\"method\":\"thread/start\"")) {
          printf("{\"id\":%s,\"result\":{\"thread\":{\"id\":\"thr-1\"}}}\n", id);
          fflush(stdout);
        } else if (strstr(line, "\"method\":\"turn/start\"")) {
          printf("{\"id\":%s,\"result\":{\"turn\":{\"id\":\"turn-1\"}}}\n", id);
          printf("{\"method\":\"turn/started\",\"params\":{\"threadId\":\"thr-1\",\"turn\":{\"id\":\"turn-1\"}}}\n");
          printf("{\"method\":\"item/completed\",\"params\":{\"threadId\":\"thr-1\",\"turnId\":\"turn-1\",\"item\":{\"type\":\"agentMessage\",\"id\":\"m-1\",\"text\":\"ack\"}}}\n");
          printf("{\"method\":\"turn/completed\",\"params\":{\"threadId\":\"thr-1\",\"turn\":{\"id\":\"turn-1\",\"status\":\"completed\"}}}\n");
          fflush(stdout);
        } else if (strstr(line, "\"id\":")) {
          printf("{\"id\":%s,\"result\":{}}\n", id);
          fflush(stdout);
        }
      }
      return 0;
    }
  }
  // Exec mode: read prompt from stdin
  static char buf[131072];
  size_t len = fread(buf, 1, sizeof buf - 1, stdin);
  buf[len] = '\0';
  if (strstr(buf, "MODE_SLEEP")) {
    sleep(30);
    return 0;
  }
  if (strstr(buf, "MODE_FAIL")) {
    fprintf(stderr, "CANARY_STDERR_SECRET_981\n");
    fputs("CANARY_STDOUT_SECRET_982\n", stdout);
    fflush(stdout);
    return 7;
  }
  if (strstr(buf, "MODE_CREATE")) {
    char owner[128] = "", tid[128] = "", mid[128] = "";
    extract_after(buf, "\"ownerId\":\"", owner, sizeof owner);
    const char *tx = strstr(buf, "\"transcripts\":[{\"id\":\"");
    if (tx) extract_after(tx, "\"id\":\"", tid, sizeof tid);
    const char *msg = strstr(buf, "\"messages\":[{\"id\":\"");
    if (msg) extract_after(msg, "\"id\":\"", mid, sizeof mid);
    const char *quote = "I prefer SQLite storage for MODE_CREATE notes.";
    printf("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"");
    fputs("{\\\"proposals\\\":[{\\\"id\\\":\\\"p1\\\",\\\"action\\\":\\\"create\\\",\\\"scope\\\":\\\"agent.private\\\",\\\"ownerId\\\":\\\"", stdout);
    print_json_escaped(owner);
    fputs("\\\",\\\"type\\\":\\\"note\\\",\\\"title\\\":\\\"SQLite storage\\\",\\\"content\\\":\\\"", stdout);
    fputs(quote, stdout);
    fputs("\\\",\\\"evidenceTranscriptId\\\":\\\"", stdout);
    print_json_escaped(tid);
    fputs("\\\",\\\"evidenceMessageId\\\":\\\"", stdout);
    print_json_escaped(mid);
    fputs("\\\",\\\"evidenceQuote\\\":\\\"", stdout);
    fputs(quote, stdout);
    fputs("\\\",\\\"sourceMemoryIds\\\":[]}]}", stdout);
    puts("\"}}");
    puts("{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":25,\"cached_input_tokens\":10,\"output_tokens\":8}}");
    return 0;
  }
  puts("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"{\\\"proposals\\\":[]}\"}}");
  puts("{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":15,\"cached_input_tokens\":5,\"output_tokens\":2}}");
  return 0;
}
`,
      );
      execFileSync("/usr/bin/cc", [sourcePath, "-o", binPath]);
      const profile = join(fixture.dataDir, "homes", "codex-app-server", ".profile");
      await mkdir(profile, { recursive: true });
      await writeFile(join(profile, "auth.json"), JSON.stringify({ OPENAI_API_KEY: canary.cred }));
      await app.ready();

      const runtime = { providerId: "codex-app-server", modelName: "codex-fast" };
      const { agent, conversation } = await request("POST", "agents", {
        providerId: "codex-app-server",
        name: "Isolated E2E Bot",
        greetingLanguage: "en",
        modelName: "codex-fast",
        memoryRuntime: runtime,
      });

      const sendPrompt = async (content: string) => {
        const { runId } = await request("POST", `conversations/${conversation.id}/prompt`, { content });
        await vi.waitFor(
          async () =>
            expect((await request("GET", `runs/${runId}/trace`)).run.status).toBe("COMPLETED"),
          { timeout: 5000 },
        );
      };
      const runs = async () => (await request("GET", `agents/${agent.id}/dream/runs`)).runs as {
        id: string;
        status: string;
        appliedCount: number;
        failureReason?: string;
        diagnostic?: Record<string, unknown>;
      }[];
      const memories = async () =>
        (await request("GET", `memories?agentId=${agent.id}&scope=agent.private`)).memories as {
          title: string;
          content: string;
        }[];

      // 1. Valid empty proposal
      await sendPrompt("MODE_EMPTY hello");
      await vi.waitFor(async () => expect(await runs()).toHaveLength(1), { timeout: 5000 });
      await vi.waitFor(async () => expect((await runs())[0].status).toBe("completed"), { timeout: 5000 });
      expect((await runs())[0].appliedCount).toBe(0);
      expect(await memories()).toEqual([]);

      // 2. Valid create proposal
      await sendPrompt("I prefer SQLite storage for MODE_CREATE notes.");
      await vi.waitFor(async () => expect(await runs()).toHaveLength(2), { timeout: 5000 });
      await vi.waitFor(async () => expect((await runs())[0].status).toBe("completed"), { timeout: 5000 });
      expect((await runs())[0].appliedCount).toBe(1);
      expect(await memories()).toMatchObject([
        { content: "I prefer SQLite storage for MODE_CREATE notes." },
      ]);

      // 3. Failure run with canary tokens in stderr/stdout/chat/prompt/memory/creds
      await sendPrompt(`MODE_FAIL ${canary.chat} ${canary.prompt} ${canary.memory}`);
      await vi.waitFor(async () => expect(await runs()).toHaveLength(3), { timeout: 5000 });
      await vi.waitFor(async () => expect((await runs())[0].status).toBe("failed"), { timeout: 5000 });
      const failed = (await runs())[0];
      expect(failed.failureReason).toBe("isolated_non_zero_exit");
      expect(failed.diagnostic).toEqual({
        category: "non_zero_exit",
        exitCode: 7,
        exitCodeMissing: false,
        signal: null,
        signalMissing: true,
        signalUnknown: false,
        firstTerminationCause: null,
      });
      expect(await memories()).toHaveLength(1);

      // 4. Active cancellation when a new user prompt arrives during a running consolidation
      await sendPrompt("MODE_SLEEP hold open");
      await vi.waitFor(
        async () => expect((await runs()).some((r) => r.status === "running")).toBe(true),
        { timeout: 5000 },
      );
      await sendPrompt("Interrupt consolidation now");
      await vi.waitFor(
        async () => expect((await runs()).some((r) => r.status === "cancelled")).toBe(true),
        { timeout: 5000 },
      );
      await vi.waitFor(
        async () => expect((await runs()).every((r) => r.status !== "running")).toBe(true),
        { timeout: 5000 },
      );
      expect(await memories()).toHaveLength(1);

      // Verify background_usage separates completed / failed / cancelled, each counted once.
      const verifyDb = new EntraDatabase(join(fixture.dataDir, "entra.sqlite"));
      try {
        const bgRows = verifyDb.sqlite
          .prepare("SELECT status, error_category, exit_code, exit_code_missing, signal, signal_missing, signal_unknown, first_termination_cause FROM background_usage WHERE purpose='memory_consolidation'")
          .all();
        const counts = new Map<string, number>();
        for (const row of bgRows) {
          counts.set(String(row.status), (counts.get(String(row.status)) ?? 0) + 1);
        }
        expect(counts.get("failed")).toBe(1);
        expect(counts.get("cancelled")).toBe(1);
        expect(counts.get("completed") ?? 0).toBeGreaterThanOrEqual(2);
        const totalRuns = (await runs()).length;
        expect(bgRows).toHaveLength(totalRuns);
        expect(
          (counts.get("completed") ?? 0) +
            (counts.get("failed") ?? 0) +
            (counts.get("cancelled") ?? 0),
        ).toBe(totalRuns);

        const persistedDiag = JSON.stringify({ bgRows, failedDiagnostic: failed.diagnostic, failureReason: failed.failureReason });
        const parsedLogs = logLines.flatMap((line) =>
          line.trim().split("\n").filter(Boolean).map((entry) => JSON.parse(entry) as Record<string, unknown>),
        );
        const dreamLogs = parsedLogs.filter(
          (entry) =>
            entry.msg === "Background memory consolidation failed" ||
            entry.msg === "Background memory consolidation cancelled" ||
            entry.msg === "Dream run failed",
        );
        expect(dreamLogs.length).toBeGreaterThanOrEqual(2);
        const dreamLogsText = JSON.stringify(dreamLogs);
        for (const entry of dreamLogs) {
          expect(Object.keys((entry.diagnostic ?? {}) as Record<string, unknown>).sort()).toEqual([
            "category",
            "exitCode",
            "exitCodeMissing",
            "firstTerminationCause",
            "signal",
            "signalMissing",
            "signalUnknown",
          ]);
          for (const forbidden of ["err", "stack", "runId", "agentId", "conversationId", "userId"]) {
            expect(Object.hasOwn(entry, forbidden)).toBe(false);
          }
        }
        const joinedLogs = logLines.join("");
        for (const marker of [...Object.values(canary), root, fixture.dataDir, agent.id, conversation.id, failed.id]) {
          expect(persistedDiag).not.toContain(marker);
          expect(dreamLogsText).not.toContain(marker);
        }
        for (const marker of [...Object.values(canary), root, fixture.dataDir]) {
          expect(joinedLogs).not.toContain(marker);
        }
      } finally {
        verifyDb.close();
      }
    } finally {
      probeSpy.mockRestore();
      await app.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("redacts canary secrets across logs, persisted diagnostics, and HTTP 502 responses on failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-memory-redact-"));
  const logLines: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const canaries = [
    "CANARY_STDERR_001",
    "CANARY_STDOUT_002",
    "CANARY_CHAT_003",
    "CANARY_PROMPT_004",
    "CANARY_MEMORY_005",
    "CANARY_CRED_006",
    "CANARY_SIG_007",
    "CANARY_ERR_008",
  ];
  let leakContext: { root: string; agentId: string; conversationId: string } = {
    root,
    agentId: "",
    conversationId: "",
  };
  const app = createEntraServer({
    dataDir: join(root, "data"),
    simulatedProviders: true,
    worktrees: false,
    dreamIntervalMs: 0,
    routinePollIntervalMs: 0,
    logger: { stream: logStream },
    dreamProvider: {
      async proposeChanges() {
        const rawError = Object.assign(
          new Error(
            `CANARY_ERR_008 CANARY_CRED_006 ${leakContext.root} ${leakContext.agentId} ${leakContext.conversationId}`,
          ),
          {
            stderr: "CANARY_STDERR_001",
            stdout: "CANARY_STDOUT_002",
            signal: "CANARY_SIG_007",
            diagnostic: {
              category: "unknown",
              exitCode: null,
              exitCodeMissing: true,
              signal: null,
              signalMissing: false,
              signalUnknown: true,
              firstTerminationCause: null,
              extra: "CANARY_STDERR_001",
            },
          },
        );
        throw rawError;
      },
    },
  });
  try {
    await app.ready();
    const auth = { authorization: "Bearer " + app.authToken };
    const created = await app.inject({
      method: "POST",
      url: "/api/agents",
      headers: auth,
      payload: { name: "Redaction Bot", providerId: "simulated", greetingLanguage: "en" },
    });
    expect(created.statusCode).toBe(201);
    const { agent, conversation } = created.json();
    leakContext = { root, agentId: agent.id, conversationId: conversation.id };

    const msgRes = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversation.id}/prompt`,
      headers: auth,
      payload: { content: "CANARY_CHAT_003 CANARY_PROMPT_004" },
    });
    expect(msgRes.statusCode).toBe(202);
    const memRes = await app.inject({
      method: "POST",
      url: "/api/memories",
      headers: auth,
      payload: {
        agentId: agent.id,
        scope: "agent.private",
        ownerId: agent.id,
        type: "note",
        title: "Synthetic",
        content: "CANARY_MEMORY_005",
      },
    });
    expect(memRes.statusCode).toBe(201);

    // 1. Background trigger exercises logDreamError
    const bgRes = await app.inject({
      method: "POST",
      url: `/api/agents/${agent.id}/dream/runs`,
      headers: auth,
      payload: { conversationId: conversation.id, scope: "agent.private", background: true },
    });
    expect(bgRes.statusCode).toBe(202);
    const bgRunId = bgRes.json().run.id as string;
    await vi.waitFor(
      async () => {
        const list = (await app.inject({
          method: "GET",
          url: `/api/agents/${agent.id}/dream/runs`,
          headers: auth,
        })).json().runs as { id: string; status: string }[];
        expect(list.find((r) => r.id === bgRunId)?.status).toBe("failed");
      },
      { timeout: 5000 },
    );
    await vi.waitFor(
      () => expect(logLines.join("")).toContain("Background memory consolidation failed"),
      { timeout: 5000 },
    );

    // 2. Manual trigger exercises HTTP 502 + request.log.warn
    const res = await app.inject({
      method: "POST",
      url: `/api/agents/${agent.id}/dream/runs`,
      headers: auth,
      payload: { conversationId: conversation.id, scope: "agent.private", background: false },
    });
    expect(res.statusCode).toBe(502);
    const bodyText = res.body;
    const runsRes = await app.inject({
      method: "GET",
      url: `/api/agents/${agent.id}/dream/runs`,
      headers: auth,
    });
    const runsJson = runsRes.json();
    const runIds = (runsJson.runs as { id: string }[]).map((r) => r.id);
    expect(bodyText).toBe(JSON.stringify({ statusCode: 502, error: "Bad Gateway", message: "Dream run consolidation failed" }));

    const parsedLogs = logLines.flatMap((line) =>
      line.trim().split("\n").filter(Boolean).map((entry) => JSON.parse(entry) as Record<string, unknown>),
    );
    const dreamLogs = parsedLogs.filter(
      (entry) =>
        entry.msg === "Background memory consolidation failed" ||
        entry.msg === "Background memory consolidation cancelled" ||
        entry.msg === "Dream run failed",
    );
    expect(dreamLogs.length).toBeGreaterThanOrEqual(2);
    for (const entry of dreamLogs) {
      expect(Object.keys((entry.diagnostic ?? {}) as Record<string, unknown>).sort()).toEqual([
        "category",
        "exitCode",
        "exitCodeMissing",
        "firstTerminationCause",
        "signal",
        "signalMissing",
        "signalUnknown",
      ]);
      for (const forbidden of ["err", "stack", "runId", "agentId", "conversationId", "userId"]) {
        expect(Object.hasOwn(entry, forbidden)).toBe(false);
      }
    }
    const dreamLogsText = JSON.stringify(dreamLogs);
    const allLogsText = logLines.join("");
    const persistedText = JSON.stringify(
      (runsJson.runs as { failureReason?: unknown; diagnostic?: unknown }[]).map((r) => ({
        failureReason: r.failureReason,
        diagnostic: r.diagnostic,
      })),
    );
    for (const secret of [...canaries, root, agent.id, conversation.id, ...runIds]) {
      expect(bodyText).not.toContain(secret);
      expect(dreamLogsText).not.toContain(secret);
      expect(persistedText).not.toContain(secret);
    }
    for (const secret of [...canaries, root, ...runIds]) {
      expect(allLogsText).not.toContain(secret);
    }
    expect(Object.keys(runsJson.runs[0].diagnostic).sort()).toEqual([
      "category",
      "exitCode",
      "exitCodeMissing",
      "firstTerminationCause",
      "signal",
      "signalMissing",
      "signalUnknown",
    ]);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("requires a separate tool-free Antigravity probe for listing, saving and background execution", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-memory-agy-"));
  const fixture = await nativeRunnerFixture(root, { antigravity: true });
  let isolated = false;
  const proposeChanges = vi.fn(async (_input: unknown) => []);
  const adapter = Object.assign(() => ({ proposeChanges }), {
    probeIsolation: vi.fn(async () => ({ disposableHome: isolated, toolsDisabled: true, workspaceAccess: false })),
  });
  const runtime = { providerId: "antigravity-acp", modelName: "gemini-4-neon" };
  const app = createEntraServer({
    ...fixture.options, dreamIntervalMs: 80, memoryAdapters: new Map([[runtime.providerId, adapter]]),
  });
  async function call(method: "GET" | "POST" | "PATCH", path: string, payload?: object) {
    return app.inject({ method, url: "/api/" + path, payload, headers: { authorization: "Bearer " + app.authToken } });
  }
  try {
    await fixture.install("agy");
    await writeFile(join(root, "bin", "agy.fixture"), '{"fixture":true}');
    await fixture.install("codex");
    const profile = join(fixture.dataDir, "homes", "codex-app-server", ".profile");
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, "auth.json"), '{"fixture":true}');
    await app.ready();
    const { agent, conversation } = (await call("POST", "agents", {
      name: "Isolated", providerId: "codex-app-server", modelName: "codex-fast", greetingLanguage: "en",
    })).json();
    const route = "agents/" + agent.id + "/memory-runtime";
    const configure = () => call("PATCH", route, { runtime });
    expect((await call("GET", "memory-runtimes")).json()).toMatchObject({ models: [], reason: "isolation_unavailable" });
    expect((await configure()).statusCode).toBe(409);
    isolated = true;
    expect((await call("GET", "memory-runtimes")).json().models).toContainEqual(expect.objectContaining(runtime));
    expect((await configure()).statusCode).toBe(200);
    const calls = adapter.probeIsolation.mock.calls.length;
    await call("POST", "conversations/" + conversation.id + "/prompt", { content: "Fixture reply: private note" });
    await vi.waitFor(() => expect(proposeChanges).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(adapter.probeIsolation.mock.calls.length).toBeGreaterThan(calls);
    expect((await call("PATCH", route, { runtime: null })).statusCode).toBe(200);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
