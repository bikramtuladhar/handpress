/**
 * Signing in to Claude Code in the Agent panel, and that the helper serves this computer only. Real Linux and the
 * real Claude Code, whose own sign-in screen is shown; nobody signs in, and the keys are made up and never sent.
 *   PROFILE=/tmp/x node test/signin.mjs     (the first run downloads Claude Code, 165 MB, into PROFILE)
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { relay } from '../src/agent/relay.mjs';
const PORT = 4157, SHOTS = process.env.SHOTS, PROFILE = process.env.PROFILE || path.join(os.tmpdir(), 'handpress-signin-profile');
const T0 = Date.now(), say = t => console.log(`${((Date.now() - T0) / 1000).toFixed(0)}s ${t}`);
// a page that stands in for the editor
const editor = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>x</title><iframe src="http://127.0.0.1:${PORT}/" allow="cross-origin-isolated; clipboard-write; local-network-access; loopback-network; local-network" style="width:390px;height:860px;border:0"></iframe>
<script>onmessage=e=>{if(e.data?.type==='ready')e.source.postMessage({handpress:1,type:'hello',page:'index.html',title:'Home',width:900,unsaved:0,view:[],selection:null},'http://127.0.0.1:${PORT}')}</script>`));
await new Promise(ok => editor.listen(0, 'localhost', ok));
const SITE = `http://localhost:${editor.address().port}`, refused = [];
const helper = await relay({ sites: [SITE], port: PORT, allow: ['gateway.example.com'], log: t => refused.push(t) });

/* ------------------------------------------------ this computer only */
assert.equal(helper.server.address().address, '127.0.0.1');
const reach = host => new Promise(ok => { const s = net.connect({ host, port: PORT, timeout: 2000 }); s.on('connect', () => { s.destroy(); ok(true); }).on('error', () => ok(false)).on('timeout', () => { s.destroy(); ok(false); }); });
const others = Object.values(os.networkInterfaces()).flat().filter(a => !a.internal).map(a => a.scopeid ? `${a.address}%${Object.entries(os.networkInterfaces()).find(([, l]) => l.some(x => x.address === a.address))[0]}` : a.address);
await Promise.all(others.map(async a => assert.equal(await reach(a), false, 'answers on ' + a)));
const get = headers => new Promise((ok, no) => http.get({ host: '127.0.0.1', port: PORT, path: '/version', headers }, r => { r.resume(); ok(r.statusCode); }).on('error', no));
assert.equal(await get({}), 200); assert.equal(await get({ host: 'example.com' }), 403); assert.equal(await get({ host: `192.168.1.5:${PORT}` }), 403);
// what comes from another address is dropped, even if something let it in
const far = Object.defineProperty(new net.Socket(), 'remoteAddress', { value: '192.168.1.5' });
helper.server.emit('request', { socket: far, headers: { host: `127.0.0.1:${PORT}` }, url: '/' }, { writeHead() { throw new Error('answered another device'); } }); assert.ok(far.destroyed);
const far2 = Object.defineProperty(new net.Socket(), 'remoteAddress', { value: '192.168.1.5' });
helper.server.emit('upgrade', { socket: far2, headers: { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` }, url: '/net/' }, far2, Buffer.alloc(0)); assert.ok(far2.destroyed);
say(`only this computer (${others.length} other addresses do not answer)`);

// Only a page of its own may use the connection, and it leads only to the tools' makers. .invalid-like names never resolve, so nothing is reached.
const socket = origin => new Promise(ok => { const w = new WebSocket(`ws://127.0.0.1:${PORT}/net/`, { origin }); w.on('open', () => ok(w)).on('error', () => ok(null)); });
assert.equal(await socket(SITE), null); assert.equal(await socket('https://evil.example'), null);
const ws = await socket(`http://127.0.0.1:${PORT}`), answers = {}; let id = 0;
ws.on('message', b => { if (b[0] === 4) answers[b.readUInt32LE(1)] = b[5]; });
const call = (host, port = 443) => { const b = Buffer.alloc(8 + host.length); b[0] = 1; b.writeUInt32LE(++id, 1); b[5] = 1; b.writeUInt16LE(port, 6); b.write(host, 8); ws.send(b); return id; };
const no = ['example.com', 'evil.amazonaws.com', 's3.us-east-1.amazonaws.com', 'bedrock-runtime.us-east-1.amazonaws.com.evil.example', 'storage.googleapis.com', 'x.y.services.ai.azure.com', 'gateway.example.com.evil.example', '127.0.0.1', 'localhost'].map(h => call(h)); no.push(call('api.anthropic.com', 80));
await new Promise(ok => setTimeout(ok, 500)); for (const n of no) assert.equal(answers[n], 0x48, 'refused ' + n);
const before = refused.length, yes = ['bedrock-runtime.us-east-1.amazonaws.com', 'bedrock-runtime.us-gov-west-1.amazonaws.com', 'bedrock-mantle.us-east-1.api.aws', 'us-east5-aiplatform.googleapis.com', 'aiplatform.googleapis.com', 'aiplatform.eu.rep.googleapis.com', 'oauth2.googleapis.com', 'claude.com', 'gateway.example.com'].map(h => call(h));
await new Promise(ok => setTimeout(ok, 500)); assert.equal(refused.length, before, refused.slice(before).join()); for (const n of yes) assert.notEqual(answers[n], 0x48); ws.close();
say('only the makers and their cloud providers');

/* ------------------------------------------------ Claude Code's own sign-in screen */
const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', viewport: { width: 400, height: 880 } });
const page = await ctx.newPage(), f = page.frameLocator('iframe'), key = k => page.keyboard.press(k); page.setDefaultTimeout(40000);
page.on('pageerror', e => { console.log('PAGE ERROR', e.message); process.exitCode = 1; });
const shot = n => SHOTS && page.screenshot({ path: `${SHOTS}/signin-${n}.png` });
const screen = async re => { const end = Date.now() + 30000; let t; do { t = await f.locator('.xterm-accessibility-tree').innerText().catch(() => ''); if (re.test(t)) return t; await page.waitForTimeout(300); } while (Date.now() < end); throw new Error(`waited for ${re}, the terminal says: ${t}`); };
try {
  await page.goto(SITE); const pick = f.locator('.list .open', { hasText: 'Claude Code' }), go = f.getByRole('button', { name: 'Open Claude Code’s sign-in' }), out = f.getByRole('button', { name: 'Sign out of Claude Code' });
  await pick.or(go).or(out).first().waitFor(); if (await pick.isVisible()) { assert.match(await f.locator('main').innerText(), /independent open-source project/); await pick.click(); }
  await go.or(out).first().waitFor({ timeout: 200000 }); if (await out.isVisible()) await out.click();      // left by a run that stopped halfway
  await go.click(); if (/text style/.test(await screen(/text style|Select login method/))) { await page.waitForTimeout(500); await key('Enter'); }
  const menu = await screen(/Select login method/); for (const way of [/subscription/, /Console account/, /3rd-party platform/]) assert.match(menu, way); await shot('menu'); say('its own menu, with every way');
  await key('ArrowDown'); await key('ArrowDown'); await key('Enter'); assert.match(await screen(/Using 3rd-party/), /Bedrock[^]*Foundry[^]*Vertex/);
  await f.getByRole('button', { name: 'I have signed in' }).click(); await f.getByText('not signed in yet').waitFor();
  await key('Escape'); await f.getByRole('button', { name: 'Cancel' }).click(); await go.click();
  if (/text style/.test(await screen(/text style|Select login method/))) { await page.waitForTimeout(500); await key('Enter'); await screen(/Select login method/); }
  await key('Enter'); await screen(/Paste code here/);
  assert.match(await f.getByRole('link', { name: 'Open the sign-in page' }).getAttribute('href'), /^https:\/\/claude\.(ai|com)\/.*oauth/); await shot('code'); await f.getByRole('button', { name: 'Cancel' }).click(); say('its sign-in page');

  /* ---------------------------------------------- an API key and Foundry, made up */
  const other = f.getByRole('button', { name: 'API key and other ways' });
  await other.click(); await f.getByRole('button', { name: 'Use this key' }).click(); assert.match(await f.locator('.err').innerText(), /Fill in/); await shot('other');
  await f.getByLabel('Anthropic API key').fill('sk-ant-made-up'); await f.getByRole('button', { name: 'Use this key' }).click(); await out.waitFor(); say('an API key');
  await page.reload(); await out.waitFor(); say('kept after a reload'); await out.click(); await go.waitFor(); await page.reload(); await go.waitFor(); say('gone after signing out');
  await other.click(); await f.getByLabel('Foundry resource name').fill('made-up'); await f.getByLabel('Foundry API key').fill('made-up'); await f.getByRole('button', { name: 'Use Microsoft Foundry' }).click(); await out.waitFor(); await out.click(); await go.waitFor(); say('Foundry');
  console.log('ok');
} catch (e) { await shot('fail'); console.error(e); process.exitCode = 1; }
finally { await ctx.close(); helper.close(); editor.close(); }
