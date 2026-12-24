/**
 * Pages that are not published yet, in a real browser: a new page is a draft until Save, a draft can wait
 * while other edits go out, and Claude's version can be taken over and changed by hand. Set-up as in browser.mjs.
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict'; import fs from 'node:fs';
import { signSession } from '../src/lib.js';
const BASE = process.env.BASE, SITE = process.env.SITE_ROOT, LOG = process.env.MOCK_LOG, SHOTS = process.env.SHOTS;
const saves = () => (fs.readFileSync(LOG, 'utf8').match(/^COMMIT /gm) || []).length, on = f => fs.existsSync(SITE + f), read = f => fs.readFileSync(SITE + f, 'utf8');
const browser = await chromium.launch({ channel: 'chrome' }), ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
const page = await ctx.newPage(), errors = []; page.setDefaultTimeout(12000);
page.on('pageerror', e => errors.push(e.message)); page.on('dialog', d => { if (d.type() === 'alert') errors.push(d.message()); d.accept(); });
const f = page.frameLocator('iframe[name=ed-canvas]'), bar = page.locator('.ed-bar'), left = page.locator('.ed-left'), box = page.locator('.ed-modal');
const at = p => page.waitForFunction(p => { const w = document.querySelector('iframe[name=ed-canvas]')?.contentWindow; return w?.document.documentElement?.classList.contains('ed-on') && (w.location.pathname + w.location.search) === p; }, p, { timeout: 20000 });
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/draft-${n}.png` });
const type = async (loc, t) => { await loc.click(); await page.keyboard.press('Meta+a'); await page.keyboard.type(t); };
const save = () => bar.getByRole('button', { name: /^Save \(/ }).click();
const make = async (name, copy) => { await left.getByRole('tab', { name: 'Pages' }).click(); await left.getByRole('button', { name: '+ New page' }).click(); await box.locator('input').fill(name); if (copy) await box.locator('select').selectOption('copy'); await box.getByRole('button', { name: 'Make a draft' }).click(); };
const D = n => `/api/draft?page=${n}.html`, status = re => page.locator('.ed-status', { hasText: re }).waitFor();
const start = saves();

await page.goto(BASE + '/about'); await at('/about');
await make('Tour', true); await at(D('tour'));
await status(/Draft: only you see this page/);
await type(f.locator('h1'), 'On tour'); await f.locator('footer').click({ position: { x: 2, y: 2 } });
assert.equal(await f.locator('link[rel=stylesheet]').evaluateAll(n => n.every(l => l.sheet)), true, 'its styles load');
await page.reload(); await at(D('tour')); assert.equal(await f.locator('h1').innerText(), 'On tour', 'kept over a reload');
await bar.getByRole('button', { name: 'Undo', exact: true }).click(); await page.waitForTimeout(400); await at(D('tour')); assert.notEqual(await f.locator('h1').innerText(), 'On tour');
await bar.getByRole('button', { name: 'Redo', exact: true }).click(); await page.waitForTimeout(400); await at(D('tour')); assert.equal(await f.locator('h1').innerText(), 'On tour');
await left.getByRole('tab', { name: 'Pages' }).click(); await left.getByText('draft', { exact: true }).waitFor(); await shot('page');
assert.equal(saves(), start); assert.equal(on('tour.html'), false); assert.equal((await page.request.get(BASE + '/tour')).status(), 404, 'visitors do not see it');
console.log('new page is a draft ok');

// a change elsewhere goes out, the draft waits
await left.getByTitle('/', { exact: true }).click(); await at('/');
await type(f.locator('h1'), 'Fresh bread'); await f.locator('footer').click({ position: { x: 2, y: 2 } });
await save(); await box.getByText('Tour (/tour)').waitFor(); assert.equal(await box.locator('input').isChecked(), false); await shot('publish');
await box.getByRole('button', { name: 'Publish' }).click(); await page.waitForTimeout(1500); await at('/');
assert.equal(saves(), start + 1); assert.match(read('index.html'), /Fresh bread/); assert.equal(on('tour.html'), false);
await left.getByRole('tab', { name: 'Pages' }).click(); await left.getByTitle('/tour').click(); await at(D('tour'));
assert.equal(await f.locator('h1').innerText(), 'On tour', 'still there, with its edits');
await type(f.locator('h1'), 'On tour in March'); await f.locator('footer').click({ position: { x: 2, y: 2 } });
await save(); assert.equal(await box.locator('input').isChecked(), true); await box.getByRole('button', { name: 'Publish' }).click();
await page.waitForTimeout(1500); await at('/tour');
assert.equal(saves(), start + 2); assert.match(read('tour.html'), /On tour in March/); assert.doesNotMatch(read('tour.html'), /<base|blob:|data-ed-|contenteditable/);
console.log('a draft waits, then is published ok');

// delete a draft
await make('Oops'); await at(D('oops')); await left.getByRole('tab', { name: 'Pages' }).click();
await left.getByRole('button', { name: /^Delete the draft/ }).click(); await at('/'); assert.equal(await left.getByTitle('/oops').count(), 0);

// Claude's version, taken over: a changed page, a new one, styles, a script and a logo, all shown on the canvas
await page.evaluate(async () => {
  const site = await (await fetch('/api/agent')).json(), dir = site.dir, shas = {}, text0 = {};
  for (const x of site.files) { shas[x.path] = x.sha; text0[x.path] = await (await fetch('/api/agent/blob?sha=' + x.sha)).text(); }
  const index = text0[dir + 'index.html'].replace('Fresh bread', 'Claude’s bread'), files = [
    { path: dir + 'index.html', content: index }, { path: dir + 'march.html', content: index.replace('Claude’s bread', 'March') },
    { path: dir + 'style.css', content: text0[dir + 'style.css'] + '\nh1{color:rgb(1, 2, 3)}h1::after{content:url(yt.svg)}' }, { path: dir + 'yt.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>' }];
  await new Promise(ok => { const r = indexedDB.open('ed-agent', 1); r.onupgradeneeded = () => r.result.createObjectStore('u'); r.onsuccess = () => { const t = r.result.transaction('u', 'readwrite'); t.objectStore('u').put({ dir, files, text0, shas, mine: [], page: 'index.html', site: { dir, media: [], rules: '', globals: [], textPages: [], text: Object.keys(text0) } }, 'site'); t.oncomplete = () => { r.result.close(); ok(); }; }; });
});
await page.reload(); await page.locator('.ed-agent-help').getByRole('button', { name: 'Edit it first' }).click();
await at(D('index')); assert.match(await f.locator('h1').innerText(), /Claude’s bread/); assert.equal(await page.locator('.ed-agent-view').count(), 0);
const look = () => f.locator('h1').evaluate(n => [getComputedStyle(n).color, getComputedStyle(n, '::after').content.slice(0, 18)]);
assert.deepEqual(await look(), ['rgb(1, 2, 3)', 'url("data:image/sv'], 'its styles and its logo');
await type(f.locator('h1'), 'Our bread'); await f.locator('footer').click({ position: { x: 2, y: 2 } });
await left.getByRole('tab', { name: 'Pages' }).click(); await left.getByTitle('/about').click(); await at(D('about')); await shot('claude');
assert.equal(saves(), start + 2, 'nothing published yet');
await save(); await box.locator('input').check(); await box.getByRole('button', { name: 'Publish' }).click(); await page.waitForTimeout(1500); await at('/about');
assert.equal(saves(), start + 3); assert.match(read('index.html'), /Our bread/); assert.match(read('march.html'), /March/); assert.match(read('style.css'), /rgb\(1, 2, 3\)/); assert.ok(on('yt.svg'));

// your own unfinished draft stays one when Claude's work is published
await make('Mine'); await at(D('mine'));
await page.evaluate(async () => {
  const site = await (await fetch('/api/agent')).json(), dir = site.dir, shas = {}, text0 = {};
  for (const x of site.files) { shas[x.path] = x.sha; text0[x.path] = await (await fetch('/api/agent/blob?sha=' + x.sha)).text(); }
  const mine = [{ path: 'mine.html', content: JSON.parse(localStorage['ed-draft']).made['mine.html'].html }], files = [{ path: dir + 'about.html', content: text0[dir + 'about.html'].replace(/(<h1[^>]*>)[^<]*/, '$1About, by Claude') }];
  await new Promise(ok => { const r = indexedDB.open('ed-agent', 1); r.onsuccess = () => { const t = r.result.transaction('u', 'readwrite'); t.objectStore('u').put({ dir, files, text0, shas, mine, page: 'about.html', site: { dir, media: [], rules: '', globals: [], textPages: [], text: Object.keys(text0) } }, 'site'); t.oncomplete = () => { r.result.close(); ok(); }; }; });
});
await page.reload(); await page.locator('.ed-agent-help').getByRole('button', { name: 'Save', exact: true }).click(); await page.waitForTimeout(2500);
assert.equal(saves(), start + 4); assert.match(read('about.html'), /About, by Claude/); assert.equal(on('mine.html'), false, 'not published along');
await page.goto(BASE + '/'); await at('/'); await left.getByRole('tab', { name: 'Pages' }).click(); await left.getByRole('button', { name: /^Delete the draft Mine/ }).click(); await page.waitForTimeout(300);
await page.goto(BASE + '/api/draft?page=index.html'); await at('/');      // no draft left: the real page
console.log('Claude’s version taken over ok');
assert.deepEqual(errors, []);
await browser.close();
