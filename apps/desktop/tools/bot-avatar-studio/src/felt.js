import { hexToRgb } from './materials.js';
import { BASE_R, RAY_COUNT, SHAPE_CACHE } from './shapes.js';

export const FELT_DIAMETER = 248;
const TEXTURE_PIXELS = 448;
const TAU = 2 * Math.PI;
const FELT_IMAGE = new URL('../assets/felt-body.webp', import.meta.url);
// The center of the wool surface is (384, 384) and its opaque core has radius 238.
const SOURCE_CENTER = 384;
const SOURCE_RADIUS = 238;
// Feather the wool near the same contour used by the flat and toon bodies.
const EDGE_FEATHER = 3;

let sourcePromise;
let sampleGrid;
let portrait;
const portraits = new Map();
const portraitLimit = 24;

async function loadFelt() {
  const image = new Image();
  image.src = FELT_IMAGE.href;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

function getSampleGrid() {
  if (sampleGrid) return sampleGrid;
  const offsets = Float32Array.from({ length: TEXTURE_PIXELS }, (_, i) =>
    ((i + 0.5) / TEXTURE_PIXELS - 0.5) * FELT_DIAMETER);
  const count = TEXTURE_PIXELS ** 2;
  const rays = new Uint8Array(count);
  const fractions = new Float32Array(count);
  const distances = new Float32Array(count);
  for (let row = 0, index = 0; row < TEXTURE_PIXELS; row++) {
    for (let col = 0; col < TEXTURE_PIXELS; col++, index++) {
      const x = offsets[col], y = offsets[row];
      const angle = (Math.atan2(y, x) + TAU) % TAU;
      const ray = angle / TAU * RAY_COUNT;
      rays[index] = Math.floor(ray);
      fractions[index] = ray - rays[index];
      distances[index] = Math.hypot(x, y);
    }
  }
  sampleGrid = { offsets, rays, fractions, distances };
  return sampleGrid;
}

function createTint(color) {
  const { r, g, b } = hexToRgb(color);
  const values = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const light = i / 255;
    const shadow = Math.max(0, 1 - light / 0.5) * 0.75;
    const highlight = Math.max(0, (light - 0.5) / 0.5) * 0.64;
    values[i * 3] = r * (1 - shadow) + (255 - r) * highlight;
    values[i * 3 + 1] = g * (1 - shadow) + (255 - g) * highlight;
    values[i * 3 + 2] = b * (1 - shadow) + (255 - b) * highlight;
  }
  return values;
}

export class FeltBody {
  constructor(canvas) {
    canvas.width = TEXTURE_PIXELS;
    canvas.height = TEXTURE_PIXELS;
    this.context = canvas.getContext('2d');
    this.frame = this.context.createImageData(TEXTURE_PIXELS, TEXTURE_PIXELS);
    sourcePromise ??= loadFelt().catch((error) => {
      console.warn('Could not load the felt texture.', error);
      return null;
    });
    this.ready = sourcePromise.then(source => { this.source = source; });
  }

  render(color, radii, changingShape) {
    if (!this.source) return false;
    if (!changingShape && this.lastRadii === radii && this.color === color) return true;
    if (this.color !== color) this.tint = createTint(color);
    this.color = color;
    this.lastRadii = radii;

    const { offsets, rays, fractions, distances } = getSampleGrid();
    const { width, data: source } = this.source;
    const target = this.frame.data;
    const tint = this.tint;
    for (let row = 0, index = 0; row < TEXTURE_PIXELS; row++) {
      for (let col = 0; col < TEXTURE_PIXELS; col++, index++) {
        const ray = rays[index];
        const next = (ray + 1) % RAY_COUNT;
        const radius = BASE_R * (radii[ray] + (radii[next] - radii[ray]) * fractions[index]);
        const output = 4 * index;
        const edge = radius + EDGE_FEATHER - distances[index];
        if (edge <= 0) {
          target[output + 3] = 0;
          continue;
        }
        // Sample the same relative position on the round texture as the contour morphs.
        const scale = SOURCE_RADIUS / radius;
        const sx = Math.round(SOURCE_CENTER + offsets[col] * scale);
        const sy = Math.round(SOURCE_CENTER + offsets[row] * scale);
        const input = 4 * (sy * width + sx);
        const shade = 3 * source[input];
        target[output] = tint[shade];
        target[output + 1] = tint[shade + 1];
        target[output + 2] = tint[shade + 2];
        target[output + 3] = source[input + 3] * Math.min(1, edge / (2 * EDGE_FEATHER));
      }
    }
    this.context.putImageData(this.frame, 0, 0);
    return true;
  }
}

export function stillFeltImage(color, shape) {
  const key = `${shape}/${color}`;
  const cached = portraits.get(key);
  if (cached) return cached;
  const image = renderPortrait(color, shape);
  portraits.set(key, image);
  if (portraits.size > portraitLimit) portraits.delete(portraits.keys().next().value);
  return image;
}

async function renderPortrait(color, shape) {
  if (!portrait) {
    const texture = document.createElement('canvas');
    const felt = new FeltBody(texture);
    const output = document.createElement('canvas');
    output.width = output.height = 256;
    portrait = { texture, felt, output, context: output.getContext('2d') };
  }
  const { texture, felt, output, context } = portrait;
  await felt.ready;
  if (!context || !felt.render(color, SHAPE_CACHE[shape], false)) return;
  context.clearRect(0, 0, output.width, output.height);
  context.drawImage(texture, 0, 0, output.width, output.height);
  return output.toDataURL('image/png');
}
