import { WorkspaceHostIdSchema } from "./workspace.js";
import { z } from "zod";
export const WakeSettingsSchema = z
  .object({ limit: z.number().int().min(1).max(1024) })
  .strict();
export const WakeControlSchema = z
  .object({
    chain: z.string().min(1).max(512),
    cycle: z.number().int().positive(),
    action: z.enum(["continue", "stop"]),
    requestId: z.string().uuid(),
  })
  .strict();
export const WakeSnapshotSchema = z
  .object({
    cycle: z.number().int().positive(),
    state: z.enum(["active", "paused", "stopped"]),
    cap: z.number().int().min(1).max(1024).optional(),
    policy: z
      .object({
        revision: z.number().int().nonnegative().safe(),
        limit: z.number().int().min(1).max(1024),
        continuedFrom: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    controls: z
      .object({
        host: WorkspaceHostIdSchema,
        scope: z.string().regex(/^[a-f0-9]{64}$/u),
        records: z
          .array(
            z
              .object({
                cycle: z.number().int().positive().safe(),
                action: z.enum(["continue", "stop"]),
                result: z.number().int().positive().safe(),
                receipt: z.string().regex(/^[a-f0-9]{64}$/u),
              })
              .strict(),
          )
          .max(4096),
      })
      .strict()
      .optional(),
    pending: z.number().int().nonnegative().optional(),
    claims: z
      .array(
        z
          .object({
            host: WorkspaceHostIdSchema,
            wake: z.string().regex(/^[a-f0-9]{64}$/u),
          })
          .strict(),
      )
      .max(4096),
  })
  .strict();
export type WakeSnapshot = z.infer<typeof WakeSnapshotSchema>;
export const AutomaticWakesSchema = WakeSettingsSchema.extend({
  late: z
    .array(
      z.object({
        cycle: z.number().int(),
        event: z.string(),
        parent: z.string(),
      }),
    )
    .optional(),
  paused: z.array(
    z.object({
      chain: z.string(),
      cycle: z.number().int(),
      cap: z.number().int(),
      used: z.number().int(),
      pending: z.number().int(),
      summary: z.array(z.string()),
      history: z.array(z.string()),
    }),
  ),
});
