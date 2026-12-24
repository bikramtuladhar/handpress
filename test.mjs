// npm test — sessions, the file allowlist, and the keying script.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { signSession, readSession, isAdmin, isEditable, isUpload, checkFile, repoPath } from './src/lib.js';
import { annotate, syncComponents } from './src/annotate.mjs';
import { aiAsk, aiModels, aiInfo } from './src/ai.js';
import { agent, isOwner, agentMayChange } from './src/agent.js';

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

// AI relay, with the providers stubbed
{
  const real = globalThis.fetch;
  let last;
  const answer = (status, d) => { globalThis.fetch = async (url, init) => { last = { url, init }; return new Response(JSON.stringify(d), { status }); }; };
  const ask = (env, provider, key, extra) => aiAsk(env, { provider, model: 'm', user: 'hi', ...extra }, key);
  answer(200, { choices: [{ message: { content: 'hello' } }] });
  for (const p of ['opencode', 'openrouter', 'openai', 'gemini', 'groq']) {
    assert.equal(await ask({}, p, 'k'), 'hello', p);
    assert.equal(last.init.headers.authorization, 'Bearer k', p);
  }
  answer(200, { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'yo' }] });
  assert.equal(await ask({ ANTHROPIC_API_KEY: 'secret' }, 'anthropic', 'browser'), 'yo');
  assert.equal(last.init.headers['x-api-key'], 'secret', 'the server key wins');
  for (const [got, want] of [[401, 424], [402, 402], [429, 429], [500, 502]]) {   // never 401: the editor reads that as signed out
    answer(got, { error: { message: 'no' } });
    await assert.rejects(ask({}, 'opencode', 'k'), e => e.status === want, String(got));
  }
  await assert.rejects(ask({}, 'opencode', ''), e => e.status === 424, 'no key');
  await assert.rejects(ask({}, '__proto__', 'k'), e => e.status === 400, 'unknown provider');
  await assert.rejects(ask({}, 'opencode', 'k', { model: '../x y' }), e => e.status === 400, 'bad model id');
  answer(200, { opencode: { models: {
    a: { id: 'paid', name: 'Paid', cost: { input: 1, output: 1 } }, b: { id: 'gone', name: 'Gone', status: 'deprecated', cost: { input: 0, output: 0 } },
    c: { id: 'free', name: 'Free', cost: { input: 0, output: 0 } } } } });
  assert.deepEqual((await aiModels({}, 'opencode')).map(m => [m.id, m.free]), [['paid', false]], 'opencode answers its free models only in its own app');
  globalThis.fetch = real;
  const env = { AI: { run: async () => ({ response: 'cf' }) } };
  assert.equal(await ask(env, 'cloudflare'), 'cf');
  assert.deepEqual(aiInfo(env).keys, ['cloudflare']);
}

// the agent: owner only, site content only, and only the previewed commit is published
{
  const env = { AGENT_OWNER: 'Owner@example.com', GITHUB_BRANCH: 'main', SITE_DIR: 'public' }, me = 'owner@example.com', id = 'abcdefghij', run = 'klmnopqrst';
  assert.ok(isOwner(env, me)); assert.ok(!isOwner(env, 'editor@example.com')); assert.ok(!isOwner({}, me)); assert.ok(!isOwner({ AGENT_OWNER: '' }, ''));
  for (const p of ['public/index.html', 'public/css/site.css', 'public/ne/about.html', 'i18n/ne.json']) assert.ok(agentMayChange(p, 'public'), p);
  for (const p of ['.github/workflows/agent.yml', 'worker/index.js', 'wrangler.jsonc', 'package.json', 'scripts/i18n.mjs', 'public/editor.js', 'public/admin.html', 'public/../wrangler.jsonc', 'i18n/x/y.json', 'publicx/a'])
    assert.ok(!agentMayChange(p, 'public'), p);
  const calls = [];
  let files = [{ filename: 'public/index.html', status: 'modified', additions: 1, deletions: 1 }], runs = [];
  const gh = async (path, init = {}) => {
    calls.push([init.method || 'GET', path, init.body && JSON.parse(init.body)]);
    if (path.startsWith('git/ref/')) return { object: { sha: 'tip' } };
    if (path.includes('/runs?')) return { workflow_runs: runs };
    if (path.endsWith('/jobs')) return { jobs: [{ steps: [{ name: 'Install tools', status: 'completed', conclusion: 'success' }, { name: 'Claude is editing', status: 'in_progress' }] }] };
    if (path.startsWith('compare/')) return { files, behind_by: 0, commits: [{ sha: 'tip', commit: { message: 'Agent: Do it\n\nDone.\n\nPreview: https://a-abcdefghij-site.me.workers.dev\n' } }] };
    return { sha: 'merged' };
  };
  const go = (method, action, q, who = me) => agent(env, gh, method, action, q, who);
  await assert.rejects(go('POST', undefined, { prompt: 'x' }, 'editor@example.com'), e => e.status === 403);
  assert.equal(calls.length, 0, 'refused before GitHub is asked anything');
  await assert.rejects(go('POST', undefined, { prompt: ' ' }), e => e.status === 400);
  await assert.rejects(go('GET', undefined, { id: '../../x' }), e => e.status === 400);
  const started = await go('POST', undefined, { prompt: 'Do it' });
  assert.match(started.id, /^[a-z0-9]{10}$/); assert.deepEqual(calls.at(-1)[2], { ref: 'main', inputs: { ...started, prompt: 'Do it' } });
  assert.equal((await go('GET', undefined, { id, run })).state, 'queued');
  runs = [{ id: 1, display_title: `Agent ${id} ${run}`, status: 'in_progress' }];
  assert.equal((await go('GET', undefined, { id, run })).step, 'Claude is editing');
  runs = [{ id: 1, display_title: `Agent ${id} ${run}`, status: 'completed', conclusion: 'success' }];
  const ready = await go('GET', undefined, { id, run });
  assert.deepEqual([ready.state, ready.title, ready.summary, ready.preview, ready.sha], ['ready', 'Do it', 'Done.', 'https://a-abcdefghij-site.me.workers.dev', 'tip']);
  await assert.rejects(go('POST', 'publish', { id, sha: 'older' }), e => e.status === 409);
  files = [{ filename: 'public/a.html', previous_filename: 'worker/index.js' }];
  await assert.rejects(go('POST', 'publish', { id, sha: 'tip' }), /may not change worker/);
  assert.ok(!calls.some(c => c[1] === 'merges'));
  files = [{ filename: 'public/index.html' }];
  assert.equal((await go('POST', 'publish', { id, sha: 'tip' })).commit, 'merged');
  assert.deepEqual(calls.find(c => c[1] === 'merges')[2].head, 'tip');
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
console.log('ok');
