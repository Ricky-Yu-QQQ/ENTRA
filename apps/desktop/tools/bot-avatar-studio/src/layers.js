import { BASE_R, CX, CY } from './shapes.js';
import { projectSpherePoint } from './rig3d.js';
import { getLuminance } from './materials.js';

export function renderFaceAndBlush(dom, config, yaw, pitch, blinkVal, time, uid) {
  const dark = getLuminance(config.color) < 0.28;
  const col = config.eyeColor ?? (dark ? '#f8fafc' : '#1e1b18');
  const sr = BASE_R * 0.78;
  const framed = config.eyeStyle === 'glance' && config.glasses !== 'none';
  const eyeAngle = framed ? 0.42 : 0.34;
  const lEye = projectSpherePoint(-eyeAngle, -0.04, sr, yaw, pitch);
  const rEye = projectSpherePoint(eyeAngle, -0.04, sr, yaw, pitch);

  if (config.blush) {
    const lb = projectSpherePoint(-0.56, 0.18, sr, yaw, pitch);
    const rb = projectSpherePoint(0.56, 0.18, sr, yaw, pitch);
    dom.blushLayer.innerHTML = `
      <ellipse cx="${lb.x.toFixed(1)}" cy="${lb.y.toFixed(1)}" rx="${(13 * lb.scaleX).toFixed(1)}" ry="7.5" fill="#ff5c8a" opacity="0.36" filter="url(#${uid}-blur)"/>
      <ellipse cx="${rb.x.toFixed(1)}" cy="${rb.y.toFixed(1)}" rx="${(13 * rb.scaleX).toFixed(1)}" ry="7.5" fill="#ff5c8a" opacity="0.36" filter="url(#${uid}-blur)"/>`;
  } else {
    dom.blushLayer.innerHTML = '';
  }

  const sleepy = config.state === 'sleepy', happy = config.state === 'happy';
  const open = sleepy ? 0.18 : Math.max(0.08, 1 - blinkVal);
  let html = '';

  [{ p: lEye, side: -1 }, { p: rEye, side: 1 }].forEach(({ p, side }) => {
    const w = (framed ? 6 : config.eyeColor ? 8 : 9.5) * p.scaleX;
    const h = (framed ? 12 : config.eyeColor ? 16 : 13.5) * open;
    if (happy && config.eyeStyle === 'glance') {
      const reach = 10 * p.scaleX;
      html += `<path d="M ${p.x-reach} ${p.y+5} Q ${p.x} ${p.y-18} ${p.x+reach} ${p.y+5}" fill="none" stroke="${col}" stroke-width="9" stroke-linecap="round"/>`;
    } else if (happy || config.eyeStyle === 'arc') {
      const aw = 11 * p.scaleX, ah = happy ? 11 : 8;
      html += `<path d="M ${p.x - aw} ${p.y + 2} Q ${p.x} ${p.y - ah} ${p.x + aw} ${p.y + 2}" fill="none" stroke="${col}" stroke-width="3.6" stroke-linecap="round"/>`;
    } else if (sleepy) {
      const aw = 10 * p.scaleX;
      html += `<path d="M ${p.x - aw} ${p.y} Q ${p.x} ${p.y + 6} ${p.x + aw} ${p.y}" fill="none" stroke="${col}" stroke-width="3.2" stroke-linecap="round"/>`;
    } else if (config.eyeStyle === 'glance') {
      html += `<rect x="${p.x - w}" y="${p.y - h}" width="${2*w}" height="${2*h}" rx="${w}" fill="${col}"/>`;
    } else if (config.eyeStyle === 'cyber') {
      const cw = 9 * p.scaleX;
      html += side === -1
        ? `<path d="M ${p.x - cw} ${p.y - 7 * open} L ${p.x + cw * 0.6} ${p.y} L ${p.x - cw} ${p.y + 7 * open}" fill="none" stroke="${col}" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>`
        : `<rect x="${p.x - cw * 0.8}" y="${p.y - 3}" width="${cw * 1.7}" height="5.5" rx="2" fill="${col}" opacity="${Math.sin(time * 8) > 0 ? 1 : 0.35}"/>`;
    } else if (config.eyeStyle === 'toonDot') {
      html += `<ellipse cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" rx="${(6.2 * p.scaleX).toFixed(1)}" ry="${(6.2 * open).toFixed(1)}" fill="${col}"/>
               <circle cx="${(p.x - 1.8 * p.scaleX).toFixed(1)}" cy="${(p.y - 2 * open).toFixed(1)}" r="${(1.8 * open).toFixed(1)}" fill="#fff"/>`;
    } else {
      const angle = config.eyeColor ? `transform="rotate(-9 ${p.x.toFixed(1)} ${p.y.toFixed(1)})"` : '';
      html += `<ellipse cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" rx="${w.toFixed(1)}" ry="${h.toFixed(1)}" fill="${col}" ${angle}/>`;
      if (config.eyeStyle === 'lashes' && open > 0.4) {
        const lx = p.x + side * w * 0.75, ly = p.y - h * 0.65;
        html += `<path d="M ${lx} ${ly} Q ${lx + side * 6} ${ly - 5} ${lx + side * 9} ${ly - 3}" fill="none" stroke="${col}" stroke-width="2.6" stroke-linecap="round"/>
                 <path d="M ${lx + side} ${ly + 4} Q ${lx + side * 6} ${ly + 1} ${lx + side * 8.5} ${ly + 2}" fill="none" stroke="${col}" stroke-width="2.3" stroke-linecap="round"/>`;
      }
      if (config.eyeStyle === 'sparkle' && open > 0.4) {
        const hl = dark ? '#272a35' : '#ffffff';
        html += `<circle cx="${(p.x - 2.8 * p.scaleX).toFixed(1)}" cy="${(p.y - 4.2 * open).toFixed(1)}" r="${(3.4 * p.scaleX).toFixed(1)}" fill="${hl}"/>
                 <circle cx="${(p.x + 2.6 * p.scaleX).toFixed(1)}" cy="${(p.y + 3.8 * open).toFixed(1)}" r="${(1.7 * p.scaleX).toFixed(1)}" fill="${hl}"/>`;
      }
    }
  });

  if (config.brows) {
    const lb = projectSpherePoint(-0.35, -0.30, sr, yaw, pitch);
    const rb = projectSpherePoint(0.35, -0.30, sr, yaw, pitch);
    let la = -6, ra = 6, ly = 0, ry = 0;
    if (config.browStyle === 'raised' || config.state === 'thinking') { la = -14; ly = -5; ra = 12; ry = 2; }
    else if (config.browStyle === 'focused' || config.state === 'coding') { la = 14; ra = -14; ly = 2; ry = 2; }
    else if (config.state === 'happy' || config.state === 'vibe') { ly = -4; ry = -4; }
    html += `<line x1="${-9.5 * lb.scaleX}" y1="0" x2="${9.5 * lb.scaleX}" y2="0" transform="translate(${lb.x.toFixed(1)}, ${(lb.y + ly).toFixed(1)}) rotate(${la})" stroke="${col}" stroke-width="3.2" stroke-linecap="round"/>
             <line x1="${-9.5 * rb.scaleX}" y1="0" x2="${9.5 * rb.scaleX}" y2="0" transform="translate(${rb.x.toFixed(1)}, ${(rb.y + ry).toFixed(1)}) rotate(${ra})" stroke="${col}" stroke-width="3.2" stroke-linecap="round"/>`;
  }
  dom.faceLayer.innerHTML = html;
}

