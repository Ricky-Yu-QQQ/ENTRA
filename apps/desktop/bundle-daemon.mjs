import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, cp, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

if (!process.versions.node.startsWith("24.")) {
  throw new Error("Build the ENTRA desktop with Node.js 24.");
}
if (process.platform === "linux" && process.config.variables.node_shared) {
  throw new Error("Build the Linux desktop with a standalone Node.js 24 distribution. The current executable depends on a system libnode.");
}

const repository = resolve(import.meta.dirname, "../..");
const output = process.env.ENTRA_DESKTOP_DAEMON_STAGE;
if (!output) throw new Error("Run the desktop build through tauri.mjs.");
const web = join(import.meta.dirname, "dist");
const windowsNode = process.env.ENTRA_WINDOWS_NODE_DIR;
const node = await realpath(windowsNode ? join(windowsNode, "node.exe") : process.execPath);
const nodeLicense = await readFile(resolve(dirname(node), windowsNode ? "LICENSE" : "../LICENSE")).catch(() =>
  readFile("/usr/share/doc/nodejs/copyright").catch(() => {
    throw new Error("Build the ENTRA desktop with a Node.js 24 distribution that includes its license.");
  }));

const server = join(output, "server.mjs");
const { metafile } = await build({
  absWorkingDir: repository,
  entryPoints: ["apps/server/src/index.ts"],
  outfile: server,
  bundle: true,
  define: {
    __ENTRA_GITHUB_CLIENT_ID__: JSON.stringify(process.env.ENTRA_GITHUB_CLIENT_ID ?? ""),
    __ENTRA_GITHUB_APP_SLUG__: JSON.stringify(process.env.ENTRA_GITHUB_APP_SLUG ?? ""),
  },
  platform: "node",
  target: "node24",
  format: "esm",
  keepNames: true,
  metafile: true,
  legalComments: "eof",
  banner: { js: [
    "import { createRequire as entraRequire } from 'node:module';",
    "import { fileURLToPath as entraFilePath } from 'node:url';",
    "import { dirname as entraDir } from 'node:path';",
    "const require = entraRequire(import.meta.url), __filename = entraFilePath(import.meta.url), __dirname = entraDir(__filename);",
  ].join("\n") },
});

const licenses = join(output, "licenses");
await mkdir(licenses);
await Promise.all([
  copyFile(node, join(output, windowsNode ? "node.exe" : "node")),
  cp(web, join(output, "web"), { recursive: true }),
  writeFile(join(licenses, "Node.js.txt"), nodeLicense),
]);
const nativeHelper = join(output, "entra-tailnet");
if (!windowsNode && process.platform === "linux") {
  const target = process.arch === "x64" ? "amd64" : process.arch;
  execFileSync(process.execPath, [
    join(repository, "apps/server/native-tailnet/build.mjs"), nativeHelper,
    join(import.meta.dirname, "build/native-tailnet-cache"), target, licenses,
  ], { stdio: "inherit" });
}

const bundledPackages = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const path = resolve(repository, input).replaceAll("\\", "/");
  const marker = path.lastIndexOf("/node_modules/");
  if (marker < 0) continue;
  const root = path.slice(0, marker + "/node_modules/".length);
  const parts = path.slice(root.length).split("/");
  bundledPackages.add(join(root, ...parts.slice(0, parts[0].startsWith("@") ? 2 : 1)));
}
for (const path of bundledPackages) {
  const { name, version } = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
  const notices = (await readdir(path, { withFileTypes: true })).filter((file) =>
    file.isFile() && /^(?:licen[cs]e|copying|notice)(?:[._-]|$)/iu.test(file.name));
  if (!notices.length) continue;
  const target = join(licenses, `${name.replaceAll("/", "-")}@${version}`);
  await mkdir(target, { recursive: true });
  await Promise.all(notices.map(({ name }) => copyFile(join(path, name), join(target, name))));
}

// Bundles from before runtime leases can still have daemons using their cached files.
const buildId = createHash("sha256").update("ENTRA daemon runtime lease v1\0");
const runtimeContents = [node, server, join(web, "index.html"), join(web, "a2ui.html")];
if (!windowsNode && process.platform === "linux") runtimeContents.push(nativeHelper);
for (const path of runtimeContents) {
  for await (const chunk of createReadStream(path)) buildId.update(chunk);
}
await writeFile(join(output, "build-id"), buildId.digest("hex"));
