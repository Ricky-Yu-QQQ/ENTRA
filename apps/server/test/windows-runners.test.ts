import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveRunnerExecutable } from "../../../packages/providers/src/runner-executable.js";
import { latestRunnerRelease } from "../src/runner-updates.js";

const target = { platform: "win32", arch: "x64" } as const;
const signal = new AbortController().signal;

it("resolves only native Windows runners in absolute PATH directories, including paths with spaces", async () => {
  const root = await mkdtemp(join(tmpdir(), "entra-win-"));
  try {
    const bin = join(root, "运行 工具");
    await mkdir(bin);
    const search = (command: string) => resolveRunnerExecutable(command, root, `;.;"${bin}"`, "codex", false, "win32");
    await writeFile(join(root, "codex.exe"), "");
    await writeFile(join(bin, "codex.cmd"), "");
    expect(() => search("codex")).toThrow();
    expect(() => search(join(bin, "codex.cmd"))).toThrow();
    const exe = join(bin, "codex.exe");
    await writeFile(exe, "");
    await chmod(exe, 0o700);
    expect(search("codex")).toEqual({ command: exe, source: "path" });
    expect(search("codex.exe")).toEqual({ command: exe, source: "path" });
    expect(search(exe)).toEqual({ command: exe, source: "configured" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ["codex-app-server", "rust-v1.2.3", "codex-package-x86_64-pc-windows-msvc.tar.gz"],
  ["antigravity-acp", "1.2.3", "agy_cli_windows_x64.zip"],
] as const)("selects the verified Windows asset for %s", async (id, tag, name) => {
  const digest = "sha256:" + "a".repeat(64);
  const request = async () => Response.json({ tag_name: tag, assets: [{ name, digest, size: 100 }] });
  const release = await latestRunnerRelease(id, target, request, signal);
  expect(release.url.endsWith("/" + name)).toBe(true);
  expect(release.integrity).toBe(digest);
  await expect(latestRunnerRelease(id, target, async () =>
    Response.json({ tag_name: tag, assets: [{ name, size: 100 }] }), signal)).rejects.toThrow(/verified/u);
});

it.each([
  ["opencode-acp", "@opencode/cli", "windows-x64-baseline"],
  ["grok-acp", "@xai-official/grok", "win32-x64"],
] as const)("checks the official Windows npm dependency of %s", async (id, umbrella, suffix) => {
  const name = `${umbrella}-${suffix}`;
  const version = "1.2.3";
  const tarball = `https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${version}.tgz`;
  const request: typeof fetch = async (url) => String(url).endsWith("/latest")
    ? Response.json({ name: umbrella, version, optionalDependencies: { [name]: version } })
    : Response.json({ name, version, dist: { tarball, integrity: "sha512-" + "a".repeat(86) + "==" } });
  expect(await latestRunnerRelease(id, target, request, signal)).toMatchObject({ npmPackage: name, url: tarball });
});