function headphonesMarkup({ crownY, radiusAt }, yaw, pitch, config, time) {
  const { state, material, headphones } = config;
  const flat = material === 'flat', pale = headphones === 'frost';
  const shell = pale ? '#fff4d9' : '#414665', pad = pale ? '#a6add2' : '#17182b';
  const sideAngle = 0.15;
  const left = projectSpherePoint(-Math.PI / 2, sideAngle, radiusAt(Math.PI - sideAngle) + 4, yaw, pitch);
  const right = projectSpherePoint(Math.PI / 2, sideAngle, radiusAt(sideAngle) + 4, yaw, pitch);
  const centerX = (left.x + right.x) * 0.5;
  const topY = crownY - 13 + pitch * 12;
  const band = `M ${left.x} ${left.y - 17}
    C ${left.x - 3} ${topY + 21}, ${centerX + (left.x - centerX) * 0.58} ${topY}, ${centerX} ${topY}
    C ${centerX + (right.x - centerX) * 0.58} ${topY}, ${right.x + 3} ${topY + 21}, ${right.x} ${right.y - 17}`;
  // Draw the band behind the crown so its sides can pass behind pointed ears.
  let back = flat ? `<path d="${band}" fill="none" stroke="${pale ? pad : shell}" stroke-width="9" stroke-linecap="round"/>` : `<g fill="none" stroke-linecap="round">
    <path d="${band}" stroke="#202630" stroke-width="10"/>
    <path d="${band}" stroke="#5d6878" stroke-width="6"/>
    <path d="${band}" stroke="#a2aabb" stroke-opacity=".34" stroke-width="1.7"/>
  </g>`;
  let front = '';
  const pulse = state === 'vibe' ? 1 + 0.12 * Math.sin(time * 12) : 1;
  const accent = state === 'vibe' ? '#38bdf8' : '#9faec0';
  for (const [side, point] of [[-1, left], [1, right]]) {
    const widthScale = (1 + Math.abs(point.z) * 0.24) * pulse;
    const transform = `translate(${point.x} ${point.y}) rotate(${side * 5}) scale(${side * widthScale} ${pulse})`;
    const cup = flat ? `<g transform="${transform}">
      <rect x="-12" y="-21" width="16" height="42" rx="8" fill="${pad}"/>
      <rect x="0" y="-18" width="14" height="36" rx="7" fill="${shell}"/>
    </g>` : `<g transform="${transform}">
      <path d="M 0 -24 L -2 -13" stroke="#687484" stroke-width="6" stroke-linecap="round"/>
      <rect x="-11" y="-19" width="22" height="39" rx="10" fill="#4d5a6b" stroke="#242b35" stroke-width="2"/>
      <rect x="-10" y="-16" width="15" height="33" rx="7" fill="#2b3441"/>
      <path d="M 6 -10 Q 8 -6 8 6" fill="none" stroke="${accent}" stroke-width="2.2" stroke-linecap="round"/>
      <path d="M -7 -10 Q -8 -7 -8 -3" fill="none" stroke="#8d9bac" stroke-opacity=".48" stroke-width="1.7" stroke-linecap="round"/>
    </g>`;
    if (point.z < -0.05) back += cup;
    else front += cup;
  }
  return { back, front };
}

