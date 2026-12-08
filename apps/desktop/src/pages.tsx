import { Show, Switch, Match } from "solid-js";
import {
  Activity, Bot, CalendarClock, Cpu, Download, Grid, Messages, MonitorSmartphone, Palette, Plus, Target,
} from "./icons";
import type { Outcome, ProviderProfile } from "@entra/contracts";
import navigation from "@entra/contracts/workbench.json" with { type: "json" };
import { api, native } from "./api";
import { A2uiCatalog } from "./catalog";
import { DesktopUpdateSettings, type DesktopUpdates } from "./desktop-updates";
import { OutcomesPage, RoutinesPage, outcomeText } from "./planning";
import { t } from "./preferences";
import { EditDialog, options, textField } from "./ui";
import { UsagePage } from "./usage";
import { ProvidersPage, Settings } from "./management";
import { DevicesPage } from "./devices";
import type { Workspace } from "./workspace";
import { createRecordActions } from "./workbench";

export const pages = {
  chat: Bot,
  channels: Messages,
  outcomes: Target,
  routines: CalendarClock,
  usage: Activity,
  providers: Cpu,
  devices: MonitorSmartphone,
  settings: Palette,
  a2ui: Grid,
  "desktop-updates": Download,
} as const;
export type Page = keyof typeof pages;
const isPage = (page: string): page is Page => Object.hasOwn(pages, page);
const labels = new Map([...navigation.conversations, ...navigation.workspace, ...navigation.settings].map((item) => [item.id, item]));
export const workspacePages = navigation.workspace.map(({ id }) => id).filter(isPage);
export const settingsPages = navigation.settings.map(({ id }) => id).filter(isPage);
if (native) settingsPages.push("desktop-updates");
export function pageLabel(page: Page) {
  if (page === "desktop-updates") return t("桌面更新", "Desktop updates");
  const { zh, en } = labels.get(page)!;
  return t(zh, en);
}
const enc = encodeURIComponent;
export function PageView(p: {
  page: Page;
  recordId?: string;
  w: Workspace;
  desktopUpdates: DesktopUpdates;
  connectRunner(runner: ProviderProfile): void;
  backToCreate?: () => void;
}) {
  const w = p.w;
  const actions = createRecordActions(w);
  async function write(resource: string, body?: unknown, method = "POST") {
    await api(resource, method, body);
    w.changed();
  }
  const header = (add?: () => void, label?: string) => (
    <div class="page-heading">
      <h1>{pageLabel(p.page)}</h1>
      <Show when={add}>
        <button class="primary compact" onClick={add}>
          <Plus size={15} />
          {label || t("新建", "New")}
        </button>
      </Show>
    </div>
  );
  function editOutcome(o?: Outcome) {
    actions.show({
      title: o ? t("编辑目标", "Edit outcome") : t("新建目标", "New outcome"),
      fields: [
        textField("title", t("名称", "Name"), o?.title),
        textField("aim", t("目标说明", "Aim"), o?.aim, true),
        {
          ...textField("needs", t("所需条件（每行一项）", "Needs (one per line)"), o?.needs.join("\n"), true),
          optional: true,
        },
        {
          ...textField(
            "results",
            t("已记录结果（每行一项）", "Results (one per line)"),
            o?.results.join("\n"),
            true,
          ),
          optional: true,
        },
        ...(o
          ? [
              options<Outcome["status"]>(
                "status",
                t("状态", "Status"),
                ["active", "blocked", "completed", "paused"],
                outcomeText,
                o.status,
              ),
            ]
          : []),
      ],
      submit: (v) => {
        const lines = (text: string) =>
          text
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        return write(
          o ? "outcomes/" + enc(o.id) : "outcomes",
          { ...v, needs: lines(v.needs), results: lines(v.results) },
          o ? "PATCH" : "POST",
        );
      },
    });
  }
  const management = {
    w,
    get recordId() {
      return p.recordId;
    },
    get busy() {
      return actions.busy;
    },
    act: actions.act,
    show: actions.show,
  };
  return (
    <div class="page-content">
      <Switch>
        <Match when={p.page === "settings"}>
          <Settings />
        </Match>
        <Match when={native && p.page === "desktop-updates"}>
          <DesktopUpdateSettings updates={p.desktopUpdates} />
        </Match>
        <Match when={p.page === "a2ui"}>
          <A2uiCatalog />
        </Match>
        <Match when={p.page === "outcomes"}>
          {header(() => editOutcome(), t("新建目标", "New outcome"))}
          <OutcomesPage w={w} recordId={p.recordId} busy={actions.busy} act={actions.act} edit={editOutcome} />
        </Match>
        <Match when={p.page === "routines"}>
          <RoutinesPage {...management} />
        </Match>
        <Match when={p.page === "usage"}>
          <UsagePage {...management} />
        </Match>
        <Match when={p.page === "providers"}>
          <ProvidersPage {...management} connectRunner={p.connectRunner} backToCreate={p.backToCreate} />
        </Match>
        <Match when={p.page === "devices"}>
          <DevicesPage {...management} />
        </Match>
      </Switch>
      <Show when={actions.form()} keyed>
        {(f) => <EditDialog form={f} close={actions.closeForm} />}
      </Show>
    </div>
  );
}
