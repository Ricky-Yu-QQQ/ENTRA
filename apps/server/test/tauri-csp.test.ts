import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const tauriDir = resolve(import.meta.dirname, "../../desktop/src-tauri");

function parseCsp(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of policy.split(";")) {
    const tokens = part.trim().split(/\s+/u).filter(Boolean);
    if (tokens.length === 0) continue;
    const [name, ...sources] = tokens;
    directives.set(name!.toLowerCase(), sources);
  }
  return directives;
}

function matchesHost(pattern: string, hostname: string, port: string): boolean {
  const match = /^([^:/]+)(?::(\*|\d+))?$/u.exec(pattern);
  if (!match) return false;
  const [, expectedHost, expectedPort] = match;
  if (expectedHost!.toLowerCase() !== hostname.toLowerCase()) return false;
  if (expectedPort === undefined) return true;
  if (expectedPort === "*") return true;
  return expectedPort === port;
}

function allowsSource(directives: Map<string, string[]>, directive: string, target: string): boolean {
  const sources = directives.get(directive) ?? directives.get("default-src") ?? [];
  if (sources.includes("'none'")) return false;
  const parsed = new URL(target);
  for (const token of sources) {
    if (token === "'self'") {
      if (
        target.startsWith("tauri://localhost/") ||
        target === "tauri://localhost" ||
        target.startsWith("http://tauri.localhost/") ||
        target === "http://tauri.localhost"
      ) {
        return true;
      }
      continue;
    }
    if (token === "*") {
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    }
    if (token.endsWith(":") && !token.includes("//")) {
      if (parsed.protocol === token.toLowerCase()) return true;
      continue;
    }
    const schemeHost = /^(https?):\/\/(.+)$/iu.exec(token);
    if (schemeHost) {
      const [, scheme, hostPort] = schemeHost;
      if (parsed.protocol === `${scheme!.toLowerCase()}:` && matchesHost(hostPort!, parsed.hostname, parsed.port)) {
        return true;
      }
    }
  }
  return false;
}

describe("Tauri CSP and capability minimal allowlist", () => {
  const config = JSON.parse(readFileSync(resolve(tauriDir, "tauri.conf.json"), "utf8"));
  const csp = parseCsp(config.app.security.csp);
  const mainCap = JSON.parse(readFileSync(resolve(tauriDir, "capabilities/main.json"), "utf8"));
  const linuxCap = JSON.parse(readFileSync(resolve(tauriDir, "capabilities/linux-window.json"), "utf8"));

  it("allows controlled local media and sandbox preview sources while denying arbitrary external sources", () => {
    // media-src: ALLOW
    for (const url of [
      "tauri://localhost/audio.mp3",
      "data:audio/mpeg;base64,AAAA",
      "blob:tauri://localhost/1234",
      "entra-media://localhost/api/artifacts/00000000-0000-0000-0000-000000000000",
      "http://entra-media.localhost/api/artifacts/00000000-0000-0000-0000-000000000000",
      "http://127.0.0.1:3192/api/artifacts/test",
      "http://localhost:3192/api/artifacts/test",
    ]) {
      expect(allowsSource(csp, "media-src", url), `media-src should allow ${url}`).toBe(true);
    }
    // media-src: DENY
    for (const url of [
      "https://evil.example.com/video.mp4",
      "http://evil.example.com/audio.mp3",
      "https://127.0.0.1:3192/api/artifacts/test",
      "file:///etc/passwd",
    ]) {
      expect(allowsSource(csp, "media-src", url), `media-src should deny ${url}`).toBe(false);
    }

    // frame-src: ALLOW
    for (const url of [
      "blob:tauri://localhost/preview",
      "http://127.0.0.1:8080/index.html",
      "http://localhost:5173/",
    ]) {
      expect(allowsSource(csp, "frame-src", url), `frame-src should allow ${url}`).toBe(true);
    }
    // frame-src: DENY
    for (const url of [
      "https://evil.example.com/",
      "http://evil.example.com/",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
    ]) {
      expect(allowsSource(csp, "frame-src", url), `frame-src should deny ${url}`).toBe(false);
    }

    // img-src: ALLOW & DENY
    expect(allowsSource(csp, "img-src", "blob:tauri://localhost/img")).toBe(true);
    expect(allowsSource(csp, "img-src", "data:image/png;base64,AAAA")).toBe(true);
    expect(allowsSource(csp, "img-src", "https://tracker.example.com/pixel.png")).toBe(false);

    // script-src, connect-src, object-src, base-uri remain strict
    expect(allowsSource(csp, "script-src", "https://cdn.example.com/app.js")).toBe(false);
    expect(csp.get("script-src")).toEqual(["'self'"]);
    expect(allowsSource(csp, "connect-src", "https://evil.example.com/steal")).toBe(false);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'none'"]);
  });

  it("grants file open/reveal commands exclusively to the main window without wildcard opener permissions", () => {
    expect(mainCap.windows).toEqual(["main"]);
    expect(mainCap.permissions).toContain("allow-open-file-with-system");
    expect(mainCap.permissions).toContain("allow-reveal-file-in-manager");

    for (const entry of mainCap.permissions) {
      const identifier = typeof entry === "string" ? entry : entry.identifier;
      expect(identifier).not.toBe("opener:allow-open-path");
      expect(identifier).not.toBe("opener:allow-reveal-item-in-dir");
    }

    expect(linuxCap.permissions).not.toContain("allow-open-file-with-system");
    expect(linuxCap.permissions).not.toContain("allow-reveal-file-in-manager");
  });
});
