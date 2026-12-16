import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import {
  ChevronRight,
  Link2,
  MonitorSmartphone,
  Network,
  QrCode,
  RefreshCw,
  ShieldCheck,
} from "./icons";
import type { Device, PairingPayload } from "@entra/contracts";
import { api } from "./api";
import { t } from "./preferences";
import { IconButton, Modal } from "./ui";
import { DotSetup } from "./dot-setup";
import { WorkspaceHostsPanel } from "./workspace-hosts";
import {
  Collection,
  Facts,
  PageHeading,
  Read,
  RecordDetail,
  date,
  path,
  type ManagementProps,
} from "./workbench";

type NetworkStatus = {
  embedded?: boolean;
  waitingFor?: "control" | "login" | "approval" | "startup";
  installed: boolean;
  running: boolean;
  localDebug?: boolean;
  serveTcpActive: boolean | null;
  magicDns: string | null;
  tailnetIp: string | null;
  port: number;
};
const platform = (value: Device["platform"]) =>
  ({ android: "Android", macos: "macOS", linux: "Linux", web: t("浏览器", "Browser") })[value];
const access = (revoked: boolean) => (revoked ? t("已撤销", "Revoked") : t("已授权", "Authorized"));
function PairDialog(p: { close(): void }) {
  const [endpoint, setEndpoint] = createSignal(""),
    [pending, setPending] = createSignal(false),
    [error, setError] = createSignal("");
  const [session, setSession] = createSignal<{ qr: string; expires: number; endpoint: string }>(),
    [now, setNow] = createSignal(Date.now());
  createEffect(() => {
    const s = session();
    if (!s) return;
    const timer = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= s.expires) {
        clearInterval(timer);
        setSession(undefined);
        setError(t("配对码已过期，可以重新生成。", "The code expired. Generate a new code to pair."));
      }
    }, 1000);
    onCleanup(() => clearInterval(timer));
  });
  async function generate(e: SubmitEvent) {
    e.preventDefault();
    if (pending()) return;
    setPending(true);
    setError("");
    try {
      const QR = await import("qrcode");
      const { pairing } = await api<{ pairing: PairingPayload }>("pairing/sessions", "POST", {
        tailnetEndpoint: endpoint().trim() || undefined,
      });
      const qr = await QR.toDataURL(JSON.stringify(pairing), { width: 240, margin: 4 });
      setNow(Date.now());
      setSession({ qr, expires: Date.parse(pairing.expiresAt), endpoint: pairing.tailnetEndpoint });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <Modal title={t("配对设备", "Pair device")} close={p.close}>
      <Show
        when={session()}
        fallback={
          <form onSubmit={generate}>
            <p class="record-prose">
              {t(
                "用 Android 客户端扫描配对码，授权它连接这个工作区。",
                "Scan the code with the Android client to authorize it for this workspace.",
              )}
            </p>
            <label class="field">
              {t("Tailnet 地址（可选）", "Tailnet endpoint (optional)")}
              <input
                value={endpoint()}
                onInput={(e) => setEndpoint(e.currentTarget.value)}
                placeholder={t(
                  "自动使用已启用的 Tailscale TCP Serve",
                  "Use the active Tailscale TCP Serve endpoint",
                )}
              />
            </label>
            <Show when={error()}>
              <p class="error" role="alert">
                {error()}
              </p>
            </Show>
            <div class="form-footer">
              <button type="button" onClick={p.close}>
                {t("关闭", "Close")}
              </button>
              <button class="primary" disabled={pending()}>
                {t("生成配对码", "Generate pairing code")}
              </button>
            </div>
          </form>
        }
      >
        {(s) => (
          <div class="pair-result">
            <img alt={t("设备配对码", "Device pairing code")} width="240" height="240" src={s().qr} />
            <strong>{t("用 Android 客户端扫码", "Scan with the Android client")}</strong>
            <span>{s().endpoint}</span>
            <small>
              {t("剩余有效时间", "Expires in")} {Math.max(0, Math.ceil((s().expires - now()) / 1000))}{" "}
              {t("秒", "s")}
            </small>
            <button onClick={p.close}>{t("完成", "Done")}</button>
          </div>
        )}
      </Show>
    </Modal>
  );
}
export function DevicesPage(p: ManagementProps) {
  const [dotSetup, setDotSetup] = createSignal(false);
  const [pairing, setPairing] = createSignal(false),
    [networkRevision, setNetworkRevision] = createSignal(0);
  function refresh() {
    p.w.changed();
    setNetworkRevision((n) => n + 1);
  }
  return (
    <>
      <PageHeading title={t("设备与配对", "Devices and pairing")}>
        <IconButton
          icon={RefreshCw}
          label={t("刷新设备与网络", "Refresh devices and network")}
          onClick={refresh}
        />
        <button class="primary compact" onClick={() => setPairing(true)}>
          <QrCode size={15} />
          {t("配对设备", "Pair device")}
        </button>
      </PageHeading>
      <Read source={networkRevision} load={() => api<NetworkStatus>("network/tailscale")}>
        {(n) => (
          <section class="network-panel">
            <span class="record-icon">
              <Network size={20} />
            </span>
            <div>
              <strong>{n().embedded ? t("ENTRA 内置 Tailscale", "ENTRA embedded Tailscale") : "Tailscale TCP Serve"}</strong>
              <p>
                {n().magicDns ||
                  n().tailnetIp ||
                  t("此工作区的 Tailnet 连接", "Workspace Tailnet connection")}
              </p>
            </div>
            <span class={"semantic " + (n().serveTcpActive ? "good" : "")}>
              {n().serveTcpActive
                ? t("已启用", "Enabled")
                : n().waitingFor === "control" ? t("等待控制服务", "Waiting for control service")
                : n().waitingFor === "login" ? t("等待登录", "Waiting for login")
                : n().waitingFor === "approval" ? t("等待设备批准", "Waiting for device approval")
                : n().waitingFor === "startup" ? t("正在连接", "Connecting")
                : !n().installed
                  ? t("未安装", "Not installed")
                  : !n().running
                    ? t("未运行", "Not running")
                    : n().serveTcpActive === null
                      ? t("状态未知", "Unknown")
                      : t("未启用", "Inactive")}
            </span>
            <Show when={!n().localDebug && n().installed && n().running && !n().serveTcpActive}>
              <button
                onClick={() =>
                  p.show({
                    title: t("启用 Tailscale TCP Serve", "Enable Tailscale TCP Serve"),
                    fields: [],
                    confirm: t("启用", "Enable"),
                    submit: async () => {
                      await api("network/tailscale/serve", "POST");
                      refresh();
                    },
                  })
                }
              >
                {t("启用", "Enable")}
              </button>
            </Show>
          </section>
        )}
      </Read>
      <section class="dot-panel">
        <span class="record-icon"><Link2 size={20} /></span>
        <div><strong>OpenAI Dot</strong><p>{t("云端 Bot · 个人 Worker 连接同步到工作区主机", "Cloud Bot · Personal Worker shared across workspace hosts")}</p></div>
        <button onClick={() => setDotSetup(true)}>{t("配置 Dot", "Set up Dot")}</button>
      </section>
      <Show when={dotSetup()}><DotSetup close={() => setDotSetup(false)} changed={() => p.w.changed()} /></Show>
      <WorkspaceHostsPanel {...p} networkRevision={networkRevision()} />
      <Read source={p.w.revision} load={async () => (await api<{ devices: Device[] }>("devices")).devices}>
        {(rows) => (
          <>
            <Collection
              rows={rows()}
              groups={[
                { id: "allowed", label: access(false), include: (d) => !d.revoked },
                { id: "revoked", label: access(true), include: (d) => d.revoked },
              ]}
              text={(d) => [d.name, platform(d.platform), d.tailnetNodeName || ""].join(" ")}
              searchLabel={t("搜索设备", "Search devices")}
              icon={MonitorSmartphone}
              empty={t("还没有配对设备", "No paired devices yet")}
            >
              {(visible) => (
                <div class="library-list">
                  <For each={visible()}>
                    {(d) => (
                      <a class="library-row" href={path("devices", d.id)}>
                        <span class="record-icon">
                          <MonitorSmartphone size={19} />
                        </span>
                        <span class="library-copy">
                          <strong>{d.name}</strong>
                          <small>
                            {platform(d.platform)} · {t("最近连接", "Last seen")} {date(d.lastSeenAt)}
                          </small>
                        </span>
                        <span class={"semantic " + (d.revoked ? "" : "good")}>{access(d.revoked)}</span>
                        <ChevronRight class="row-chevron" size={15} />
                      </a>
                    )}
                  </For>
                </div>
              )}
            </Collection>
            <RecordDetail id={p.recordId} page="devices" rows={rows()} title={(d) => d.name}>
              {(d) => (
                <>
                  <div class={"detail-meta " + (d().revoked ? "" : "good")}>
                    <ShieldCheck size={16} />
                    {access(d().revoked)}
                  </div>
                  <Facts
                    entries={[
                      [t("平台", "Platform"), platform(d().platform)],
                      [t("首次配对", "Paired"), date(d().createdAt)],
                      [t("最近连接", "Last seen"), date(d().lastSeenAt)],
                      [t("Tailnet 节点", "Tailnet node"), d().tailnetNodeName || t("未报告", "Not reported")],
                    ]}
                  />
                  <Show when={!d().revoked}>
                    <div class="detail-actions">
                      <button
                        class="danger-text"
                        onClick={() => {
                          const device = d();
                          p.show({
                            title: t("撤销设备授权", "Revoke device") + " · " + device.name,
                            fields: [],
                            confirm: t("撤销授权", "Revoke access"),
                            submit: async () => {
                              await api("devices/" + encodeURIComponent(device.id), "DELETE");
                              p.w.changed();
                            },
                          });
                        }}
                      >
                        <Link2 size={14} />
                        {t("撤销授权", "Revoke access")}
                      </button>
                    </div>
                  </Show>
                </>
              )}
            </RecordDetail>
          </>
        )}
      </Read>
      <Show when={pairing()}>
        <PairDialog
          close={() => {
            setPairing(false);
            p.w.changed();
          }}
        />
      </Show>
    </>
  );
}
