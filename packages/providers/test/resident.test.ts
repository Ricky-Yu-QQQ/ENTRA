import { describe, expect, it } from "vitest";
import {
  UsageCounter,
  runtimeCapabilities,
} from "../src/runtime-capabilities.js";

describe("resident drivers", () => {
  it("does not charge a resumed thread's unknown history", () => {
    const meter = new UsageCounter();
    expect(
      meter.snapshot({
        inputTokens: 100000,
        cachedInputTokens: 80000,
        outputTokens: 1000,
      }),
    ).toMatchObject({ inputTokens: 0, partial: true });
    const next = {
      inputTokens: 130000,
      cachedInputTokens: 105000,
      outputTokens: 1500,
    };
    expect(meter.snapshot(next)).toEqual({
      inputTokens: 30000,
      cachedInputTokens: 25000,
      outputTokens: 500,
      partial: true,
    });
    expect(meter.snapshot(next)).toEqual(meter.snapshot(next));
  });
  it("preserves confirmed increments across compaction and distinguishes missing cache from zero", () => {
    const meter = new UsageCounter({
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
    });
    expect(
      meter.snapshot({ inputTokens: 90, outputTokens: 4, cachedInputTokens: 0 })
        .cachedInputTokens,
    ).toBe(0);
    meter.reset();
    expect(meter.snapshot({ inputTokens: 10, outputTokens: 1 })).toEqual({
      inputTokens: 100,
      outputTokens: 5,
      partial: false,
    });
  });
  it("does not treat ACP cancellation as safe resume or inference as sandboxing", () => {
    const caps = runtimeCapabilities("grok-acp", {
      supportsResume: true,
      supportsSteer: false,
    });
    expect(caps.cancellation.afterCancelResume).toBe("unknown");
    expect(caps.ephemeralBackgroundRun).not.toBe("verified");
    expect(
      runtimeCapabilities("codex-app-server", {}, { isolatedProbe: true })
        .ephemeralBackgroundRun,
    ).toBe("verified");
    expect(
      runtimeCapabilities("codex-app-server", {}, { isolatedProbe: false })
        .ephemeralBackgroundRun,
    ).toBe("unsupported");
    expect(caps.resumePromptUpdate).toBe("create_only");
    expect(
      runtimeCapabilities("codex-app-server", {
        supportsResume: true,
        supportsSteer: false,
      }).immediateSteer,
    ).toBe("unsupported");
  });
});
