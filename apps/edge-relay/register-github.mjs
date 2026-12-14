// One-time personal setup. No app secrets enter browser HTML, argv or the repository.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile, mkdtemp } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function settings(worker, login) {
  if (typeof worker !== "string" || !/^https:\/\/[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.workers\.dev\/?$/iu.test(worker) ||
      typeof login !== "string" || !/^[a-z0-9][a-z0-9-]{0,38}$/iu.test(login)) {
    throw Error("Usage: node apps/edge-relay/register-github.mjs https://<worker>.<account>.workers.dev <github-login>");
  }
  return { relay: new URL(worker).origin, login };
}

export function manifest(origin, worker, owner) {
  const { relay, login } = settings(worker, owner);
  return {
    name: ("entra-" + login).slice(0, 34), url: "https://github.com/" + login, public: false,
    redirect_url: origin + "/complete",
    hook_attributes: { url: relay + "/github/events", active: true },
    default_permissions: { contents: "write", issues: "write", pull_requests: "write",
      actions: "read", checks: "read", statuses: "read" },
    default_events: ["issues", "issue_comment", "pull_request", "pull_request_review", "check_suite"],
  };
}

export async function registration(root, worker, owner, api = fetch, port = 0) {
  const { relay, login } = settings(worker, owner);
  const state = randomBytes(32).toString("hex");
  const start = "/" + randomBytes(24).toString("hex");
  let busy = false;
  let origin;
  const page = (text) => `<!doctype html><html lang="zh"><meta charset="utf-8"><title>ENTRA · GitHub App</title>
<style>body{background:#171719;color:#f4f4f4;font:16px/1.8 system-ui;max-width:600px;padding:8vh 6vw;margin:auto}
p{color:#bdbdc4}a,button{background:white;color:#171719;border:0;border-radius:22px;font:inherit;padding:8px 18px;text-decoration:none}</style>${text}</html>`;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action https://github.com");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.method !== "GET" || "http://" + req.headers.host !== origin) return res.writeHead(403).end();
    const url = new URL(req.url, origin);
    if (url.pathname === start) {
      const input = JSON.stringify(manifest(origin, relay, login)).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
      return res.end(page(`<h1>注册 ENTRA GitHub App</h1>
<p>请先确认 GitHub 登录账号为 ${login}。应用仅允许你的账号安装，仓库由你选择。</p>
<p>读写代码、Issue、PR，读取 Actions、检查和提交状态。事件发送至 ${relay}/github/events。</p>
<p>创建后将返回本机。应用密钥仅保存到本机用户的私有目录。下一步需开启 Device Flow，先只安装到测试仓库。</p>
<form method="post" action="https://github.com/settings/apps/new?state=${state}">
<input type="hidden" name="manifest" value="${input}"><button>去 GitHub 确认注册</button></form>`));
    }
    const code = url.searchParams.get("code");
    if (url.pathname !== "/complete" || url.searchParams.get("state") !== state || !code ||
        !/^[a-zA-Z0-9_-]{1,256}$/.test(code) || busy) return res.writeHead(403).end();
    busy = true;
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const dir = await mkdtemp(join(root, "github-app-"));
      const response = await api("https://api.github.com/app-manifests/" + code + "/conversions", {
        method: "POST", headers: { Accept: "application/vnd.github+json", "User-Agent": "ENTRA" },
        redirect: "error", signal: AbortSignal.timeout(25000),
      });
      if (!response.ok) throw Error();
      const app = await response.json();
      if (app.owner?.login?.toLowerCase() !== login.toLowerCase() || !Number.isSafeInteger(app.owner.id) || app.owner.id <= 0) throw Error();
      if (!/^[a-z0-9-]+$/i.test(app.slug) || !app.slug || !app.client_id || !app.pem || !app.webhook_secret || !app.client_secret) throw Error();
      await writeFile(join(dir, "worker.json"), JSON.stringify({ GITHUB_OWNER_ID: String(app.owner.id), GITHUB_CLIENT_ID: app.client_id,
        GITHUB_CLIENT_SECRET: app.client_secret, GITHUB_PRIVATE_KEY: app.pem, GITHUB_WEBHOOK_SECRET: app.webhook_secret }),
        { mode: 0o600, flag: "wx" });
      await writeFile(join(dir, "client.json"), JSON.stringify({ ENTRA_GITHUB_CLIENT_ID: app.client_id,
        ENTRA_GITHUB_APP_SLUG: app.slug, ENTRA_GITHUB_RELAY_URL: relay }), { mode: 0o600, flag: "wx" });
      console.log("Saved personal configuration in " + dir);
      res.end(page(`<h1>GitHub App 已创建</h1><p>请勾选 Enable Device Flow 并保存。服务端配置完成后，仅选择测试仓库安装。</p>
<a href="https://github.com/settings/apps/${app.slug}">打开应用设置</a>`));
      server.close();
    } catch {
      busy = false;
      res.writeHead(502).end(page("<p>无法完成注册。先检查 GitHub 开发者设置中应用是否已创建，避免重复注册。</p>"));
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  return { server, url: origin + start };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server, url } = await registration(join(homedir(), ".config", "entra"), process.argv[2], process.argv[3]);
  console.log(url);
  setTimeout(() => server.close(), 60 * 60 * 1000).unref();
}
