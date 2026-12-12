import { wordmarkPath } from "../wordmark";
import markSvg from "./mark.svg?raw";
import { createScene, duration } from "./scene";

// Both clients run the same local animation. Neither waits for it to start restoring data.
export function playLaunch(skipLabel: string, onEnd: () => void) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const stage = document.createElement("button");
  const canvas = document.createElement("canvas");
  let gl: WebGL2RenderingContext | null = null;
  let frame = 0;
  const listeners = new AbortController();
  const { signal } = listeners;
  const end = listeners.abort.bind(listeners, undefined);
  const timeout = window.setTimeout(end, duration + 900);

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

  if (reduced.matches || document.hidden) {
    end();
    return end;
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
  stage.addEventListener("click", end, { signal });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      event.preventDefault();
      end();
    },
    { capture: true, signal },
  );
  document.addEventListener("visibilitychange", end, { signal });
  reduced.addEventListener("change", end, { signal });
  canvas.addEventListener("webglcontextlost", end, { signal });

  frame = requestAnimationFrame(() => {
    try {
      gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
      if (!gl) return end();
      const scene = createScene(gl, canvas, mark);
      scene.resize();
      window.addEventListener("resize", scene.resize, { signal });
      const start = performance.now();
      const tick = () => {
        const elapsed = performance.now() - start;
        if (elapsed >= duration) return end();
        scene.draw(elapsed / 1000);
        frame = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      // A missing or incompatible GL driver must never block entry.
      end();
    }
  });
  return end;
}
