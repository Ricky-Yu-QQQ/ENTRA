import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { lensCenter } from './outlines.js';

// Work in units of one body radius. The same little studio lights stay fixed
// as the face, temples and ear cups turn away from the camera.
function finish(color, gloss = 0.12, opacity = 1) {
  return new T.ShaderMaterial({
    transparent: opacity < 1,
    depthWrite: opacity === 1,
    uniforms: {
      pigment: { value: new T.Color(color).convertLinearToSRGB() },
      gloss: { value: gloss },
      opacity: { value: opacity },
    },
    vertexShader: `
      varying vec3 vNormal;
      void main(){
        vNormal = normalMatrix*normal;
        gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.);
      }`,
    fragmentShader: `
      varying vec3 vNormal;
      uniform vec3 pigment;
      uniform float gloss, opacity;
      void main(){
        vec3 n = normalize(vNormal);
        float k = dot(n,normalize(vec3(-0.5,0.82,0.55)));
        float rim = pow(1.-abs(n.z),3.);
        float spot = max(0.,dot(n, normalize(vec3(-.42,.66,.62))));
        float strip = max(0.,dot(n,normalize(vec3(.85,.37,.35))));
        float shine = pow(spot,14.) + 0.28*pow(strip,20.) + 0.5*rim;
        vec3 c = pigment*(0.72+0.42*k) + gloss*shine*vec3(.93,.97,1.);
        gl_FragColor = vec4(c,opacity);
      }`,
  });
}
const ink = finish('#181920', 0.22);
const rubber = finish('#24232b', 0.115);
const pearl = finish('#eae8e4', 0.17);
const linen = finish('#b6b4b6', 0.14);
const steel = finish('#888998', 0.62);
const darkSteel = finish('#434450', 0.41);
const amber = finish('#ff702a', 0.32);

// Keep the same rig and silhouette in flat mode, with solid colour blocks
// instead of highlights that would move independently of the face.
const solid = (color) => new T.MeshBasicMaterial({ color, toneMapped: false });
const pigment = new T.Color();
function darkBody(color) {
  pigment.set(color).convertLinearToSRGB();
  return pigment.r * 0.2126 + pigment.g * 0.7152 + pigment.b * 0.0722 < 0.32;
}

// These are only the tiny hinge pins, headphone ports and rounded tube ends.
const ball = new T.SphereGeometry(1, 16, 10);

export function group(parent, x = 0, y = 0, z = 0) {
  const obj = new T.Group();
  obj.position.set(x, y, z);
  parent.add(obj);
  return obj;
}
function mesh(parent, geo, mat, x = 0, y = 0, z = 0) {
  const obj = new T.Mesh(geo, mat);
  obj.position.set(x, y, z);
  parent.add(obj);
  return obj;
}
function ellipse(parent, mat, x, y, z, w, h, d) {
  const obj = mesh(parent, ball, mat, x, y, z);
  obj.scale.set(w, h, d);
  return obj;
}
function box(parent, mat, x, y, z, w, h, d, r) {
  return mesh(parent, new RoundedBoxGeometry(w, h, d, 2, r), mat, x, y, z);
}
function tube(parent, mat, r, points, closed = false) {
  const curve = new T.CatmullRomCurve3(
    points.map((p) => new T.Vector3(...p)),
    closed,
  );
  const obj = mesh(parent, new T.TubeGeometry(curve, closed ? 96 : 36, r, 12, closed), mat);
  if (!closed) {
    for (const point of [points[0], points.at(-1)]) ellipse(parent, mat, ...point, r, r, r);
  }
  return obj;
}

