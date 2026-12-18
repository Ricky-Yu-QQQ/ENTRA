import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { deliver, publicDestination } from "../src/dot-mcp/webhook.js";

const { lookup, post, options } = vi.hoisted(() => ({ lookup: vi.fn(), post: vi.fn(), options: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("undici", async importOriginal => ({
  ...await importOriginal<typeof import("undici")>(),
  request: post,
  ProxyAgent: class {
    constructor(config: unknown) { options(config); }
    async destroy() {}
  },
}));
const endpoint = "https://connectors.api.openai.com/callback";
const fake = { address: "198.18.0.112", family: 4 };
const send = (url = endpoint) => deliver({ url, id: "test", expires: Date.now()+1000, secret: "whsec_test" }, "test", "{}");
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

it("restricts hostname tunnelling to verified HTTPS authority with a local proxy and exclusively Fake-IP DNS", async () => {
  vi.stubEnv("no_proxy", "").stubEnv("https_proxy", "").stubEnv("HTTPS_PROXY", "").stubEnv("ENTRA_DOT_HTTPS_PROXY", "");
  lookup.mockResolvedValue([fake]);
  await expect(send()).rejects.toMatchObject({ reason: "fake_ip" });
  vi.stubEnv("ENTRA_DOT_HTTPS_PROXY", "http://127.0.0.1:7890");
  await expect(publicDestination(new URL(endpoint), AbortSignal.timeout(500))).rejects.toThrow("Invalid destination");
  for (const url of [endpoint.replace(".com", ".com.invalid"), endpoint.replace("https:", "http:"),
    endpoint.replace(".com", ".com@localhost"), endpoint + "#redirect", "https://test.invalid/"]) {
    await expect(send(url)).rejects.toThrow();
  }
  lookup.mockResolvedValueOnce([fake, { address: "8.8.8.8", family: 4 }]);
  await expect(send()).rejects.toMatchObject({ reason: "restricted" });
  expect(post).not.toHaveBeenCalled();
  post.mockResolvedValueOnce({ statusCode: 204, body: Readable.from([]) });
  await expect(send()).resolves.toMatchObject({ status: 204 });
  expect(options).toHaveBeenCalledWith(expect.objectContaining({
    proxyTunnel: true, requestTls: { servername: "connectors.api.openai.com", rejectUnauthorized: true },
  }));
  post.mockResolvedValueOnce({ statusCode: 302, headers: { location: "http://localhost" }, body: Readable.from([]) });
  await expect(send()).resolves.toMatchObject({ status: 302 });
  post.mockRejectedValueOnce(Error("invalid certificate"));
  await expect(send()).rejects.toThrow("invalid certificate");
  vi.stubEnv("no_proxy", ".openai.com");
  await expect(send()).rejects.toMatchObject({ reason: "fake_ip" });
  expect(post).toHaveBeenCalledTimes(3);
});
