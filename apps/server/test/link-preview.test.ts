import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { createLinkPreview, previewMetadata } from "../src/link-preview.js";

const network = vi.hoisted(() => ({ get: vi.fn(), lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: network.lookup }));
vi.mock("node:http", () => ({ get: network.get }));
vi.mock("node:https", () => ({ get: network.get }));

beforeEach(() => {
  network.get.mockReset();
  network.lookup.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

function respond(body: string, type = "text/html", location?: string) {
  network.get.mockImplementationOnce((_url, _options, done) => {
    done(Object.assign(Readable.from([Buffer.from(body)]), {
      statusCode: location ? 302 : 200, headers: { "content-type": type, location },
    }));
    return new EventEmitter();
  });
}

it("previews the page head and relative cover without returning executable markup", async () => {
  respond(`<title>Fallback</title><meta content="A &amp; B" property="og:title">
    <meta name="description" content="Release notes"><meta property="og:image" content="./cover.png">
    <body><script>alert(1)</script></body>`);
  respond("cover", "image/png");
  expect(await createLinkPreview()("https://example.test/docs/notes")).toEqual({
    title: "A & B", description: "Release notes", image: "data:image/png;base64,Y292ZXI=",
  });
  expect(network.get.mock.calls[1][0].href).toBe("https://example.test/docs/cover.png");
  const approved = vi.fn();
  network.get.mock.calls[0][1].lookup("example.test", {}, approved);
  expect(approved).toHaveBeenCalledWith(null, "93.184.216.34", 4);
  expect(previewMetadata("<title>Only a title</title>").title).toBe("Only a title");
});

it("keeps the text when covers are too large or have an unsupported format", async () => {
  for (const type of ["image/jpeg", "image/svg+xml"]) {
    respond('<title>Notes</title><meta property="og:image" content="/image">');
    respond(type === "image/jpeg" ? "a".repeat(1024 * 1024 + 1) : "<svg/>", type);
    expect(await createLinkPreview()("https://example.test")).toEqual({ title: "Notes" });
  }
});

it("rechecks addresses for redirects and covers, including mixed and mapped addresses", async () => {
  const preview = createLinkPreview();
  for (const url of ["file:///tmp/a", "https://user:pass@example.test", "https://example.test:8010", "http://localhost"]) {
    expect(await preview(url)).toEqual({});
  }
  expect(network.lookup).not.toHaveBeenCalled();
  network.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }]);
  expect(await preview("https://example.test")).toEqual({});
  for (const ip of ["::ffff:127.0.0.1", "::1", "169.254.169.254", "100.100.100.100"]) {
    network.lookup.mockResolvedValueOnce([{ address: ip, family: ip.includes(":") ? 6 : 4 }]);
    expect(await preview("https://example.test")).toEqual({});
  }
  expect(network.get).not.toHaveBeenCalled();
  for (const redirect of [true, false]) {
    network.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "192.168.0.2", family: 4 }]);
    respond('<title>Public</title><meta property="og:image" content="https://internal.test/">', "text/html",
      redirect ? "https://internal.test/" : undefined);
    expect(await preview("https://example.test")).toEqual(redirect ? {} : { title: "Public" });
  }
  expect(network.get).toHaveBeenCalledTimes(2);
});
