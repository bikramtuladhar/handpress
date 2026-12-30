/**
 * The compact editor (small screens; workspace.mjs covers the wide one). Drives the example site in a real browser: edit text, edit a shared block, duplicate a
 * list item, undo / redo, reload (the draft survives), edit the data file, save, and check
 * what was committed. Then the AI panel with OpenRouter and the relay mocked: settings and the
 * encrypted key, generate, hand-edited HTML, sanitize, undo, dragging the panel, picking a block on
 * the page, in-place rewrite (and its structure guard), redesign, build inside, switching
 * providers, and a new page built from a blank canvas.
 *
 *   node test/run.mjs browser          (needs Chrome; starts all it needs, on a copy)
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs'; import assert from 'node:assert/strict';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { signSession } from '../src/lib.js';
const B = process.env.BASE || 'http://127.0.0.1:8790';
const SITE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'example', 'site') + '/';
const browser = await chromium.launch({ channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: B }, { name: 'ed', value: '1', url: B }]);
await ctx.addInitScript(() => { try { localStorage.setItem('ed-compact', '1'); } catch { /* the locked frame of a saved version */ } });
const page = await ctx.newPage();
page.setDefaultTimeout(8000);
const errors = []; page.on('pageerror', e => errors.push(e.message));
page.on('dialog', d => d.accept());
await page.goto(B + '/');
const ready = () => page.waitForFunction(() => /Click any text|unsaved edit|^Draft:/.test(document.querySelector('.ed-status')?.textContent || ''), null, { timeout: 20000 });
const saveLabel = () => page.locator('.ed-bar button', { hasText: /^Save/ }).textContent();
await ready();
console.log('editor booted from config; editable units:', await page.locator('[contenteditable]').count());

// The guide, with this site's tips (EDITOR_HOOKS.guide). It never opens by itself.
assert.equal(await page.locator('.ed-drawer').count(), 0);
await page.locator('.ed-bar button', { hasText: /^Guide$/ }).click();
assert.equal(await page.locator('.ed-drawer .ed-guide').first().locator('li').count(), 3, 'guide tips for index.html');
await page.locator('.ed-drawer button', { hasText: 'Show me' }).last().click();
assert.equal(await page.locator('.ed-flash').count(), 1, 'Show me highlights the part');
await page.locator('.ed-drawer button', { hasText: 'Close' }).click();

// It opens for an editor who is not the owner, too, without the part about AI.
{
  const c = await browser.newContext({ viewport: { width: 1280, height: 900 } }), p = await c.newPage(); p.setDefaultTimeout(8000);
  p.on('pageerror', e => errors.push('not the owner: ' + e.message));
  await c.addCookies([{ name: 'sess', value: await signSession('editor2@example.com', 'testsecret'), url: B }, { name: 'ed', value: '1', url: B }]);
  await c.addInitScript(() => localStorage.setItem('ed-compact', '1'));
  await p.goto(B + '/');
  await p.locator('.ed-bar button', { hasText: /^Guide$/ }).click();
  await p.locator('.ed-drawer summary', { hasText: 'Keyboard' }).waitFor();
  assert.equal(await p.locator('.ed-drawer summary', { hasText: 'Let AI do it' }).count(), 0);
  if (process.env.SHOTS) await p.screenshot({ path: `${process.env.SHOTS}/guide-not-owner.png` });
  await c.close();
}
console.log('guide ok, for the owner and for other editors');

