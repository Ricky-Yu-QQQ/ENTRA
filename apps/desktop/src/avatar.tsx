import { createContext, createEffect, createMemo, createSignal, onCleanup, onMount, useContext } from "solid-js";
import { AgentAvatarSchema, type Agent, type AgentAvatar, type AgentAvatarDesign } from "@entra/contracts";
import navigation from "@entra/contracts/workbench.json" with { type: "json" };
import { BotAvatar, type BotAppearance } from "../tools/bot-avatar-studio/src/BotAvatar.js";
import type { AvatarState, Portrait } from "../tools/bot-motion/portrait.js";
import { reduceMotion, theme } from "./preferences";
export const avatarColors: Record<AgentAvatar, string> = navigation.avatarColors;
export const AvatarConnectivity = createContext<(id: string) => boolean>(() => true);
export const agentAvatars = Object.keys(avatarColors) as AgentAvatar[];
const fallbackAvatars = ["iris", "lilac", "ocean", "jade", "ochre", "lagoon"] as const;
export const defaultAvatarDesign = {
  shape: "orb", accessory: "none", brows: "none", eyes: "glance", glasses: "none", material: "plush",
} as const;

export function studioDesign(design: AgentAvatarDesign) {
  const { shape, accessory, brows, glasses, material } = design;
  return {
    shape: shape === "round" ? "orb" : shape === "square" ? "squircle" : shape,
    accessory: accessory === "headphones" || accessory === "frost" ? accessory : "none",
    brows,
    eyes: defaultAvatarDesign.eyes,
    glasses: glasses ?? (accessory === "glasses" ? "round" : accessory === "shades" ? "shades" : "none"),
    material: material === "short" || material === "plush" ? material : "flat",
    tint: design.tint ?? undefined,
    tricks: design.tricks ?? undefined,
    trickInterval: design.trickInterval ?? undefined,
  } as const;
}

export type StudioDesign = ReturnType<typeof studioDesign>;
function avatarForAgent(id = ""): AgentAvatar {
  const key = id.toLowerCase();
  if (/writer/u.test(key)) return "ochre";
  if (/scout/u.test(key)) return "lagoon";
  if (/ops|server|grok/u.test(key)) return "jade";
  if (/build|codex/u.test(key)) return "ocean";
  if (/research|antigravity|acp/u.test(key)) return "lilac";
  if (!key) return "white";
  if (/laoda|entra|claude/u.test(key)) return "iris";
  let tone = 0;
  for (let i = 0; i < key.length; i++) tone = (tone * 31 + key.charCodeAt(i)) % fallbackAvatars.length;
  return fallbackAvatars[tone];
}

export function resolveAvatarColor(avatarId?: Agent["avatarId"], agentId?: string): AgentAvatar {
  return AgentAvatarSchema.safeParse(avatarId).data ?? avatarForAgent(agentId);
}

export function botColor(agent?: Pick<Agent, "avatarId" | "id">) {
  return agent ? avatarColors[resolveAvatarColor(agent.avatarId, agent.id)] : undefined;
}

export function avatarSwatch(color: AgentAvatar) {
  return color === "white" ? "var(--avatar-mono)" : avatarColors[color];
}

const stills = new Map<string, HTMLCanvasElement>();
let renderer: Promise<typeof import("../tools/bot-motion/portrait.js")> | undefined;

function sizePortrait(canvas: HTMLCanvasElement, size: number, scale: number) {
  const width = size * scale;
  if (canvas.width !== width || canvas.height !== width) canvas.width = canvas.height = width;
  canvas.style.transform = scale === 1 ? "" : `scale(${scale})`;
}

// One pose per active assistant and state. Resizing or opening the details
// pane must not draw a new trick or restart an in-progress reaction.
const activePortraits = new Map<string, {
  image: HTMLCanvasElement; viewers: Set<HTMLCanvasElement>; frame: number;
}>();

