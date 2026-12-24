/**
 * The Agent panel in a real browser, with GitHub mocked: start, progress, preview, follow-up,
 * publish, discard, failure, and that other editors never see it. Same set-up as test/browser.mjs,
 * plus AGENT_OWNER=admin@example.com and editor2@example.com added to ADMIN_EMAILS.
 *   BASE=http://localhost:8787 MOCK_LOG=/tmp/mock-github.log node test/agent.mjs
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { signSession } from '../src/lib.js';
const BASE = process.env.BASE || 'http://localhost:8787', LOG = process.env.MOCK_LOG || '/tmp/mock-github.log', SHOTS = process.env.SHOTS;
const log = () => fs.readFileSync(LOG, 'utf8');
const browser = await chromium.launch({ channel: 'chrome' });
const as = async email => {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  await ctx.addCookies([{ name: 'sess', value: await signSession(email, 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
  await ctx.addInitScript(() => localStorage.setItem('ed-compact', '1'));
  const page = await ctx.newPage();
  await page.addInitScript(() => { const t = window.setTimeout; window.setTimeout = (f, ms, ...a) => t(f, ms >= 4000 && ms <= 5000 ? 400 : ms, ...a); });   // ask 10 times as often
  page.setDefaultTimeout(20000);
  page.on('pageerror', e => { throw e; });
  await page.goto(BASE + '/');
  await page.waitForFunction(() => /Click any text|unsaved edit/.test(document.querySelector('.ed-status')?.textContent || ''));
  await page.locator('.ed-drawer button', { hasText: 'Close' }).click({ timeout: 800 }).catch(() => {});
  return page;
};
const bar = page => page.locator('.ed-bar button', { hasText: /^Agent/ });
const btn = (page, t) => page.locator('.ed-agent').getByText(t, { exact: true });
const shot = (page, n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png` });

const other = await as('editor2@example.com');
await other.waitForTimeout(500);
assert.equal(await bar(other).isVisible(), false, 'hidden from other editors');
assert.equal(await other.evaluate(() => fetch('/api/agent', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"prompt":"x"}' }).then(r => r.status)), 403);
await other.context().close();

const page = await as('admin@example.com');
// drafts left by an earlier run would be picked up again, as they should
await page.evaluate(async () => { for (const d of (await (await fetch('/api/agent')).json()).drafts) await fetch('/api/agent/discard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d) }); });
await page.locator('main h1').click();
await bar(page).click();
await page.locator('.ed-agent textarea').fill('Add a tour page');
await shot(page, 'agent-1');
await page.locator('.ed-agent .ed-btn--gold').click();
await page.locator('.ed-agent-step').waitFor();
await page.waitForFunction(() => /Claude is editing/.test(document.querySelector('.ed-agent-step')?.textContent || ''));
await shot(page, 'agent-2');
assert.match(log(), /DISPATCH .*Add a tour page.*about the element with data-e/);
await page.reload();                                      // the job goes on without the page
await page.waitForFunction(() => [...document.querySelectorAll('.ed-bar button')].some(b => /Agent · ready/.test(b.textContent)), null, { timeout: 25000 });
await page.locator('.ed-drawer button', { hasText: 'Close' }).click({ timeout: 800 }).catch(() => {});
await bar(page).click();
assert.match(await btn(page, 'Open preview').getAttribute('href'), /^https:\/\/a-[a-z0-9]{10}-site\.example\.workers\.dev\/$/);
assert.equal(await page.locator('.ed-agent-files li').count(), 2, 'generated files are left out');
await shot(page, 'agent-3');
console.log('start, progress, reload, preview ok');

await page.locator('.ed-agent textarea').fill('Smaller heading');
await btn(page, 'Send to Claude').click();
await page.locator('.ed-agent-step').waitFor();
await page.locator('.ed-agent-files').waitFor({ state: 'attached', timeout: 30000 });
const ids = [...log().matchAll(/DISPATCH .*?"id":"(\w+)"/g)].map(m => m[1]);
assert.equal(ids.at(-1), ids.at(-2), 'a follow-up continues the same draft');
assert.ok(!/MERGE/.test(log()), 'nothing published without a click');
await btn(page, 'Publish').click();
await page.getByText(/^Published\./).waitFor();
assert.match(log(), new RegExp(`MERGE .*"base":"main"[\\s\\S]*DELETE git/refs/heads/agent/${ids.at(-1)}`));
console.log('follow-up, publish ok');

await page.locator('.ed-agent textarea').fill('FAIL please');
await page.locator('.ed-agent .ed-btn--gold').click();
await page.getByText(/It stopped at “Claude is editing”/).waitFor({ timeout: 30000 });
assert.match(await page.locator('.ed-agent textarea').inputValue(), /FAIL please/, 'the request is kept for another try');
await shot(page, 'agent-4');
await btn(page, 'Discard').click();
await page.getByText('What should change?').first().waitFor();
assert.equal(await page.evaluate(() => localStorage.getItem('ed-agent')), null);
console.log('failure, discard ok');
await browser.close();
