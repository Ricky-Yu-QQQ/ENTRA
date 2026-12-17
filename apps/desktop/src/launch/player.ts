import { wordmarkPath } from "../wordmark";
import markSvg from "./mark.svg?raw";
import { createScene, duration } from "./scene";

// Both clients run the same local animation. Neither waits for it to start restoring data.
export function playLaunch(skipLabel: string, onEnd: () => void, options?: { still: boolean; loadingLabel: string }) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const stage = document.createElement("button");
  const canvas = document.createElement("canvas");
  let gl: WebGL2RenderingContext | null = null;
  let frame = 0;
  const listeners = new AbortController();
  const { signal } = listeners;
  const end = listeners.abort.bind(listeners, undefined);
  let ready = !options;
  let settled = false;
  let scene: ReturnType<typeof createScene> | undefined;
  const timeout = window.setTimeout(finish, duration + 900);
  function finish() {
    if (settled || signal.aborted) return;
    settled = true;
    clearTimeout(timeout);
    cancelAnimationFrame(frame);
    if (ready || !scene) return end();
    scene.draw(duration / 1000);
    stage.disabled = true;
    stage.dataset.settled = "true";
    stage.setAttribute("aria-label", options!.loadingLabel);
  }
  const controller = Object.assign(end, {
    ready() {
      ready = true;
      if (settled || options?.still || reduced.matches) end();
    },
  });

  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
      stage.remove();
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      onEnd();
    },
    { once: true },
  );

  if ((!options && reduced.matches) || document.hidden) {
    end();
    return controller;
  }
  stage.type = "button";
  stage.className = "entra-launch";
  stage.setAttribute("aria-label", skipLabel);
  // Static, bundled SVG. Share the letter outlines with the workspace header.
  stage.innerHTML = markSvg;
  const mark = stage.querySelector("svg")!;
  mark.querySelector("path")!.setAttribute("d", wordmarkPath);
  stage.prepend(canvas);
  document.body.append(stage);
  stage.addEventListener("click", finish, { signal });
  document.addEventListener(
    "keydown",
    (event) => {
      if (settled || event.key !== "Escape") return;
      event.stopImmediatePropagation();
      event.preventDefault();
      finish();
    },
    { capture: true, signal },
  );
  document.addEventListener("visibilitychange", end, { signal });
  reduced.addEventListener("change", finish, { signal });
  canvas.addEventListener("webglcontextlost", end, { signal });

  frame = requestAnimationFrame(() => {
    try {
      gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
      if (!gl) return end();
      const renderer = scene = createScene(gl, canvas, mark);
      renderer.resize();
      window.addEventListener("resize", () => {
        renderer.resize();
        if (settled) renderer.draw(duration / 1000);
      }, { signal });
      if (options?.still || reduced.matches) return finish();
      const start = performance.now();
      const tick = () => {
        const elapsed = performance.now() - start;
        if (elapsed >= duration) return finish();
        renderer.draw(elapsed / 1000);
        frame = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      // A missing or incompatible GL driver must never block entry.
      end();
    }
  });
  return controller;
}
