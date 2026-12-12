import { Spring } from '../bot-avatar-studio/src/springs.js';
import { TrickPlayer, trickStates } from './tricks.js';
import { shapes, profiles, outline, lensCenter } from './outlines.js';

export const states = {
  idle: '待机',
  listening: '聆听',
  thinking: '思考',
  working: '执行',
  waiting: '待确认',
  success: '完成',
  error: '出错',
  sleep: '休眠',
  spin: '转圈',
  morph: '变形',
};
const tau = Math.PI * 2;
const { sin, cos, exp, max, min } = Math;
const clamp = (x) => max(0, min(1, x));
const smooth = (x) => clamp(x) ** 2 * (3 - 2 * clamp(x));
const pulse = (x, width) => exp(-((x / width) ** 2));

// Only the target pose changes on an event. Keep velocity so an interruption
// (including a retry while shaking or spinning) carries into the next pose.
export class Motion {
  constructor(look) {
    this.look = look;
    this.tricks = new TrickPlayer();
    this.demo = false;
    this.state = 'idle';
    this.pointer = { x: 0, y: 0 };
    this.drag = 0;
    this.held = false;
    this.time = 0;
    this.pokeTime = 10;
    this.springs = {};
    this.pivot = 0;
    this.pose = this.step(0, true);
  }
  setState(state) {
    if (!Object.hasOwn(states, state)) throw new RangeError('Unknown state');
    this.pivot = tau * Math.round(this.pose.yaw / tau);
    this.tricks.stop();
    this.time = 0;
    this.state = state;
    this.drag = 0;
    this.held = false;
  }
  poke() {
    this.pokeTime = 0;
    this.springs.sy.impulse(-3.4);
    this.springs.y.impulse(1.8);
    this.springs.lag.impulse(1.3);
  }
  release() {
    this.held = false;
    this.pivot += tau * Math.round(this.drag / tau);
    this.drag = 0;
  }
  step(dt, snap = false) {
    this.time += dt;
    this.pokeTime += dt;
    const t = this.time;
    const look = this.look;
    const state = this.state;
    const spring = (key, target, k = 180, d = 20) => {
      const s = (this.springs[key] ??= new Spring(target, k, d));
      // A completed or interrupted flip takes the nearest route back to rest.
      if (key === 'yaw' || key === 'pitch' || key === 'tilt')
        s.value -= tau * Math.round((s.value - target) / tau);
      s.target = target;
      if (snap) {
        s.value = target;
        s.vel = 0;
      } else s.step(dt);
      return s.value;
    };
    let yaw = 0.12 + 0.065 * sin(t * 1.32),
      pitch = -0.04 + 0.025 * sin(t * 1.8),
      tilt = -0.042 * cos(t * 1.54);
    let x = 0,
      y = 0.028 * sin(t * 2.55),
      sy = 1 + 0.009 * cos(t * 2.55),
      open = 1;
    let expression = 'oval',
      asymmetry = 0,
      slant = 0,
      shape = look.shape;
    const beat = sin(t * 6);
    switch (state) {
      case 'idle': {
        // Turn the whole rig so the frames and pupils stay aligned. Let
        // nearby pointer input take over without doubling the rotation.
        const rest = 1 - smooth(Math.hypot(this.pointer.x, this.pointer.y) * 1.8);
        const free = look.glasses === 'none' && look.gear === 'none';
        const angle = rest * (free && look.shape === 'orb' ? 1 : look.glasses === 'none' ? 0.68 : 0.56);
        yaw = angle * (0.45 + 0.025 * sin(t * 1.32));
        pitch = angle * (-0.20 + 0.019 * sin(t * 1.8));
        tilt = angle * (0.50 + 0.015 * sin(t * 1.54));
        break;
      }
      case 'listening':
        yaw = -0.24 + 0.045 * beat;
        tilt = 0.205 + 0.024 * beat;
        pitch = -0.09 + 0.05 * cos(t * 5);
        open = 1.04;
        asymmetry = 0.105;
        break;
      case 'thinking':
        yaw = 0.26 * Math.tanh(3 * cos(t * 1.8));
        tilt = -0.52 * yaw;
        pitch = -0.26;
        asymmetry = -0.17;
        open = 0.82;
        break;
      case 'working':
        pitch = 0.19 + 0.052 * sin(t * 10);
        yaw = 0.29 * (2 * ((t * 1.21) % 1) - 1);
        sy = 1 + 0.034 * sin(t * 10);
        x = 0.026 * sin(t * 10);
        slant = 0.12;
        open = 0.69;
        break;
      case 'waiting':
        yaw = -0.11;
        tilt = -0.195 + 0.064 * cos(t * 3);
        pitch = -0.076;
        asymmetry = 0.25;
        open = 0.9;
        y = 0.035 * sin(t * 3.6);
        break;
      case 'success': {
        const phase = t % 2.45;
        const lift = max(0, 1 - ((phase - 0.54) / 0.36) ** 2);
        const squash = pulse(phase - 0.13, 0.09) + pulse(phase - 0.93, 0.088);
        y = 0.295 * lift - 0.13 * squash + 0.042 * pulse(phase - 1.12, 0.12);
        sy = 1 - 0.155 * squash + 0.081 * pulse(phase - 0.31, 0.105);
        tilt = 0.145 * sin(phase * 7) * exp(-phase * 0.88);
        expression = 'smile';
        break;
      }
      case 'error': {
        const shake = sin(t * 24) * exp(-4.2 * t);
        x = 0.26 * shake;
        yaw = 0.47 * shake;
        tilt = 0.18 * shake - 0.08;
        sy = 1 - 0.058 * pulse(t - 0.12, 0.095);
        y = -0.052 * pulse(t - 0.12, 0.095) + 0.014 * sin(t * 2);
        pitch = 0.075;
        expression = 'cross';
        break;
      }
      case 'sleep':
        expression = 'sleep';
        yaw = -0.07;
        pitch = 0.18 + 0.055 * sin(t * 1.6);
        tilt = 0.13 + 0.024 * cos(t * 1.6);
        sy = 1 + 0.008 * sin(t * 1.6) - 0.03 * pulse(t - 0.26, 0.14);
        y = -0.062 + 0.034 * sin(t * 1.6);
        break;
      case 'spin': {
        const phase = t % 2.6;
        yaw = tau * (Math.floor(t / 2.6) + smooth((phase - 0.27) / 1.16)) - 0.46 * pulse(phase - 0.26, 0.2);
        tilt = -0.19 * sin(phase * 5) * pulse(phase - 0.86, 0.71);
        sy =
          1 -
          0.146 * pulse(phase - 0.25, 0.118) +
          0.15 * pulse(phase - 0.75, 0.28) -
          0.118 * pulse(phase - 1.48, 0.12);
        y = 0.172 * pulse(phase - 0.87, 0.43) - 0.108 * pulse(phase - 1.48, 0.17);
        break;
      }
      case 'morph': {
        const i = Math.floor(t / 0.88);
        shape = shapes[(shapes.indexOf(look.shape) + 1 + i) % shapes.length];
        sy = 1 - 0.105 * pulse(t % 0.88, 0.114);
        tilt = 0.134 * cos((t * Math.PI) / 0.88);
        yaw = 0.13 * sin(t * 3.57);
        break;
      }
    }
    let zoom = 1,
      wink = 0;
    const move = !this.held && !this.demo && trickStates.has(state) && this.tricks.step(dt, look.shape);
    if (move) {
      x += move.x ?? 0;
      y += (move.y ?? 0) * (look.shape === 'star' ? 0.77 : 1);
      sy += move.sy ?? 0;
      zoom += move.zoom ?? 0;
      yaw += move.yaw ?? 0;
      pitch += move.pitch ?? 0;
      tilt += move.tilt ?? 0;
      open += move.open ?? 0;
      asymmetry += move.asymmetry ?? 0;
      shape = move.shape ?? shape;
      wink = move.wink ?? 0;
    }
    const gaze = state === 'sleep' ? 0 : state === 'idle' ? 1 : 0.3;
    yaw += this.pivot + this.drag + this.pointer.x * 0.43 * gaze;
    pitch += this.pointer.y * 0.27 * gaze;
    const blink = max(
      pulse((t % 4.63) - 2.32, 0.064),
      pulse((t % 7.31) - 5.74, 0.064),
      pulse(this.pokeTime - 0.065, 0.07),
    );
    const weights = profiles.slice(1).map((name) => spring(name, Number(name === shape), 168, 16));
    const profile = (angle) =>
      weights.reduce((sum, w, i) => {
        const ring = outline(profiles[i + 1]);
        return sum + w * (ring[angle * ring.length] - 1);
      }, 1);
    const h = spring('sy', sy, 290, 17);
    const size = spring('zoom', zoom);
    const turn = spring('yaw', yaw, 245, 24);
    const withLens = look.glasses !== 'none';
    // Capsule tips need slightly more space inside the lower, square frames.
    const eye = !withLens ? 0.12 : look.glasses === 'tea' ? 0.08 : 0.09;
    this.pose = {
      yaw: turn,
      pitch: spring('pitch', pitch),
      tilt: spring('tilt', tilt),
      x: spring('x', x, 420, 20),
      y: spring('y', y, 330, 21),
      sy: h * size,
      sx: h ** -0.78 * size,
      wink,
      eyeX: withLens ? lensCenter : 0.285,
      eye: spring('eye', eye, 290, 24),
      expression,
      weights,
      slant: spring('slant', slant),
      asymmetry: spring('asymmetry', asymmetry),
      open: spring('open', max(0.06, open), 320, 24) * (1 - 0.97 * blink),
      span: profile(0),
      height: profile(0.75) + 0.075 * weights[0],
      faceZ: 1.035 - { long: 0, short: 0.034, flat: 0.071 }[look.material],
      lag: spring(
        'lag',
        max(-0.12, min(0.12, -0.038 * this.springs.tilt.vel - 0.01 * this.springs.yaw.vel)),
        130,
        11,
      ),
    };
    return this.pose;
  }
}
