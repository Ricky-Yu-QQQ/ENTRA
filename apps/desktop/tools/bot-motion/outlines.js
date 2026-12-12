import { RAY_COUNT, SHAPE_CACHE } from '../bot-avatar-studio/src/shapes.js';

export const shapes = ['orb', 'squircle', 'triangle', 'ears', 'star'];
export const profiles = [...shapes, 'cloud', 'cat', 'heart', 'drop', 'capsule'];
// Half the distance between lens centres, measured in head radii.
export const lensCenter = 0.414;
// A rounder rice ball leaves room at the temples for the headset.
const rice = Float32Array.from(
  SHAPE_CACHE.triangle,
  (r, i) => 0.49 * r + 0.49 + 0.023 * Math.cos((12 * Math.PI * i) / RAY_COUNT + Math.PI),
);
export const outline = (name) => (name === 'triangle' ? rice : SHAPE_CACHE[name]);
