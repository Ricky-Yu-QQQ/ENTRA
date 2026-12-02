export const MATERIALS = ['toon', 'flat', 'plush'];

export function normalizeMaterial(material) {
  return MATERIALS.includes(material) ? material : 'flat';
}

export const DEFAULT_CONFIG = {
  shape: 'orb',
  material: 'plush',
  color: '#ff8da6',
  eyeStyle: 'lashes',
  brows: false,
  blush: true,
  headphones: 'studio',
  glasses: 'none',
  hat: 'none',
  prop: 'none',
  state: 'idle'
};

export const PRESETS = {
  dotPlush: {
    label: '🧸 Dot 蜜桃毛绒',
    shape: 'orb', material: 'plush', color: '#ff8da6', eyeStyle: 'lashes',
    brows: false, blush: true, headphones: 'studio', glasses: 'none', hat: 'none', prop: 'none', state: 'idle'
  },
  nuphosEng: {
    label: '☕ Nuphos 发版工程师',
    shape: 'squircle', material: 'toon', color: '#f3efe6', eyeStyle: 'toonDot',
    brows: true, blush: false, headphones: 'none', glasses: 'round', hat: 'beret', prop: 'coffee', state: 'thinking'
  },
  grokOrb: {
    label: '🔮 Grok 曜石光球',
    shape: 'orb', material: 'flat', color: '#272a35', eyeStyle: 'classic',
    brows: false, blush: false, headphones: 'none', glasses: 'none', hat: 'none', prop: 'none', state: 'idle'
  },
  vibeCat: {
    label: '🎧 律动猫耳 DJ',
    shape: 'ears', material: 'plush', color: '#b69cff', eyeStyle: 'sparkle',
    brows: true, blush: true, headphones: 'studio', glasses: 'shades', hat: 'none', prop: 'wave', state: 'vibe'
  },
  cloudScholar: {
    label: '☁️ 云朵全栈学者',
    shape: 'cloud', material: 'flat', color: '#6ec6ff', eyeStyle: 'classic',
    brows: true, blush: true, headphones: 'none', glasses: 'round', hat: 'bowtie', prop: 'keyboard', state: 'coding'
  }
};