function followPortrait(key: string, state: AvatarState, canvas: HTMLCanvasElement, model: Portrait, preview: boolean) {
  const existing = activePortraits.get(key);
  const shared = existing ?? { image: document.createElement("canvas"), viewers: new Set<HTMLCanvasElement>(), frame: 0 };
  const copy = (target: HTMLCanvasElement) => {
    const context = target.getContext("2d")!;
    context.clearRect(0, 0, target.width, target.height);
    context.drawImage(shared.image, 0, 0, target.width, target.height);
    if (!target.dataset.ready) target.dataset.ready = "true";
    if (target.dataset.trick !== shared.image.dataset.trick) target.dataset.trick = shared.image.dataset.trick;
  };
  shared.viewers.add(canvas);
  if (existing) copy(canvas);
  else {
    const period = 1000 / (model.software ? 12 : preview ? 30 : 24);
    shared.image.width = shared.image.height = preview ? canvas.width : 128 * model.frameScale;
    let last = 0;
    let next = 0;
    const draw = (now: number) => {
      if (now >= next) {
        const start = performance.now();
        const pose = model.paint(shared.image, state, last ? (now - last) / 1000 : 0, preview);
        shared.image.dataset.trick = pose.trick ?? "";
        shared.viewers.forEach(copy);
        last = now;
        next = now + period - 1;
        // On CPU-only machines a preview can take longer than its frame
        // budget. Leave time for input before scheduling another readback.
        if (model.software) {
          const end = performance.now();
          next = Math.max(next, end + (end - start));
        }
      }
      shared.frame = requestAnimationFrame(draw);
    };
    draw(performance.now());
    activePortraits.set(key, shared);
  }
  return () => {
    shared.viewers.delete(canvas);
    if (!shared.viewers.size) {
      cancelAnimationFrame(shared.frame);
      activePortraits.delete(key);
    }
  };
}

