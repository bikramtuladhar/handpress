/**
 * What happened to a save, and the way back.
 *
 *   GET  /api/publish?commit=          how far the deploy of that commit is (GitHub Actions; "unknown" without it)
 *   POST /api/publish {run}            try a failed deploy again
 *   GET  /api/history?page=            the saves, newest first, with the names given to them
 *   GET  /api/history/version?sha=     what going back to that save would change
 *   GET  /api/history/file?sha=&path=  one of the site's text files as it was then
 *   POST /api/history/checkpoint {name}        name the site as it is saved now (a git tag, checkpoint/…)
 *   POST /api/history/restore {sha, head, title}   put the site's content back, as a new commit
 *
 * Nothing is ever rewritten: going back is one more save, so it can be undone the same way. Only what
 * the editor and the agent may change goes back; code, config and the editor itself stay as they are.
 */
import { agentMayChange, decodeBase64Utf8, repoPath } from './lib.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const SHA = /^[0-9a-f]{40}$/, TEXT = /\.(html?|css|m?js|json|svg|txt|xml)$/i, TAGS = 'checkpoint/';

export async function publishing({ env, gh }, method, q) {
  if (method === 'POST') {
    if (!/^\d{1,20}$/.test(String(q.run))) throw fail(400, 'Unknown deploy');
    await gh(`actions/runs/${q.run}/rerun-failed-jobs`, { method: 'POST' });
    return { ok: true };
  }
  if (q.commit && !SHA.test(q.commit)) throw fail(400, 'Unknown save');
  let runs;
  try { runs = (await gh(`actions/runs?branch=${encodeURIComponent(env.GITHUB_BRANCH)}&event=push&per_page=20`)).workflow_runs || []; }
  catch (e) { if (/^GitHub 40[134]/.test(e.message)) return { state: 'unknown' }; throw e; }   // the token may not see Actions
  let run = q.commit ? runs.find(r => r.head_sha === q.commit) : runs[0];
  // Two quick saves: GitHub drops the waiting deploy of the first, and the second one publishes both.
  if (run?.conclusion === 'cancelled') run = runs.slice(0, runs.indexOf(run)).reverse().find(r => r.conclusion !== 'cancelled') || run;
  const took = runs.filter(r => r.conclusion === 'success').slice(0, 5).map(r => (Date.parse(r.updated_at) - Date.parse(r.created_at)) / 1000).sort((a, b) => a - b);
  const usual = Math.round(took[took.length >> 1] || 0);
  if (!run) return { state: runs.length ? 'queued' : 'unknown', usual, steps: [] };
  const jobs = (await gh(`actions/runs/${run.id}/jobs`)).jobs || [];
  return {
    state: run.status !== 'completed' ? (run.status === 'in_progress' ? 'running' : 'queued') : run.conclusion === 'success' ? 'done' : 'failed',
    run: run.id, commit: run.head_sha, started: run.created_at, usual,
    steps: jobs.flatMap(j => j.steps || []).filter(s => !/^(Post |Set up job|Complete job)/.test(s.name))
      .map(s => ({ name: s.name, state: s.status !== 'completed' ? (s.status === 'in_progress' ? 'running' : 'waiting') : s.conclusion === 'success' ? 'done' : s.conclusion === 'skipped' ? 'skipped' : 'failed' }))
  };
}

