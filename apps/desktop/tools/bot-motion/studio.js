import { makeScene } from './scene.js';
import { outline } from './outlines.js';
import { Motion, states } from './motion.js';
import { tricks, trickIds, intervals, trickStates } from './tricks.js';
import { accents } from './effects.js';
import { icon } from './icons.js';

const $ = (selector) => document.querySelector(selector);
const stage = $('#stage'),
  canvas = $('#bot'),
  fx = $('#fx');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const palette = {
  '#4c8afa': '晴蓝',
  '#b397fa': '香芋',
  '#fe8eaa': '蜜桃',
  '#ff8444': '橘子',
  '#ffca48': '奶黄',
  '#67d4a7': '薄荷',
  '#e8e7de': '云白',
};
const presets = [
  ['纯色斜望', '#1d8cff', 'orb', 'none', 'none', 'flat'],
  ['小蓝', '#4c8afa', 'orb', 'none', 'night'],
  ['布丁', '#ffca48', 'triangle', 'round', 'none'],
  ['桃桃', '#fe8eaa', 'ears', 'none', 'frost'],
  ['薄荷', '#67d4a7', 'squircle', 'tea', 'none', 'short'],
  ['星芋', '#b397fa', 'star', 'shades', 'none'],
  ['奶糖', '#e8e7de', 'orb', 'tea', 'night'],
].map(([name, color, shape, glasses, gear, material = 'long']) => ({
  name,
  look: { color, shape, glasses, gear, material },
}));
const options = {
  color: ['颜色', palette],
  shape: ['形状', { orb: '圆球', squircle: '圆方', triangle: '饭团', ears: '猫耳', star: '四角星' }],
  material: ['材质', { short: '短绒', long: '长绒', flat: '纯色' }],
  glasses: ['眼镜', { none: '不戴眼镜', round: '黑色圆框', tea: '茶色方框', shades: '墨镜' }],
  gear: ['配饰', { none: '不戴配饰', night: '石墨耳机', frost: '奶白耳机' }],
};
const look = { ...presets[0].look };
const motion = new Motion(look);
const player = motion.tricks;
const storageKey = 'entra.botStudio.tricks.v1';
try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (saved && Array.isArray(saved.ids)) {
    if (Object.hasOwn(intervals, saved.interval)) player.interval = saved.interval;
    player.select(saved.ids);
    player.enabled = saved.enabled !== false;
    player.stop();
  }
} catch {
  /* A standalone file may have no storage access. */
}
if (reduced.matches) player.enabled = false;
let scene;
try {
  scene = makeScene(canvas);
} catch (e) {
  $('#warning').hidden = false;
  throw e;
}
const sizes = Array.from(document.querySelectorAll('figure canvas'));
const statesList = Object.keys(states);
let paused = reduced.matches,
  dark = false,
  expanded = false;
let pending = 0,
  last = performance.now(),
  dirty = true,
  pixels;
const controls = [];
const thumbnails = [];
const accessoryThumbnails = [];
function label(button, title) {
  button.title = title;
  button.setAttribute('aria-label', title);
}
function tool(id, symbol, title, withText = false) {
  const el = $('#' + id);
  label(el, title);
  el.innerHTML = icon(symbol) + (withText ? title : '');
}
function addButton(container, title, action, isSelected) {
  const button = document.createElement('button');
  label(button, title);
  button.onclick = action;
  container.append(button);
  controls.push(() => button.setAttribute('aria-pressed', String(isSelected())));
  return button;
}

