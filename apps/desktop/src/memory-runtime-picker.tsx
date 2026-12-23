import { Show, createResource, createSignal } from "solid-js";
import type { ConversationRuntime } from "@entra/contracts";
import { api } from "./api";
import { t } from "./preferences";
import { Select } from "./select";

type Model = {
  providerId: string;
  modelName: string;
  reasoningEfforts: string[];
};
const key = (runtime?: ConversationRuntime | null) =>
  runtime
    ? JSON.stringify([
        runtime.providerId,
        runtime.modelName,
        runtime.reasoningEffort ?? null,
      ])
    : "";
export function MemoryRuntimePicker(p: {
  value?: ConversationRuntime | null;
  disabled?: boolean;
  change: (runtime: ConversationRuntime | null) => void | Promise<void>;
  report: (error: unknown) => void;
}) {
  const [busy, setBusy] = createSignal(false);
  const [models] = createResource(async () => {
    const response = await api<{ models: Model[] }>("memory-runtimes").catch(
      () => ({ models: [] }),
    );
    return response.models.flatMap(
      ({ providerId, modelName, reasoningEfforts }) =>
        [null, ...reasoningEfforts].map((reasoningEffort) => ({
          providerId,
          modelName,
          reasoningEffort,
        })),
    );
  });
  const label = () => t("记忆整理模型", "Memory model");
  return (
    <Show when={p.value || models()?.length}>
      <div class="agent-create-host">
        <span>{label()}</span>
        <Select
          label={label()}
          value={key(p.value)}
          disabled={busy() || p.disabled}
          placeholder={p.value?.modelName + " · " + t("不可用", "Unavailable")}
          options={[
            { label: t("关闭", "Off"), value: "" },
            ...(models() ?? []).map((item) => ({
              label: [item.providerId, item.modelName, item.reasoningEffort]
                .filter(Boolean)
                .join(" · "),
              value: key(item),
            })),
          ]}
          change={async (value) => {
            setBusy(true);
            try {
              await p.change(
                models()?.find((item) => key(item) === value) ?? null,
              );
            } catch (error) {
              p.report(error);
            } finally {
              setBusy(false);
            }
          }}
        />
      </div>
    </Show>
  );
}