export function eyes(head) {
  const ink = new T.MeshBasicMaterial();
  const capsule = new T.CapsuleGeometry(1, 2.35, 10, 32);
  const pair = [-1, 1].map((side) => {
    const anchor = group(head);
    anchor.rotation.y = side * 0.25;
    const pupil = mesh(anchor, capsule, ink);
    // The smile has its own high arch and rounded ends. Scaling the closed
    // eyelid makes its inside curve disappear in a 20 px portrait.
    const smile = group(anchor);
    tube(smile, ink, 0.065, [
      [-0.134, -0.064, 0], [-0.096, 0.027, 0], [0, 0.086, 0.004],
      [0.096, 0.027, 0], [0.134, -0.064, 0],
    ]);
    const sleep = group(anchor);
    tube(sleep, ink, 0.039, [
      [-0.125, 0.026, 0], [0, -0.043, 0.003], [0.125, 0.026, 0],
    ]);
    const cross = group(anchor);
    for (const a of [-1, 1])
      tube(cross, ink, 0.04, [[-0.092, 0.1 * a, 0], [0.092, -0.1 * a, 0]]);
    const brow = group(anchor, 0, 0.31, -0.021);
    tube(brow, ink, 0.027, [[-0.112, 0, 0], [0, 0.015, 0], [0.112, 0, 0]]);
    return { anchor, pupil, smile, sleep, cross, side, brow };
  });
  return (look, pose) => {
    ink.color.set(look.lightEyes || darkBody(look.color) ? '#fcfbf4' : '#101119');
    for (const { anchor, pupil, smile, sleep, cross, side, brow } of pair) {
      anchor.visible = !look.silhouette;
      anchor.position.set(side * pose.eyeX, 0, pose.faceZ);
      anchor.rotation.z = side * pose.slant;
      const open = pose.open * (side === 1 ? 1 - pose.wink : 1);
      const aperture = open * (1 + side * pose.asymmetry);
      const height = pose.eye * (look.glasses === 'none' ? aperture : Math.min(1, aperture));
      pupil.visible = pose.expression === 'oval';
      pupil.scale.set(pose.eye, Math.max(0.012, height), 0.068);
      smile.visible = pose.expression === 'smile';
      smile.scale.setScalar(look.glasses === 'none' ? 1 : 0.86);
      sleep.visible = pose.expression === 'sleep';
      cross.visible = pose.expression === 'cross';
      brow.visible = look.brows === 'raised' || look.brows === 'focused';
      brow.position.y = look.glasses === 'none' ? 0.31 : 0.417;
      brow.rotation.z = side * (look.brows === 'focused' ? 0.41 : -0.28);
    }
  };
}

// A polished bevel picks up a long softbox reflection as the head turns.
// The lens is a separate surface so the eyes remain solid behind the glass.
function eyewearFinish(style, lens) {
  const tea = style === 'tea';
  const shades = style === 'shades';
  const clear = lens && !shades;
  return new T.ShaderMaterial({
    transparent: clear,
    depthWrite: !clear,
    side: lens ? T.DoubleSide : T.FrontSide,
    defines: { ...(lens && { LENS: 1 }), ...(tea && { AMBER: 1 }), ...(shades && { SHADES: 1 }) },
    vertexShader: `
      varying vec3 n;
      varying vec2 p;
      void main() {
        n = normalMatrix * normal;
        p = position.xy / vec2(0.30, 0.29);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec3 n;
      varying vec2 p;
      float band(float d, float width, float fade) {
        return 1.0 - smoothstep(width, width + fade, abs(d));
      }
      void main() {
        vec3 normal = normalize(n);
        float top = smoothstep(-1.0, 1.0, p.y);
        #ifdef LENS
          float u = p.x - p.y * 0.58 + normal.x * 0.36 + normal.y * 0.19;
          float streak = band(u + 0.69, 0.085, 0.10) + 0.55 * band(u + 0.97, 0.013, 0.048);
          float shine = streak * smoothstep(0.04, 0.68, p.y) + 0.25 * band(u - 0.62, 0.03, 0.32);
          #ifdef SHADES
            vec3 c = mix(vec3(0.11, 0.14, 0.24), vec3(0.026, 0.032, 0.069), top);
            c += vec3(0.12, 0.16, 0.24) * smoothstep(0.12, 0.31, p.y + p.x * 0.13) * top;
            gl_FragColor = vec4(c + vec3(0.38, 0.42, 0.50) * shine, 1.);
          #else
            #ifdef AMBER
              vec3 tint = vec3(1., 0.80, 0.51);
            #else
              vec3 tint = vec3(0.63, 0.85, 1.);
            #endif
            float edge = smoothstep(0.59, 1.05, length(p));
            gl_FragColor = vec4(mix(tint, vec3(1.), min(1., shine * 1.55 + top * 0.25)),
                0.024 + 0.051 * top + 0.19 * edge + 0.59 * shine);
          #endif
        #else
          vec3 light = normalize(vec3(-0.46, 0.72, 0.6));
          float k = max(0., dot(normal, light));
          vec3 r = reflect(vec3(0., 0., -1.), normal);
          float gloss = band(r.y - 0.77, 0.04, 0.17) * max(0., 1. - abs(r.x + 0.35));
          gloss += 0.42 * band(r.x - 0.91, 0.01, 0.12);
          gloss += 0.48 * band(p.x + 0.42 + r.x * 0.32, 0.035, 0.34) * smoothstep(0.32, 1., p.y);
          #ifdef AMBER
            vec3 base = mix(vec3(0.79, 0.36, 0.079), vec3(0.30, 0.11, 0.045), top);
          #else
            vec3 base = vec3(0.085, 0.093, 0.125) + vec3(0.055, 0.057, 0.063) * top;
          #endif
          gl_FragColor = vec4(base * (0.43 + k * 0.84) + 0.19 * pow(k, 12.) + 0.46 * gloss, 1.);
        #endif
      }`,
  });
}

