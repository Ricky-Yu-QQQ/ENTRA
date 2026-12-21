import { setImmediate as yieldTurn } from "node:timers/promises";
import type websocket from "@fastify/websocket";
import type { FastifyRequest } from "fastify";
import type { EventJournal } from "@entra/core";
import type { TaskEvent } from "@entra/contracts";
import { processEvent } from "./process-view.js";
export type JournalQuery = {
  compact?: string;
  lastSeq?: number;
  token?: string;
  journalGeneration?: string;
  lastEventId?: string;
};
export const journalOptions = {
  websocket: true,
  schema: {
    querystring: {
      type: "object",
      properties: {
        compact: { type: "string", enum: ["1"] },
        lastSeq: {
          type: "integer",
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
        },
        journalGeneration: { type: "string", maxLength: 128 },
        lastEventId: { type: "string", maxLength: 128 },
        token: { type: "string", maxLength: 4096 },
      },
    },
  },
} as const;
export function streamJournal(
  socket: websocket.WebSocket,
  request: FastifyRequest<{ Querystring: JournalQuery }>,
  journal: EventJournal,
  cleanup: () => void,
  authorized = () => true,
  visible: (event: TaskEvent) => boolean = () => true,
  project: (event: TaskEvent) => TaskEvent = (event) => event,
) {
  let cursor = request.query.lastSeq ?? 0;
  let streaming = false;
  let initial = true;
  const send = (frame: object) =>
    new Promise<void>((resolve, reject) => {
      socket.send(JSON.stringify(frame), (error?: Error) =>
        error ? reject(error) : resolve(),
      );
    });
  const pump = async () => {
    if (streaming || socket.readyState !== socket.OPEN) return;
    streaming = true;
    try {
      if (!authorized()) return socket.terminate();
      if (initial) {
        const { journalGeneration, maxSeq } = journal.snapshot();
        const { journalGeneration: previous, lastEventId } = request.query;
        const reason =
          previous && previous !== journalGeneration
            ? "journal_changed"
            : cursor > maxSeq
              ? "cursor_ahead"
              : cursor &&
                  lastEventId &&
                  journal.eventIdAt(cursor) !== lastEventId
                ? "cursor_mismatch"
                : undefined;
        if (reason) {
          cursor = 0;
          await send({
            type: "sync_required",
            reason,
            lastSeq: cursor,
            maxSeq,
            journalGeneration,
          });
        }
        await send({
          type: "journal",
          lastSeq: cursor,
          maxSeq,
          journalGeneration,
        });
        initial = false;
      }
      while (socket.readyState === socket.OPEN) {
        const events = journal.listEventsSince(cursor, { limit: 100 });
        const last = events.at(-1);
        if (!last) break;
        journal.checkpoint(last.seq, last.id);
        for (const event of events) {
          if (socket.readyState !== socket.OPEN) return;
          if (!authorized()) return socket.terminate();
          if (visible(event))
            await send({
              event: request.query.compact
                ? processEvent(project(event))
                : project(event),
              journalGeneration: journal.generation,
            });
          cursor = event.seq;
        }
        await yieldTurn();
      }
    } catch (error) {
      if (socket.readyState === socket.OPEN) {
        request.log.warn({ err: error }, "WebSocket stream failed");
        socket.terminate();
      }
    } finally {
      streaming = false;
    }
  };
  // Live writes wake the same cursor-driven pump as replay, including writes during a send.
  const unsubscribe = journal.subscribe(() => void pump());
  socket.once("close", () => {
    unsubscribe();
    cleanup();
  });
  socket.once("error", unsubscribe);
  void pump();
}