export async function history({ env, gh, land }, method, action, q, email) {
  const branch = env.GITHUB_BRANCH, dir = repoPath(env.SITE_DIR, '');
  const mine = p => agentMayChange(p, env.SITE_DIR);
  const tip = async () => (await gh(`git/ref/heads/${branch}`)).object.sha;
  const tree = async commit => {
    const t = await gh(`git/trees/${(await gh(`git/commits/${commit}`)).tree.sha}?recursive=1`);
    if (t.truncated) throw fail(500, 'This repository is too big to compare in the editor');
    return new Map(t.tree.filter(f => f.type === 'blob' && mine(f.path)).map(f => [f.path, f]));
  };
  // A commit id alone proves nothing: GitHub also answers for commits of forks and other branches.
  const known = async sha => {
    if (!SHA.test(String(sha))) throw fail(400, 'Unknown version');
    const c = await gh(`compare/${sha}...${branch}?per_page=1`).catch(() => null);
    if (!c || !['ahead', 'identical'].includes(c.status)) throw fail(404, 'That version is not part of this site’s history');
    return sha;
  };
  const between = (now, then) => [
    ...[...then].filter(([p, f]) => now.get(p)?.sha !== f.sha).map(([p, f]) => ({ path: p, sha: f.sha, mode: f.mode, what: now.has(p) ? 'changed' : 'back' })),
    ...[...now.keys()].filter(p => !then.has(p)).map(p => ({ path: p, sha: null, mode: now.get(p).mode, what: 'removed' }))
  ];

  if (method === 'GET' && !action) {
    const page = Math.min(50, Math.max(1, +q.page || 1));
    const [list, refs, head] = await Promise.all([
      gh(`commits?sha=${encodeURIComponent(branch)}&per_page=40&page=${page}`),
      gh(`git/matching-refs/tags/${TAGS}`).catch(() => []), tip()]);
    const names = {};
    for (const r of refs) (names[r.object.sha] ||= []).push(decodeURIComponent(r.ref.slice(`refs/tags/${TAGS}`.length)).replace(/^\d+-/, '').replace(/-/g, ' '));
    return {
      head, more: list.length === 40,
      items: list.map(c => ({ sha: c.sha, when: c.commit.author.date, by: (/^Saved from the site editor by (\S+)/m.exec(c.commit.message) || [])[1] || c.commit.author.name, title: c.commit.message.split('\n')[0], names: names[c.sha] || [] }))
        .filter(c => !/\[skip ci\]/.test(c.title) || c.names.length)      // what the build commits by itself
    };
  }
  if (method === 'GET' && action === 'version') {
    const head = await tip(), [now, then] = await Promise.all([tree(head), known(q.sha).then(tree)]);
    return { head, dir, files: between(now, then).map(({ path, what }) => ({ path, what, text: TEXT.test(path) })) };
  }
  if (method === 'GET' && action === 'file') {
    const path = String(q.path || '');
    if (!mine(path) || !TEXT.test(path)) throw fail(400, 'Not one of the site’s text files');
    const f = await gh(`contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${await known(q.sha)}`);
    return { path, content: decodeBase64Utf8(f.content) };
  }
  if (method === 'POST' && action === 'checkpoint') {
    const name = String(q.name || '').normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    if (!name) throw fail(400, 'Give the checkpoint a name');
    const sha = await tip();
    // the time in front keeps two checkpoints with one name apart
    await gh('git/refs', { method: 'POST', body: JSON.stringify({ ref: `refs/tags/${TAGS}${Date.now()}-${name}`, sha }) });
    return { sha, name: name.replace(/-/g, ' ') };
  }
  if (method === 'POST' && action === 'restore') {
    const head = await tip();
    if (q.head !== head) throw fail(409, 'Someone saved in the meantime. Open Checkpoints again, then restore.');
    const [now, then] = await Promise.all([tree(head), known(q.sha).then(tree)]), diff = between(now, then);
    if (!diff.length) throw fail(400, 'The site already looks like that version');
    if (![...then.keys()].some(p => p.startsWith(dir) && /\.html$/.test(p))) throw fail(400, 'That version is from before the site had pages');
    const entries = diff.map(f => ({ path: f.path, mode: f.mode || '100644', type: 'blob', sha: f.sha }));
    return { ...await land(head, entries, `Restore: ${String(q.title || q.sha.slice(0, 7)).replace(/\s+/g, ' ').slice(0, 150)}`, email), files: diff.map(({ path, what }) => ({ path, what })) };
  }
  throw fail(404, 'Unknown API route');
}
