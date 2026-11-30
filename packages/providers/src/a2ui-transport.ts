import {
  a2uiId, A2uiComponentTypeSchema, isBoundedA2uiJson, maxA2uiSurfaces, validateA2uiSurface,
  type A2uiComponent,
} from "@entra/contracts";
import { record, type RpcRecord } from "./stdio-rpc.js";
import type { RunEvent } from "./provider-run.js";

type SurfaceEvent = Extract<RunEvent, { type: "a2ui_surface" | "a2ui_surface_deleted" }>;

interface SurfaceState {
  rootId: string;
  title?: string;
  components: Map<string, RpcRecord>;
  data: unknown;
}

const operations = ["createSurface", "updateComponents", "updateDataModel", "deleteSurface"] as const;
const aliases = new Map([["Column", "Card"], ["Row", "Card"], ["List", "Card"], ["TextField", "Input"], ["ChoicePicker", "Select"]]);

export class A2uiTransport {
  private readonly surfaces = new Map<string, SurfaceState>();

  receive(update: RpcRecord, emit: (event: SurfaceEvent) => void): void {
    const kind = update.sessionUpdate;
    const content = record(update.content);
    const wrapped = update.a2ui ?? record(update._meta).a2ui ??
      (kind === "a2ui" || kind === "_a2ui" || kind === "a2ui_surface"
        ? update.messages ?? update.message ?? update.surface ?? update.content ?? update : undefined) ??
      (content.type === "a2ui" || content.type === "_a2ui" ? content.messages ?? content.message ?? content : undefined);
    const messages = Array.isArray(wrapped) ? wrapped : [wrapped ?? update];
    for (const message of messages.slice(0, 32)) {
      const envelope = record(message);
      const operation = operations.find((name) => name === envelope.sessionUpdate || Object.hasOwn(envelope, name));
      if (operation) {
        if (envelope.version !== undefined && !["v0.9", "v0.9.1", "0.9.1"].includes(String(envelope.version))) continue;
        this.apply(operation, record(envelope[operation] ?? envelope), emit);
      } else if (wrapped !== undefined || envelope.type === "a2ui" || envelope.type === "_a2ui") {
        const surface = validateA2uiSurface(envelope.surface ?? envelope);
        if (surface) emit({ type: "a2ui_surface", surface });
      }
    }
  }

  private apply(operation: typeof operations[number], payload: RpcRecord, emit: (event: SurfaceEvent) => void): void {
    const id = a2uiId.safeParse(payload.surfaceId);
    if (!id.success || !isBoundedA2uiJson(payload)) return;
    const surfaceId = id.data;
    const current = this.surfaces.get(surfaceId);
    if (operation === "createSurface") {
      const root = a2uiId.safeParse(payload.rootId ?? "root");
      if (!current && this.surfaces.size < maxA2uiSurfaces && root.success) {
        const title = typeof payload.title === "string" ? payload.title.slice(0, 512) : undefined;
        this.surfaces.set(surfaceId, { rootId: root.data, title, components: new Map(), data: {} });
      }
      return;
    }
    if (operation === "deleteSurface") {
      this.surfaces.delete(surfaceId);
      emit({ type: "a2ui_surface_deleted", surfaceId });
      return;
    }
    if (!current) return;
    const next = { ...current };
    if (operation === "updateComponents") {
      if (!Array.isArray(payload.components)) return;
      next.components = new Map(current.components);
      for (const entry of payload.components) {
        const component = record(entry);
        const type = componentType(component);
        const id = a2uiId.safeParse(component.id);
        if (!id.success) continue;
        if (type) next.components.set(id.data, component);
        else next.components.delete(id.data);
      }
      if (!isBoundedA2uiJson([...next.components.values()])) return;
    } else {
      const path = pointer(payload.path ?? "/");
      if (!path) return;
      next.data = updateData(current.data, path, payload.value);
      if (next.data !== undefined && !isBoundedA2uiJson(next.data)) return;
    }
    const components = [...next.components.values()].map((entry) => mapComponent(entry, next.data, next.components));
    const surface = validateA2uiSurface({
      surfaceId, version: "0.9.1", rootId: next.rootId, ...(next.title !== undefined && { title: next.title }),
      components, submitted: false,
    });
    if (next.components.has(next.rootId) && !surface) return;
    this.surfaces.set(surfaceId, next);
    if (surface) emit({ type: "a2ui_surface", surface });
    else if (current.components.has(current.rootId)) emit({ type: "a2ui_surface_deleted", surfaceId });
  }
}

function componentType(component: RpcRecord): A2uiComponent["type"] | undefined {
  const value = component.component ?? component.type;
  return typeof value === "string" ? A2uiComponentTypeSchema.safeParse(aliases.get(value) ?? value).data : undefined;
}

function mapComponent(entry: RpcRecord, data: unknown, components: Map<string, RpcRecord>): A2uiComponent {
  const { id, component: _component, type: _type, child, children, props: supplied, action, ...fields } = entry;
  const type = componentType(entry)!;
  const props = record(resolveBindings({ ...fields, ...record(supplied) }, data));
  const event = record(record(action).event);
  const refs = Array.isArray(children) ? children : typeof child === "string" ? [child] : undefined;
  if (type === "Button" || type === "Form" || type === "Approval") {
    if (a2uiId.safeParse(event.name).success) {
      props.actionName = event.name;
      props.payload = record(resolveBindings(event.context ?? {}, data));
    }
    if (type === "Button") {
      const label = components.get(String(child));
      props.label ??= props.text ?? resolveBindings(label?.text, data) ?? null;
    }
  }
  if (type === "Input" || type === "Select") props.initialValue ??= props.value ?? null;
  if (typeof record(fields.value).path === "string") props.name ??= record(fields.value).path;
  return { id: id as string, type, props, ...(refs && { children: refs }) };
}

function pointer(path: unknown): string[] | undefined {
  if (path === "" || path === "/") return [];
  if (typeof path !== "string" || !path.startsWith("/") || path.length > 1024 || /~(?![01])/u.test(path)) return;
  const segments = path.slice(1).split("/").map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (segments.length <= 16 && segments.every((key) => !["__proto__", "constructor", "prototype"].includes(key))) return segments;
}

function resolveBindings(value: unknown, data: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => resolveBindings(item, data));
  if (value === null || typeof value !== "object") return value;
  const fields = record(value);
  if (Object.keys(fields).length === 1 && typeof fields.path === "string") {
    return pointer(fields.path)?.reduce<unknown>((item, key) =>
      item && typeof item === "object" && Object.hasOwn(item, key) ? (item as RpcRecord)[key] : undefined, data) ?? null;
  }
  return Object.fromEntries(Object.entries(fields).map(([key, item]) => [key, resolveBindings(item, data)]));
}

function updateData(data: unknown, path: string[], value: unknown): unknown {
  const [head, ...tail] = path;
  if (head === undefined) return value;
  if (Array.isArray(data)) {
    const index = /^(0|[1-9][0-9]*)$/u.test(head) ? Number(head) : NaN;
    if (!Number.isSafeInteger(index) || index > data.length) return data;
    const copy = data.slice();
    if (tail.length === 0 && value === undefined) copy.splice(index, 1);
    else copy[index] = updateData(copy[index], tail, value);
    return copy;
  }
  const copy = { ...record(data) };
  if (tail.length === 0 && value === undefined) delete copy[head];
  else copy[head] = updateData(Object.hasOwn(copy, head) ? copy[head] : undefined, tail, value);
  return copy;
}
