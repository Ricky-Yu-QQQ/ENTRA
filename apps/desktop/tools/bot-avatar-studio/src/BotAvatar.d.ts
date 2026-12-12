export interface BotAppearance {
  shape: "orb" | "squircle" | "cloud" | "ears" | "cat" | "heart" | "triangle" | "drop" | "star" | "capsule";
  material: "toon" | "flat" | "plush";
  color: string;
  eyeStyle: "classic" | "glance" | "lashes" | "sparkle" | "toonDot" | "cyber" | "arc";
  eyeColor?: string;
  state?: "idle" | "happy" | "sleepy";
  brows: boolean;
  browStyle?: "none" | "raised" | "focused";
  blush: boolean;
  headphones: "none" | "studio" | "frost";
  glasses: "none" | "round" | "tea" | "shades";
  hat: "none" | "beret" | "sprout" | "bowtie";
}

export class BotAvatar {
  constructor(container: HTMLElement, config?: Partial<BotAppearance>, options?: { animated?: boolean });
  setConfig(config: Partial<BotAppearance>): void;
  trackClientPoint(clientX: number, clientY: number, reach?: number): void;
  clearPointer(immediate?: boolean): void;
  destroy(): void;
}
