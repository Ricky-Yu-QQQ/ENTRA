import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

async function main() {
  const command = z.enum(["pair", "status", "disconnect"]).parse(process.argv[2]);
  const port = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? 3192);
  const dataDir = process.env.ENTRA_DATA_DIR ?? ".entra-data";
  const token = process.env.ENTRA_LOCAL_TOKEN ?? readFileSync(resolve(dataDir, "local-token"), "utf8").trim();
  const route = { pair: "pairing", status: "activities", disconnect: "disconnect" }[command];
  const response = await fetch(`http://127.0.0.1:${port}/api/dot/${route}`, {
    headers: { authorization: "Bearer " + token }, method: command === "status" ? "GET" : "POST",
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw Error(`Dot MCP HTTP ${response.status}，请检查守护进程、端口、数据目录和 ENTRA_DOT_ORIGIN。`);
  if (command === "disconnect") return console.log("Dot 已断开，历史消息保留。");
  if (command === "pair") {
    const pair = z.object({ resource: z.string().url(), code: z.string(), expiresAt: z.string() }).parse(await response.json());
    console.log(`ChatGPT 自定义 MCP 地址  ${pair.resource}\n一次性授权码  ${pair.code}\n截止时间  ${pair.expiresAt}\n仅在核对地址后输入授权页，勿发送给 Dot。`);
    return;
  }
  const state = z.object({ connected: z.boolean(), subscribed: z.boolean(), expiresAt: z.string().nullable(),
    entries: z.array(z.object({ id: z.string(), scope: z.string(), status: z.string(), updated: z.string() })),
  }).parse(await response.json());
  console.log(JSON.stringify(state, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "无法管理 Dot 连接");
  process.exitCode = 1;
});
