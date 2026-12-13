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
  "chevron-right", "circle-check", "clipboard-paste", "cpu", "database", "download", "folder", "grid", "info",
  "list-check", "messages", "mic", "monitor-smartphone", "more-horizontal", "palette", "plus", "qr-code", "rotate-cw",
  "search", "settings", "sparkles", "square", "target", "user-plus", "waypoints", "wifi-off", "x", "zap",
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

logos.push(["runtime_antigravity", await readFile(new URL("src/assets/runtimes/antigravity.svg", desktop), "utf8")]);

const check = process.argv.includes("--check");
if (!check) await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  // Use the same still SVGs as desktop, including masks that VectorDrawable cannot represent.
  const page = await browser.newPage({ viewport: { width: 24, height: 24 }, deviceScaleFactor: 4 });
  await page.route("**/*", (route) => route.abort());
  const mismatches = [];
  const save = async (target, png) => {
    if (!check) {
      await mkdir(new URL("./", target), { recursive: true });
      await writeFile(target, png);
    } else if (!(await readFile(target).catch(() => null))?.equals(png)) {
      mismatches.push(target.pathname.split("/").slice(-2).join("/"));
    }
  };
  for (const [name, svg] of [...glyphs, ...logos]) {
    const image = Buffer.from(svg).toString("base64");
    await page.setContent(
      '<body style="margin:0"><img width="24" height="24" style="display:block;object-fit:contain" src="data:image/svg+xml;base64,' +
        image + '"></body>',
    );
    await page.locator("img").evaluate((element) => element.decode());
    await save(new URL(name + ".png", output), await page.screenshot({ omitBackground: true }));
  }
  // Android displays the system splash before Compose can draw EntraWordmark.
  await page.setViewportSize({ width: 200, height: 80 });
  for (const theme of themes) {
    const dark = theme === "dark";
    const file = new URL("src/assets/entra-wordmark-" + theme + ".jpeg", desktop);
    const source = (await readFile(file)).toString("base64");
    await page.setContent('<body style="margin:0;overflow:hidden"><canvas style="width:200px;height:80px"></canvas></body>');
    await page.locator("canvas").evaluate(async (canvas, { source, dark }) => {
      const mark = new Image();
      mark.src = "data:image/jpeg;base64," + source;
      await mark.decode();
      canvas.width = 800;
      canvas.height = 320;
      const ctx = canvas.getContext("2d");
      ctx.scale(4, 4);
      ctx.fillStyle = dark ? "#111112" : "#ffffff";
      ctx.fillRect(0, 0, 200, 80);
      ctx.globalCompositeOperation = dark ? "screen" : "multiply";
      // Keep the crop used by EntraWordmark at the full size of the JPEG.
      if (dark) ctx.filter = "contrast(1.14) brightness(.94)";
      ctx.drawImage(mark, 232, 290, 1100, 164, 36, 26, 128, 20);
    }, { source, dark });
    const directory = dark ? "../drawable-night-xxxhdpi/" : "./";
    await save(new URL(directory + "ic_entra_splash_wordmark.png", output), await page.screenshot());
  }
  if (mismatches.length) throw new Error("Regenerate the Android icons: " + mismatches.join(", "));
  console.log((check ? "Verified " : "Generated ") + (glyphs.length + logos.length + themes.length) + " shared assets");
} finally {
  await browser.close();
}
