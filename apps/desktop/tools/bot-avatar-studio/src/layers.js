import { BASE_R, CX, CY } from './shapes.js';
import { projectSpherePoint } from './rig3d.js';
import { getLuminance } from './materials.js';

export function renderFaceAndBlush(dom, config, yaw, pitch, blinkVal, time, uid) {
  const dark = getLuminance(config.color) < 0.28;
  const col = dark ? '#f8fafc' : '#1e1b18';
  const sr = BASE_R * 0.78;
  const lEye = projectSpherePoint(-0.34, -0.04, sr, yaw, pitch);
  const rEye = projectSpherePoint(0.34, -0.04, sr, yaw, pitch);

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
    const w = 9.5 * p.scaleX, h = 13.5 * open;
    if (happy || config.eyeStyle === 'arc') {
      const aw = 11 * p.scaleX, ah = happy ? 11 : 8;
      html += `<path d="M ${p.x - aw} ${p.y + 2} Q ${p.x} ${p.y - ah} ${p.x + aw} ${p.y + 2}" fill="none" stroke="${col}" stroke-width="3.6" stroke-linecap="round"/>`;
    } else if (sleepy) {
      const aw = 10 * p.scaleX;
      html += `<path d="M ${p.x - aw} ${p.y} Q ${p.x} ${p.y + 6} ${p.x + aw} ${p.y}" fill="none" stroke="${col}" stroke-width="3.2" stroke-linecap="round"/>`;
    } else if (config.eyeStyle === 'cyber') {
      const cw = 9 * p.scaleX;
      html += side === -1
        ? `<path d="M ${p.x - cw} ${p.y - 7 * open} L ${p.x + cw * 0.6} ${p.y} L ${p.x - cw} ${p.y + 7 * open}" fill="none" stroke="${col}" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>`
        : `<rect x="${p.x - cw * 0.8}" y="${p.y - 3}" width="${cw * 1.7}" height="5.5" rx="2" fill="${col}" opacity="${Math.sin(time * 8) > 0 ? 1 : 0.35}"/>`;
    } else if (config.eyeStyle === 'toonDot') {
      html += `<ellipse cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" rx="${(6.2 * p.scaleX).toFixed(1)}" ry="${(6.2 * open).toFixed(1)}" fill="${col}"/>
               <circle cx="${(p.x - 1.8 * p.scaleX).toFixed(1)}" cy="${(p.y - 2 * open).toFixed(1)}" r="${(1.8 * open).toFixed(1)}" fill="#fff"/>`;
    } else {
      html += `<ellipse cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" rx="${w.toFixed(1)}" ry="${h.toFixed(1)}" fill="${col}"/>`;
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
    if (config.state === 'thinking') { la = -14; ly = -5; ra = 12; ry = 2; }
    else if (config.state === 'coding') { la = 14; ra = -14; ly = 2; ry = 2; }
    else if (config.state === 'happy' || config.state === 'vibe') { ly = -4; ry = -4; }
    html += `<line x1="${-9.5 * lb.scaleX}" y1="0" x2="${9.5 * lb.scaleX}" y2="0" transform="translate(${lb.x.toFixed(1)}, ${(lb.y + ly).toFixed(1)}) rotate(${la})" stroke="${col}" stroke-width="3.2" stroke-linecap="round"/>
             <line x1="${-9.5 * rb.scaleX}" y1="0" x2="${9.5 * rb.scaleX}" y2="0" transform="translate(${rb.x.toFixed(1)}, ${(rb.y + ry).toFixed(1)}) rotate(${ra})" stroke="${col}" stroke-width="3.2" stroke-linecap="round"/>`;
  }
  dom.faceLayer.innerHTML = html;
}

