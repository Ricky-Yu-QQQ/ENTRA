import { readFile, writeFile } from "node:fs/promises";

const [command, repository, tag, manifestPath, releasePath] = process.argv.slice(2);
if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !/^v\d+\.\d+\.\d+$/.test(tag ?? "") ||
    !(command === "verify" || (command === "prepare" && manifestPath && releasePath))) {
  throw new Error("Usage: desktop-release-manifest.mjs prepare REPO TAG MANIFEST RELEASE_JSON | verify REPO TAG [MANIFEST]");
}

const releaseDownload = `https://github.com/${repository}/releases/download/${tag}/`;
const downloadUrl = (name) => releaseDownload + encodeURIComponent(name);
const request = (url, headers) => fetch(url, { headers, signal: AbortSignal.timeout(30_000) });

async function publicText(url) {
  const response = await request(url);
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.text();
}

const manifest = JSON.parse(manifestPath ? await readFile(manifestPath, "utf8") : await publicText(downloadUrl("latest.json")));
const platforms = Object.entries(manifest.platforms ?? {});
if (manifest.version !== tag.slice(1) || !platforms.length) {
  throw new Error(`Expected a desktop update manifest for ${tag} with platform entries`);
}

if (command === "prepare") {
  const release = JSON.parse(await readFile(releasePath, "utf8"));
  if (release.tagName !== tag) throw new Error(`Expected release metadata for ${tag}`);
  const assets = release.assets.filter(({ state }) => state === "uploaded");
  const assetNames = new Set(assets.map(({ name }) => name));
  for (const [platform, entry] of platforms) {
    const asset = assets.find(({ apiUrl, name }) => entry?.url === apiUrl || entry?.url === downloadUrl(name));
    if (!asset || !assetNames.has(`${asset.name}.sig`) || !entry.signature?.trim()) {
      throw new Error(`No signed release asset for ${platform}`);
    }
    // The draft's browser_download_url can contain an untagged release reference.
    entry.url = downloadUrl(asset.name);
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
} else {
  const downloads = new Map();
  for (const [platform, entry] of platforms) {
    const { url, signature } = entry ?? {};
    if (typeof url !== "string" || !url.startsWith(releaseDownload) ||
        !/^[A-Za-z0-9._%-]+$/.test(url.slice(releaseDownload.length)) || !signature?.trim()) {
      throw new Error(`${platform} requires a public release download and signature`);
    }
    const existing = downloads.get(url);
    if (existing && existing !== signature) throw new Error(`Conflicting signatures for ${url}`);
    downloads.set(url, signature);
  }
  for (const [url, signature] of downloads) {
    const response = await request(url, { Range: "bytes=0-4095", Accept: "application/octet-stream" });
    if (response.status !== 206 || !response.headers.get("content-range")?.startsWith("bytes 0-4095/")) {
      await response.body?.cancel();
      throw new Error(`${url} did not serve the requested byte range (HTTP ${response.status})`);
    }
    if ((await response.arrayBuffer()).byteLength !== 4096) throw new Error(`Incomplete response for ${url}`);
    if ((await publicText(`${url}.sig`)).trim() !== signature.trim()) throw new Error(`Signature mismatch for ${url}`);
    console.log(`Verified anonymous download and signature for ${url.slice(releaseDownload.length)}`);
  }
  console.log(`Verified all ${platforms.length} updater platform entries for ${tag}`);
}
