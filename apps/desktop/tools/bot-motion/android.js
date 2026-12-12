import { Portrait } from './portrait.js';

const portraits = new Map();
const canvas = document.createElement('canvas');
window.renderAvatar = ({ design, color, size, state, animate, key, lightEyes = false }) => {
  const now = performance.now();
  let entry = portraits.get(key);
  // The header and composer both request 80px frames at roughly 65ms intervals.
  if (animate && entry?.frame && entry.state === state && entry.size === size && now - entry.time < 45) return entry.frame;
  if (!entry || (animate && now - entry.time > 1000)) {
    entry = { portrait: new Portrait(design, color, false, lightEyes), time: now };
    if (!portraits.has(key) && portraits.size >= 32) portraits.delete(portraits.keys().next().value);
  }
  portraits.delete(key);
  portraits.set(key, entry);
  const width = size * entry.portrait.frameScale;
  if (canvas.width !== width) canvas.width = canvas.height = width;
  entry.portrait.paint(canvas, state, animate ? (now - entry.time) / 1000 : null, size > 128);
  entry.time = now;
  const frame = canvas.toDataURL('image/png').split(',')[1];
  entry.frame = animate ? frame : null;
  entry.size = size;
  entry.state = state;
  return frame;
};
