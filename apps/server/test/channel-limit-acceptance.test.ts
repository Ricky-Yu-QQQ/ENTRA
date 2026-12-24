import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EntraDatabase } from "@entra/storage";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import * as resolver from "../../../packages/providers/src/runner-executable.js";
import { createEntraServer } from "../src/app.js";

const fixture = await readFile(new URL("./fixtures/runner-device-login.cjs", import.meta.url), "utf8");
const options = {
  simulatedProviders: false,
  worktrees: false,
  acpProviders: [],
  dreamOnRunFinished: false,
  dreamIntervalMs: 0,
  routinePollIntervalMs: 0,
};

function request(app: FastifyInstance, url: string, method: "GET" | "POST" | "PATCH" = "GET", payload?: object) {
  return app.inject({ method, url: `/api/${url}`, payload, headers: { authorization: `Bearer ${app.authToken}` } });
}

async function setupServer() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "entra-channel-limit-")));
  const dataDir = join(root, "data");
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "codex"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  await mkdir(join(root, "host-codex"), { recursive: true });
  await writeFile(join(root, "host-codex/auth.json"), '{"fixture":true}', { mode: 0o600 });
  vi.stubEnv("PATH", bin);
  vi.stubEnv("CODEX_HOME", join(root, "host-codex"));
  const resolve = resolver.resolveRunnerExecutable;
  const resolveSpy = vi.spyOn(resolver, "resolveRunnerExecutable").mockImplementation((command, cwd, path, runner, isolated) =>
    resolve(command, cwd, path, runner, isolated, "linux", "x64"));
  const app = createEntraServer({ ...options, dataDir });
  await app.ready();
  const cleanup = async () => {
    await app.close();
    resolveSpy.mockRestore();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  };
  return { root, dataDir, app, cleanup };
}