function sync() {
  for (const update of controls) update();
  tool('pause', paused ? 'play' : 'pause', paused ? '继续动画' : '暂停动画');
  tool('theme', dark ? 'sun' : 'moon', dark ? '浅色背景' : '深色背景');
  tool('expand', expanded ? 'shrink' : 'expand', expanded ? '退出放大' : '放大预览');
  tool('play', motion.demo ? 'pause' : 'play', motion.demo ? '停止演示' : '连续演示', true);
  stage.classList.toggle('dark', dark);
  stage.classList.toggle('expanded', expanded);
  document.body.classList.toggle('zoom', expanded);
  updateStatus();
  $('#random').setAttribute('aria-checked', String(player.enabled));
  $('#pickAll').textContent = player.selected.length === trickIds.length ? '清空' : '全选';
  $('#selection').textContent = '已选 ' + player.selected.length + ' / ' + trickIds.length;
  $('#next').disabled = player.selected.length === 0;
  $('#hint').textContent = !player.selected.length
    ? '勾选想要随机播放的动作。'
    : !player.enabled
      ? '已关闭自动穿插，仍可单独预览。'
      : !trickStates.has(motion.state) || motion.demo
        ? '当前状态暂停随机动作，单独预览将回到待机。'
        : '待机、聆听、思考和执行时自动穿插。';
  $('#custom input').value = look.color;
  const custom = !Object.hasOwn(palette, look.color);
  $('#custom').classList.toggle('active', custom);
  $('#custom').style.setProperty('--custom', custom ? look.color : '');
  dirty = true;
}

function updateStatus() {
  const active = player.active;
  $('#status').textContent =
    states[motion.state] + (paused ? ' · 已暂停' : active ? ' · ' + tricks[active].name : '');
  for (const item of $('#pool').children) item.classList.toggle('playing', item.dataset.id === active);
}

function setState(id, cycle = false) {
  motion.setState(id);
  motion.demo = cycle;
  paused = false;
  sync();
}
function apply(patch) {
  const previousMaterial = look.material;
  Object.assign(look, patch);
  if ((previousMaterial === 'flat') !== (look.material === 'flat')) {
    for (const render of accessoryThumbnails) render();
  }
  if (patch.shape && motion.state === 'morph') {
    motion.setState('idle');
    motion.demo = false;
  }
  if (paused) motion.step(0, true);
  else if (Object.keys(patch).length > 1 || patch.shape) motion.poke();
  sync();
}
function pause() {
  paused = !paused;
  if (paused) motion.demo = false;
  sync();
}

