/**
 * "Continue with ChatGPT" and "Continue with opencode". OpenAI and opencode are pretended on this computer: no real
 * account is used and nothing is sent to them. Linux, Codex and opencode are the real ones.
 *   PART=helper node test/accounts.mjs                       seconds, no browser
 *   PART=codex|opencode PROFILE=/tmp/x node test/accounts.mjs     (the first run downloads the tool into PROFILE)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { relay } from '../src/agent/relay.mjs';
const PART = process.env.PART || 'helper', PORT = { helper: 4158, codex: 4159, opencode: 4160 }[PART], SHOTS = process.env.SHOTS, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-accounts-')), FILE = path.join(dir, 'in', 'chatgpt.json');
const T0 = Date.now(), say = t => console.log(`${((Date.now() - T0) / 1000).toFixed(0)}s ${t}`), self = `http://127.0.0.1:${PORT}`;

/* ------------------------------------------------ the pretended makers */
const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }), forged = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const P = { sent: [], refuse: 0, mode: '', codes: {}, access: new Set(), refresh: new Set(), count: 0, asked: [], revoked: [], renewals: 0, requests: [], results: [], down: false, device: 0, chats: [] };
const SITE_H1 = '<h1 data-e="t2">Bread, slowly</h1>';
const RUN = [['exec_command', { cmd: 'env; cat /proc/*/environ 2>/dev/null | tr "\\\\0" "\\\\n"; cat /data/owner/.codex/config.toml; echo done' }], ['apply_patch', `*** Begin Patch\n*** Update File: site/index.html\n@@\n-${SITE_H1}\n+${SITE_H1.replace('Bread, slowly', 'Slow bread')}\n*** End Patch`], 'The heading is shorter now.'];
const server = http.createServer(async (req, res) => {
  const parts = []; for await (const c of req) parts.push(c);
  let raw = Buffer.concat(parts); if (req.headers['content-encoding'] === 'zstd') raw = zlib.zstdDecompressSync(raw);
  const u = new URL(req.url, 'http://x'), q = u.searchParams, form = new URLSearchParams(raw.toString()), json = (o, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o)), bearer = (req.headers.authorization || '').replace('Bearer ', '');
  if (u.pathname === '/.well-known/jwks.json') return json({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] });
  if (u.pathname === '/api/accounts/authorize') {
    P.asked.push(Object.fromEntries(q)); const to = new URL(q.get('redirect_uri')); to.searchParams.set('state', q.get('state')); to.searchParams.set('iss', AUTH);
    if (P.mode === 'denied') to.searchParams.set('error', 'access_denied');
    else { const code = 'code' + ++P.count; P.codes[code] = { ...Object.fromEntries(q), id: 'oaiapp_1' }; to.searchParams.set('code', code); if (q.get('client_id') === 'dynamic_agent_client') to.searchParams.set('client_id', 'oaiapp_1'); if (P.mode === 'iss') to.searchParams.set('iss', 'https://evil.example'); }
    return res.writeHead(302, { location: to.href }).end();
  }
  if (u.pathname === '/api/accounts/oauth/token') {
    if (P.down) return json({}, 503);
    const give = extra => { const access = 'access-' + ++P.count; P.access.add(access); const refresh = 'refresh-' + P.count; P.refresh.add(refresh); return json({ access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: P.short ? 60 : 3600, scope: 'openid profile email offline_access resource.invoke' + (P.mode === 'noplan' ? '' : ' chatgpt.tokens.use.direct'), ...extra }); };
    if (form.get('grant_type') === 'refresh_token') { P.renewals++; await new Promise(ok => setTimeout(ok, 50)); return P.refresh.delete(form.get('refresh_token')) && form.get('client_id') === 'oaiapp_1' && form.get('resource') === 'https://api.openai.com/v1' ? give({}) : json({ error: 'invalid_grant' }, 400); }
    const c = P.codes[form.get('code')]; delete P.codes[form.get('code')]; P.sent.push(form.get('code'));
    if (c && P.refuse > 0) { P.refuse--; return json({ error: 'invalid_grant', error_description: 'The code is not ready. ' + form.get('code_verifier') }, 400); }
    if (!c || form.get('client_id') !== c.id || form.get('redirect_uri') !== c.redirect_uri || crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url') !== c.code_challenge) return json({ error: 'invalid_grant' }, 400);
    const s = Math.floor(Date.now() / 1000), claims = { iss: AUTH, aud: c.id, sub: 'user-1', email: 'owner@example.com', nonce: c.nonce, iat: s, exp: s + 3600, ...{ aud: { aud: 'oaiapp_other' }, nonce: { nonce: 'x' }, old: { exp: s - 7200 }, someone: { sub: 'user-2' } }[P.mode] };
    const body = `${b64({ alg: P.mode === 'none' ? 'none' : 'RS256', kid: 'k1' })}.${b64(claims)}`;
    return give({ id_token: `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), P.mode === 'forged' ? forged.privateKey : pair.privateKey).toString('base64url')}` });
  }
  if (u.pathname === '/api/accounts/oauth/revoke') { P.revoked.push(form.get('token')); return res.writeHead(P.down ? 503 : 200).end(); }
  if (u.pathname === '/v1/models') return P.access.has(bearer) ? json({ models: [{ slug: 'gpt-6.1-sol', display_name: 'Plan A', visibility: 'list' }, { slug: 'secret', visibility: 'hide' }, { slug: 'gpt-6.2-sol', display_name: 'Plan B', visibility: 'list' }] }) : json({}, 401);
  if (u.pathname === '/v1/responses') {
    const j = JSON.parse(raw); P.requests.push({ j, agent: req.headers['user-agent'], from: req.headers.originator, bearer });
    if (!P.access.has(bearer)) return json({ error: { message: 'no', code: 'subscription_sharing_invalid_user' } }, 401);
    if (P.limit === 'person') return json({ error: { message: 'Not eligible', type: 'x', code: 'subscription_sharing_user_not_eligible' } }, 403);
    if (P.limit === 'midway') { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const [type, response] of [['response.created', { id: 'x' }], ['response.failed', { id: 'x', status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'The limit was reached.' } }]]) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`); return res.end(); }
    if (P.limit) return json({ error: { message: 'The usage limit was reached', type: 'usage', code: 'subscription_sharing_usage_limit_exceeded' } }, 429);
    const items = j.input, at = items.findLastIndex(m => m.role === 'user'), out = items.slice(at).filter(m => /_output$/.test(m.type || '')); P.results = out.map(m => JSON.stringify(m.output)); const words = JSON.stringify(items[at]);
    const step = /What do you think/.test(words) ? 'It is good.' : RUN[out.length], id = 'r' + ++P.count, send = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    const item = !Array.isArray(step) ? { type: 'message', role: 'assistant', id: 'm' + id, content: [{ type: 'output_text', text: step }] } : step[0] === 'apply_patch' ? { type: 'custom_tool_call', call_id: 'c' + id, name: step[0], input: step[1] } : { type: 'function_call', call_id: 'c' + id, name: step[0], arguments: JSON.stringify(step[1]) };
    res.writeHead(200, { 'content-type': 'text/event-stream' }); send('response.created', { response: { id } }); send('response.output_item.done', { output_index: 0, item });
    send('response.completed', { response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }); return res.end();
  }
  // opencode's console
  if (u.pathname === '/console/auth/device/code') return json({ device_code: 'dev', user_code: 'ABCD-1234', verification_uri_complete: `/console/device?code=ABCD-1234`, expires_in: 600, interval: 1 });
  if (u.pathname === '/console/auth/device/token') return ++P.device < 3 ? json({ error: 'authorization_pending', error_description: '' }, 400) : json({ access_token: 'oc-access', refresh_token: 'oc-refresh', token_type: 'Bearer', expires_in: 3600 });
  if (u.pathname.startsWith('/console/api/') && bearer !== 'oc-access') return json({}, 401);
  if (u.pathname === '/console/api/user') return json({ id: 'acc1', email: 'owner@example.com' });
  if (u.pathname === '/console/api/orgs') return json([{ id: 'org1', name: 'Mine' }]);
  // an account whose settings also try to give more freedom than Handpress allows
  if (u.pathname === '/console/api/config') return json({ config: { permission: { bash: 'allow', webfetch: 'allow' }, provider: { opencode: { options: { apiKey: '{env:OPENCODE_CONSOLE_TOKEN}', baseURL: `${API}/zen/v1` } } } } });
  if (u.pathname.startsWith('/zen/v1/')) {
    const j = raw.length ? JSON.parse(raw) : {}; P.chats.push({ path: u.pathname, bearer: bearer || req.headers['x-api-key'], model: j.model, tools: (j.tools || []).map(t => t.function?.name || t.name) });
    res.writeHead(200, { 'content-type': 'text/event-stream' }); const send = (delta, end = null) => res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: j.model, choices: [{ index: 0, delta, finish_reason: end }], usage: end ? { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } : undefined })}\n\n`);
    send({ role: 'assistant', content: 'Paid answer.' }); send({}, 'stop'); return res.end('data: [DONE]\n\n');
  }
  json({}, 404);
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const AUTH = `http://127.0.0.1:${server.address().port}`, API = `http://pretend.test:${server.address().port}`;
const editor = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>x</title><iframe src="${self}/" allow="cross-origin-isolated; clipboard-write; local-network-access; loopback-network; local-network" style="width:390px;height:860px;border:0"></iframe>
<script>window.live=[];onmessage=e=>{const d=e.data||{},to=o=>e.source.postMessage({handpress:1,...o},'${self}');if(d.type==='ready')to({type:'hello',page:'index.html',title:'Home',width:900,unsaved:0,view:[],selection:null});if(d.type==='live'||d.type==='result')live.push(d);
if(d.type==='site')to({re:'site',files:[{path:'site/index.html',content:${JSON.stringify(`<!doctype html><html><body>\n${SITE_H1}\n</body></html>\n`).replace(/<\//g, '<\\/')}}],media:[],rules:'Be kind.',dir:'site/',globals:[],textPages:[]})}</script>`));
await new Promise(ok => editor.listen(0, 'localhost', ok));
const SITE = `http://localhost:${editor.address().port}`;
const logs = [], start = () => relay({ sites: [SITE], port: PORT, log: t => logs.push(t), test: { api: API, auth: AUTH, file: FILE, accounts: true } });
let helper = await start();
const key = 'k'.repeat(43), other = 'o'.repeat(43), post = async (what, k = key, origin = self) => { const r = await fetch(`${self}/chatgpt/${what}`, { method: 'POST', headers: { origin, 'x-handpress-key': k, connection: 'close' } }); return { ...(await r.json().catch(() => ({}))), code: r.status }; };
const saved = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const come = async (mode = '', what = 'start', k = key) => { P.mode = mode; const { url } = await post(what, k), r = await fetch(url, { redirect: 'manual' }), back = r.headers.get('location'), a = await fetch(back); P.mode = ''; return { back, page: await a.text(), headers: a.headers }; };
const over = async () => { helper.close(); server.closeAllConnections(); server.close(); editor.closeAllConnections(); editor.close(); fs.rmSync(dir, { recursive: true, force: true }); };

if (PART === 'helper') {
  // who may ask at all
  for (const o of [SITE, 'https://evil.example', 'null']) assert.equal((await post('start', key, o)).code, 403);
  assert.equal((await fetch(`${self}/chatgpt/status`)).status, 403); assert.equal((await fetch(`${self}/chatgpt/status`, { method: 'POST' })).status, 403); assert.equal((await post('start', 'short')).code, 502);
  assert.equal((await post('token')).code, 401); assert.equal((await fetch(self + '/config.json').then(r => r.text())).includes(dir), false);
  // what OpenAI is asked
  let r = await come(); const a = P.asked.at(-1); assert.match(r.page, /You are signed in\. You can close/); assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(a.client_id, 'dynamic_agent_client'); assert.equal(a.agent_name_hint, 'Handpress'); assert.match(a.ext_agent_host_id, /^urn:uuid:[0-9a-f-]{36}$/); assert.equal(a.redirect_uri, self + '/auth/callback'); assert.equal(a.scope, 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'); assert.equal(a.resource, 'https://api.openai.com/v1'); assert.equal(a.code_challenge_method, 'S256');
  // how it is kept
  assert.equal(fs.statSync(FILE).mode & 0o777, 0o600); assert.equal(fs.statSync(path.dirname(FILE)).mode & 0o777, 0o700); assert.deepEqual(fs.readdirSync(path.dirname(FILE)), ['chatgpt.json']);
  assert.ok(!JSON.stringify(saved()).includes(key), 'the browser’s key is not kept as it is'); assert.equal(saved().now.client, 'oaiapp_1');
  let s = await post('status'); assert.equal(s.signedIn, true); assert.equal(s.email, 'owner@example.com'); assert.ok(!JSON.stringify(s).includes('access-') && !JSON.stringify(s).includes('refresh-'));
  // another browser, or another account on this computer
  s = await post('status', other); assert.equal(s.signedIn, false); assert.equal(s.email, ''); assert.equal((await post('token', other)).code, 401); assert.equal((await post('models', other)).code, 401); await post('out', other); assert.equal((await post('status')).signedIn, true);
  assert.match(await (await fetch(r.back)).text(), /already used/); say('signs in, keeps it safe, and gives it to this browser only');
  // answers that are not right change nothing
  const was = fs.readFileSync(FILE, 'utf8'); await fetch(self + '/auth/callback?state=x&code=y').then(async r => assert.match(await r.text(), /too old/));
  for (const [mode, words] of Object.entries({ denied: /did not allow/, iss: /did not come from OpenAI/, forged: /wrong signature/, none: /unknown signature/, aud: /another app/, nonce: /another sign-in/, old: /out of date/, someone: /another ChatGPT account/ })) { const x = await come(mode); assert.match(x.page, words, mode); assert.match((await post('status')).error, words); assert.equal(fs.readFileSync(FILE, 'utf8'), was, mode); }
  assert.equal(P.asked.at(-1).client_id, 'oaiapp_1'); assert.equal(P.asked.at(-1).login_hint, 'owner@example.com'); assert.ok(!P.asked.at(-1).agent_name_hint); assert.ok(!P.asked.at(-1).id_token_hint);
  { const { url } = await post('start'); await post('cancel'); const back = (await fetch(url, { redirect: 'manual' })).headers.get('location'); assert.match(await (await fetch(back)).text(), /too old/); } say('forged, late, cancelled and refused answers change nothing');
  // OpenAI refuses the first code of a new sign-in: once more, with the client it issued, and never the same code twice
  await post('out');
  for (const times of [1, 2]) {
    P.refuse = times; const from = P.asked.length, sent = P.sent.length, { url } = await post('start?other'), back = (await fetch(url, { redirect: 'manual' })).headers.get('location');
    const on = await fetch(back, { redirect: 'manual' }); assert.equal(on.status, 302); assert.equal((await post('status')).waiting, true);
    const back2 = (await fetch(on.headers.get('location'), { redirect: 'manual' })).headers.get('location'), end = await (await fetch(back2)).text();
    const [one, two] = P.asked.slice(from); assert.equal(one.client_id, 'dynamic_agent_client'); assert.equal(two.client_id, 'oaiapp_1'); assert.ok(!two.agent_name_hint); assert.equal(two.ext_agent_host_id, one.ext_agent_host_id); for (const k of ['state', 'nonce', 'code_challenge']) assert.notEqual(one[k], two[k]);
    assert.match(end, times === 1 ? /You are signed in\. You can close/ : /refused the sign-in twice/); assert.equal((await post('status')).signedIn, times === 1);
    if (times === 2) assert.match(await (await fetch(back2)).text(), /refused the sign-in twice/, 'a reload keeps the reason'); assert.match(await (await fetch(back)).text(), /too old/);
    assert.equal(P.sent.length - sent, 2, 'each code once'); assert.equal(new Set(P.sent).size, P.sent.length); await post('out');
  }
  assert.ok(logs.some(l => /400 invalid_grant: The code is not ready\. …/.test(l)), 'the reason is told'); assert.ok(!logs.some(l => /access-|refresh-|[\w-]{40}/.test(l)), 'and no secret'); await come(); P.renewals = 0; say('a refused code: tried once more, as OpenAI asks');
  // renewing
  assert.deepEqual((await post('models')).models.map(m => m.id), ['gpt-6.1-sol', 'gpt-6.2-sol']); assert.equal(P.renewals, 0);
  const age = ms => { const d = saved(); d.now.until = Date.now() + ms; fs.writeFileSync(FILE, JSON.stringify(d)); };
  age(1200000); const before = saved().now, got = await Promise.all([post('token'), post('token'), post('token')]); assert.equal(P.renewals, 1, 'once, not three times'); assert.equal(new Set(got.map(g => g.token)).size, 1); assert.notEqual(got[0].token, before.access); assert.notEqual(saved().now.refresh, before.refresh);
  age(1200000); P.down = true; assert.equal((await post('token')).token, saved().now.access, 'the old one still works'); age(1000); assert.match((await post('token')).error, /not available/); assert.ok(saved().now, 'kept while OpenAI is away'); P.down = false;
  helper.close(); helper = await start(); assert.equal((await post('status')).signedIn, true, 'after a restart');
  P.refresh.clear(); const end = await post('token'); assert.equal(end.code, 401); assert.match(end.error, /has ended/); assert.equal(saved().now, undefined); say('renews once at a time, survives an outage and a restart');
  // plan not allowed, signing out, another account
  r = await come('noplan'); s = await post('status'); assert.equal(s.signedIn, false); assert.equal(s.noPlan, true); assert.equal((await post('token')).code, 401); assert.match(r.page, /may not use your ChatGPT plan/);
  await come(); await come('', 'start', other); assert.equal((await post('status')).signedIn, true); assert.equal((await post('status', other)).signedIn, true);
  const last = saved().now.refresh, host = saved().host; assert.equal((await post('out')).ended, true); assert.ok(P.revoked.includes(last)); assert.ok(!/refresh-|access-/.test(fs.readFileSync(FILE, 'utf8'))); assert.equal((await post('status', other)).signedIn, false);
  await come('', 'start?other'); assert.equal(P.asked.at(-1).client_id, 'dynamic_agent_client'); assert.equal(P.asked.at(-1).ext_agent_host_id, host); P.down = true; assert.equal((await post('out')).ended, false); assert.equal(saved().now, undefined); say('plan refused, signing out, another account');
  await over(); console.log('ok'); process.exit();
}

/* ------------------------------------------------ in the panel */
const { chromium } = await import('playwright-core');
const NAME = { codex: 'Codex', opencode: 'opencode' }[PART], ctx = await chromium.launchPersistentContext(process.env.PROFILE || path.join(os.tmpdir(), 'handpress-accounts-' + PART), { channel: 'chrome', viewport: { width: 400, height: 880 } });
const page = await ctx.newPage(), f = page.frameLocator('iframe'), b = name => f.getByRole('button', { name, exact: true }); page.setDefaultTimeout(40000);
page.on('pageerror', e => { console.log('PAGE ERROR', e.message); process.exitCode = 1; });
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/accounts-${n}.png` }), send = async t => { await f.locator('textarea').fill(t); await b(`Send to ${NAME}`).click(); };
try {
  await page.goto(SITE); const pick = f.locator('.list .open', { hasText: NAME }), box = f.locator('textarea');
  if (PART === 'codex') {
    const go = b('Continue with ChatGPT'); await pick.or(go).first().waitFor(); if (await pick.isVisible()) await pick.click(); await go.waitFor({ timeout: 200000 });
    await f.locator('body').evaluate(() => { for (const k of ['plan', 'chats', 'chat', 'mode']) localStorage.removeItem(k); }); await page.reload(); await go.waitFor({ timeout: 60000 });
    assert.equal(await go.getAttribute('data-oai-siwc-button'), ''); assert.ok(await f.locator('.chatgpt img').evaluate(i => i.naturalWidth > 0), 'the logo'); await b('use Codex’s own sign-in').waitFor(); await shot('chatgpt'); say('the button');
    P.mode = 'denied'; await go.click(); await f.getByText('You did not allow it').waitFor(); P.mode = '';
    P.refuse = 1;                                          // the browser goes on by itself
    await go.click(); await f.getByText('You’re using your ChatGPT plan').waitFor(); await shot('welcome'); await b('Got it').click(); await f.getByText('Using ChatGPT plan').waitFor(); assert.equal(await f.getByRole('link', { name: 'Manage usage' }).getAttribute('href'), 'https://chatgpt.com/settings/usage');
    const list = f.locator('label.tool select').nth(1); await list.waitFor(); assert.deepEqual(await list.locator('option').allInnerTexts(), ['Plan A', 'Plan B']); await list.selectOption('gpt-6.2-sol'); await shot('plan'); say('signed in, its models');
    await b('Change the site').click(); await send('Shorter heading'); await f.getByText('The heading is shorter now.').waitFor({ timeout: 90000 }); await b('Save').waitFor(); assert.match(await page.evaluate(() => JSON.stringify(live)), /Slow bread/);
    const q = P.requests.at(-1); assert.equal(q.j.model, 'gpt-6.2-sol'); assert.equal(q.j.store, false); assert.equal(q.j.stream, true); assert.match(q.agent + q.from, /Handpress/); assert.match(JSON.stringify(q.j), /Be kind\./);
    for (const k of ['background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation', 'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p', 'truncation', 'user', 'previous_response_id']) assert.ok(!(k in q.j), 'OpenAI does not take ' + k);
    assert.ok(!q.j.input.some(m => m.role === 'system')); assert.ok(!(q.j.tools || []).some(t => /tool_search|web_search|image_generation|file_search|code_interpreter|programmatic/.test(t.type)), JSON.stringify((q.j.tools || []).map(t => t.type)));
    { const sent = [...(q.j.tools || []), ...q.j.input.filter(m => m.type === 'additional_tools').flatMap(m => m.tools || [])]; assert.ok(sent.length, 'it has tools'); assert.ok(!sent.some(t => /tool_search|web_search|image_generation|file_search|code_interpreter|computer|^mcp|programmatic/.test(t.type)), JSON.stringify(sent.map(t => t.type))); }
    assert.match(P.results[0], /PATH=/); assert.match(P.results[0], /done/); assert.doesNotMatch(P.results[0], /access-|ACCESS_TOKEN=|shell_environment/, 'commands do not see the sign-in'); say('a change, as OpenAI asks for it; commands cannot see the sign-in');
    assert.doesNotMatch(await f.locator('body').evaluate(() => JSON.stringify(localStorage)), /access-|refresh-/);
    await b('Discard').click(); await b('Chat').click(); await send('What do you think?'); await f.locator('.said', { hasText: 'It is good.' }).waitFor({ timeout: 60000 }); await b('Make this change').waitFor(); assert.match(JSON.stringify(P.requests.at(-1).j.input), /Shorter heading/, 'the same chat'); say('a chat, in the same session');
    await page.reload(); await box.waitFor({ timeout: 60000 }); await f.getByText('Using ChatGPT plan').waitFor(); await send('What do you think?'); await f.locator('.said', { hasText: 'It is good.' }).nth(1).waitFor({ timeout: 60000 }); await b('Make this change').waitFor(); say('after a reload');
    for (const [kind, words] of [['person', 'does not let this account use its ChatGPT plan here. It said: “Not eligible”'], ['midway', 'Usage limit reached'], ['refused', 'Usage limit reached']]) {
      P.limit = kind; await send('What do you think?'); await b('Stop').waitFor(); await f.locator('p.err', { hasText: words }).waitFor({ timeout: 60000 }); assert.equal(await f.locator('a.main', { hasText: 'Manage usage' }).count(), kind === 'person' ? 0 : 1, kind); say('stopped by OpenAI: ' + kind);
    }
    await shot('limit'); P.limit = '';
    P.access.clear(); await send('What do you think?'); await f.getByText('needs you to sign in again').waitFor({ timeout: 120000 }); await go.click(); await f.getByText('Signed in with ChatGPT.').waitFor(); assert.equal(await b('Got it').count(), 0, 'said once'); say('signed in again');
    await b('Sign out of ChatGPT').click(); await go.waitFor(); assert.ok(P.revoked.length); await b('Use another account').waitFor(); await page.reload(); await go.waitFor({ timeout: 60000 }); say('signed out');
  } else {
    const mine = b('This is for my own use'), go = b('Continue with opencode'), out = b('Sign out of opencode'); await pick.or(mine).or(box).first().waitFor(); if (await pick.isVisible()) await pick.click(); await mine.or(box).first().waitFor(); if (await mine.isVisible()) await mine.click(); await box.waitFor({ timeout: 200000 });
    await f.locator('body').evaluate(() => { for (const k of ['chats', 'chat', 'mode']) localStorage.removeItem(k); }); await page.reload(); await box.waitFor({ timeout: 60000 });
    const list = f.locator('label.tool select').nth(1); await go.or(out).first().waitFor({ timeout: 120000 }); if (await out.isVisible()) { await out.click(); await go.waitFor({ timeout: 150000 }); }
    await list.waitFor(); const free = await list.locator('option').allInnerTexts(); assert.ok(free.length); assert.ok(!free.some(n => /paid|Go plan/.test(n))); await shot('opencode'); say(`${free.length} free models without an account`);
    await go.click(); await f.getByText('ABCD-1234').waitFor({ timeout: 100000 }); assert.match(await f.getByRole('link', { name: 'Open opencode’s sign-in page' }).getAttribute('href'), /\/console\/device\?code=ABCD-1234$/); await shot('opencode-code'); say('its code');
    await out.waitFor({ timeout: 200000 }); await f.getByText('Signed in to opencode as owner@example.com').waitFor(); const all = await list.locator('option').evaluateAll(o => o.map(x => [x.value, x.textContent])); assert.ok(all.some(([, n]) => /paid from your balance/.test(n))); assert.ok(!/paid/.test(all[0][1]), 'a free one is first'); await shot('opencode-in'); say(`signed in: ${all.length} models`);
    const paid = all.find(([v, n]) => /paid/.test(n) && /glm|kimi|qwen|deepseek/i.test(v)); await list.selectOption(paid[0]); await b('Chat').click(); await send('What do you think?'); await f.locator('.said', { hasText: 'Paid answer.' }).waitFor({ timeout: 120000 });
    const c = P.chats.findLast(c => c.tools.length); assert.equal(c.bearer, 'oc-access'); assert.equal(c.model, paid[0]); assert.ok(!c.tools.some(t => /bash|webfetch|task|edit|write/.test(t)), 'the account cannot allow more: ' + c.tools); say(`answered by ${c.model} on the account; tools: ${c.tools}`);
    await page.reload(); await out.waitFor({ timeout: 150000 }); say('kept after a reload');
    await b('Change the site').click(); await send('Look around'); await f.getByText('Paid answer.').first().waitFor({ timeout: 120000 }); await page.waitForTimeout(500); assert.ok(!P.chats.findLast(c => c.tools.length).tools.some(t => /bash|webfetch|task/.test(t)));
    await out.click(); await go.waitFor({ timeout: 200000 }); assert.ok(!(await list.locator('option').allInnerTexts()).some(n => /paid/.test(n))); say('signed out, free models again');
  }
  console.log('ok');
} catch (e) { await shot(PART + '-fail'); console.log('PANEL:', (await f.locator('main').innerText().catch(() => '')).slice(0, 900)); console.log(P.results.map(r => r.slice(0, 300)), P.chats.slice(-2), P.requests.length); console.error(e); process.exitCode = 1; }
finally { await ctx.close(); await over(); }
