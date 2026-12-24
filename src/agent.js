/**
 * The Agent panel's back end: a coding agent edits the repository in a GitHub Actions job
 * (docs/agent.yml), and the site's owner previews, then publishes or discards the result.
 *
 *   GET  /api/agent                     drafts waiting: [{ id }]
 *   GET  /api/agent?id=&run=            how one is going, and what it changed
 *   POST /api/agent          {prompt, id?}   start one, or continue draft `id`
 *   POST /api/agent/publish  {id, sha}       merge exactly the commit that was previewed
 *   POST /api/agent/discard  {id, run?}      stop it and delete its branch
 *
 * Only AGENT_OWNER may use it, not every editor: the job runs on the owner's own subscription.
 * The subscription's token is a GitHub Actions secret. It never passes through here.
 */
const fail = (status, message) => Object.assign(new Error(message), { status });
const WORKFLOW = 'actions/workflows/agent.yml';
const branch = id => `agent/${id}`;
const ID = /^[a-z0-9]{10}$/;
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), n => 'abcdefghijklmnopqrstuvwxyz234567'[n % 32]).join('');
const checkId = id => { if (!ID.test(String(id || ''))) throw fail(400, 'Unknown draft'); return id; };

export const isOwner = (env, email) => !!env.AGENT_OWNER && !!email && email.toLowerCase() === String(env.AGENT_OWNER).trim().toLowerCase();

export async function agent(env, gh, method, action, q, email) {
  if (!isOwner(env, email)) throw fail(403, 'Only the owner of this site can use the agent');
  if (method === 'GET') return q.id ? status(env, gh, checkId(q.id), q.run) : { drafts: await drafts(gh) };
  if (!action) return start(env, gh, q);
  if (action === 'publish') return publish(env, gh, q);
  if (action === 'discard') return discard(gh, q);
  throw fail(404, 'Unknown API route');
}

const drafts = async gh => (await gh('git/matching-refs/heads/agent/')).map(r => r.ref.replace('refs/heads/agent/', '')).filter(id => ID.test(id)).map(id => ({ id }));

async function start(env, gh, q) {
  const prompt = String(q.prompt || '').trim();
  if (!prompt) throw fail(400, 'Say what to change');
  if (prompt.length > 8000) throw fail(413, 'That request is too long. Keep it under 8,000 characters.');
  const id = q.id ? checkId(q.id) : newId(), run = newId();
  await gh(`${WORKFLOW}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: env.GITHUB_BRANCH, inputs: { id, run, prompt } }) }).catch(e => {
    throw e.status === 404 ? fail(404, 'The agent is not set up: .github/workflows/agent.yml is missing, or GITHUB_TOKEN lacks “Actions: read and write”.')
      : /^GitHub 403/.test(e.message) ? fail(403, 'GITHUB_TOKEN needs “Actions: read and write” to start the agent.') : e;
  });
  return { id, run };
}

const findRun = async (gh, id, run) => (await gh(`${WORKFLOW}/runs?event=workflow_dispatch&per_page=50`)).workflow_runs.find(r => r.display_title === `Agent ${id} ${run}`);

async function status(env, gh, id, run) {
  if (run) {
    checkId(run);
    const r = await findRun(gh, id, run);
    if (!r) return { state: 'queued' };                   // GitHub takes a few seconds to list a new run
    if (r.status !== 'completed' || r.conclusion !== 'success') {
      const jobs = (await gh(`actions/runs/${r.id}/jobs`)).jobs || [];
      const steps = jobs.flatMap(j => j.steps || []);
      if (r.status !== 'completed') return { state: 'working', step: steps.find(s => s.status === 'in_progress')?.name || '', log: r.html_url };
      if (r.conclusion === 'cancelled') return { state: 'cancelled', log: r.html_url };
      return { state: 'failed', step: steps.find(s => s.conclusion === 'failure')?.name || '', log: r.html_url };
    }
  }
  const c = await gh(`compare/${env.GITHUB_BRANCH}...${branch(id)}`).catch(e => { throw e.status === 404 ? fail(404, 'This draft no longer exists') : e; });
  const last = c.commits[c.commits.length - 1];
  if (!last) return { state: 'ready', id, sha: '', summary: 'Nothing changed.', files: [] };
  const [title, ...rest] = last.commit.message.split('\n');
  const body = rest.join('\n').trim();
  return {
    state: 'ready', id, sha: last.sha, title: title.replace(/^Agent: /, ''),
    summary: body.replace(/\n*^Preview: \S+$/m, '').trim(),
    preview: /^Preview: (https:\/\/[a-z0-9.-]+\.workers\.dev)\/?$/m.exec(body)?.[1] || '',
    files: (c.files || []).map(f => ({ path: f.filename, status: f.status, added: f.additions, removed: f.deletions })),
    behind: c.behind_by > 0
  };
}

async function publish(env, gh, q) {
  const id = checkId(q.id);
  const tip = (await gh(`git/ref/heads/${branch(id)}`)).object.sha;
  if (!q.sha || tip !== q.sha) throw fail(409, 'This draft changed since you previewed it. Look at it again first.');
  const c = await gh(`compare/${env.GITHUB_BRANCH}...${tip}`);
  if (!(c.files || []).length) throw fail(400, 'There is nothing to publish');
  // The job already refuses other files; checked again here because this is what puts them live.
  const other = c.files.flatMap(f => [f.filename, f.previous_filename]).filter(p => p && !agentMayChange(p, env.SITE_DIR));
  if (other.length) throw fail(400, `The agent may not change ${other.slice(0, 3).join(', ')}`);
  const m = await gh('merges', { method: 'POST', body: JSON.stringify({ base: env.GITHUB_BRANCH, head: tip, commit_message: `Publish: ${c.commits.at(-1).commit.message.split('\n')[0].replace(/^Agent: /, '')}` }) })
    .catch(e => { throw /^GitHub 409/.test(e.message) ? fail(409, 'The site was edited in the same places meanwhile. Discard this draft and ask again.') : e; });
  await gh(`git/refs/heads/${branch(id)}`, { method: 'DELETE' }).catch(() => {});
  return { commit: m?.sha || tip };
}

async function discard(gh, q) {
  const id = checkId(q.id);
  if (q.run) {
    const r = await findRun(gh, id, checkId(q.run));
    if (r && r.status !== 'completed') await gh(`actions/runs/${r.id}/cancel`, { method: 'POST' }).catch(() => {});
  }
  await gh(`git/refs/heads/${branch(id)}`, { method: 'DELETE' }).catch(e => { if (!/^GitHub (404|422)/.test(e.message)) throw e; });
  return { ok: true };
}

/** Site content only: never workflows, server code or config, nor the editor and its sign-in page. */
export function agentMayChange(path, siteDir) {
  const dir = String(siteDir || '').replace(/^\.?\/+|\/+$/g, '');
  if (path.split('/').some(s => s === '..' || s === '' || s === '.git')) return false;
  if (/^i18n\/[\w.-]+\.json$/.test(path)) return true;
  if (dir ? !path.startsWith(dir + '/') : /^(\.|src\/|worker\/|scripts\/|node_modules\/|package|wrangler)/.test(path)) return false;
  return !['admin.html', 'editor.js', 'editor-hooks.js', '_headers', '_redirects', '_worker.js'].includes(dir ? path.slice(dir.length + 1) : path);
}
