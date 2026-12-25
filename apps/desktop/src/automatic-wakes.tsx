import { For, Show, createResource, createSignal } from "solid-js";
import { AutomaticWakesSchema } from "@entra/contracts";
import { api, requestId } from "./api";
import { t } from "./preferences";

export function AutomaticWakes(p: { revision: number; running: boolean }) {
  const [open, setOpen] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [state, { refetch }] = createResource(
    () => [p.revision, p.running] as const,
    async () => {
      try {
        return AutomaticWakesSchema.parse(await api("automatic-wakes"));
      } catch {
        return undefined;
      }
    },
  );
  async function post(path: string, body: unknown) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await api("automatic-wakes" + path, "POST", body);
      setOpen(false);
    } catch {
      setError(
        t(
          "操作未确认，请刷新后核对。",
          "Action unconfirmed. Refresh to check.",
        ),
      );
    } finally {
      await refetch();
      setBusy(false);
    }
  }
  return (
    <Show when={state()}>
      {(data) => (
        <section class="wake-controls">
          <For each={data().paused}>
            {(row) => (
              <article>
                <strong>
                  {t("自动唤醒已达上限", "Automatic wake limit reached")} ·{" "}
                  {row.used}/{row.cap}
                </strong>
                <span>
                  {t("周期", "Cycle")} {row.cycle} · {row.pending}{" "}
                  {t("项待办", "pending")}
                </span>
                <details>
                  <summary>{t("查看记录", "View history")}</summary>
                  <For each={[...row.summary, ...row.history]}>
                    {(text) => <div>{text}</div>}
                  </For>
                </details>
                <For each={["continue", "stop"] as const}>
                  {(action) => (
                    <button
                      disabled={busy()}
                      type="button"
                      onClick={() =>
                        void post("/control", {
                          chain: row.chain,
                          cycle: row.cycle,
                          action,
                          requestId: requestId(),
                        })
                      }
                    >
                      {action === "continue"
                        ? t("继续自动链", "Continue chain")
                        : t("停止自动链", "Stop chain")}
                    </button>
                  )}
                </For>
              </article>
            )}
          </For>
          <Show when={error()}>
            <span role="alert">{error()}</span>
          </Show>
          <button
            type="button"
            aria-expanded={open()}
            onClick={() => {
              setDraft(String(data().limit));
              setOpen(!open());
            }}
          >
            {t("自动唤醒设置", "Automatic wake settings")}
          </button>
          <Show when={open()}>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void post("", {
                  limit: Number(new FormData(e.currentTarget).get("limit")),
                });
              }}
            >
              <label>
                {t("每周期自动唤醒上限", "Automatic wakes per cycle")}
                <input
                  name="limit"
                  type="number"
                  required
                  min="1"
                  max="1024"
                  value={draft()}
                  onInput={(e) => setDraft(e.currentTarget.value)}
                />
              </label>
              <button disabled={busy()}>{t("保存上限", "Save limit")}</button>
            </form>
            <For each={data().late}>
              {(row) => (
                <div>
                  {t("旧周期迟到记录", "Late event from cycle")} {row.cycle} ·{" "}
                  {row.parent} → {row.event}
                </div>
              )}
            </For>
          </Show>
        </section>
      )}
    </Show>
  );
}
