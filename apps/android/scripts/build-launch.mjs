import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../desktop/src/launch/", import.meta.url));
const output = resolve(process.argv[2]);
const result = await build({
  stdin: {
    resolveDir: source,
    contents: `import { playLaunch } from "./player";
      playLaunch(navigator.language.startsWith("zh") ? "跳过开屏动画" : "Skip opening animation",
        () => { document.title = "entra-finished"; });`,
  },
  loader: { ".glsl": "text", ".svg": "text" },
  bundle: true,
  minify: true,
  write: false,
  target: "chrome88",
});
const css = await readFile(resolve(source, "launch.css"), "utf8");
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>body { margin: 0; background: #0b0b0c; }${css}</style>
<body><script>${result.outputFiles[0].text}</script></body>`);
