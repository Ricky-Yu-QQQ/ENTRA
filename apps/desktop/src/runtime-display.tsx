import { Show } from "solid-js";
import type { ProviderProfile } from "@entra/contracts";
import { Cpu } from "./icons";
import { t } from "./preferences";
import codexDark from "./assets/runtimes/codex-dark.svg";
import codexLight from "./assets/runtimes/codex-light.svg";
import grokDark from "./assets/runtimes/grok-dark.svg";
import grokLight from "./assets/runtimes/grok-light.svg";
import openCodeDark from "./assets/runtimes/opencode-dark.svg";
import openCodeLight from "./assets/runtimes/opencode-light.svg";

const logos: Partial<Record<ProviderProfile["kind"], readonly [string, string]>> = {
  "codex-app-server": [codexDark, codexLight],
  "grok-acp": [grokDark, grokLight],
  "opencode-acp": [openCodeDark, openCodeLight],
};

export function RuntimeIcon(p: { kind?: ProviderProfile["kind"]; size?: number }) {
  return (
    <Show when={p.kind && logos[p.kind]} fallback={<Cpu size={p.size ?? 17} aria-hidden="true" />}>
      {(images) => (
        <span class="runtime-logo" classList={{ "runtime-blossom": p.kind === "codex-app-server" }}
          style={{ "--runtime-logo-size": (p.size ?? 17) + "px" }} aria-hidden="true">
          <img class="runtime-logo-dark" src={images()[0]} alt="" />
          <img class="runtime-logo-light" src={images()[1]} alt="" />
        </span>
      )}
    </Show>
  );
}

export const supportsDeviceLogin = (runner: ProviderProfile) =>
  runner.kind === "codex-app-server" || runner.kind === "grok-acp";

export const runnerName = (runner: ProviderProfile) =>
  runner.kind === "codex-app-server" ? "Codex"
    : runner.kind === "grok-acp" ? "Grok"
      : runner.kind === "simulated" ? t("模拟运行时", "Simulated runtime") : runner.name;

export const runnerStatus = (status: ProviderProfile["status"]) => ({
  ready: t("可用", "Ready"),
  unavailable: t("不可用", "Unavailable"),
  auth_required: t("需要登录", "Sign-in required"),
  disabled: t("已禁用", "Disabled"),
})[status];