function silhouette(name) {
  const ring = outline(name);
  const points = Array.from(ring, (r, i) => {
    const a = (i * Math.PI * 2) / ring.length;
    return [20 + 15 * r * Math.cos(a), 20 + 15 * r * Math.sin(a)].join(',');
  });
  return `<svg viewBox="0 0 40 40" fill="currentColor"><polygon points="${points.join(' ')}"/></svg>`;
}
function thumbnail(button, config, framing) {
  const img = document.createElement('img');
  img.alt = '';
  button.append(img);
  const list = framing ? accessoryThumbnails : thumbnails;
  list.push(() => {
    if (framing) config.material = look.material;
    const pose = new Motion(config).pose;
    scene.draw(config, framing ? { ...pose, yaw: 0.09, tilt: 0, pitch: -0.055 } : pose, 256, !!framing);
    const [x, y, extent] = framing ?? [24, 15, 208];
    const temp = document.createElement('canvas');
    temp.width = temp.height = 144;
    temp.getContext('2d').drawImage(canvas, x, y, extent, extent, 0, 0, 144, 144);
    img.src = temp.toDataURL();
  });
}
function picker(key, [title, values]) {
  const row = document.createElement('section');
  row.innerHTML = `<h3>${title}</h3><div role="group" aria-label="${title}" id="${key}"></div>`;
  $('#choices').append(row);
  const choices = row.lastElementChild;
  for (const [id, text] of Object.entries(values)) {
    const button = addButton(
      choices,
      text,
      () => apply({ [key]: id }),
      () => look[key] === id,
    );
    if (key === 'color') {
      button.style.setProperty('--color', id);
      button.innerHTML = icon('check');
    } else if (key === 'shape') button.innerHTML = silhouette(id);
    else if (key === 'material') button.textContent = text;
    else if (id === 'none') button.innerHTML = icon('none');
    else {
      const config = { ...presets[0].look, gear: 'none', [key]: id };
      const frame = key === 'glasses' ? [75, 66, 122] : [22, 0, 212];
      thumbnail(button, config, frame);
    }
  }
  if (key === 'color') {
    const custom = document.createElement('label');
    custom.id = 'custom';
    custom.title = '自选颜色';
    custom.innerHTML = icon('picker') + '<input type="color" aria-label="自选颜色">';
    custom.querySelector('input').oninput = (e) => apply({ color: e.target.value });
    choices.append(custom);
  }
}
document.querySelectorAll('[data-icon]').forEach((el) => (el.outerHTML = icon(el.dataset.icon)));
for (const { name, look: config } of presets) {
  const button = addButton(
    $('#presets'),
    name,
    () => apply(config),
    () => Object.keys(config).every((k) => config[k] === look[k]),
  );
  thumbnail(button, config);
}
for (const [key, value] of Object.entries(options)) picker(key, value);
for (const [id, name] of Object.entries(states)) {
  const button = addButton(
    $('#actions'),
    name,
    () => setState(id),
    () => motion.state === id,
  );
  button.innerHTML = icon(id) + name;
}
for (const [i, size] of [24, 40, 64].entries()) {
  sizes[i].width = sizes[i].height = size * 3;
  sizes[i].style.width = size + 'px';
}
$('#shuffle').onclick = () => {
  const patch = {};
  for (const [key, [, values]] of Object.entries(options)) {
    const ids = Object.keys(values);
    patch[key] = ids[Math.floor(Math.random() * ids.length)];
  }
  apply(patch);
};
function saveTricks() {
  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify({ enabled: player.enabled, ids: player.selected, interval: player.interval }),
    );
  } catch {
    /* Selection remains available in this tab. */
  }
  sync();
}
function library(visible) {
  $('#appearance').setAttribute('aria-pressed', String(!visible));
  $('#library').setAttribute('aria-pressed', String(visible));
  $('#tricks').hidden = $('#pickAll').hidden = !visible;
  $('#choices').hidden = $('#scale').hidden = $('#reset').hidden = visible;
}
function preview(id) {
  if (id !== undefined && !Object.hasOwn(tricks, id)) throw new RangeError('Unknown trick');
  if (!id && !player.selected.length) return;
  if (motion.demo || !trickStates.has(motion.state)) motion.setState('idle');
  motion.demo = paused = false;
  if (id) player.play(id);
  else player.next();
  sync();
}
function selectTricks(ids) {
  player.select(ids);

  saveTricks();
}
function toggleRandom() {
  player.enabled = !player.enabled;
  if (player.enabled) {
    if (!motion.demo && trickStates.has(motion.state) && !paused) player.next();
  } else if (player.automatic) player.stop();
  saveTricks();
}
$('#random').onclick = toggleRandom;
$('#appearance').onclick = () => library(false);
$('#library').onclick = () => library(true);
$('#next').onclick = () => preview();
$('#pickAll').onclick = () => selectTricks(player.selected.length === trickIds.length ? [] : trickIds);
for (const [id, { name }] of Object.entries(tricks)) {
  const item = document.createElement('div');
  item.dataset.id = id;
  item.innerHTML = '<label><input type="checkbox">' + name + '</label><button>' + icon('play') + '</button>';
  const input = item.querySelector('input');
  const play = item.querySelector('button');
  label(play, '预览' + name);
  play.onclick = () => preview(id);
  input.onchange = () =>
    selectTricks(input.checked ? [...player.selected, id] : player.selected.filter((other) => other !== id));
  controls.push(() => (input.checked = player.selected.includes(id)));
  $('#pool').append(item);
}
for (const [id, [low, high]] of Object.entries(intervals)) {
  const name = low + '–' + high + ' 秒';
  const button = addButton(
    $('#frequency'),
    name,
    () => {
      player.interval = id;
      if (!player.active) player.stop();
      saveTricks();
    },
    () => player.interval === id,
  );
  button.textContent = name;
}
$('#reset').onclick = () => apply(presets[0].look);
$('#play').onclick = () => (motion.demo ? setState('idle') : setState('listening', true));
$('#pause').onclick = pause;
$('#theme').onclick = () => {
  dark = !dark;
  sync();
};
$('#expand').onclick = () => {
  expanded = !expanded;
  sync();
};
$('#export').onclick = () => {
  const link = document.createElement('a');
  scene.draw(look, motion.pose, 1536);
  link.href = canvas.toDataURL('image/png');
  link.download = 'entra-' + motion.state + '.png';
  link.click();
  dirty = true;
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && expanded) $('#expand').click();
});
reduced.addEventListener('change', () => {
  if (reduced.matches) {
    player.enabled = false;
    if (!paused) pause();
    else sync();
  }
});

