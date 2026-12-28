import { describe, expect, it } from "vitest";
import {
  AgentSchema, AgentAvatarDesignSchema, AgentCloudIdentitySchema, avatarTricks, isGrayAvatarTint,
  ApprovalSchema,
  ConversationSchema,
  DailyTokenUsageSchema,
  DreamFailureReasonSchema,
  DreamRunDiagnosticSchema,
  DreamRunSchema,
  IsolatedRunErrorCategorySchema,
  IsolatedRunSignalSchema,
  dreamFailureReasonForCategory,
  MemoryItemSchema,
  OutcomeSchema,
  PairingPayloadSchema,
  ProviderProfileSchema,
  ReplyTargetSchema,
  SkillSchema,
  TaskEventSchema,
  TaskSchema,
  parseWorkspaceItemId,
  restrictedUsageId,
  workspaceItemId,
  groupBotIdentities,
  resolveBotIdentity,
  supportsConnectorCapability,
} from "../src/index.js";

describe("@entra/contracts", () => {
  it("reserves gray tints at creation without losing stored designs or the black and white theme pair", () => {
    for (const tint of ["#191919", "#808080", "#94949b", "#D5D5D5", "#eeeeee"]) {
      expect(isGrayAvatarTint(tint)).toBe(true);
      expect(AgentAvatarDesignSchema.shape.tint.parse(tint)).toBe(tint);
    }
    for (const tint of [null, "#FFFFFF", "#000000", "#111112", "#1d8cff", "#fe8eaa"]) expect(isGrayAvatarTint(tint)).toBe(false);
  });

  it("preserves legacy avatars and validates each optional motion setting", () => {
    const legacy = { shape: "round", eyes: "classic", accessory: "glasses", brows: "none" };
    expect(AgentAvatarDesignSchema.parse(legacy)).toEqual(legacy);
    const glance = { ...legacy, shape: "orb", accessory: "none", eyes: "glance", material: "flat" };
    expect(AgentAvatarDesignSchema.parse(glance)).toEqual(glance);
    const avatar = { ...legacy, eyes: "large", accessory: "frost", glasses: "tea", material: "short",
      tint: "#Fe8Eaa", tricks: [...avatarTricks], trickInterval: "often" };
    expect(AgentAvatarDesignSchema.parse(avatar)).toEqual(avatar);
    expect(AgentAvatarDesignSchema.parse({ ...avatar, tricks: [] }).tricks).toEqual([]);
    for (const fields of [{ tricks: ["flip", "flip"] }, { tricks: ["spin!"] }, { trickInterval: "fast" }, { tint: "red" }]) {
      expect(AgentAvatarDesignSchema.safeParse({ ...avatar, ...fields }).success).toBe(false);
    }
  });

  it("validates core M1-M5 schemas", () => {
    const now = new Date().toISOString();
    expect(
      ProviderProfileSchema.parse({
        id: "codex-default",
        name: "Codex CLI",
        kind: "codex-app-server",
        command: "codex",
        args: ["app-server"],
        isolatedHomeDir: "/tmp/entra/homes/codex/default",
        isolationMode: "l2-sandbox",
        capabilities: {
          nativeSystemPrompt: true,
          projectInstructions: true,
          supportsResume: true,
          supportsSteer: true,
          supportsMcp: true,
          supportsMediaInput: true,
          reportsCacheMetrics: true,
        },
        status: "ready",
        updatedAt: now,
      }).kind,
    ).toBe("codex-app-server");

    expect(
      AgentSchema.parse({
        id: "agent-1",
        name: "Coder",
        description: "Codex engineer",
        role: "build",
        providerId: "codex-default",
        memoryScopes: ["user.public", "project.shared", "agent.private"],
        skillScopes: ["user.global", "project.shared"],
        toolPermissions: ["read", "write", "shell"],
        workspacePath: "/tmp/ws",
        status: "idle",
        createdAt: now,
        updatedAt: now,
      }).role,
    ).toBe("build");

    expect(
      ConversationSchema.parse({
        id: "conv-1",
        title: "Bootstrap",
        agentId: "agent-1",
        workspacePath: "/tmp/ws",
        compactionEpoch: 0,
        createdAt: now,
        updatedAt: now,
      }).compactionEpoch,
    ).toBe(0);

    expect(
      TaskSchema.parse({
        id: "task-1",
        agentId: "agent-1",
        title: "Build",
        description: "Run build",
        status: "CREATED",
        attemptCount: 0,
        createdAt: now,
        updatedAt: now,
      }).status,
    ).toBe("CREATED");

    expect(
      TaskEventSchema.parse({
        seq: 1,
        id: "evt-1",
        type: "trace_metrics",
        payload: { ttftMs: 120, cacheHitRate: 0.85 },
        createdAt: now,
      }).seq,
    ).toBe(1);

    expect(
      ApprovalSchema.parse({
        id: "app-1",
        taskId: "task-1",
        runId: "run-1",
        conversationId: "conv-1",
        toolName: "shell",
        summary: "Run test",
        commandOrArgs: "npm test",
        riskLevel: "medium",
        status: "pending",
        idempotencyKey: "k-1",
        createdAt: now,
      }).status,
    ).toBe("pending");

    expect(
      PairingPayloadSchema.parse({
        version: 1,
        tailnetEndpoint: "100.64.0.1:3192",
        pairCode: "ABCD-1234",
        serverPubKey: "pk_test",
        expiresAt: now,
      }).version,
    ).toBe(1);

    expect(
      MemoryItemSchema.parse({
        id: "mem-1",
        scope: "project.shared",
        ownerId: "proj-1",
        type: "profile",
        title: "Stack",
        content: "Flutter + TS",
        version: 1,
        editedBy: "user",
        confidence: 1,
        createdAt: now,
        updatedAt: now,
      }).scope,
    ).toBe("project.shared");

    expect(
      DreamRunSchema.parse({
        id: "dream-1",
        trigger: "manual",
        status: "completed",
        transcriptCount: 1,
        appliedCount: 0,
        rejectedCount: 0,
        startedAt: now,
      }).trigger,
    ).toBe("manual");

    expect(
      OutcomeSchema.parse({
        id: "out-1",
        ownerId: "user",
        title: "ENTRA 1.0",
        aim: "Ship workspace",
        status: "active",
        needs: [],
        results: [],
        routineIds: [],
        taskIds: [],
        updatedAt: now,
      }).status,
    ).toBe("active");

    expect(
      SkillSchema.parse({
        id: "skill-1",
        slug: "test-skill",
        name: "Test Skill",
        description: "Desc",
        scope: "agent.private",
        ownerId: "agent-1",
        currentVersion: 1,
        validationStatus: "candidate",
        markdownContent: "# Skill",
        metrics: {
          retrievedCount: 0,
          loadedCount: 0,
          usedCount: 0,
          succeededCount: 0,
          failedCount: 0,
          userModifiedCount: 0,
        },
        updatedAt: now,
      }).validationStatus,
    ).toBe("candidate");
  });

  it("validates legacy, attributed, and restricted daily token usage rows", () => {
    const base = {
      day: "2026-12-21",
      providerId: "codex-app-server",
      replies: 5,
      inputTokens: 11021535,
      cachedInputTokens: 10881848,
      outputTokens: 32723,
    };
    expect(DailyTokenUsageSchema.parse({ ...base, conversationId: "conv-1", agentId: "agent-1" })).toEqual({
      ...base,
      conversationId: "conv-1",
      agentId: "agent-1",
    });
    expect(DailyTokenUsageSchema.parse({
      ...base,
      conversationId: "conv-2",
      agentId: "agent-2",
      conversationTitle: "Visible workspace",
      conversationKind: "side",
      agentName: "Linux Bot",
    })).toMatchObject({
      conversationTitle: "Visible workspace",
      conversationKind: "side",
      agentName: "Linux Bot",
    });
    const restricted = DailyTokenUsageSchema.parse({
      ...base,
      conversationId: restrictedUsageId,
      agentId: restrictedUsageId,
      restricted: true,
    });
    expect(restricted).toMatchObject({
      conversationId: restrictedUsageId,
      agentId: restrictedUsageId,
      restricted: true,
    });
    const hostId = "a".repeat(64);
    expect(parseWorkspaceItemId(workspaceItemId(hostId, restrictedUsageId))).toEqual({
      hostId,
      id: restrictedUsageId,
    });
    expect(DailyTokenUsageSchema.safeParse({
      ...base,
      conversationId: "conv-3",
      agentId: "agent-3",
      conversationKind: "unknown",
    }).success).toBe(false);
  });

  it("resolves, groups, and capability-checks cloud Bot identities", () => {
    const verifiedA = {
      id: "dot-id",
      name: "OpenAI Dot",
      providerId: "external-dot-mcp",
      hostId: "host-a",
      hostName: "Mac",
      cloudIdentity: AgentCloudIdentitySchema.parse({
        principalId: "dot:v1:abc",
        source: "dot_worker_mesh",
        status: "verified",
        issuer: "https://entra-dot-0123456789abcdef.example.workers.dev",
        accountLabel: "entra-dot-0123456789abcdef.example.workers.dev",
        authEpoch: "a".repeat(24),
      }),
    };
    const verifiedB = {
      ...verifiedA,
      id: "host-b~dot-id",
      hostId: "host-b",
      hostName: "Linux",
    };
    const otherPrincipal = {
      ...verifiedA,
      id: "dot-other",
      hostId: "host-c",
      cloudIdentity: { ...verifiedA.cloudIdentity, principalId: "dot:v1:xyz" },
    };
    const switchedEpoch = {
      ...verifiedA,
      id: "dot-epoch",
      hostId: "host-d",
      cloudIdentity: { ...verifiedA.cloudIdentity, authEpoch: "b".repeat(24) },
    };
    const legacyA = {
      id: "dot-id",
      name: "OpenAI Dot",
      providerId: "external-dot-mcp",
      hostId: "host-e",
      cloudIdentity: { source: "dot_legacy" as const, status: "unverified" as const, reason: "legacy_binding" as const },
    };
    const legacyB = {
      ...legacyA,
      hostId: "host-f",
    };
    const missingCloud = {
      id: "dot-missing",
      name: "OpenAI Dot",
      providerId: "external-dot-mcp",
      hostId: "host-g",
    };
    const localBot = {
      id: "local-1",
      name: "OpenAI Dot",
      providerId: "codex-app-server",
    };

    expect(resolveBotIdentity(localBot)).toEqual({ kind: "local", groupKey: "agent:local-1", verified: true });
    expect(resolveBotIdentity(missingCloud)).toEqual({
      kind: "cloud_unverified",
      groupKey: "unverified:host-g:dot-missing",
      reason: "missing_identity",
      verified: false,
    });

    const groups = groupBotIdentities([verifiedA, verifiedB, otherPrincipal, switchedEpoch, legacyA, legacyB, missingCloud, localBot]);
    expect(groups.map((g) => [g.identity.kind, g.items.length])).toEqual([
      ["cloud_verified", 2],
      ["cloud_verified", 1],
      ["cloud_verified", 1],
      ["cloud_unverified", 1],
      ["cloud_unverified", 1],
      ["cloud_unverified", 1],
      ["local", 1],
    ]);

    expect(supportsConnectorCapability({ providerId: "external-dot-mcp" }, "gmail")).toBe(false);
    expect(supportsConnectorCapability({ providerId: "external-dot-mcp", connectorCapabilities: [] }, "gmail")).toBe(false);
    expect(supportsConnectorCapability({ providerId: "external-dot-mcp", connectorCapabilities: ["gmail"] }, "gmail")).toBe(true);
    expect(supportsConnectorCapability({ providerId: "codex-app-server" }, "gmail")).toBe(true);
    expect(supportsConnectorCapability({ providerId: "codex-app-server", connectorCapabilities: ["github"] }, "gmail")).toBe(false);
  });

  it("validates allowlisted DreamRun diagnostics, failure reasons, and cancelled status", () => {
    const now = new Date().toISOString();
    for (const category of IsolatedRunErrorCategorySchema.options) {
      const diagnostic = DreamRunDiagnosticSchema.parse({
        category,
        exitCode: category === "non_zero_exit" ? 1 : null,
        exitCodeMissing: category !== "non_zero_exit",
        signal: category === "signal_terminated" ? "SIGTERM" : null,
        signalMissing: category !== "signal_terminated",
        signalUnknown: false,
        firstTerminationCause:
          category === "timeout" || category === "cancelled" || category === "output_limit_exceeded"
            ? category
            : null,
      });
      const reason = dreamFailureReasonForCategory(category);
      expect(DreamFailureReasonSchema.options).toContain(reason);
      expect(
        DreamRunSchema.parse({
          id: "dream-diag",
          trigger: "schedule",
          status: category === "cancelled" ? "cancelled" : "failed",
          transcriptCount: 1,
          appliedCount: 0,
          rejectedCount: 0,
          startedAt: now,
          finishedAt: now,
          ...(category === "cancelled" ? {} : { failureReason: reason }),
          diagnostic,
        }),
      ).toMatchObject({ diagnostic });
    }

    // Legacy records without diagnostic/failureReason continue to parse.
    expect(
      DreamRunSchema.parse({
        id: "dream-legacy",
        trigger: "manual",
        status: "failed",
        transcriptCount: 0,
        appliedCount: 0,
        rejectedCount: 0,
        startedAt: now,
      }).diagnostic,
    ).toBeUndefined();

    // Missing/unknown signal and strict allowlist enforcement.
    expect(
      DreamRunDiagnosticSchema.parse({
        category: "unknown",
        exitCode: null,
        exitCodeMissing: true,
        signal: null,
        signalMissing: false,
        signalUnknown: true,
        firstTerminationCause: null,
      }).signal,
    ).toBeNull();
    expect(
      DreamRunDiagnosticSchema.safeParse({
        category: "unknown",
        exitCode: 0,
        exitCodeMissing: false,
        signal: null,
        signalMissing: true,
        signalUnknown: false,
        firstTerminationCause: null,
        stderr: "CANARY_SECRET",
      }).success,
    ).toBe(false);
    expect(
      DreamRunDiagnosticSchema.safeParse({
        category: "non_zero_exit",
        exitCode: 1.5,
        exitCodeMissing: false,
        signal: null,
        signalMissing: true,
        signalUnknown: false,
        firstTerminationCause: null,
      }).success,
    ).toBe(false);
    expect(IsolatedRunSignalSchema.safeParse("SIGFAKE_CANARY").success).toBe(false);
    expect(
      DreamRunSchema.safeParse({
        id: "dream-raw-reason",
        trigger: "schedule",
        status: "failed",
        transcriptCount: 0,
        appliedCount: 0,
        rejectedCount: 0,
        startedAt: now,
        failureReason: "raw error text with secret",
      }).success,
    ).toBe(false);
  });

  it("validates compact reply target summaries for cross-page quotes", () => {
    expect(ReplyTargetSchema.parse({ role: "user", content: "Earlier prompt" })).toEqual({
      role: "user",
      content: "Earlier prompt",
    });
    expect(ReplyTargetSchema.parse({
      role: "assistant",
      content: "",
      attachmentCount: 2,
      firstAttachmentName: "report.pdf",
      authorAgentId: "agent-1",
    })).toEqual({
      role: "assistant",
      content: "",
      attachmentCount: 2,
      firstAttachmentName: "report.pdf",
      authorAgentId: "agent-1",
    });
    expect(ReplyTargetSchema.parse({
      role: "system",
      content: "",
      assistantInteraction: {
        requestId: "req-1",
        kind: "reply",
        peerAgentId: "agent-1",
        peerName: "Builder",
        peerConversationId: "side-1",
        workspaceTitle: "Release notes",
        workspaceActivity: "completed",
      },
    })).toMatchObject({
      role: "system",
      assistantInteraction: { workspaceTitle: "Release notes" },
    });
    expect(ReplyTargetSchema.safeParse({ role: "unknown", content: "x" }).success).toBe(false);
  });
});
