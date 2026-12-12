import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { tricks, trickIds, TrickPlayer } from './tricks.js';
import { Motion, states } from './motion.js';

const motion = new Motion({ shape: 'orb', material: 'long', glasses: 'none', gear: 'night' });
const step = (n) => {
  for (let i = 0; i < n; i++) motion.step(1 / 120);
  return motion.pose;
};
motion.setState('spin');
assert(step(112).yaw > 1);
assert(Math.abs(step(150).yaw - 2 * Math.PI) < 0.01);
motion.setState('morph');
assert(step(69).weights[0] > 0.99);
motion.setState('error');
step(15);
motion.setState('idle');
assert(step(120).weights.every((x) => Math.abs(x) < 0.001));
assert.throws(() => motion.setState('missing'), RangeError);

for (const state of ['sleep', 'error']) {
  motion.setState(state);
  step(120);
  for (let n = 0; n < 1400; n++) {
    const pose = step(1);
    assert(Math.abs(pose.sy / pose.sx - 1) < 0.016);
    assert.equal(motion.tricks.active, null);
  }
}

const sampler = new TrickPlayer(() => 0.25);
const take = () => {
  sampler.next();
  return sampler.active;
};
const first = trickIds.map(take);
const second = trickIds.map(take);
assert.deepEqual(new Set(first), new Set(trickIds));
assert.deepEqual(new Set(second), new Set(trickIds));
assert.notEqual(first.at(-1), second[0]);
sampler.select(['nod']);
assert.equal(take(), 'nod');
sampler.select([]);
assert.equal(sampler.active, null);
sampler.step(30, 'orb');
assert.equal(sampler.active, null);

motion.setState('working');
motion.tricks.enabled = false;
for (const id of trickIds) {
  motion.tricks.play(id);
  const middle = step(Math.floor(tricks[id].seconds * 60));
  assert.equal(motion.tricks.active, id);
  assert.equal(motion.state, 'working');
  assert(
    Object.values(middle)
      .flat()
      .every((v) => typeof v === 'string' || Number.isFinite(v)),
  );
  const restored = step(240);
  assert.equal(motion.tricks.active, null);
  assert(
    Math.abs(restored.tilt) < 0.05 &&
      Math.abs(restored.yaw - motion.pivot) < 0.4 &&
      Math.abs(restored.pitch) < 0.3,
  );
  assert.equal(motion.look.shape, 'orb');
}
motion.tricks.enabled = true;
motion.tricks.select(['flip']);
motion.tricks.interval = 'often';
motion.setState('working');
step(245);
assert.equal(motion.tricks.active, 'flip');
motion.setState('error');
assert.equal(motion.tricks.active, null);
assert.equal(step(1).expression, 'cross');

