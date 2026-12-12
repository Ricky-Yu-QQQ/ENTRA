import { makeScene } from './scene.js';
import { Motion } from './motion.js';
import { trickIds } from './tricks.js';

// One context per window, even in a long list of conversations. Copy before
// returning control to the browser, while the WebGL drawing buffer is valid.
const surface = document.createElement('canvas');
let scene;

export class Portrait {
  constructor(design, color, silhouette = false) {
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
    };
    this.motion = new Motion(this.look);
    const player = this.motion.tricks;
    player.select(design.tricks ?? trickIds);
    this.randomMoves = design.trickInterval !== 'off';
    player.interval = this.randomMoves ? design.trickInterval ?? 'normal' : 'normal';
    player.stop();
  }

  paint(canvas, state, seconds, preview = false, x = 0, y = 0) {
    const motion = this.motion;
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
    const size = canvas.width;
    const radius = this.look.material === 'long' ? 1.075 : this.look.material === 'short' ? 1.035 : 1;
    const reach = this.look.gear === 'night' || this.look.gear === 'frost' ? 1.35 : 1.01;
    const padding = Math.max(reach, (preview ? 1.41 : this.look.shape === 'orb' ? 1.09 : 1.22) * radius);
    const extent = Math.max(padding, Math.abs(pose.x) + pose.sx * Math.max(radius, reach),
      Math.abs(pose.y) + pose.sy * Math.max(radius, reach));
    const scale = 1.78 / extent;
    scene.draw(this.look, pose, size <= 128 ? 128 : scene.software ? 288 : 384);
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, size, size);
    const offset = size * (1 - scale) / 2;
    ctx.drawImage(surface, offset, offset, size * scale, size * scale);
    return { yaw: pose.yaw, trick: motion.tricks.active };
  }
}
