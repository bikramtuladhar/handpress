/**
 * A stand-in for the GitHub API, for tests only: the "repository" is a directory on disk, and a
 * commit writes the files into it. Run it with SITE_ROOT pointing at the example site, and point the
 * Worker at it with GITHUB_API=http://127.0.0.1:8798 in .dev.vars.
 * MOCK_PORT: another port than 8798.
 * DEPLOY_MS: how long a commit takes to reach the disk (the "live site"), with a deploy to watch
 * meanwhile. POST /mock/fail makes the next deploy fail.
 */
import http from 'node:http'; import fs from 'node:fs'; import crypto from 'node:crypto';
const PORT = +process.env.MOCK_PORT || 8798, ROOT = process.env.SITE_ROOT, SLOW = +process.env.DEPLOY_MS || 0;
const hash = (type, buf) => crypto.createHash('sha1').update(type).update(buf).digest('hex');
const blobs = {}, trees = {}, commits = {}, tags = [], runs = [], served = new Map();
let head, failNext = false, at = Date.now();
const put = buf => { const s = hash('blob', buf); blobs[s] = buf; return s; };
const scan = () => { const out = {}; const walk = d => fs.readdirSync(ROOT + d, { withFileTypes: true }).filter(e => e.name !== 'node_modules' && (e.name[0] !== '.' || e.name === '.github')).forEach(e => { const p = d + e.name; e.isDirectory() ? walk(p + '/') : out[p] = put(fs.readFileSync(ROOT + p)); }); walk(''); return out; };
const addTree = files => { const s = hash('tree', JSON.stringify(Object.entries(files).sort())); trees[s] = files; return s; };
const addCommit = (tree, parents, message) => { at = Math.max(at + 1000, Date.now()); const s = hash('commit', tree + parents + message + at); commits[s] = { tree, parents, message, date: new Date(at).toISOString() }; return s; };
head = addCommit(addTree(scan()), [], 'First version');
// A test that edits the folder by hand is a commit by hand.
let deployed = head;
const sync = () => { if (deployed !== head) return; const t = addTree(scan()); if (t !== commits[head].tree) deployed = head = addCommit(t, [head], 'Edited by hand'); };
const deploy = sha => {
  const files = trees[commits[sha].tree], old = trees[commits[deployed].tree];
  for (const [p, s] of Object.entries(files)) if (old[p] !== s) { fs.mkdirSync(ROOT + p.replace(/[^/]+$/, ''), { recursive: true }); fs.writeFileSync(ROOT + p, blobs[s]); }
  for (const p of Object.keys(old)) if (!files[p]) fs.rmSync(ROOT + p);
  deployed = sha;
};
const start = run => {
  run.t0 = Date.now(); run.bad = failNext; failNext = false; run.end = null;
  setTimeout(() => { run.end = Date.now(); if (!run.bad) deploy(run.sha); }, SLOW);
};
const runView = r => ({ id: r.id, head_sha: r.sha, status: r.end ? 'completed' : 'in_progress', conclusion: r.end ? (r.bad ? 'failure' : 'success') : null, created_at: new Date(r.t0).toISOString(), updated_at: new Date(r.end || Date.now()).toISOString() });
const line = () => { const out = []; for (let s = head; s; s = commits[s].parents[0]) out.push(s); return out; };
http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c; body = body ? JSON.parse(body) : null;
  const url = new URL(req.url, 'http://x'), p = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+\//, ''), GET = req.method === 'GET', POST = req.method === 'POST', last = p.split('/').pop();
  const send = (s, d) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
  if (p === '/mock/fail') { failNext = true; return send(200, {}); }
  sync();
  const at = r => trees[commits[commits[r] ? r : head].tree];
  if (GET && p.startsWith('contents/')) {
    const f = decodeURIComponent(p.slice(9)), files = at(url.searchParams.get('ref'));
    if (files[f]) return send(200, { sha: files[f], content: blobs[files[f]].toString('base64') });
    const d = f && f.replace(/\/?$/, '/'), names = new Map(Object.keys(files).filter(x => x.startsWith(d)).map(x => { const [n, more] = x.slice(d.length).split('/'); return [n, more ? 'dir' : 'file']; }));
    return names.size ? send(200, [...names].map(([name, type]) => ({ name, type }))) : send(404, {});
  }
  if (GET && p.startsWith('git/ref/heads/')) return send(200, { object: { sha: head } });
  if (GET && p.startsWith('git/matching-refs/')) return send(200, tags.filter(t => t.ref.startsWith('refs/' + p.slice(18))));
  if (GET && p.startsWith('git/commits/')) return commits[last] ? send(200, { tree: { sha: commits[last].tree } }) : send(404, {});
  if (GET && p.startsWith('git/trees/')) return send(200, { tree: Object.entries(trees[last] || at(last)).map(([path, sha]) => ({ path, sha, type: 'blob', mode: '100644', size: blobs[sha].length })) });
  if (GET && p.startsWith('git/blobs/')) return blobs[last] ? send(200, { content: blobs[last].toString('base64') }) : send(404, {});
  if (GET && p === 'commits') { const n = +url.searchParams.get('per_page'), k = (+url.searchParams.get('page') - 1) * n; return send(200, line().slice(k, k + n).map(sha => ({ sha, commit: { message: commits[sha].message, author: { name: 'Test', date: commits[sha].date } } }))); }
  if (GET && p.startsWith('compare/')) { const s = p.slice(8).split('...')[0]; return commits[s] ? send(200, { status: s === head ? 'identical' : line().includes(s) ? 'ahead' : 'diverged' }) : send(404, {}); }
  if (GET && p === 'actions/runs') return send(200, { workflow_runs: runs.map(runView) });
  if (p.startsWith('actions/runs/')) {
    const r = runs.find(x => String(x.id) === p.split('/')[2]);
    if (POST) { start(r); return send(201, {}); }
    const part = (Date.now() - r.t0) / (SLOW || 1), step = (name, a, b) => ({ name, status: r.end || part >= b ? 'completed' : part >= a ? 'in_progress' : 'queued', conclusion: r.end || part >= b ? (r.bad && a > .5 ? 'failure' : 'success') : null });
    return send(200, { jobs: [{ steps: [step('Set up job', 0, .1), step('Run npm ci', .1, .3), step('Run npm run build', .3, .6), step('Run npx wrangler deploy', .6, 1)] }] });
  }
  if (POST && p === 'git/refs') { tags.push({ ref: body.ref, object: { sha: body.sha } }); return send(201, {}); }
  if (POST && p === 'git/blobs') return send(201, { sha: put(Buffer.from(body.content, 'base64')) });
  if (POST && p === 'git/trees') {
    const files = { ...trees[body.base_tree] };
    for (const e of body.tree) if (e.content == null && e.sha === null) delete files[e.path]; else files[e.path] = e.content != null ? put(Buffer.from(e.content)) : e.sha;
    const s = addTree(files); served.set(s, body.tree.map(e => e.path)); return send(201, { sha: s });
  }
  if (POST && p === 'git/commits') return send(201, { sha: addCommit(body.tree, body.parents, body.message) });
  if (req.method === 'PATCH' && p.startsWith('git/refs/heads/')) {
    const c = commits[body.sha];
    if (c.parents[0] !== head) return send(422, { message: 'not a fast forward' });
    fs.appendFileSync(process.env.MOCK_LOG || '/tmp/mock-github.log', 'COMMIT ' + c.message.split('\n')[0] + ' :: ' + served.get(c.tree).join(', ') + '\n');
    head = body.sha;
    if (SLOW) { const r = { id: 100 + runs.length, sha: head }; runs.unshift(r); start(r); } else deploy(head);
    return send(200, { object: { sha: head } });
  }
  send(404, { message: 'mock: unknown ' + p });
}).listen(PORT, '127.0.0.1', () => console.log('mock on ' + PORT));
