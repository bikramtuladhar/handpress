/**
 * The Agent panel in a real browser: real Linux and the real Claude Code, talking to a pretend
 * Anthropic API that plays a script, with GitHub mocked. Same set-up as test/browser.mjs, plus
 * AGENT_OWNER=admin@example.com and editor2@example.com added to ADMIN_EMAILS.
 *   BASE=http://localhost:8787 SITE_ROOT=example/site/ MOCK_LOG=/tmp/mock-github.log node test/agent.mjs
 * The first run downloads Claude Code (165 MB) into PROFILE, a browser profile that is kept.
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { signSession } from '../src/lib.js';
import { relay, PORT } from '../src/agent/relay.mjs';
const BASE = process.env.BASE || 'http://localhost:8787', LOG = process.env.MOCK_LOG || '/tmp/mock-github.log', ROOT = process.env.SITE_ROOT, SHOTS = process.env.SHOTS;
const PROFILE = process.env.PROFILE || path.join(os.tmpdir(), 'handpress-agent-profile');
const log = () => fs.readFileSync(LOG, 'utf8'), saves = () => (log().match(/^COMMIT /gm) || []).length;
const w = '/work/';

/* ------------------------------------------------ the pretend API: one script per request */
const tell = { heading: { file_path: w + 'index.html' } };
const SCRIPTS = {
  'Change the heading': [
    ['Read', { file_path: '/data/owner/.claude/.credentials.json' }], ['Read', { file_path: '/proc/self/environ' }], ['Write', { file_path: '/data/owner/x', content: 'x' }], ['Bash', { command: 'id' }],
    ['Read', tell.heading], ['Edit', { ...tell.heading, old_string: 'Bread, slowly', new_string: 'Bread, by hand' }],
    ['Edit', { ...tell.heading, old_string: '</main>', new_string: '<section><h2>Visit us</h2><p>Any morning.</p></section></main>' }],
    ['Read', { file_path: w + 'style.css' }], ['Edit', { file_path: w + 'style.css', old_string: '--accent: #9a6b3f', new_string: '--accent: #00ff00' }],
    ['Write', { file_path: w + 'editor.js', content: 'alert(1)' }], 'The heading now says “Bread, by hand”.'],
  'Add a page': [['Write', { file_path: w + 'tour.html', content: '<!DOCTYPE html><html><head><title>Tour</title><script>try{parent.document.title="broken out"}catch(e){}document.cookie="x=1";localStorage.setItem("a",1);document.documentElement.id="ran"</script></head><body><main><h1>Our tour</h1></main></body></html>' }], 'Added the tour page.'],
  'Shared nav': [['Read', { file_path: w + 'about.html' }], ['Edit', { file_path: w + 'about.html', old_string: '<nav data-component="site-nav">', new_string: '<nav data-component="site-nav" class="wide">' }], 'The menu is wider.'],
  'Add the logo': [['Write', { file_path: w + 'yt.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#f00"/></svg>' }],
    ['Read', { file_path: w + 'style.css' }], ['Edit', { file_path: w + 'style.css', old_string: ':root {', new_string: '.logo{display:inline-block;width:40px;height:40px;background:#f00;-webkit-mask:var(--ic) center/contain no-repeat;mask:var(--ic) center/contain no-repeat}.here{--ic:url(loaf.svg)}.new{--ic:url("yt.svg")}\n:root {' }],
    ['Read', tell.heading], ['Edit', { ...tell.heading, old_string: '</main>', new_string: '<p><a class="logo here" href="https://www.youtube.com/"></a><a class="logo new" href="https://www.youtube.com/"></a><a class="logo" style="--ic:url(loaf.svg)" href="https://www.youtube.com/"></a><img class="pic" src="yt.svg" alt="" width="40" height="40"></p></main>' }], 'The logo is in.'],
  'Slow one': [['Read', tell.heading], ['Edit', { ...tell.heading, old_string: 'Any morning.', new_string: 'Any evening.' }], ['Wait'], 'Never'],
  'What do you think': [['Edit', { ...tell.heading, old_string: 'Any morning.', new_string: 'x' }], ['Write', { file_path: w + 'new.html', content: 'x' }], 'I would add the opening hours.'],
  'Make the change': [['Read', tell.heading], ['Edit', { ...tell.heading, old_string: 'Any morning.', new_string: 'Any morning from seven.</p><p>Closed on Monday.' }], 'The hours are in.'],
  'Also Tuesday': [['Read', tell.heading], ['Edit', { ...tell.heading, old_string: 'Closed on Monday.', new_string: 'Closed on Monday and Tuesday.' }], 'Tuesday, too.'],
  'This text': [['Read', { ...tell.heading, limit: 30 }], 'I looked at it.']
};
const results = []; let asked = '', sent = '', model = '';
const api = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  const j = b ? JSON.parse(b) : {};
  if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
  const words = m => typeof m.content === 'string' ? m.content : m.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  let script = null, n = 0;
  for (const m of j.messages) {
    if (m.role !== 'user') continue;
    const s = Object.keys(SCRIPTS).find(k => words(m).includes(k));
    if (s) { script = SCRIPTS[s]; n = 0; if ((j.tools || []).length) { model = j.model; asked = words(m); sent = j.messages.map(words).join('\n'); } }
    if (Array.isArray(m.content)) for (const c of m.content) if (c.type === 'tool_result') { n++; results[n - 1] = JSON.stringify(c.content); }
  }
  const step = (j.tools || []).length && script ? script[n] : 'ok';
  if (step?.[0] === 'Wait') return;                        // never answers
  const tool = Array.isArray(step), send = (e, o) => res.write(`event: ${e}\ndata: ${JSON.stringify({ type: e, ...o })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', { message: { id: 'msg_' + Math.random(), type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: 'toolu_' + n + Date.now(), name: step[0], input: {} } : { type: 'text', text: '' } });
  send('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(step[1]) } : { type: 'text_delta', text: step || 'ok' } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', {}); res.end();
});
await new Promise(ok => api.listen(0, '127.0.0.1', ok));

/* ------------------------------------------------ the browser */
const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', viewport: { width: 1400, height: 900 } });
const signIn = async email => { await ctx.clearCookies(); await ctx.addCookies([{ name: 'sess', value: await signSession(email, 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]); };
const compact = !!process.env.COMPACT;                    // the editor without the workspace around it
const open = async (at = '/') => {
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => { if (!/sandbox|cross-origin/i.test(e.message)) console.log('PAGE ERROR', e.message); });
  page.on('console', m => m.type() === 'error' && process.env.VERBOSE && console.log('[console]', m.text().slice(0, 300)));
  page.on('dialog', d => d.accept());
  await page.addInitScript(c => { if (origin === 'null') return; if (c) localStorage.setItem('ed-compact', '1'); else localStorage.removeItem('ed-compact'); }, compact);
  await page.goto(BASE + at);
  await page.waitForFunction(() => /Click any text|unsaved edit/.test(document.querySelector('.ed-status')?.textContent || ''));
  await page.locator('.ed-drawer button', { hasText: 'Close' }).click({ timeout: 500 }).catch(() => {});
  return page;
};
const shot = (page, n) => SHOTS && page.screenshot({ path: `${SHOTS}/${n}.png` });
const agentBtn = page => page.locator('.ed-bar button', { hasText: /^Agent/ });
const status = (page, re) => page.waitForFunction(s => new RegExp(s).test(document.querySelector('.ed-status')?.textContent || ''), re.source)
  .catch(async e => { await shot(page, 'agent-fail'); throw new Error(`Waited for ${re}, but the bar says: ${await page.locator('.ed-status').first().textContent()}`); });
const local = p => fs.readFileSync(ROOT + p, 'utf8');

await signIn('editor2@example.com');
const other = await open();
await other.waitForTimeout(300);
assert.equal(await agentBtn(other).isVisible(), false, 'hidden from other editors');
assert.deepEqual(await other.evaluate(() => Promise.all(['agent', 'agent/blob?sha=' + 'a'.repeat(40)].map(p => fetch('/api/' + p).then(r => r.status)))), [403, 403]);
await other.close();

await signIn('admin@example.com');
let page = await open();
await page.evaluate(async () => { localStorage.removeItem('ed-draft'); for (const d of await indexedDB.databases()) indexedDB.deleteDatabase(d.name); });   // left by a run that stopped halfway
await page.close();
page = await open();
await agentBtn(page).click();
await page.getByText(/^npx handpress agent (install )?http/).first().waitFor(); assert.equal(await page.locator('.ed-agent-cmd').first().textContent(), `npx handpress agent ${process.platform === 'darwin' ? 'install ' : ''}${BASE}`);
await shot(page, 'agent-1');
const r = await relay({ sites: [BASE], test: { api: `http://pretend.test:${api.address().port}` } });
console.log('owner only, helper missing ok');

// the helper itself: this address only, this site only, and no way out but Anthropic
{
  const get = (p, headers = {}) => new Promise(ok => http.get({ host: '127.0.0.1', port: PORT, path: p, headers }, m => { m.resume(); ok(m); }));
  assert.equal((await get('/')).headers['content-security-policy'], `frame-ancestors ${BASE}`);
  assert.equal((await get('/', { host: `evil.example:${PORT}` })).statusCode, 403);
  for (const p of ['/vm/../package.json', '/vm/%2e%2e/package.json', '/relay.mjs', '/etc/passwd', '/parse5/../../../package.json']) assert.equal((await get(p)).statusCode, 404, p);
  const { WebSocket } = await import('ws');
  const dial = (origin, host, port) => new Promise(ok => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/net/`, { origin });
    ws.on('error', () => ok('no'));
    ws.on('open', () => { const b = Buffer.alloc(8 + host.length); b[0] = 1; b.writeUInt32LE(1, 1); b[5] = 1; b.writeUInt16LE(port, 6); b.write(host, 8); ws.send(b); });
    ws.on('message', m => { if (m[0] === 4) { ws.close(); ok('closed ' + m[5]); } });
  });
  assert.equal(await dial(BASE, 'api.anthropic.com', 443), 'no', 'another page cannot use the connection');
  for (const [host, port] of [['example.com', 443], ['api.anthropic.com', 80], ['127.0.0.1', PORT], ['localhost', 22]]) assert.equal(await dial(`http://127.0.0.1:${PORT}`, host, port), 'closed 72', host);
}
console.log('helper refuses everything else ok');

// an unsaved edit of the owner's goes along
const canvas = compact ? page.mainFrame() : page.frame({ name: 'ed-canvas' });
await page.locator('.ed-drawer:visible button', { hasText: 'Close' }).click();
await canvas.locator('main p').first().click();
await page.keyboard.press('End'); await page.keyboard.type(' Mine.');
await status(page, /1 unsaved edit/);
await agentBtn(page).click();
await page.locator('.ed-agent button', { hasText: 'Connect' }).click();
const vm = page.frameLocator('.ed-agent-frame');
await vm.locator('textarea').waitFor({ timeout: +process.env.FIRST || 90000 });
if (await vm.getByRole('button', { name: 'New chat' }).isVisible()) await vm.getByRole('button', { name: 'New chat' }).click();      // left by the last run
if (await vm.getByRole('button', { name: 'Send to Claude' }).isVisible()) await vm.getByRole('button', { name: 'Change the site' }).click();
await vm.getByText('Claude also gets your 1 unsaved edit.').waitFor();
await vm.getByText('Looking at: Home').waitFor();
await vm.getByText('Selected: Text: Since 2011 Mine.').waitFor();
await canvas.locator('main h1').click();                  // the panel follows
await vm.getByText('Selected: Heading: Bread, slowly').waitFor();
await shot(page, 'agent-2');
const send = async text => { await vm.locator('textarea').fill(text); await vm.getByRole('button', { name: 'Send to Claude' }).click(); };
const t0 = Date.now(), before = saves();
await send('Change the heading');
await status(page, /Claude is working on a copy/);
await vm.getByText('The heading now says').waitFor({ timeout: 20000 });
console.log(`first answer after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
for (const i of [0, 1, 2, 3]) assert.match(results[i], /denied|not allowed|permission|No such tool|haven't granted/i, `step ${i} refused: ${results[i]}`);
const view = page.frameLocator('.ed-agent-view').last();   // two for a moment, while a new version is drawn
await view.getByText('Bread, by hand').waitFor();
await view.getByText('Mine.').waitFor();
await view.locator('section[data-ed-new]').waitFor();                 // the last version, not one of the live ones
await view.getByText('Not saved yet').nth(1).waitFor();
assert.deepEqual(await view.locator('[data-ed-new]').evaluateAll(n => n.map(x => x.tagName + ' ' + x.textContent)), ['H1 Bread, by hand', 'SECTION Visit usAny morning.'], 'only what Claude changed is marked');
assert.equal(await view.getByText('Not saved yet').count(), 2);
await vm.getByText('Claude also tried to change editor.js').waitFor();
assert.match(asked, /Asked while looking at index\.html/);
assert.match(asked, /Selected element[^\n]*data-e="t2", index\.html line \d+/);
assert.ok(asked.includes('<h1 data-e="t2">Bread, slowly</h1>'), asked);
assert.match(asked, /style\.css:\d+ h1/);
// a click on Claude's version points at it, too
await view.getByText('Any morning.').click();
await vm.getByText('Selected: Text: Any morning.').waitFor();
await send('This text');
await vm.getByText('I looked at it.').waitFor({ timeout: 20000 });
assert.match(asked, /<p data-e="t\d+">Any morning\.<\/p>/, asked);
await view.getByText('Any morning.').waitFor();
assert.equal(await view.locator('html').evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()), '#00ff00', 'its styles, too');
await status(page, /Claude’s version/);
assert.equal(saves(), before, 'nothing saved without a click');
await shot(page, 'agent-3');
console.log('edit, preview, limits ok');

await send('Add a page');
await vm.getByText('Added the tour page.').waitFor({ timeout: 20000 });
await vm.getByRole('button', { name: 'tour.html' }).click();
await view.getByText('Our tour').waitFor();
await vm.getByRole('button', { name: 'Keep as a draft' }).waitFor();
assert.equal(await view.locator('html').getAttribute('id'), 'ran', 'its scripts run');
assert.notEqual(await page.title(), 'broken out', 'and reach nothing');
await vm.getByRole('button', { name: 'Publish now', exact: true }).click();
if (!compact) await vm.getByText('Saved. The site updates').waitFor();   // there the page reloads at once, panel and all
else await page.waitForEvent('load');
assert.equal(saves(), before + 1, 'one commit');
assert.match(log().trim().split('\n').at(-1), /COMMIT Claude: Change the heading :: (?=.*index\.html)(?=.*style\.css)(?=.*tour\.html)/);
assert.match(local('index.html'), /Mine\.[\s\S]*Bread, by hand[\s\S]*<h2 data-e="t\d+">Visit us<\/h2>/);
for (const f of ['index.html', 'tour.html']) assert.doesNotMatch(local(f), /data-ed-|Not saved yet/, 'no marks in the saved files');
assert.match(local('tour.html'), /<h1 data-e="t\d+">Our tour/);
assert.doesNotMatch(local('editor.js'), /^alert/);
console.log('follow-up, new page, one save ok');
await status(page, /Click any text/);
assert.match(await (compact ? page.mainFrame() : page.frame({ name: 'ed-canvas' })).locator('h1').first().textContent(), /by hand/);
if (compact) { await agentBtn(page).click(); await vm.locator('textarea').waitFor({ timeout: 30000 }); }

await send('Slow one');
await view.getByText('Any evening.').waitFor().catch(async e => { await shot(page, 'agent-fail'); console.log('PANEL', (await vm.locator('main').innerText()).slice(-300), results.slice(0, 2).map(r => r.slice(0, 700)), await page.locator('.ed-agent-view').count()); throw e; });             // on the page while Claude still works
assert.equal(await view.locator('[data-ed-now]').textContent(), 'Any evening.');
assert.ok(await view.locator('[data-ed-now]').evaluate(n => { const r = n.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), 'scrolled to it');
await shot(page, 'agent-live');
await vm.getByRole('button', { name: 'Stop' }).click();
await vm.getByText('Stopped. Nothing changed.').waitFor();
await status(page, /Click any text/);
await send('Change the heading');                         // the words are gone now: Claude's edit fails, the style is already there
await vm.getByRole('button', { name: 'Discard' }).click({ timeout: 20000 });
await vm.getByText('Discarded. Nothing changed.').waitFor();
await status(page, /Click any text/);
assert.equal(await page.locator('.ed-agent-view').count(), 0);
assert.equal(saves(), before + 1);
await shot(page, 'agent-4');
console.log('stop, discard ok');

// chat: Claude reads and answers, cannot write, and the page stays free to edit
{ const was = local('index.html'), list = vm.locator('label.tool select').nth(1), mode = n => vm.locator('.modes button', { hasText: n }).click();
  await vm.getByRole('button', { name: 'New chat' }).click(); await list.waitFor({ timeout: 30000 }); await shot(page, 'agent-models');
  assert.deepEqual((await list.locator('option').allInnerTexts()).slice(0, 2), ['Default', 'Opus']); await list.selectOption('sonnet'); await vm.getByText(/^Sonnet \d/).waitFor();
  await mode('Chat'); await vm.locator('textarea').fill('What do you think?'); await vm.locator('textarea').press('Enter');
  await vm.getByText('You can go on editing.').waitFor(); await status(page, /Click any text/);
  await vm.locator('.turn .said', { hasText: 'opening hours' }).waitFor({ timeout: 20000 }); await vm.getByRole('button', { name: 'Make this change' }).waitFor(); await shot(page, 'agent-talk');
  assert.match(model, /sonnet/); assert.match(asked, /This is a conversation/); for (const i of [0, 1]) assert.match(results[i], /No such tool|not enabled|denied|unavailable/i, results[i]);
  assert.equal(await vm.getByRole('button', { name: 'Save', exact: true }).count(), 0); assert.equal(await page.locator('.ed-agent-view').count(), 0);
  await vm.getByRole('button', { name: 'Make this change' }).click(); await vm.getByText('The hours are in.').waitFor({ timeout: 20000 }); assert.match(asked, /change the files now/);
  await view.getByText('Any morning from seven.').waitFor();
  // the new element got its key, so the file was written again: the next request must still get it whole
  await mode('Change the site'); await send('Also Tuesday'); await vm.getByText('Tuesday, too.').waitFor({ timeout: 20000 }); assert.doesNotMatch(results.slice(0, 2).join(), /NUL|error/); await view.getByText('Closed on Monday and Tuesday.').waitFor();
  await vm.getByRole('button', { name: 'Discard' }).click(); await vm.getByText('Discarded. Nothing changed.').waitFor();
  assert.equal(local('index.html'), was); await mode('Change the site'); await list.selectOption('');
  await vm.getByRole('button', { name: 'Earlier chats' }).click(); await vm.locator('.list .open').nth(1).click(); console.log('chat, models, then a change ok'); }

// the chat is still there after a reload, and Claude remembers it
const back = async () => { await page.reload(); await status(page, /Click any text/); await agentBtn(page).click(); await vm.locator('textarea').waitFor({ timeout: 30000 }); };
await back();
assert.deepEqual(await vm.locator('.turn .ask').allInnerTexts(), ['Change the heading', 'This text', 'Add a page', 'Slow one', 'Change the heading']);
assert.deepEqual((await vm.locator('.turn .note').allInnerTexts()).map(t => t.split(' · ')[1]), ['Saved', 'Saved', 'Saved', 'Stopped', 'Discarded']);
await vm.getByText('Added the tour page.').waitFor();
await shot(page, 'agent-chat');
await send('This text');
await vm.locator('.turn', { hasText: 'I looked at it.' }).nth(1).waitFor({ timeout: 20000 });
assert.match(sent, /Add a page[\s\S]*Added the tour page|Add a page[\s\S]*This text/, 'the same conversation');
assert.match(asked, /new copy of the site[^)]*not saved/);
// another chat knows nothing of it
await vm.getByRole('button', { name: 'New chat' }).click();
assert.equal(await vm.locator('.turn').count(), 0);
await send('This text'); await vm.getByText('I looked at it.').waitFor({ timeout: 20000 });
assert.doesNotMatch(sent, /Add a page/);
// Claude Code lost it: Claude is told what was said
const frame = () => page.frames().find(f => /127\.0\.0\.1/.test(f.url()));
await frame().evaluate(() => { const c = JSON.parse(localStorage.chats); c[0].session = crypto.randomUUID(); localStorage.chats = JSON.stringify(c); });
await back();
assert.equal(await vm.locator('.turn').count(), 1, 'the last chat opens');
await send('This text'); await vm.locator('.turn', { hasText: 'I looked at it.' }).nth(1).waitFor({ timeout: 20000 });
assert.match(asked, /Earlier in this conversation:\nOwner: This text\nYou: I looked at it\./);
// the list: open one, delete one
await vm.getByRole('button', { name: 'Earlier chats' }).click(); await shot(page, 'agent-chats');
const n = await vm.locator('.list li').count();
await vm.locator('.list li').first().getByRole('button', { name: 'Delete' }).click();
await vm.getByText('Delete for good?').click();
await page.waitForTimeout(200); assert.equal(await vm.locator('.list li').count(), n - 1);
await vm.locator('.list .open').first().click();
assert.equal(await vm.locator('.turn').count(), 6);
console.log('chats kept, resumed, listed, deleted ok');
// a new page by Claude can be kept as a draft, changed by hand, and is not published
{ const was = saves(); SCRIPTS['Make a draft page'] = [['Write', { file_path: w + 'spring.html', content: fs.readFileSync(ROOT + 'about.html', 'utf8').replace(/(<h1[^>]*>)[^<]*/, '$1Spring') }], 'The spring page is there.'];
  await vm.getByRole('button', { name: 'New chat' }).click(); await send('Make a draft page');
  await vm.getByRole('button', { name: 'Keep as a draft' }).click({ timeout: 20000 });
  await page.waitForFunction(() => { const w = document.querySelector('iframe[name=ed-canvas]')?.contentWindow || window; return /page=spring/.test(w.location.search) && w.document.documentElement.classList.contains('ed-on'); }, null, { timeout: 20000 });
  const spot = compact ? page : page.frameLocator('iframe[name=ed-canvas]');
  await spot.locator('h1').click(); await page.keyboard.press('Meta+a'); await page.keyboard.type('Spring by hand'); await status(page, /Draft: only you see this page/);
  await agentBtn(page).click(); await vm.getByText('Yours to edit now').waitFor({ timeout: 30000 }); await shot(page, 'agent-draft');
  assert.equal(saves(), was, 'not published'); assert.equal(fs.existsSync(ROOT + 'spring.html'), false);
  await page.locator('.ed-bar').getByRole('button', { name: /^Save \(/ }).click(); await page.locator('.ed-modal input').uncheck(); await page.locator('.ed-modal').getByRole('button', { name: 'Publish' }).click();
  await status(page, /Nothing published/); await page.evaluate(() => localStorage.removeItem('ed-draft')); await page.goto(BASE + '/'); await status(page, /Click any text/); await agentBtn(page).click(); await vm.locator('textarea').waitFor({ timeout: 30000 });
  console.log('new page kept as a draft ok'); }

// logos drawn as masks are painted in the unsaved version, which survives Refresh and a reload
const red = async loc => { await loc.scrollIntoViewIfNeeded(); const png = (await loc.screenshot()).toString('base64');
  return page.evaluate(async b => { const i = new Image(); i.src = 'data:image/png;base64,' + b; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let p = 0; p < d.length; p += 4) if (d[p] > 200 && d[p + 1] < 60 && d[p + 2] < 60) n++; return n / (d.length / 4); }, png); };
const logos = async when => { await view.locator('.pic').waitFor(); await page.waitForTimeout(400); for (const c of ['.here', '.new', '[style*="--ic"]', '.pic']) { const n = await red(view.locator(c)); assert.ok(n > .15, `${when}: ${c} is painted (${n})`); } };
const mine = (await vm.getByRole('button', { name: 'New chat' }).click(), saves());
await send('Add the logo'); await vm.getByRole('button', { name: 'Save', exact: true }).waitFor({ timeout: 20000 });
await logos('first'); await shot(page, 'agent-logo');
await page.locator('.ed-bar').getByRole('button', { name: 'Refresh' }).click();
await status(page, /Drawn again/); await logos('refresh');
await page.reload(); await logos('reload'); await status(page, /Claude’s version/);
await vm.getByRole('button', { name: 'Save', exact: true }).waitFor({ timeout: 30000 });
assert.match(await vm.locator('.turn .note').last().innerText(), /Not saved yet/); await logos('panel back'); await shot(page, 'agent-kept');
await send('This text'); await vm.getByText('I looked at it.').waitFor({ timeout: 20000 });      // and Claude can go on from it
assert.match(sent, /Add the logo/); assert.doesNotMatch(asked, /new copy of the site/); await logos('follow-up');
r.close(); r.closeAllConnections?.();                     // the helper is off: still there, still can be saved
await page.reload(); await logos('no helper');
await page.locator('.ed-agent-help').getByRole('button', { name: 'Save', exact: true }).click({ timeout: 15000 });
await page.waitForTimeout(1500); assert.equal(saves(), mine + 1); assert.match(local('yt.svg'), /<rect/); assert.match(local('index.html'), /class="logo new"/);
await page.reload(); await status(page, /Click any text/); assert.equal(await page.locator('.ed-agent-view').count(), 0, 'gone once saved');
console.log('logos, refresh, kept over reloads ok');

await ctx.close(); r.close(); api.close();
