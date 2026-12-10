import { z } from "zod";

const answerSchema = z.union([z.string().max(8192), z.number().finite(), z.boolean(), z.array(z.string().max(8192)).max(64)]);
export type ApprovalAnswer = z.infer<typeof answerSchema>;

const optionSchema = z.object({ value: z.string().min(1).max(512), label: z.string().max(512), description: z.string().max(2048).optional() });
const approvalFieldSchema = z.object({
  id: z.string().min(1).max(160),
  label: z.string().min(1).max(512),
  description: z.string().max(2048).optional(),
  kind: z.enum(["text", "integer", "number", "boolean", "choice", "choices"]),
  options: z.array(optionSchema).min(1).max(64).optional(),
  required: z.boolean().optional(),
  allowOther: z.boolean().optional(),
  secret: z.boolean().optional(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
  format: z.enum(["email", "uri", "date", "date-time"]).optional(),
  defaultValue: answerSchema.optional(),
});
export type ApprovalField = z.infer<typeof approvalFieldSchema>;

export function approvalLoginUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.username || url.password) return;
    if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return url;
  } catch { /* Invalid provider URL. */ }
}

export const ApprovalInteractionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("form"), fields: z.array(approvalFieldSchema).max(32)
    .refine((fields) => new Set(fields.map(({ id }) => id)).size === fields.length) }),
  z.object({ type: z.literal("url"), url: z.string().max(4096).refine((value) => !!approvalLoginUrl(value)) }),
  z.object({ type: z.literal("blocked"), reason: z.string().min(1).max(512) }),
]);
export type ApprovalInteraction = z.infer<typeof ApprovalInteractionSchema>;

export function approvalAnswers(fields: readonly ApprovalField[], input: Record<string, unknown>): Record<string, ApprovalAnswer> {
  function read(field: ApprovalField): [string, ApprovalAnswer][] {
    const value = Object.hasOwn(input, field.id) ? input[field.id] : field.defaultValue;
    if (value === undefined || value === "") {
      if (field.required) throw new Error(`Answer required for ${field.label}`);
      return [];
    }
    const answer = field.kind === "integer" || field.kind === "number"
      ? typeof value === "string" && value.trim() !== "" ? Number(value) : value
      : value;
    if (!validAnswer(field, answer)) throw new Error(`Invalid answer for ${field.label}`);
    return [[field.id, answer]];
  }
  return Object.fromEntries(fields.flatMap(read));
}

function validAnswer(field: ApprovalField, value: unknown): value is ApprovalAnswer {
  const withinBounds = (size: number) => size >= (field.minimum ?? -Infinity) && size <= (field.maximum ?? Infinity);
  const selectable = (answer: unknown) => field.options?.some((option) => option.value === answer) === true;
  switch (field.kind) {
    case "boolean": return typeof value === "boolean";
    case "integer": return typeof value === "number" && Number.isSafeInteger(value) && withinBounds(value);
    case "number": return typeof value === "number" && Number.isFinite(value) && withinBounds(value);
    case "choices": return Array.isArray(value) && value.length <= 64 && (!field.required || value.length > 0) &&
      withinBounds(value.length) && new Set(value).size === value.length && value.every(selectable);
    case "choice": return typeof value === "string" && value.length <= 8192 && (selectable(value) || field.allowOther === true);
    case "text": return typeof value === "string" && value.length <= 8192 && withinBounds(value.length) &&
      textFormat(field.format, value);
  }
}

function textFormat(format: ApprovalField["format"], value: string): boolean {
  switch (format) {
    case "email": return z.string().email().safeParse(value).success;
    case "uri": return URL.canParse(value);
    case "date": return z.string().date().safeParse(value).success;
    case "date-time": return z.string().datetime({ offset: true }).safeParse(value).success;
    default: return true;
  }
}