const demo = new URL('./build/Bot-Studio.html', import.meta.url);
const glance = new Motion({ shape: 'orb', material: 'flat', glasses: 'none', gear: 'none' });
const idle = glance.pose;
assert(idle.yaw > 0.35 && idle.pitch < -0.15 && idle.tilt > 0.4);
glance.pointer = { x: -0.7, y: 0.3 };
const following = glance.step(0, true);
assert(following.yaw < 0 && following.pitch > 0);
glance.pointer = { x: 0, y: 0 };
glance.setState('working');
assert(glance.step(0, true).pitch > 0);
glance.setState('idle');
assert.equal(glance.step(0, true).yaw, idle.yaw);
async function verify(engine, mobile) {
  const browser = await engine.launch();
  const errors = [];
  const label = engine.name() + (mobile ? '-phone' : '-desktop');
  try {
    const page = await browser.newPage({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 720 },
      isMobile: mobile,
      hasTouch: mobile,
      deviceScaleFactor: mobile ? 2 : 1,
    });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    page.on('request', (r) => {
      if (/^https?:/.test(r.url())) errors.push(r.url());
    });
    page.setDefaultTimeout(15000);
    await page.goto(demo.href);
    await page.waitForFunction(() => window.botStudio && document.querySelector('#bot').width >= 400);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const press = async (name) => (mobile ? button(name).tap() : button(name).click());
    const look = () => page.evaluate(() => window.botStudio.getLook());
    const getState = () => page.evaluate(() => window.botStudio.getState());
    const frame = () =>
      page
        .locator('#sizes canvas')
        .last()
        .evaluate((c) => c.toDataURL());
    const capture = async (part) =>
      page.screenshot({ path: fileURLToPath(new URL('./build/' + label + '-' + part + '.png', import.meta.url)) });
    const initial = await look();
    assert.equal(await page.getByRole('group', { name: '眼睛' }).count(), 0);
    assert.equal(initial.material, 'flat');
    assert.deepEqual(await page.locator('#material button').allTextContents(), ['短绒', '长绒', '纯色']);
    assert.deepEqual(await page.locator('#gear button').evaluateAll((buttons) => buttons.map((b) => b.title)),
      ['不戴配饰', '石墨耳机', '奶白耳机']);
    assert(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          document.querySelector('#actions').getBoundingClientRect().bottom <= innerHeight,
      ),
    );
    await capture('open');
    await press('暂停动画');
    const still = await frame();
    await press('深色背景');
    assert.equal(await frame(), still);
    await press('浅色背景');
    await press('小蓝');
    assert.equal((await look()).material, 'long');
    await press('纯色');
    await press('纯色斜望');
    assert.deepEqual(await look(), initial);
    await press('黑色圆框');
    await press('奶白耳机');
    const pair = await look();
    assert.equal(pair.glasses, 'round');
    assert.equal(pair.gear, 'frost');
    assert.notEqual(await frame(), still);
    await capture('options');
    const icons = () => page.locator('#glasses img, #gear img').evaluateAll((items) => items.map((item) => item.src));
    const flatIcons = await icons();
    assert.equal(flatIcons.length, 5);
    await press('短绒');
    assert.equal((await look()).material, 'short');
    assert((await icons()).every((src, i) => src !== flatIcons[i]));
    await press('纯色');
    assert.deepEqual(await look(), pair);
    assert.deepEqual(await icons(), flatIcons);
    await press('石墨耳机');
    assert.equal((await look()).gear, 'night');
    await press('长绒');
    assert.equal((await look()).material, 'long');
    await press('圆方');
    assert.equal((await look()).shape, 'squircle');
    await press('随机搭配');
    await press('重置');
    assert.deepEqual(await look(), initial);
    await page.evaluate(() => scrollTo(0, 0));
    await press('继续动画');
    await press('放大预览');
    await press('退出放大');
    for (const [id, name] of Object.entries(states)) {
      await press(name);
      assert.equal(await getState(), id);
    }
    await press('连续演示');
    await page.waitForFunction(() => window.botStudio.getState() === 'thinking');
    await press('停止演示');
    assert.equal(await getState(), 'idle');
    const bot = page.locator('#bot');
    if (mobile) await bot.tap();
    else {
      const r = await bot.boundingBox(),
        x = r.x + r.width / 2,
        y = r.y + r.height / 2;
      await press('执行');
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + r.width * 0.38, y, { steps: 5 });
      await page.mouse.up();
      assert.equal(await getState(), 'idle');
      await bot.click();
      const pending = page.waitForEvent('download');
      await press('导出 PNG');
      const image = await readFile(await (await pending).path());
      assert.equal(image.toString('ascii', 1, 4), 'PNG');
      assert.equal(image.readUInt32BE(16), 1536);
      assert.equal(image.readUInt32BE(20), 1536);
    }
    await press('动作库');
    await press('清空');
    assert(await button('随机来一个').isDisabled());
    const select = async (name) => page.getByRole('checkbox', { name }).check();
    await select('点点头');
    await press('1–2 秒');
    await press('执行');
    const active = () => page.evaluate(() => window.botStudio.getTrick());
    await page.waitForFunction(() => window.botStudio.getTrick() === 'nod');
    assert.equal(await getState(), 'working');
    await press('休眠');
    assert.equal(await active(), null);
    const toggle = page.getByRole('switch', { name: '随机动作' });
    await toggle.click();
    await toggle.click();
    assert.equal(await getState(), 'sleep');
    assert.equal(await active(), null);
    await press('思考');
    await press('预览前空翻');
    assert.equal(await getState(), 'thinking');
    assert.equal(await active(), 'flip');
    await press('出错');
    assert.equal(await active(), null);
    await press('执行');
    await press('随机来一个');
    assert.equal(await active(), 'nod');
    await capture('library');
    await page.reload();
    await page.waitForFunction(() => window.botStudio && document.querySelector('#bot').width >= 400);
    assert.deepEqual(await page.evaluate(() => window.botStudio.getPool()), ['nod']);
    await press('动作库');
    assert.equal(await button('1–2 秒').getAttribute('aria-pressed'), 'true');
    await press('全选');
    await press('3–6 秒');
    await press('外观');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await button('继续动画').waitFor();
    await press('布丁');
    assert.equal((await look()).glasses, 'round');
    await capture('glasses');
    await press('完成');
    await press('暂停动画');
    await capture('smile');
    assert.deepEqual(errors, []);
    console.log(label + ' OK');
  } finally {
    await browser.close();
  }
}
await verify(webkit, true);
await verify(chromium, false);
