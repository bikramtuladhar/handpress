/**
 * The owner's Mac half of the Agent panel:  handpress agent https://your-site
 *
 * The editor shows this server's page in a frame. That page boots Linux in the browser (unkernel) and
 * runs Claude Code, Codex or opencode in it, on the owner's own plan. A browser cannot open plain
 * network connections, so this server carries them, and only to the makers of these three and the cloud
 * providers that Claude Code can sign in with, port 443.
 * They are encrypted from the tool to its maker: nothing here can read them. One sign-in is kept on this computer,
 * and only if the owner chooses it: "Continue with ChatGPT" (chatgpt.mjs). All others stay in the tool, in the browser.
 *
 * It works on this computer only: it listens on the loopback address, which no other device can reach, turns
 * away anything that does not come from there, and has no option to change that. Only the site named on the
 * command line may show it.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { chatgpt } from './chatgpt.mjs';

export const PORT = 4117;
const HOSTS = ['api.anthropic.com', 'claude.ai', 'claude.com', 'platform.claude.com', 'sso.claude.com', 'console.anthropic.com',      // Claude Code
  'auth.openai.com', 'chatgpt.com', 'api.openai.com',                                                    // Codex
  'opencode.ai'];                                                                                       // opencode
// The cloud providers Claude Code can sign in with instead: Amazon Bedrock, Google Cloud and Microsoft Foundry.
const CLOUDS = [/^(bedrock|bedrock-runtime|sts|oidc|portal\.sso)\.[a-z]{2}(-[a-z]+)+-\d\.amazonaws\.com$/, /^sts\.amazonaws\.com$/, /^bedrock-mantle\.[a-z]{2}(-[a-z]+)+-\d\.api\.aws$/,
  /^([a-z]+-[a-z]+\d+-)?aiplatform\.googleapis\.com$/, /^aiplatform\.(eu|us)\.rep\.googleapis\.com$/, /^(oauth2|sts)\.googleapis\.com$/,
  /^[a-z0-9][a-z0-9-]*\.services\.ai\.azure\.com$/, /^login\.microsoftonline\.com$/];
const LOOPBACK = /^(::ffff:)?127\.|^::1$/;
// Two small libraries opencode needs, from Alpine Linux. A browser may not fetch them from there itself.
const LIBS = {
  '/libgcc.apk': ['libgcc-13.2.1_git20231014-r0.apk', 'bf24d3dc0964fe73c2ae534a9de4dfc06474d522c9a1331906d0f97afb29c827'],
  '/libstdc++.apk': ['libstdc++-13.2.1_git20231014-r0.apk', '6d67c4d38a7d5704760fd5247fd148126f84cef0acaacf17be36068abe1c418f']
};
async function lib([name, sum]) {                          // downloaded when first asked for, checked, and kept
  const at = path.join(os.homedir(), '.cache/handpress', name), good = b => crypto.createHash('sha256').update(b).digest('hex') === sum;
  if (fs.existsSync(at) && good(fs.readFileSync(at))) return at;
  const r = await fetch('https://dl-cdn.alpinelinux.org/alpine/v3.19/main/aarch64/' + encodeURIComponent(name));
  const b = Buffer.from(await r.arrayBuffer());
  if (!r.ok || !good(b)) throw new Error(`could not get ${name}`);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, b);
  return at;
}
const here = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { '.svg': 'image/svg+xml', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };

/** update: { about(), go() } when it runs by itself and can replace itself (service.mjs).
 *  allow: more addresses to connect to, for a company that has its own gateway for Claude Code.
 *  test: { api: 'http://name:port' } points the tools at a pretend API on this computer (the tests only); with
 *  { auth, file } it also stands in for OpenAI's sign-in, and { accounts: true } keeps the tools' own sign-ins. */
