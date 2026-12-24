/**
 * The Agent panel in a real browser, with real Linux in it: a pretend tool changes files in /work there, and the
 * changes show in the editor. No AI and no download: test/agent-tools.mjs runs the real tools. Set-up as in
 * browser.mjs, plus AGENT_OWNER=admin@example.com and editor2@example.com added to ADMIN_EMAILS.
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { signSession } from '../src/lib.js'; import { helper, disk as diskOf } from './linux.mjs';
const BASE = process.env.BASE, SITE = process.env.SITE_ROOT, LOG = process.env.MOCK_LOG, SHOTS = process.env.SHOTS;
const saves = () => (fs.readFileSync(LOG, 'utf8').match(/^COMMIT /gm) || []).length, local = f => fs.readFileSync(SITE + f, 'utf8');
for (const p of ['index.html', 'about.html']) fs.writeFileSync(SITE + p, local(p).replace('</main>', '<p data-component="promo" data-e="promo.t1">Open early</p></main>'));      // a shared block
const browser = await chromium.launch({ channel: 'chrome' }), ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
const errors = [], says = [];
const watch = p => { p.setDefaultTimeout(12000); p.on('pageerror', e => { if (!/sandbox|cross-origin/i.test(e.message)) errors.push(e.message); }); p.on('dialog', d => { if (d.type() === 'alert') says.push(d.message()); d.accept(); }); return p; };
const page = watch(await ctx.newPage()), f = page.frameLocator('iframe[name=ed-canvas]'), bar = page.locator('.ed-bar'), agent = page.locator('.ed-agent');
const ready = () => page.waitForFunction(() => { const d = document.querySelector('iframe[name=ed-canvas]')?.contentWindow?.document; return d?.documentElement?.classList.contains('ed-on') && d.querySelector('[data-e]'); }, null, { timeout: 25000 });
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/agent-${n}.png` }), say = m => console.log(m, 'ok');
const btn = name => agent.getByRole('button', { name, exact: true }), view = page.frameLocator('.ed-agent-view:not(.ed-agent-next)');
// the tool's side: a shell in Linux
const disk = diskOf(page);
const until = async (what, fn, ms = 12000) => { for (const end = Date.now() + ms; ; await page.waitForTimeout(150)) { const v = await fn(); if (v) return v; if (Date.now() > end) { await shot('fail'); console.log('PANEL', await agent.innerText().catch(() => '')); throw new Error('Waited for: ' + what); } } };
// Linux may know a file that was replaced for one more second
const same = (p, text) => until(p + ' as it should be', async () => await disk(p) === text, 6000);
const root = await fetch(BASE + '/api/agent', { headers: { cookie: 'sess=' + await signSession('admin@example.com', 'testsecret') } }).then(r => r.json()), D = root.dir, I = D + 'index.html';
const swap = async (p, a, b) => { const t = await disk(p); assert.ok(t.includes(a), `${p} has ${a}`); await disk(p, t.replace(a, b)); };

{ // the owner only
  const c = await browser.newContext(), p = await c.newPage(); await c.addCookies([{ name: 'sess', value: await signSession('editor2@example.com', 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
  await p.goto(BASE + '/'); await p.locator('.ed-bar').waitFor(); await p.waitForTimeout(600); assert.equal(await p.locator('.ed-bar').getByRole('button', { name: /^Agent/ }).isVisible(), false);
  assert.deepEqual(await p.evaluate(() => Promise.all(['agent', 'agent/blob?sha=' + 'a'.repeat(40)].map(x => fetch('/api/' + x).then(r => r.status)))), [403, 403]); await c.close(); say('owner only');
}
await page.goto(BASE + '/'); await ready();
await bar.getByRole('button', { name: /^Agent/ }).click();
await agent.getByText(/^npx handpress agent (install )?http/).first().waitFor(); assert.equal(await agent.locator('.ed-agent-cmd').first().textContent(), `npx handpress agent ${process.platform === 'darwin' ? 'install ' : ''}${BASE}`); await shot('1-no-helper');
await helper(BASE);
await btn('Connect').click(); await page.frameLocator('.ed-agent-frame').getByText('Which tool do you want').waitFor({ timeout: 40000 }); assert.match(await page.frameLocator('.ed-agent-frame').locator('main').innerText(), /independent open-source project/);
await until('the site in Linux', () => disk('AGENTS.md'));
await same(I, local('index.html')); assert.match(await disk('AGENTS.md'), /looking-at\.md/); assert.equal(await disk('CLAUDE.md'), '@AGENTS.md\n'); assert.notEqual(await disk('MEDIA.txt'), null);
for (const p of ['editor.js', 'editor-agent.js', 'admin.html']) assert.equal(await disk(D + p), null, p);
await shot('2-connected'); say('the helper is asked for, then the site is in Linux');

const was = await f.locator('h1').innerText();
await f.locator('h1').click(); const looking = await until('the selection', async () => { const t = await disk('.handpress/looking-at.md'); return /## Selected/.test(t || '') && t; });
const key = await f.locator('h1').getAttribute('data-e'), line = local('index.html').split(`data-e="${key}"`)[0].split('\n').length;
assert.ok(looking.includes(I) && looking.includes(`data-e="${key}" (line ${line})`) && looking.includes(was.slice(0, 8)), looking); say('the tool can see what is selected');

const start = saves(), css = local('style.css'), one = '<section><h2>Visit us</h2><p>Any morning.</p></section>';
await swap(I, was, 'Made in Linux'); await view.getByRole('heading', { name: 'Made in Linux' }).waitFor();
await swap(I, '</main>', one + '</main>'); await view.getByText('Any morning.').waitFor(); await disk(D + 'style.css', css + '\nh1{color:rgb(1, 2, 3)}');
await until('the style', async () => await view.locator('h1').evaluate(n => getComputedStyle(n).color) === 'rgb(1, 2, 3)');
await view.getByText('Not saved yet').first().waitFor(); await bar.getByText(/what your tool changed/).waitFor();
assert.ok((await disk(I)).includes(one), 'the tool’s file is not touched while it works'); assert.equal(await page.evaluate(() => document.querySelector('iframe[name=ed-canvas]').contentWindow.document.documentElement.classList.contains('ed-on')), false, 'editing waits');
await disk(D + 'photo.jpg', 'x'); await disk(D + 'editor.js', 'alert(1)'); await disk('notes.sh', 'x'); await agent.getByText(/Not taken along: .*(photo\.jpg|editor\.js|notes\.sh)/).waitFor(); await shot('3-changed'); say('changes show at once');

await btn('Discard').click(); await ready(); await same(I, local('index.html')); await same(D + 'style.css', css); assert.match(await disk('.handpress/replaced/' + I), /Made in Linux/); assert.equal(await disk(D + 'photo.jpg'), 'x', 'what is not the site’s stays'); assert.equal(saves(), start); say('discard puts the files back');

const type = async (loc, t) => { await loc.click(); await page.keyboard.press('Meta+a'); await page.keyboard.type(t); };
await type(f.locator('h1'), 'Typed here'); await until('my edit in Linux', async () => (await disk(I)).includes('Typed here'));
await swap(I, '</main>', one + '</main>'); await view.getByText('Any morning.').waitFor(); await view.getByRole('heading', { name: 'Typed here' }).waitFor();
await btn('Save').click(); await until('the commit', () => saves() === start + 1); assert.ok(local('index.html').includes('Typed here')); assert.match(local('index.html'), /<h2 data-e="t\d+">Visit us/); await same(I, local('index.html')); assert.ok(!fs.existsSync(SITE + 'photo.jpg'));
assert.match(fs.readFileSync(LOG, 'utf8'), /Agent: edit /); await ready(); await page.waitForTimeout(1500); await same(I, local('index.html')); assert.equal(await page.locator('.ed-agent-view').count(), 0); await shot('4-saved'); say('your edits and the tool’s in one save');

await page.reload(); await ready(); if (!await agent.isVisible()) await bar.getByRole('button', { name: /^Agent/ }).click(); await until('the site again', async () => { await disk('.handpress/looking-at.md', 'old'); await f.locator('h1').click(); await page.waitForTimeout(400); await f.locator('footer').click({ position: { x: 2, y: 2 } }); await page.waitForTimeout(400); return await disk('.handpress/looking-at.md') !== 'old'; }); say('connected again after a reload');
await swap(D + 'about.html', 'Open early', 'Open late'); await bar.getByRole('button', { name: /^Agent · changed/ }).waitFor(); if (!await agent.isVisible()) await bar.getByRole('button', { name: /^Agent/ }).click(); await agent.getByText('Home (index.html)').waitFor();
await btn('Save').click(); await until('the second commit', () => saves() === start + 2); for (const p of ['index.html', 'about.html']) assert.match(local(p), /promo\.t1">Open late</, p); await ready(); await page.waitForTimeout(1500); await same(I, local('index.html')); say('a shared block changes on every page');

if (!await agent.isVisible()) await bar.getByRole('button', { name: /^Agent/ }).click();
await type(f.locator('h1'), 'Mine'); await swap(I, 'Typed here', 'Theirs'); await agent.getByText('Changed both here and by your tool').waitFor(); await shot('5-both');
await btn('Mine').click(); await until('mine', async () => (await disk(I)).includes('>Mine<')); assert.match(await disk('.handpress/replaced/' + I), /Theirs/); await ready(); say('changed in both places: you choose');

await swap(I, '>Mine<', '>Taken over<'); await view.getByRole('heading', { name: 'Taken over' }).waitFor(); await btn('Edit it first').click(); await ready(); await until('the draft', async () => await f.locator('h1').innerText() === 'Taken over');
await type(f.locator('h1'), 'Changed by hand'); await until('the draft in Linux', async () => (await disk(I)).includes('Changed by hand')); assert.equal(saves(), start + 2); say('edit it first');

// closed before it was saved: the change is still in Linux, and opens by itself
await swap(I, 'Changed by hand', 'Not saved'); await view.getByRole('heading', { name: 'Not saved' }).waitFor(); await page.waitForTimeout(900); await page.reload();
await view.getByRole('heading', { name: 'Not saved' }).waitFor({ timeout: 40000 }); assert.equal(saves(), start + 2); await shot('6-back'); say('a change that is not saved survives a reload');
await btn('Discard').click(); await ready(); await until('the draft again', async () => (await disk(I)).includes('Changed by hand'));

const second = watch(await ctx.newPage()); await second.goto(BASE + '/'); await second.locator('.ed-bar').getByRole('button', { name: /^Agent/ }).click(); await second.frameLocator('.ed-agent-frame').getByText('in another tab').waitFor({ timeout: 40000 }); await second.close(); say('one tab at a time');

assert.deepEqual(errors, []); assert.deepEqual(says, []); await browser.close(); console.log('agent: all passed'); process.exit();
