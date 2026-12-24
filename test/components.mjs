/**
 * Shared components in a real browser: an element marked data-component="name" is one copy of a
 * block used on many pages (here a nav on both pages, and a call-to-action twice on one page and
 * once, drifted, on the other). Edit one copy and every copy follows, live and in the draft;
 * structure edits (duplicate) too; the draft carries to the other page; Save writes every copy
 * identical, mending the drifted one, and the page around each copy keeps its own keys.
 *
 *   npm i -D playwright-core          (and a local Chrome)
 *   node scripts/cli.mjs install test/fixtures/components/site
 *   printf 'GITHUB_API=http://127.0.0.1:8798\nGITHUB_TOKEN=x\nSESSION_SECRET=testsecret\nADMIN_EMAILS=admin@example.com\n' > test/fixtures/components/.dev.vars
 *   SITE_ROOT=$PWD/test/fixtures/components/site/ node test/mock-github.mjs &
 *   npx wrangler dev --config test/fixtures/components/wrangler.jsonc --port 8791 &
 *   node test/components.mjs
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs'; import assert from 'node:assert/strict';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { signSession } from '../src/lib.js';
import { syncComponents } from '../src/annotate.mjs';
const B = process.env.BASE || 'http://127.0.0.1:8791';
const SITE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'components', 'site') + '/';
const original = { 'index.html': fs.readFileSync(SITE + 'index.html', 'utf8'), 'about.html': fs.readFileSync(SITE + 'about.html', 'utf8') };
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: B }, { name: 'ed', value: '1', url: B }]);
  await ctx.addInitScript(() => { if (origin !== 'null') localStorage.setItem('ed-compact', '1'); });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  const ready = () => page.waitForFunction(() => /Click any text|unsaved edit/.test(document.querySelector('.ed-status')?.textContent || ''), null, { timeout: 20000 });
  const saveLabel = () => page.locator('.ed-bar button', { hasText: /^Save/ }).textContent();
  const texts = sel => page.locator(sel).allTextContents();
  await page.goto(B + '/');
  await ready();
  await page.locator('.ed-drawer button', { hasText: 'Close' }).click().catch(() => {});

  // Type into the SECOND copy of the call-to-action: the first copy follows.
  const h2 = page.locator('aside[data-component="cta"] h2').nth(1);
  await h2.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.type('Book a private evening');
  await page.locator('h1').click();                     // blur: the typed text is synced
  await page.waitForFunction(() => [...document.querySelectorAll('aside[data-component="cta"] h2')].every(n => n.textContent === 'Book a private evening'));
  assert.match(await page.locator('.ed-status').textContent(), /Shared “cta”|unsaved/);

  // Duplicate a list item inside the first copy: both copies get it.
  const li = page.locator('aside[data-component="cta"] li', { hasText: 'Concerts' }).first();
  await li.click();                                     // the clicked block is the one the menu acts on
  await page.locator('.ed-item button[title="Duplicate this"]').click();
  assert.deepEqual((await Promise.all([0, 1].map(i => page.locator('aside[data-component="cta"]').nth(i).locator('li').count()))), [3, 3], 'duplicate reaches every copy');

  // Edit the shared nav: one copy on each page.
  const about = page.locator('nav[data-component="site-nav"] li').nth(1);
  await about.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' us');
  await page.locator('h1').click();
  await page.waitForFunction(() => /About\sus/.test(document.querySelector('nav[data-component="site-nav"]').textContent));

  // The draft survives a reload, and replays on the other page.
  await page.reload(); await ready();
  assert.deepEqual(await texts('aside[data-component="cta"] h2'), ['Book a private evening', 'Book a private evening']);
  assert.equal(await page.locator('aside[data-component="cta"]').nth(1).locator('li').count(), 3);
  await page.goto(B + '/about'); await ready();
  assert.deepEqual(await texts('aside[data-component="cta"] h2'), ['Book a private evening'], 'other page shows the draft');
  assert.match(await page.locator('nav[data-component="site-nav"]').textContent(), /About\sus/);
  console.log('live copies, duplicate, reload and cross-page draft ok:', await saveLabel());

  // Undo the nav edit and redo it: shared ops undo like any other.
  await page.getByRole('button', { name: 'Undo', exact: true }).click(); await page.waitForLoadState('load'); await ready();
  assert.doesNotMatch(await page.locator('nav[data-component="site-nav"]').textContent(), /About\sus/);
  await page.getByRole('button', { name: 'Redo' }).click(); await page.waitForLoadState('load'); await ready();
  assert.match(await page.locator('nav[data-component="site-nav"]').textContent(), /About\sus/);

  // Save from about.html, whose copy had drifted: the copy edited on index.html is the reference.
  await page.locator('.ed-bar button', { hasText: /^Save/ }).click();
  await page.waitForFunction(() => /Saved|Publishing|Click any text/.test(document.querySelector('.ed-status')?.textContent || ''), null, { timeout: 20000 });
  await new Promise(r => setTimeout(r, 1500));
  const saved = { 'index.html': fs.readFileSync(SITE + 'index.html', 'utf8'), 'about.html': fs.readFileSync(SITE + 'about.html', 'utf8') };
  const check = syncComponents(saved);
  assert.deepEqual(check.drift, {}, 'every copy identical after save');
  assert.deepEqual(check.names, { 'site-nav': 2, cta: 3 });
  assert.doesNotMatch(saved['about.html'], /older copy someone changed/, 'the drifted copy was mended');
  assert.match(saved['about.html'], /<aside data-component="cta" data-e="i5">/, 'its page key was kept');
  assert.match(saved['index.html'], /<aside data-component="cta" data-e="i6">/);
  assert.equal((saved['index.html'].match(/About(<\/a>)?(&nbsp;|\s)us/g) || []).length, 1);
  assert.match(saved['about.html'], /<h1 data-e="t1">About<\/h1>/, 'the rest of the page is untouched');
  assert.deepEqual(errors, []);
  console.log('save: every copy identical, drift mended, page keys kept ok');
} finally {
  for (const [f, html] of Object.entries(original)) fs.writeFileSync(SITE + f, html);   // leave the fixture as it was
  await browser.close();
}
