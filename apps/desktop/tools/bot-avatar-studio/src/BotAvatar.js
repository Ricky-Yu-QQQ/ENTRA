import { DEFAULT_CONFIG, normalizeMaterial } from './config.js';
import { FELT_DIAMETER, FeltBody } from './felt.js';
import { Spring } from './springs.js';
import { RAY_COUNT, BASE_R, CX, CY, ANGLES, SHAPE_CACHE, buildSmoothClosedPath } from './shapes.js';
import { createDefsMarkup, applyMaterial } from './materials.js';
import { renderFaceAndBlush, renderAccessories, renderHandsAndFX } from './layers.js';

let instanceSeed = 0;

export class BotAvatar {
  constructor(container, initialConfig = {}) {
    this.uid = `bot-${++instanceSeed}`;
    this.container = container;
    this.config = { ...DEFAULT_CONFIG, ...initialConfig };
    this.config.material = normalizeMaterial(this.config.material);
    this.radii = Float32Array.from(SHAPE_CACHE[this.config.shape]);
    this.radialVel = new Float32Array(RAY_COUNT);

    this.springs = {
      yaw: new Spring(0, 140, 16),
      pitch: new Spring(0, 140, 16),
      scaleX: new Spring(1, 260, 15),
      scaleY: new Spring(1, 260, 15),
      tilt: new Spring(0, 150, 14),
      bobY: new Spring(0, 120, 14),
      hatLag: new Spring(0, 95, 9),
      blink: new Spring(0, 420, 28)
    };

    this.pointer = { yaw: 0, pitch: 0, active: false };
    this.simTime = Math.random() * 5;
    this.nextBlink = this.simTime + 1.8;
    this.blinking = false;
    this.lastNow = performance.now();
    this.acc = 0;
    this.rafId = null;
    this.feltVisible = false;
    this.feltMorphing = false;

    this._mountMarkup();
    applyMaterial(this.dom, this.config, this.uid);
    this._loop = this._loop.bind(this);
    this.rafId = requestAnimationFrame(this._loop);
  }

  _mountMarkup() {
    const u = this.uid;
    this.container.innerHTML = `
      <svg class="bot-svg" viewBox="0 0 320 320" xmlns="http://www.w3.org/2000/svg">
        <defs>${createDefsMarkup(u)}</defs>
        <ellipse data-role="groundShadow" cx="160" cy="272" rx="64" ry="12" fill="rgba(0,0,0,0.12)" filter="url(#${u}-blur)"/>
        <g data-role="rigRoot">
          <g data-role="backAccessory"></g>
          <path data-role="bodyMain" d=""/>
          <foreignObject data-role="feltLayer" class="hidden" pointer-events="none"
            x="${CX - FELT_DIAMETER / 2}" y="${CY - FELT_DIAMETER / 2}"
            width="${FELT_DIAMETER}" height="${FELT_DIAMETER}">
            <canvas class="felt-canvas" aria-hidden="true"></canvas>
          </foreignObject>
          <g clip-path="url(#${u}-clip)">
            <path data-role="celShadow" d="" fill="#000" opacity="0"/>
            <path data-role="halftoneShadow" d="" fill="url(#${u}-halftone)" opacity="0"/>
            <g data-role="blushLayer"></g>
            <g data-role="faceLayer"></g>
          </g>
          <path data-role="bodyStroke" d="" fill="none" stroke="#1c1917" stroke-width="0" stroke-linejoin="round"/>
          <g data-role="frontAccessory"></g>
          <g data-role="handsProp"></g>
          <g data-role="fxLayer"></g>
        </g>
      </svg>`;

    this.svg = this.container.querySelector('svg');
    this.dom = {};
    this.svg.querySelectorAll('[data-role]').forEach(el => {
      this.dom[el.dataset.role] = el;
    });
  }

  getRadiusAt(angleRad) {
    let norm = angleRad % (Math.PI * 2);
    if (norm < 0) norm += Math.PI * 2;
    const idx = Math.floor((norm / (Math.PI * 2)) * RAY_COUNT) % RAY_COUNT;
    return this.radii[idx] * BASE_R;
  }

  setConfig(patch) {
    const shapeChanged = patch.shape && patch.shape !== this.config.shape;
    Object.assign(this.config, patch);
    this.config.material = normalizeMaterial(this.config.material);
    applyMaterial(this.dom, this.config, this.uid);
    if (shapeChanged) {
      this.feltMorphing = true;
      this.springs.scaleX.impulse(1.6);
      this.springs.scaleY.impulse(-1.5);
    }
  }

  getConfig() {
    return { ...this.config };
  }

  poke() {
    this.springs.scaleX.impulse(3.2);
    this.springs.scaleY.impulse(-3.0);
    this.springs.bobY.impulse(-95);
    this.springs.hatLag.impulse((Math.random() > 0.5 ? 1 : -1) * 85);
    this.springs.blink.target = 1;
    setTimeout(() => { this.springs.blink.target = 0; }, 140);
  }

  trackClientPoint(clientX, clientY) {
    const rect = this.svg.getBoundingClientRect();
    const nx = Math.max(-1, Math.min(1, (clientX - (rect.left + rect.width / 2)) / 260));
    const ny = Math.max(-1, Math.min(1, (clientY - (rect.top + rect.height / 2)) / 240));
    this.pointer = { yaw: nx * 0.52, pitch: ny * 0.38, active: true };
  }

  clearPointer() {
    this.pointer.active = false;
  }