export async function relay({ sites, port = PORT, test = null, update = null, allow = [], log = console.log }) {
  const origins = sites.map(s => new URL(/^https?:/.test(s) ? s : 'https://' + s).origin);
  const at = name => path.dirname(fileURLToPath(import.meta.resolve(name)));
  const vm = at('unkernel/node'), src = path.join(here, '..');
  const parse5 = at('parse5'), xterm = path.join(at('@xterm/xterm'), '..'), entities = fs.existsSync(path.join(parse5, '../node_modules/entities/dist')) ? path.join(parse5, '../node_modules/entities/dist') : path.join(parse5, '../../entities/dist');
  const { fetchDistro } = await import('unkernel/node');
  const image = await fetchDistro('alpine');                // 4 MB, downloaded once and checked
  const names = new Set([...HOSTS, ...allow]), told = new Set(), api = test && new URL(test.api).host;
  const allowed = to => to === api || (to.endsWith(':443') && (names.has(to.slice(0, -4)) || CLOUDS.some(c => c.test(to.slice(0, -4)))));

  const self = `127.0.0.1:${port}`, { version } = JSON.parse(fs.readFileSync(path.join(src, '../package.json'), 'utf8'));
  const plan = chatgpt({ port, log, ...(test?.auth ? { file: test.file, test: { auth: test.auth, api: test.api.replace(/\/\/[^:]+/, '//127.0.0.1') } } : {}) });
  const file = p => p === '/' ? path.join(here, 'panel.html') : /^\/(panel\.js|panel\.css|tools\.js|chatgpt\.svg)$/.test(p) ? path.join(here, p)
    : p === '/lib.js' || p === '/annotate.mjs' ? path.join(src, p) : p === '/alpine.erofs' ? image
    : p === '/none.js' ? path.join(here, 'none.js') : part(p);
  const part = p => {
    const m = /^\/(vm|parse5|entities|xterm)\/([\w./-]+)$/.exec(p);
    return m && !p.includes('..') ? path.join({ vm, parse5, entities, xterm }[m[1]], m[2]) : null;
  };

  const server = http.createServer(async (req, res) => {
    if (!LOOPBACK.test(req.socket.remoteAddress)) return req.socket.destroy();
    // a page elsewhere cannot reach this under another name (DNS rebinding)
    if (req.headers.host !== self) return res.writeHead(403).end();
    const p = new URL(req.url, 'http://x').pathname;
    const head = {
      'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin', 'content-security-policy': `frame-ancestors ${origins.join(' ')}`
    };
    if (p === '/config.json') return res.writeHead(200, { ...head, 'content-type': 'application/json' }).end(JSON.stringify({ origins, version, test: test && { api: test.api, accounts: !!test.accounts } }));
    const say = (code, o) => res.writeHead(code, { ...head, 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (p === '/version') return say(200, update ? await update.about(req.url.endsWith('?latest')) : { version, service: false });
    if (p === '/update') {                                 // only the panel itself may ask, by a click there
      if (!update || req.method !== 'POST' || req.headers.origin !== 'http://' + self) return res.writeHead(403, head).end();
      try { return say(200, await update.go()); } catch (e) { log('Update: ' + e.message); return say(500, { error: e.message }); }
    }
    if (p === '/auth/callback') {                          // OpenAI sends the browser back here
      let done = false, words;
      try {
        if (req.method !== 'GET') return res.writeHead(405, head).end();
        const end = await plan.finish(new URL(req.url, 'http://x').searchParams);
        if (end.again) return res.writeHead(302, { ...head, 'cache-control': 'no-store', location: end.again }).end();
        done = end.plan; words = done ? 'You are signed in. You can close this tab and go back to the editor.' : 'You are signed in, but Handpress may not use your ChatGPT plan. Go back to the editor to try again.'; } catch (e) { words = e.message; }
      const safe = words.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
      return res.writeHead(200, { ...head, 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" })
        .end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Handpress</title><body style="font:17px/1.5 system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 20px"><h1 style="font-size:22px">${done ? 'Signed in' : 'Handpress'}</h1><p>${safe}</p>`);
    }
    const what = /^\/chatgpt\/(start|status|cancel|token|models|out)$/.exec(p)?.[1];
    if (what) {                                            // only the panel itself, with this browser's own key
      if (req.method !== 'POST' || req.headers.origin !== 'http://' + self) return res.writeHead(403, head).end();
      head['cache-control'] = 'no-store';
      const key = String(req.headers['x-handpress-key'] || '');
      try {
        return say(200, what === 'start' ? { url: plan.start(key, req.url.endsWith('?other')) } : what === 'status' ? plan.status(key) : what === 'cancel' ? (plan.cancel(key), {})
          : what === 'token' ? { token: await plan.token(key) } : what === 'models' ? { models: await plan.models(key) } : await plan.signOut(key));
      } catch (e) { return say(e.code === 'signed-out' ? 401 : 502, { error: e.message, code: e.code || '' }); }
    }
    let f;
    try { f = Object.hasOwn(LIBS, p) ? await lib(LIBS[p]) : file(p); } catch (e) { log(e.message); return res.writeHead(502, head).end(); }
    if (!f || !fs.existsSync(f)) return res.writeHead(404, head).end();
    const size = fs.statSync(f).size;
    Object.assign(head, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'accept-ranges': 'bytes' });
    if (/^\/(vm\/|alpine)/.test(p)) head.etag = `"${size}-${path.basename(path.dirname(image))}"`;
    if (head.etag && req.headers['if-none-match'] === head.etag) return res.writeHead(304, head).end();
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const from = m ? +m[1] : 0, to = m && m[2] ? Math.min(+m[2], size - 1) : size - 1;
    if (from > to) return res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
    res.writeHead(m ? 206 : 200, { ...head, 'content-length': to - from + 1, ...(m ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}) });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(f, { start: from, end: to }).pipe(res);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on('upgrade', (req, sock, head) => {
    if (!LOOPBACK.test(req.socket.remoteAddress) || req.headers.host !== self || req.headers.origin !== 'http://' + self || req.url !== '/net/') return sock.destroy();
    wss.handleUpgrade(req, sock, head, ws => carry(ws, allowed, to => { if (!told.has(to)) { told.add(to); log(`refused ${to}: not needed for the work`); } }, api));
  });
  await new Promise((ok, no) => server.once('error', no).listen(port, '127.0.0.1', ok));
  return { server, origins, close: () => { wss.clients.forEach(c => c.terminate()); server.close(); } };
}

/**
 * Many connections over one WebSocket, in the Wisp protocol the VM speaks:
 * type (1 byte), stream (4 bytes, little endian), then the payload.
 */
const CONNECT = 1, DATA = 2, CONTINUE = 3, CLOSE = 4, WINDOW = 128;
function carry(ws, allowed, log, local) {
  const streams = new Map();
  const send = (type, id, body) => {
    if (ws.readyState !== 1) return;
    const b = Buffer.alloc(5 + body.length);
    b[0] = type; b.writeUInt32LE(id, 1); body.copy(b, 5);
    ws.send(b);
  };
  const more = id => { const b = Buffer.alloc(4); b.writeUInt32LE(WINDOW); send(CONTINUE, id, b); };
  const end = (id, why) => { const s = streams.get(id); if (!s) return; streams.delete(id); s.sock.destroy(); if (why) send(CLOSE, id, Buffer.from([why])); };
  more(0);
  ws.on('message', msg => {
    if (!Buffer.isBuffer(msg) || msg.length < 5) return;
    const type = msg[0], id = msg.readUInt32LE(1), body = msg.subarray(5);
    if (type === CONNECT && body.length > 3 && !streams.has(id)) {
      const to = `${body.subarray(3).toString()}:${body.readUInt16LE(1)}`;
      if (body[0] !== 1 || !allowed(to)) { log(to); return send(CLOSE, id, Buffer.from([0x48])); }   // 0x48: blocked
      const [host, port] = to.split(':');
      const s = { sock: net.connect({ host: to === local ? '127.0.0.1' : host, port: +port, autoSelectFamily: true }), n: 0 };
      streams.set(id, s);
      s.sock.on('data', d => { send(DATA, id, d); if (ws.bufferedAmount > 4e6) { s.sock.pause(); setTimeout(function wait() { ws.bufferedAmount > 1e6 ? setTimeout(wait, 20) : s.sock.resume(); }, 20); } });
      s.sock.on('end', () => end(id, 2)).on('error', () => end(id, 3)).on('close', () => end(id, 2));
    } else if (type === DATA && streams.has(id)) {
      const s = streams.get(id);
      s.sock.write(body, () => { if (++s.n >= WINDOW / 2) { s.n = 0; if (streams.has(id)) more(id); } });
    } else if (type === CLOSE) end(id, 0);
  });
  ws.on('close', () => [...streams.keys()].forEach(id => end(id, 0)));
  ws.on('error', () => {});
}
