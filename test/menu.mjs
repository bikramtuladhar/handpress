/**
 * The right-click menu in a real browser: style a block, style selected words, copy a style, phones only, save.
 * Same set-up as test/browser.mjs.   BASE=http://localhost:8787 node test/menu.mjs
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { signSession } from '../src/lib.js';
const BASE = process.env.BASE || 'http://localhost:8787', SHOTS = process.env.SHOTS;
const browser = await chromium.launch({ channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
const page = await ctx.newPage(), errors = [];
page.setDefaultTimeout(8000);
page.on('pageerror', e => errors.push(e.message));
page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.accept(); });
const f = page.frameLocator('iframe[name=ed-canvas]'), m = page.locator('.ed-menu');
const ready = () => page.waitForFunction(() => { const s = document.querySelector('.ed-shell'); return s && !s.classList.contains('ed-wait') && document.querySelector('.ed-layer, .ed-pagerow, .ed-lib'); });
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png` });
const b = t => m.getByRole('button', { name: t, exact: true });
const item = t => m.getByRole('menuitem', { name: t, exact: true });
const css = (l, p) => l.evaluate((n, p) => getComputedStyle(n).getPropertyValue(p), p);
const inline = l => l.evaluate(n => n.getAttribute('style') || '');
const away = async () => { await page.keyboard.press('Escape'); await m.waitFor({ state: 'detached' }); };
const selectWords = (l, words) => l.evaluate((n, words) => {
  const w = document.createTreeWalker(n, 4); let t;
  while ((t = w.nextNode())) { const i = t.data.indexOf(words); if (i >= 0) { n.focus(); const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + words.length); const s = getSelection(); s.removeAllRanges(); s.addRange(r); const b = r.getBoundingClientRect(), o = frameElement.getBoundingClientRect(), z = o.width / innerWidth; return { x: o.x + (b.x + b.width / 2) * z, y: o.y + (b.y + b.height / 2) * z }; } }   // the page is drawn zoomed out
}, words);
const rightOn = async (l, words) => { const at = await selectWords(l, words); await page.mouse.click(at.x, at.y, { button: 'right' }); };
await page.goto(BASE + '/'); await ready();
const h1 = f.locator('main h1'), p = f.locator('main h1 ~ p').first();

// a block; right on a word, which a Mac selects by itself: still the block's menu
const size = parseFloat(await css(h1, 'font-size'));
await h1.click({ button: 'right', position: { x: 30, y: 20 } });
await m.getByText('Heading: Bread, slowly').waitFor();
await shot('menu-block');
const hb = await h1.boundingBox(), mb = await m.boundingBox();
assert.ok(mb.y >= hb.y + hb.height || mb.y + mb.height <= hb.y || mb.x >= hb.x + hb.width || mb.x + mb.width <= hb.x, 'the menu leaves the block in sight');
await b('Size: more').click();
assert.ok(parseFloat(await css(h1, 'font-size')) > size);
await b('Italic').click(); assert.equal(await css(h1, 'font-style'), 'italic');
await b('Italic').click(); assert.equal(await css(h1, 'font-style'), 'normal');
await b('Bold').click(); assert.equal(await b('Bold').getAttribute('aria-pressed'), 'false', 'a bold heading can be made normal');
assert.equal(await css(h1, 'font-weight'), '400');
await b('Bold').click(); assert.ok(+await css(h1, 'font-weight') >= 600);
await b('Underline').click(); await b('Strike through').click();
assert.equal(await css(h1, 'text-decoration-line'), 'underline line-through');
await b('Strike through').click(); assert.equal(await css(h1, 'text-decoration-line'), 'underline');
await b('Align: centre').click(); assert.equal(await css(h1, 'text-align'), 'center');
await m.locator('select').selectOption({ label: 'Monospace' }); assert.match(await css(h1, 'font-family'), /monospace/);
await m.locator('.ed-look--c').first().locator('[data-v]').nth(2).click();
assert.match(await inline(h1), /(^|; ?)color: ?var\(--/);
await shot('menu-styled');
// copy the style to another block
await item('Copy style').click(); await m.waitFor({ state: 'detached' });
await p.click({ button: 'right' }); await item('Paste style').click();
for (const k of ['font-family', 'text-align', 'color', 'font-size', 'text-decoration-line']) assert.equal(await css(p, k), await css(h1, k), k);
await p.click({ button: 'right' }); await item('Clear styling').click(); assert.equal(await inline(p), '');
console.log('block: font, size, bold, colours, align, copy and clear a style ok');

// only the selected words, several changes in a row, in one span
await p.click();
await rightOn(p, 'two pastries');
await m.getByText('Selected words: “two pastries”').waitFor();
const own = parseFloat(await css(p, 'font-size'));
await b('Bold').click(); await b('Size: more').click(); await b('Size: more').click();
await m.locator('.ed-look--c').nth(1).locator('[data-v]').nth(2).click();
const span = p.locator('[data-s]');
assert.equal(await span.count(), 1); assert.equal(await span.textContent(), 'two pastries');
assert.ok(+await css(span, 'font-weight') >= 600); assert.equal(Math.round(parseFloat(await css(span, 'font-size')) - own), 2);
assert.match(await inline(span), /em; ?background-color: ?var\(--/);
await shot('menu-words');
await away();
await rightOn(p, 'two pastries');
assert.equal(await b('Bold').getAttribute('aria-pressed'), 'true', 'it knows what the words have');
await b('Italic').click(); assert.equal(await span.count(), 1, 'no span in a span');
await away();
console.log('selected words ok');

// a box, and phones only
await f.locator('main > section').nth(1).click({ button: 'right', position: { x: 5, y: 5 } });
assert.equal(await m.locator('select').count(), 0);
await b('Corners: more').click(); await b('Space inside: more').click();
assert.match(await inline(f.locator('main > section').nth(1)), /border-radius: ?4px/);
assert.ok(await m.evaluate(n => n.scrollWidth <= n.clientWidth), 'nothing sticks out');
await shot('menu-box'); await away();
await f.locator('main img').first().click({ button: 'right' }); await item('Replace picture').waitFor(); await b('Soft shadow').click(); await shot('menu-image'); await away();
await page.locator('[data-dev=phone]').click(); await page.waitForTimeout(400);
const was = await inline(h1);
await h1.click({ button: 'right' }); await m.getByText('apply to phones only').waitFor();
await b('Align: right').click(); assert.equal(await css(h1, 'text-align'), 'right'); assert.equal(await inline(h1), was);
await shot('menu-phone'); await away();
await page.locator('[data-dev=desktop]').click(); await page.waitForTimeout(400);
assert.equal(await css(h1, 'text-align'), 'center');
console.log('box, picture, phones only ok');

// undo, then save, and it is all in the file
await page.locator('.ed-bar button', { hasText: 'Undo' }).click(); await ready(); await page.locator('.ed-bar button', { hasText: 'Redo' }).click(); await ready();
await page.locator('.ed-bar button', { hasText: /^Save/ }).click();
await page.waitForFunction(() => [...document.querySelectorAll('.ed-bar button')].some(b => b.textContent === 'Save'), null, { timeout: 15000 });
const html = (await (await ctx.request.get(BASE + '/api/file?path=index.html')).json()).content;
assert.match(html, /<span data-s="" style="[^"]*font-weight: ?700[^"]*">two pastries<\/span>/);
assert.match(html, /<h1[^>]*style="[^"]*monospace[^"]*"[^>]*>Bread, slowly/);
assert.doesNotMatch(html, /ed-mark|<font/);
assert.deepEqual(errors, []);
console.log('save ok');
await browser.close();
