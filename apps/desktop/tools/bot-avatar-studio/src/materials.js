export function hexToRgb(hex) {
  const num = parseInt(hex.replace('#', ''), 16);
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

export function getLuminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

export function createDefsMarkup(uid) {
  return `
    <filter id="${uid}-toon-ink" filterUnits="userSpaceOnUse" x="-20" y="-20" width="360" height="360">
      <feTurbulence type="turbulence" baseFrequency="0.035" numOctaves="2" seed="3" result="w"/>
      <feDisplacementMap in="SourceGraphic" in2="w" scale="2.2" xChannelSelector="R" yChannelSelector="G"/>
    </filter>
    <pattern id="${uid}-halftone" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(22)">
      <circle cx="3" cy="3" r="1.35" fill="#181614" fill-opacity="0.16"/>
    </pattern>
    <filter id="${uid}-blur" filterUnits="userSpaceOnUse" x="-30" y="-30" width="380" height="380">
      <feGaussianBlur stdDeviation="5.5"/>
    </filter>
    <linearGradient id="${uid}-visor" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#3a3f4b"/>
      <stop offset="100%" stop-color="#0d0e12"/>
    </linearGradient>
    <clipPath id="${uid}-clip"><path data-role="clipBody" d=""/></clipPath>
  `;
}

export function applyMaterial(dom, config, uid) {
  const toon = config.material === 'toon';
  const dark = getLuminance(config.color) < 0.28;
  dom.bodyMain.setAttribute('fill', config.color);
  dom.celShadow.setAttribute('opacity', toon ? (dark ? '0.35' : '0.13') : '0');
  dom.halftoneShadow.setAttribute('opacity', toon ? '0.85' : '0');
  dom.bodyStroke.setAttribute('stroke', dark ? '#f3efe6' : '#1c1917');
  dom.bodyStroke.setAttribute('stroke-width', toon ? '4.4' : '0');
  if (toon) {
    dom.bodyShading.setAttribute('filter', `url(#${uid}-toon-ink)`);
  } else {
    dom.bodyShading.removeAttribute('filter');
  }
}
