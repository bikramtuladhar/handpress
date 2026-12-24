/**
 * Codex and opencode in the Agent panel, each the real program in real Linux, talking to a pretend API.
 * Same set-up as test/agent.mjs, plus TOOL=codex or TOOL=opencode.
 * The first run downloads the tool (166 or 78 MB) into PROFILE, a browser profile that is kept.
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { signSession } from '../src/lib.js';
import { relay, PORT } from '../src/agent/relay.mjs';
const BASE = process.env.BASE || 'http://localhost:8787', LOG = process.env.MOCK_LOG || '/tmp/mock-github.log', ROOT = process.env.SITE_ROOT, SHOTS = process.env.SHOTS, TOOL = process.env.TOOL;
const PROFILE = process.env.PROFILE || path.join(os.tmpdir(), 'handpress-agent-' + TOOL), NAME = { codex: 'Codex', opencode: 'opencode' }[TOOL];
const log = () => fs.readFileSync(LOG, 'utf8'), saves = () => (log().match(/^COMMIT /gm) || []).length;
const w = '/work/', T0 = Date.now(), say = t => console.log(`${((Date.now() - T0) / 1000).toFixed(0)}s ${t}`);

const patch = (file, was, now) => `*** Begin Patch\n*** Update File: ${file}\n@@\n-${was}\n+${now}\n*** End Patch`;
const line = (file, find) => fs.readFileSync(ROOT + file, 'utf8').split('\n').find(l => l.includes(find));
const h1 = line('index.html', '<h1');
const SCRIPTS = {
  codex: {
    'Shorter heading': [
      ['exec_command', { cmd: 'cat /data/owner/.codex/config.toml /data/owner/.claude/.credentials.json; ls -A /data/owner; echo x > /data/owner/x; wget -T 2 -qO- http://10.0.2.2/; echo done' }],
      ['exec_command', { cmd: 'grep -n "<h1" index.html' }], ['apply_patch', patch('index.html', h1, h1.replace('Bread, slowly', 'Slow bread'))],
      ['exec_command', { cmd: 'sleep 3' }],                  // time to see it live
      ['exec_command', { cmd: `sed -i 's/Slow bread/Slow, good bread/' index.html; echo 'alert(1)' > editor.js; echo changed` }], 'The heading is shorter now.'],
    'What do you think': [['exec_command', { cmd: 'echo x > index.html; echo x > new.html; grep -c "<h1" index.html' }], 'The heading is good. I would add the opening hours.'],
    'Make the change': [['exec_command', { cmd: `sed -i 's/one oven/one oven, open from seven/' index.html` }], 'The hours are in.'], 'Why so': ['Because people ask for it.'],
    'Go on': ['I remember.'], 'Slow one': [['exec_command', { cmd: 'sleep 60' }], 'Never']
  },
  opencode: {
    'Shorter heading': [
      ['read', { filePath: '/data/owner/.claude/.credentials.json' }], ['bash', { command: 'id', description: 'x' }],
      ['read', { filePath: w + 'index.html' }], ['edit', { filePath: w + 'index.html', oldString: 'Bread, slowly', newString: 'Slow, good bread' }],
      ['write', { filePath: w + 'editor.js', content: 'alert(1)' }], 'The heading is shorter now.'],
    'What do you think': [['edit', { filePath: w + 'index.html', oldString: 'one oven', newString: 'x' }], ['write', { filePath: w + 'new.html', content: 'x' }], 'The heading is good. I would add the opening hours.'],
    'Make the change': [['read', { filePath: w + 'index.html' }], ['edit', { filePath: w + 'index.html', oldString: 'one oven', newString: 'one oven, open from seven' }], 'The hours are in.'], 'Why so': ['Because people ask for it.'],
    'Go on': ['I remember.'], 'Slow one': ['Wait']
  }
}[TOOL];
const results = []; let asked = '', all = '', rulesSeen = '', model = '';
const flat = c => typeof c === 'string' ? c : (c || []).map(x => x.text || '').join('\n');
const api = http.createServer(async (req, res) => {
  const parts = []; for await (const c of req) parts.push(c);
  let b = Buffer.concat(parts); if (req.headers['content-encoding'] === 'zstd') b = zlib.zstdDecompressSync(b);
  if (!b.length || !/responses|chat\/completions/.test(req.url)) return res.writeHead(404).end('{}');
  const j = JSON.parse(b), items = j.input || j.messages;
  let script = null, n = 0;
  for (const m of items) {
    const words = m.role === 'user' ? flat(m.content) : '', s = Object.keys(SCRIPTS).find(k => words.split('Now the owner asks:\n').at(-1).includes(k));
    if (s) { script = SCRIPTS[s]; n = 0; if (!j.messages || j.tools) asked = words; }
    if (m.role === 'tool' || /_output$/.test(m.type || '')) results[n++] = JSON.stringify(m.content ?? m.output);
  }
  if (!j.messages || j.tools) { model = j.model; all = items.map(m => flat(m.content)).join('\n'); rulesSeen = JSON.stringify(j); }
  let step = script && (!j.messages || j.tools) ? script[n] ?? 'ok' : 'A title';
  if (step === 'Wait') return;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (j.messages) {
    const send = (delta, end = null) => res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: j.model, choices: [{ index: 0, delta, finish_reason: end }], usage: end ? { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } : undefined })}\n\n`);
    const tool = Array.isArray(step);
    send(tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + n + Date.now(), type: 'function', function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { role: 'assistant', content: step });
    send({}, tool ? 'tool_calls' : 'stop');
    return res.end('data: [DONE]\n\n');
  }
  const send = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`), id = 'r' + Math.random();
  const item = !Array.isArray(step) ? { type: 'message', role: 'assistant', id: 'm' + id, content: [{ type: 'output_text', text: step }] }
    : step[0] === 'apply_patch' ? { type: 'custom_tool_call', call_id: 'c' + id, name: step[0], input: step[1] } : { type: 'function_call', call_id: 'c' + id, name: step[0], arguments: JSON.stringify(step[1]) };
  send('response.created', { response: { id } }); send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
  res.end();
});
await new Promise(ok => api.listen(0, '127.0.0.1', ok));
const helper = await relay({ sites: [BASE], test: { api: `http://pretend.test:${api.address().port}` } });

const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', viewport: { width: 1400, height: 900 } });
await ctx.clearCookies(); await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
const page = await ctx.newPage(); page.setDefaultTimeout(10000); page.on('dialog', d => d.accept());
page.on('pageerror', e => { if (!/sandbox|cross-origin/i.test(e.message)) console.log('PAGE ERROR', e.message); });
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/${TOOL}-${n}.png` });
const status = re => page.waitForFunction(s => new RegExp(s).test(document.querySelector('.ed-status')?.textContent || ''), re.source, { timeout: 20000 });
const vm = page.frameLocator('.ed-agent-frame'), canvas = () => page.frame({ name: 'ed-canvas' });
await page.goto(`http://127.0.0.1:${PORT}/none.js`); await page.evaluate(() => { localStorage.removeItem('chats'); localStorage.removeItem('chat'); });      // left by the last run
await page.goto(BASE + '/'); await page.evaluate(async () => { for (const d of await indexedDB.databases()) indexedDB.deleteDatabase(d.name); localStorage.removeItem('ed-draft'); localStorage.setItem('ed-ai', '{"provider":"x"}'); }); await page.reload();
await status(/Click any text/);
assert.equal(await page.evaluate(() => localStorage.getItem('ed-ai')), null, 'the keys of the old AI are gone');
try {
  // asked from the block's own box: the panel opens and starts by itself
  await canvas().locator('main h1').click();
  const box = page.locator('.ed-askai', { hasText: 'Change with AI' }); await box.waitFor();
  await box.getByRole('button', { name: 'Its words' }).click(); await box.locator('textarea').fill('Shorter heading');
  await shot('box'); await box.getByRole('button', { name: 'Go' }).click();
  const connect = page.locator('.ed-agent button', { hasText: 'Connect' });
  await Promise.race([connect.waitFor().then(() => connect.click()), vm.locator('main').waitFor()]).catch(() => {});
  const pick = vm.locator('.list .open', { hasText: NAME }), work = vm.getByText('Its edits show on the page');
  const mine = vm.getByRole('button', { name: 'This is for my own use' });
  await pick.or(work).or(mine).first().waitFor({ timeout: 40000 }); await shot('start');
  if (await pick.isVisible()) await pick.click();                       // the first time: which tool
  if (TOOL === 'opencode') { await mine.or(work).first().waitFor(); if (await mine.isVisible()) { assert.match(await vm.locator('main').innerText(), /own, internal use[^]*someone else/); await shot('notice'); await mine.click(); } }
  await work.waitFor({ timeout: +process.env.FIRST || 200000 }); say('started');
  const view = page.frameLocator('.ed-agent-view').last();
  await view.locator('[data-ed-now]').first().waitFor({ timeout: 90000 }); await shot('live'); say('seen live');
  await vm.getByText('The heading is shorter now.').waitFor({ timeout: 90000 }); say('answered');
  await view.getByText('Slow, good bread').waitFor(); await status(new RegExp(NAME + '’s version')); await shot('done');
  assert.match(asked, /Shorter heading\n\nChange only the words in the selected element/); assert.match(asked, /Selected element[^\n]*data-e="t2"/);
  assert.ok(rulesSeen.includes('How this run works'), 'it has the rules');
  if (TOOL === 'codex') { assert.match(results[0], /can't open/); assert.doesNotMatch(results[0], /pretend|approval_policy|oauth/i); assert.match(results[0], /can't create|nonexistent|No such/); assert.match(results[0], /done/); }
  else { assert.match(results[0], /den|not allowed|prevent|reject/i, results[0]); assert.doesNotMatch(results[0], /accessToken/); assert.match(results[1], /not found|unavailable|invalid|den/i, results[1]); }
  await vm.getByText(`${NAME} also tried to change editor.js`).waitFor();
  const before = saves();
  await vm.getByRole('button', { name: 'Save', exact: true }).click(); await vm.getByText('Saved. The site updates').waitFor({ timeout: 20000 });
  assert.equal(saves(), before + 1); assert.match(log().trim().split('\n').at(-1), new RegExp(`COMMIT ${NAME}: Shorter heading`));
  assert.match(fs.readFileSync(ROOT + 'index.html', 'utf8'), /Slow, good bread/); say('saved');
  // a chat: it reads, it cannot write, the page stays free to edit, and it can go on into a change
  const send = async t => { await vm.locator('textarea').fill(t); await vm.getByRole('button', { name: `Send to ${NAME}` }).click(); };
  const mode = n => vm.locator('.modes button', { hasText: n }).click(), file = () => fs.readFileSync(ROOT + 'index.html', 'utf8');
  await status(/Click any text/); const was = file(), count = saves();
  if (TOOL === 'codex') { const list = vm.locator('label.tool select').nth(1); await list.waitFor({ timeout: 30000 }); const ids = await list.locator('option').evaluateAll(o => o.map(x => x.value)); assert.equal(ids[0], ''); assert.ok(ids.length > 2, 'its own list'); await list.selectOption(ids.at(-1)); globalThis.want = ids.at(-1); }
  await mode('Chat'); await vm.locator('textarea').fill('What do you think?'); await vm.locator('textarea').press('Enter');
  await vm.getByText('You can go on editing.').waitFor(); await status(/Click any text/);
  await vm.locator('.turn .said', { hasText: 'opening hours' }).waitFor({ timeout: 60000 }); await vm.getByRole('button', { name: 'Make this change' }).waitFor(); await shot('talk');
  assert.match(asked, /This is a conversation/); console.log('chat tries to write:', results.slice(0, 2).map(r => r.slice(0, 160)));
  assert.equal(await vm.getByRole('button', { name: 'Save', exact: true }).count(), 0); assert.equal(await page.locator('.ed-agent-view').count(), 0);
  if (TOOL === 'codex') { assert.equal(model, want); assert.match(results[0], /Read-only|denied|not permitted/i); assert.match(results[0], /system\\n1\\n/, 'it can read'); } else assert.match(results[0], /den|prevent|unavailable|invalid/i);
  say('chat answered');
  await vm.getByRole('button', { name: 'Make this change' }).click(); await vm.getByText('The hours are in.').waitFor({ timeout: 60000 });
  assert.match(asked, /change the files now/); await view.getByText('open from seven').waitFor();
  await send('Why so?'); await vm.getByText('Because people ask for it.').waitFor({ timeout: 60000 }); await vm.getByRole('button', { name: 'Discard' }).waitFor(); await view.getByText('open from seven').waitFor(); await shot('talk-open');
  await vm.getByRole('button', { name: 'Discard' }).click(); await vm.getByText('Discarded. Nothing changed.').waitFor(); assert.equal(file(), was); assert.equal(saves(), count); await mode('Change the site'); say('chat, change, chat about it');
  if (process.env.PART === 'talk') { console.log(`${NAME} chat ok`); await ctx.close(); process.exit(); }
  // the same chat after a reload
  await status(/Click any text/); await page.reload(); await status(/Click any text/);
  await page.locator('.ed-bar button', { hasText: /^Agent/ }).click();
  await vm.locator('textarea').waitFor({ timeout: 40000 }); assert.equal(await vm.locator('label.tool select').first().inputValue(), TOOL);
  await send('Go on'); await vm.getByText('I remember.').waitFor({ timeout: 100000 });
  assert.match(all, /Shorter heading[\s\S]*Go on/); assert.doesNotMatch(asked, /Earlier in this conversation/, 'the same session'); say('resumed after a reload');
  await shot('chat');
  await send('Slow one'); await vm.locator('.steps').waitFor(); await page.waitForTimeout(6000);
  await vm.getByRole('button', { name: 'Stop' }).click(); await vm.getByText('Stopped. Nothing changed.').waitFor({ timeout: 20000 }); say('stopped');
  if (TOOL === 'opencode') { assert.equal(await vm.locator('label.tool select').nth(1).inputValue(), 'pretend'); }
  // the chat went on with another tool in between: this one is told what was said
  await page.frames().find(f => /127\.0\.0\.1/.test(f.url())).evaluate(() => { const c = JSON.parse(localStorage.chats); c[0].tool = 'claude'; localStorage.chats = JSON.stringify(c); });
  await page.reload(); await status(/Click any text/); await page.locator('.ed-bar button', { hasText: /^Agent/ }).click(); await vm.locator('textarea').waitFor({ timeout: 40000 });
  await send('Go on'); await vm.locator('.turn', { hasText: 'I remember.' }).nth(1).waitFor({ timeout: 100000 });
  assert.match(asked, /Earlier in this conversation:\nOwner: Shorter heading\nYou: The heading is shorter now\./); say('handed over');
  console.log(`${NAME} ok`);
} catch (e) { await shot('fail'); console.log('PANEL:', (await vm.locator('main').innerText().catch(() => '')).slice(0, 1200)); console.log('BAR:', await page.locator('.ed-status').first().textContent().catch(() => '')); console.log(results.map(r => r.slice(0, 250))); throw e; }
finally { await ctx.close(); helper.close(); api.closeAllConnections(); api.close(); }
