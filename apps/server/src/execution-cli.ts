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
  // The scoped v2 daemon forbids unknown routes. Only a missing v2
  // endpoint permits a second, read-only probe before the single POST.
  const v2 = await fetch(base + "execution/capabilities", options);
  const native = v2.status === 404;
  const caps = native ? await fetch(base + "runtime/capabilities", options) : v2;
  if (!caps.ok) throw Error();
  const capabilities = await caps.json();
  if (native)
    z.object({
      schemaVersion: z.literal(41),
      privateSubmission: z.literal(true),
    }).parse(capabilities);
  if (!native) acceptExecution(capabilities);
  const response = await fetch(
    base + "conversations/" + conversationId + "/prompt",
    { ...options, method: "POST", body: JSON.stringify({ runId, content }) },
  );
  if (response.status !== 202) throw Error();
  const body = await response.json();
  if (native && z.object({requestId:z.literal(runId),message:z.object({id:z.literal(runId),conversationId:z.literal(conversationId),role:z.literal("user")})}).safeParse(body).success) {
    process.stdout.write(JSON.stringify({requestId:runId,messageId:runId})+"\n");
    return;
  }
  const receipt = native
    ? z
        .object({ runId: z.literal(runId), taskId: z.string().uuid() })
        .transform(({ taskId }) => ({
          requestId: runId,
          turnId: "turn:" + taskId,
        }))
        .parse(body)
    : z
        .object({ requestId: z.literal(runId), turnId: z.string().uuid() })
        .parse(body);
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