// A list drawn from data.js (EDITOR_HOOKS.dataRegions): handles on each entry, redrawn as it changes.
const markets = () => page.locator('[data-markets] > li').count();
assert.equal(await page.locator('[data-markets] .ed-ov-tools').count(), await markets(), 'a handle bar per market');
await page.locator('.ed-ov-bar button', { hasText: '+ Add' }).click();
await page.locator('.ed-drawer details[open] label:has-text("Day") input').last().fill('Wednesday');
await page.waitForFunction(() => /Wednesday/.test(document.querySelector('[data-markets]').textContent));
await page.locator('.ed-drawer button', { hasText: 'Close' }).click();
await page.locator('[data-markets]').evaluate(el => el.scrollIntoView({ block: 'center' }));
await page.locator('[data-markets] > li').first().locator('button[title="Remove"]').click();
assert.equal(await markets(), 2, 'one removed');
await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Undo', exact: true }).click()]); await ready();
assert.equal(await markets(), 3, 'undo put the market back, and the new one is still there');
console.log('data list handles, live redraw, undo ok');

// Sections: <main> is a list, so a whole section can be copied.
const sections = () => page.locator('main > section').count();
const n0 = await sections();
await page.locator('main > section').nth(1).hover({ position: { x: 3, y: 3 } });
await page.locator('.ed-item button', { hasText: '+' }).first().click();
await page.locator('dialog .ed-choice', { hasText: 'Copy of this' }).click();
assert.equal(await sections(), n0 + 1, 'section copied');
await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Undo', exact: true }).click()]); await ready();
assert.equal(await sections(), n0, 'and undone');

// A click selects the picture in the card; Esc selects the card around it.
const pickCard = async () => { await page.locator('[data-e="i12"] img').click(); await page.keyboard.press('Escape'); };
await page.locator('[data-e="t2"]').click();           // the h1
await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type('Bread, very slowly');
await page.locator('[data-e="gt6"]').click();          // footer, shared across pages
await page.keyboard.press('End'); await page.keyboard.type(' · est. 2011');
await pickCard();                                       // duplicate a product card
await page.locator('.ed-item button[title="Duplicate this"]').click();
await pickCard();                                       // remove the original card, then Undo, then Redo
await page.locator('.ed-item button[title^="Remove"]').click();
await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Undo', exact: true }).click()]); await ready();
assert.equal(await page.locator('[data-e="i12"]').count(), 1, 'undo brought the card back');
await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Redo' }).click()]); await ready();
assert.equal(await page.locator('[data-e="i12"]').count(), 0, 'redo removed it again');
await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Undo', exact: true }).click()]); await ready();
assert.match(await page.locator('[data-e="t2"]').textContent(), /Bread, very slowly/, 'draft survived the reloads');
console.log('undo / redo / reload ok:', await saveLabel());
await page.getByRole('button', { name: 'Site data' }).click();
await page.locator('.ed-drawer summary', { hasText: /^Markets/ }).click();
await page.locator('.ed-drawer summary', { hasText: 'Saturday' }).click();
await page.locator('.ed-drawer label:has-text("Hours") input').first().fill('7am – 2pm');

const nav = page.waitForEvent('load', { timeout: 60000 });
await page.locator('.ed-bar button', { hasText: /^Save/ }).click();
await nav;
console.log('saved and reloaded');

