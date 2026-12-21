import { json } from "node:stream/consumers";
import { acceptExecution, fieldSchema } from "@entra/contracts";
import { z } from "zod";

// Credentials stay off argv. Do not retry a mutation on a transport error.
async function submit() {
  const { port, conversationId, token, runId, content } = z
    .object({
      port: z.number().int().min(1).max(65535),
      conversationId: z.string().regex(/^[a-zA-Z0-9_-]{1,193}$/),
      token: z.string().min(1).max(4096),
      runId: z.string().uuid(),
      content: fieldSchema("privateInput"),
    })
    .strict()
    .parse(await json(process.stdin));
  const base = "http://127.0.0.1:" + port + "/api/";
  const headers = {
    authorization: "Bearer " + token,
    "x-entra-execution": "2",
    "content-type": "application/json",
  };
  const options = {
    headers,
    redirect: "error" as const,
    signal: AbortSignal.timeout(10000),
  };
  const caps = await fetch(base + "execution/capabilities", options);
  if (!caps.ok) throw Error();
  acceptExecution(await caps.json());
  const response = await fetch(
    base + "conversations/" + conversationId + "/prompt",
    { ...options, method: "POST", body: JSON.stringify({ runId, content }) },
  );
  if (response.status !== 202) throw Error();
  const receipt = z
    .object({ requestId: z.literal(runId), turnId: z.string().uuid() })
    .parse(await response.json());
  process.stdout.write(JSON.stringify(receipt) + "\n");
}
export function submitExecution() {
  return submit().catch(() => {
    process.stderr.write(
      "Execution was not confirmed. Check the original request ID before retrying.\n",
    );
    process.exitCode = 1;
  });
}
if (import.meta.main) void submitExecution();
