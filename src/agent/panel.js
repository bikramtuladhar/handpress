/**
 * The Agent panel: Linux compiled to WebAssembly (unkernel) in the owner's browser, with a terminal, and Claude Code,
 * Codex or opencode in it, each unmodified (tools.js). Served by relay.mjs on the owner's computer, which gives
 * this Linux its internet connection, and shown in a frame by the editor.
 *
 * The site's files are in /work, in this browser's memory. The editor puts them there and reads back what changed
 * (sync.js). Signing in happens in the tool itself and stays on this address's own disk in this browser: the website
 * around the frame can read neither that disk nor the terminal, only /work.
 */
import { createKernel, MemoryFs } from '/vm/web.mjs';
import { Terminal } from '/xterm/lib/xterm.mjs';
import { makeTools } from './tools.js';

const conf = await (await fetch('/config.json')).json();
const text = new TextDecoder(), main = document.getElementById('main'), work = new MemoryFs();
const store = (k, v) => { try { return v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v); } catch { return null; } };
let vm = null, home = '', asked = '', looking = null, filled, isFilled = new Promise(ok => { filled = ok; });

/* ---------------------------------------------------------------- /work */
const at = new Map(); let clock = 0;                        // when each file last changed, as a count
const dirOf = p => p.replace(/\/[^/]*$/, '') || '/';
function walk(dir = '/', out = []) {
  for (const e of work.readdir(dir)) {
    if (e.name === '.' || e.name === '..') continue;
    const p = (dir === '/' ? '' : dir) + '/' + e.name;
    if (e.type === 'dir') walk(p, out); else if (e.type === 'file') out.push(p.slice(1));
  }
  return out;
}
// Always a new file: Linux keeps the size and parts of one it has read, so writing into it would show the tool a
// damaged mix of both.
function put(path, data) { const p = '/' + path; work.mkdirp(dirOf(p)); if (work.exists(p)) work.rm(p, { recursive: true }); work.writeFile(p, data); at.set(path, ++clock); }
const files = {
  list: () => walk(),
  read(path, was) {
    const p = '/' + path, s = work.stat(p);
    if (s?.type !== 'file') return null;
    if (!at.has(path)) at.set(path, ++clock);
    return at.get(path) === was ? { same: true } : { at: at.get(path), text: work.readText(p) };
  },
  write(path, content) { put(path, String(content)); later(); },
  remove(path) { if (work.exists('/' + path)) work.rm('/' + path); at.delete(path); later(); },
  flush: async () => { await keepWork(); }
};
work.onChange(c => {
  for (const p of [c.path, c.to].filter(Boolean)) for (const f of [p.slice(1), ...[...at.keys()].filter(k => k.startsWith(p.slice(1) + '/'))]) at.set(f, ++clock);
  later();
  if (!/^\/\.handpress(\/|$)/.test(c.path)) tell('changed');
});
// Kept in this browser, so that work the owner has not saved yet is still there after a reload.
const kept = (mode, fn) => new Promise((ok, no) => {
  const r = indexedDB.open('work', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('u');
  r.onerror = () => no(r.error);
  r.onsuccess = () => { const t = r.result.transaction('u', mode), q = fn(t.objectStore('u')); t.oncomplete = () => { r.result.close(); ok(q.result); }; t.onabort = () => { r.result.close(); no(t.error); }; };
});
let timer = 0, ready = false;
const keepWork = () => { clearTimeout(timer); timer = 0; return home && ready ? kept('readwrite', st => st.put(new Map(walk().map(p => [p, work.readFile('/' + p)])), home)).catch(e => console.error(e)) : null; };
const later = () => { timer ||= setTimeout(keepWork, 400); };

/* ---------------------------------------------------------------- the editor around this frame */
const tell = (type, data) => home && parent.postMessage({ handpress: 1, type, ...data }, home);
// One tab at a time: two would overwrite each other's files. The lock goes when this page does.
const alone = () => new Promise(ok => navigator.locks.request('agent', { ifAvailable: true }, l => { ok(!!l); return l && new Promise(() => {}); }));
addEventListener('message', async e => {
  // the editor may run in a frame of its own beside this one, so its address is what counts
  if (!conf.origins.includes(e.origin) || !e.data || e.data.handpress !== 1) return;
  const m = e.data;
  if (m.type === 'hello') {
    if (!home) {
      home = e.origin;
      if (!await alone()) { tell('busy'); return failed(new Error('The Agent is already open in another tab of this browser. Close it there, then try again.'), () => location.reload()); }
      const old = await kept('readonly', st => st.get(home)).catch(() => null);
      if (old) for (const [p, b] of old) put(p, b);
      ready = true;
      boot();
    }
    if (ready) tell('up');
  } else if (e.origin !== home) return;
  else if (m.type === 'filled') filled();
  else if (m.type === 'looking') { looking = m.at || null; drawLook(); }
  else if (m.type === 'ask') { asked = String(m.text || ''); drawAsk(); }
  else if (m.type === 'files' && Object.hasOwn(files, m.op)) {
    let r; try { const p = m.args[0]; if (!/^(list|flush)$/.test(m.op) && (typeof p !== 'string' || p.split('/').some(d => !d || d === '.' || d === '..'))) throw new Error('Not a file name'); r = { value: await files[m.op](...m.args) }; } catch (x) { r = { error: x.message }; }
    tell('files', { n: m.n, ...r });
  }
});
for (const origin of conf.origins) parent.postMessage({ handpress: 1, type: 'ready' }, origin);

/* ---------------------------------------------------------------- drawing */
const h = (tag, attrs = {}, kids = []) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === 'onclick' ? el.addEventListener('click', v) : k in el && k !== 'list' ? el[k] = v : el.setAttribute(k, v);
  el.append(...[kids].flat(Infinity).filter(Boolean));
  return el;
};
const show = kids => { closeTerm(); main.className = ''; main.replaceChildren(...[kids].flat(Infinity).filter(Boolean)); };
const failed = (e, again) => show([h('p', { className: 'err', role: 'alert' }, e.message || String(e)), h('p', { className: 'acts' }, [h('button', { className: 'main', onclick: again }, 'Try again')]), vm && picker()]);

