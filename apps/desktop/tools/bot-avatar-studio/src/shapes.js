export const RAY_COUNT = 192;
export const BASE_R = 82;
export const CX = 160;
export const CY = 158;
export const ANGLES = Float32Array.from({ length: RAY_COUNT }, (_, i) => (i / RAY_COUNT) * Math.PI * 2);

// Front outline from mint-cat-solid.html, in the original 128-unit coordinates.
const catCurves = [
  [19, 59, 23, 54, 27, 49],
  [28, 39, 30, 26, 36, 24],
  [43, 21, 51, 28, 55, 35],
  [61, 34, 67, 34, 73, 35],
  [80, 27, 87, 21, 93, 24],
  [99, 27, 101, 40, 102, 49],
  [108, 57, 113, 68, 113, 78],
  [113, 93, 102, 103, 83, 104],
  [83, 104, 45, 104, 45, 104],
  [26, 103, 15, 94, 15, 79],
  [15, 74, 16, 69, 17, 66],
];

function sampleCatRadii() {
  const outline = [];
  let x = 17, y = 66;
  for (const [ax, ay, bx, by, endX, endY] of catCurves) {
    for (let step = 0; step < 16; step++) {
      const t = step / 16, u = 1 - t;
      const curveX = u ** 3 * x + 3 * u ** 2 * t * ax + 3 * u * t ** 2 * bx + t ** 3 * endX;
      const curveY = u ** 3 * y + 3 * u ** 2 * t * ay + 3 * u * t ** 2 * by + t ** 3 * endY;
      outline.push([(curveX - 64) / 49, (curveY - 64) / 49]);
    }
    x = endX;
    y = endY;
  }

  // Use the same radial outline for the SVG body, wool texture, and accessory anchors.
  return Float32Array.from(ANGLES, (angle) => {
    const dx = Math.cos(angle), dy = Math.sin(angle);
    for (let i = 0; i < outline.length; i++) {
      const [x0, y0] = outline[i], [x1, y1] = outline[(i + 1) % outline.length];
      const a = dx * y0 - dy * x0, b = dx * y1 - dy * x1;
      if ((a > 0) === (b > 0)) continue;
      const t = a / (a - b);
      const radius = dx * (x0 + t * (x1 - x0)) + dy * (y0 + t * (y1 - y0));
      if (radius > 0) return radius;
    }
    throw new Error('The cat outline must surround the avatar center.');
  });
}

function angDiff(a, b) {
  let d = (a - b + Math.PI) % (Math.PI * 2);
  if (d < 0) d += Math.PI * 2;
  return d - Math.PI;
}

function sampleShapeRadii(type) {
  const out = new Float32Array(RAY_COUNT);
  for (let i = 0; i < RAY_COUNT; i++) {
    const th = ANGLES[i], c = Math.cos(th), s = Math.sin(th);
    let r = 1.0;
    if (type === 'squircle') {
      r = Math.pow(Math.pow(Math.abs(c), 4.2) + Math.pow(Math.abs(s), 4.2), -1 / 4.2) * 0.93;
    } else if (type === 'cloud') {
      const ell = 1.0 / Math.sqrt((c / 1.09) ** 2 + (s / 0.90) ** 2);
      r = ell * (0.94 + 0.085 * Math.cos(6 * th));
    } else if (type === 'ears') {
      const d1 = angDiff(th, -Math.PI / 3 + 0.07), d2 = angDiff(th, -2 * Math.PI / 3 - 0.07);
      r = 0.95 + 0.29 * Math.exp(-((d1 / 0.25) ** 2)) + 0.29 * Math.exp(-((d2 / 0.25) ** 2)) + 0.04 * s;
    } else if (type === 'heart') {
      const dTop = angDiff(th, -Math.PI / 2), dBot = angDiff(th, Math.PI / 2);
      const dL1 = angDiff(th, -Math.PI / 4), dL2 = angDiff(th, -3 * Math.PI / 4);
      r = 0.95 - 0.24 * Math.exp(-((dTop / 0.42) ** 2)) + 0.16 * Math.exp(-((dL1 / 0.58) ** 2))
        + 0.16 * Math.exp(-((dL2 / 0.58) ** 2)) + 0.14 * Math.exp(-((dBot / 0.52) ** 2)) - (s > 0.2 ? 0.06 * c * c : 0);
    } else if (type === 'triangle') {
      const a = th + Math.PI / 2;
      r = 0.93 + 0.155 * Math.cos(3 * a) - 0.025 * Math.cos(6 * a);
    } else if (type === 'drop') {
      r = 0.94 + 0.24 * Math.exp(-((angDiff(th, -Math.PI / 2) / 0.48) ** 2)) + 0.07 * s;
    } else if (type === 'star') {
      r = 0.94 + 0.135 * Math.cos(4 * th);
    } else if (type === 'capsule') {
      r = Math.pow(Math.pow(Math.abs(c / 1.12), 3) + Math.pow(Math.abs(s / 0.8), 3), -1 / 3);
    }
    out[i] = r;
  }
  return out;
}

export const SHAPE_CACHE = {};
['orb', 'squircle', 'cloud', 'ears', 'heart', 'triangle', 'drop', 'star', 'capsule'].forEach(k => {
  SHAPE_CACHE[k] = sampleShapeRadii(k);
});
SHAPE_CACHE.cat = sampleCatRadii();

export function buildSmoothClosedPath(pts) {
  const n = pts.length;
  const last = pts[n - 1], first = pts[0];
  let d = `M ${((last.x + first.x) * 0.5).toFixed(2)} ${((last.y + first.y) * 0.5).toFixed(2)}`;
  for (let i = 0; i < n; i++) {
    const p = pts[i], next = pts[(i + 1) % n];
    d += ` Q ${p.x.toFixed(2)} ${p.y.toFixed(2)} ${((p.x + next.x) * 0.5).toFixed(2)} ${((p.y + next.y) * 0.5).toFixed(2)}`;
  }
  return d + ' Z';
}
