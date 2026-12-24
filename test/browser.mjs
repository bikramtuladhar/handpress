/**
 * The compact editor (small screens; workspace.mjs covers the wide one). Drives the example site in a real browser: edit text, edit a shared block, duplicate a
 * list item, undo / redo, reload (the draft survives), edit the data file, save, and check
 * what was committed. Then the AI panel with OpenRouter and the relay mocked: settings and the
 * encrypted key, generate, hand-edited HTML, sanitize, undo, dragging the panel, picking a block on
 * the page, in-place rewrite (and its structure guard), redesign, build inside, switching
 * providers, and a new page built from a blank canvas.
 *
 *   npm i -D playwright-core          (and a local Chrome)
 *   SITE_ROOT=$PWD/example/site node test/mock-github.mjs &
 *   npx wrangler dev --config example/wrangler.jsonc --port 8790 &
 *   node test/browser.mjs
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
await page.keyboard.press('Meta+a'); await page.keyboard.type('Bread, very slowly');
await page.locator('[data-e="gt6"]').click();          // footer, shared across pages
await page.keyboard.press('End'); await page.keyboard.type(' · est. 2011');
await pickCard();                                       // duplicate a product card
await page.locator('.ed-item button[title="Duplicate this"]').click();
await pickCard();                                       // remove the original card, then Undo, then Redo
await page.locator('.ed-item button[title^="Remove"]').click();
await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Undo', exact: true }).click()]); await ready();
assert.equal(await page.locator('[data-e="i12"]').count(), 1, 'undo brought the card back');
await page.getByRole('button', { name: 'Redo' }).click(); await page.waitForLoadState('load'); await ready();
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
// --- AI assistant: OpenRouter mocked — settings, generate, sanitize, undo,
// --- in-place rewrite of an existing block (and the structure guard), provider switching ---
await page.route('https://openrouter.ai/api/v1/models', route => route.fulfill({
  contentType: 'application/json',
  body: JSON.stringify({ data: [
    { id: 'test/model-free', name: 'Test Free', pricing: { prompt: '0', completion: '0' } },
    { id: 'paid/model', name: 'Paid', pricing: { prompt: '0.001', completion: '0.002' } }
  ] })
}));
const CARD_HTML = '<img src="loaf.svg" width="320" height="200" alt="AI loaf." data-e="m6">' +
  '<h3 data-e="t7">AI country sourdough</h3><p data-e="t8">Rewritten by the test.</p>';
let aiSections = 0;
const answer = content => ({ contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }) });
await page.route('https://openrouter.ai/api/v1/chat/completions', route => {
  const body = JSON.parse(route.request().postData() || '{}');
  const user = (body.messages && body.messages[1] && body.messages[1].content) || '';
  if (/after the element/i.test(user) && body.response_format) {
    return route.fulfill(answer(JSON.stringify({ html: aiSections++ === 0
      ? '<p class="lede" data-e="t0">Fresh AI bread, warm from the oven.<script>alert(1)</script></p>'
      : '<p class="lede">Second AI block, no keys given.<script>alert(1)</script></p>' })));
  }
  if (/REDESIGN/.test(user)) return route.fulfill(answer(JSON.stringify({ html: '<blockquote class="lede"><p>A redesigned card.</p></blockquote>' })));
  if (/INSIDE: /.test(user)) return route.fulfill(answer(JSON.stringify({ html: '<p>Built inside.</p>' })));
  if (/INSIDE the HTML element/.test(user)) {
    if (/DROPKEYS/.test(user)) return route.fulfill(answer('<p>no keys here</p>'));   // would restructure
    if (/data-e="m6"/.test(user)) return route.fulfill(answer(CARD_HTML));
  }
  route.fulfill(answer('Bread, slowly — rewritten by the test.'));
});
const aiBlockKey = text => page.evaluate(t => {
  const n = Array.from(document.querySelectorAll('[data-e]')).find(e => e.textContent.includes(t));
  return n ? n.getAttribute('data-e') : null;
}, text);

await ready();
const P = '.ed-askai';                                // the AI box in the panel
const bar = t => page.locator('.ed-bar button', { hasText: t }).click();
const mode = m => page.locator(P + ` [data-m=${m}]`).click();
const tried = async () => { try { await page.locator(P + ' button', { hasText: /^Keep$/ }).waitFor({ timeout: 8000 }); } catch { throw new Error('no AI version; the box says: ' + await page.locator(P).allTextContents()); } };
const ask = async text => { await page.locator(P + ' textarea').fill(text); await page.keyboard.press('Enter'); };
const keep = () => page.locator(P + ' button', { hasText: /^Keep$/ }).click();
const undoOnce = async () => { await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Undo', exact: true }).click()]); await ready(); };
await page.locator('main h1').scrollIntoViewIfNeeded();
await bar(/^AI$/);
await ask('a short line about fresh bread');              // no key yet: the settings open first, once
await page.locator('.ed-modal input[type=password]').fill('sk-or-test');
await page.locator('.ed-modal summary', { hasText: 'Model' }).click();
await page.waitForFunction(() => Array.from(document.querySelectorAll('.ed-modal select[data-ai=model] option')).some(o => o.value === 'test/model-free'));
await page.locator('.ed-modal select[data-ai=model]').selectOption('test/model-free');
assert.equal(await page.locator('.ed-modal option', { hasText: 'paid/model' }).count(), 0, 'paid models filtered out');
await page.locator('.ed-modal button', { hasText: 'Connect and go' }).click();
await tried();
const stored = await page.evaluate(() => localStorage['ed-ai']);
assert.doesNotMatch(stored, /sk-or-test/, 'the API key is not stored in plain text');
assert.ok(JSON.parse(stored).sealed.openrouter, 'the API key is stored encrypted');
assert.match(await page.locator('.ed-try').textContent(), /Fresh AI bread/, 'tried on the page');
assert.equal(await page.locator('.ed-try script').count(), 0, 'script stripped from AI output');
assert.equal(await saveLabel(), 'Save', 'not an edit until it is kept');
await page.locator(P + ' button', { hasText: 'Edit its HTML' }).click();
assert.match(await page.locator('.ed-code').inputValue(), /Fresh AI bread/);
await page.locator('.ed-code').fill('<p class="lede" data-e="t0">Fresh AI bread, edited by hand.</p>');
await page.locator('.ed-modal button', { hasText: 'Show it' }).click();
await page.locator('.ed-try', { hasText: 'edited by hand' }).waitFor();
await page.locator(P + ' button', { hasText: 'Discard' }).click();
assert.equal(await page.locator('.ed-try').count(), 0, 'discard puts the page back');
assert.doesNotMatch(await page.locator('main').textContent(), /edited by hand/);
await ask('another line'); await tried(); await keep();
await page.waitForFunction(() => /Second AI block/.test(document.querySelector('main').textContent));
assert.match(await aiBlockKey('Second AI block'), /^[tmi]\d+$/, 'keyless AI output still made editable');
assert.match(await saveLabel(), /\(1\)/, 'a kept version is a draft edit');
await undoOnce();
assert.doesNotMatch(await page.locator('main').textContent(), /Second AI block/, 'undo removed the AI block');

// The key survives the reload (decrypted with this browser's vault).
await bar(/^AI$/);
await page.locator(P + ' .ed-textlink', { hasText: 'OpenRouter' }).click();
await page.waitForFunction(() => document.querySelector('.ed-modal input[type=password]')?.value === 'sk-or-test');
await page.locator('.ed-modal button', { hasText: 'Cancel' }).click();
console.log('ai settings + try on the page + hand-edit + discard + keep + encrypted key + undo ok');

// In place: a text, then a whole card — its structure, classes and keys must survive.
await page.locator('[data-e="t2"]').click();
await page.locator('.ed-item button[title="Change this with AI"]').click();
await page.locator(P + ' .ed-chips button', { hasText: 'Clearer' }).click();
await tried(); await keep();
assert.match(await page.locator('[data-e="t2"]').textContent(), /rewritten by the test/, 'text block rewritten in place');
await page.locator('[data-e="i12"] h3').click();
await page.locator('.ed-item button[title^="Select the block around"]').click();
await page.locator('.ed-item button[title="Change this with AI"]').click();
assert.match(await page.locator('.ed-current').getAttribute('data-e'), /^i12$/, 'picked the card');
await mode('edit'); await ask('friendlier'); await tried(); await keep();
await page.waitForFunction(() => /AI country sourdough/.test(document.querySelector('[data-e="i12"]').textContent));
assert.equal(await page.locator('[data-e="i12"] img').count(), 1, 'card kept its image');
assert.equal(await page.locator('[data-e="m6"]').count(), 1, 'image key m6 preserved');
assert.equal(await page.locator('[data-e="t7"]').count(), 1, 'text key t7 preserved');

// "Only the words" that would restructure the block is refused (the aiSameKeys guard), and says so in the box.
await mode('edit'); await ask('DROPKEYS');
await page.locator(P + ' [role=alert]', { hasText: 'more than the words' }).waitFor();
assert.equal(await page.locator(P + ' textarea').inputValue(), 'DROPKEYS', 'what was asked is still there to change');
assert.match(await page.locator('[data-e="i12"] h3').textContent(), /AI country sourdough/, 'restructuring refused, block left alone');

// "Everything inside" may restructure: the card is replaced, and its new parts are editable.
await mode('replace'); await ask('REDESIGN as a quote'); await tried();
assert.equal(await page.locator('[data-e="i12"]').isVisible(), false, 'the old card is out of the way while trying');
await keep();
await page.waitForFunction(() => /A redesigned card/.test(document.querySelector('main').textContent));
assert.equal(await page.locator('[data-e="i12"]').count(), 0, 'old card replaced');
assert.match(await aiBlockKey('A redesigned card'), /^[tmi]\d+$/, 'redesign is editable');

// "Add inside": the products section gets new content at its end.
await page.locator('main > section').nth(1).click({ position: { x: 3, y: 3 } });
await page.locator('.ed-item button[title="Change this with AI"]').click();
await mode('in'); await ask('INSIDE: a note'); await tried(); await keep();
await page.waitForFunction(() => /Built inside/.test(document.querySelector('main > section:nth-of-type(2)').textContent));
for (let i = 0; i < 4; i++) await undoOnce();
assert.equal(await page.locator('[data-e="i12"]').count(), 1, 'undo brought the original card back');

// Any block's own HTML, by hand.
await page.locator('[data-e="t2"]').click();
await page.locator('.ed-item button', { hasText: /^Design$/ }).click();
await page.locator('.ed-drawer button', { hasText: 'Edit HTML' }).click();
await page.locator('.ed-code').fill('Typed as <em>HTML</em>');
await page.locator('.ed-modal button', { hasText: 'Apply' }).click();
assert.equal(await page.locator('[data-e="t2"] em').textContent(), 'HTML');
await undoOnce();
console.log('ai in-place rewrite + structure guard + everything inside + add inside + edit HTML ok');

// opencode refuses calls from a web page, so the Worker relays it (src/ai.js); the browser's key goes along as a header.
let relayed;
await page.route('**/api/ai*', route => {
  if (route.request().method() === 'GET') return route.fulfill({ json: { models: [{ id: 'big-pickle', name: 'Big Pickle', free: true }] } });
  relayed = { key: route.request().headers()['x-ai-key'], body: route.request().postDataJSON() };
  return route.fulfill({ json: { text: JSON.stringify({ html: '<p>From opencode.</p>' }) } });
});
await bar(/^AI$/);
await page.locator(P + ' .ed-textlink', { hasText: 'OpenRouter' }).click();
await page.locator('.ed-modal select[data-ai=provider]').selectOption('opencode');
await page.locator('.ed-modal label', { hasText: 'Your opencode key' }).locator('input').fill('oc-test');
await page.locator('.ed-modal button', { hasText: 'Done' }).click();
await page.locator(P + ' .ed-textlink', { hasText: 'opencode' }).waitFor();
await ask('a line'); await tried();
assert.equal(relayed.key, 'oc-test');
assert.equal(relayed.body.provider, 'opencode');
assert.equal(relayed.body.model, 'big-pickle');
assert.match(await page.locator('.ed-try').textContent(), /From opencode/);
await page.keyboard.press('Escape');
assert.equal(await page.locator('.ed-try').count(), 0, 'Esc discards it');
await page.evaluate(() => { const s = JSON.parse(localStorage['ed-ai']); s.provider = 'openrouter'; localStorage['ed-ai'] = JSON.stringify(s); });
console.log('opencode through the relay ok');

// A new page from a blank canvas (EDITOR.newPages): created, opened, built with AI, saved.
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
await page.locator('.ed-pick', { hasText: 'Describe it to AI' }).click();
await ask('INSIDE: a hero'); await tried(); await keep();
await page.waitForFunction(() => /Built inside/.test(document.querySelector('[data-e-canvas]').textContent));
const saved = page.waitForEvent('load', { timeout: 60000 });
await page.locator('.ed-bar button', { hasText: /^Save/ }).click();
await page.locator('.ed-modal button', { hasText: 'Publish' }).click();
await saved;
assert.match(fs.readFileSync(SITE + 'canvas-test.html', 'utf8'), /Built inside/, 'canvas content saved');
fs.rmSync(SITE + 'canvas-test.html');
console.log('new page from blank canvas ok');

console.log('errors:', errors);
await browser.close();