function glassesMarkup(config, yaw, pitch, uid) {
  const style = config.glasses;
  const angle = config.eyeStyle === 'glance' ? 0.405 : 0.35;
  const flat = config.material === 'flat', dark = getLuminance(config.color) < 0.32;
  const ink = dark ? (style === 'shades' ? '#7381ad' : '#fcfbf4') : '#101119';
  const color = style === 'tea' ? (dark ? '#ffb446' : '#89330e') : ink;
  const radius = BASE_R * 0.78 + 4;
  const left = projectSpherePoint(-angle, -0.03, radius, yaw, pitch);
  const right = projectSpherePoint(angle, -0.03, radius, yaw, pitch);
  const round = style === 'round' || (!flat && style === 'tea');
  const edge = round ? 17 : 20;
  const bridgeX = (left.x + right.x) * 0.5, bridgeY = (left.y + right.y) * 0.5;
  let markup = `<path d="M ${left.x + edge * left.scaleX} ${left.y - 3}
    Q ${bridgeX} ${bridgeY - 8} ${right.x - edge * right.scaleX} ${right.y - 3}"
    fill="none" stroke="${flat ? color : '#222a33'}" stroke-width="3.5" stroke-linecap="round"/>`;
  for (const [side, point] of [[-1, left], [1, right]]) {
    if (flat) {
      markup += `<g transform="translate(${point.x} ${point.y}) scale(${side * point.scaleX} 1)"
          fill="${style === 'shades' ? color : 'none'}" stroke="${color}" stroke-width="4">
        <path d="M ${edge} -3 h 7" stroke-linecap="round"/>
        ${round ? '<circle r="18"/>' : '<rect x="-20" y="-16" width="40" height="32" rx="9"/>'}
      </g>`;
      continue;
    }
    markup += `<g transform="translate(${point.x} ${point.y}) scale(${side * point.scaleX} 1)">
      <path d="M ${edge - 1} -3 L ${edge + 5} -7" stroke="#303946" stroke-width="3.2" stroke-linecap="round"/>
      ${round
        ? `<ellipse rx="18.3" ry="17.5" fill="#e9f5ff" fill-opacity=".12" stroke="#27313f" stroke-width="3.5"/>
           <path d="M 7 -12 Q 12 -10 14 -5" fill="none" stroke="#e4f3f8" stroke-opacity=".74" stroke-width="1.7" stroke-linecap="round"/>`
        : `<path d="M -16 -14 H 16 Q 23 -14 22 -7 L 19 8 Q 18 14 12 14 H -10 Q -15 14 -17 8 L -21 -6 Q -23 -14 -16 -14 Z"
              fill="url(#${uid}-visor)" stroke="#1c2531" stroke-width="2.3" stroke-linejoin="round"/>
           <path d="M 2 -9 H 14 Q 16 -9 17 -7" fill="none" stroke="#b9c8db" stroke-opacity=".6" stroke-width="1.8" stroke-linecap="round"/>`}
    </g>`;
  }
  return markup;
}

