import type { CloudIdentityReason } from "@entra/contracts";
import { t } from "./preferences";

export function cloudReasonLabel(reason?: CloudIdentityReason): string {
  switch (reason) {
    case "legacy_binding":
      return t("旧绑定", "Legacy binding");
    case "unverified_source":
      return t("来源未核验", "Unverified source");
    case "verification_failed":
      return t("核验失败", "Verification failed");
    case "session_mismatch":
      return t("会话不一致", "Session mismatch");
    default:
      return t("缺少可信标识", "Missing identity");
  }
}

export function hostScopeLabel(hostName: string | undefined, isLocal: boolean): string {
  if (isLocal) return hostName ? hostName + t("（此电脑）", " (This computer)") : t("此电脑", "This computer");
  return hostName || t("远端主机", "Remote host");
}
