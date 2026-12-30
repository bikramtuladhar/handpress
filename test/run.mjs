/**
 * Runs the browser tests, each with its own copy of the project, GitHub stand-in, Worker and ports, so they can run
 * side by side, never touch the files here, and leave a running `handpress connect` alone. Needs Chrome.
 *   node test/run.mjs                    all of them
 *   node test/run.mjs browser menu       just these
 *   SHOTS=/tmp/shots node test/run.mjs   with the screenshots the tests take
 * Not here: agent-tools, signin and service, which download the real tools.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), LIMIT = 240000, HELPER = '4117';
const VARS = { AGENT_OWNER: 'admin@example.com', ADMIN_EMAILS: 'admin@example.com,editor2@example.com' };      // an owner, and an editor who is not
const SUITES = {
  browser: {}, menu: {}, workspace: {}, drafts: {}, agent: {},
  components: { app: 'test/fixtures/components' },
  history: { mock: { DEPLOY_MS: '8000' } },
};
const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(SUITES);
for (const n of names) if (!Object.hasOwn(SUITES, n)) { console.error(`No test "${n}". There are: ${Object.keys(SUITES).join(', ')}`); process.exit(2); }

const running = new Set(), dirs = new Set();
// Chrome ends a moment after its test, and writes until then.
const remove = async dir => {
  for (const end = Date.now() + 8000; ; await new Promise(r => setTimeout(r, 200))) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return dirs.delete(dir); } catch (e) { if (Date.now() > end) return console.error(`Left behind: ${dir} (${e.code})`); }
  }
};
const stop = child => { running.delete(child); try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has ended */ } };
let ending = false;
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, async () => {
  if (ending) return;
  ending = true;
  const ended = [...running].map(c => c.done);
  running.forEach(stop);
  await Promise.all(ended);
  await Promise.all([...dirs].map(remove));
  process.exit(1);
});

// All at once, so that no two are the same.
const freePorts = async n => {
  const held = await Promise.all(Array.from({ length: n }, () => new Promise((ok, no) => { const s = net.createServer().on('error', no).listen(0, '127.0.0.1', () => ok(s)); })));
  const ports = held.map(s => String(s.address().port));
  await Promise.all(held.map(s => new Promise(ok => s.close(ok))));
  return ports;
};
const answers = async (url, child, what) => {
  for (const end = Date.now() + 60000; Date.now() < end; await new Promise(r => setTimeout(r, 200))) {
    if (child.exitCode !== null || child.signalCode) break;
    if (await fetch(url, { signal: AbortSignal.timeout(5000) }).then(r => r.body?.cancel().then(() => true) ?? true, () => false)) return;
  }
  throw new Error(`${what} did not start`);
};

async function run(name, [mockPort, port, inspector, helper]) {
  const { app = 'example', mock = {} } = SUITES[name], t0 = Date.now(), mine = [];
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `handpress-${name}-`)));
  dirs.add(dir); fs.mkdirSync(path.join(dir, 'tmp'));        // what Chrome and the Worker leave goes with the copy
  let out = '', ok = false;
  const start = (cmd, args, env = {}) => {
    if (ending) throw new Error('Stopped');
    const child = spawn(cmd, args, { cwd: dir, env: { ...process.env, TMPDIR: path.join(dir, 'tmp'), ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.done = new Promise(r => { child.on('error', e => { out += e.message + '\n'; r(1); }); child.on('close', code => r(code ?? 1)); });
    for (const s of [child.stdout, child.stderr]) s.on('data', d => { out += d; });
    running.add(child); mine.push(child);
    return child;
  };
  try {
    for (const p of ['src', 'scripts', 'example', 'test', 'package.json']) fs.cpSync(path.join(ROOT, p), path.join(dir, p), { recursive: true, filter: f => !/[\\/](\.wrangler|\.dev\.vars)$/.test(f) });
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    // The helper's port is fixed, and someone may be using it: this copy gets another.
    for (const p of ['src', 'test']) for (const f of fs.readdirSync(path.join(dir, p), { recursive: true })) {
      if (!/\.(m?js|html)$/.test(f)) continue;
      const file = path.join(dir, p, f), text = fs.readFileSync(file, 'utf8');
      if (text.includes(HELPER)) fs.writeFileSync(file, text.replaceAll(HELPER, helper));
    }
    const site = path.join(dir, app, 'site') + '/', log = path.join(dir, 'mock.log'), github = `http://127.0.0.1:${mockPort}`, base = `http://localhost:${port}`;
    fs.writeFileSync(log, '');
    fs.writeFileSync(path.join(dir, app, '.dev.vars'), Object.entries({ GITHUB_API: github, GITHUB_TOKEN: 'x', SESSION_SECRET: 'testsecret', ...VARS }).map(([k, v]) => `${k}=${v}\n`).join(''));
    if (await start('node', ['scripts/cli.mjs', 'install', path.join(app, 'site')]).done) throw new Error('handpress install failed');
    const env = { SITE_ROOT: site, MOCK_LOG: log, MOCK_PORT: mockPort };
    await answers(github, start('node', ['test/mock-github.mjs'], { ...env, ...mock }), 'The GitHub stand-in');
    await answers(base, start('node', ['node_modules/wrangler/bin/wrangler.js', 'dev', '--config', path.join(app, 'wrangler.jsonc'), '--port', port, '--inspector-port', inspector], { WRANGLER_SEND_METRICS: 'false', CI: '1' }), 'The Worker');
    const shots = process.env.SHOTS && path.resolve(process.env.SHOTS, name);
    if (shots) fs.mkdirSync(shots, { recursive: true });
    const test = start('node', [`test/${name}.mjs`], { ...env, BASE: base, MOCK: github, ...(shots && { SHOTS: shots }) });
    const timer = setTimeout(() => { out += `\nStopped after ${LIMIT / 1000} s\n`; stop(test); }, LIMIT);
    ok = await test.done === 0; clearTimeout(timer);
  } catch (e) { out += e.message + '\n'; }
  mine.forEach(stop);
  await Promise.all(mine.map(c => c.done));
  await remove(dir);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (${Math.round((Date.now() - t0) / 1000)} s)`);
  return { name, ok, out };
}

const ports = await freePorts(names.length * 4), queue = names.map((n, i) => [n, ports.slice(i * 4, i * 4 + 4)]), results = [];
const lanes = Math.max(1, Math.min(7, Math.floor(os.availableParallelism() / 2)));      // each is a Chrome and a Worker
await Promise.all(Array.from({ length: lanes }, async () => { for (let next; (next = queue.shift());) results.push(await run(...next)); }));
const failed = results.filter(r => !r.ok);
for (const r of failed) console.log(`\n---- ${r.name}\n${r.out.replace(/^.*\[wrangler:info\].*\n/gm, '').trim().slice(-6000)}`);
process.exit(failed.length ? 1 : 0);
