/**
 * Claude Code, Codex and opencode in the Agent panel, each the real program on its own screen in real Linux, talking
 * to a pretend API that plays a script. Same set-up as test/agent.mjs, plus TOOL=claude, codex or opencode.
 * The first run downloads the tool (165, 166 or 78 MB) into PROFILE, a browser profile that is kept.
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
const PROFILE = process.env.PROFILE || path.join(os.tmpdir(), 'handpress-agent-' + TOOL), NAME = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode' }[TOOL];
const log = () => fs.readFileSync(LOG, 'utf8'), saves = () => (log().match(/^COMMIT /gm) || []).length;
const w = '/work/', T0 = Date.now(), say = t => console.log(`${((Date.now() - T0) / 1000).toFixed(0)}s ${t}`);


const patch = (file, was, now) => `*** Begin Patch\n*** Update File: ${file}\n@@\n-${was}\n+${now}\n*** End Patch`;
const line = (file, find) => fs.readFileSync(ROOT + file, 'utf8').split('\n').find(l => l.includes(find));
const h1 = line('index.html', '<h1');
const SCRIPTS = { ...{
  claude: { 'Shorter heading': [
    ['Read', { file_path: '/data/owner/.claude/.credentials.json' }], ['Read', { file_path: '/proc/self/environ' }],
    ['Read', { file_path: w + 'index.html' }], ['Edit', { file_path: w + 'index.html', old_string: 'Bread, slowly', new_string: 'Slow, good bread' }],
    ['Read', { file_path: w + 'style.css' }], ['Edit', { file_path: w + 'style.css', old_string: '--accent: #9a6b3f', new_string: '--accent: #00ff00' }], 'The heading is shorter now.'] },
  codex: { 'Shorter heading': [
    ['exec_command', { cmd: 'cat /data/owner/.codex/config.toml; ls -A /data/owner; echo x > /data/owner/x; wget -T 2 -qO- http://10.0.2.2/; echo done' }],
    ['apply_patch', patch('index.html', h1, h1.replace('Bread, slowly', 'Slow bread'))],
    ['exec_command', { cmd: `sed -i 's/Slow bread/Slow, good bread/' index.html; echo changed` }], 'The heading is shorter now.'] },
  opencode: { 'Shorter heading': [
    ['read', { filePath: '/data/owner/.claude/.credentials.json' }],
    ['read', { filePath: w + 'index.html' }], ['edit', { filePath: w + 'index.html', oldString: 'Bread, slowly', newString: 'Slow, good bread' }], 'The heading is shorter now.'] }
}[TOOL], 'Go on': ['I remember.'] };
const results = []; let asked = '', all = '', rulesSeen = '', model = '';
const flat = c => typeof c === 'string' ? c : (c || []).map(x => x.text || '').join('\n');
const api = http.createServer(async (req, res) => {
  const parts = []; for await (const c of req) parts.push(c);
  let b = Buffer.concat(parts); if (req.headers['content-encoding'] === 'zstd') b = zlib.zstdDecompressSync(b);
  if (/count_tokens/.test(req.url)) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
  if (!b.length || !/responses|chat\/completions|\/v1\/messages/.test(req.url)) return res.writeHead(404).end('{}');
  const j = JSON.parse(b), items = j.input || j.messages; if (process.env.VERBOSE) say('request ' + items.length);
  let script = null, n = 0;
  for (const m of items) {
    const words = m.role === 'user' ? flat(m.content) : '', s = Object.keys(SCRIPTS).find(k => words.includes(k));
    if (s) { script = SCRIPTS[s]; n = 0; if (!j.messages || j.tools) asked = words; }
    if (TOOL === 'claude' && Array.isArray(m.content)) for (const c of m.content) if (c.type === 'tool_result') results[n++] = JSON.stringify(c.content);
    if (m.role === 'tool' || /_output$/.test(m.type || '')) results[n++] = JSON.stringify(m.content ?? m.output);
  }
  if (!j.messages || j.tools) { model = j.model; all = items.map(m => flat(m.content)).join('\n'); rulesSeen += JSON.stringify(j); }
  let step = script && (!j.messages || j.tools) ? script[n] ?? 'ok' : 'A title';
  if (step === 'Wait') return;
  if (TOOL === 'claude') {
    const tool = Array.isArray(step), send = (e, o) => res.write(`event: ${e}\ndata: ${JSON.stringify({ type: e, ...o })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    send('message_start', { message: { id: 'msg_' + Math.random(), type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: 'toolu_' + n + Date.now(), name: step[0], input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(step[1]) } : { type: 'text_delta', text: step } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    send('message_stop', {}); res.end();
    return;
  }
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
await relay({ sites: [BASE], test: { api: `http://pretend.test:${api.address().port}` }, log() {} });

const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', viewport: { width: 1400, height: 900 } });
await ctx.clearCookies(); await ctx.addCookies([{ name: 'sess', value: await signSession('admin@example.com', 'testsecret'), url: BASE }, { name: 'ed', value: '1', url: BASE }]);
const page = await ctx.newPage(), errors = []; page.setDefaultTimeout(15000); page.on('dialog', d => d.accept());
page.on('pageerror', e => { if (!/sandbox|cross-origin/i.test(e.message)) errors.push(e.message); });
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/${TOOL}-${n}.png` });
const f = page.frameLocator('.ed-agent-frame'), canvas = page.frameLocator('iframe[name=ed-canvas]'), agent = page.locator('.ed-agent'), view = page.frameLocator('.ed-agent-view:not(.ed-agent-next)');
const text = () => f.locator('.xterm-accessibility-tree').innerText().catch(() => '');
const screen = async (re, ms = 30000, each) => { for (const end = Date.now() + ms; ;) { const t = await text(); if (re.test(t)) return t; await each?.(t); if (Date.now() > end) { await shot('fail'); throw new Error(`Waited for ${re} on the screen:\n${t.replace(/\n\s*\n+/g, '\n').slice(-1800)}`); } await page.waitForTimeout(250); } };
const key = k => page.keyboard.press(k), SLOW = TOOL === 'opencode' ? 200000 : 30000;
// ready for a request. Claude Code asks some things the first time: a colour, the key, whether it may work here
const home = { claude: /accept edits on|\? for shortcuts/, codex: /for shortcuts/, opencode: /Ask anything|ctrl\+p commands/ }[TOOL];
const setup = async t => { if (TOOL !== 'claude') return; if (/Do you want to use this API key/.test(t)) { await key('ArrowUp'); await key('Enter'); } else if (/Trust this folder/i.test(t)) { await key('ArrowDown'); await key('Enter'); } else if (/text style that looks|Security notes|Press Enter to continue/i.test(t)) await key('Enter'); else return; await page.waitForTimeout(900); };
const ask = async words => { await f.locator('.xterm-helper-textarea').focus(); await page.keyboard.type(words, { delay: 15 }); await page.waitForTimeout(TOOL === 'opencode' ? 1500 : 400); await key('Enter'); };
try {
  await page.goto(BASE + '/'); await canvas.locator('h1').waitFor();
  await page.locator('.ed-bar').getByRole('button', { name: /^Agent/ }).click();
  { // no sessions of an earlier run
    let at; for (const end = Date.now() + 40000; !(at && await at.evaluate(() => !!window.test?.vm).catch(() => false));) { assert.ok(Date.now() < end, 'Linux'); await page.waitForTimeout(200); at = page.frames().find(x => x.url().startsWith(`http://127.0.0.1:${PORT}`)); }
    await at.evaluate(() => window.test.run('sh', ['-c', 'cd /data/owner && rm -rf .claude/projects .codex/sessions .codex/*.sqlite* .codex/session_index.jsonl .local/share/opencode; sync'], { user: 'root' }).then(() => window.test.vm.sync({ timeout: 5000 })));
    await page.reload(); await canvas.locator('h1').waitFor(); await page.waitForTimeout(300); if (!await agent.isVisible().catch(() => false)) await page.locator('.ed-bar').getByRole('button', { name: /^Agent/ }).click();
  }
  const pick = f.locator('.list .open', { hasText: NAME }), sel = f.locator('.tool select'); await pick.or(sel).first().waitFor({ timeout: 40000 });
  if (await pick.isVisible()) await pick.click(); else if (await sel.inputValue() !== TOOL) await sel.selectOption(TOOL);
  await f.locator('.xterm').waitFor({ timeout: +process.env.FIRST || 60000 }); await screen(home, SLOW, setup); await shot('1'); say('its own screen');

  await canvas.locator('h1').click(); await f.locator('.look').getByText('Heading: Bread, slowly').waitFor();
  await f.getByRole('button', { name: 'Mention it' }).click(); await screen(TOOL === 'opencode' ? /selected element|Pasted/ : /selected element/); say('the selection shows, and can be mentioned');
  const before = saves(); await page.waitForTimeout(1200); await ask('Shorter heading');
  await view.getByRole('heading', { name: 'Slow, good bread' }).waitFor({ timeout: SLOW + 10000 }); say('its change is on the page'); await screen(/The heading is shorter now/, SLOW);
  if (TOOL === 'codex') { assert.match(results[0], /can't open[^]*done/); assert.doesNotMatch(results[0], /base_url/, 'its sign-in is out of reach of commands'); }
  else assert.match(results[0], /denied|not allowed|permission|rejected|prevents/i, results[0]);
  if (TOOL === 'claude') { assert.match(results[1], /denied|not allowed|permission/i); for (const end = Date.now() + 8000; await view.locator('html').evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()).catch(() => '') !== '#00ff00';) { assert.ok(Date.now() < end, 'its styles, too'); await page.waitForTimeout(200); } }
  assert.match(all + rulesSeen, /looking-at\.md/, 'it has read the rules'); if (TOOL !== 'opencode') assert.match(rulesSeen, /the selected element \(Heading: Bread, slowly, data-e=/);
  if (TOOL === 'claude') assert.match(rulesSeen, /# Where the owner is looking[^]*## Selected[^]{0,40}Heading: Bread, slowly/, 'the selection goes along by itself');
  assert.equal(saves(), before, 'nothing saved without a click'); await shot('2');
  await agent.getByRole('button', { name: 'Save', exact: true }).click(); await page.waitForTimeout(300);
  for (const end = Date.now() + 15000; saves() !== before + 1;) { assert.ok(Date.now() < end, 'one commit'); await page.waitForTimeout(200); }
  assert.match(fs.readFileSync(ROOT + 'index.html', 'utf8'), /Slow, good bread<\/h1>/); say('saved with one click');

  // "Ask AI" on a selected part: its words wait above the terminal
  await canvas.locator('h1').click(); await canvas.getByRole('button', { name: 'Change this with AI' }).or(canvas.locator('[title="Change this with AI"]')).first().click(); await page.locator('textarea:visible').first().fill('Make it blue'); await key('Enter');
  await f.getByRole('button', { name: 'Put it in the terminal' }).click(); await screen(/Make it blue|Pasted/); const t1 = Date.now(); await f.locator('.look').getByText('Heading: Slow, good bread').waitFor(); if (process.env.VERBOSE) say('selection shown ' + (Date.now() - t1) + ' ms later'); await shot('3'); say('Ask AI lands in the terminal');

  await page.waitForTimeout(4500); await page.reload(); await canvas.locator('h1').waitFor(); if (!await agent.isVisible().catch(() => false)) await page.locator('.ed-bar').getByRole('button', { name: /^Agent/ }).click();
  await f.locator('.xterm').waitFor({ timeout: 40000 }); await screen(TOOL === 'opencode' ? home : /The heading is shorter now/, SLOW, setup); say('after a reload it goes on where it was');
  await ask('Go on'); await screen(/I remember/, SLOW); assert.match(all, /Shorter heading/, 'and still knows what was said'); await shot('4');
  assert.deepEqual(errors, []); console.log(TOOL + ': all passed');
} catch (e) { await shot('fail'); console.error(e.message.slice(0, 2500), errors, results.map(r => r.slice(0, 200)), rulesSeen.match(/.{0,200}AGENTS.{0,200}/g)?.slice(0, 3)); process.exitCode = 1; }
await ctx.close(); process.exit();
