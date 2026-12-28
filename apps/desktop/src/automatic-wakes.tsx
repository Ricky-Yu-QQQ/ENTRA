import { For, Show, createResource, createSignal } from "solid-js";
import { AutomaticWakesSchema } from "@entra/contracts";
import type { z } from "zod";
import { api, requestId } from "./api";
import { t } from "./preferences";

type PausedWake = z.infer<typeof AutomaticWakesSchema>["paused"][number];

async function readAutomaticWakes() {
  return AutomaticWakesSchema.parse(await api("automatic-wakes"));
}

function PausedWakeList(p: {
  rows: PausedWake[];
  busy: boolean;
  control(row: PausedWake, action: "continue" | "stop"): void;
}) {
  return (
    <For each={p.rows}>
      {(row) => (
        <article class="wake-paused-card">
          <div class="wake-paused-meta">
            <strong>
              {t("自动唤醒已达上限", "Automatic wake limit reached")} ·{" "}
              {row.used}/{row.cap}
            </strong>
            <span>
              {t("周期", "Cycle")} {row.cycle} · {row.pending}{" "}
              {t("项待办", "pending")}
            </span>
          </div>
          <details>
            <summary>{t("查看记录", "View history")}</summary>
            <For each={[...row.summary, ...row.history]}>
              {(text) => <div>{text}</div>}
            </For>
          </details>
          <div class="wake-paused-actions">
            <For each={["continue", "stop"] as const}>
              {(action) => (
                <button
                  class={action === "continue" ? "primary" : undefined}
                  disabled={p.busy}
                  type="button"
                  onClick={() => p.control(row, action)}
                >
                  {action === "continue"
                    ? t("继续自动链", "Continue chain")
                    : t("停止自动链", "Stop chain")}
                </button>
              )}
            </For>
          </div>
        </article>
      )}
    </For>
  );
}

export function AutomaticWakeBanner(p: { revision: number; running: boolean }) {
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [state, { refetch }] = createResource(
    () => [p.revision, p.running] as const,
    async () => {
      try {
        return await readAutomaticWakes();
      } catch {
        return undefined;
      }
    },
  );
  async function control(row: PausedWake, action: "continue" | "stop") {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await api("automatic-wakes/control", "POST", {
        chain: row.chain,
        cycle: row.cycle,
        action,
        requestId: requestId(),
      });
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
  const paused = () => state()?.paused ?? [];
  return (
    <Show when={paused().length}>
      <section
        class="wake-controls"
        aria-label={t("自动唤醒暂停提示", "Automatic wake pause notice")}
      >
        <PausedWakeList
          rows={paused()}
          busy={busy()}
          control={(row, action) => void control(row, action)}
        />
        <Show when={error()}>
          <div class="wake-error-box" role="alert">
            <span>{error()}</span>
          </div>
        </Show>
      </section>
    </Show>
  );
}

export function AutomaticWakeSettings(p: { onChanged?: () => void }) {
  const [draft, setDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [error, setError] = createSignal("");
  const [state, { refetch }] = createResource(async () => {
    try {
      const data = await readAutomaticWakes();
      setDraft(String(data.limit));
      return { data };
    } catch {
      return { failed: true as const };
    }
  });
  async function post(path: string, body: unknown, notifySaved: boolean) {
    if (busy()) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      await api("automatic-wakes" + path, "POST", body);
      if (notifySaved) setSaved(true);
      p.onChanged?.();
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
  function control(row: PausedWake, action: "continue" | "stop") {
    void post(
      "/control",
      {
        chain: row.chain,
        cycle: row.cycle,
        action,
        requestId: requestId(),
      },
      false,
    );
  }
  return (
    <div class="settings-group wake-settings">
      <Show
        when={state()}
        fallback={
          <div class="setting">
            <span class="muted" role="status">
              {t("正在读取…", "Loading…")}
            </span>
          </div>
        }
      >
        {(result) => (
          <Show
            when={result().data}
            fallback={
              <div class="setting">
                <div class="wake-error-box" role="alert">
                  <span>
                    {t(
                      "无法读取自动唤醒配置。",
                      "Could not load automatic wake settings.",
                    )}
                  </span>
                  <button
                    type="button"
                    class="primary"
                    onClick={() => void refetch()}
                  >
                    {t("重试", "Retry")}
                  </button>
                </div>
              </div>
            }
          >
            {(data) => (
              <>
                <form
                  class="setting wake-limit-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void post(
                      "",
                      {
                        limit: Number(new FormData(e.currentTarget).get("limit")),
                      },
                      true,
                    );
                  }}
                >
                  <span>
                    <label for="automatic-wake-limit">
                      <strong>
                        {t("每周期自动唤醒上限", "Automatic wakes per cycle")}
                      </strong>
                    </label>
                    <small id="automatic-wake-limit-hint">
                      {t(
                        "单个周期内允许连续自动唤醒的次数（1–1024）",
                        "Maximum consecutive automatic wakes per cycle (1–1024)",
                      )}
                    </small>
                  </span>
                  <div class="wake-limit-controls">
                    <input
                      id="automatic-wake-limit"
                      name="limit"
                      type="number"
                      required
                      min="1"
                      max="1024"
                      step="1"
                      aria-describedby="automatic-wake-limit-hint"
                      value={draft()}
                      onInput={(e) => {
                        setDraft(e.currentTarget.value);
                        setSaved(false);
                        setError("");
                      }}
                    />
                    <button class="primary" disabled={busy()}>
                      {t("保存上限", "Save limit")}
                    </button>
                  </div>
                </form>
                <Show when={saved()}>
                  <div class="setting wake-feedback" role="status">
                    <span>
                      {t(
                        "已保存自动唤醒上限。",
                        "Automatic wake limit saved.",
                      )}
                    </span>
                  </div>
                </Show>
                <Show when={error()}>
                  <div class="setting wake-feedback">
                    <div class="wake-error-box" role="alert">
                      <span>{error()}</span>
                    </div>
                  </div>
                </Show>
                <Show when={data().paused.length}>
                  <div class="setting wake-subsection">
                    <PausedWakeList
                      rows={data().paused}
                      busy={busy()}
                      control={control}
                    />
                  </div>
                </Show>
                <Show when={data().late?.length}>
                  <div class="setting wake-subsection wake-late-list">
                    <strong>
                      {t(
                        "旧周期迟到记录",
                        "Late events from previous cycles",
                      )}
                    </strong>
                    <For each={data().late}>
                      {(row) => (
                        <div class="wake-late-row">
                          {t("旧周期迟到记录", "Late event from cycle")}{" "}
                          {row.cycle} · <code>{row.parent}</code> →{" "}
                          <code>{row.event}</code>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </>
            )}
          </Show>
        )}
      </Show>
    </div>
  );
}
