import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { AndroidUpdateSchema, type AndroidUpdate } from "@entra/contracts";
import { ServiceError } from "@entra/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

const apkType = "application/vnd.android.package-archive";
const versionCode = z.string().regex(/^[1-9]\d*$/u).transform(Number).pipe(AndroidUpdateSchema.shape.versionCode);
const application = z.object({ applicationId: AndroidUpdateSchema.shape.applicationId });
const releaseParams = application.extend({ versionCode });
const stage = z.object({ stagingId: z.string().uuid() }).strict();

export function androidUpdatesDir(dataDir: string, applicationId: AndroidUpdate["applicationId"]): string {
  return join(dataDir, "android-updates", applicationId);
}

export function readAndroidUpdates(directory: string, limit: number): AndroidUpdate[] {
  const entries = listDirectory(directory);
  return entries.flatMap((entry) => {
    const code = versionCode.safeParse(entry.name);
    return entry.isDirectory() && code.success ? [code.data] : [];
  }).sort((left, right) => right - left).slice(0, limit).map((code) => readManifest(join(directory, String(code))));
}

export function registerAndroidUpdateRoutes(
  routes: FastifyInstance,
  dataDir: string,
  requireAdmin: (request: FastifyRequest) => void,
  published: (update: AndroidUpdate) => void,
): void {
  routes.get("/api/android-updates/:applicationId/latest", (request, reply) => {
    const { applicationId } = parse(application, request.params);
    reply.header("Cache-Control", "no-store");
    return { update: readAndroidUpdates(androidUpdatesDir(dataDir, applicationId), 1)[0] ?? null };
  });
  routes.get("/api/android-updates/:applicationId/:versionCode/apk", (request, reply) => {
    const params = parse(releaseParams, request.params);
    const directory = join(androidUpdatesDir(dataDir, params.applicationId), String(params.versionCode));
    const update = release(directory);
    return sendFile(reply, join(directory, "update.apk"), update.size, apkType, `ENTRA-${update.versionCode}.apk`);
  });
  routes.get("/api/android-updates/:applicationId/:versionCode/patch/:baseVersionCode", (request, reply) => {
    const params = parse(releaseParams.extend({ baseVersionCode: versionCode }), request.params);
    const directory = join(androidUpdatesDir(dataDir, params.applicationId), String(params.versionCode));
    const patch = release(directory).patches.find((item) => item.baseVersionCode === params.baseVersionCode);
    if (!patch) throw new ServiceError(404, "Android update patch was not found");
    const name = `from-${patch.baseVersionCode}.patch`;
    return sendFile(reply, join(directory, name), patch.size, "application/octet-stream", name);
  });
  routes.post("/api/android-updates/:applicationId", { onRequest: async (request) => requireAdmin(request), bodyLimit: 1024 }, async (request, reply) => {
    const { applicationId } = parse(application, request.params);
    const { stagingId } = parse(stage, request.body);
    const directory = androidUpdatesDir(dataDir, applicationId);
    const staging = join(directory, `.staging-${stagingId}`);
    const update = release(staging);
    if (update.applicationId !== applicationId) throw new ServiceError(400, "Android package does not match publication channel");
    const history = readAndroidUpdates(directory, 3);
    await verifyPublication(directory, staging, history, update);

    // Recheck after hashing. Rename makes the version, full APK and patches visible together.
    const current = readAndroidUpdates(directory, 1)[0];
    if (current) {
      if (current.certificateSha256 !== update.certificateSha256) throw new ServiceError(409, "Android signing certificate changed");
      if (current.versionCode > update.versionCode) throw new ServiceError(409, "Android version code must increase");
      if (current.versionCode === update.versionCode) {
        if (current.sha256 === update.sha256) {
          published(current);
          return { update: current };
        }
        throw new ServiceError(409, "Android version code is already published");
      }
    }
    renameSync(staging, join(directory, String(update.versionCode)));
    published(update);
    return reply.code(201).send({ update });
  });
}

function parse<Output, Input>(schema: z.ZodType<Output, z.ZodTypeDef, Input>, value: unknown): Output {
  const result = schema.safeParse(value);
  if (!result.success) throw new ServiceError(400, "Invalid Android update metadata");
  return result.data;
}

function listDirectory(path: string) {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function readManifest(directory: string): AndroidUpdate {
  try {
    const path = join(directory, "manifest.json");
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid manifest file");
    return AndroidUpdateSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new ServiceError(422, "Invalid Android update manifest");
  }
}

function release(directory: string): AndroidUpdate {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new ServiceError(404, "Android update was not found");
  return readManifest(directory);
}

function assertFile(path: string, size: number): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== size) throw new ServiceError(422, "Invalid Android update file size");
}

function sendFile(reply: FastifyReply, path: string, size: number, type: string, name: string) {
  assertFile(path, size);
  return reply.type(type).header("Cache-Control", "no-store").header("Content-Disposition", `attachment; filename="${name}"`)
    .header("Content-Length", size).header("X-Content-Type-Options", "nosniff").send(createReadStream(path));
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyPublication(directory: string, staging: string, history: AndroidUpdate[], update: AndroidUpdate) {
  const apk = join(staging, "update.apk");
  assertFile(apk, update.size);
  if (await sha256File(apk) !== update.sha256) throw new ServiceError(422, "Android APK checksum did not match");
  const bases = new Set<number>();
  for (const patch of update.patches) {
    // The base is addressed by the exact APK bytes and by the version advertised to the device.
    const base = release(join(directory, String(patch.baseVersionCode)));
    if (base.applicationId !== update.applicationId || base.versionCode !== patch.baseVersionCode ||
        base.sha256 !== patch.baseSha256 || base.certificateSha256 !== update.certificateSha256 ||
        patch.baseVersionCode >= update.versionCode || patch.size >= update.size || bases.has(patch.baseVersionCode)) {
      throw new ServiceError(422, "Invalid Android patch base or size");
    }
    bases.add(patch.baseVersionCode);
    const file = join(staging, `from-${patch.baseVersionCode}.patch`);
    assertFile(file, patch.size);
    if (await sha256File(file) !== patch.sha256) throw new ServiceError(422, "Android patch checksum did not match");
  }
  if (history.some(({ versionCode: code }) => code < update.versionCode) && !bases.size) {
    throw new ServiceError(422, "A differential package is required when publishing an Android update");
  }
}
