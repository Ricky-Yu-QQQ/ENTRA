import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { publicAddress } from "../src/link-preview.js";
import { createWebReader, extractReadableMarkdown } from "../src/web-reader.js";

const network = vi.hoisted(() => ({ get: vi.fn(), lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: network.lookup }));
vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  return { ...actual, get: network.get };
});
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  return { ...actual, get: network.get };
});

beforeEach(() => {
  network.get.mockReset();
  network.lookup.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

function respond(
  body: string | Buffer,
  options: { status?: number; type?: string; headers?: Record<string, string>; location?: string } = {},
) {
  const chunk = Buffer.isBuffer(body) ? body : Buffer.from(body);
  network.get.mockImplementationOnce((_url, _opts, done) => {
    const req = new EventEmitter();
    const res = Object.assign(Readable.from(chunk.length ? [chunk] : []), {
      statusCode: options.status ?? (options.location ? 302 : 200),
      headers: {
        "content-type": options.type ?? "text/html; charset=utf-8",
        ...(options.location ? { location: options.location } : {}),
        ...(options.headers ?? {}),
      },
    });
    queueMicrotask(() => done(res));
    return req;
  });
}

describe("publicAddress SSRF hardening", () => {
  it("accepts public unicast addresses and rejects private, metadata, mapped, and reserved ranges", () => {
    expect(publicAddress("93.184.216.34")).toBe(true);
    expect(publicAddress("1.1.1.1")).toBe(true);
    expect(publicAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
    for (const bad of [
      "not-an-ip",
      "0.0.0.0",
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.100.100.100",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "fe80::1",
      "fc00::1",
      "fd00:ec2::254",
      "64:ff9b::169.254.169.254",
      "2001::1",
      "2001:db8::1",
      "2002:7f00:1::",
    ]) {
      expect(publicAddress(bad), bad).toBe(false);
    }
  });
});

describe("extractReadableMarkdown", () => {
  it("extracts article structure, strips scripts and unsafe links, and truncates cleanly", () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Fallback</title>
          <meta property="og:title" content="ENTRA Reader Guide">
          <meta property="og:site_name" content="Example Docs">
          <meta name="author" content="Ada Lovelace">
          <meta name="description" content="A concise overview of safe article extraction.">
        </head>
        <body>
          <nav><a href="/home">Home</a><a href="/about">About</a></nav>
          <aside class="sidebar">Promotions and ads</aside>
          <article>
            <h1>ENTRA Reader Guide</h1>
            <p>Read <strong>clean</strong> and <em>safe</em> content with <code>inline()</code> code. Visit <a href="./details">the guide</a> or <a href="javascript:alert(1)">ignore JS</a> or <a href="file:///etc/passwd">ignore file</a>.</p>
            <blockquote>Quoted note from the specification.</blockquote>
            <pre><code class="language-ts">const ok = true;\nconsole.log(ok);</code></pre>
            <ul><li>First item<ul><li>Nested child</li></ul></li><li>Second item</li></ul>
            <table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>Mode</td><td>Reader</td></tr></tbody></table>
            <script>alert("xss")</script>
            <style>.x{color:red}</style>
            <iframe src="https://evil.test"></iframe>
          </article>
          <footer>Copyright 2026</footer>
        </body>
      </html>`;
    const article = extractReadableMarkdown(html, new URL("https://example.test/docs/index.html"));
    expect(article.title).toBe("ENTRA Reader Guide");
    expect(article.siteName).toBe("Example Docs");
    expect(article.byline).toBe("Ada Lovelace");
    expect(article.excerpt).toBe("A concise overview of safe article extraction.");
    expect(article.truncated).toBe(false);
    expect(article.markdown).toContain("**clean**");
    expect(article.markdown).toContain("*safe*");
    expect(article.markdown).toContain("`inline()`");
    expect(article.markdown).toContain("[the guide](<https://example.test/docs/details>)");
    expect(article.markdown).not.toContain("javascript:");
    expect(article.markdown).not.toContain("file:///");
    expect(article.markdown).not.toContain("<script");
    expect(article.markdown).not.toContain("<iframe");
    expect(article.markdown).not.toContain("Promotions and ads");
    expect(article.markdown).not.toContain("Copyright 2026");
    expect(article.markdown).toContain("> Quoted note from the specification.");
    expect(article.markdown).toContain("```ts\nconst ok = true;\nconsole.log(ok);\n```");
    expect(article.markdown).toContain("- First item\n  - Nested child");
    expect(article.markdown).toContain("| Name | Value |");

    const short = extractReadableMarkdown(html, new URL("https://example.test/docs/index.html"), { maxMarkdownChars: 120 });
    expect(short.truncated).toBe(true);
    expect(short.markdown.length).toBeLessThanOrEqual(120);
  });

  it("reports clear reason codes for SPA shell, login page, and anti-bot challenge", () => {
    expect(() =>
      extractReadableMarkdown(`<html><body><div id="root"></div></body></html>`, new URL("https://example.test/app")),
    ).toThrow(expect.objectContaining({ code: "unextractable_content", statusCode: 422 }));

    expect(() =>
      extractReadableMarkdown(
        `<html><body><form><input type="password" name="pw"></form></body></html>`,
        new URL("https://example.test/login"),
      ),
    ).toThrow(expect.objectContaining({ code: "login_required", statusCode: 422 }));

    expect(() =>
      extractReadableMarkdown(
        `<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing...</body></html>`,
        new URL("https://example.test/protected"),
      ),
    ).toThrow(expect.objectContaining({ code: "anti_bot_blocked", statusCode: 422 }));
  });
});

describe("createWebReader security and transport", () => {
  it("blocks invalid schemes, credentials, ports, local names, private DNS, rebinding, and excessive redirects", async () => {
    const reader = createWebReader({ maxRedirects: 2 });

    for (const url of [
      "file:///etc/passwd",
      "ftp://example.test/file",
      "gopher://example.test/1",
      "javascript:alert(1)",
      "data:text/html,hi",
      "https://user:pass@example.test/secret",
      "http://example.test:8080/admin",
      "https://example.test:8443/admin",
      "http://localhost/status",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://printer.local/",
      "http://api.internal/",
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1/",
      "http://[::1]/",
    ]) {
      await expect(reader(url), url).rejects.toMatchObject({
        code: expect.stringMatching(/^(invalid_url|blocked_address)$/u),
      });
    }
    expect(network.lookup).not.toHaveBeenCalled();
    expect(network.get).not.toHaveBeenCalled();

    // Mixed public + private DNS record
    network.lookup.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    await expect(reader("https://mixed.example.test/post")).rejects.toMatchObject({
      code: "blocked_address",
      statusCode: 403,
    });
    expect(network.get).not.toHaveBeenCalled();

    // Public -> private redirect blocked on hop 2 (DNS rebinding / SSRF hop)
    network.lookup
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "192.168.1.5", family: 4 }]);
    respond("", { location: "https://rebinding.example.test/internal" });
    await expect(reader("https://example.test/start")).rejects.toMatchObject({
      code: "blocked_address",
      statusCode: 403,
    });
    expect(network.get).toHaveBeenCalledTimes(1);

    // Public -> public redirect succeeds and returns finalUrl + pinned lookup
    network.get.mockReset();
    network.lookup
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "93.184.216.35", family: 4 }]);
    respond("", { status: 301, location: "https://other.example.test/final" });
    respond("<html><body><article><p>This is a complete public article with plenty of readable content for verification.</p></article></body></html>");
    const result = await reader("https://example.test/old");
    expect(result.finalUrl).toBe("https://other.example.test/final");
    expect(result.markdown).toContain("complete public article");
    const cb = vi.fn();
    network.get.mock.calls[1][1].lookup("other.example.test", {}, cb);
    expect(cb).toHaveBeenCalledWith(null, "93.184.216.35", 4);
    const sentHeaders = network.get.mock.calls[1][1].headers as Record<string, string>;
    expect(Object.keys(sentHeaders).map(k => k.toLowerCase())).not.toContain("cookie");
    expect(Object.keys(sentHeaders).map(k => k.toLowerCase())).not.toContain("authorization");
    expect(Object.keys(sentHeaders).map(k => k.toLowerCase())).not.toContain("referer");

    // Too many redirects
    network.get.mockReset();
    respond("", { location: "https://example.test/hop1" });
    respond("", { location: "https://example.test/hop2" });
    respond("", { location: "https://example.test/hop3" });
    await expect(reader("https://example.test/hop0")).rejects.toMatchObject({
      code: "too_many_redirects",
      statusCode: 502,
    });
  });

  it("handles gzip bombs, unsupported types, upstream auth/anti-bot codes, plain text, and concurrency cap", async () => {
    const reader = createWebReader({ maxResponseBytes: 1024, maxConcurrent: 1 });

    // Gzip bomb (tiny compressed payload, huge decompressed size)
    const bomb = gzipSync(Buffer.alloc(8192, "A"));
    respond(bomb, { headers: { "content-encoding": "gzip" } });
    await expect(reader("https://example.test/bomb")).rejects.toMatchObject({
      code: "response_too_large",
      statusCode: 413,
    });

    respond("{}", { type: "application/json" });
    await expect(reader("https://example.test/data.json")).rejects.toMatchObject({
      code: "unsupported_content_type",
      statusCode: 422,
    });

    respond("Unauthorized", { status: 401 });
    await expect(reader("https://example.test/private")).rejects.toMatchObject({
      code: "login_required",
      statusCode: 422,
    });

    respond("Forbidden", { status: 403 });
    await expect(reader("https://example.test/blocked")).rejects.toMatchObject({
      code: "anti_bot_blocked",
      statusCode: 422,
    });

    respond("Plain readable notes from a text file.", { type: "text/plain; charset=utf-8" });
    const plain = await reader("https://example.test/notes.txt");
    expect(plain.markdown).toBe("Plain readable notes from a text file.");

    // Concurrency limit
    let release!: () => void;
    network.get.mockImplementationOnce((_url, _opts, done) => {
      const req = new EventEmitter();
      release = () => done(Object.assign(Readable.from([Buffer.from("Slow plain text payload")]), {
        statusCode: 200,
        headers: { "content-type": "text/plain" },
      }));
      return req;
    });
    const first = reader("https://example.test/slow");
    await new Promise(resolve => queueMicrotask(resolve));
    await expect(reader("https://example.test/second")).rejects.toMatchObject({
      code: "too_many_requests",
      statusCode: 429,
    });
    release();
    expect((await first).markdown).toBe("Slow plain text payload");
  });

  it("exposes authenticated POST /api/web-reader without leaking caller credentials", async () => {
    const { createEntraServer } = await import("../src/app.js");
    const root = mkdtempSync(join(tmpdir(), "entra-web-reader-"));
    const app = createEntraServer({
      dataDir: join(root, "data"),
      simulatedProviders: true,
      worktrees: false,
      dreamIntervalMs: 0,
    });
    try {
      await app.ready();

      expect((await app.inject({
        method: "POST",
        url: "/api/web-reader",
        payload: { url: "https://example.test/article" },
      })).statusCode).toBe(401);

      const blocked = await app.inject({
        method: "POST",
        url: "/api/web-reader",
        headers: { authorization: `Bearer ${app.authToken}` },
        payload: { url: "http://169.254.169.254/latest/meta-data/" },
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.headers["cache-control"]).toBe("no-store");
      expect(blocked.json()).toMatchObject({ code: "blocked_address" });

      network.get.mockReset();
      respond(`<html><head><title>Article</title></head><body><article><p>Readable body returned through the authenticated web reader endpoint.</p></article></body></html>`);
      const ok = await app.inject({
        method: "POST",
        url: "/api/web-reader",
        headers: {
          authorization: `Bearer ${app.authToken}`,
          cookie: "entra_session=super-secret-cookie",
          referer: "http://127.0.0.1:3192/secret",
        },
        payload: { url: "https://example.test/article" },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["cache-control"]).toBe("no-store");
      expect(ok.json()).toMatchObject({
        url: "https://example.test/article",
        finalUrl: "https://example.test/article",
        title: "Article",
        truncated: false,
      });
      const outbound = network.get.mock.calls[0][1].headers as Record<string, string>;
      const headerNames = Object.keys(outbound).map(k => k.toLowerCase());
      expect(headerNames).not.toContain("cookie");
      expect(headerNames).not.toContain("authorization");
      expect(headerNames).not.toContain("referer");
    } finally {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
