import { For, Show } from "solid-js";
import { t } from "./preferences";

export const policies = ["deny", "ask", "auto"] as const;
export type WritePolicy = typeof policies[number];

export function PermissionTable<T extends string>(p: {
  name: string;
  operations: readonly T[];
  disabled?: boolean;
  heading?: string;
  label(op: T): string;
  value(op: T): WritePolicy;
  restriction(op: T): string;
  change(op: T, policy: WritePolicy): void;
}) {
  const columns = () => ({ deny: t("禁止", "Deny"), ask: t("需审批", "Ask"), auto: t("免审批", "Auto") });
  return <table class="connector-permissions" aria-label={p.name}>
    <thead><tr>
      <th scope="col">{p.heading ?? t("操作","Operation")}</th>
      <For each={policies}>{policy => <th scope="col">{columns()[policy]}</th>}</For>
    </tr></thead>
    <tbody><For each={p.operations}>{op => {
      const mode = () => p.value(op);
      const restricted = () => p.restriction(op);
      return <tr>
        <th scope="row">{p.label(op)}
          <Show when={restricted()}>{reason => <small class="muted">{reason()}</small>}</Show>
        </th>
        <For each={policies}>{policy => <td>
          <label>
            <input type="radio" name={p.name + ":" + op} value={policy}
              aria-label={p.label(op) + " · " + columns()[policy]} checked={mode() === policy}
              disabled={p.disabled || (!!restricted() && (policy === "auto" || (policy === "ask" && mode() === "deny")))}
              onChange={() => p.change(op, policy)} />
          </label>
        </td>}</For>
      </tr>;
    }}</For></tbody>
  </table>;
}