export function renderAccessories(dom, config, outline, yaw, pitch, hatLag, time, uid) {
  let back = '', front = '';
  const { radiusAt } = outline;
  if (config.headphones === 'studio' || config.headphones === 'frost') {
    ({ back, front } = headphonesMarkup(outline, yaw, pitch, config, time));
  }
  if (config.glasses !== 'none') front += glassesMarkup(config, yaw, pitch, uid);

  if (config.hat === 'beret') {
    const angle = -Math.PI / 2 - 0.29;
    const radius = radiusAt(angle);
    const x = CX + Math.cos(angle) * radius * 0.62 + yaw * 18;
    const y = CY + Math.sin(angle) * radius + 5 + pitch * 14;
    front += `<g transform="translate(${x} ${y}) rotate(${-11 + hatLag * 1.4})">
      <path d="M -42 3 C -44 -15 -26 -24 -4 -24 C 19 -24 38 -13 44 1 C 32 8 -24 11 -42 3 Z"
        fill="#b54b68" stroke="#642a40" stroke-width="2"/>
      <path d="M -41 2 C -21 6 22 2 42 -2 L 44 2 C 27 13 -23 14 -41 7 Z" fill="#823750"/>
      <path d="M -30 -9 C -19 -15 -8 -18 6 -17" fill="none" stroke="#eb9ab0" stroke-width="2.2" stroke-linecap="round"/>
      <path d="M -5 -22 Q -8 -29 -3 -29" fill="none" stroke="#823750" stroke-width="4" stroke-linecap="round"/>
    </g>`;
  } else if (config.hat === 'sprout') {
    const x = CX + yaw * 20, y = CY - radiusAt(-Math.PI / 2) + 5 + pitch * 15;
    front += `<g transform="translate(${x} ${y}) rotate(${hatLag * 2.2 + Math.sin(time * 3.2) * 5})">
      <path d="M 0 1 Q 3 -11 1 -22" fill="none" stroke="#397747" stroke-width="3.6" stroke-linecap="round"/>
      <path d="M 1 -14 C -11 -10 -23 -15 -23 -25 C -10 -27 -2 -22 1 -14 Z" fill="#77c976" stroke="#397747" stroke-width="1.6"/>
      <path d="M 1 -18 C 3 -30 12 -35 21 -33 C 22 -21 11 -15 1 -18 Z" fill="#a3d675" stroke="#397747" stroke-width="1.6"/>
      <path d="M -14 -22 Q -6 -18 0 -15 M 12 -27 Q 5 -22 1 -18" fill="none" stroke="#3a834e" stroke-opacity=".75" stroke-width="1.4" stroke-linecap="round"/>
    </g>`;
  } else if (config.hat === 'bowtie') {
    const x = CX + yaw * 24, y = CY + radiusAt(Math.PI / 2) - 8 + pitch * 12;
    front += `<g transform="translate(${x} ${y}) rotate(${hatLag * 0.8})">
      <path d="M -5 -4 L -21 -11 Q -25 -12 -25 -8 V 8 Q -25 12 -21 11 L -5 5 Z
               M 5 -4 L 21 -11 Q 25 -12 25 -8 V 8 Q 25 12 21 11 L 5 5 Z"
        fill="#c34f72" stroke="#78324c" stroke-width="2.3" stroke-linejoin="round"/>
      <path d="M -17 -4 L -4 -1 M 17 -4 L 4 -1" fill="none" stroke="#f8aabd" stroke-width="1.7" stroke-linecap="round"/>
      <rect x="-5.8" y="-6.2" width="11.6" height="12.4" rx="3.6" fill="#9f3d60" stroke="#78324c" stroke-width="1.5"/>
      <path d="M -2 -3 H 2" stroke="#e58ba6" stroke-width="1.7" stroke-linecap="round"/>
    </g>`;
  }

  dom.backAccessory.innerHTML = back;
  dom.frontAccessory.innerHTML = front;
}

