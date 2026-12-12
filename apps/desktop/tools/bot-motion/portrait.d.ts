import type { AgentAvatarDesign, AvatarTrick } from "@entra/contracts";

export type AvatarState = "idle" | "listening" | "working" | "thinking" | "waiting" | "success" | "error" | "sleep";
export class Portrait {
  constructor(design: AgentAvatarDesign, color: string, silhouette?: boolean);
  readonly software: boolean;
  firstPaint(draw: () => void): Promise<void>;
  paint(canvas: HTMLCanvasElement, state: AvatarState | "blink", seconds: number | null, preview?: boolean, x?: number, y?: number): {
    yaw: number; trick: AvatarTrick | null;
  };
}