/* ---------------------------------------------------------------- Linux and the three tools */
const run = async (file, args, o = {}) => {
  const r = await vm.exec(file, args, { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, ...o });
  return { ...r, out: (r.stdout + r.stderr).trim() };
};
// Linux writes to its disk some seconds late, and closing or reloading the page drops what is not written yet.
// The sign-in must not be lost that way, nor a login the tool renewed (the old one is void from then on): so
// save every few seconds while Linux runs.
const keep = () => vm ? vm.sync({ timeout: 5000 }).catch(() => false) : false;
setInterval(keep, 4000);
document.addEventListener('visibilitychange', () => { if (document.hidden) { keep(); keepWork(); } });
navigator.storage?.persist?.().catch(() => {});                // ask the browser not to clear it when space runs low
const tools = makeTools({ conf, run });
let tool = tools[store('tool')] || null;
if (conf.test) window.test = { run, work, get vm() { return vm; }, get asked() { return asked; } };                // the tests act as a tool of their own, too
const has = async t => !(await run('test', ['-x', `${t.bin}/${t.main}`])).exitCode;
const picker = () => h('label', { className: 'tool' }, [h('span', {}, 'Tool'), h('select', { onchange: e => use(e.target.value) }, Object.values(tools).map(t => h('option', { value: t.id, selected: t === tool }, t.name)))]);
function choose() {                                        // the first time
  show([updates(), h('h2', {}, 'Which tool do you want in the terminal?'), h('ul', { className: 'list' }, Object.values(tools).map(t => h('li', {}, [h('button', { className: 'open', onclick: () => use(t.id) },
    [h('b', {}, t.name), h('span', { className: 'note' }, `${t.plan} · ${t.size} MB, downloaded once`)])]))), h('p', { className: 'note' }, 'You can change this at any time.'), about()]);
}
// Whose programs these are.
const about = () => h('p', { className: 'note' }, ['Handpress is an independent open-source project, not made or endorsed by Anthropic, OpenAI or opencode. Each tool is its maker’s own program, unmodified, used with your own account under its maker’s terms: ',
  Object.values(tools).flatMap((t, i) => [i ? ', ' : '', h('a', { href: t.legal, target: '_blank', rel: 'noopener' }, t.name)]), '. Do not let others work through your account. AI can be wrong: check what it made before you save it.']);