function StudioPortrait(p: {
  color: AgentAvatar; design: StudioDesign; classes: Record<string, boolean>; gaze?: "row" | "nearby";
  agentId?: string;
  state?: AvatarState;
}) {
  let holder!: HTMLSpanElement;
  let canvas!: HTMLCanvasElement;
  const [visible, setVisible] = createSignal(false);
  const [hover, setHover] = createSignal(false);
  const [blink, setBlink] = createSignal(false);
  const [reduced, setReduced] = createSignal(false);
  const [fallback, setFallback] = createSignal(false);
  const state = createMemo(() => p.state ?? "idle");
  const preview = () => p.classes["avatar-preview"];
  const [dark, setDark] = createSignal(matchMedia("(prefers-color-scheme: dark)").matches);
  const lightEyes = () => theme() === "light" || (theme() === "system" && !dark());
  const color = () => p.color === "white" && lightEyes() ? "#111112" : avatarColors[p.color];
  const pixels = () => {
    if (preview()) return 320;
    if (p.classes["avatar-thumbnail"] && !p.classes["avatar-silhouette"]) return 256;
    return p.classes.tiny ? 64 : 128;
  };
  const pointer = { x: 0, y: 0 };
  let wakeGaze: (() => void) | undefined;

  onMount(() => {
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setDark(scheme.matches);
    scheme.addEventListener("change", sync);
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(motion.matches);
    update();
    motion.addEventListener("change", update);
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(holder);
    onCleanup(() => {
      observer.disconnect();
      scheme.removeEventListener("change", sync);
      motion.removeEventListener("change", update);
    });
  });

  createEffect(() => {
    const gaze = p.gaze;
    if (!visible() || !gaze || reduceMotion() || reduced()) return;
    const region = gaze === "row" ? holder.parentElement! : document.documentElement;
    const reach = p.classes.tiny ? 96 : 136;
    const follow = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const rect = holder.getBoundingClientRect();
      const dx = event.clientX - rect.left - rect.width / 2;
      const dy = event.clientY - rect.top - rect.height / 2;
      const factor = Math.max(gaze === "row" ? 0.55 : 0, 1 - Math.hypot(dx, dy) / (gaze === "row" ? 96 : reach));
      pointer.x = Math.tanh(dx / 18) * factor;
      pointer.y = Math.tanh(dy / 24) * factor;
      setHover(factor > 0);
      if (factor > 0) wakeGaze?.();
    };
    const leave = () => {
      pointer.x = pointer.y = 0;
      setHover(false);
    };
    region.addEventListener("pointermove", follow, { passive: true });
    region.addEventListener("pointerleave", leave);
    onCleanup(() => {
      region.removeEventListener("pointermove", follow);
      region.removeEventListener("pointerleave", leave);
      leave();
    });
  });

  // Two reusable stills are enough for the occasional blink in the header
  // and profile. A long, idle sidebar never schedules an animation loop.
  createEffect(() => {
    if (!visible() || fallback() || p.gaze !== "nearby" || state() !== "idle" ||
      reduceMotion() || reduced() || hover() || p.design.glasses === "shades") return;
    let reopen = 0;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setBlink(true);
      reopen = window.setTimeout(() => setBlink(false), 135);
    }, 4630);
    onCleanup(() => {
      clearInterval(timer);
      clearTimeout(reopen);
      setBlink(false);
    });
  });

  const config = createMemo(() => JSON.stringify([p.design, color(), lightEyes(), p.classes["avatar-silhouette"], pixels()]));
  let portrait: Portrait | undefined;
  let previous = "";
  createEffect(() => {
    if (!visible() || fallback()) return;
    const key = config();
    const current = state();
    const large = preview();
    const tracking = !large && current === "idle" && hover();
    const animate = !p.classes["avatar-offline"] && !reduceMotion() && !reduced() && (large || tracking || (current !== "idle" && current !== "sleep"));
    const poseState = !animate && current === "idle" && blink() ? "blink" : current;
    const cacheKey = key + poseState;
    const size = pixels();
    const restoreStill = () => {
      const still = !animate && stills.get(cacheKey);
      if (!still) return false;
      sizePortrait(canvas, size, still.width / size);
      // A moved or rotated head can extend past the cached silhouette.
      const context = canvas.getContext("2d")!;
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(still, 0, 0);
      portrait = undefined;
      canvas.dataset.yaw = still.dataset.yaw;
      canvas.dataset.trick = "";
      canvas.dataset.ready = "true";
      return true;
    };
    if (restoreStill()) return;
    delete canvas.dataset.ready;
    let disposed = false;
    let frame = 0;
    // The create dialog can show the same animated preview twice.
    const group = animate && large ? "preview:" + key
      : animate && p.agentId && current !== "idle" && current !== "sleep"
        ? JSON.stringify([p.agentId, p.design, color(), lightEyes(), current]) : undefined;
    let unfollow: (() => void) | undefined;
    onCleanup(() => {
      disposed = true;
      cancelAnimationFrame(frame);
      wakeGaze = undefined;
      unfollow?.();
    });
    (renderer ??= import("../tools/bot-motion/portrait.js")).then(async ({ Portrait }) => {
      if (disposed) return;
      if (group) {
        const model = new Portrait(p.design, color(), false, lightEyes());
        await model.firstPaint(() => {
          if (disposed) return;
          sizePortrait(canvas, size, model.frameScale);
          unfollow = followPortrait(group, current, canvas, model, large);
        });
        return;
      }
      if (!portrait || key !== previous) {
        portrait = new Portrait(p.design, color(), p.classes["avatar-silhouette"], lightEyes());
        previous = key;
      }
      const model = portrait;
      const period = 1000 / (model.software ? 12 : 24);
      let last = 0;
      let lastMove = performance.now();
      function draw(now: number) {
        if (disposed) return;
        frame = 0;
        if (!last || now - last >= period - 1) {
          const dt = last ? (now - last) / 1000 : 0;
          const pose = model.paint(canvas, poseState, animate ? dt : null, large, pointer.x, pointer.y);
          if (!canvas.dataset.ready) canvas.dataset.ready = "true";
          if (p.gaze === "row" || !animate) canvas.dataset.yaw = pose.yaw.toFixed(3);
          if (canvas.dataset.trick !== (pose.trick ?? "")) canvas.dataset.trick = pose.trick ?? "";
          last = now;
        }
        if (animate && (!tracking || now - lastMove < 420)) frame = requestAnimationFrame(draw);
      }
      // Another visible row may have finished the same portrait while this
      // one waited for the next frame.
      await model.firstPaint(() => {
        if (disposed || restoreStill()) return;
        sizePortrait(canvas, size, model.frameScale);
        lastMove = performance.now();
        draw(lastMove);
      });
      if (disposed) return;
      if (tracking && animate) wakeGaze = () => {
        lastMove = performance.now();
        if (!frame) frame = requestAnimationFrame(draw);
      };
      if (!animate && !stills.has(cacheKey)) {
        const copy = document.createElement("canvas");
        copy.width = copy.height = canvas.width;
        copy.dataset.yaw = canvas.dataset.yaw;
        copy.getContext("2d")!.drawImage(canvas, 0, 0);
        if (stills.size >= 64) stills.delete(stills.keys().next().value!);
        stills.set(cacheKey, copy);
      }
    }).catch(() => setFallback(true));
  });

  createEffect(() => {
    if (!fallback()) return;
    const { shape, accessory, brows, eyes, glasses, material, tint } = p.design;
    const appearance: BotAppearance = {
      state: state() === "success" ? "happy" : state() === "sleep" ? "sleepy" : "idle",
      shape, material: material === "flat" ? "flat" : "plush",
      color: tint || color(), eyeStyle: eyes, eyeColor: "var(--avatar-ink)",
      brows: brows !== "none", browStyle: brows, blush: false,
      headphones: accessory === "frost" ? "frost" : accessory === "headphones" ? "studio" : "none",
      glasses,
      hat: "none",
    };
    const svg = new BotAvatar(holder, appearance, { animated: false });
    const viewBox = preview() ? "44 31 232 232" : shape === "orb" ? "77 75 166 166" : "63 61 194 194";
    holder.querySelector("svg")?.setAttribute("viewBox", viewBox);
    onCleanup(() => svg.destroy());
  });

  return <span ref={holder} class="avatar avatar-studio" classList={p.classes} aria-hidden="true"
    data-shape={p.design.shape} data-tone={p.color} data-accessory={p.design.accessory} data-brows={p.design.brows} data-eyes={p.design.eyes}
    data-state={state()} data-glasses={p.design.glasses} data-material={p.design.material}>
    <canvas ref={canvas} hidden={fallback()} />
  </span>;
}

