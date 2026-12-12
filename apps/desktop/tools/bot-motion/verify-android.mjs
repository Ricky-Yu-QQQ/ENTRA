import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

// Exercise the asset that actually shipped in the APK, including its CSP,
// serialization boundary, alpha channel and the small-size drawing path.
const html = execFileSync('unzip', ['-p', process.argv[2], 'assets/avatars.html'], { encoding: 'utf8' });
const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 796 } });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.route('**/*', (route) => {
    if (route.request().url() === 'https://avatar.invalid/') return route.fulfill({ contentType: 'text/html', body: html });
    errors.push(route.request().url());
    return route.abort();
  });
  await page.goto('https://avatar.invalid/');
  const result = await page.evaluate(async () => {
    const sheet = document.createElement('canvas');
    sheet.width = 984;
    sheet.height = 780;
    document.body.appendChild(sheet);
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#16171b';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    ctx.fillStyle = '#eef0f4';
    ctx.textAlign = 'center';
    ctx.font = '16px system-ui';
    const base = { shape: 'orb', accessory: 'none', glasses: 'none', material: 'plush', brows: 'none', eyes: 'large' };
    const render = (request) => window.renderAvatar(JSON.parse(JSON.stringify(request)));
    const bitmap = async (request) => {
      const png = render(request);
      if (!png.startsWith('iVBOR')) throw new Error('Missing PNG');
      const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
      return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    };
    const samples = [
      ['纯色 · 斜望', '#1d8cff', { eyes: 'glance', material: 'flat' }],
      ['长绒 · 斜望', '#1d8cff', { eyes: 'glance' }],
      ['戴眼镜', '#ffaf36', { eyes: 'glance', glasses: 'round', material: 'flat' }],
      ['斜望 · 执行中', '#1d8cff', { eyes: 'glance', material: 'flat' }, 'working'],
      ['圆框 · 笑眼', '#ffaf36', { eyes: 'classic', glasses: 'round' }, 'success'],
      ['茶色方框', '#89ccff', { glasses: 'tea', accessory: 'frost' }],
      ['短绒', '#d7b3ff', { material: 'short', accessory: 'headphones', shape: 'squircle' }],
      ['纯色 · 墨镜', '#6cd9a3', { material: 'flat', shape: 'ears', glasses: 'shades' }],
      ['思考', '#89ccff', {}, 'thinking'],
      ['完成', '#89ccff', {material: 'flat'}, 'success'],
      ['出错', '#89ccff', {}, 'error'],
      ['休眠', '#89ccff', {}, 'sleep'],
    ];
    const ratios = [];
    for (const [i, [label, color, delta, state = 'idle']] of samples.entries()) {
      const request = { key: String(i), size: 256, design: { ...base, ...delta }, state, color, animate: false };
      const image = await bitmap(request);
      const x = (i % 4) * 246;
      const y = Math.floor(i / 4) * 260;
      const side = 232 * image.width / request.size;
      ctx.drawImage(image, x + 123 - side / 2, y + 114 - side / 2, side, side);
      ctx.fillText(label, x + 123, y + 234);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 256;
      const context = canvas.getContext('2d');
      const margin = (request.size - image.width) / 2;
      context.drawImage(image, margin, margin);
      const pixels = context.getImageData(0, 0, 256, 256).data;
      if (pixels[3] || !pixels[(128*256 + 128)*4 + 3]) throw new Error('Incorrect alpha channel');
      if (delta.eyes === 'glance' && delta.material === 'flat' && !delta.glasses) {
        // Solid ink on blue. Locate the eyes independently of WebGL antialiasing.
        let count = 0, xSum = 0, ySum = 0;
        for (let j = 0; j < pixels.length; j += 4) {
          if (pixels[j + 3] < 250 || pixels[j + 2] > 50) continue;
          count++;
          xSum += (j / 4) % 256;
          ySum += Math.floor(j / 1024);
        }
        if (count < 300) throw new Error('Missing glance eyes');
        if (state === 'idle' && (xSum / count < 144 || ySum / count > 110)) throw new Error('Expected upward glance');
        if (state === 'working' && ySum / count < 134) throw new Error('Expected downward gaze while working');
      }
      let row = 0, column = 0;
      for (let j = 0; j < 256; j++) {
        row += Number(pixels[(128*256 + j)*4+3] > 127);
        column += Number(pixels[(j*256+128)*4+3] > 127);
      }
      ratios.push(column / row);
      image.close();
    }
    // Sample below the eyes, where the dark roots can wash out the tint at composer size.
    const compact = await bitmap({ key: 'tint', size: 80, design: base, state: 'idle', color: '#79bdff', animate: false });
    const sample = document.createElement('canvas').getContext('2d');
    sample.drawImage(compact, 0, 0);
    compact.close();
    const patch = sample.getImageData(30, 51, 20, 7).data;
    let red = 0, blue = 0;
    for (let i = 0; i < patch.length; i += 4) {
      red += patch[i];
      blue += patch[i + 2];
    }
    const tint = { blue: blue / (patch.length / 4), chroma: (blue - red) / (patch.length / 4) };
    const old = { key: 'legacy', size: 80, design: base, state: 'idle', color: '#1d8cff', animate: false };
    // Measure from the centre to the exposed bottom of the head. The
    // headband and ear cups must fit in the transparent outer margin.
    for (const material of ['short', 'plush', 'flat']) {
      let bare;
      for (const accessory of ['none', 'headphones', 'frost']) {
        const image = await bitmap({ ...old, key: material + accessory, design: { ...base, material, accessory } });
        const n = image.width;
        const probe = new OffscreenCanvas(n, n).getContext('2d');
        probe.drawImage(image, 0, 0);
        image.close();
        const pixels = probe.getImageData(0, 0, n, n).data;
        let radius = 0, extent = 0;
        for (let i = 0; i < n * n; ++i) {
          if (pixels[i * 4 + 3] < 128) continue;
          const x = i % n - n / 2, y = Math.floor(i / n) - n / 2;
          if (x === 0) radius = Math.max(radius, y + 1);
          extent = Math.max(extent, Math.abs(x + 0.5), Math.abs(y + 0.5));
        }
        if (accessory === 'none') bare = radius;
        else if (bare < 33 || Math.abs(radius - bare) > 2 || extent <= old.size / 2 || extent >= n / 2 - 1)
          throw new Error(`Bad headset framing: ${material} ${accessory} ${bare} ${radius} ${extent}`);
      }
    }
    const idle = render(old);
    if (render({ ...old, state: 'blink' }) === idle || render(old) !== idle)
      throw new Error('Blink did not restore the cached idle pose');
    const light = await bitmap({ ...old, key: 'light-eyes', lightEyes: true });
    sample.clearRect(0, 0, 80, 80);
    sample.drawImage(light, 0, 0);
    light.close();
    const face = sample.getImageData(40, 8, 30, 31).data;
    let white = 0;
    for (let i = 0; i < face.length; i += 4) {
      if (face[i] > 235 && face[i + 1] > 235 && face[i + 2] > 225 && face[i + 3] > 250) white++;
    }
    if (white < 24) throw new Error('Missing light theme eyes');
    if (render(old) !== idle) throw new Error('Light theme eye color leaked into dark portrait');
    for (const eyes of ['arc', 'glance', 'sparkle', 'classic']) {
      if (render({ ...old, key: eyes, design: { ...base, eyes } }) !== idle) throw new Error('Unexpected legacy eye style');
    }
    // A shared scene can paint flat and lit bots in alternating list rows.
    // Measure solid interiors only, leaving room for antialiased edges.
    const outfit = { ...base, glasses: 'shades', accessory: 'headphones' };
    let flatFrame;
    for (const material of ['flat', 'plush', 'flat']) {
      const request = { ...old, size: 256, key: 'gear-' + material, design: { ...outfit, material } };
      const image = await bitmap(request);
      const ctx = new OffscreenCanvas(256, 256).getContext('2d');
      const margin = (request.size - image.width) / 2;
      ctx.drawImage(image, margin, margin);
      image.close();
      const pixels = ctx.getImageData(0, 0, 256, 256).data;
      let lenses = 0, cups = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] !== 255) continue;
        const rgb = (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2];
        if (rgb === 0x101119) lenses++;
        if (rgb === 0x414665) cups++;
      }
      if (material === 'flat') {
        if (lenses < 2400 || cups < 900) throw new Error('Expected solid shades and ear cups');
        const png = render(request);
        if (flatFrame && png !== flatFrame) throw new Error('Flat accessories changed after rendering plush');
        flatFrame = png;
      } else if (lenses > 100 || cups > 100) throw new Error('Flat accessories leaked into plush');
    }
    const plain = { ...base, material: 'flat', glasses: 'round' };
    const plainFrame = render({ ...old, key: 'plain', design: plain });
    for (const accessory of ['sprout', 'antenna', 'beret', 'bowtie']) {
      for (const material of ['smooth', 'toon', 'flat']) {
        const design = { ...plain, accessory, material };
        if (render({ ...old, key: accessory + material, design }) !== plainFrame)
          throw new Error('Unexpected retired accessory or finish');
      }
    }
    // At composer size, the blue opening under each smile must still be
    // lighter than both rounded ends and the top of the arch.
    const smile = await bitmap({ ...old, key: 'smile', state: 'success', design: { ...base, material: 'flat' } });
    sample.clearRect(0, 0, 20, 20);
    sample.imageSmoothingQuality = 'high';
    sample.drawImage(smile, 0, 0, 20, 20);
    smile.close();
    const pixels = sample.getImageData(0, 0, 20, 20).data;
    const level = (x, y) => pixels[(20 * y + x) * 4 + 2];
    for (const x of [8, 13]) {
      const edges = Math.max(level(x - 1, 10), level(x + 1, 10), level(x, 9));
      if (level(x, 10) - edges < 55) throw new Error('Flattened smile at 20 px');
    }
    const live = { key: 'live', size: 80, design: base, state: 'working', color: '#89ccff', animate: true };
    let now = performance.now();
    performance.now = () => now;
    const first = render(live);
    now += 16;
    const shared = first === render(live);
    now += 49;
    const moving = first !== render(live);
    // Compare identical clocks for longer than the maximum 'often' gap.
    // Only the active run should differ when spins are enabled.
    const glance = { ...base, material: 'flat', eyes: 'glance', tricks: ['twirl'] };
    for (const state of ['idle', 'working', 'idle']) {
      let different = false;
      for (let i = 0; i < 22; i++) {
        now += 150;
        const frame = (speed) => render({ ...live, key: state + speed, state, design: { ...glance, trickInterval: speed } });
        if (frame('often') !== frame('off')) different = true;
      }
      if (different !== (state === 'working')) throw new Error('Unexpected glance motion in ' + state);
    }
    return { ratios, tint, shared, moving };
  });
  // The swatch is #79bdff (blue 255, blue minus red 134). Keep shading shallow and avoid oversaturation.
  assert(result.tint.blue > 235 && result.tint.chroma > 135 && result.tint.chroma < 155, JSON.stringify(result.tint));
  assert(result.shared);
  assert(result.moving);
  assert(result.ratios.slice(-2).every((value) => Math.abs(value - 1) < 0.05));
  assert.deepEqual(errors, []);
  await mkdir(new URL('./build/', import.meta.url), { recursive: true });
  await page.locator('canvas').screenshot({ path: new URL('./build/android-portraits.png', import.meta.url).pathname });
  console.log('APK renderer passed', result);
} finally {
  await browser.close();
}
