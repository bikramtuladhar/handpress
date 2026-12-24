/**
 * The helper that starts by itself on a Mac:  handpress connect, connect status, disconnect
 *
 * Everything is in ~/.handpress/agent: agent.json (the sites it serves), versions/<commit>, `current` (a link to
 * the one in use), a small start script and a log. macOS starts it at login and again if it stops (launchd, one
 * file in ~/Library/LaunchAgents). It updates only when asked in the Agent panel, only from Handpress's own
 * repository, and only to a version that has just been seen to start.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORT, relay } from './relay.mjs';

const REPO = 'bikramtuladhar/handpress', ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const wait = ms => new Promise(ok => setTimeout(ok, ms));
const json = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const sh = (file, args, o = {}) => new Promise(ok => execFile(file, args, { maxBuffer: 1 << 24, ...o }, (e, out, err) => ok({ code: e ? e.code || 1 : 0, out: String(out), err: String(err) })));
const newer = (a, b) => { const [x, y] = [a, b].map(v => String(v).split('-')[0].split('.').map(Number)); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
// "connect" and "disconnect" in the words of "agent": on a Mac the helper starts by itself from then on, elsewhere (or --once) it runs now.
export function connectArgs(command, args, platform = process.platform) {
  if (command === 'disconnect') return ['uninstall'];
  const more = args.filter(a => a !== '--once');
  return args[0] === 'status' ? ['status'] : platform === 'darwin' && more.length === args.length ? ['install', ...more] : more;
}

export const originOf = s => { const u = new URL(/^https?:/.test(s) ? s : 'https://' + s); if (!/^https?:$/.test(u.protocol) || !u.hostname) throw new TypeError('Invalid URL'); return u.origin; };

// The branch this copy was started from (npx and package.json both write it down), so that updates come from there, too.
function branch() {
  for (let d = ROOT, up; (up = path.dirname(d)) !== d; d = up) {
    const m = /^github:bikramtuladhar\/handpress(?:#([\w./-]+))?$/.exec(json(path.join(up, 'package.json'))?.dependencies?.handpress || '');
    if (m) return m[1] || 'HEAD';
  }
  return 'HEAD';
}

/** The options are for the tests: other folders, another name and port, and a pretend GitHub. */
export function service({ dir = path.join(os.homedir(), '.handpress/agent'), plists = path.join(os.homedir(), 'Library/LaunchAgents'), label = 'handpress.agent', port = PORT, remote = '' } = {}) {
  const conf = path.join(dir, 'agent.json'), current = path.join(dir, 'current'), start = path.join(dir, 'handpress'), log = path.join(dir, 'log.txt'), plist = path.join(plists, label + '.plist');
  const target = `gui/${process.getuid?.()}/${label}`;
  const settings = () => json(conf);
  const inUse = () => { try { return path.basename(fs.realpathSync(current)); } catch { return ''; } };
  const cli = v => path.join(dir, 'versions', v, 'node_modules/handpress/scripts/cli.mjs');
  /** What answers on the port: null, or { version, service, ... } ({} is a helper from before this existed). */
  const running = () => new Promise(ok => {
    const r = http.get({ host: '127.0.0.1', port, path: '/version', timeout: 4000 }, m => { let b = ''; m.on('data', d => { b += d; }); m.on('end', () => { try { ok(JSON.parse(b)); } catch { ok({}); } }); });
    r.on('error', () => ok(null)); r.on('timeout', () => r.destroy());
  });

  async function latest() {
    const get = async (url, accept) => { const r = await fetch(url, { headers: { 'user-agent': 'handpress', accept }, signal: AbortSignal.timeout(15000) }); return r.ok ? (await r.text()).trim() : (r.status === 403 || r.status === 429) ? Promise.reject(new Error('GitHub is busy. Try again in an hour.')) : ''; };
    const ref = settings()?.ref || branch(), sha = r => get(remote ? remote + '/sha' : `https://api.github.com/repos/${REPO}/commits/${encodeURIComponent(r)}`, 'application/vnd.github.sha');
    const commit = await sha(ref) || await sha('HEAD');    // a branch goes away once it is merged
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('GitHub did not say what the newest version is.');
    const version = JSON.parse(await get(remote ? remote + '/package.json' : `https://raw.githubusercontent.com/${REPO}/${commit}/package.json`, '*/*') || '{}').version;
    if (!version) throw new Error('GitHub did not say what the newest version is.');
    return { commit, version };
  }
  function npm() {                                         // npm comes with Node; under launchd there is no PATH to find it with
    const by = path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
    const f = [process.env.npm_execpath, settings()?.npm, by, '/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js', '/usr/local/lib/node_modules/npm/bin/npm-cli.js'].find(f => f && /npm-cli\.js$/.test(f) && fs.existsSync(f));
    if (!f) throw new Error('npm was not found. Install Node from nodejs.org, then run the connect command again.');
    return f;
  }
  /** Downloads a version beside the one in use, tries it, and only then switches to it. */
  async function take({ commit }) {
    const at = path.join(dir, 'versions', commit), tmp = at + '.new';
    if (!fs.existsSync(cli(commit))) {
      fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
      fs.writeFileSync(path.join(tmp, 'package.json'), '{"private":true}');
      const env = { ...process.env, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin' };
      const r = await sh(process.execPath, [npm(), 'install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error', remote ? remote + '/tar.tgz' : `https://codeload.github.com/${REPO}/tar.gz/${commit}`], { cwd: tmp, env, timeout: 240000 });
      if (r.code) throw new Error('The download did not finish: ' + (r.err.trim().split('\n').at(-1) || 'no reason given').slice(0, 200));
      const t = await sh(process.execPath, [path.join(tmp, 'node_modules/handpress/scripts/cli.mjs'), 'agent', 'check'], { timeout: 60000 });
      if (t.code) { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error('The new version does not start on this computer, so the old one stays.'); }
      fs.rmSync(at, { recursive: true, force: true }); fs.renameSync(tmp, at);
    }
    const before = inUse(), link = current + '.new';
    fs.rmSync(link, { force: true }); fs.symlinkSync(path.join('versions', commit), link); fs.renameSync(link, current);
    for (const v of fs.readdirSync(path.join(dir, 'versions'))) if (v !== commit && v !== before) fs.rmSync(path.join(dir, 'versions', v), { recursive: true, force: true });
  }

  const stop = async () => {
    await sh('launchctl', ['bootout', target]);
    for (let i = 0; i < 50 && !(await sh('launchctl', ['print', target])).code; i++) await wait(100);
  };
  async function install(sites, say = console.log, allow = []) {
    if (process.platform !== 'darwin') throw new Error('Starting at login works on a Mac only. Here, run: npx handpress@latest connect ' + sites.join(' '));
    const origins = [...new Set([...(settings()?.sites || []), ...sites.map(originOf)])];
    const now = await running();
    if (now && !now.service) throw new Error(`A helper is already running, probably in a Terminal window. Stop it there with Ctrl+C, then run this again.`);
    fs.mkdirSync(path.join(dir, 'versions'), { recursive: true, mode: 0o700 }); fs.mkdirSync(plists, { recursive: true });
    fs.writeFileSync(conf, JSON.stringify({ sites: origins, allow: [...new Set([...(settings()?.allow || []), ...allow])], ref: branch() === 'HEAD' ? settings()?.ref || 'HEAD' : branch(), node: process.execPath, npm: npm(), port, label, plists, remote }, null, 2) + '\n', { mode: 0o600 });
    say('Downloading Handpress…');
    const to = await latest(); await take(to);
    const q = s => `'${s.replace(/'/g, `'\\''`)}'`, x = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    fs.writeFileSync(start, `#!/bin/sh
# Starts Handpress's helper for the Agent panel. Made by "handpress connect"; "handpress disconnect" removes it.
run() { [ -x "$1" ] && exec "$1" ${q(path.join(current, 'node_modules/handpress/scripts/cli.mjs'))} agent run ${q(dir)}; }
run ${q(process.execPath)}
run /opt/homebrew/bin/node
run /usr/local/bin/node
run "$(/bin/zsh -lic 'whence -p node' 2>/dev/null | tail -1)"
echo "Node was not found. Install it from nodejs.org, then run the connect command again."
exit 1
`, { mode: 0o755 });
    fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${x(label)}</string>
  <key>ProgramArguments</key><array><string>${x(start)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${x(log)}</string>
  <key>StandardErrorPath</key><string>${x(log)}</string>
</dict></plist>
`);
    await stop();
    await sh('launchctl', ['enable', target]);
    let r; for (let i = 0; i < 5; i++) { r = await sh('launchctl', ['bootstrap', target.replace('/' + label, ''), plist]); if (!r.code) break; await wait(500); }
    if (r.code) throw new Error('macOS did not accept it: ' + r.err.trim());
    for (let i = 0; i < 80; i++) { const v = await running(); if (v?.service && v.commit === to.commit) return { ...to, sites: origins }; await wait(250); }
    throw new Error('It was installed but does not answer yet. Its log: ' + log);
  }
  async function status() {
    const s = settings(); if (!s) return { installed: false, running: await running() };
    const now = await running(), v = json(path.join(current, 'node_modules/handpress/package.json'))?.version;
    return { installed: true, version: v, sites: s.sites, running: now, log, latest: await latest().then(l => newer(l.version, v) ? l.version : '', () => null) };
  }
  async function uninstall() {
    const had = !!settings() || fs.existsSync(plist);
    if (had) await stop();
    fs.rmSync(plist, { force: true }); fs.rmSync(dir, { recursive: true, force: true });
    if (label === 'handpress.agent') { fs.rmSync(path.join(path.dirname(dir), 'chatgpt.json'), { force: true }); fs.rmSync(path.join(os.homedir(), '.cache/handpress'), { recursive: true, force: true }); try { fs.rmdirSync(path.dirname(dir)); } catch { /* something else is in there */ } }
    return had;
  }

  /** The background program itself. */
  async function run() {
    const s = settings(), commit = inUse(), version = json(path.join(ROOT, 'package.json')).version;
    let asked = null, askedAt = 0, busy = null;
    const news = () => { if (!asked || Date.now() - askedAt > 600000) { askedAt = Date.now(); asked = latest().catch(e => { asked = null; throw e; }); } return asked; };
    const update = {
      about: async look => ({ version, commit, service: true, ...(look ? { latest: await news().then(l => l.commit !== commit && newer(l.version, version) ? l.version : '', () => '') } : {}) }),
      go: () => busy ||= (async () => { const l = await latest(); if (l.commit === commit) return l; await take(l); setTimeout(() => process.exit(0), 300); return l; })().finally(() => { busy = null; })      // launchd starts it again, in the new version
    };
    try { if (fs.statSync(log).size > 1e6) fs.truncateSync(log); } catch { /* no log yet */ }
    const say = t => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), t);
    for (let told = false; ; await wait(5000)) try { await relay({ sites: s.sites, allow: s.allow, port, update, log: say }); return say(`Handpress ${version} is ready for ${s.sites.join(', ')}`); }
      catch (e) { if (!told) say(e.code === 'EADDRINUSE' ? `Port ${port} is in use, probably by a helper in a Terminal window. Waiting for it to stop.` : `Not started yet: ${e.message}`); told = true; }
  }
  return { install, status, uninstall, run, running, latest, take, dir, plist };
}
/** The service as agent.json in this folder describes it. */
export const serviceAt = dir => { const s = json(path.join(dir, 'agent.json')); if (!s) throw new Error('Not installed: ' + dir); return service({ dir, plists: s.plists, label: s.label, port: s.port, remote: s.remote }); };
/** Does this copy start here? On a free port, for a moment. */
export async function check() {
  const port = await new Promise(ok => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const r = await relay({ sites: ['https://example.com'], port });
  for (const p of ['/', '/panel.js', '/tools.js', '/vm/web.mjs', '/xterm/lib/xterm.mjs', '/alpine.erofs', '/version']) if (!(await fetch(`http://127.0.0.1:${port}${p}`)).ok) throw new Error('missing ' + p);
  r.close();
}
