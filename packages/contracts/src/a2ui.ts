import { z } from "zod";
import { A2uiComponentSchema, A2uiComponentTypeSchema, A2uiSurfaceSchema, type A2uiComponentType } from "./schemas.js";

const maxComponents = 128;
export const maxA2uiSurfaces = 16;
export const a2uiId = z.string().min(1).max(128);
const boundedComponent = A2uiComponentSchema.extend({
  id: a2uiId, type: A2uiComponentTypeSchema, children: a2uiId.array().max(64).optional(),
});
const boundedSurface = A2uiSurfaceSchema.extend({
  surfaceId: a2uiId, rootId: a2uiId, title: z.string().max(512).nullish(),
  components: boundedComponent.array().min(1).max(maxComponents),
});

const text = z.string().nullish();
const actionProps = { actionName: a2uiId.nullish(), payload: z.record(z.unknown()).nullish() };
const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const catalog = {
  Text: z.object({ text, content: text, variant: text }),
  Markdown: z.object({ text, content: text }),
  Card: z.object({ title: text, subtitle: text }),
  Button: z.object({ ...actionProps, label: text, submit: z.boolean().nullish() }),
  Input: z.object({ name: text, label: text, initialValue: text, placeholder: text }),
  Select: z.object({
    name: text, label: text, initialValue: text,
    options: z.array(z.union([z.string(), z.object({ value: z.string(), label: text })])).max(64).nullish(),
  }),
  Form: z.object({ ...actionProps, submitLabel: text }),
  Table: z.object({
    columns: z.array(z.string()).max(24).nullish(),
    rows: z.array(z.union([z.array(cell).max(24), z.record(cell)])).max(100).nullish(),
  }),
  Chart: z.object({ chartType: text, data: z.array(z.object({ label: text, value: z.number() })).max(64).nullish() }),
  Approval: z.object({ ...actionProps, summary: text, riskLevel: text }),
  Progress: z.object({ label: text, status: text, value: z.number().nullish() }),
  FileList: z.object({ files: z.array(z.object({
    name: text, path: text, status: text, sizeBytes: z.number().nonnegative().nullish(),
  })).max(64).nullish() }),
} satisfies Record<A2uiComponentType, z.ZodTypeAny>;

/** Bound JSON before recursively processing or storing it. */
export function isBoundedA2uiJson(value: unknown): boolean {
  let budget = 65_536;
  let nodes = 4096;
  function visit(item: unknown, depth: number): boolean {
    if (--nodes < 0 || depth > 16 || --budget < 0) return false;
    if (typeof item === "string") {
      budget -= Buffer.byteLength(JSON.stringify(item));
      return item.length <= 16_384 && budget >= 0;
    }
    if (item === null || typeof item === "boolean") return true;
    if (typeof item === "number") {
      budget -= String(item).length;
      return Number.isFinite(item) && budget >= 0;
    }
    if (Array.isArray(item)) return item.length <= maxComponents && item.every((child) => visit(child, depth + 1));
    if (typeof item !== "object") return false;
    const entries = Object.entries(item);
    return entries.length <= maxComponents &&
      entries.every(([key, child]) => key.length <= 256 && visit(key, depth + 1) && visit(child, depth + 1));
  }
  return visit(value, 0) && Buffer.byteLength(JSON.stringify(value)) <= 65_536;
}

export function validateA2uiSurface(value: unknown) {
  if (!isBoundedA2uiJson(value)) return;
  const parsed = boundedSurface.safeParse(value);
  if (!parsed.success) return;
  const surface = parsed.data;
  const byId = new Map(surface.components.map((component) => [component.id, component]));
  if (byId.size !== surface.components.length || !byId.has(surface.rootId)) return;
  if (surface.components.some(({ type, props }) => !catalog[type].safeParse(props).success)) return;
  // A small component map can still expand into many widgets through repeated references.
  let remaining = 256;
  const ancestors = new Set<string>();
  function visit(id: string, depth: number): boolean {
    if (--remaining < 0 || depth > 16 || ancestors.has(id)) return false;
    ancestors.add(id);
    const valid = (byId.get(id)?.children ?? []).every((child) => visit(child, depth + 1));
    ancestors.delete(id);
    return valid;
  }
  if (visit(surface.rootId, 0)) return surface;
}