async function use(id) {
  tool = tools[id]; store('tool', id);
  const me = tool;
  try {
    show([h('p', { role: 'status' }, `Starting ${me.name}…`)]);
    if (!(await has(me))) await install(me);
    await me.prepare?.();
    await isFilled;                                         // the site's files are there
    if (me === tool) await terminal(me);
  } catch (e) { console.error(e); if (me === tool) failed(e, () => use(id)); }
}
async function boot() {
  try {
    show([h('p', { role: 'status' }, 'Starting Linux…')]);
    vm ??= await createKernel({
      worker: true, cpus: crossOriginIsolated ? Math.min(4, Math.max(1, navigator.hardwareConcurrency >> 1)) : 1, memoryMiB: 1024, distro: '/alpine.erofs', mounts: { '/work': work },
      disks: [{ kind: 'data', template: 'bundled', backend: 'opfs' }],
      net: { kind: 'net', backend: { kind: 'wisp', servers: `ws://${location.host}/net/` } }
    });
    vm.exited.then(() => { vm = null; failed(new Error('Linux stopped. Your files are kept.'), async () => { await keepWork(); location.reload(); }); });
    await run('sh', ['-c', 'mkdir -p /data/owner/.claude && chown -R user:user /data/owner && chmod 700 /data/owner'], { user: 'root' });
    tool ? await use(tool.id) : choose();
  } catch (e) {
    console.error(e);
    failed(/in use|DiskInUse/i.test(e.name + e.message) ? new Error('The Agent is already open in another tab of this browser. Close it there, then try again.')
      : /JSPI/.test(e.message) ? new Error('This browser cannot run Linux yet. Use a current Chrome or Edge.') : e, () => location.reload());
  }
}
async function install(t) {
  const dir = `/data/${t.id}`;
  const bar = h('progress', { max: t.bytes, value: 0 }), line = h('p', { role: 'status' }, `Downloading ${t.name}…`);
  show([line, bar, h('p', { className: 'note' }, `About ${t.size} MB from npm. Only the first time in this browser.`)]);
  const res = await fetch(t.url(t.version));
  if (!res.ok) throw new Error(`Could not download ${t.name}. Check your connection.`);
  // unpack beside its place, check it, then move it in: a cut-off download is never used
  const p = await vm.spawn('sh', ['-ec', `rm -rf ${dir}; mkdir -p ${dir}/new; cd ${dir}/new
tar -xzf - --strip-components=${t.strip} ${Object.keys(t.take).join(' ')}
sha256sum -c - >/dev/null <<'SUMS' || { rm -rf ${dir}; exit 9; }
${Object.entries(t.take).map(([f, sum]) => `${sum}  ${f.split('/').slice(t.strip).join('/')}`).join('\n')}
SUMS
chmod 755 ${t.main}`], { pty: false, user: 'root' });
  p.stdout.cancel();
  let err = '';
  p.stderr.pipeTo(new WritableStream({ write(b) { err += text.decode(b); } })).catch(() => {});
  let got = 0;
  await res.body.pipeThrough(new TransformStream({ transform(b, c) { bar.value = got += b.length; if (got >= t.bytes) line.textContent = 'Checking and installing…'; c.enqueue(b); } })).pipeTo(p.stdin).catch(() => {});
  const end = await p.ended;
  if (end.code !== 0) throw new Error(end.code === 9 ? 'The download did not match the expected file, so it was thrown away.' : /No space/i.test(err) ? `There is no room for ${t.name} in this browser’s Linux.` : `${t.name} could not be installed. Try again.`);
  for (const lib of t.libs || []) {                        // checked by the helper
    const r = await fetch(lib);
    if (!r.ok) throw new Error(`Could not download what ${t.name} needs. Start the helper again with its latest version, and try again.`);
    const q = await vm.spawn('tar', ['-xzf', '-', '-C', `${dir}/new`, 'usr'], { pty: false, user: 'root' });
    q.stdout.cancel(); q.stderr.cancel();
    await r.body.pipeTo(q.stdin).catch(() => {});
    if ((await q.ended).code !== 0) throw new Error(`${t.name} could not be installed. Try again.`);
  }
  if ((await run('sh', ['-c', `mv ${dir}/new ${t.bin} && sync`], { user: 'root' })).exitCode) throw new Error(`${t.name} could not be installed. Try again.`);
}

