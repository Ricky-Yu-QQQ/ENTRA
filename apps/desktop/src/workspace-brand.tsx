import workspaceIcon from "./assets/workspace-icon.jpeg";
import wordmarkDark from "./assets/entra-wordmark-dark.jpeg";
import wordmarkLight from "./assets/entra-wordmark-light.jpeg";

export function WorkspaceBrandIcon(p: { alt?: string }) {
  return <img class="workspace-brand-icon" src={workspaceIcon} alt={p.alt ?? ""} draggable={false} />;
}

export function WorkspaceWordmark() {
  return <span class="workspace-wordmark" aria-hidden="true">
    <img class="workspace-wordmark-dark" src={wordmarkDark} alt="" draggable={false} />
    <img class="workspace-wordmark-light" src={wordmarkLight} alt="" draggable={false} />
  </span>;
}
