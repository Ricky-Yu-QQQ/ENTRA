import { MATERIALS, PRESETS } from './config.js';
import { BotAvatar } from './BotAvatar.js';

const stageEl = document.getElementById('avatarStage');
const squadEl = document.getElementById('squadStage');
const heroBot = new BotAvatar(stageEl, {
  material: 'plush', color: '#b69cff', eyeStyle: 'classic', blush: false, headphones: 'none'
});
let squadBots = [];
let isSquadMode = false;

stageEl.addEventListener('pointerdown', () => heroBot.poke());

window.addEventListener('pointermove', (e) => {
  heroBot.trackClientPoint(e.clientX, e.clientY);
  squadBots.forEach(b => b.trackClientPoint(e.clientX, e.clientY));
});
window.addEventListener('pointerleave', () => {
  heroBot.clearPointer();
  squadBots.forEach(b => b.clearPointer());
});

function bindGroup(id, key) {
  document.getElementById(id).addEventListener('click', (e) => {
    const btn = e.target.closest('[data-val]');
    if (!btn) return;
    heroBot.setConfig({ [key]: btn.dataset.val });
    syncUI();
  });
}

['shapeGrid:shape', 'eyeGrid:eyeStyle', 'headphoneGrid:headphones', 'glassesGrid:glasses', 'hatGrid:hat', 'propGrid:prop']
  .forEach(pair => { const [id, k] = pair.split(':'); bindGroup(id, k); });

document.getElementById('materialGrid').addEventListener('change', (e) => {
  heroBot.setConfig({ material: e.target.value });
  syncUI();
});

document.getElementById('stateDock').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-state]');
  if (!btn) return;
  heroBot.setConfig({ state: btn.dataset.state });
  squadBots.forEach(b => b.setConfig({ state: btn.dataset.state }));
  syncUI();
});

document.getElementById('colorRow').addEventListener('click', (e) => {
  const sw = e.target.closest('.swatch');
  if (!sw) return;
  heroBot.setConfig({ color: sw.dataset.color });
  syncUI();
});

document.getElementById('customColorInput').addEventListener('input', (e) => {
  heroBot.setConfig({ color: e.target.value });
  syncUI();
});

document.getElementById('toggleBrows').addEventListener('click', () => {
  heroBot.setConfig({ brows: !heroBot.getConfig().brows });
  syncUI();
});
document.getElementById('toggleBlush').addEventListener('click', () => {
  heroBot.setConfig({ blush: !heroBot.getConfig().blush });
  syncUI();
});

document.getElementById('presetBar').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-preset]');
  if (!btn) return;
  const { label, ...cfg } = PRESETS[btn.dataset.preset];
  heroBot.setConfig(cfg);
  heroBot.poke();
  syncUI();
});

document.getElementById('randomBtn').addEventListener('click', () => {
  const pick = arr => arr[Math.floor(Math.random() * arr.length)];
  heroBot.setConfig({
    shape: pick(['orb', 'squircle', 'cloud', 'ears', 'heart', 'triangle', 'drop', 'star']),
    material: pick(MATERIALS),
    color: pick(['#ff8da6', '#ffd166', '#6ec6ff', '#6ee7b7', '#b69cff', '#ff8c61', '#f3efe6', '#272a35']),
    eyeStyle: pick(['classic', 'lashes', 'sparkle', 'toonDot', 'cyber', 'arc']),
    brows: Math.random() > 0.3,
    blush: Math.random() > 0.35,
    headphones: Math.random() > 0.45 ? 'studio' : 'none',
    glasses: pick(['none', 'none', 'round', 'shades']),
    hat: pick(['none', 'beret', 'sprout', 'bowtie']),
    prop: pick(['none', 'coffee', 'keyboard', 'wave'])
  });
  heroBot.poke();
  syncUI();
});

document.getElementById('squadBtn').addEventListener('click', (e) => {
  isSquadMode = !isSquadMode;
  e.currentTarget.classList.toggle('active', isSquadMode);
  stageEl.classList.toggle('hidden', isSquadMode);
  squadEl.classList.toggle('hidden', !isSquadMode);

  squadBots.forEach(b => b.destroy());
  squadBots = [];
  squadEl.replaceChildren();

  if (isSquadMode) {
    ['dotPlush', 'nuphosEng', 'vibeCat', 'cloudScholar'].forEach(key => {
      const { label, ...cfg } = PRESETS[key];
      const card = document.createElement('div');
      card.className = 'squad-card';
      card.innerHTML = `<div class="squad-card-slot"></div><div class="squad-card-label">${label}</div>`;
      squadEl.appendChild(card);
      const bot = new BotAvatar(card.firstElementChild, cfg);
      card.addEventListener('pointerdown', () => bot.poke());
      squadBots.push(bot);
    });
  }
});

document.getElementById('themeBtn').addEventListener('click', () => {
  const h = document.documentElement;
  h.dataset.theme = h.dataset.theme === 'dark' ? 'light' : 'dark';
});

document.getElementById('exportBtn').addEventListener('click', () => {
  const box = document.getElementById('jsonBox');
  box.classList.toggle('show');
  box.textContent = JSON.stringify(heroBot.getConfig(), null, 2);
});

function syncUI() {
  const cfg = heroBot.getConfig();
  [['shapeGrid', 'shape'], ['eyeGrid', 'eyeStyle'], ['headphoneGrid', 'headphones'], ['glassesGrid', 'glasses'], ['hatGrid', 'hat'], ['propGrid', 'prop']]
    .forEach(([id, k]) => {
      document.querySelectorAll(`#${id} [data-val]`).forEach(el => el.classList.toggle('active', el.dataset.val === cfg[k]));
    });
  document.querySelectorAll('#stateDock [data-state]').forEach(el => el.classList.toggle('active', el.dataset.state === cfg.state));
  document.querySelectorAll('#colorRow .swatch').forEach(el => el.classList.toggle('active', el.dataset.color.toLowerCase() === cfg.color.toLowerCase()));
  document.getElementById('customColorInput').value = cfg.color;
  document.querySelectorAll('#materialGrid input').forEach(input => { input.checked = input.value === cfg.material; });

  const bEl = document.getElementById('toggleBrows');
  bEl.classList.toggle('active', cfg.brows);
  bEl.lastElementChild.textContent = cfg.brows ? 'ON' : 'OFF';

  const blEl = document.getElementById('toggleBlush');
  blEl.classList.toggle('active', cfg.blush);
  blEl.lastElementChild.textContent = cfg.blush ? 'ON' : 'OFF';

  const box = document.getElementById('jsonBox');
  if (box.classList.contains('show')) box.textContent = JSON.stringify(cfg, null, 2);
}

syncUI();
