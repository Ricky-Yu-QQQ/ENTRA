import { Show, createEffect, createMemo, onCleanup } from "solid-js";
import { AgentAvatarSchema, type Agent, type AgentAvatar, type AgentAvatarDesign } from "@entra/contracts";
import { BotAvatar, type BotAppearance } from "../tools/bot-avatar-studio/src/BotAvatar.js";
import { reduceMotion } from "./preferences";
import iris from "../../client/assets/avatars/felt-iris.webp";
import ocean from "../../client/assets/avatars/felt-ocean.webp";
import jade from "../../client/assets/avatars/felt-jade.webp";
import ochre from "../../client/assets/avatars/felt-ochre.webp";
import lagoon from "../../client/assets/avatars/felt-lagoon.webp";

// The legacy lilac bitmap is purple. Render pink from the shared tint in every view.
const images: Partial<Record<AgentAvatar, string>> = { iris, ocean, jade, ochre, lagoon };
export const agentAvatars = AgentAvatarSchema.options;
export const avatarColors: Record<AgentAvatar, string> = {
  iris: "#b69cff", lilac: "#e89bcb", ocean: "#6ca6e5", jade: "#70d5a3", ochre: "#efa959", lagoon: "#5dced6",
};
export const defaultAvatarDesign = {
  shape: "orb", accessory: "none", brows: "none", eyes: "classic", glasses: "none", material: "plush",
} as const;

export function studioDesign(design: AgentAvatarDesign) {
  const { shape, accessory, brows, eyes, glasses, material } = design;
  return {
    shape: shape === "round" ? "orb" : shape === "square" || shape === "capsule" ? "squircle" : shape,
    accessory: accessory === "glasses" || accessory === "shades" ? "none" : accessory === "antenna" ? "sprout" : accessory,
    brows,
    eyes: eyes === "bright" ? "sparkle" : eyes === "calm" ? "classic"
      : eyes === "focused" ? "toonDot" : eyes === "wink" ? "arc" : eyes,
    glasses: glasses ?? (accessory === "glasses" ? "round" : accessory === "shades" ? "shades" : "none"),
    material: material ?? defaultAvatarDesign.material,
  } as const;
}

export type StudioDesign = ReturnType<typeof studioDesign>;
const designFields = Object.keys(defaultAvatarDesign) as (keyof StudioDesign)[];

function avatarForAgent(id = ""): AgentAvatar {
  const key = id.toLowerCase();
  if (/writer/u.test(key)) return "ochre";
  if (/scout/u.test(key)) return "lagoon";
  if (/ops|server|grok/u.test(key)) return "jade";
  if (/build|codex/u.test(key)) return "ocean";
  if (/research|antigravity|acp/u.test(key)) return "lilac";
  if (!key || /laoda|entra|claude/u.test(key)) return "iris";
  let tone = 0;
  for (let i = 0; i < key.length; i++) tone = (tone * 31 + key.charCodeAt(i)) % agentAvatars.length;
  return agentAvatars[tone];
}

export function resolveAvatarColor(avatarId?: Agent["avatarId"], agentId?: string): AgentAvatar {
  return AgentAvatarSchema.safeParse(avatarId).data ?? avatarForAgent(agentId);
}

function StudioPortrait(p: {
  color: AgentAvatar; design: StudioDesign; classes: Record<string, boolean>; gaze?: "row" | "nearby";
}) {
  let holder!: HTMLSpanElement;
  let portrait: BotAvatar | undefined;
  createEffect(() => {
    const { shape, accessory, brows, eyes, glasses, material } = p.design;
    const appearance: BotAppearance = {
      shape, material, color: avatarColors[p.color], eyeStyle: eyes,
      brows: brows !== "none", browStyle: brows, blush: false,
      headphones: accessory === "headphones" ? "studio" : "none",
      glasses,
      hat: accessory === "beret" || accessory === "sprout" || accessory === "bowtie" ? accessory : "none",
    };
    if (portrait) portrait.setConfig(appearance);
    else portrait = new BotAvatar(holder, appearance, { animated: false });
  });
  createEffect(() => {
    const gaze = p.gaze;
    if (!gaze || reduceMotion()) return;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const region = gaze === "row" ? holder.parentElement! : document.documentElement;
    const reach = gaze === "row" || p.classes.tiny ? 96 : 136;
    const follow = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && !motion.matches)
        portrait?.trackClientPoint(event.clientX, event.clientY, reach);
    };
    const leave = () => portrait?.clearPointer();
    const reset = () => portrait?.clearPointer(true);
    region.addEventListener("pointermove", follow, { passive: true });
    region.addEventListener("pointerleave", leave);
    motion.addEventListener("change", reset);
    onCleanup(() => {
      region.removeEventListener("pointermove", follow);
      region.removeEventListener("pointerleave", leave);
      motion.removeEventListener("change", reset);
      reset();
    });
  });
  onCleanup(() => portrait?.destroy());
  return <span ref={holder} class="avatar avatar-studio" classList={p.classes} aria-hidden="true"
    data-shape={p.design.shape} data-accessory={p.design.accessory} data-brows={p.design.brows} data-eyes={p.design.eyes}
    data-glasses={p.design.glasses} data-material={p.design.material} />;
}

export function Avatar(p: {
  agent?: Pick<Agent, "id" | "avatarId" | "avatarDesign">;
  avatarId?: AgentAvatar;
  design?: AgentAvatarDesign;
  size?: "tiny" | "compact" | "preview" | "thumbnail";
  silhouette?: boolean;
  gaze?: "row" | "nearby";
}) {
  const color = () => resolveAvatarColor(p.avatarId ?? p.agent?.avatarId, p.agent?.id);
  const classes = () => ({
    tiny: p.size === "tiny", "avatar-compact": p.size === "compact", "avatar-preview": p.size === "preview",
    "avatar-thumbnail": p.size === "thumbnail", "avatar-silhouette": Boolean(p.silhouette),
  });
  const design = createMemo(() => studioDesign(p.design ?? p.agent?.avatarDesign ?? defaultAvatarDesign));
  const bitmap = () => images[color()];
  const custom = () => !bitmap() || p.gaze || p.silhouette ||
    designFields.some((field) => design()[field] !== defaultAvatarDesign[field]);
  return (
    <Show when={custom()} fallback={<img class="avatar avatar-bitmap" classList={classes()} src={bitmap()} alt="" draggable={false} />}>
      <StudioPortrait color={color()} design={design()} classes={classes()} gaze={p.gaze} />
    </Show>
  );
}