export function Avatar(p: {
  agent?: Pick<Agent, "id" | "avatarId" | "avatarDesign">;
  avatarId?: AgentAvatar;
  design?: AgentAvatarDesign;
  size?: "tiny" | "compact" | "preview" | "thumbnail";
  silhouette?: boolean;
  state?: AvatarState;
  gaze?: "row" | "nearby";
}) {
  const color = () => resolveAvatarColor(p.avatarId ?? p.agent?.avatarId, p.agent?.id);
  const connected = useContext(AvatarConnectivity);
  const offline = createMemo(() => !!p.agent && !connected(p.agent.id));
  const classes = () => ({
    "avatar-offline": offline(),
    tiny: p.size === "tiny", "avatar-compact": p.size === "compact", "avatar-preview": p.size === "preview",
    "avatar-thumbnail": p.size === "thumbnail", "avatar-silhouette": Boolean(p.silhouette),
  });
  const design = createMemo(() => {
    const original = studioDesign(p.design ?? p.agent?.avatarDesign ?? defaultAvatarDesign);
    return offline() ? { ...original, tint: "#949494" } : original;
  });
  return <StudioPortrait color={color()} design={design()} classes={classes()} agentId={p.agent?.id}
    gaze={offline() ? undefined : p.gaze} state={offline() ? "sleep" : p.state} />;
}
