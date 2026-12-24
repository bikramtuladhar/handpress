/**
 * The workspace in a real browser, on a computer, tablet and phone: page in the middle, pages / layers / blocks on the left,
 * properties on the right. Sections, tools, dragging, forms, AI on the selection, new pages, save.
 * Same set-up as test/browser.mjs (which edits in the page itself, as on a site that forbids frames).
 *   BASE=http://localhost:8787 node test/workspace.mjs
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { signSession } from '../src/lib.js';
const BASE = process.env.BASE || 'http://localhost:8787', SHOTS = process.env.SHOTS;
const browser = await chromium.launch({ channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
await ctx.addInitScript(() => {
  if (origin === 'null') return;                         // the locked frame of a version not live yet
  let hooks;                                          // the example's own hooks, plus the two this test needs
  Object.defineProperty(window, 'EDITOR_HOOKS', { get: () => hooks, set: v => { hooks = { ...v, forms: {}, newPage: d => d.body.setAttribute('data-new', '') }; } });
});
// a stand-in for the helper's page: it keeps what the editor sends it
await ctx.route('http://127.0.0.1:4117/**', r => r.fulfill({ contentType: 'text/html', body: `<p>Agent</p><script>got = []; addEventListener('message', e => got.push(e.data)); parent.postMessage({ handpress: 1, type: 'ready' }, '*')</script>` }));
const page = await ctx.newPage(), errors = [];
page.setDefaultTimeout(8000);
page.on('pageerror', e => errors.push(e.message));
page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.accept(); });
const f = page.frameLocator('iframe[name=ed-canvas]');
const ready = () => page.waitForFunction(() => { const s = document.querySelector('.ed-shell'); return s && !s.classList.contains('ed-wait') && document.querySelector('.ed-layer, .ed-pagerow, .ed-lib'); });
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png` });
const tab = t => page.locator('.ed-tabs button', { hasText: t }).click();
const tool = t => page.locator('.ed-tools button', { hasText: t }).click();
const pick = t => page.locator('.ed-pick', { hasText: t }).click();
const right = t => page.locator('.ed-right label', { hasText: t });
const sections = () => f.locator('main > section').evaluateAll(a => a.map(n => n.dataset.e));
const save = async () => {
  await page.locator('.ed-bar button', { hasText: /^Save/ }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.ed-bar button')].some(b => b.textContent === 'Save'), null, { timeout: 15000 });
  await ready();
};
const drag = async (from, to, fx, fy, tx, ty) => {
  const a = await from.boundingBox(), b = await to.boundingBox();
  await page.mouse.move(a.x + fx, a.y + fy); await page.mouse.down();
  await page.mouse.move(a.x + fx + 10, a.y + fy + 12, { steps: 3 });
  await page.mouse.move(b.x + tx, ty < 0 ? b.y + b.height + ty : b.y + ty, { steps: 8 }); await page.mouse.up();
};

await page.goto(BASE + '/'); await ready();
await page.locator('.ed-welcome button', { hasText: 'Open the guide' }).click();
await page.locator('.ed-drawer summary', { hasText: 'Let AI do it' }).click();
await page.locator('.ed-drawer button', { hasText: 'Close' }).click();
assert.equal(await page.locator('.ed-welcome').count(), 0, 'the welcome shows once');
await f.locator('main h1').click();
assert.equal(await f.locator('.ed-item').isVisible(), true);
await shot('workspace');

// an empty section goes in on the line between two sections, and AI fills it
const at = await f.locator('main > section').nth(1).boundingBox();
await page.mouse.move(at.x + 200, at.y - 20); await page.mouse.move(at.x + 220, at.y + 2, { steps: 3 });
await f.locator('.ed-plus button').click();
await shot('sections');
await pick('Empty section');
assert.equal(await f.locator('main > section').nth(1).locator('[data-e-box]').count(), 1);
// AI: each request goes to the Agent, with what is selected and how much may change
const sent = async text => { let m; for (let i = 0; i < 60 && !m; i++) { await page.waitForTimeout(100); m = await page.frames().find(x => /:4117/.test(x.url()))?.evaluate(t => got.find(g => g.text === t), text).catch(() => null); } assert.ok(m, 'sent: ' + text); return m; };
const askAi = async (text, mode, go) => {
  if (mode) await page.locator('.ed-askai button', { hasText: mode }).click();
  await page.locator('.ed-askai textarea').fill(text); await page.locator('.ed-askai .ed-btn', { hasText: go || 'Go' }).click();
  const m = await sent(text); await page.locator('.ed-agent button', { hasText: 'Close' }).click(); return m;
};
let m = await askAi('three facts', null, 'Fill');
assert.match(m.task, /Add this inside the selected element/);
assert.equal(m.selection.key, await f.locator('main > section').nth(1).locator('[data-e-box]').getAttribute('data-e'));
await f.locator('main h1').click();
m = await askAi('kinder', 'Its words'); assert.match(m.task, /only the words/); assert.equal(m.selection.name, 'Heading: Bread, slowly');
m = await askAi('darker', 'Its look'); assert.match(m.task, /only how the selected element itself looks/);
await f.locator('main h1').click(); await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
m = await askAi('two columns', 'Everything inside'); assert.match(m.task, /everything inside it, and nothing outside/); assert.notEqual(m.selection.name, 'Heading: Bread, slowly');
m = await askAi('a map', 'Add below'); assert.match(m.task, /directly after the selected one/);
assert.equal(await page.locator('.ed-bar button', { hasText: /^Save/ }).innerText(), 'Save (1)', 'asking changes nothing by itself');
console.log('empty section, AI requests go to the Agent ok');
// the box, by hand
await f.locator('main > section').nth(1).locator('[data-e-box]').click();
await page.locator('.ed-drawer button, .ed-right button', { hasText: 'Edit HTML' }).first().click();
const code = page.locator('.ed-code'); await code.fill((await code.inputValue()).replace(/>[^<]*<\/(\w+)>\s*$/, '><div data-e="i900"><h2 data-e="t900">Redesigned</h2><p data-e="t901">Text</p></div></$1>'));
await page.locator('.ed-modal button', { hasText: 'Apply' }).click();
const title = f.locator('h2', { hasText: 'Redesigned' });
assert.equal(await title.count(), 1);

// the text tool; every pause in typing is an undo step, and undo keeps what came before
await tool('Text');
const tb = await title.boundingBox();
await page.mouse.click(tb.x + 40, tb.y + tb.height - 2);
await page.keyboard.type('Typed here'); await page.waitForTimeout(900);
await page.keyboard.type(' and more'); await page.waitForTimeout(900);
await page.keyboard.press('Escape'); await page.keyboard.press('Meta+z');
await f.locator('p', { hasText: /^Typed here$/ }).waitFor();
await ready();

// layers: drag, rename, hide
const before = await sections();
await tab('Layers');
const rows = page.locator('.ed-layer').filter({ hasText: /^Section/ });
await drag(rows.nth(0), rows.nth(2), 80, 15, 90, -3);
assert.notDeepEqual(await sections(), before);
await title.click({ position: { x: 20, y: 10 } }); await page.keyboard.press('Escape');
await page.locator('.ed-layer[aria-selected=true] .ed-layer__name').dblclick();
await page.keyboard.type('My title'); await page.keyboard.press('Enter');
const row = page.locator('.ed-layer', { hasText: 'My title' });
await row.hover(); await row.locator('.ed-eye').click(); assert.equal(await title.isVisible(), false);
await row.locator('.ed-eye').click(); await title.waitFor();

// a block from the list lands where it is dropped; then free moving with the mouse and the arrows
await tab('Add');
await drag(page.locator('.ed-lib button', { hasText: 'Quote' }).first(), title, 20, 10, 60, -3);
assert.equal(await title.evaluate(n => /BLOCKQUOTE|FIGURE/.test(n.nextElementSibling.tagName)), true);
await title.click({ position: { x: 20, y: 10 } }); await page.keyboard.press('Escape');
await page.locator('.ed-right summary', { hasText: 'Position' }).click();
await page.locator('.ed-seg button', { hasText: 'Moves freely' }).click();
const g = await f.locator('.ed-grip').boundingBox();
await page.mouse.move(g.x + 5, g.y + 5); await page.mouse.down(); await page.mouse.move(g.x + 65, g.y + 45, { steps: 4 }); await page.mouse.up();
const moved = await title.evaluate(n => parseFloat(n.style.translate));
assert.ok(moved > 50); await page.keyboard.press('ArrowRight');
assert.equal(await title.evaluate(n => parseFloat(n.style.translate)), moved + 1);

// the phone view styles phones only
await page.locator('.ed-devices button', { hasText: 'Phone' }).click();
await page.locator('[data-prop=font-size] .ed-num').fill('22'); await page.keyboard.press('Tab');
assert.match(await f.locator('style[data-ed-css]').evaluate(n => n.textContent), /max-width:700px[^]*font-size:22px/);
await page.locator('.ed-devices button', { hasText: 'Desktop' }).click();
console.log('text tool, undo, layers, drag from the list, free moving, phone styles ok');

// a form, its fields and what it says after sending
await tool('Form'); await pick('Contact form');
const form = f.locator('form[data-form]');
await form.locator('label', { hasText: 'Message' }).click();
await right('Kind of answer').locator('select').selectOption('select');
await right('Choices').locator('textarea').fill('Morning\nEvening & night'); await page.keyboard.press('Tab');
assert.deepEqual((await form.locator('select option').allTextContents()).slice(1), ['Morning', 'Evening & night']);
await page.locator('.ed-right summary', { hasText: /^Form$/ }).click();
await right('Shown with each').locator('input').fill('Workshop'); await page.keyboard.press('Tab');
assert.equal(await form.getAttribute('data-form'), 'Workshop');
await shot('form');
await save();
const saved = await (await page.request.get(BASE + '/?' + Date.now())).text();
assert.match(saved, /data-form="Workshop"/); assert.match(saved, /Redesigned/);
assert.doesNotMatch(saved, /ed-current|--ed-z|contenteditable/);
console.log('form and save ok');

// a new page
const name = 'W' + Date.now().toString(36);
await tab('Pages'); await page.locator('.ed-left button', { hasText: 'New page' }).click();
await page.locator('.ed-modal input').fill(name); await page.locator('.ed-modal button', { hasText: 'Make a draft' }).click();
await page.waitForURL(new RegExp(name, 'i'), { timeout: 15000 }); await ready();
assert.equal(await f.locator('body[data-new]').count(), 1, 'the newPage hook ran');
assert.equal(await f.locator('.ed-item').isVisible(), false, 'nothing selected, no menu');
await f.locator('[data-e-canvas]').click(); await pick('Empty section');
assert.equal(await f.locator('main > section').count(), 1);
console.log('new page ok');

// Narrow windows: the same editor, with its panels opened from a tab bar.
for (const [width, height] of [[820, 1100], [390, 844]]) {
  await page.setViewportSize({ width, height });
  await page.goto(BASE + '/'); await ready();
  const nav = t => page.locator('.ed-nav button', { hasText: t }).click();
  for (const t of ['Pages', 'Layers', 'Add']) { await nav(t); assert.equal(await page.locator('.ed-left').isVisible(), true); }
  await page.locator('.ed-sheet-x').click();
  assert.equal(await page.locator('.ed-left').isVisible() || await page.locator('.ed-right').isVisible(), false);
  await f.locator('main h1').click();
  await nav('Edit'); assert.match(await page.locator('.ed-crumbs').textContent(), /Heading/);
  assert.equal(await page.locator('.ed-seg button', { hasText: 'All screens' }).getAttribute('aria-pressed'), 'true');
  await nav('Ask AI'); assert.equal(await page.locator('.ed-askai textarea').evaluate(n => n === document.activeElement), true);
  await shot('narrow-' + width);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'nothing sticks out');
}
console.log('tablet and phone ok');
assert.deepEqual(errors, []);
await browser.close();
