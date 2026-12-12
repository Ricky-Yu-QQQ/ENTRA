import { wordmarkPath } from "./wordmark";
import workspaceIcon from "./assets/workspace-icon.jpeg";

export function WorkspaceBrandIcon(p: { alt?: string }) {
  return <img class="workspace-brand-icon" src={workspaceIcon} alt={p.alt ?? ""} draggable={false} />;
}

export function WorkspaceWordmark() {
  return <svg class="workspace-wordmark" viewBox="0 0 80 24" fill="currentColor" aria-hidden="true">
    <path d={wordmarkPath} />
    <path fill="#3264ea" d="M50 17Q57 9 70 7Q60 10 53 17Z" />
    <path fill="#ef8851" d="M60 10Q68 6 80 5Q70 6.5 62 10Z" />
  </svg>;
}
