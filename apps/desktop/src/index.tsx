import { render } from "solid-js/web";
import App from "./App";
import { HoverPreview } from "./hover-preview";
import { A2uiCatalog } from "./catalog";
import { language, reduceMotion, theme } from "./preferences";
import "./theme.css";
import "./workspace.css";
import "./workbench.css";
import "./management.css";
import "./controls.css";
import "./messages.css";

const root = document.getElementById("root")!;
if (root.dataset.view === "a2ui") {
  document.documentElement.lang = language();
  document.documentElement.dataset.theme =
    theme() === "system" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : theme();
  document.documentElement.dataset.motion = reduceMotion() ? "reduced" : "normal";
  render(
    () => (
      <main class="standalone-catalog">
        <div class="page-content">
          <A2uiCatalog />
        </div>
      </main>
    ),
    root,
  );
} else {
  render(() => <><App /><HoverPreview /></>, root);
}
