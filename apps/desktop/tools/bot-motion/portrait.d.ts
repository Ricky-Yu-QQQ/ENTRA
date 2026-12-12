import type { AgentAvatarDesign, AvatarTrick } from "@entra/contracts";

export type AvatarState = "idle" | "listening" | "working" | "thinking" | "waiting" | "success" | "error" | "sleep";
export class Portrait {
  constructor(design: AgentAvatarDesign, color: string, silhouette?: boolean);
  readonly software: boolean;
  paint(canvas: HTMLCanvasElement, state: AvatarState, seconds: number | null, preview?: boolean, x?: number, y?: number): {
    yaw: number; trick: AvatarTrick | null;
  };
}
