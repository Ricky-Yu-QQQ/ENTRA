import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";

// Install only on the synthetic receiving process before ready(). No wire flag.
export function dropFirstReceipt(
  app: FastifyInstance,
  db: DatabaseSync,
  requestId: string,
) {
  if (
    db
      .prepare("PRAGMA database_list")
      .all()
      .some((row) => row.file)
  )
    throw Error("In-memory fixture required");
  let dropped = false;
  app.addHook("onSend", async (request, reply, payload) => {
    if (
      dropped ||
      request.routeOptions.url !== "/api/execution/mail" ||
      reply.statusCode !== 200 ||
      (request.body as { requestId?: string })?.requestId !== requestId ||
      typeof payload !== "string" ||
      JSON.parse(payload).status !== "accepted"
    )
      return payload;
    if (
      db.isTransaction ||
      !db
        .prepare("SELECT 1 FROM peer_in WHERE id=? AND turn IS NOT NULL")
        .get(requestId)
    )
      throw Error("Receipt before durable input");
    dropped = true;
    reply.hijack();
    reply.raw.destroy();
    return payload;
  });
  return () => dropped;
}
