import { it, expect } from "vitest";
import { PairingService } from "@entra/core";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateStorage,
  scope,
} from "../../../packages/core/test/turn-runtime-fixture.js";
import { createFixtureServer } from "./v40-app.js";

it("negotiates device writes, checks the host grant and rejects a revoked paired device", async () => {
  const dir = mkdtempSync(join(tmpdir(), "device-test-"));
  const storage = candidateStorage();
  const identity = new PairingService(storage, dir);
  const { pairing } = identity.createSession({
    tailnetEndpoint: "100.64.0.1:3192",
  });
  const { device, deviceToken } = identity.redeemSession({
    pairCode: pairing.pairCode,
    name: "Test",
    platform: "android",
    tailnetNodeName: "fixture.example.ts.net",
  });
  let allowed = false;
  const app = createFixtureServer({
    webDir: dir,
    execution: {
      storage,
      scope,
      authorize: () => true,
      allowDevice: (id, s) =>
        allowed && id === device.id && s.conversationId === "main",
      classify: () => "question",
      runner: async () => ({ type: "answer", body: "result" }),
    },
  });
  const headers = { authorization: "Bearer " + deviceToken };
  const post = (version: string) =>
    app.inject({
      method: "POST",
      url: "/api/conversations/main/prompt",
      headers: { ...headers, "x-entra-execution": version },
      payload: { runId: randomUUID(), content: "test" },
    });
  try {
    expect((await post("2")).statusCode).toBe(401);
    allowed = true;
    const caps = await app.inject({
      url: "/api/execution/capabilities",
      headers,
    });
    expect(caps.statusCode).toBe(200);
    expect(caps.json()).toMatchObject({
      version: 2,
      turns: true,
      completeResults: true,
    });
    for (const route of ["providers", "agents", "conversations"]) {
      const index = await app.inject({ url: "/api/" + route, headers });
      expect(index.statusCode).toBe(200);
      expect(index.json()[route][0]).toHaveProperty("id");
      expect(index.body).not.toMatch(
        /workspacePath|isolatedHomeDir|command|toolPermissions/,
      );
    }
    expect((await post("1")).statusCode).toBe(426);
    expect(storage.listMessages("main")).toHaveLength(0);
    expect((await post("2")).statusCode).toBe(202);
    const unlink = await app.inject({
      method: "DELETE",
      url: "/api/devices/current",
      headers: { ...headers, "x-entra-execution": "2" },
    });
    expect(unlink.statusCode).toBe(200);
    expect((await post("2")).statusCode).toBe(401);
  } finally {
    await app.close();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
