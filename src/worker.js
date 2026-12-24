/**
 * Edit-in-place for static sites: the Cloudflare Worker half.
 *
 * Serves the site's files, and adds:
 *   GET  /api/config        what the editor may touch (public: no secrets)
 *   POST /api/login         a Google ID token in, a session cookie out
 *   POST /api/logout
 *   GET  /api/me
 *   GET  /api/file?path=    a file as GitHub currently has it, with its blob sha
 *   GET  /api/pages         the pages in the repository (with newPages on)
 *   GET  /api/ai?provider=  models of an AI provider; POST /api/ai asks one (see ai.js)
 *   /api/agent              files for the owner's coding agent, and its save (see agent.js)
 *   /api/publish, /api/history   how a deploy is going, earlier versions, going back (see history.js)
 *   GET  /api/draft?page=   shows a page that is still a draft in this browser (see draft.js)
 *   POST /api/save          writes every changed file as ONE commit
 *
 * The files in the repository are the content. A save is a commit; the history is the undo.
 */
import { signSession, readSession, isAdmin, site, isEditable, isPage, checkFile, decodeBase64Utf8, repoPath } from './lib.js';
import { aiInfo, aiModels, aiAsk } from './ai.js';
import { agent, isOwner } from './agent.js';
import { history, publishing } from './history.js';
import { draftPage } from './draft.js';

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const fail = (status, message) => Object.assign(new Error(message), { status });

const WEEK = 7 * 86400;
const cookies = (session, maxAge) => [
  `sess=${session}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`,
  // Readable by the page, so the site knows to load the editor. Real auth is the HttpOnly cookie.
  `ed=1; Path=/; Max-Age=${maxAge}; Secure; SameSite=Strict`
];
const withCookies = (res, list) => { list.forEach(c => res.headers.append('set-cookie', c)); return res; };
const config = env => (typeof env.EDITOR === 'string' ? JSON.parse(env.EDITOR) : env.EDITOR) || {};
const inRepo = (env, p) => repoPath(env.SITE_DIR, p);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      return await api(req, env, url);
    } catch (e) {
      return json({ error: e.message }, e.status || 500);
    }
  }
};

async function api(req, env, url) {
  const route = `${req.method} ${url.pathname}`;
  const cfg = config(env);
  // CSRF: the cookie is SameSite=Strict, and writes must be JSON, which a cross-site form cannot send.
  if (req.method === 'POST' && !String(req.headers.get('content-type')).startsWith('application/json')) throw fail(415, 'JSON only');

  if (route === 'GET /api/config') return json({ ...site(cfg), clientId: env.GOOGLE_CLIENT_ID || '', ai: aiInfo(env), history: true, drafts: true });
  if (route === 'GET /api/draft') return draftPage();

  if (route === 'POST /api/login') {
    const { credential } = await req.json();
    // Google's tokeninfo endpoint verifies the ID token for us, which is plenty at admin-login
    // volume. Swap in local JWKS verification (jose) if you expect many logins.
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential || ''));
    const t = r.ok ? await r.json() : {};
    const valid = t.aud === env.GOOGLE_CLIENT_ID && String(t.email_verified) === 'true' &&
      ['accounts.google.com', 'https://accounts.google.com'].includes(t.iss);
    if (!valid) throw fail(401, 'Google sign-in could not be verified');
    if (!isAdmin(t.email, env.ADMIN_EMAILS)) throw fail(403, `${t.email} is not an editor of this site`);
    return withCookies(json({ email: t.email }), cookies(await signSession(t.email, env.SESSION_SECRET), WEEK));
  }

  if (route === 'POST /api/logout') return withCookies(json({ ok: true }), cookies('', 0));

  const email = await readSession(/(?:^|;\s*)sess=([^;]+)/.exec(req.headers.get('cookie') || '')?.[1], env.SESSION_SECRET);
  if (!email || !isAdmin(email, env.ADMIN_EMAILS)) throw fail(401, 'Please sign in again');

  if (route === 'GET /api/me') return json({ email, agent: isOwner(env, email) });

  if (route === 'GET /api/file') {
    const path = url.searchParams.get('path') || '';
    if (!isEditable(path, cfg)) throw fail(400, 'Not an editable file');
    const f = await gh(env, `contents/${inRepo(env, path)}?ref=${env.GITHUB_BRANCH}`).catch(e => {
      throw e.status === 404 ? fail(404, `${inRepo(env, path)} is not in ${env.GITHUB_REPO}. If the site is in a folder, set SITE_DIR.`) : e;
    });
    return json({ path, sha: f.sha, content: decodeBase64Utf8(f.content) });
  }

  if (route === 'GET /api/pages') {                       // the site's top-level pages, with those made in the editor
    const dir = await gh(env, `contents/${inRepo(env, '').replace(/\/$/, '')}?ref=${env.GITHUB_BRANCH}`);
    return json({ pages: dir.filter(f => f.type === 'file' && isPage(f.name, cfg)).map(f => f.name) });
  }

  const aiKey = req.headers.get('x-ai-key') || '';
  if (route === 'GET /api/ai') return json({ models: await aiModels(env, url.searchParams.get('provider'), aiKey) });
  if (route === 'POST /api/ai') return json({ text: await aiAsk(env, await req.json(), aiKey) });

  const ag = /^\/api\/agent(?:\/([a-z]+))?$/.exec(url.pathname);
  if (ag && (req.method === 'GET' || req.method === 'POST')) {
    const q = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await req.json();
    const out = await agent({ env, cfg, gh: (path, init) => gh(env, path, init), commit: (files, message, by) => commit(env, files, message, by) }, req.method, ag[1], q, email);
    return out instanceof Response ? out : json(out);
  }

  const hist = /^\/api\/(publish|history)(?:\/([a-z]+))?$/.exec(url.pathname);
  if (hist && (req.method === 'GET' || req.method === 'POST')) {
    const q = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await req.json();
    const ctx = { env, gh: (path, init) => gh(env, path, init), land: (head, entries, message, by) => land(env, head, entries, message, by) };
    return json(hist[1] === 'publish' ? await publishing(ctx, req.method, q) : await history(ctx, req.method, hist[2], q, email));
  }

  if (route === 'POST /api/save') {
    const { files, message } = await req.json();
    if (!Array.isArray(files) || !files.length || files.length > 60) throw fail(400, 'Nothing to save');
    const bad = files.map(f => checkFile(f, cfg)).find(Boolean);
    if (bad) throw fail(400, bad);
    return json(await commit(env, files, message, email, p => inRepo(env, p)));
  }

  throw fail(404, 'Unknown API route');
}

