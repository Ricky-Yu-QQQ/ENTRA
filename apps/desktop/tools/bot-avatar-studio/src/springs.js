export class Spring {
  constructor(value = 0, stiffness = 180, damping = 18) {
    this.value = value;
    this.target = value;
    this.vel = 0;
    this.stiffness = stiffness;
    this.damping = damping;
  }
  step(dt) {
    const force = -this.stiffness * (this.value - this.target) - this.damping * this.vel;
    this.vel += force * dt;
    this.value += this.vel * dt;
  }
  impulse(v) {
    this.vel += v;
  }
}
