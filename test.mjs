// npm test — sessions, the file allowlist, and the keying script.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { signSession, readSession, isAdmin, isEditable, isUpload, checkFile, repoPath } from './src/lib.js';
import { annotate, syncComponents } from './src/annotate.mjs';
import { agent, isOwner } from './src/agent.js';
import { agentMayChange } from './src/lib.js';
import os from 'node:os'; import path from 'node:path'; import { pathToFileURL } from 'node:url';

const cfg = {
  pages: ['index.html', 'about.html'],
  dataFiles: { 'data.js': 'Site data' },
  uploadDir: 'uploads'
};

// sessions
const tok = await signSession('a@b.com', 's3cret');
assert.equal(await readSession(tok, 's3cret'), 'a@b.com');
assert.equal(await readSession(tok, 'other'), null, 'wrong secret');
assert.equal(await readSession(tok.slice(0, -2) + 'xx', 's3cret'), null, 'tampered signature');
assert.equal(await readSession(await signSession('a@b.com', 's3cret', -1), 's3cret'), null, 'expired');
assert.equal(await readSession('junk', 's3cret'), null);

// admin list
assert.ok(isAdmin('A@B.com', 'x@y.com, a@b.com'));
assert.ok(!isAdmin('a@b.co', 'a@b.com'));
assert.ok(!isAdmin('', ''));

// what may be read and written
assert.ok(isEditable('index.html', cfg) && isEditable('data.js', cfg));
for (const p of ['secrets.js', '../index.html', 'worker.js', 'nested/index.html']) {
  assert.ok(!isEditable(p, cfg), p);
}
assert.ok(isUpload('uploads/photo-ab12.jpg', cfg));
assert.ok(!isUpload('uploads/shell.php', cfg) && !isUpload('uploads/../x.jpg', cfg));
assert.ok(isUpload('uploads/clip-ab12.mp3', cfg) && !isUpload('uploads/clip.mp3.php', cfg));

// newPages: top-level name.html pages become editable, nothing else
const np = { ...cfg, newPages: true };
assert.ok(isEditable('workshops.html', np) && !isEditable('workshops.html', cfg));
for (const p of ['admin.html', 'a/b.html', '../x.html', 'X.html', 'x.htm', '.html']) assert.ok(!isEditable(p, np), p);

// file checks
assert.equal(checkFile({ path: 'index.html', content: '<!doctype html><html></html>' }, cfg), '');
assert.match(checkFile({ path: 'index.html', content: '<p>hi</p>' }, cfg), /not a full HTML page/);
assert.match(checkFile({ path: 'index.html', content: '<!doctype html><html>' }, cfg), /cut off/);
assert.match(checkFile({ path: 'data.js', content: 'window.DATA = {oops};' }, cfg), /not valid JSON/);
assert.equal(checkFile({ path: 'data.js', content: 'window.DATA = {"a":1};\n' }, cfg), '');
assert.match(checkFile({ path: 'uploads/x.jpg' }, cfg), /no file data/);

// keying: idempotent, and it finds text, images and lists
const page = `<!doctype html><html><head><title>t</title></head><body>
<header><nav><ul><li><a href="/">Home</a></li><li><a href="/about">About</a></li></ul></nav></header>
<main><h1>Hello</h1><p>Some <em>text</em>.</p><img src="a.jpg" alt="a"></main>
<footer><p>© 2026</p></footer></body></html>`;
const once = annotate(page, { globals: ['header', 'footer'] });
assert.equal(annotate(once, { globals: ['header', 'footer'] }), once, 'annotate must be idempotent');
assert.match(once, /<h1 data-e="t\d+">Hello<\/h1>/);
assert.match(once, /<img src="a.jpg" alt="a" data-e="m\d+">/);
assert.match(once, /data-e-list/, 'the nav list is editable as a list');
assert.match(once, /<li data-e="gt\d+">/, 'header keys are global');
assert.match(once, /<p data-e="gt\d+">© 2026<\/p>/, 'footer keys are global');
assert.ok(!/<body[^>]*data-e=/.test(once), 'body itself is never a unit');

// a canvas is keyed and a list even while empty
const blank = annotate('<!doctype html><html><head></head><body><main data-e-canvas=""></main></body></html>');
assert.match(blank, /<main data-e-canvas="" data-e-list="" data-e="i\d+"><\/main>/);
assert.equal(annotate(blank), blank, 'canvas keying is idempotent');
assert.match(annotate('<!doctype html><html><head></head><body><main></main></body></html>'),
  /<main data-e-canvas="" data-e-list="" data-e="i\d+"><\/main>/, 'an empty <main> becomes a canvas');

