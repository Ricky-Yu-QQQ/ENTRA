import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const desktop = new URL("../../desktop/", import.meta.url);
const output = new URL("../app/src/main/res/drawable-xxxhdpi/", import.meta.url);
const requireDesktop = createRequire(new URL("package.json", desktop));
const requireIcons = createRequire(requireDesktop.resolve("kubai-icons-solid/line"));
const iconModule = async (name) => import(pathToFileURL(requireIcons.resolve(name)).href);
const { lineStill } = await iconModule("kubai-icons/line");

const controls = [
  "activity", "archive", "arrow-left", "arrow-up", "bot", "calendar-clock", "check", "chevron-down",
  "chevron-right", "circle-check", "cpu", "database", "download", "folder", "grid", "info",
  "list-check", "messages", "mic", "monitor-smartphone", "more-horizontal", "palette", "plus", "rotate-cw",
  "search", "settings", "sparkles", "square", "target", "waypoints", "x", "zap",
];
const runners = ["codex", "grok", "opencode"];
const themes = ["dark", "light"];

const glyphs = await Promise.all(controls.map(async (name) => {
  const { default: definition } = await iconModule("kubai-icons/line/icons/" + name);
  return ["kubai_" + name.replaceAll("-", "_"), lineStill(definition.line, { color: "#000000" })];
}));
const logos = await Promise.all(runners.flatMap((runtime) => themes.map(async (theme) => {
  const file = new URL("src/assets/runtimes/" + runtime + "-" + theme + ".svg", desktop);
  return ["runtime_" + runtime + "_" + theme, await readFile(file, "utf8")];
})));

const check = process.argv.includes("--check");
if (!check) await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  // Use the same still SVGs as desktop, including masks that VectorDrawable cannot represent.
  const page = await browser.newPage({ viewport: { width: 24, height: 24 }, deviceScaleFactor: 4 });
  await page.route("**/*", (route) => route.abort());
  const mismatches = [];
  for (const [name, svg] of [...glyphs, ...logos]) {
    const image = Buffer.from(svg).toString("base64");
    await page.setContent(
      '<body style="margin:0"><img width="24" height="24" style="display:block;object-fit:contain" src="data:image/svg+xml;base64,' +
        image + '"></body>',
    );
    await page.locator("img").evaluate((element) => element.decode());
    const png = await page.screenshot({ omitBackground: true });
    const target = new URL(name + ".png", output);
    if (!check) await writeFile(target, png);
    else if (!(await readFile(target).catch(() => null))?.equals(png)) mismatches.push(name);
  }
  if (mismatches.length) throw new Error("Regenerate the Android icons: " + mismatches.join(", "));
  console.log((check ? "Verified " : "Generated ") + (glyphs.length + logos.length) + " shared icons");
} finally {
  await browser.close();
}
