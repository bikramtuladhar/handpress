/**
 * A stand-in for the GitHub API, for tests only: the "repository" is a directory on disk,
 * and a commit writes the files into it. Run it with SITE_ROOT pointing at the example site,
 * and point the Worker at it with GITHUB_API=http://127.0.0.1:8798 in .dev.vars.
 */
import http from 'node:http'; import fs from 'node:fs'; import crypto from 'node:crypto';
const ROOT = process.env.SITE_ROOT;
const sha = buf => crypto.createHash('sha1').update(buf).digest('hex');
const blobs = {}; const trees = {}; const commits = { c0: { tree: 't0' } }; let head = 'c0';
let run = null; const drafts = new Set();
const log = l => fs.appendFileSync(process.env.MOCK_LOG || '/tmp/mock-github.log', l + '\n');
const files = () => { const out = {}; const walk = d => fs.readdirSync(ROOT + d, { withFileTypes: true }).filter(e => e.name !== 'node_modules' && e.name[0] !== '.').forEach(e => { const p = d + e.name; e.isDirectory() ? walk(p + '/') : out[p] = sha(fs.readFileSync(ROOT + p)); }); walk(''); return out; };
http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c; body = body ? JSON.parse(body) : null;
  const p = new URL(req.url, 'http://x').pathname.replace(/^\/repos\/[^/]+\/[^/]+\//, '');
  const send = (s, d) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
  if (req.method === 'GET' && p.startsWith('contents/')) {
    const f = decodeURIComponent(p.slice(9)); if (!fs.existsSync(ROOT + f)) return send(404, {});
    if (fs.statSync(ROOT + f).isDirectory()) return send(200, fs.readdirSync(ROOT + f, { withFileTypes: true }).map(e => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' })));
    const buf = fs.readFileSync(ROOT + f); return send(200, { sha: sha(buf), content: buf.toString('base64') });
  }
  if (req.method === 'GET' && p.startsWith('git/ref/heads/agent/')) return send(200, { object: { sha: 'd' + run.run } });
  if (req.method === 'GET' && p.startsWith('git/ref/heads/')) return send(200, { object: { sha: head } });
  if (req.method === 'GET' && p.startsWith('git/commits/')) return send(200, commits[p.split('/')[2]]);
  if (req.method === 'GET' && p.startsWith('git/trees/')) return send(200, { tree: Object.entries(files()).map(([path, s]) => ({ path, sha: s })) });
  if (req.method === 'POST' && p === 'git/blobs') { const s = 'b' + Object.keys(blobs).length; blobs[s] = Buffer.from(body.content, 'base64'); return send(201, { sha: s }); }
  if (req.method === 'POST' && p === 'git/trees') { const s = 't' + (Object.keys(trees).length + 1); trees[s] = body.tree; return send(201, { sha: s }); }
  if (req.method === 'POST' && p === 'git/commits') { const s = 'c' + Object.keys(commits).length; commits[s] = { tree: body.tree, parents: body.parents, message: body.message }; return send(201, { sha: s }); }
  if (req.method === 'PATCH' && p.startsWith('git/refs/heads/')) {
    const c = commits[body.sha];
    for (const e of trees[c.tree]) { fs.mkdirSync(ROOT + e.path.replace(/[^/]+$/, ''), { recursive: true }); fs.writeFileSync(ROOT + e.path, e.content != null ? e.content : blobs[e.sha]); }
    fs.appendFileSync(process.env.MOCK_LOG || '/tmp/mock-github.log', 'COMMIT ' + c.message.split('\n')[0] + ' :: ' + trees[c.tree].map(e => e.path).join(', ') + '\n');
    head = body.sha; return send(200, { object: { sha: head } });
  }
  // the agent's job: each status question moves the pretend run one step on
  const url = new URL(req.url, 'http://x');
  if (p.endsWith('agent.yml/dispatches')) { run = { ...body.inputs, n: 0 }; drafts.add(run.id); log('DISPATCH ' + JSON.stringify(body)); res.writeHead(204); return res.end(); }
  if (p.endsWith('agent.yml/runs')) return send(200, { workflow_runs: run && ++run.n > 1 ? [{ id: 7, display_title: `Agent ${run.id} ${run.run}`, html_url: 'https://github.com/x/y/actions/runs/7', status: run.n > 3 ? 'completed' : 'in_progress', conclusion: run.n > 3 ? (/FAIL/.test(run.prompt) ? 'failure' : 'success') : null }] : [] });
  if (p.endsWith('/jobs')) return send(200, { jobs: [{ steps: [{ name: 'Claude is editing', status: run.n > 3 ? 'completed' : 'in_progress', conclusion: 'failure' }] }] });
  if (p.startsWith('compare/')) return send(200, { behind_by: 0, files: [{ filename: 'public/live.html', status: 'modified', additions: 12, deletions: 3 }, { filename: 'public/tour.html', status: 'added', additions: 80, deletions: 0 }, { filename: 'public/search.json', status: 'modified', additions: 1, deletions: 1 }],
    commits: [{ sha: 'd' + run.run, commit: { message: `Agent: ${run.prompt.split('\n')[0]}\n\nAdded the tour page and linked it.\n\nPreview: https://a-${run.id}-site.example.workers.dev\n` } }] });
  if (p === 'git/matching-refs/heads/agent/') return send(200, [...drafts].map(id => ({ ref: 'refs/heads/agent/' + id })));
  if (p === 'merges') { log('MERGE ' + JSON.stringify(body)); return send(201, { sha: 'm1' }); }
  if (req.method === 'DELETE' && p.startsWith('git/refs/heads/agent/')) { drafts.delete(p.split('/').pop()); log('DELETE ' + p); res.writeHead(204); return res.end(); }
  if (p.endsWith('/cancel')) { log('CANCEL'); return send(202, {}); }
  send(404, { message: 'mock: unknown ' + p });
}).listen(8798, () => console.log('mock on 8798'));