export function renderAccessories(dom, config, getRadiusAt, yaw, pitch, hatLag, time, uid) {
  let back = '', front = '';
  const sr = BASE_R * 0.78;
  const toon = config.material === 'toon';
  const strokeAttr = toon ? 'stroke="#1c1917" stroke-width="2.8"' : 'stroke="rgba(0,0,0,0.18)" stroke-width="1.2"';

  if (config.headphones === 'studio') {
    const rTop = getRadiusAt(-Math.PI / 2), rL = getRadiusAt(Math.PI), rR = getRadiusAt(0);
    const lCup = projectSpherePoint(-Math.PI / 2, 0.02, rL + 4, yaw, pitch);
    const rCup = projectSpherePoint(Math.PI / 2, 0.02, rR + 4, yaw, pitch);
    const archY = CY - rTop - 11 + pitch * 14;
    const band = `M ${lCup.x.toFixed(1)} ${(lCup.y - 14).toFixed(1)} C ${(lCup.x - 6).toFixed(1)} ${(archY - 26).toFixed(1)}, ${(rCup.x + 6).toFixed(1)} ${(archY - 26).toFixed(1)}, ${rCup.x.toFixed(1)} ${(rCup.y - 14).toFixed(1)}`;
    front += `<path d="${band}" fill="none" stroke="#2d3139" stroke-width="9" stroke-linecap="round"/>`;

    const pulse = config.state === 'vibe' ? (1 + 0.12 * Math.sin(time * 12)) : 1;
    const glow = config.state === 'vibe' ? '#38bdf8' : '#e2e8f0';
    const cupSvg = (c) => {
      const w = (13 + Math.abs(c.z) * 5) * pulse, h = 25 * pulse;
      return `<g transform="translate(${c.x.toFixed(1)}, ${c.y.toFixed(1)})">
        <rect x="${(-w).toFixed(1)}" y="${(-h).toFixed(1)}" width="${(w * 2).toFixed(1)}" height="${(h * 2).toFixed(1)}" rx="${w.toFixed(1)}" fill="#252830" ${strokeAttr}/>
        <rect x="${(-w * 0.55).toFixed(1)}" y="${(-h * 0.65).toFixed(1)}" width="${(w * 1.1).toFixed(1)}" height="${(h * 1.3).toFixed(1)}" rx="${(w * 0.55).toFixed(1)}" fill="${glow}" opacity="${config.state === 'vibe' ? 0.9 : 0.35}"/>
      </g>`;
    };
    if (lCup.z < -0.05) back += cupSvg(lCup); else front += cupSvg(lCup);
    if (rCup.z < -0.05) back += cupSvg(rCup); else front += cupSvg(rCup);
  }

  if (config.glasses !== 'none') {
    const lG = projectSpherePoint(-0.35, -0.03, sr + 5, yaw, pitch);
    const rG = projectSpherePoint(0.35, -0.03, sr + 5, yaw, pitch);
    const br = projectSpherePoint(0, -0.06, sr + 6, yaw, pitch);
    if (config.glasses === 'round') {
      const rxL = 21 * lG.scaleX, rxR = 21 * rG.scaleX;
      front += `<ellipse cx="${lG.x.toFixed(1)}" cy="${lG.y.toFixed(1)}" rx="${rxL.toFixed(1)}" ry="20" fill="rgba(255,255,255,0.14)" stroke="#1f232b" stroke-width="3.4"/>
                <ellipse cx="${rG.x.toFixed(1)}" cy="${rG.y.toFixed(1)}" rx="${rxR.toFixed(1)}" ry="20" fill="rgba(255,255,255,0.14)" stroke="#1f232b" stroke-width="3.4"/>
                <path d="M ${(lG.x + rxL).toFixed(1)} ${lG.y.toFixed(1)} Q ${br.x.toFixed(1)} ${(br.y - 5).toFixed(1)} ${(rG.x - rxR).toFixed(1)} ${rG.y.toFixed(1)}" fill="none" stroke="#1f232b" stroke-width="3.2"/>`;
    } else {
      const wL = 24 * lG.scaleX, wR = 24 * rG.scaleX;
      front += `<rect x="${(lG.x - wL).toFixed(1)}" y="${(lG.y - 16).toFixed(1)}" width="${(wL * 2).toFixed(1)}" height="30" rx="9" fill="url(#${uid}-visor)" stroke="#111318" stroke-width="3"/>
                <rect x="${(rG.x - wR).toFixed(1)}" y="${(rG.y - 16).toFixed(1)}" width="${(wR * 2).toFixed(1)}" height="30" rx="9" fill="url(#${uid}-visor)" stroke="#111318" stroke-width="3"/>
                <line x1="${(lG.x + wL - 2).toFixed(1)}" y1="${(lG.y - 6).toFixed(1)}" x2="${(rG.x - wR + 2).toFixed(1)}" y2="${(rG.y - 6).toFixed(1)}" stroke="#111318" stroke-width="4.2"/>`;
    }
  }

  if (config.hat === 'beret') {
    const rTop = getRadiusAt(-Math.PI / 2 - 0.15);
    front += `<g transform="translate(${(CX - 12 + yaw * 18).toFixed(1)}, ${(CY - rTop + 4 + pitch * 14).toFixed(1)}) rotate(${(-13 + hatLag * 1.4).toFixed(1)})">
      <path d="M -52 8 C -56 -22, 24 -30, 56 2 C 42 12, -26 14, -52 8 Z" fill="#d9485f" stroke="#1c1917" stroke-width="${toon ? 3.2 : 1.5}"/>
      <path d="M -2 -21 Q 4 -31 10 -26" fill="none" stroke="#1c1917" stroke-width="3.5" stroke-linecap="round"/>
    </g>`;
  } else if (config.hat === 'sprout') {
    const rTop = getRadiusAt(-Math.PI / 2);
    front += `<g transform="translate(${(CX + yaw * 20).toFixed(1)}, ${(CY - rTop + 2 + pitch * 15).toFixed(1)}) rotate(${(hatLag * 2.2 + Math.sin(time * 3.2) * 5).toFixed(1)})">
      <path d="M 0 2 Q 2 -18 0 -28" fill="none" stroke="#3b7a37" stroke-width="3.8" stroke-linecap="round"/>
      <path d="M 0 -24 C -20 -34, -26 -14, 0 -16 Z" fill="#65c466" stroke="#265324" stroke-width="2"/>
      <path d="M 0 -26 C 20 -36, 26 -16, 0 -18 Z" fill="#7be07c" stroke="#265324" stroke-width="2"/>
    </g>`;
  } else if (config.hat === 'bowtie') {
    const rBot = getRadiusAt(Math.PI / 2);
    front += `<g transform="translate(${(CX + yaw * 24).toFixed(1)}, ${(CY + rBot - 4 + pitch * 12).toFixed(1)}) rotate(${(hatLag * 0.8).toFixed(1)})">
      <path d="M -24 -12 L -3 -2 L -24 12 Z M 24 -12 L 3 -2 L 24 12 Z" fill="#e11d48" ${strokeAttr}/>
      <rect x="-5.5" y="-6.5" width="11" height="11" rx="3.5" fill="#be123c" ${strokeAttr}/>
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