export function renderHandsAndFX(dom, config, yaw, time) {
  const prop = config.prop !== 'none' ? config.prop : (config.state === 'coding' ? 'keyboard' : 'none');
  let pHtml = '';
  if (prop === 'coffee') {
    const cy = CY + 36 + Math.sin(time * 2.6) * 3.5;
    pHtml = `<g transform="translate(${(CX + 78 + yaw * 12).toFixed(1)}, ${cy.toFixed(1)})">
      <path d="M -6 -22 Q ${(-9 + Math.sin(time * 4) * 3).toFixed(1)} -30 -5 -38 M 4 -20 Q ${(7 + Math.cos(time * 4) * 3).toFixed(1)} -28 3 -36" fill="none" stroke="#9ca3af" stroke-width="2.2" stroke-linecap="round"/>
      <path d="M 13 -10 C 23 -10, 23 6, 13 6" fill="none" stroke="#1c1917" stroke-width="3.5"/>
      <rect x="-15" y="-16" width="28" height="28" rx="5" fill="#fffbeb" stroke="#1c1917" stroke-width="3"/>
      <ellipse cx="-16" cy="2" rx="9" ry="7.5" fill="#fff" stroke="#1c1917" stroke-width="2.8"/>
    </g>`;
  } else if (prop === 'keyboard') {
    const lTap = Math.abs(Math.sin(time * 18)) * 8, rTap = Math.abs(Math.cos(time * 18)) * 8;
    pHtml = `<g transform="translate(${(CX + yaw * 16).toFixed(1)}, ${CY + BASE_R + 22})">
      <rect x="-46" y="0" width="92" height="16" rx="6" fill="#272a35" stroke="#1c1917" stroke-width="2.6"/>
      <line x1="-34" y1="6" x2="34" y2="6" stroke="#94a3b8" stroke-width="3" stroke-dasharray="6 4" stroke-linecap="round"/>
      <ellipse cx="-24" cy="${(-6 + lTap).toFixed(1)}" rx="10" ry="7.5" fill="#fff" stroke="#1c1917" stroke-width="2.8"/>
      <ellipse cx="24" cy="${(-6 + rTap).toFixed(1)}" rx="10" ry="7.5" fill="#fff" stroke="#1c1917" stroke-width="2.8"/>
    </g>`;
  } else if (prop === 'wave') {
    pHtml = `<g transform="translate(${(CX + 88 + yaw * 10).toFixed(1)}, ${CY + 8}) rotate(${(Math.sin(time * 9) * 22).toFixed(1)})">
      <path d="M -8 6 C -14 -8, -4 -20, 4 -14 C 8 -22, 18 -16, 12 -4 C 20 -6, 22 6, 10 12 C 2 16, -6 14, -8 6 Z" fill="#fff" stroke="#1c1917" stroke-width="2.8"/>
    </g>`;
  }
  dom.handsProp.innerHTML = pHtml;

  let fx = '';
  if (config.state === 'thinking') {
    fx = `<g transform="translate(${CX + 68}, ${CY - 76 + Math.sin(time * 3) * 4})">
      <circle cx="-14" cy="22" r="4" fill="#fff" stroke="#1c1917" stroke-width="2"/>
      <circle cx="-5" cy="11" r="6.5" fill="#fff" stroke="#1c1917" stroke-width="2"/>
      <rect x="0" y="-18" width="46" height="28" rx="14" fill="#fff" stroke="#1c1917" stroke-width="2.2"/>
      <circle cx="14" cy="-4" r="2.6" fill="#1c1917"/><circle cx="23" cy="-4" r="2.6" fill="#1c1917"/><circle cx="32" cy="-4" r="2.6" fill="#1c1917"/>
    </g>`;
  } else if (config.state === 'vibe') {
    const y1 = (time * 28) % 36, y2 = (time * 28 + 18) % 36;
    fx = `<text x="${CX + 76}" y="${CY - 52 - y1}" font-size="20" opacity="${(1 - y1 / 36).toFixed(2)}">♪</text>
          <text x="${CX - 92}" y="${CY - 46 - y2}" font-size="18" opacity="${(1 - y2 / 36).toFixed(2)}">♫</text>`;
  } else if (config.state === 'sleepy') {
    const zy = (time * 18) % 34;
    fx = `<text x="${CX + 66 + zy * 0.4}" y="${CY - 58 - zy}" font-size="18" font-weight="800" fill="#64748b" opacity="${(1 - zy / 34).toFixed(2)}">Zzz</text>`;
  }
  dom.fxLayer.innerHTML = fx;
}
