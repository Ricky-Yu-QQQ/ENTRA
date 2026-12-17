import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CoverageReport } from "monocart-coverage-reports";
import { build } from "vite";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const outputDir = resolve(desktop, "../../coverage/entra-desktop-ui");
const thresholds = { lines: 95, branches: 85 };
const isSource = (file) => /^src\/.+\.tsx?$/u.test(file) && !file.endsWith(".d.ts");

const temporary = await realpath(await mkdtemp(join(tmpdir(), "entra-ui-coverage-")));
const webDir = join(temporary, "web");
const captureDir = join(temporary, "capture");

try {
  await mkdir(captureDir);
  await build({ root: desktop, build: { outDir: webDir, emptyOutDir: false, sourcemap: true, minify: false } });
  const playwright = spawn(process.execPath, [fileURLToPath(import.meta.resolve("@playwright/test/cli")), "test", ...process.argv.slice(2)], {
    cwd: desktop,
    env: { ...process.env, ENTRA_UI_TEST_WEB_DIR: webDir, ENTRA_UI_V8_DIRECTORY: captureDir },
    stdio: "inherit",
  });
  const [testStatus] = await once(playwright, "exit");
  const gatePassed = await reportCoverage();
  process.exitCode = testStatus || (testStatus === null || !gatePassed ? 1 : 0);
} finally {
  await rm(temporary, { recursive: true, force: true });
}

async function reportCoverage() {
  const report = new CoverageReport({
    name: "ENTRA Chromium UI coverage",
    outputDir,
    baseDir: desktop,
    clean: true,
    v8Ignore: false,
    reports: [["v8", { inline: true }], "v8-json", "json-summary", "lcovonly"],
    sourceFilter: isSource,
    outputFilter: ({ sourcePath }) => isSource(sourcePath),
  });
  const assetDir = join(webDir, "assets");
  const assets = new Map(await Promise.all((await readdir(assetDir)).filter((file) => file.endsWith(".js")).map(async (file) => {
    const [source, map] = await Promise.all([
      readFile(join(assetDir, file), "utf8"),
      readFile(join(assetDir, `${file}.map`), "utf8"),
    ]);
    const url = pathToFileURL(join(assetDir, file));
    const sourceMap = JSON.parse(map);
    // Vite's source paths are relative to the bundle in the temporary build directory.
    const sourceBase = sourceMap.sourceRoot ? new URL(`${sourceMap.sourceRoot.replace(/\/+$/u, "")}/`, url) : url;
    sourceMap.sources = sourceMap.sources.map((path) => new URL(path, sourceBase).href);
    delete sourceMap.sourceRoot;
    return [`/assets/${file}`, { url: url.href, source, sourceMap }];
  })));
  const observed = new Set();
  for (const file of await readdir(captureDir)) {
    const scripts = JSON.parse(await readFile(join(captureDir, file), "utf8"));
    const entries = scripts.flatMap(({ pathname, functions }) => {
      const asset = assets.get(pathname);
      if (!asset) return [];
      observed.add(pathname);
      return [{ ...asset, functions }];
    });
    if (entries.length > 0) await report.add(entries);
  }
  // Include each emitted chunk even when none of the tests opened its entry point.
  const unused = [...assets].filter(([pathname]) => !observed.has(pathname)).map(([, asset]) => ({
    ...asset,
    functions: [{ functionName: "", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: asset.source.length, count: 0 }] }],
  }));
  if (unused.length > 0) await report.add(unused);

  const results = await report.generate();
  if (!results) throw new Error("Chromium UI coverage report was not generated");

  const istanbul = JSON.parse(await readFile(join(outputDir, "coverage-summary.json"), "utf8"));
  const measured = new Set(results.files.map(({ sourcePath }) => sourcePath));
  const sources = (await readdir(join(desktop, "src"), { recursive: true })).map((file) => `src/${file.split(sep).join("/")}`).filter(isSource);
  const missing = sources.filter((file) => !measured.has(file) || !Object.hasOwn(istanbul, file));
  if (missing.length > 0) throw new Error(`Chromium UI coverage is missing runtime sources: ${missing.join(", ")}`);

  let passed = observed.size > 0;
  for (const [metric, minimum] of Object.entries(thresholds)) {
    const { covered, total } = istanbul.total[metric];
    const percent = total > 0 ? covered / total * 100 : 0;
    const label = metric === "lines" ? "executable lines" : metric;
    console.log(`Chromium UI ${label}: ${percent.toFixed(4)}% (${covered}/${total}), minimum ${minimum}%`);
    const required = Math.ceil(total * minimum / 100);
    if (covered < required) console.error(`Need ${required - covered} more covered ${metric} (minimum count: ${required}).`);
    passed = passed && total > 0 && covered >= required;
  }
  const strict = results.summary.lines;
  console.log(`Chromium UI V8 fully covered source lines: ${strict.pct}% (${strict.covered}/${strict.total})`);
  console.log(`Chromium UI coverage report: ${relative(process.cwd(), join(outputDir, "index.html"))}`);
  if (!passed) console.error("Chromium UI coverage gate failed");
  return passed;
}