  _stepPhysics(dt) {
    this.simTime += dt;
    const s = this.springs, st = this.config.state, t = this.simTime;

    if (t > this.nextBlink && !this.blinking) {
      this.blinking = true;
      s.blink.target = 1;
      setTimeout(() => { s.blink.target = 0; this.blinking = false; }, 110);
      this.nextBlink = t + 2.4 + Math.random() * 3.0;
    }

    let syaw = 0, spitch = 0, bob = Math.sin(t * 2.4) * 4, tilt = 0, sx = 1, sy = 1;
    if (st === 'thinking') { syaw = 0.24 + Math.sin(t * 1.2) * 0.08; spitch = -0.22; tilt = 7; }
    else if (st === 'coding') { syaw = Math.sin(t * 6.5) * 0.14; spitch = 0.18; bob = Math.sin(t * 8) * 1.8; }
    else if (st === 'vibe') { const b = Math.sin(t * 7.5); bob = Math.abs(b) * -9; tilt = b * 8; sx = 1 + Math.abs(b) * 0.045; sy = 1 - Math.abs(b) * 0.04; }
    else if (st === 'happy') { const h = Math.abs(Math.sin(t * 6)); bob = -h * 12; sx = 1 - h * 0.04; sy = 1 + h * 0.05; }
    else if (st === 'sleepy') { spitch = 0.22; bob = Math.sin(t * 1.3) * 3 + 4; sx = 1.03; sy = 0.96; }

    s.yaw.target = this.pointer.active ? (this.pointer.yaw * 0.75 + syaw * 0.25) : syaw;
    s.pitch.target = this.pointer.active ? (this.pointer.pitch * 0.75 + spitch * 0.25) : spitch;
    s.bobY.target = bob;
    s.tilt.target = tilt + s.yaw.value * 9;
    s.scaleX.target = sx;
    s.scaleY.target = sy;
    s.hatLag.target = -s.yaw.vel * 2.8 - s.tilt.value * 0.45;

    Object.values(s).forEach(sp => sp.step(dt));

    const goalArr = SHAPE_CACHE[this.config.shape];
    for (let i = 0; i < RAY_COUNT; i++) {
      const goal = goalArr[i] + 0.008 * Math.sin(ANGLES[i] * 3 + t * 2.5);
      const f = -210 * (this.radii[i] - goal) - 17 * this.radialVel[i];
      this.radialVel[i] += f * dt;
      this.radii[i] += this.radialVel[i] * dt;
    }
  }

  _render() {
    const pts = new Array(RAY_COUNT);
    for (let i = 0; i < RAY_COUNT; i++) {
      const r = this.radii[i] * BASE_R;
      const x = CX + Math.cos(ANGLES[i]) * r, y = CY + Math.sin(ANGLES[i]) * r;
      pts[i] = { x, y };
    }
    const d = buildSmoothClosedPath(pts);
    const { dom, springs: s } = this;
    dom.bodyMain.setAttribute('d', d);
    dom.clipBody.setAttribute('d', d);
    dom.bodyStroke.setAttribute('d', d);
    this._renderFelt();

    if (this.config.material === 'toon') {
      const sPts = pts.map(({ x, y }) => ({ x: x - 16, y: y - 18 }));
      const crescent = `M 0 0 H 320 V 320 H 0 Z ${buildSmoothClosedPath(sPts)}`;
      dom.celShadow.setAttribute('d', crescent);
      dom.celShadow.setAttribute('fill-rule', 'evenodd');
      dom.halftoneShadow.setAttribute('d', crescent);
      dom.halftoneShadow.setAttribute('fill-rule', 'evenodd');
    }

    dom.rigRoot.setAttribute('transform', `translate(0, ${s.bobY.value.toFixed(2)}) translate(${CX}, ${CY}) rotate(${s.tilt.value.toFixed(2)}) scale(${s.scaleX.value.toFixed(3)}, ${s.scaleY.value.toFixed(3)}) translate(${-CX}, ${-CY})`);
    renderFaceAndBlush(dom, this.config, s.yaw.value, s.pitch.value, s.blink.value, this.simTime, this.uid);
    renderAccessories(dom, this.config, a => this.getRadiusAt(a), s.yaw.value, s.pitch.value, s.hatLag.value, this.simTime, this.uid);
    renderHandsAndFX(dom, this.config, s.yaw.value, this.simTime);
  }

  _renderFelt() {
    let visible = false;
    if (this.config.material === 'plush') {
      this.felt ??= new FeltBody(this.dom.feltLayer.firstElementChild);
      const target = SHAPE_CACHE[this.config.shape];
      if (this.feltMorphing) {
        this.feltMorphing = this.radii.some((radius, i) => Math.abs(radius - target[i]) > 0.012);
      }
      visible = this.felt.render(this.config.color, this.feltMorphing ? this.radii : target, this.feltMorphing);
    }

    if (visible !== this.feltVisible) {
      this.dom.feltLayer.classList.toggle('hidden', !visible);
      this.dom.bodyMain.classList.toggle('hidden', visible);
      this.feltVisible = visible;
    }
  }

  _loop(now) {
    this.acc += Math.min(0.05, (now - this.lastNow) / 1000);
    this.lastNow = now;
    const FIXED = 1 / 120;
    while (this.acc >= FIXED) {
      this._stepPhysics(FIXED);
      this.acc -= FIXED;
    }
    this._render();
    this.rafId = requestAnimationFrame(this._loop);
  }

  destroy() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.container.innerHTML = '';
  }
}
