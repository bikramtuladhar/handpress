/**
 * Publishing and checkpoints in a real browser: the saved version survives a reload, progress, a failed
 * deploy, undoing a save, naming, looking at and going back to an earlier version.
 * Same set-up as test/browser.mjs, with DEPLOY_MS=5000 for the GitHub stand-in.
 *   BASE=http://localhost:8787 MOCK=http://127.0.0.1:8798 node test/history.mjs
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { signSession } from '../src/lib.js';
const BASE = process.env.BASE || 'http://localhost:8787', MOCK = process.env.MOCK || 'http://127.0.0.1:8798', SHOTS = process.env.SHOTS;
const browser = await chromium.launch({ channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
const page = await ctx.newPage(), errors = [];
page.setDefaultTimeout(12000);
page.on('pageerror', e => errors.push(e.message));
page.on('dialog', d => { if (d.type() !== 'beforeunload') errors.push('dialog: ' + d.message()); d.accept(); });
const f = page.frameLocator('iframe[name=ed-canvas]'), old = page.frameLocator('.ed-version'), card = page.locator('.ed-publish'), drawer = page.locator('.ed-drawer');
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png` });
const btn = (at, name) => at.getByRole('button', { name, exact: true });
const ready = () => page.waitForFunction(() => { const s = document.querySelector('.ed-shell'), c = document.querySelector('iframe[name=ed-canvas]'); return s && !s.classList.contains('ed-wait') && c.contentDocument?.documentElement?.classList.contains('ed-on'); });
const type = async text => { const h1 = f.locator('main h1'); await h1.click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type(text); };
const save = () => btn(page.locator('.ed-bar'), /^Save \(/).click();
const live = async () => (await (await fetch(BASE + '/?x=' + Math.random())).text()).match(/<h1[^>]*>([^]*?)<\/h1>/)[1];
await page.goto(BASE + '/'); await ready();
const first = await live();

// saved: the new version stays in sight, also after a reload, with the progress of the deploy
await type('One'); await save();
await card.getByText('Publishing: Edited Home').waitFor();
await old.getByRole('heading', { name: 'One', exact: true }).waitFor();
assert.equal(await live(), first, 'not live yet');
await page.reload();
await old.getByRole('heading', { name: 'One', exact: true }).waitFor();
await card.locator('li[data-s=running]', { hasText: 'Building the pages' }).waitFor(); await shot('publishing');
assert.ok(await btn(page.locator('.ed-bar'), /^Save/).isDisabled());
// another page is not part of it: it can be edited, and says when it is live
await page.goto(BASE + '/about'); await ready();
await card.getByText('You can go on editing').waitFor();
await card.getByText('It’s live').waitFor(); await btn(card, 'Close').click();
assert.equal(await live(), 'One');

await page.goto(BASE + '/'); await ready();
await type('Two'); await save(); await card.getByText('It’s live').waitFor(); await ready();
assert.equal(await f.locator('main h1').innerText(), 'Two'); assert.equal(await page.locator('.ed-version').count(), 0);
await shot('live');

// undo a save
await btn(card, 'Undo this save').click();
await page.locator('dialog').getByText('Pages that change: Home').waitFor(); await shot('undo-save');
await btn(page.locator('dialog'), 'Go back').click();
await old.getByRole('heading', { name: 'One', exact: true }).waitFor();
await card.getByText('It’s live').waitFor(); await ready();
assert.equal(await live(), 'One');
await btn(card, 'Close').click();

// name it, look at an earlier one, and go back to it
await btn(page.locator('.ed-bar'), 'Checkpoints').click();
await drawer.getByRole('textbox').fill('Good one'); await btn(drawer, 'Save checkpoint').click();
await drawer.locator('.ed-ver-names', { hasText: 'Good one' }).waitFor();
assert.deepEqual(await drawer.locator('.ed-ver strong').allInnerTexts(), ['Went back to: Edited Home', 'Edited Home', 'Edited Home', 'First version']);
const row = drawer.locator('.ed-ver', { hasText: 'First version' }).last();
await btn(row, 'Look').click();
await old.locator('main h1').waitFor();
assert.equal(await old.locator('main h1').innerHTML(), first);
await drawer.getByText('You are looking at First version').waitFor(); await shot('look');
await btn(drawer, 'Back to now').click();
assert.equal(await page.locator('.ed-version').count(), 0); assert.equal(await f.locator('main h1').innerText(), 'One');
await btn(row, 'Look').click(); await old.locator('main h1').waitFor();
await btn(drawer, 'Close').click(); await ready(); assert.equal(await page.locator('.ed-version').count(), 0, 'closing goes back to now');

// unsaved edits are never thrown away by it
await type('Mine');
await btn(page.locator('.ed-bar'), 'Checkpoints').click();
await btn(row, 'Go back to this').click();
await page.locator('dialog').getByText('unsaved edit').waitFor(); await btn(page.locator('dialog'), 'Close').click();
await btn(page.locator('.ed-bar'), 'Undo').click(); await ready();
await btn(page.locator('.ed-bar'), 'Checkpoints').click();
await btn(row, 'Go back to this').click(); await btn(page.locator('dialog'), 'Go back').click();
await card.getByText('It’s live').waitFor(); await ready();
assert.equal(await live(), first);
await btn(card, 'Close').click();

// a deploy that fails says so, keeps the save, and can be tried again
await fetch(MOCK + '/mock/fail');
await type('Three'); await save();
await card.getByText('It did not go live').waitFor(); await shot('failed');
await card.getByText('It stopped at “Run npx wrangler deploy”').waitFor();
assert.equal(await live(), first);
await btn(card, 'Checkpoints').click();                 // the way back works from here, and editing stays held
await btn(row, 'Look').click(); await old.locator('main h1', { hasText: 'Bread, slowly' }).waitFor(); await shot('look-wide');
await btn(drawer, 'Close').click(); await old.locator('main h1', { hasText: 'Three' }).waitFor();
assert.equal(await f.locator('html.ed-on').count(), 0);
await btn(card, 'Try again').click();
await card.getByText('It’s live').waitFor({ timeout: 20000 }); assert.equal(await live(), 'Three');
await page.setViewportSize({ width: 390, height: 800 }); await page.reload(); await ready();
await page.getByRole('button', { name: 'Menu', exact: true }).click(); await page.getByText('Checkpoints: earlier versions').click();
await drawer.locator('.ed-ver').first().waitFor(); await shot('phone');
assert.deepEqual(errors, []);
console.log('publishing, checkpoints ok');
await browser.close();
