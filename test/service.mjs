/**
 * The helper that starts by itself, on a real Mac with the real launchd, but under another name, port and folder,
 * and with a pretend GitHub that has a newer version and a broken one. Leaves nothing behind.
 *   PROFILE=/tmp/x node test/service.mjs     (the first run downloads opencode, 78 MB, into PROFILE)
 */
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { execFileSync as sh, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { service } from '../src/agent/service.mjs';
const PORT = 4199, LABEL = 'handpress.agent.test', ROOT = fileURLToPath(new URL('..', import.meta.url)), T0 = Date.now(), say = t => console.log(`${((Date.now() - T0) / 1000).toFixed(0)}s ${t}`);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "handpress it's ")));      // a space and a quote in the path
const PROFILE = process.env.PROFILE || path.join(os.tmpdir(), 'handpress-service-profile');

// three versions: this one, a newer one, and a newer one that does not start
const pack = (version, change) => {
  const d = path.join(tmp, 'src-' + version); fs.mkdirSync(d);
  for (const f of ['src', 'scripts', 'package.json', 'README.md', 'LICENSE', 'php']) fs.cpSync(path.join(ROOT, f), path.join(d, f), { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(d, 'package.json'))); pkg.version = version; fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(pkg)); change?.(d);
  return path.join(d, JSON.parse(sh('npm', ['pack', '--json', '--ignore-scripts'], { cwd: d, stdio: ['ignore', 'pipe', 'ignore'] }))[0].filename);
};
const V = [['a', '1.0.0'], ['b', '1.0.1'], ['c', '1.0.2', d => fs.appendFileSync(path.join(d, 'src/agent/relay.mjs'), '\nthrow new Error("broken");\n')]].map(([c, v, change]) => ({ commit: c.repeat(40), version: v, tar: pack(v, change) }));
let at = V[0];
const github = http.createServer((req, res) => req.url === '/sha' ? res.end(at.commit) : req.url === '/package.json' ? res.end(JSON.stringify({ version: at.version })) : req.url === '/tar.tgz' ? fs.createReadStream(at.tar).pipe(res) : res.writeHead(404).end());
await new Promise(ok => github.listen(0, '127.0.0.1', ok));
// a page that stands in for the editor
const editor = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>x</title><iframe src="http://127.0.0.1:${PORT}/" allow="local-network-access; loopback-network; local-network" style="width:420px;height:760px;border:0"></iframe>
<script>onmessage=e=>{if(e.data?.type==='ready')e.source.postMessage({handpress:1,type:'hello',page:'index.html',title:'Home',width:900,unsaved:0,view:[],selection:null},'http://127.0.0.1:${PORT}')}</script>`));
await new Promise(ok => editor.listen(0, 'localhost', ok));
const SITE = `http://localhost:${editor.address().port}`;

const s = service({ dir: path.join(tmp, 'home/agent'), plists: path.join(tmp, 'plists'), label: LABEL, port: PORT, remote: `http://127.0.0.1:${github.address().port}` });
const loaded = () => spawnSync('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`], { encoding: 'utf8' }), pid = () => +/\bpid = (\d+)/.exec(loaded().stdout)?.[1];
const post = headers => new Promise(ok => { const r = http.request({ host: '127.0.0.1', port: PORT, path: '/update', method: 'POST', headers }, m => { let b = ''; m.on('data', d => { b += d; }); m.on('end', () => ok({ status: m.statusCode, body: b })); }); r.end(); });
const until = async (what, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(ok => setTimeout(ok, 200))) { const v = await what(); if (v) return v; } throw new Error('waited too long for ' + what); };
let ctx;
try {
  await assert.rejects(s.install(['not a site']), /Invalid URL/);
  const r = await s.install([SITE], () => {});
  assert.equal(r.version, '1.0.0'); sh('plutil', ['-lint', s.plist]);
  assert.deepEqual(await s.running(), { version: '1.0.0', commit: V[0].commit, service: true }); say('installed and running');
  const first = pid(); process.kill(first, 'SIGKILL'); await until(async () => pid() && pid() !== first && await s.running(), 30000); say('starts again when it stops');
  await s.install(['example.com'], () => {}); const st = await s.status(); assert.deepEqual(st.sites, [SITE, 'https://example.com']); assert.equal(st.latest, ''); say('a second site, status ok');

  at = V[1]; const was = pid();
  assert.equal((await post({})).status, 403); assert.equal((await post({ origin: SITE })).status, 403); assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
  assert.equal(pid(), was); assert.equal((await s.running()).version, '1.0.0', 'other pages cannot start an update');
  process.kill(was, 'SIGKILL'); await until(async () => pid() && pid() !== was && await s.running(), 30000);      // it looks for news every ten minutes, or when it starts
  ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', viewport: { width: 460, height: 800 } });
  const page = await ctx.newPage(); await page.goto(SITE); const vm = page.frameLocator('iframe');
  const pick = vm.locator('.list .open', { hasText: 'opencode' }), box = vm.locator('textarea');
  const mine = vm.getByRole('button', { name: 'This is for my own use' });
  await pick.or(box).or(mine).first().waitFor({ timeout: 60000 }); if (await pick.isVisible()) await pick.click();
  await mine.or(box).first().waitFor(); if (await mine.isVisible()) await mine.click();
  await box.waitFor({ timeout: 120000 }); await vm.getByText('Handpress 1.0.1 is ready.').waitFor(); if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/service-update.png' });
  await vm.getByRole('button', { name: 'Update' }).click(); await vm.getByText('Updating.').waitFor();
  assert.equal((await until(async () => { const v = await s.running(); return v?.version === '1.0.1' && v; }, 90000)).commit, V[1].commit);
  await box.waitFor({ state: 'detached', timeout: 30000 }).catch(() => {}); await box.waitFor({ timeout: 60000 }); await page.waitForTimeout(500);
  assert.equal(await vm.getByRole('button', { name: 'Update' }).count(), 0); say('updated from the panel, which came back');

  at = V[2]; const bad = await post({ origin: `http://127.0.0.1:${PORT}` }); assert.equal(bad.status, 500); assert.match(bad.body, /does not start on this computer/);
  assert.equal((await s.running()).version, '1.0.1'); assert.deepEqual(fs.readdirSync(path.join(s.dir, 'versions')).sort(), [V[0].commit, V[1].commit]); say('a broken version is not used');
} finally {
  await ctx?.close(); const log = path.join(s.dir, 'log.txt'); console.log(fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').slice(-8).join('\n') : 'no log');
  await s.uninstall(); github.close(); editor.close(); editor.closeAllConnections(); github.closeAllConnections();
}
assert.notEqual(loaded().status, 0); assert.equal(await s.running(), null); assert.equal(fs.existsSync(s.dir), false); assert.equal(fs.existsSync(s.plist), false); assert.equal(await s.uninstall(), false);
fs.rmSync(tmp, { recursive: true, force: true }); say('uninstalled, nothing left'); process.exit();
