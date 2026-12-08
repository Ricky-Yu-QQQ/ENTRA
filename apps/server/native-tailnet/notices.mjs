import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

export async function writeNotices(runGo, entry, source, output) {
  const template = "{{if .Module}}{{.Module.Path}}|{{.Module.Dir}}{{end}}";
  const { stdout } = await runGo(["list", "-mod=readonly", "-deps", "-f", template, entry]);
  const modules = [...new Set(stdout.split("\n").filter(Boolean))].map((line) => line.split("|", 2));
  const goRoot = (await runGo(["env", "GOROOT"])).stdout.trim();
  for (const [name, directory] of [...modules, ["go", goRoot]]) {
    if (!directory || resolve(directory) === resolve(source)) continue;
    const notices = (await readdir(directory, { withFileTypes: true })).filter((file) =>
      file.isFile() && /^(?:licen[cs]e|copying|notice)(?:[._-]|$)/iu.test(file.name));
    if (!notices.length) continue;
    const destination = join(output, name.replaceAll("/", "-"));
    await mkdir(destination, { recursive: true });
    await Promise.all(notices.map(async ({ name }) => {
      const staging = join(destination, ".notice-" + randomUUID());
      try {
        await copyFile(join(directory, name), staging);
        await rename(staging, join(destination, name));
      } finally {
        await unlink(staging).catch((error) => { if (error.code !== "ENOENT") throw error; });
      }
    }));
  }
}
