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
import antigravityLogo from "./assets/runtimes/antigravity.svg";

const logos: Partial<Record<ProviderProfile["kind"], readonly [string, string]>> = {
  "codex-app-server": [codexDark, codexLight],
  "grok-acp": [grokDark, grokLight],
  "opencode-acp": [openCodeDark, openCodeLight],
  "antigravity-acp": [antigravityLogo, antigravityLogo],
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
  runner.kind === "codex-app-server" || runner.kind === "grok-acp" || runner.kind === "antigravity-acp";

export const runnerName = (runner: Pick<ProviderProfile, "kind" | "name">) =>
  runner.kind === "codex-app-server" ? "Codex"
    : runner.kind === "grok-acp" ? "Grok"
      : runner.kind === "simulated" ? t("模拟运行时", "Simulated runtime") : runner.name;

export const runnerStatus = (status: ProviderProfile["status"]) => ({
  ready: t("可用", "Ready"),
  unavailable: t("不可用", "Unavailable"),
  auth_required: t("需要登录", "Sign-in required"),
  disabled: t("已禁用", "Disabled"),
})[status];

export function runnerDiagnostic(runner: ProviderProfile): string {
  switch (runner.diagnostic) {
    case "executable_missing": return t("守护进程找不到 CLI。请安装或选择可执行文件。",
      "The daemon could not find the CLI. Install it or select an executable.");
    case "executable_unusable": return t("CLI 无法执行。请检查文件权限和系统架构。",
      "The CLI cannot be executed. Check its file permissions and architecture.");
    case "sandbox_missing": return t("缺少 L2 沙箱程序。Linux 上请安装 bubblewrap。",
      "The L2 sandbox program is missing. Install bubblewrap on Linux.");
    case "sandbox_userns_denied": return t("系统拒绝创建 L2 用户命名空间。Ubuntu 上请检查 bubblewrap 的 AppArmor 配置。",
      "The system denied the L2 user namespace. On Ubuntu, check the AppArmor profile for bubblewrap.");
    case "sandbox_setup_failed": return t("L2 沙箱启动失败。请检查沙箱程序和工作区的访问权限。",
      "The L2 sandbox failed to start. Check the sandbox program and workspace access.");
    case "launcher_dependency_missing": return t("CLI 启动器缺少依赖。请重新安装 CLI 或选择原生可执行文件。",
      "The CLI launcher is missing a dependency. Reinstall the CLI or choose the native executable.");
    case "startup_timeout": return t("等待 CLI 握手超时。", "The CLI did not complete its handshake in time.");
    default: return t("CLI 启动或握手失败。请检查运行器版本后重试。",
      "The CLI failed to start or complete its handshake. Check its version and retry.");
  }
}

export function runnerSource(source: ProviderProfile["executableSource"]) {
  return source == null ? t("未报告", "Not reported") : ({
    path: t("守护进程 PATH", "Daemon PATH"),
    configured: t("指定的可执行文件", "Configured executable"),
    codex_npm: t("npm 平台原生包", "Native npm platform package"),
    codex_desktop: t("桌面应用内置 CLI", "Bundled desktop CLI"),
  })[source];
}
