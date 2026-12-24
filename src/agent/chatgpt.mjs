/**
 * "Continue with ChatGPT": OpenAI's own sign-in for open-source apps on the owner's computer, so that Codex can use
 * their ChatGPT plan (https://developers.openai.com/siwc/token-sharing-open-source).
 *
 * The browser goes to OpenAI and comes back to this helper. What OpenAI gives is kept in one file on this computer,
 * readable by its owner only, and is sent to OpenAI alone. The panel gets the one-hour access token for Codex when a
 * request starts, never the refresh token. Each browser has a key of its own, made when signing in, and gets nothing
 * without it: another account on this computer can reach the helper's address, but has no such key.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP = 'Handpress', NEW = 'dynamic_agent_client', RESOURCE = 'https://api.openai.com/v1', PLAN = 'chatgpt.tokens.use.direct';
const SCOPE = 'openid profile email offline_access resource.invoke ' + PLAN;
const TEN = 600000, random = () => crypto.randomBytes(32).toString('base64url'), sha = s => crypto.createHash('sha256').update(s).digest();
const problem = (message, code = '') => Object.assign(new Error(message), { code });
// The refresh token is of no use any more: only signing in again helps.
const DEAD = /^(invalid_grant|invalid_refresh_token|token_expired|refresh_token_(expired|invalidated|reused))$/;

/** test: { auth, api } stand in for OpenAI's two addresses. */
export function chatgpt({ port, file = path.join(os.homedir(), '.handpress/chatgpt.json'), test = null, log = () => {} }) {
  const issuer = test?.auth || 'https://auth.openai.com', api = test?.api ? test.api + '/v1' : RESOURCE, back = `http://127.0.0.1:${port}/auth/callback`;
  const tries = new Map(); let renewing = null;
  // { host, accounts: [{ sub, email, client }], now: { sub, client, email, access, refresh, until, plan, keys } }
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw problem('The file with your ChatGPT sign-in cannot be read: ' + file); } };
  const write = data => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.new`;
    fs.rmSync(tmp, { force: true }); fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file);
  };
  const post = async (url, form) => {
    let r; try { r = await fetch(url, { method: 'POST', body: new URLSearchParams(form), headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(20000) }); } catch { throw problem('OpenAI could not be reached. Check your connection and try again.', 'offline'); }
    const text = await r.text(); let j = {}; try { j = JSON.parse(text) || {}; } catch { /* not JSON */ }
    if (r.ok) return j;
    const code = String(j.error?.code || j.error || '').replace(/[^\w.-]/g, '').slice(0, 60);
    // OpenAI's reason, for the owner's own Terminal. Nothing that was sent is in it, and long words are left out in case one is a secret.
    const why = String(j.error_description || j.error?.message || '').replace(/[^\x20-\x7e]/g, ' ').replace(/\S{25,}/g, '…').slice(0, 300);
    log(`ChatGPT: OpenAI answered ${r.status} ${code}${why ? ': ' + why : ''}`);
    throw problem(r.status >= 500 ? 'OpenAI is not available right now. Try again in a minute.' : `OpenAI refused the sign-in${code ? ` (${code})` : ''}.`, code || String(r.status));
  };
  const known = key => { const now = read().now, h = sha(String(key || '')); return now?.keys?.some(k => { const b = Buffer.from(k, 'base64url'); return b.length === h.length && crypto.timingSafeEqual(b, h); }) ? now : null; };

  // OpenAI signs who the owner is; nothing is taken from it before that is checked.
  async function identity(token, client, nonce) {
    const [head, body, sig, more] = String(token || '').split('.'), part = p => { try { return JSON.parse(Buffer.from(p, 'base64url')) || {}; } catch { return {}; } };
    const h = part(head), c = part(body), no = why => problem('OpenAI’s answer could not be checked, so you are not signed in: ' + why);
    if (h.alg !== 'RS256' || !sig || more !== undefined) throw no('unknown signature.');
    const jwks = await fetch(issuer + '/.well-known/jwks.json', { redirect: 'error', signal: AbortSignal.timeout(20000) }).then(r => r.json()).catch(() => { throw no('its keys could not be downloaded.'); });
    const jwk = jwks.keys?.find(k => k.kid === h.kid && k.kty === 'RSA');
    if (!jwk || !crypto.verify('RSA-SHA256', Buffer.from(`${head}.${body}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'))) throw no('wrong signature.');
    const s = Date.now() / 1000, aud = [c.aud].flat();
    if (c.iss !== issuer || !aud.includes(client) || (aud.length > 1 && c.azp !== client)) throw no('it is for another app.');
    if (!(c.exp > s - 60) || c.iat > s + 300) throw no('it is out of date. Check this computer’s clock.');
    if (c.nonce !== nonce || typeof c.sub !== 'string' || !c.sub) throw no('it belongs to another sign-in.');
    return { sub: c.sub, email: typeof c.email === 'string' ? c.email.slice(0, 200) : '' };
  }

  /** The address to open. key is the browser's own; other: sign in with another account than last time. */
  function start(key, other) {
    if (!/^[\w-]{40,60}$/.test(key || '')) throw problem('Reload the page and try again.');
    for (const [s, t] of tries) if (Date.now() - t.at > TEN || t.key === key) tries.delete(s);
    if (tries.size > 20) throw problem('Too many sign-ins at once. Try again in ten minutes.');
    const data = read();
    if (!data.host) { data.host = 'urn:uuid:' + crypto.randomUUID(); write(data); }      // names this computer to OpenAI, and says nothing about it
    return begin(key, data.host, other ? null : data.accounts?.[0]);
  }
  // issued: the client OpenAI made a moment ago, in a first sign-in whose code it then refused.
  function begin(key, host, last, issued) {
    const state = random(), t = { at: Date.now(), key, verifier: random(), nonce: random(), last, issued };
    tries.set(state, t);
    const url = new URL(issuer + '/api/accounts/authorize');
    url.search = new URLSearchParams({
      client_id: last?.client || issued || NEW, ...(last?.email ? { login_hint: last.email } : {}), ...(last || issued ? {} : { agent_name_hint: APP }), ext_agent_host_id: host, response_type: 'code', redirect_uri: back,
      scope: SCOPE, resource: RESOURCE, state, nonce: t.nonce, code_challenge_method: 'S256', code_challenge: sha(t.verifier).toString('base64url')
    });
    return url.href;
  }
  /** OpenAI sends the browser back here. Ends with { plan }, or { again }: the address to go on to. */
  async function finish(q) {
    const t = tries.get(q.get('state') || '');
    if (t?.error) throw problem(t.error);                  // a reload: a code is sent once only, and the first reason stays
    if (!t || t.busy || t.done || Date.now() - t.at > TEN) throw problem('This sign-in is too old or was already used. Start again in the Agent panel.');
    t.busy = true;
    try {
      if (q.has('iss') && q.get('iss') !== issuer) throw problem('That answer did not come from OpenAI.');
      if (q.has('error')) throw problem(q.get('error') === 'access_denied' ? 'You did not allow it, so nothing changed.' : 'OpenAI did not finish the sign-in. Try again.');
      const had = t.last?.client || t.issued, client = q.get('client_id') || had;
      if (!client || client === NEW || !/^[\w.-]{4,200}$/.test(client) || (had && client !== had) || !q.get('code')) throw problem('OpenAI’s answer was not complete. Try again.');
      const got = await post(issuer + '/api/accounts/oauth/token', { grant_type: 'authorization_code', client_id: client, code: q.get('code'), code_verifier: t.verifier, redirect_uri: back, resource: RESOURCE }).catch(e => { if (e.code === 'invalid_grant') return null; throw e; });
      if (!got) {                                          // OpenAI's advice: leave that code, and sign in again with the client it issued. Once.
        if (tries.get(q.get('state')) !== t) throw problem('This sign-in was cancelled.');
        if (t.second) throw problem('OpenAI refused the sign-in twice (invalid_grant). Its reason is in the Terminal window where the helper runs.');
        tries.delete(q.get('state'));
        const again = begin(t.key, read().host, t.last, t.last ? null : client);
        tries.get(new URL(again).searchParams.get('state')).second = true;
        return { again };
      }
      const who = await identity(got.id_token, client, t.nonce);
      if (t.last && t.last.sub !== who.sub) throw problem('That is another ChatGPT account than last time. Choose “Use another account” in the Agent panel.');
      if (tries.get(q.get('state')) !== t) throw problem('This sign-in was cancelled.');
      const plan = String(got.scope || '').split(/\s+/).includes(PLAN) && !!got.access_token, data = read(), old = data.now;
      const same = old && old.sub === who.sub && old.client === client;
      data.now = { ...who, client, plan, ...(plan ? { access: got.access_token, refresh: got.refresh_token || '', until: Date.now() + (+got.expires_in || 3600) * 1000 } : {}), keys: [...(same ? old.keys : []), sha(t.key).toString('base64url')].slice(-12) };
      data.accounts = [{ ...who, client }, ...(data.accounts || []).filter(a => a.client !== client && a.sub !== who.sub)].slice(0, 8);
      write(data);
      if (old?.refresh && !same) revoke(old).catch(() => {});
      t.done = true;
      return { plan };
    } catch (e) { t.error = e.message; throw e; } finally { t.busy = false; }
  }
  /** What the panel shows. It learns whose account it is only with its key. */
  function status(key) {
    const now = known(key), t = [...tries.values()].findLast(t => t.key === key);
    return { signedIn: !!now?.plan && !!now.access, noPlan: !!now && !now.plan, email: now?.email || '', again: !!read().accounts?.length, waiting: !!t && !t.done && !t.error && Date.now() - t.at < TEN, error: t?.error || '' };
  }
  const cancel = key => { for (const [s, t] of tries) if (t.key === key) tries.delete(s); };

  // Renewed when half of its hour is over. One at a time: each renewal makes the last refresh token void.
  const renew = () => renewing ||= (async () => {
    const was = read().now;
    try {
      const got = await post(issuer + '/api/accounts/oauth/token', { grant_type: 'refresh_token', client_id: was.client, refresh_token: was.refresh, resource: RESOURCE });
      if (!got.access_token) throw problem('OpenAI’s answer was not complete. Try again.');
      const data = read(); if (data.now?.refresh !== was.refresh) return;      // signed out meanwhile
      Object.assign(data.now, { access: got.access_token, refresh: got.refresh_token || was.refresh, until: Date.now() + (+got.expires_in || 3600) * 1000 }, got.scope ? { plan: got.scope.split(/\s+/).includes(PLAN) } : {});
      write(data);
    } catch (e) {
      if (!DEAD.test(e.code)) { if (was.until > Date.now() + 60000) return; throw e; }      // the old one still works for a while
      const data = read(); if (data.now?.refresh === was.refresh) { delete data.now; write(data); }
      log('ChatGPT: signed out by OpenAI (' + e.code + ')');
      throw problem('Your ChatGPT sign-in has ended. Sign in again.', 'signed-out');
    }
  })().finally(() => { renewing = null; });
  async function token(key) {
    let now = known(key);
    if (now?.plan && now.until < Date.now() + 1800000) { await renew(); now = known(key); }
    if (!now?.plan || !now.access) throw problem('Sign in with ChatGPT first.', 'signed-out');
    return now.access;
  }
  /** The models of this account, in OpenAI's order. */
  async function models(key) {
    const r = await fetch(api + '/models', { headers: { authorization: 'Bearer ' + await token(key) }, redirect: 'error', signal: AbortSignal.timeout(20000) }).catch(e => { throw e.code === 'signed-out' ? e : problem('OpenAI could not be reached. Check your connection and try again.', 'offline'); });
    if (!r.ok) throw problem(r.status === 401 ? 'OpenAI did not accept your sign-in. Sign out and sign in again.' : 'OpenAI did not say which models you can use.', String(r.status));
    return ((await r.json()).models || []).filter(m => m.visibility === 'list' && m.slug).map(m => ({ id: String(m.slug), name: String(m.display_name || m.slug), about: String(m.description || '') }));
  }
  async function revoke(now) {
    for (let i = 0; ; i++) try { return await post(issuer + '/api/accounts/oauth/revoke', { token: now.refresh, token_type_hint: 'refresh_token', client_id: now.client }); }
      catch (e) { if (i === 2 || /^4/.test(e.code)) throw e; await new Promise(ok => setTimeout(ok, 500 * 2 ** i)); }
  }
  /** Gone from this computer in any case; ended says whether OpenAI confirmed it, too. */
  async function signOut(key) {
    if (!known(key)) return { ended: true };
    await renewing?.catch(() => {});
    const data = read(), was = data.now; delete data.now; write(data);
    if (!was?.refresh) return { ended: true };
    return revoke(was).then(() => ({ ended: true }), () => ({ ended: false }));
  }
  /** Everything, for uninstalling. */
  async function forget() { let now = null; try { now = read().now; } catch { /* not readable */ } fs.rmSync(file, { force: true }); if (now?.refresh) await revoke(now).catch(() => {}); }
  return { start, finish, status, cancel, token, models, signOut, forget, file };
}