async function gh(env, path, init = {}) {
  const r = await fetch(`${env.GITHUB_API || 'https://api.github.com'}/repos/${env.GITHUB_REPO}/${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'static-site-editor',
      ...(init.body ? { 'content-type': 'application/json' } : {})
    }
  });
  if (!r.ok) throw fail(r.status === 404 ? 404 : 502, `GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const text = await r.text();                            // some calls answer with no body
  return text ? JSON.parse(text) : null;
}

// One commit for the whole save. Each text file carries the blob sha it was loaded at; if GitHub
// has a different version now, someone saved in between and the whole save is refused.
async function commit(env, files, message, email, at = p => p) {
  const branch = env.GITHUB_BRANCH;
  const head = (await gh(env, `git/ref/heads/${branch}`)).object.sha;
  const baseTree = (await gh(env, `git/commits/${head}`)).tree.sha;
  const current = new Map((await gh(env, `git/trees/${baseTree}?recursive=1`)).tree.map(t => [t.path, t.sha]));
  const stale = files.filter(f => f.sha && current.get(at(f.path)) !== f.sha).map(f => f.path);
  if (stale.length) throw fail(409, `Changed since you opened it: ${stale.join(', ')}. Reload the page and redo your edit.`);
  // A text file sent without a sha is a new file: it must not overwrite one that exists.
  const taken = files.filter(f => f.content != null && !f.sha && current.has(at(f.path))).map(f => f.path);
  if (taken.length) throw fail(409, `Already exists: ${taken.join(', ')}. Pick another name.`);

  const tree = [];
  for (const f of files) {
    const entry = { path: at(f.path), mode: '100644', type: 'blob' };
    if (f.base64) entry.sha = (await gh(env, 'git/blobs', { method: 'POST', body: JSON.stringify({ content: f.base64, encoding: 'base64' }) })).sha;
    else entry.content = f.content;
    tree.push(entry);
  }
  return land(env, head, tree, message || `Edit ${files.map(f => f.path).join(', ')}`, email);
}

// Puts changed files on the branch as one commit on top of `head`.
async function land(env, head, tree, message, email) {
  const branch = env.GITHUB_BRANCH, baseTree = (await gh(env, `git/commits/${head}`)).tree.sha;
  const newTree = (await gh(env, 'git/trees', { method: 'POST', body: JSON.stringify({ base_tree: baseTree, tree }) })).sha;
  const summary = String(message).slice(0, 200);
  const c = await gh(env, 'git/commits', {
    method: 'POST',
    body: JSON.stringify({ message: `${summary}\n\nSaved from the site editor by ${email}`, tree: newTree, parents: [head] })
  });
  // Not forced: if the branch moved since we read it, GitHub rejects this and nothing is lost.
  await gh(env, `git/refs/heads/${branch}`, { method: 'PATCH', body: JSON.stringify({ sha: c.sha, force: false }) })
    .catch(e => { throw /^GitHub 422/.test(e.message) ? fail(409, 'Someone saved at the same moment. Try Save again.') : e; });
  return { commit: c.sha };
}
