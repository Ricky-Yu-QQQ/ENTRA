import { Show, Switch, Match } from "solid-js";
import {
  Activity, Bot, CalendarClock, Cpu, Download, Grid, LayoutGrid, Messages, MonitorSmartphone, Palette, Plus, Target,
} from "./icons";
import type { ProviderProfile } from "@entra/contracts";
import navigation from "@entra/contracts/workbench.json" with { type: "json" };
import { native } from "./api";
import { A2uiCatalog } from "./catalog";
import { DesktopUpdateSettings, type DesktopUpdates } from "./desktop-updates";
import { OutcomesPage, RoutinesPage, editOutcome } from "./planning";
import { t } from "./preferences";
import { EditDialog } from "./ui";
import { UsagePage } from "./usage";
import { ProvidersPage, Settings } from "./management";
import { DevicesPage } from "./devices";
import { ConnectorsPage } from "./connectors";
import type { Workspace } from "./workspace";
import { createRecordActions } from "./workbench";

export const pages = {
  chat: Bot,
  channels: Messages,
  outcomes: Target,
  routines: CalendarClock,
  usage: Activity,
  providers: Cpu,
  connectors: LayoutGrid,
  devices: MonitorSmartphone,
  settings: Palette,
  a2ui: Grid,
  "desktop-updates": Download,
} as const;
export type Page = keyof typeof pages;
const isPage = (page: string): page is Page => Object.hasOwn(pages, page);
const labels = new Map([...navigation.conversations, ...navigation.workspace, ...navigation.settings].map((item) => [item.id, item]));
export const workspacePages = navigation.workspace.map(({ id }) => id).filter(isPage);
workspacePages.push("connectors");
export const settingsPages = navigation.settings.map(({ id }) => id).filter(isPage);
if (native) settingsPages.push("desktop-updates");
export function pageLabel(page: Page) {
  if (page === "desktop-updates") return t("桌面更新", "Desktop updates");
  if (page === "connectors") return t("连接器", "Connectors");
  const { zh, en } = labels.get(page)!;
  return t(zh, en);
}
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
          {header(() => editOutcome(management), t("新建目标", "New outcome"))}
          <OutcomesPage w={w} recordId={p.recordId} busy={actions.busy} act={actions.act} edit={(outcome) => editOutcome(management, outcome)} />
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
        <Match when={p.page === "connectors"}>
          <ConnectorsPage {...management} />
        </Match>
      </Switch>
      <Show when={actions.form()} keyed>
        {(f) => <EditDialog form={f} close={actions.closeForm} />}
      </Show>
    </div>
  );
}
