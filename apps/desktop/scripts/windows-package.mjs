import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const desktop = resolve(import.meta.dirname, "..");

export async function packageWindows(daemon, target) {
  const { version } = JSON.parse(await readFile(join(desktop, "src-tauri/tauri.conf.json"), "utf8"));
  const output = join(desktop, "build/windows");
  const cargo = process.env.CARGO_TARGET_DIR || join(desktop, "src-tauri/target");
  const binary = join(cargo, target ?? "", "release/entra-desktop.exe");
  await mkdir(output, { recursive: true });
  // Never archive an existing unpacked directory. It could contain real workspace data.
  const stage = await mkdtemp(join(output, ".package-"));
  const root = join(stage, "ENTRA");
  const archive = (variant) => {
    const zip = join(output, `ENTRA-${version}-Windows-x64-${variant}.zip`);
    execFileSync(process.platform === "win32" ? join(process.env.SystemRoot, "System32/tar.exe") : "/usr/bin/tar",
      ["-a", "-cf", zip, "ENTRA"], { cwd: stage, stdio: "inherit" });
    console.log(zip);
  };
  try {
    await mkdir(root);
    await copyFile(binary, join(root, "ENTRA.exe"));
    // MinGW links the WebView2 loader dynamically. MSVC normally embeds it.
    const loader = join(cargo, target ?? "", "release/WebView2Loader.dll");
    if (target?.includes("-gnu") || await stat(loader).then(() => true, () => false)) {
      await copyFile(loader, join(root, "WebView2Loader.dll"));
    }
    await copyFile(join(desktop, "public/THIRD-PARTY-ICONS.txt"), join(root, "THIRD-PARTY-ICONS.txt"));
    await cp(daemon, join(root, "daemon"), { recursive: true });
    await stat(join(root, "daemon/node.exe"));
    await stat(join(root, "daemon/server.mjs"));
    archive("Portable");
    const browser = process.env.ENTRA_WEBVIEW2_DIR;
    if (browser) {
      await stat(join(browser, "msedgewebview2.exe"));
      await cp(browser, join(root, "WebView2"), { recursive: true });
      archive("Offline");
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
