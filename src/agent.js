/**
 * The Agent panel's back end. Claude Code itself runs in the owner's browser (src/agent/); this only
 * hands it the site's files and turns what it changed into one commit.
 *
 *   GET  /api/agent             the text files it may see, with their shas, the media names and the rules
 *   GET  /api/agent/blob?sha=   one of those files
 *   POST /api/agent/save        {files: [{path, sha?, content | base64}], message}
 *
 * Paths are the repository's. Only AGENT_OWNER may use it, not every editor: it can change code.
 */
import { agentMayChange, checkFile, decodeBase64Utf8, isEditable, isUpload, repoPath } from './lib.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const TEXT = /\.(html?|css|m?js|json|svg|txt|md|xml|webmanifest|csv|vtt)$/i;
const RULES = '.github/agent.md';                          // the site's own instructions for the agent

export const isOwner = (env, email) => !!env.AGENT_OWNER && !!email && email.toLowerCase() === String(env.AGENT_OWNER).trim().toLowerCase();

export async function agent({ env, cfg, gh, commit }, method, action, q, email) {
  if (!isOwner(env, email)) throw fail(403, 'Only the owner of this site can use the agent');
  if (method === 'GET' && !action) return files(env, gh);
  if (method === 'GET' && action === 'blob') return blob(gh, q.sha);
  if (method === 'POST' && action === 'save') return save(env, cfg, commit, q, email);
  throw fail(404, 'Unknown API route');
}

const blob = async (gh, sha) => {
  if (!/^[0-9a-f]{40}$/.test(String(sha))) throw fail(400, 'Unknown file');
  const text = decodeBase64Utf8((await gh(`git/blobs/${sha}`)).content);
  // the name is the content's hash, so the browser may keep it for good
  return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=31536000, immutable' } });
};

async function files(env, gh) {
  const tree = (await gh(`git/trees/${env.GITHUB_BRANCH}?recursive=1`)).tree.filter(t => t.type === 'blob');
  const may = tree.filter(t => agentMayChange(t.path, env.SITE_DIR));
  const text = may.filter(t => TEXT.test(t.path) && t.size < 1e6);
  const readme = tree.find(t => t.path === 'README.md'), rules = tree.find(t => t.path === RULES);
  return {
    dir: repoPath(env.SITE_DIR, ''),
    files: [...new Set([...text, readme])].filter(Boolean).map(t => ({ path: t.path, sha: t.sha })),
    media: may.filter(t => !text.includes(t)).map(t => t.path),
    rules: rules?.sha || ''
  };
}

async function save(env, cfg, commit, q, email) {
  const list = q.files, dir = repoPath(env.SITE_DIR, '');
  if (!Array.isArray(list) || !list.length) throw fail(400, 'Nothing to save');
  if (list.length > 200) throw fail(400, 'Too many files for one save');
  for (const f of list) {
    const path = String(f?.path || ''), own = path.startsWith(dir) ? path.slice(dir.length) : '';
    const bad = !agentMayChange(path, env.SITE_DIR) ? `The agent may not change ${path}`
      : own && (isUpload(own, cfg) && f.base64 || isEditable(own, cfg)) ? checkFile({ ...f, path: own }, cfg)
      : typeof f.content !== 'string' || !TEXT.test(path) ? `${path}: not a text file`
      : f.content.length > 2e6 ? `${path}: over 2 MB`
      : /\.html$/.test(path) && !/^<!doctype html>[\s\S]*<\/html>\s*$/i.test(f.content) ? `${path}: not a full HTML page`
      : /\.json$/.test(path) && !isJson(f.content) ? `${path}: not valid JSON` : '';
    if (bad) throw fail(400, bad);
  }
  return commit(list, q.message, email);
}
const isJson = s => { try { JSON.parse(s); return true; } catch { return false; } };
