import { For, Show, createMemo, createResource } from "solid-js";
import { QuotaProviderSchema, RunnerQuotaSchema, type QuotaWindow, type RunnerQuota } from "@entra/contracts";
import { api, apiAt, ApiError } from "./api";
import { Monitor } from "./icons";
import { language, t } from "./preferences";
import { RuntimeIcon } from "./runtime-display";
import type { Workspace } from "./workspace";
import "./runner-quotas.css";

type Provider = typeof QuotaProviderSchema.options[number];
const pools = {
  "codex-app-server": ["codex"],
  "grok-acp": ["grok"],
  "antigravity-acp": ["gemini", "claude_gpt"],
} as const;
const names = { codex: "Codex", grok: "Grok", gemini: "Gemini", claude_gpt: "Claude / GPT" };

function QuotaCell(p: { value?: QuotaWindow }) {
  return <div class="quota-cell">
    <Show when={p.value} fallback={<span class="muted">{t("未提供", "Not reported")}</span>}>
      {(window) => {
        const percent = () => window().remainingPercent;
        return <>
          <strong>{percent().toLocaleString(language(), { maximumFractionDigits: 1 })}%</strong>
          <div class="quota-track" aria-hidden="true">
            <i style={{ width: percent() + "%" }} classList={{ low: percent() <= 20 }} />
          </div>
          <Show when={window().resetsAt}>{(date) => <time dateTime={date()} title={new Date(date()).toLocaleString(language(), { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset" })}>
            {new Date(date()).toLocaleString(language(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}
            {t(" 重置", " reset")}
          </time>}</Show>
        </>;
      }}
    </Show>
  </div>;
}

function ProviderQuota(p: { w: Workspace; online: boolean; host: string; id: Provider; revision: number }) {
  const cache = p.w.remoteRecords.quota(p.host, p.id);
  const [sample] = createResource(() => p.online && String(p.revision), async () => {
    const path = "providers/" + p.id + "/quota";
    let quota: RunnerQuota;
    try {
      quota = RunnerQuotaSchema.parse(await (p.host ? apiAt(p.host, path) : api(path)));
    } catch (error) {
      quota = { status: error instanceof ApiError && error.status === 404 ? "unsupported" : "failed", windows: [] };
    }
    if (quota.status === "failed" && cache.value) return { ...cache.value, stale: true };
    const value = { quota, at: Date.now(), stale: false };
    cache.put(value);
    return value;
  }, { initialValue: cache.value });
  const displayed = () => sample() ?? cache.value;
  const result = () => displayed()?.quota;
  const status = () => {
    if (!result()) return p.online ? t("读取中…", "Loading…") : t("设备离线", "Device offline");
    switch (result()?.status) {
      case "auth_required": return t("需要登录", "Sign-in required");
      case "unavailable": return t("运行时不可用", "Runtime unavailable");
      case "unsupported": return t("当前版本或套餐未提供额度", "Not reported by this version or plan");
      case "failed": return t("读取失败，请刷新重试", "Could not load. Refresh to retry.");
      default: return "";
    }
  };
  const grouped = p.id === "antigravity-acp";
  const title = grouped ? "Antigravity" : names[pools[p.id][0]];
  return <div class="quota-provider" role="group" aria-label={title}>
    <div class="quota-grid" classList={{ "quota-row": !grouped || !!status(), "quota-parent": grouped && !status() }}>
      <div class="quota-name">
        <div><RuntimeIcon kind={p.id} size={16} />{title}</div>
        <Show when={!status() && (!grouped || result()?.account)}>
          <small>{result()?.account ?? t("当前账号", "Current account")}</small>
        </Show>
        <Show when={result()?.status === "ready"}>
          <small>{displayed()?.stale ? t("刷新失败 · 缓存", "Refresh failed · Saved")
            : !p.online ? t("缓存", "Saved") : sample.loading ? t("更新中", "Refreshing") : t("更新于", "Updated")}{" "}
            {new Date(displayed()!.at).toLocaleString(language(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</small>
        </Show>
      </div>
      <Show when={!status()} fallback={<span class="quota-state">{status()}</span>}>
        <For each={pools[p.id]}>{(pool) => <>
          <Show when={grouped}><span class="quota-pool">{names[pool]}</span></Show>
          <For each={[300, 10080]}>{(minutes) => (
            <QuotaCell value={result()?.windows.find((w) => w.pool === pool && w.minutes === minutes)} />
          )}</For>
        </>}</For>
      </Show>
    </div>
  </div>;
}

export function RunnerQuotas(p: { w: Workspace; revision: number }) {
  const hosts = createMemo(() => {
    const directory = p.w.directory();
    return ["", ...(directory?.hosts.filter((host) => host.id !== directory.hostId).map((host) => host.id) ?? [])];
  });
  return <>
    <p class="usage-scope">{t("显示每台设备当前账号的剩余额度。同一账号的多个助手和设备共享额度。",
      "Remaining limits for each device’s signed-in accounts. Bots and devices using the same account share limits.")}{" "}
      {t(`重置时间按当前设备本地时区（${Intl.DateTimeFormat().resolvedOptions().timeZone}）显示。`,
        `Reset times are shown in this device’s local time zone (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`)}</p>
    <For each={hosts()}>{(id) => {
      const host = () => id ? p.w.directory()?.hosts.find((item) => item.id === id) : p.w.hostFor("");
      return <section class="quota-device">
        <h2><Monitor size={16} />{host()?.name || t("当前主机", "Connected host")}</h2>
        <Show when={!id || host()?.online || QuotaProviderSchema.options.some(provider =>
          p.w.remoteRecords.quota(id, provider).value)}
          fallback={<p class="muted">{t("设备离线", "Device offline")}</p>}>
          <div class="quota-panel">
            <div class="quota-grid quota-head">
              <span>{t("运行时与模型", "Runtime & models")}</span><span>{t("5 小时", "5 hours")}</span><span>{t("每周", "Weekly")}</span>
            </div>
            <For each={QuotaProviderSchema.options}>{(provider) => (
              <ProviderQuota w={p.w} online={!id || !!host()?.online} host={id} id={provider} revision={p.revision} />
            )}</For>
          </div>
        </Show>
      </section>;
    }}</For>
  </>;
}
