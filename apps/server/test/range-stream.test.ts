import { mkdtempSync, linkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { LocalFileStore } from "@entra/storage";
import { RunArtifacts } from "@entra/core";
import { EntraDatabase } from "@entra/storage";
import { parseByteRange } from "../src/range-stream.js";
import { createEntraServer } from "../src/app.js";

describe("parseByteRange", () => {
  it("handles missing, closed, open-ended, suffix, clamped, and multi-range headers", () => {
    expect(parseByteRange(undefined, 100)).toEqual({ kind: "full" });
    expect(parseByteRange("", 100)).toEqual({ kind: "full" });
    expect(parseByteRange("bytes=0-9", 100)).toEqual({
      kind: "partial", start: 0, end: 9, length: 10, totalSize: 100,
    });
    expect(parseByteRange("bytes=25-49", 100)).toEqual({
      kind: "partial", start: 25, end: 49, length: 25, totalSize: 100,
    });
    expect(parseByteRange("bytes=90-9999", 100)).toEqual({
      kind: "partial", start: 90, end: 99, length: 10, totalSize: 100,
    });
    expect(parseByteRange("bytes=99-99", 100)).toEqual({
      kind: "partial", start: 99, end: 99, length: 1, totalSize: 100,
    });
    expect(parseByteRange("bytes=50-", 100)).toEqual({
      kind: "partial", start: 50, end: 99, length: 50, totalSize: 100,
    });
    expect(parseByteRange("bytes=-12", 100)).toEqual({
      kind: "partial", start: 88, end: 99, length: 12, totalSize: 100,
    });
    expect(parseByteRange("bytes=-500", 100)).toEqual({
      kind: "partial", start: 0, end: 99, length: 100, totalSize: 100,
    });
    // Multi-range valid fallback to full 200 per RFC 9110 §14.2.
    expect(parseByteRange("bytes=0-5, 10-15", 100)).toEqual({ kind: "full" });
    // Empty file serves full 200 without Range, 416 with any Range.
    expect(parseByteRange(undefined, 0)).toEqual({ kind: "full" });
    expect(parseByteRange("bytes=0-0", 0)).toEqual({ kind: "unsatisfiable", totalSize: 0 });
    expect(parseByteRange("bytes=-1", 0)).toEqual({ kind: "unsatisfiable", totalSize: 0 });
  });

  it("rejects malformed, reversed, out-of-bounds, and unsafe-integer ranges", () => {
    for (const header of [
      "items=0-5",
      "bytes=",
      "bytes=-",
      "bytes=-0",
      "bytes=10-5",
      "bytes=100-",
      "bytes=100-120",
      "bytes=0-5, 200-300",
      "bytes=0-5, invalid",
      "bytes=999999999999999999999-",
    ]) {
      expect(parseByteRange(header, 100), header).toEqual({
        kind: "unsatisfiable",
        totalSize: 100,
      });
    }
  });
});

it("streams /api/artifacts/:id with Range, HEAD, 416, and refuses >4MB base64 buffering", async () => {
  const root = mkdtempSync(join(tmpdir(), "entra-range-artifact-"));
  const dataDir = join(root, "data");
  const app = createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, dreamIntervalMs: 0 });
  try {
    await app.ready();
    const files = new LocalFileStore(dataDir);
    const store = new RunArtifacts(files);
    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    const artifact = store.importArtifact("clip.mp4", "file", payload, "video/mp4");

    const largeSize = 4 * 1024 * 1024 + 512 * 1024;
    const largeId = randomUUID();
    const largeBuf = Buffer.alloc(largeSize);
    for (let i = 0; i < largeSize; i += 4096) {
      largeBuf[i] = i % 251;
    }
    const tailMarker = Buffer.from("END-MARKER-BYTES");
    tailMarker.copy(largeBuf, largeSize - tailMarker.length);
    files.write("artifacts", `${largeId}/content`, largeBuf);
    files.write("artifacts", `${largeId}/metadata.json`, JSON.stringify({
      id: largeId,
      name: "large.mp4",
      kind: "file",
      path: `${largeId}/content`,
      mimeType: "video/mp4",
      sizeBytes: largeSize,
      preview: null,
      createdAt: new Date().toISOString(),
    }));

    const auth = { authorization: `Bearer ${app.authToken}` };

    // Full GET
    const full = await app.inject({ url: `/api/artifacts/${artifact.id}`, headers: auth });
    expect(full.statusCode).toBe(200);
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-length"]).toBe(String(payload.length));
    expect(full.headers["content-type"]).toContain("video/mp4");
    expect(full.headers["content-disposition"]).toBe("attachment");
    expect(full.headers["x-content-type-options"]).toBe("nosniff");
    expect(full.headers["cache-control"]).toBe("no-store");
    expect(full.rawPayload).toEqual(payload);

    // HEAD full
    const headFull = await app.inject({ method: "HEAD", url: `/api/artifacts/${artifact.id}`, headers: auth });
    expect(headFull.statusCode).toBe(200);
    expect(headFull.headers["accept-ranges"]).toBe("bytes");
    expect(headFull.headers["content-length"]).toBe(String(payload.length));
    expect(headFull.rawPayload.length).toBe(0);

    // HEAD partial
    const headPart = await app.inject({
      method: "HEAD",
      url: `/api/artifacts/${artifact.id}`,
      headers: { ...auth, range: "bytes=2-7" },
    });
    expect(headPart.statusCode).toBe(206);
    expect(headPart.headers["content-range"]).toBe(`bytes 2-7/${payload.length}`);
    expect(headPart.headers["content-length"]).toBe("6");
    expect(headPart.rawPayload.length).toBe(0);

    // GET single closed range, open-ended, suffix, clamped
    for (const [range, start, end] of [
      ["bytes=0-9", 0, 9],
      ["bytes=10-19", 10, 19],
      ["bytes=30-", 30, payload.length - 1],
      ["bytes=-5", payload.length - 5, payload.length - 1],
      ["bytes=32-99999", 32, payload.length - 1],
    ] as const) {
      const res = await app.inject({
        url: `/api/artifacts/${artifact.id}`,
        headers: { ...auth, range },
      });
      expect(res.statusCode, range).toBe(206);
      expect(res.headers["content-range"]).toBe(`bytes ${start}-${end}/${payload.length}`);
      expect(res.headers["content-length"]).toBe(String(end - start + 1));
      expect(res.rawPayload).toEqual(payload.subarray(start, end + 1));
    }

    // 416 out-of-bounds & malformed
    const invalid = await app.inject({
      url: `/api/artifacts/${artifact.id}`,
      headers: { ...auth, range: `bytes=${payload.length}-` },
    });
    expect(invalid.statusCode).toBe(416);
    expect(invalid.headers["content-range"]).toBe(`bytes */${payload.length}`);

    // Large (>4 MB) artifact streams cleanly via Range, rejects base64 encoding.
    const largeRange = await app.inject({
      url: `/api/artifacts/${largeId}`,
      headers: { ...auth, range: `bytes=${largeSize - tailMarker.length}-${largeSize - 1}` },
    });
    expect(largeRange.statusCode).toBe(206);
    expect(largeRange.headers["content-range"]).toBe(`bytes ${largeSize - tailMarker.length}-${largeSize - 1}/${largeSize}`);
    expect(largeRange.rawPayload).toEqual(tailMarker);

    const largeBase64 = await app.inject({
      url: `/api/artifacts/${largeId}?encoding=base64`,
      headers: auth,
    });
    expect(largeBase64.statusCode).toBe(413);

    // Unauthenticated & malformed IDs
    expect((await app.inject({ url: `/api/artifacts/${artifact.id}` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/artifacts/not-a-uuid`, headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/artifacts/${randomUUID()}`, headers: auth })).statusCode).toBe(404);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("streams message files with Range, enforces #361 local-only bounds, and blocks path escapes", async () => {
  const root = mkdtempSync(join(tmpdir(), "entra-msg-stream-"));
  const workspaceDir = join(root, "workspace");
  const outsideDir = join(root, "outside");
  const hiddenDir = join(workspaceDir, ".hidden");
  const dataDir = join(root, "data");
  vi.stubEnv("ENTRA_MESSAGE_FILE_ROOTS", workspaceDir);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(hiddenDir, { recursive: true });

  const app = createEntraServer({ dataDir, simulatedProviders: true, worktrees: false, dreamIntervalMs: 0 });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const auth = { authorization: `Bearer ${app.authToken}` };

  const http = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${address}${path}`, { ...init, headers: { ...auth, ...(init.headers ?? {}) } });
    return res;
  };

  try {
    const videoFile = join(workspaceDir, "demo.mp4");
    const videoSize = 4 * 1024 * 1024 + 256 * 1024;
    const videoBuf = Buffer.alloc(videoSize, 0x41);
    const slice = Buffer.from("VIDEO-TAIL-SLICE");
    slice.copy(videoBuf, videoSize - slice.length);
    writeFileSync(videoFile, videoBuf);

    const outsideFile = join(outsideDir, "private.mp4");
    const outsideBuf = Buffer.from("LOCAL-ONLY-PRIVATE-VIDEO");
    writeFileSync(outsideFile, outsideBuf);

    const siblingOutside = join(outsideDir, "unlinked.txt");
    writeFileSync(siblingOutside, "MUST-NOT-OPEN");

    const hiddenFile = join(hiddenDir, "secret.txt");
    writeFileSync(hiddenFile, "HIDDEN-SECRET");

    const symlinkFile = join(workspaceDir, "alias.mp4");
    symlinkSync(videoFile, symlinkFile);

    const hardlinkFile = join(workspaceDir, "hardlink.mp4");
    const targetForHardlink = join(workspaceDir, "hard-target.mp4");
    writeFileSync(targetForHardlink, "HARDLINK-BODY");
    linkSync(targetForHardlink, hardlinkFile);

    const replaceableFile = join(workspaceDir, "swap.txt");
    writeFileSync(replaceableFile, "ORIGINAL-INODE");

    const created = await (await http("/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "streamer", providerId: "simulated", greetingLanguage: "en" }),
    })).json();
    const convPath = `/api/conversations/${created.conversation.id}`;
    const promptRes = await http(`${convPath}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "prepare files" }),
    });
    expect(promptRes.status).toBe(202);
    await vi.waitFor(async () => {
      const data = await (await http("/api/conversations")).json();
      expect(data.conversations.find((c: { id: string }) => c.id === created.conversation.id)?.activeRunId).toBeNull();
    }, { timeout: 5000 });
    const message = (await (await http(`${convPath}/messages`)).json()).messages.at(-1);

    const videoUrl = pathToFileURL(videoFile).href;
    const outsideUrl = outsideFile.replaceAll("\\", "/");
    const hiddenUrl = pathToFileURL(hiddenFile).href;
    const symlinkUrl = pathToFileURL(symlinkFile).href;
    const hardlinkUrl = pathToFileURL(hardlinkFile).href;
    const swapUrl = pathToFileURL(replaceableFile).href;
    const siblingUrl = pathToFileURL(siblingOutside).href;
    const missingUrl = pathToFileURL(join(workspaceDir, "absent.mp4")).href;
    const traversalUrl = `${pathToFileURL(workspaceDir).href}/%2e%2e/outside/private.mp4`;

    const db = new EntraDatabase(join(dataDir, "entra.sqlite"));
    try {
      const links = [
        `[v](${videoUrl})`,
        `[o](<${outsideUrl}>)`,
        `[h](${hiddenUrl})`,
        `[s](${symlinkUrl})`,
        `[hl](${hardlinkUrl})`,
        `[sw](${swapUrl})`,
        `[m](${missingUrl})`,
        `[t](${traversalUrl})`,
      ].join(" ");
      db.upsertMessage({ ...db.getMessage(message.id)!, content: links });
    } finally {
      db.close();
    }

    // 1. Register & stream >4MB workspace video without artifact import
    const streamInit = await http("/api/message-files/streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: message.id, url: videoUrl }),
    });
    expect(streamInit.status).toBe(200);
    const desc = await streamInit.json();
    expect(desc).toMatchObject({
      name: "demo.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoSize,
      privatePreview: false,
      streamPath: `/api/message-files/streams/${desc.id}`,
    });

    const headRes = await http(desc.streamPath, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(headRes.headers.get("content-type")).toContain("video/mp4");
    expect(headRes.headers.get("content-length")).toBe(String(videoSize));

    const rangeRes = await http(desc.streamPath, {
      headers: { Range: `bytes=${videoSize - slice.length}-${videoSize - 1}` },
    });
    expect(rangeRes.status).toBe(206);
    expect(Buffer.from(await rangeRes.arrayBuffer())).toEqual(slice);

    const oobRes = await http(desc.streamPath, { headers: { Range: `bytes=${videoSize}-` } });
    expect(oobRes.status).toBe(416);
    expect(oobRes.headers.get("content-range")).toBe(`bytes */${videoSize}`);

    // Auth: no query-param token accepted on stream GET!
    const queryTokenRes = await fetch(`${address}${desc.streamPath}?token=${encodeURIComponent(app.authToken)}`);
    expect(queryTokenRes.status).toBe(401);

    // Session cookie works (browser entry without putting token in URL).
    const sessionRes = await fetch(`${address}/api/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: app.authToken }),
    });
    expect(sessionRes.status).toBe(204);
    const cookie = sessionRes.headers.get("set-cookie")?.split(";")[0] ?? "";
    const cookieStream = await fetch(`${address}${desc.streamPath}`, {
      headers: { cookie, Range: "bytes=0-3" },
    });
    expect(cookieStream.status).toBe(206);

    // DELETE revokes stream handle
    expect((await http(desc.streamPath, { method: "DELETE" })).status).toBe(204);
    expect((await http(desc.streamPath)).status).toBe(404);

    // 2. #361 local absolute path single-file preview over loopback
    expect((await http("/api/message-files/streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: message.id, url: outsideUrl }),
    })).status).toBe(403);

    expect((await http("/api/message-files/streams?open=local", {
      method: "POST",
      headers: { "content-type": "application/json", "x-entra-receipt": "1" },
      body: JSON.stringify({ messageId: message.id, url: outsideUrl }),
    })).status).toBe(403);

    const localInit = await http("/api/message-files/streams?open=local", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: message.id, url: outsideUrl }),
    });
    expect(localInit.status).toBe(200);
    const localDesc = await localInit.json();
    expect(localDesc.privatePreview).toBe(true);

    const localPart = await http(localDesc.streamPath, { headers: { Range: "bytes=0-9" } });
    expect(localPart.status).toBe(206);
    expect(Buffer.from(await localPart.arrayBuffer()).toString()).toBe("LOCAL-ONLY");

    // Remote header must also block reading an already-issued privatePreview stream.
    expect((await http(localDesc.streamPath, { headers: { "x-entra-receipt": "1" } })).status).toBe(403);

    // Unlinked sibling outside workspace remains denied (roots were not expanded).
    expect((await http("/api/message-files/streams?open=local", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: message.id, url: siblingUrl }),
    })).status).toBe(403);

    // 3. Path safety regressions
    for (const [badUrl, expected] of [
      [hiddenUrl, 403],
      [symlinkUrl, 403],
      [hardlinkUrl, 403],
      [traversalUrl, 403],
      [missingUrl, 404],
    ] as const) {
      const res = await http("/api/message-files/streams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageId: message.id, url: badUrl }),
      });
      expect(res.status, badUrl).toBe(expected);
    }

    // 4. Inode swap invalidates an open stream handle
    const swapInit = await http("/api/message-files/streams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId: message.id, url: swapUrl }),
    });
    expect(swapInit.status).toBe(200);
    const swapDesc = await swapInit.json();
    const replacementFile = join(workspaceDir, "swap-replacement.txt");
    writeFileSync(replacementFile, "SWAPPED-INODE");
    renameSync(replacementFile, replaceableFile);
    expect((await http(swapDesc.streamPath)).status).toBe(403);
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