let origin = null;
canvas.addEventListener('pointerdown', (e) => {
  if (origin || e.button !== 0) return;
  origin = { x: e.clientX, id: e.pointerId, dragged: false };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (paused) return;
  const r = canvas.getBoundingClientRect();
  if (origin && origin.id === e.pointerId) {
    const dx = e.clientX - origin.x;
    if (Math.abs(dx) > 5) origin.dragged = true;
    if (origin.dragged) {
      if (!motion.held) {
        setState('idle');
        motion.held = true;
      }
      motion.drag = (dx / r.width) * Math.PI * 2;
    }
  } else if (e.pointerType === 'mouse') {
    motion.pointer = { x: (2 * (e.clientX - r.left)) / r.width - 1, y: (2 * (e.clientY - r.top)) / r.height - 1 };
  }
});
canvas.addEventListener('pointerleave', () => {
  motion.pointer = { x: 0, y: 0 };
});
function tap() {
  if (paused) pause();
  motion.poke();
}
canvas.addEventListener('pointercancel', (e) => {
  if (origin?.id !== e.pointerId) return;
  if (motion.held) motion.release();
  origin = null;
});
canvas.addEventListener('lostpointercapture', (e) => {
  if (!origin || origin.id !== e.pointerId) return;
  if (origin.dragged) motion.release();
  else tap();
  origin = null;
});
canvas.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    tap();
  }
});

function draw() {
  const p = motion.pose;
  scene.draw(look, p, pixels);
  const shadow = $('#shadow');
  shadow.style.transform = `translateX(-50%) scale(${(1 - p.y * 0.62) * p.sx})`;
  shadow.style.opacity = look.material === 'flat' ? 0 : Math.min(0.58, 0.33 - p.y * 0.7);
  accents(fx, motion.state, motion.time, dark ? '#dce4ff' : '#4359c6');
  for (const c of sizes) {
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.width);
    const crop = canvas.width * 0.019;
    ctx.drawImage(canvas, crop, crop, canvas.width - 2 * crop, canvas.width - 2 * crop, 0, 0, c.width, c.width);
  }
}
const resize = new ResizeObserver(() => {
  pixels = Math.max(
    400,
    Math.min(scene.maxPixels, Math.round(canvas.clientWidth * Math.max(1.6, devicePixelRatio))),
  );
  dirty = true;
});
resize.observe(canvas);
function frame(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (!paused) {
    const before = player.active;
    pending += dt;
    while (pending >= 1 / 120) {
      motion.step(1 / 120);
      pending -= 1 / 120;
    }
    if (before !== player.active) updateStatus();
    if (motion.demo && motion.time > (motion.state === 'morph' ? 4.4 : 2.6)) {
      setState(statesList[(statesList.indexOf(motion.state) + 1) % statesList.length], true);
    }
  }
  if (pixels && (!paused || dirty)) {
    draw();
    dirty = false;
  }
  requestAnimationFrame(frame);
}
for (const render of [...thumbnails, ...accessoryThumbnails]) render();
sync();
canvas.addEventListener('webglcontextrestored', () => {
  dirty = true;
});
requestAnimationFrame(frame);
window.botStudio = {
  setState,
  getState: () => motion.state,
  getLook: () => ({ ...look }),
  getTrick: () => player.active,
  getPool: () => [...player.selected],
  playTrick: preview,
};
