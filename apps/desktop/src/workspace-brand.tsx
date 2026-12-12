import workspaceIcon from "./assets/workspace-icon.jpeg";

export function WorkspaceBrandIcon(p: { alt?: string }) {
  return <img class="workspace-brand-icon" src={workspaceIcon} alt={p.alt ?? ""} draggable={false} />;
}

export function WorkspaceWordmark() {
  return <svg class="workspace-wordmark" viewBox="0 0 80 24" fill="currentColor" aria-hidden="true">
    <path d="M2 8h10l-2 2H1.5zM1.4 11H9l-1.6 2H3l-.5 2H11l-2 2H0z
      M12 17l2-9h2l6 6 1.3-6h2.3l-2 9h-2l-6-6-1.3 6z
      M28 8h10l-2 2h-3l-1.3 7h-2.4l1.3-7H26z
      M39 8h8c4 0 3.5 5.2-.2 5.5L50 17h-3l-3.2-3.5h-3.3L40 17h-2.5l1-5.5H46c1.8 0 1.9-1.5.5-1.5h-8z
      M51 15l5-7h2.6l1.6 2-2.3 1-.8-1-2 3zM59.6 13l2-1 3.4 5h-2.8z" />
    <path fill="#3264ea" d="M50 17Q57 9 70 7Q60 10 53 17Z" />
    <path fill="#ef8851" d="M60 10Q68 6 80 5Q70 6.5 62 10Z" />
  </svg>;
}