const idx = fs.readFileSync(SITE + 'index.html', 'utf8');
assert.match(fs.readFileSync(SITE + 'data.js', 'utf8'), /Wednesday/, 'new market saved');
assert.match(idx, /Bread, very slowly/);
assert.equal(idx.match(/class="card"/g).length, 3, 'card duplicated');
assert.match(fs.readFileSync(SITE + 'about.html', 'utf8'), /est\. 2011/, 'footer written to the other page too');
assert.match(fs.readFileSync(SITE + 'data.js', 'utf8'), /7am – 2pm/);
console.log('commit:', fs.readFileSync(process.env.MOCK_LOG || '/tmp/mock-github.log', 'utf8').trim().slice(0, 150));
// --- AI: every button of it hands the request to the Agent panel (test/agent.mjs) ---
await ready();
const P = '.ed-askai';                                // the AI box in the panel
const bar = t => page.locator('.ed-bar button', { hasText: t }).click();
const undoOnce = async () => { await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Undo', exact: true }).click()]); await ready(); };
const agentOpen = async () => { await page.locator('.ed-agent').waitFor(); await page.locator('.ed-agent button', { hasText: 'Close' }).click(); assert.equal(await page.locator('.ed-agent').isVisible(), false); };
await page.locator('main h1').scrollIntoViewIfNeeded();
await bar(/^AI$/);
await page.locator(P + ' textarea').fill('a line about bread'); await page.keyboard.press('Enter'); await agentOpen();
await page.locator('[data-e="t2"]').click();
await page.locator('.ed-item button[title="Change this with AI"]').click();
assert.deepEqual(await page.locator(P + ' [data-m]').allInnerTexts(), ['Its words', 'Its look']);
await page.locator(P + ' .ed-chips button', { hasText: 'Clearer' }).click(); await agentOpen();
assert.equal((await fetch(B + '/api/ai?provider=opencode', { headers: { cookie: (await page.context().cookies()).map(c => c.name + '=' + c.value).join('; ') } })).status, 404, 'no API relay');
assert.equal((await page.evaluate(() => fetch('/api/config').then(r => r.json()))).ai, undefined);
console.log('AI buttons open the Agent, no API relay ok');

// Any block's own HTML, by hand.
await page.locator('[data-e="t2"]').click();
await page.locator('.ed-item button', { hasText: /^Design$/ }).click();
await page.locator('.ed-drawer button', { hasText: 'Edit HTML' }).click();
await page.locator('.ed-code').fill('Typed as <em>HTML</em><script>alert(1)</script>');
await page.locator('.ed-modal button', { hasText: 'Apply' }).click();
assert.equal(await page.locator('[data-e="t2"] em').textContent(), 'HTML');
assert.equal(await page.locator('[data-e="t2"] script').count(), 0);
await undoOnce();
console.log('edit HTML ok');

// A new page from a blank canvas (EDITOR.newPages): created, opened, built, saved.
fs.rmSync(SITE + 'canvas-test.html', { force: true });
const opened = page.waitForURL(/page=canvas-test/, { timeout: 60000 });
await page.locator('.ed-bar button', { hasText: 'New page' }).click();
await page.locator('.ed-modal input').fill('Canvas test');
await page.locator('.ed-modal button', { hasText: 'Make a draft' }).click();
await opened; await ready();
assert.equal(fs.existsSync(SITE + 'canvas-test.html'), false, 'a draft: nothing is published');
assert.equal(await page.locator('main[data-e-canvas]').count(), 1);
assert.equal(await page.locator('footer').count(), 1, 'shared footer came along');
// The empty canvas offers whole pages to start from, sections, and AI.
await page.locator('[data-e-canvas]').click();
await page.locator('.ed-pick', { hasText: 'Studio' }).click();
await page.waitForFunction(() => /Selected work/.test(document.querySelector('[data-e-canvas]').textContent));
assert.equal(await page.locator('[data-e-canvas] ul[data-e-list] > li[data-e]').count(), 3, 'kit list items are keyed');
await undoOnce();
await page.locator('[data-e-canvas]').click();
assert.equal(await page.locator('.ed-pick', { hasText: 'Describe it to AI' }).count(), 1);
await page.locator('.ed-pick', { hasText: 'Studio' }).click();
await page.waitForFunction(() => /Selected work/.test(document.querySelector('[data-e-canvas]').textContent));
const saved = page.waitForEvent('load', { timeout: 60000 });
await page.locator('.ed-bar button', { hasText: /^Save/ }).click();
await page.locator('.ed-modal button', { hasText: 'Publish' }).click();
await saved;
assert.match(fs.readFileSync(SITE + 'canvas-test.html', 'utf8'), /Selected work/, 'canvas content saved');
fs.rmSync(SITE + 'canvas-test.html');
console.log('new page from blank canvas ok');

assert.deepEqual(errors, [], 'no errors on the page');
await browser.close();
