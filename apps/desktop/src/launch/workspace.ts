import { reduceMotion, t } from "../preferences";
import { playLaunch } from "./player";
import "./launch.css";

export function launchWorkspace() {
  let still = reduceMotion();
  try {
    still ||= !!sessionStorage.getItem("entra.launched");
    sessionStorage.setItem("entra.launched", "1");
  } catch {
    // Storage is optional in private browsing.
  }
  const root = document.getElementById("root")!;
  root.inert = true;
  return playLaunch(t("跳过开屏动画", "Skip opening animation"), () => {
    root.inert = false;
  }, { still, loadingLabel: t("正在连接…", "Connecting…") });
}