function glasses(head, style, flat) {
  const frame = group(head);
  const round = style === 'round';
  const shaded = style === 'shades';
  const acetate = flat ? solid('#101119') : eyewearFinish(style, false);
  const pin = flat ? null : finish(style === 'tea' ? '#ffde89' : '#d5d6df', 0.6);
  const bevel = 0.014;
  const contour = (inset) => {
    const power = round ? 1 : shaded ? 0.58 : 0.49;
    const signed = (v) => Math.sign(v) * Math.abs(v) ** power;
    return Array.from({ length: 80 }, (_, i) => {
      const a = (i * Math.PI) / 40;
      const y = signed(Math.sin(a));
      const x = signed(Math.cos(a)) * (shaded ? 1 + y * 0.115 : 1);
      return new T.Vector2(x * (0.316 - inset), y * ((round ? 0.316 : 0.286) - inset));
    });
  };
  const cut = round ? 0.046 : 0.062;
  const outline = new T.Shape(contour(flat ? -bevel : 0));
  if (!flat || !shaded) outline.holes.push(new T.Path(contour(flat ? cut + bevel : cut).reverse()));
  const rimGeometry = new T.ExtrudeGeometry(outline, {
    depth: 0.046, bevelEnabled: !flat, bevelSegments: 4, bevelThickness: bevel, bevelSize: bevel,
  });
  rimGeometry.translate(0, 0, -0.023);
  const paneGeometry = flat ? null : new T.ShapeGeometry(new T.Shape(contour(cut - 0.008)));
  const lens = flat ? null : eyewearFinish(style, true);
  const bridge = lensCenter - 0.277;
  tube(frame, style === 'tea' && !flat ? pin : acetate, 0.032, [
    [-bridge, 0.038, 0.046], [0, 0.076, 0.058], [bridge, 0.038, 0.046],
  ]);
  for (const side of [-1, 1]) {
    const rim = group(frame, side * lensCenter, 0, 0);
    rim.rotation.y = side * 0.16;
    mesh(rim, rimGeometry, acetate);
    if (!flat) {
      mesh(rim, paneGeometry, lens).renderOrder = 1;
      box(rim, acetate, side * 0.318, 0.071, -0.008, 0.115, 0.097, 0.082, 0.032);
      ellipse(rim, pin, side * 0.334, 0.071, 0.037, 0.023, 0.014, 0.009);
    }
    tube(rim, acetate, 0.034, [
      [side * 0.341, 0.07, -0.026],
      [side * 0.469, 0.079, -0.19],
      [side * (0.923 - lensCenter), 0.077, -0.57],
      [side * (0.975 - lensCenter), 0.03, -1.08],
    ]);
  }
  return { frame, acetate };
}