it("validates channel discussion settings, decouples task acceptance from 10/10 limit, and supports continue/continuous/loop/stop", async () => {
  const { root, dataDir, app, cleanup } = await setupServer();
  try {
    const dev = (await request(app, "agents", "POST", { name: "Dev", providerId: "codex-app-server" })).json().agent.id;
    const qa = (await request(app, "agents", "POST", { name: "QA", providerId: "codex-app-server" })).json().agent.id;

    // 1. Validate discussionMode & discussionLimit bounds on POST and PATCH.
    expect((await request(app, "channels", "POST", { title: "Bad0", memberIds: [dev], discussionLimit: 0 })).statusCode).toBe(400);
    expect((await request(app, "channels", "POST", { title: "Bad201", memberIds: [dev], discussionLimit: 201 })).statusCode).toBe(400);
    expect((await request(app, "channels", "POST", { title: "BadMode", memberIds: [dev], discussionMode: "forever" })).statusCode).toBe(400);

    const limitedChannel = (await request(app, "channels", "POST", { title: "Limited", memberIds: [dev, qa] })).json().channel;
    expect((await request(app, `channels/${limitedChannel.id}`, "PATCH", { discussionLimit: 0 })).statusCode).toBe(400);
    expect((await request(app, `channels/${limitedChannel.id}`, "PATCH", { discussionLimit: 201 })).statusCode).toBe(400);

    // 2. Dispatch a workspace task, fill free discussion to 10/10 BEFORE releasing result -> automatic acceptance at 10/10.
    const gateAfter = join(root, "gate-after");
    const sent = (
      await request(app, `channels/${limitedChannel.id}/messages`, "POST", {
        content: `Fixture accept work gate:${gateAfter}`,
        targetAgentIds: [dev],
      })
    ).json().message;
    await vi.waitFor(async () => {
      const snap = (await request(app, `channels/${limitedChannel.id}`)).json();
      expect(snap.pending).toBe(0);
      expect(snap.taskActivities.some((a: { taskTitle: string }) => a.taskTitle === "Release audit")).toBe(true);
    }, { timeout: 9000 });

    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      const now = new Date().toISOString();
      // Insert 9 more bot replies in the same root so free discussion hits 10/10 (1 ack + 9 = 10).
      for (let i = 2; i <= 10; i++) {
        db.appendChannelMessage({
          id: `fill-after-${i}`,
          channelId: limitedChannel.id,
          authorAgentId: i % 2 === 0 ? qa : dev,
          content: `Discussion fill ${i}`,
          replyToMessageId: sent.id,
          createdAt: now,
          artifacts: [],
          audience: { kind: "open", targets: [], root: sent.id, depth: 1 },
        });
      }
      db.sqlite
        .prepare(
          `INSERT INTO channel_rounds(root,channel_id,bonus_limit,paused_reason,paused_count,paused_limit,paused_at,stopped_at,loop_reset_seq,updated_at)
           VALUES(?,?,0,'limit_reached',10,10,?,NULL,0,?)`,
        )
        .run(sent.id, limitedChannel.id, now, now);
    } finally {
      db.close();
    }

    // Confirm paused at 10/10 before releasing worker result.
    const pausedBefore = (await request(app, `channels/${limitedChannel.id}`)).json();
    expect(pausedBefore.discussion).toMatchObject({ pausedReason: "limit_reached", used: 10, effectiveLimit: 10, canContinue: true });

    // Release workspace result after hitting 10/10; reviewer must auto-wake and accept without user input.
    await writeFile(gateAfter, "go");
    await vi.waitFor(async () => {
      const snap = (await request(app, `channels/${limitedChannel.id}`)).json();
      expect(snap.messages.filter((m: { content: string }) => m.content === "Acceptance done: rev 1")).toHaveLength(1);
      expect(snap.pending).toBe(0);
      expect(snap.discussion).toMatchObject({ pausedReason: "limit_reached", used: 10, effectiveLimit: 10 });
      expect(snap.taskActivities.some((a: { taskTitle: string; taskStatus: string }) => a.taskTitle === "Release audit" && a.taskStatus === "COMPLETED")).toBe(true);
    }, { timeout: 9000 });

    // 2b. Verify result arriving before and simultaneously with reply #10, plus ordinary new-round reply isolation and replay dedup.
    for (const timing of ["before", "simultaneous"] as const) {
      const gatePath = join(root, `gate-${timing}`);
      const room = (await request(app, "channels", "POST", { title: `Room-${timing}`, memberIds: [dev, qa] })).json().channel;
      const roomRoot = (
        await request(app, `channels/${room.id}/messages`, "POST", {
          content: `Fixture accept work gate:${gatePath}`,
          targetAgentIds: [dev],
        })
      ).json().message;
      await vi.waitFor(async () => {
        const snap = (await request(app, `channels/${room.id}`)).json();
        expect(snap.pending).toBe(0);
        expect(snap.taskActivities.some((a: { taskTitle: string }) => a.taskTitle === "Release audit")).toBe(true);
      }, { timeout: 9000 });
      const seedDb = new EntraDatabase(join(dataDir, "entra.sqlite"));
      try {
        const now = new Date().toISOString();
        const usedNow = (await request(app, `channels/${room.id}`)).json().discussion.used as number;
        const fillTarget = timing === "simultaneous" ? 8 : 9;
        for (let i = usedNow + 1; i <= fillTarget; i++) {
          seedDb.appendChannelMessage({
            id: `fill-${timing}-${i}`,
            channelId: room.id,
            authorAgentId: i % 2 === 0 ? qa : dev,
            content: `Fill ${timing} ${i}`,
            replyToMessageId: roomRoot.id,
            createdAt: now,
            artifacts: [],
            audience: { kind: "open", targets: [], root: roomRoot.id, depth: 1 },
          });
        }
      } finally {
        seedDb.close();
      }
      if (timing === "before") {
        // Send an ordinary message in a new round while task is still pending -> must not accept task.
        await request(app, `channels/${room.id}/messages`, "POST", { content: "Fixture ordinary new round", targetAgentIds: [dev] });
        await vi.waitFor(async () => {
          const snap = (await request(app, `channels/${room.id}`)).json();
          expect(snap.messages.some((m: { content: string }) => m.content === "Ordinary reply in new round")).toBe(true);
          expect(snap.pending).toBe(0);
        }, { timeout: 9000 });
        await writeFile(gatePath, "go");
        await vi.waitFor(async () => {
          const snap = (await request(app, `channels/${room.id}`)).json();
          expect(snap.messages.filter((m: { content: string }) => m.content === "Acceptance done: rev 1")).toHaveLength(1);
          expect(snap.taskActivities.some((a: { taskTitle: string; taskStatus: string }) => a.taskTitle === "Release audit" && a.taskStatus === "COMPLETED")).toBe(true);
        }, { timeout: 9000 });
        const snap = (await request(app, `channels/${room.id}`)).json();
        const ordMsg = snap.messages.find((m: { content: string }) => m.content === "Ordinary reply in new round");
        const accMsg = snap.messages.find((m: { content: string }) => m.content === "Acceptance done: rev 1");
        expect(accMsg.runId).not.toBe(ordMsg.runId);
      } else {
        // Simultaneous: send 10th reply (which releases worker gate) and a concurrent user follow-up.
        const simDb = new EntraDatabase(join(dataDir, "entra.sqlite"));
        try {
          const revThread = simDb.channelMemberThreads(room.id).find((m) => m.agentId === dev)!.threadId;
          const tenth = simDb.appendChannelMessage({
            id: `tenth-sim-${room.id}`,
            channelId: room.id,
            authorAgentId: qa,
            content: `Fixture tenth gate:${gatePath}`,
            replyToMessageId: roomRoot.id,
            createdAt: new Date().toISOString(),
            artifacts: [],
            audience: { kind: "direct", targets: [{ id: dev, name: "Dev" }], root: roomRoot.id, depth: 1 },
          });
          simDb.sqlite
            .prepare("INSERT INTO channel_wakes(thread,root,prompt,bound,depth) VALUES(?,?,?,?,1)")
            .run(revThread, roomRoot.id, tenth.id, tenth.seq);
        } finally {
          simDb.close();
        }
        await request(app, `channels/${room.id}/messages`, "POST", { content: "Fixture ordinary new round", targetAgentIds: [dev] });
        await vi.waitFor(async () => {
          const snap = (await request(app, `channels/${room.id}`)).json();
          expect(snap.messages.filter((m: { content: string }) => m.content === "Acceptance done: rev 1")).toHaveLength(1);
          expect(snap.taskActivities.some((a: { taskTitle: string; taskStatus: string }) => a.taskTitle === "Release audit" && a.taskStatus === "COMPLETED")).toBe(true);
        }, { timeout: 9000 });
        const checkDb = new EntraDatabase(join(dataDir, "entra.sqlite"));
        try {
          const count = checkDb.sqlite.prepare("SELECT count(*) n FROM channel_review_wakes WHERE channel_id=?").get(room.id)?.n;
          expect(count).toBe(1);
        } finally {
          checkDb.close();
        }
      }
    }

    // 3. Continue discussion from 10/10 -> bumps effective limit to 20.
    const continued = await request(app, `channels/${limitedChannel.id}/continue`, "POST", { root: sent.id });
    expect(continued.statusCode, continued.body).toBe(200);
    expect(continued.json().discussion).toMatchObject({ used: 10, effectiveLimit: 20, pausedReason: null });

    // 4. Supplement during acceptance at 10/10 -> rev 2 finishes and auto-accepts.
    const gateSup = join(root, "gate-sup");
    const supRoom = (
      await request(app, "channels", "POST", {
        title: "SupplementRoom",
        instructions: "supplement-once",
        memberIds: [dev, qa],
      })
    ).json().channel;
    const supRoot = (
      await request(app, `channels/${supRoom.id}/messages`, "POST", {
        content: `Fixture accept work gate:${gateSup}`,
        targetAgentIds: [dev],
      })
    ).json().message;
    await vi.waitFor(async () => {
      const snap = (await request(app, `channels/${supRoom.id}`)).json();
      expect(snap.pending).toBe(0);
      expect(snap.taskActivities.some((a: { taskTitle: string }) => a.taskTitle === "Release audit")).toBe(true);
    }, { timeout: 9000 });
    const db2 = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      const now = new Date().toISOString();
      for (let i = 2; i <= 10; i++) {
        db2.appendChannelMessage({
          id: `fill-sup-${i}`,
          channelId: supRoom.id,
          authorAgentId: i % 2 === 0 ? qa : dev,
          content: `Sup fill ${i}`,
          replyToMessageId: supRoot.id,
          createdAt: now,
          artifacts: [],
          audience: { kind: "open", targets: [], root: supRoot.id, depth: 1 },
        });
      }
      db2.sqlite
        .prepare(
          `INSERT INTO channel_rounds(root,channel_id,bonus_limit,paused_reason,paused_count,paused_limit,paused_at,stopped_at,loop_reset_seq,updated_at)
           VALUES(?,?,0,'limit_reached',10,10,?,NULL,0,?)`,
        )
        .run(supRoot.id, supRoom.id, now, now);
    } finally {
      db2.close();
    }
    await writeFile(gateSup, "go");
    await vi.waitFor(async () => {
      const snap = (await request(app, `channels/${supRoom.id}`)).json();
      expect(snap.messages.some((m: { content: string }) => m.content === "补充复核已派发。")).toBe(true);
      expect(snap.messages.some((m: { content: string }) => m.content === "Acceptance done: rev 2")).toBe(true);
      expect(snap.taskActivities.some((a: { taskTitle: string; taskStatus: string }) => a.taskTitle === "Release audit" && a.taskStatus === "COMPLETED")).toBe(true);
      expect(snap.discussion.used).toBe(10);
    }, { timeout: 12000 });

    // 5. Raised limit via PATCH and continuous mode cross 10 replies, while default limited channel still pauses at 10/10.
    const continuousRoom = (
      await request(app, "channels", "POST", {
        title: "ContinuousRoom",
        memberIds: [dev, qa],
        discussionMode: "continuous",
      })
    ).json().channel;
    const raisedRoom = (await request(app, "channels", "POST", { title: "RaisedRoom", memberIds: [dev, qa] })).json().channel;
    expect((await request(app, `channels/${raisedRoom.id}`, "PATCH", { discussionLimit: 13 })).statusCode).toBe(200);
    const defaultRoom = (await request(app, "channels", "POST", { title: "DefaultRoom", memberIds: [dev, qa] })).json().channel;
    await request(app, `channels/${continuousRoom.id}/messages`, "POST", { content: "Fixture vary: start", targetAgentIds: [dev] });
    await request(app, `channels/${raisedRoom.id}/messages`, "POST", { content: "Fixture vary: start", targetAgentIds: [dev] });
    await request(app, `channels/${defaultRoom.id}/messages`, "POST", { content: "Fixture vary: start", targetAgentIds: [dev] });
    await vi.waitFor(async () => {
      const cont = (await request(app, `channels/${continuousRoom.id}`)).json();
      const raised = (await request(app, `channels/${raisedRoom.id}`)).json();
      const def = (await request(app, `channels/${defaultRoom.id}`)).json();
      expect(cont.discussion.pausedReason).toBe("loop_detected");
      expect(cont.discussion.used).toBeGreaterThan(10);
      expect(raised.discussion).toMatchObject({ pausedReason: "limit_reached", used: 13, effectiveLimit: 13 });
      expect(def.discussion).toMatchObject({ pausedReason: "limit_reached", used: 10, effectiveLimit: 10 });
    }, { timeout: 15000 });

    // 5b. Repeated identical mutual-mention loop stops immediately at 3 replies with loop_detected.
    const pingRoom = (
      await request(app, "channels", "POST", { title: "PingRoom", memberIds: [dev, qa], discussionMode: "continuous" })
    ).json().channel;
    await request(app, `channels/${pingRoom.id}/messages`, "POST", { content: "Ping cycle", targetAgentIds: [dev] });
    await vi.waitFor(async () => {
      const snap = (await request(app, `channels/${pingRoom.id}`)).json();
      expect(snap.discussion).toMatchObject({ pausedReason: "loop_detected", used: 3 });
    }, { timeout: 9000 });

    // 6. Manual stop prevents automatic continuation.
    const stopRoom = (
      await request(app, "channels", "POST", { title: "StopRoom", memberIds: [dev, qa], discussionMode: "continuous" })
    ).json().channel;
    await request(app, `channels/${stopRoom.id}/messages`, "POST", { content: "Fixture hold stop", targetAgentIds: [dev] });
    await vi.waitFor(async () => {
      expect((await request(app, `channels/${stopRoom.id}`)).json().discussion.canStop).toBe(true);
    }, { timeout: 5000 });
    expect((await request(app, `channels/${stopRoom.id}/stop`, "POST", {})).statusCode).toBe(204);
    const stopped = (await request(app, `channels/${stopRoom.id}`)).json();
    expect(stopped.discussion).toMatchObject({ pausedReason: "stopped", canContinue: false, canStop: false });
    expect((await request(app, `channels/${stopRoom.id}/continue`, "POST", {})).statusCode).toBe(409);
  } finally {
    await cleanup();
  }
}, 45_000);