// shared components: every copy, on any page or twice on one, gets the same keys
const withComp = body => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;
const navHtml = '<nav data-component="site-nav"><ul><li><a href="/">Home</a></li><li><a href="/about">About</a></li></ul></nav>';
const pa = annotate(withComp(navHtml + '<main><h1>A</h1></main><footer data-component="site-footer"><p>© 2026</p></footer>'));
const pb = annotate(withComp('<main><h1>B</h1><p>Intro</p></main>' + navHtml + navHtml));
assert.equal(annotate(pa), pa, 'component keying is idempotent');
assert.match(pa, /<li data-e="site-nav\.t1">/, 'keys inside a component carry its name');
assert.match(pa, /<p data-e="site-footer\.t1">© 2026<\/p>/, 'numbering restarts in each component');
const navKeys = html => [...html.matchAll(/<nav data-component="site-nav"[\s\S]*?<\/nav>/g)].map(m => m[0].match(/data-e="[^"]+"/g).join());
assert.equal(new Set([...navKeys(pa), ...navKeys(pb)]).size, 1, 'every copy has the same keys');
assert.match(pb, /<h1 data-e="t\d+">B<\/h1>/, 'page keys are unchanged around components');
assert.throws(() => annotate(withComp('<div data-component="Bad Name"><p>x</p></div>')), /lowercase/);
// a copy edited by hand keeps its keys, and new elements in it continue its numbering
const grown = annotate(pa.replace('</ul>', '<li><a href="/live">Live</a></li></ul>'));
assert.match(grown, /<li data-e="site-nav\.t\d+"><a href="\/live">Live<\/a><\/li>/);
assert.equal(new Set(grown.match(/data-e="site-nav\.[^"]+"/g)).size, 3, 'no key is reused');

// syncComponents: drift is found, and --sync makes every copy like the reference page
const drifted = { 'a.html': grown, 'b.html': pb };
const check = syncComponents(drifted);
assert.deepEqual(check.drift, { 'site-nav': 2 }, 'both copies on b differ from a');
assert.deepEqual(check.names, { 'site-nav': 3, 'site-footer': 1 });
assert.deepEqual(check.files, {}, 'checking writes nothing');
const fixed = syncComponents(drifted, { write: true, from: 'a.html' });
assert.deepEqual(Object.keys(fixed.files), ['b.html']);
assert.equal(navKeys(fixed.files['b.html']).filter(k => k === navKeys(grown)[0]).length, 2, 'both copies on b now match a');
assert.equal(syncComponents({ 'a.html': grown, 'b.html': fixed.files['b.html'] }).drift['site-nav'], undefined, 'no drift left');
assert.match(fixed.files['b.html'], /<h1 data-e="t\d+">B<\/h1>/, 'the rest of the page is untouched');
// a copy that is an item of a list in its page keeps that page key
const cardPage = k => withComp(`<main><div class="cards" data-e-list=""><article class="card" data-component="cta" data-e="${k}"><h2 data-e="cta.t1">${k}</h2></article><article class="card" data-e="i99"><h2 data-e="t98">x</h2></article></div></main>`);
const cards = syncComponents({ 'a.html': cardPage('i1'), 'b.html': cardPage('i7') }, { write: true });
assert.match(cards.files['b.html'], /data-component="cta" data-e="i7"><h2 data-e="cta\.t1">i1<\/h2>/, 'content synced, page key kept');

// aria-current is per page: not drift, and kept on the page's own copy when syncing
const navOn = (here, txt) => annotate(withComp(navHtml.replace(`href="${here}"`, `href="${here}" aria-current="page"`).replace('About<', txt + '<')));
assert.deepEqual(syncComponents({ 'a.html': navOn('/', 'About'), 'b.html': navOn('/about', 'About') }).drift, {});
const navSync = syncComponents({ 'a.html': navOn('/', 'About us'), 'b.html': navOn('/about', 'About') }, { write: true });
assert.match(navSync.files['b.html'], /<a href="\/about" aria-current="page">About us<\/a>/);
assert.doesNotMatch(navSync.files['b.html'], /href="\/" aria-current/);

// SITE_DIR: site paths become repo paths
for (const d of [undefined, '', '/']) assert.equal(repoPath(d, 'index.html'), 'index.html');
for (const d of ['public', 'public/', './public', '/public/']) assert.equal(repoPath(d, 'uploads/a.jpg'), 'public/uploads/a.jpg');

// handpress blank --kit: every starter kit makes a keyed page that `keys` leaves alone
const tmp = fs.mkdtempSync('/tmp/hp-');
for (const kit of ['landing', 'studio', 'bakery']) {
  execFileSync('node', ['scripts/cli.mjs', 'blank', `${tmp}/${kit}.html`, '--kit', kit]);
  const html = fs.readFileSync(`${tmp}/${kit}.html`, 'utf8'), keys = html.match(/data-e="[^"]+"/g);
  assert.ok(keys.length > 10 && new Set(keys).size === keys.length, `${kit}: keyed, no duplicates`);
  assert.equal(annotate(html), html, `${kit}: stable under keys`);
  assert.match(html, /\(\?:\^\|;\\s\*\)ed=1/, `${kit}: the editor loader regex kept its \\s`);
}
fs.rmSync(tmp, { recursive: true });

// an icon link has no words, but its address is content
assert.match(annotate('<main><p>Hi</p><a class="ig" href="https://example.com"><svg></svg></a></main>'), /<a class="ig" href="https:\/\/example.com" data-e="i\d+">/);

// the agent: owner only, and site content only, both ways
{
  const env = { AGENT_OWNER: 'Owner@example.com', GITHUB_BRANCH: 'main', SITE_DIR: 'public' }, me = 'owner@example.com', cfg = { pages: ['index.html'], uploadDir: 'uploads' };
  assert.ok(isOwner(env, me)); assert.ok(!isOwner(env, 'editor@example.com')); assert.ok(!isOwner({}, me)); assert.ok(!isOwner({ AGENT_OWNER: '' }, ''));
  for (const p of ['public/index.html', 'public/css/site.css', 'public/ne/about.html', 'i18n/ne.json']) assert.ok(agentMayChange(p, 'public'), p);
  for (const p of ['.github/workflows/deploy.yml', 'worker/index.js', 'wrangler.jsonc', 'package.json', 'scripts/i18n.mjs', 'public/editor.js', 'public/admin.html', 'public/../wrangler.jsonc', 'i18n/x/y.json', 'publicx/a', 'README.md'])
    assert.ok(!agentMayChange(p, 'public'), p);
  const calls = [], saved = [], sha = 'a'.repeat(40);
  const tree = ['public/index.html', 'public/img/a.jpg', 'public/editor.js', 'wrangler.jsonc', 'README.md', '.github/agent.md', 'i18n/ne.json'].map(path => ({ path, sha, type: 'blob', size: 9 }));
  const gh = async path => { calls.push(path); return path.startsWith('git/trees/') ? { tree } : { content: btoa('hi') }; };
  const go = (method, action, q = {}, who = me) => agent({ env, cfg, gh, commit: async (...a) => { saved.push(a); return { commit: 'c' }; } }, method, action, q, who);
  for (const a of [['GET'], ['GET', 'blob', { sha }], ['POST', 'save', { files: [] }]]) await assert.rejects(go(a[0], a[1], a[2], 'editor@example.com'), e => e.status === 403);
  assert.equal(calls.length, 0, 'refused before GitHub is asked anything');
  const site = await go('GET');
  assert.deepEqual([site.dir, site.files.map(f => f.path), site.media, site.rules], ['public/', ['public/index.html', 'i18n/ne.json', 'README.md'], ['public/img/a.jpg'], sha]);
  assert.equal(await (await go('GET', 'blob', { sha })).text(), 'hi');
  await assert.rejects(go('GET', 'blob', { sha: '../../x' }), e => e.status === 400);
  const page = '<!DOCTYPE html><html><body>x</body></html>', bad = (f, why) => assert.rejects(go('POST', 'save', { files: [{ path: 'public/index.html', content: page, sha }, f] }), why);
  await bad({ path: 'worker/index.js', content: 'x' }, /may not change worker/);
  await bad({ path: 'public/css/../../wrangler.jsonc', content: 'x' }, /may not change/);
  await bad({ path: 'public/about.html', content: '<p>cut' }, /not a full HTML page/);
  await bad({ path: 'i18n/ne.json', content: '{' }, /not valid JSON/);
  await bad({ path: 'public/x.jpg', base64: 'aaaa' }, /not a text file/);
  assert.equal(saved.length, 0);
  await go('POST', 'save', { files: [{ path: 'public/index.html', content: page, sha }, { path: 'public/css/a.css', content: 'a{}', sha }, { path: 'public/uploads/x.jpg', base64: 'aaaa' }], message: 'm' });
  assert.deepEqual([saved.length, saved[0][1], saved[0][2]], [1, 'm', me]);
}

// the example site ships keyed
for (const f of fs.globSync('example/site/*.html').filter(f => !f.endsWith('admin.html'))) {
  const html = fs.readFileSync(f, 'utf8');
  assert.equal(annotate(html, { globals: ['header', 'footer'] }), html, `${f}: run npm run keys`);
}
{ // a folder of generated pages, new ones included, but never outside it
  const { isPage } = await import('./src/lib.js'), cfg = { pages: ['index.html'], textPages: ['ne/*'], newPages: true };
  for (const [f, want] of [['ne/tour.html', true], ['ne/../admin.html', false], ['ne/a/b.html', false], ['fr/tour.html', false], ['tour.html', true], ['admin.html', false]]) assert.equal(isPage(f, cfg), want, f);
  assert.equal(isPage('ne/tour.html', { ...cfg, newPages: false }), false);
}
{ // deploys, versions and going back
  const { history, publishing } = await import('./src/history.js');
  const env = { GITHUB_BRANCH: 'main', SITE_DIR: 'public' }, id = c => c.repeat(40), A = id('a'), B = id('b'), FORK = id('f');
  const blob = (path, sha) => ({ path, sha, type: 'blob', mode: '100644' });
  const trees = {
    [A]: [blob('public/index.html', '1'), blob('public/old.html', '2'), blob('public/editor.js', '3'), blob('worker/index.js', '4')],
    [B]: [blob('public/index.html', '9'), blob('public/new.html', '8'), blob('public/editor.js', '7'), blob('worker/index.js', '6'), blob('.github/workflows/deploy.yml', '5')] };
  const landed = [], posted = [];
  const gh = async (path, init) => {
    if (init?.method === 'POST') { posted.push([path, init.body && JSON.parse(init.body)]); return null; }
    if (path.startsWith('git/ref/')) return { object: { sha: B } };
    if (path.startsWith('git/commits/')) return { tree: { sha: path.slice(12) } };
    if (path.startsWith('git/trees/')) return { tree: trees[path.slice(10, 50)] };
    if (path.startsWith('compare/')) return { status: path.includes(FORK) ? 'diverged' : 'ahead' };
    if (path.startsWith('contents/')) return { content: btoa('hi') };
    if (path.startsWith('git/matching')) return [{ ref: 'refs/tags/checkpoint/17-Before-चाड', object: { sha: A } }];
    const c = (sha, message) => ({ sha, commit: { message, author: { name: 'Bot', date: 'd' } } });
    if (path.startsWith('commits')) return [c(B, 'Build [skip ci]'), c(id('c'), 'Edit index.html\n\nSaved from the site editor by me@x.com'), c(A, 'First')];
    throw new Error('unexpected ' + path);
  };
  const go = (method, action, q = {}) => history({ env, gh, land: async (...a) => { landed.push(a); return { commit: 'n' }; } }, method, action, q, 'me@x.com');
  const list = await go('GET');
  assert.deepEqual(list.items.map(v => [v.title, v.by, v.names]), [['Edit index.html', 'me@x.com', []], ['First', 'Bot', ['Before चाड']]]);
  const change = [['public/index.html', 'changed'], ['public/old.html', 'back'], ['public/new.html', 'removed']];
  assert.deepEqual((await go('GET', 'version', { sha: A })).files.map(f => [f.path, f.what]), change, 'site content only: not the editor, the Worker or the workflow');
  await go('POST', 'restore', { sha: A, head: B, title: 'First' });
  assert.deepEqual(landed[0].slice(0, 3), [B, [['public/index.html', '1'], ['public/old.html', '2'], ['public/new.html', null]].map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha })), 'Restore: First']);
  await assert.rejects(go('POST', 'restore', { sha: A, head: A }), e => e.status === 409);
  for (const sha of [FORK, 'main', '../x', undefined]) await assert.rejects(go('POST', 'restore', { sha, head: B }), e => e.status === 404 || e.status === 400);
  for (const path of ['worker/index.js', 'wrangler.jsonc', 'public/../wrangler.jsonc', 'public/a.jpg']) await assert.rejects(go('GET', 'file', { sha: A, path }), e => e.status === 400);
  await assert.rejects(go('GET', 'file', { sha: FORK, path: 'public/index.html' }), e => e.status === 404);
  assert.equal(landed.length, 1);
  await go('POST', 'checkpoint', { name: ' Before: the "big" ../change ' });
  assert.match(posted[0][1].ref, /^refs\/tags\/checkpoint\/\d+-Before-the-big-change$/); assert.equal(posted[0][1].sha, B);
  await assert.rejects(go('POST', 'checkpoint', { name: '../..' }), e => e.status === 400);

  const run = (sha, status, conclusion, n) => ({ id: n, head_sha: sha, status, conclusion, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:40Z' });
  const pub = (runs, q = {}) => publishing({ env, gh: async p => p.endsWith('/jobs') ? { jobs: [{ steps: [{ name: 'Set up job', status: 'completed', conclusion: 'success' }, { name: 'Run build', status: 'in_progress' }] }] } : runs === 403 ? Promise.reject(new Error('GitHub 403: no')) : { workflow_runs: runs } }, 'GET', q);
  const going = await pub([run(A, 'in_progress', null, 2), run(B, 'completed', 'success', 1)], { commit: A });
  assert.deepEqual([going.state, going.usual, going.steps], ['running', 40, [{ name: 'Run build', state: 'running' }]]);
  assert.equal((await pub([run(B, 'completed', 'success', 1)], { commit: A })).state, 'queued');
  assert.equal((await pub([run(B, 'completed', 'success', 2), run(A, 'completed', 'cancelled', 1)], { commit: A })).state, 'done', 'the next save published this one, too');
  assert.equal((await pub([run(A, 'completed', 'failure', 1)], { commit: A })).state, 'failed');
  assert.equal((await pub(403)).state, 'unknown', 'a token that may not see Actions');
}
// the Agent: what "install" writes is one file a browser can load, with the rules in it
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handpress-')), file = path.join(dir, 'editor-agent.js');
  execFileSync('node', ['scripts/cli.mjs', 'install', dir]);
  const js = fs.readFileSync(file, 'utf8'); assert.doesNotMatch(js, /^import |node:|process\./m);
  fs.writeFileSync(path.join(dir, 'x.mjs'), js); const kit = await import(pathToFileURL(path.join(dir, 'x.mjs')));
  assert.ok(kit.Work && kit.annotate && kit.agentMayChange('public/a.html', 'public') && !kit.agentMayChange('public/editor-agent.js', 'public'));
  assert.ok(!agentMayChange('public/editor-agent.js', 'public'));
  fs.rmSync(dir, { recursive: true });
}

// opencode in the Agent: opens without an account, never offers its free models, goes on only with a session that is there
{
  const { makeTools } = await import('./src/agent/tools.js');
  const have = { account: false, go: false, session: false }, asked = [];
  const run = async (cmd, args) => { asked.push(args[1]); return { exitCode: (/"opencode-go".*auth\.json/.test(args[1]) ? have.go : /auth\.json/.test(args[1]) ? have.account : /ses_/.test(args[1]) && have.session) ? 0 : 1 }; };
  const t = makeTools({ conf: { test: null }, run }).opencode, conf = v => JSON.parse(v.OPENCODE_CONFIG_CONTENT);
  assert.ok(t.open); await t.prepare();
  assert.deepEqual(conf(t.vars).disabled_providers, ['opencode']); assert.equal(conf(t.vars).enabled_providers, undefined);
  assert.equal(conf(t.loginVars).disabled_providers, undefined);         // or its own sign-in would not know it
  assert.deepEqual(await t.start(), []);
  have.account = have.session = true; await t.prepare();
  assert.equal(conf(t.vars).disabled_providers, undefined);
  const off = conf(t.vars).provider.opencode.blacklist; assert.equal(off.length, 12); assert.ok(off.includes('big-pickle') && off.filter(m => m !== 'big-pickle').every(m => m.endsWith('-free')));
  assert.deepEqual(await t.start(), ['--continue']);
  // OpenCode Go: its own free models are left out, too, and it is named only when it is connected
  const go = v => conf(v).provider['opencode-go'], goFree = ['beam-free', 'hy4-flash-free', 'iceman-contributor-free', 'longcat-2.5-free'];
  assert.equal(go(t.vars), undefined); assert.equal(go(t.loginVars), undefined);
  have.go = true; await t.prepare();
  assert.deepEqual(go(t.vars).blacklist, goFree); assert.equal(conf(t.vars).provider.opencode.blacklist.length, 12);
  have.account = false; await t.prepare();
  assert.deepEqual(go(t.vars).blacklist, goFree); assert.deepEqual(conf(t.vars).disabled_providers, ['opencode']); assert.equal(conf(t.vars).provider.opencode, undefined);
}

{ // connect, in the words of agent
  const { connectArgs: c } = await import('./src/agent/service.mjs'), u = 'https://a.example';
  assert.deepEqual(c('connect', [u, '--allow=g.example'], 'darwin'), ['install', u, '--allow=g.example']);
  assert.deepEqual(c('connect', [u, '--once'], 'darwin'), [u]);
  assert.deepEqual(c('connect', [u], 'linux'), [u]);
  assert.deepEqual(c('connect', ['status'], 'darwin'), ['status']);
  assert.deepEqual(c('disconnect', [], 'darwin'), ['uninstall']);
}
console.log('ok');
