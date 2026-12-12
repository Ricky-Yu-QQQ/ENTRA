import * as T from 'three';
import { RAY_COUNT } from '../bot-avatar-studio/src/shapes.js';
import { profiles, outline } from './outlines.js';

const nonRound = profiles.slice(1);

// Upload each silhouette once. The skin and every fibre use identical weights,
// including when a second transition interrupts the first.
function contours(geometry, roots, Attribute) {
  const radii = nonRound.map(() => new Float32Array(roots.length / 3));
  for (let i = 0, j = 0; i < roots.length; i += 3, j++) {
    const a = (1 + Math.atan2(-roots[i + 1], roots[i]) / (2 * Math.PI)) * RAY_COUNT;
    const k = Math.floor(a);
    for (let n = 0; n < nonRound.length; n++) {
      const ring = outline(nonRound[n]);
      radii[n][j] = T.MathUtils.lerp(ring[k % RAY_COUNT], ring[(k + 1) % RAY_COUNT], a - k) - 1;
    }
  }
  for (let offset = 0; offset < radii.length; offset += 4) {
    const size = Math.min(4, radii.length - offset);
    const data = new Float32Array(size * roots.length / 3);
    for (let i = 0; i < data.length; i++) data[i] = radii[offset + i % size][Math.floor(i / size)];
    geometry.setAttribute('contour' + offset, new Attribute(data, size));
  }
}

function fibres(count) {
  const g = new T.InstancedBufferGeometry();
  g.setAttribute(
    'position',
    new T.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, -1, 0.55, 0, 1, 0.55, 0, 0, 1, 0], 3),
  );
  g.setIndex([0, 1, 2, 2, 1, 3, 2, 3, 4]);
  const roots = new Float32Array(count * 3);
  const tufts = new Float32Array(count * 4);
  let seed = 72;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  // Shared curl gives nearby hairs a common direction. Break up the comb
  // pattern with variations in length, colour and individual flyaways.
  for (let i = 0; i < count; i++) {
    const z = random() * 2 - 1,
      a = random() * 2 * Math.PI,
      r = Math.sqrt(1 - z * z);
    const x = Math.cos(a) * r,
      y = Math.sin(a) * r;
    roots.set([x, y, z], i * 3);
    const flow =
      Math.sin(8 * x + 4 * z) +
      Math.sin(10 * y - 3 * x) +
      0.42 * Math.sin(22 * x + 16 * y + 9 * z) +
      0.23 * Math.cos(42 * y + 39 * x);
    const angle = -1.35 + flow * 1.5 + (random() - 0.5) * 2.8;
    const length = 0.41 + random() * 0.74 + (random() < 0.04 ? random() * 0.74 : 0);
    tufts.set([Math.cos(angle), Math.sin(angle), length, random()], i * 4);
  }
  g.setAttribute('root', new T.InstancedBufferAttribute(roots, 3));
  g.setAttribute('tuft', new T.InstancedBufferAttribute(tufts, 4));
  contours(g, roots, T.InstancedBufferAttribute);
  g.instanceCount = count;
  return g;
}

const vertexShader = `
attribute vec4 contour0, contour4;
attribute float contour8;
uniform vec4 shape, shape4;
uniform float shape8;
uniform float pile, width, eyeSize, eyeX, aperture, glasses, headset, oval, fillLight, softness;
uniform vec3 dye;
varying vec3 shade;
#ifdef FIBRE
  attribute vec3 root;
  attribute vec4 tuft;
#endif
void main() {
  #ifndef FIBRE
    vec3 root = position;
  #endif
  float delta = dot(contour0,shape) + dot(contour4,shape4) + contour8*shape8;
  vec3 p = vec3(root.xy*(1.0 + delta*dot(root.xy,root.xy)), root.z);
  vec3 n = normalize(normalMatrix * vec3(root.xy*(1.0-delta),root.z));
  float diffuse = dot(n,normalize(vec3(-0.53,0.8,0.58)));
  float rim = pow(1.0 - abs(n.z), 2.6);
  float key = smoothstep(-0.86,1.15,diffuse);
  float ao = 1.0, trim = 1.0;
  if (root.z > 0.0) {
    vec2 uv = vec2(abs(p.x),p.y);
    vec2 eye = uv-vec2(eyeX,-0.012);
    float face = length(eye/vec2(eyeSize, eyeSize*1.78*aperture+0.02));
    trim = mix(0.26,1.0,smoothstep(0.92,1.35,face));
    ao -= oval * 0.31 * (1.0-smoothstep(0.66,1.45,face));
    float ring = abs(length(uv-vec2(eyeX,-0.055))-0.303);
    ao -= glasses*0.24*(1.0-smoothstep(0.0,0.115,ring));
  }
  ao -= headset*0.44*smoothstep(0.69,0.97,abs(root.x))*(1.0-smoothstep(0.18,0.57,abs(root.y)));
  float light = mix(0.60+0.48*key, 1.09, fillLight);
  float sheen = 0.16*pow(key,4.0) + rim*(0.2 + 0.10*n.y);
  vec4 view = modelViewMatrix * vec4(p,1.);
  #ifdef FIBRE
    float t = position.y;
    vec3 tangent = vec3(tuft.xy,0.);
    tangent -= dot(tangent,root)*root;
    vec3 bend = normalMatrix * tangent;
    vec3 direction = n*(0.92-0.36*t) + bend*(0.3+0.48*t);
    view.xyz += direction * pile * tuft.z * t * trim;
    vec2 side = normalize(vec2(direction.y,-direction.x) + vec2(0.0001));
    view.xy += side * position.x * width * (1.0-0.79*t);
    light *= mix(0.80 + 0.19*tuft.w + 0.18*t, 0.94 + 0.10*tuft.w + 0.085*t, softness);
    sheen += (tuft.w-0.51)*0.09 + 0.065*t;
  #else
    light *= 1.0-pile*mix(1.23,0.45,softness);
  #endif
  vec3 shadow = mix(vec3(.78,.77,.97),vec3(1.),mix(key,1.0,fillLight));
  sheen = sheen * (1.0 - fillLight) + 0.042 * softness * key;
  shade = max(vec3(0.),mix(dye * light * shadow,vec3(1.),sheen) * ao);
  if (pile == 0.0) shade = dye;
  gl_Position = projectionMatrix * view;
}`;