function headphones(head, pale, flat) {
  const set = group(head);
  const shell = flat ? solid(pale ? '#fff4d9' : '#414665') : pale ? pearl : finish('#393b47', 0.225);
  const pad = flat ? solid(pale ? '#a6add2' : '#17182b') : pale ? linen : rubber;
  const edge = pale ? steel : darkSteel;
  const band = group(set);
  // Cross section of a padded headband swept along a half ellipse.
  function strap(y, r, depth, mat) {
    const path = [];
    for (let i = 0; i <= 32; i++) {
      const a = (Math.PI * i) / 32;
      path.push([Math.cos(a) * r, Math.sin(a) * (r + 0.042) + y, 0]);
    }
    const strip = tube(band, mat, depth, path);
    strip.scale.z = 2.05;
  }
  if (flat) strap(0.045, 1.124, 0.073, pale ? pad : shell);
  else {
    strap(0.045, 1.102, 0.059, pad);
    strap(0.045, 1.165, 0.039, shell);
  }
  for (const side of [-1, 1]) {
    const cup = group(set, side * 1.062, -0.024, 0);
    cup.rotation.z = -side * 0.087;
    cup.rotation.y = -side * 0.18;
    cup.scale.x = side;
    if (flat) {
      box(cup, pad, -0.07, 0, 0, 0.26, 0.78, 0.61, 0.13);
      box(cup, shell, 0.121, 0, 0, 0.255, 0.666, 0.55, 0.125);
      continue;
    }
    box(cup, edge, 0.063, 0.302, 0, 0.087, 0.365, 0.143, 0.036);
    box(cup, shell, 0.066, 0.427, 0, 0.122, 0.141, 0.216, 0.054);
    // Separate cushions, acoustic seal, metal trim and outer shell.
    box(cup, pad, -0.074, 0, 0, 0.254, 0.76, 0.59, 0.126);
    box(cup, pad, -0.063, 0, 0, 0.25, 0.748, 0.58, 0.12);
    box(cup, edge, 0.059, 0, 0, 0.076, 0.667, 0.536, 0.037);
    box(cup, shell, 0.128, 0, 0, 0.217, 0.662, 0.545, 0.107);
    box(cup, shell, 0.2, 0, 0, 0.1, 0.532, 0.43, 0.049);
    box(cup, amber, 0.116, 0.205, 0.268, 0.06, 0.1, 0.031, 0.015);
    for (const dx of [-0.042, 0.042]) {
      const mark = ellipse(cup, pale ? darkSteel : pearl, 0.251, 0.012, dx, 0.006, 0.073, 0.021);
      mark.rotation.x = 0.23;
    }
    for (let i = -1; i <= 1; i++) ellipse(cup, ink, 0.125, -0.148 + i * 0.039, 0.273, 0.01, 0.01, 0.007);
  }
  return set;
}

function wardrobe(head, flat) {
  const frames = new Map();
  const gear = new Map();
  return (look, pose) => {
    if (look.glasses !== 'none' && !frames.has(look.glasses))
      frames.set(look.glasses, glasses(head, look.glasses, flat));
    if (look.gear !== 'none' && !gear.has(look.gear))
      gear.set(look.gear, headphones(head, look.gear === 'frost', flat));
    for (const [id, { frame, acetate }] of frames) {
      frame.visible = id === look.glasses;
      if (!frame.visible) continue;
      frame.position.z = pose.faceZ + 0.106;
      if (flat) {
        const dark = darkBody(look.color);
        const lightInk = id === 'shades' ? '#7381ad' : '#fcfbf4';
        acetate.color.set(id === 'tea' ? (dark ? '#ffb446' : '#89330e') : (dark ? lightInk : '#101119'));
      }
    }
    for (const [id, obj] of gear) {
      obj.visible = id === look.gear;
      if (!obj.visible) continue;
      obj.scale.set(pose.span, Math.max(0.94, pose.height), 1);
      obj.rotation.z = pose.lag * 0.42;
    }
  };
}

export function accessories(head) {
  const plain = group(head), lit = group(head);
  let drawPlain, drawLit;
  return (look, pose) => {
    const empty = look.gear === 'none' && look.glasses === 'none';
    plain.visible = !empty && look.material === 'flat';
    lit.visible = !empty && look.material !== 'flat';
    if (empty) return;
    if (plain.visible) {
      drawPlain ??= wardrobe(plain, true);
      drawPlain(look, pose);
    } else {
      drawLit ??= wardrobe(lit, false);
      drawLit(look, pose);
    }
  };
}
