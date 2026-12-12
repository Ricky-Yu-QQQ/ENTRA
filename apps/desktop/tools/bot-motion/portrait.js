import { makeScene } from './scene.js';
import { Motion } from './motion.js';
import { trickIds } from './tricks.js';

// One context per window, even in a long list of conversations. Copy before
// returning control to the browser, while the WebGL drawing buffer is valid.
const surface = document.createElement('canvas');
let scene;
let warmup;
let frameStart = 0;
let nextFrame;

// A first synchronous readback stalls the UI while SwiftShader compiles
// shaders. Submit a warm-up draw and let the window paint in the meantime.
async function warmSoftwareRenderer(look, pose) {
  scene.draw(look, pose, 128);
  const gl = surface.getContext('webgl2');
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!fence) return;
  gl.flush();
  try {
    while (gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED)
      await new Promise(requestAnimationFrame);
  } finally {
    gl.deleteSync(fence);
  }
}

export class Portrait {
  constructor(design, color, silhouette = false, lightEyes = false) {
    scene ??= makeScene(surface, true);
    this.software = scene.software;
    this.look = {
      color: design.tint || color,
      shape: design.shape,
      gear: design.accessory === 'headphones' ? 'night' : design.accessory === 'frost' ? 'frost' : 'none',
      glasses: design.glasses,
      material: design.material === 'plush' ? 'long' : design.material === 'short' ? 'short' : 'flat',
      brows: design.brows,
      silhouette,
      lightEyes,
    };
    // Keep the same pixels per head radius. Headphones can extend beyond
    // the layout box, including while the head tilts or changes shape.
    this.frameScale = this.look.gear === 'none' ? 1 : 1.5;
    this.motion = new Motion(this.look);
    const player = this.motion.tricks;
    player.select(design.tricks ?? trickIds);
    this.randomMoves = design.trickInterval !== 'off';
    player.interval = this.randomMoves ? design.trickInterval ?? 'normal' : 'normal';
    player.stop();
  }

  // Only desktop uses this asynchronous path. Android requests one bitmap
  // at a time. Limit first paints when a whole page of list rows appears.
  async firstPaint(draw) {
    if (this.software) {
      warmup ??= warmSoftwareRenderer(this.look, this.motion.pose);
      await warmup;
    }
    while (performance.now() - frameStart > 7) {
      nextFrame ??= new Promise((done) => requestAnimationFrame(() => {
        frameStart = performance.now();
        nextFrame = undefined;
        done();
      }));
      await nextFrame;
    }
    draw();
  }

  paint(canvas, state, seconds, preview = false, x = 0, y = 0) {
    const motion = this.motion;
    const blink = state === 'blink';
    if (blink) state = 'idle';
    if (motion.state !== state) motion.setState(state);
    // An idle portrait can be resumed after a shared run. Keep the glance
    // visible instead of resuming an independent spin in each panel.
    motion.tricks.enabled = this.randomMoves && (preview || state !== 'idle');
    motion.pointer = { x, y };
    if (seconds === null) {
      motion.time = 0;
      motion.tricks.stop();
      motion.step(0, true);
    } else {
      const duration = Math.min(seconds, 0.2);
      const steps = Math.max(1, Math.ceil(duration * 120));
      for (let i = 0; i < steps; i++) motion.step(duration / steps);
    }
    const pose = motion.pose;
    if (blink) pose.open = 0.04;
    const size = canvas.width / this.frameScale;
    const radius = this.look.material === 'long' ? 1.075 : this.look.material === 'short' ? 1.035 : 1;
    const reach = Math.max(radius, 1.01);
    const padding = (preview ? 1.41 : this.look.shape === 'orb' ? 1.09 : 1.22) * radius;
    const extent = Math.max(padding, Math.abs(pose.x) + pose.sx * reach, Math.abs(pose.y) + pose.sy * reach);
    const scale = 1.78 / extent;
    scene.draw(this.look, pose, size <= 128 ? (this.look.material === 'flat' ? 128 : 192) : scene.software ? 288 : 384);
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const offset = (canvas.width - size * scale) / 2;
    ctx.drawImage(surface, offset, offset, size * scale, size * scale);
    return { yaw: pose.yaw, trick: motion.tricks.active };
  }
}