// SwiftShader issues a draw for each instance. Pack the reduced software
// preview into one buffer to avoid tens of thousands of very small draws.
function batch(g) {
  const packed = new T.BufferGeometry();
  const count = g.instanceCount;
  const indices = new Uint32Array(count * g.index.count);
  const vertices = g.attributes.position.count;
  for (let i = 0; i < indices.length; i++) {
    indices[i] = Math.floor(i / g.index.count) * vertices + g.index.array[i % g.index.count];
  }
  packed.setIndex(new T.BufferAttribute(indices, 1));
  for (const [key, attr] of Object.entries(g.attributes)) {
    const values = new Float32Array(count * vertices * attr.itemSize);
    for (let i = 0; i < count; i++) {
      const chunk = attr.isInstancedBufferAttribute
        ? attr.array.subarray(i * attr.itemSize, (i + 1) * attr.itemSize)
        : attr.array;
      const offset = i * vertices * attr.itemSize;
      for (let j = 0; j < vertices * attr.itemSize; j += chunk.length) values.set(chunk, offset + j);
    }
    packed.setAttribute(key, new T.BufferAttribute(values, attr.itemSize));
  }
  return packed;
}

export function coat(group, count, software) {
  const uniforms = {
    shape: { value: new T.Vector4(0, 0, 0, 0) },
    shape4: { value: new T.Vector4() },
    shape8: { value: 0 },
    dye: { value: new T.Color() },
    fillLight: { value: 0 },
    softness: { value: 0 },
    pile: { value: 0 },
    width: { value: 0 },
    eyeSize: { value: 0 },
    eyeX: { value: 0 },
    oval: { value: 1 },
    aperture: { value: 0 },
    glasses: { value: 0 },
    headset: { value: 0 },
  };
  function add(geometry, fibre) {
    const mesh = new T.Mesh(
      geometry,
      new T.ShaderMaterial({
        uniforms,
        defines: fibre ? { FIBRE: 1 } : {},
        side: fibre ? T.DoubleSide : T.FrontSide,
        vertexShader,
        fragmentShader: 'varying vec3 shade; void main(){gl_FragColor = vec4(shade,1.0);}',
      }),
    );
    mesh.frustumCulled = false;
    group.add(mesh);
    return mesh;
  }
  const ball = software ? new T.SphereGeometry(1, 64, 48) : new T.SphereGeometry(1, 128, 96);
  contours(ball, ball.attributes.position.array, T.BufferAttribute);
  add(ball, false);
  let fur;
  return ({ color, material, glasses, gear }, pose, size) => {
    const pile = { long: 0.125, short: 0.055, flat: 0 }[material];
    if (pile && !fur) {
      const strands = fibres(count);
      fur = add(software ? batch(strands) : strands, true);
    }
    // The roots are uniformly shuffled. A smaller prefix covers list-sized
    // portraits without pushing preview-resolution geometry through the GPU.
    const visible = size <= 128 ? Math.min(count, software ? 3400 : 9000) : count;
    if (fur) {
      fur.visible = !!pile;
      if (software) fur.geometry.setDrawRange(0, fur.geometry.index.count * visible / count);
      else fur.geometry.instanceCount = visible;
    }
    const dye = uniforms.dye.value.set(color).convertLinearToSRGB();
    const peak = Math.max(dye.r, dye.g, dye.b);
    const low = Math.min(dye.r, dye.g, dye.b);
    // Tiny portraits resolve whole tufts into one pixel. Keep the shadow
    // colour close to the swatch and limit flyaways at the silhouette.
    const softness = 1 - T.MathUtils.smoothstep(size, 192, 640);
    uniforms.softness.value = softness;
    uniforms.fillLight.value = pile ? 0.27 + 0.42 * softness : 0;
    if (pile) {
      // Expand chroma around the brightest channel, preserving hue and
      // limiting the boost on already saturated colours.
      const strength = T.MathUtils.smoothstep(peak - low, 0.04, 0.46);
      dye.addScalar(-peak).multiplyScalar(1 + strength * low * (1 - 0.86 * softness)).addScalar(peak);
      dye.multiplyScalar(1 + 0.35 * strength * (1 - peak));
    }
    uniforms.shape.value.fromArray(pose.weights);
    uniforms.shape4.value.fromArray(pose.weights, 4);
    uniforms.shape8.value = pose.weights[8];
    uniforms.pile.value = pile * (1 - 0.26 * softness);
    uniforms.width.value = (material === 'long' ? 0.0044 : 0.0036) * Math.sqrt(80000 / visible);
    uniforms.eyeSize.value = pose.eye;
    uniforms.eyeX.value = pose.eyeX;
    uniforms.oval.value = pose.expression === 'oval' ? 1 : 0;
    uniforms.aperture.value = pose.expression === 'oval' ? pose.open : 0.57;
    uniforms.glasses.value = glasses !== 'none' ? 1 : 0;
    uniforms.headset.value = ['night', 'frost'].includes(gear) ? 1 : 0;
  };
}
