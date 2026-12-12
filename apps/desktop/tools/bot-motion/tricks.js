// One-off movements relative to the current task pose. u runs from 0 to 1.
const tau = 2 * Math.PI;
const wave = (u) => Math.sin(tau * u);
const arch = (u) => Math.sin(Math.PI * u);
const ease = (u) => u * u * (3 - 2 * u);
const bump = (u, center, width) => Math.exp(-(((u - center) / width) ** 2));
const turn = (u) => tau * ease(Math.max(0, Math.min(1, (u - 0.11) / 0.73)));
const trick = (name, seconds, sample) => ({ name, seconds, sample });

export const tricks = {
  wink: trick('眨单眼', 1.12, (u) => ({
    wink: bump(u, 0.43, 0.19),
    tilt: -0.19 * arch(u),
    y: 0.055 * arch(u),
  })),
  nod: trick('点点头', 1.25, (u) => {
    const nod = bump(u, 0.23, 0.1) + 0.8 * bump(u, 0.63, 0.1);
    return { pitch: 0.41 * nod - 0.08 * arch(u), y: -0.064 * nod, sy: -0.03 * nod };
  }),
  peek: trick('探头看', 1.76, (u) => ({
    x: -0.29 * arch(u),
    tilt: 0.35 * arch(u),
    yaw: -0.4 * arch(u),
    asymmetry: 0.21 * arch(u),
    pitch: -0.2 * wave(u),
  })),
  scan: trick('左顾右盼', 1.9, (u) => ({
    yaw: 0.77 * Math.tanh(2.8 * wave(u)) * arch(u),
    pitch: -0.14 * arch(u),
    tilt: -0.11 * wave(u),
  })),
  stretch: trick('伸懒腰', 1.95, (u) => ({
    sy: 0.16 * arch(u) ** 3 - 0.07 * bump(u, 0.12, 0.08),
    pitch: -0.39 * arch(u),
    tilt: 0.24 * wave(u),
    open: -0.93 * arch(u) ** 3,
  })),
  wobble: trick('抖抖毛', 1.3, (u) => ({
    tilt: 0.26 * wave(4 * u) * arch(u),
    yaw: 0.47 * wave(4 * u) * arch(u),
    sy: 0.06 * wave(5 * u) * arch(u),
  })),
  groove: trick('踩节拍', 2.3, (u) => ({
    x: 0.17 * wave(2 * u),
    tilt: 0.29 * wave(2 * u),
    y: 0.085 * wave(4 * u),
    pitch: 0.17 * wave(4 * u),
    sy: 0.05 * wave(4 * u),
  })),
  hop: trick('连跳两下', 1.55, (u) => {
    const land = bump(u, 0.065, 0.045) + bump(u, 0.51, 0.05) + bump(u, 0.91, 0.043);
    const lift = Math.max(0, 1 - ((u - 0.28) / 0.205) ** 2) + 0.72 * Math.max(0, 1 - ((u - 0.71) / 0.174) ** 2);
    return { sy: 0.085 * lift - 0.13 * land, y: 0.28 * lift - 0.108 * land, tilt: 0.18 * wave(u) };
  }),
  dodge: trick('闪身', 1.32, (u) => ({
    x: 0.32 * wave(u) * arch(u),
    yaw: 0.36 * wave(u),
    tilt: -0.25 * wave(u),
    open: -0.32 * arch(u),
  })),
  orbit: trick('画个圈', 2.2, (u) => ({
    x: 0.24 * wave(u),
    y: -0.17 * wave(u * 2),
    yaw: 0.36 * wave(u),
    tilt: -0.17 * wave(u),
    pitch: 0.23 * wave(u * 2),
  })),
  twirl: trick('旋身', 1.76, (u) => ({
    yaw: turn(u) - 0.38 * bump(u, 0.12, 0.09),
    y: 0.16 * arch(u) ** 3,
    sy: 0.09 * arch(u) ** 3,
  })),
  flip: trick('前空翻', 1.78, (u) => ({
    pitch: turn(u) - 0.32 * bump(u, 0.11, 0.1),
    y: 0.19 * arch(u) ** 2,
    sy: -0.11 * (bump(u, 0.1, 0.065) + bump(u, 0.87, 0.065)),
  })),
  roll: trick('侧翻', 1.88, (u) => ({
    tilt: -turn(u) + 0.23 * bump(u, 0.1, 0.07),
    x: -0.16 * wave(u),
    y: 0.12 * arch(u),
  })),
  puff: trick('鼓起来', 1.6, (u) => ({
    zoom: 0.115 * arch(u) ** 3 - 0.05 * bump(u, 0.1, 0.075),
    open: 0.18 * arch(u),
    pitch: -0.18 * arch(u),
  })),
  star: trick('变星星', 1.68, (u, shape) => ({
    shape: u > 0.1 && u < 0.72 ? (shape === 'star' ? 'orb' : 'star') : shape,
    tilt: 0.26 * wave(u),
    sy: -0.11 * bump(u, 0.08, 0.06),
  })),
  ears: trick('冒猫耳', 1.95, (u, shape) => ({
    shape: u > 0.08 && u < 0.74 ? (shape === 'ears' ? 'orb' : 'ears') : shape,
    yaw: 0.25 * wave(1.5 * u),
    tilt: -0.19 * wave(2 * u) * arch(u),
    y: 0.07 * arch(u),
  })),
};

export const intervals = { often: [1, 2], normal: [3, 6], rare: [8, 12] };
export const trickStates = new Set(['idle', 'listening', 'thinking', 'working']);
export const trickIds = Object.keys(tricks);

// Advance on the simulation clock so pausing the renderer freezes both the
// playing trick and the gap before the next draw.
export class TrickPlayer {
  constructor(random = Math.random) {
    this.random = random;
    this.enabled = true;
    this.interval = 'normal';
    this.select(trickIds);
    this.stop();
  }
  select(ids) {
    this.selected = trickIds.filter((id) => ids.includes(id));
    this.remaining = [];
    if (this.automatic && !this.selected.includes(this.active)) this.stop();
  }
  stop() {
    this.active = null;
    this.automatic = false;
    this.elapsed = 0;
    const [low, high] = intervals[this.interval];
    this.delay = low + (high - low) * this.random();
  }
  play(id, automatic = false) {
    if (!Object.hasOwn(tricks, id)) throw new RangeError('Unknown trick');
    this.elapsed = 0;
    this.remaining = this.remaining.filter((other) => other !== id);
    this.active = this.previous = id;
    this.automatic = automatic;
  }
  next() {
    if (!this.selected.length) return;
    if (!this.remaining.length) this.remaining = [...this.selected];
    const choices =
      this.remaining.length > 1 ? this.remaining.filter((id) => id !== this.previous) : this.remaining;
    const id = choices[Math.floor(this.random() * choices.length)];

    this.play(id, true);
  }
  step(dt, shape) {
    if (!this.active && this.enabled && this.selected.length) {
      this.delay -= dt;
      if (this.delay <= 0) this.next();
    }
    if (!this.active) return;
    const current = tricks[this.active];
    this.elapsed += dt;
    if (this.elapsed >= current.seconds) return this.stop();
    return current.sample(this.elapsed / current.seconds, shape);
  }
}