/* ---------------------------------------------------------------- the terminal */
let term = null, proc = null, size = null, askBar = null, linkBar = null, lookBar = null;
function closeTerm() { size?.disconnect(); proc?.kill('SIGTERM'); term?.dispose(); term = proc = size = askBar = linkBar = lookBar = null; }
const web = u => { try { return new URL(u).protocol === 'https:' ? u : ''; } catch { return ''; } };
/** What was asked with the editor's own buttons. The owner puts it in: the tool may be asking something else just now. */
function drawAsk() {
  if (!askBar) return;
  askBar.hidden = !asked;
  askBar.replaceChildren(...(asked ? [h('p', {}, asked), h('p', { className: 'acts' }, [h('button', { className: 'main', onclick: () => { term.paste(asked); term.focus(); asked = ''; drawAsk(); } }, 'Put it in the terminal'), h('button', { onclick: () => { asked = ''; drawAsk(); } }, 'Dismiss')]), h('p', { className: 'note' }, 'Then press Enter there to send it.')] : []));
}
/** What is selected on the page. The tool gets it from .handpress/looking-at.md; this shows the owner that it does. */
function drawLook() {
  if (!lookBar) return;
  const { page, name, mention } = looking || {};
  lookBar.replaceChildren(h('span', { role: 'status' }, name ? ['Selected: ', h('b', {}, String(name))] : page ? `Looking at ${page}. Click something on the page to point at it.` : 'Click something on the page to point at it.'),
    name && h('button', { title: 'Name it in what you are typing', onclick: () => { term.paste(String(mention) + ' '); term.focus(); } }, 'Mention it') || '');
}
async function terminal(me) {
  closeTerm();
  const box = h('div', { className: 'term' });
  askBar = h('div', { className: 'askbar', hidden: true }); lookBar = h('p', { className: 'look' }); linkBar = h('p', { className: 'acts linkbar', hidden: true });
  main.className = 'full';
  main.replaceChildren(h('div', { className: 'bar' }, [picker(), h('button', { onclick: () => use(me.id), title: 'Close it and start it again. It goes on with your last session.' }, 'Restart'), me.login && h('button', { onclick: () => signIn(me) }, me.open ? `Sign in to ${me.name}` : 'Sign in again')]), updates(), askBar, linkBar, lookBar, box);
  const t = term = new Terminal({ fontSize: 13, fontFamily: 'ui-monospace, Menlo, monospace', scrollback: 5000, screenReaderMode: true, theme: { background: '#1e1e1e' },
    linkHandler: { activate: (_, u) => { if (web(u)) open(u, '_blank', 'noopener'); } } });
  t.open(box);
  const fit = () => {
    const s = box.querySelector('.xterm-screen'); if (!s || t !== term || !box.clientWidth) return;
    const w = s.offsetWidth / t.cols, high = s.offsetHeight / t.rows;
    if (w && high) t.resize(Math.max(30, Math.floor((box.clientWidth - 26) / w)), Math.max(8, Math.floor((box.clientHeight - 16) / high)));
  };
  fit(); size = new ResizeObserver(fit); size.observe(box);
  // The tool offers to copy things; a terminal does that for the program it shows.
  t.parser.registerOscHandler(52, d => { const c = d.split(';')[1]; if (c && c !== '?') try { navigator.clipboard.writeText(text.decode(Uint8Array.from(atob(c), x => x.charCodeAt(0)))).catch(() => {}); } catch { /* not text */ } return true; });
  // A sign-in address as a button too, since it is long and breaks over many lines.
  const offer = u => { if (!/^https:\/\/([a-z0-9-]+\.)*(claude\.ai|claude\.com|anthropic\.com|openai\.com|chatgpt\.com|opencode\.ai)\//.test(u) || !/oauth|auth|device|login/i.test(u)) return; linkBar.hidden = false; linkBar.replaceChildren(h('a', { className: 'btn main', href: u, target: '_blank', rel: 'noopener' }, 'Open the sign-in page'), h('button', { onclick: () => { linkBar.hidden = true; t.focus(); } }, 'Hide')); };
  t.parser.registerOscHandler(8, d => { const u = web(d.slice(d.indexOf(';') + 1)); if (u) offer(u); return false; });
  t.registerLinkProvider({ provideLinks(y, done) {
    const line = t.buffer.active.getLine(y - 1)?.translateToString(true) || '', out = [];
    for (const m of line.matchAll(/https:\/\/[^\s"'<>)]+/g)) out.push({ text: m[0], range: { start: { x: m.index + 1, y }, end: { x: m.index + m[0].length, y } }, activate: () => open(m[0], '_blank', 'noopener') });
    done(out);
  } });
  drawAsk(); drawLook(); t.focus();
  // The tool's screen stays empty while it starts: say so there, and count, so that it does not look broken.
  let opening = null;
  const wait = () => {
    const began = Date.now(), count = h('span', {}), more = h('p', { className: 'note' });
    const el = opening = h('div', { className: 'opening' }, [h('p', { role: 'status' }, `Opening ${me.name}…`), h('p', {}, count), more]);
    const tick = () => { if (!el.isConnected && Date.now() - began > 2000) return clearInterval(timer); const s = Math.round((Date.now() - began) / 1000); count.textContent = `${s} seconds`; more.textContent = s < 150 ? me.slow : 'This takes longer than usual. Other programs that keep this computer busy slow it down. You can wait, or press Restart.'; };
    const timer = setInterval(tick, 1000); tick(); box.append(el);
  };
  const there = () => { opening?.remove(); opening = null; };
  const screen = async (args, seen, vars = me.vars) => {
    const p = proc = await vm.spawn(`${me.bin}/${me.main}`, args, { cwd: '/work', env: { ...vars, TERM: 'xterm-256color', COLORTERM: 'truecolor', FORCE_HYPERLINK: '1' }, cols: t.cols, rows: t.rows });
    if (t !== term) { p.kill('SIGTERM'); return null; }
    const subs = [t.onData(d => p.write(d)), t.onBinary(d => p.write(Uint8Array.from(d, c => c.charCodeAt(0)))), t.onResize(({ cols, rows }) => p.resize(cols, rows))];
    let last = '';
    p.output.pipeTo(new WritableStream({ write: b => { if (t !== term) return; if (seen) { last = (last + text.decode(b)).slice(-3000); seen(last.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')); } return new Promise(ok => t.write(b, ok)); } })).catch(() => {});
    const end = await p.ended;
    subs.forEach(s => s.dispose());
    return t === term ? end : null;
  };
  if (me.login && (again === me || !(me.open || await me.signedIn()))) {
    again = null;
    if (t !== term) return;
    t.writeln(`Sign in to ${me.name} with your own account.\r\n`);
    if (me.slow) wait();
    if (!await screen(me.login, s => { if (/\w{3}/.test(s)) there(); const m = /https:\/\/\S+(?=\s)/.exec(s); if (m) offer(m[0]); }, me.loginVars)) return;
    await keep();
    if (!me.open && !(await me.signedIn())) return over(me, `${me.name} is not signed in yet.`, 'Sign in');
    await me.prepare?.();
    if (t !== term) return;
    linkBar.hidden = true; t.reset();
  }
  const args = await me.start();
  if (t !== term) return;
  if (me.slow) {                                            // it draws an empty screen first
    wait();
    const drawn = t.onRender(() => { const b = t.buffer.active; for (let y = 0; y < t.rows; y++) if (/\w{3}/.test(b.getLine(b.viewportY + y)?.translateToString(true) || '') && b.type === 'alternate') { there(); drawn.dispose(); return; } });
  }
  const began = Date.now(), end = await screen(args);
  there();
  if (!end) return;
  await keep();
  // nothing to go on with, although it looked so: a new session
  if (end.code && args.some(a => /^(--continue|resume)$/.test(a)) && Date.now() - began < 15000) { t.reset(); if (!await screen(args.filter(a => !/^(--continue|resume|--last)$/.test(a)))) return; }
  over(me, `${me.name} was closed.`, 'Start it again');
}
let again = null;
const signIn = me => { again = me; use(me.id); };
function over(me, words, label) {
  if (!term) return;
  linkBar.hidden = false;
  linkBar.replaceChildren(h('span', { role: 'status' }, words), h('button', { className: 'main', onclick: () => use(me.id) }, label));
}

/** Only when the helper runs by itself: then it can also replace itself. */
let news = null;
function updates() {
  const el = h('p', { className: 'acts news', hidden: true });
  news ||= fetch('/version?latest').then(r => r.json()).catch(() => ({}));
  news.then(v => {
    if (!v.latest) return;
    const word = h('span', { role: 'status' }, `Handpress ${v.latest} is ready.`);
    const go = h('button', { onclick: async () => {
      go.disabled = true; word.textContent = 'Updating. This takes up to a minute.';
      try {
        const r = await fetch('/update', { method: 'POST' }), to = await r.json();
        if (!r.ok) throw new Error(to.error);
        await keep(); await keepWork();
        for (let i = 0; i < 120; i++) {                    // it stops, and macOS starts the new version
          await new Promise(ok => setTimeout(ok, 500));
          if ((await fetch('/version').then(r => r.json()).catch(() => ({}))).commit === to.commit) return location.reload();
        }
        throw new Error('The new version has not started yet. Reload the page in a minute.');
      } catch (e) { word.textContent = e.message; go.disabled = false; go.textContent = 'Try again'; }
    } }, 'Update');
    el.append(word, go); el.hidden = false;
  });
  return el;
}
