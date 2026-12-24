#!/usr/bin/env node
/**
 *   handpress install <site-directory>          copy editor.js, editor-agent.js and admin.html into the site
 *   handpress keys "<glob>" [--global "header, footer"]   add the keys the editor edits by
 *   handpress components "<glob>" [--sync] [--from page.html]   check that shared components match, or make them
 *   handpress blank <page.html> [--title "My site"] [--kit landing]   a new page to build with the editor's AI
 *   handpress connect <https://your-site>       run on your own computer: the editor's AI, with your Claude Code, Codex or opencode.
 *                                               On a Mac it starts by itself from then on; --once: only now, in this window
 *   handpress connect status | handpress disconnect   (before 0.23.0: agent install, agent, agent status, agent uninstall; they still work)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let [command, ...rest] = process.argv.slice(2);

// The starter kits live in editor.js (the editor offers them on an empty canvas); one copy, read from there.
const kits = () => JSON.parse(fs.readFileSync(path.join(here, '..', 'src', 'editor.js'), 'utf8').split('/*starters*/')[1].split('/*end*/')[0]);

const usage = () => {
  console.error(`handpress install <site-directory> [--php]
handpress keys "<glob>" [--global "header, footer"]
handpress components "<glob>" [--sync] [--from page.html]
handpress connect <https://your-site> [another address] [--once] [--allow=<your company's gateway for Claude Code>]
handpress connect status
handpress disconnect
handpress blank <page.html> [--title "My site"] [--kit ${kits().map(k => k.id).join('|')}]`);
  process.exit(1);
};

if (command === 'connect' || command === 'disconnect') {
  const { connectArgs } = await import('../src/agent/service.mjs');
  rest = connectArgs(command, rest); command = 'agent';
}

if (command === 'install') {
  const dest = rest.find(a => !a.startsWith('--'));
  if (!dest) usage();
  fs.mkdirSync(dest, { recursive: true });
  for (const f of ['editor.js', 'admin.html']) {
    fs.copyFileSync(path.join(here, '..', 'src', f), path.join(dest, f));
    console.log('wrote', path.join(dest, f));
  }
  // For the Agent: loaded only when it is used. The keying rules and the agent's limits go in with it, minus their Node parts.
  const src = f => fs.readFileSync(path.join(here, '..', 'src', f), 'utf8');
  fs.writeFileSync(path.join(dest, 'editor-agent.js'), [src('sync.js'), src('lib.js').split('/*paths*/')[1].split('/*end*/')[0].replace(/^.*\n/, ''),
    src('annotate.mjs').replace(/^import .*\n/gm, '').split("if (typeof process !== 'undefined'")[0]].join('\n'));
  console.log('wrote', path.join(dest, 'editor-agent.js'));
  if (rest.includes('--php')) {                       // shared hosting: the server half goes in too
    const php = path.join(here, '..', 'php');
    fs.copyFileSync(path.join(php, 'api.php'), path.join(dest, 'api.php'));
    fs.copyFileSync(path.join(php, 'htaccess.txt'), path.join(dest, 'htaccess.txt'));
    fs.copyFileSync(path.join(php, 'uploads-htaccess.txt'), path.join(dest, 'uploads-htaccess.txt'));
    fs.copyFileSync(path.join(php, 'config.sample.php'), path.join(dest, '..', 'handpress-config.sample.php'));
    console.log('wrote', path.join(dest, 'api.php'), '+ htaccess templates');
    console.log('wrote', path.join(dest, '..', 'handpress-config.sample.php'), '(fill in, rename to handpress-config.php)');
  }
  console.log('\nNext: key your pages, and load editor.js only when the "ed" cookie is set.');
} else if (command === 'keys') {
  const { annotate } = await import(path.join(here, '..', 'src', 'annotate.mjs'));
  const gi = rest.indexOf('--global');
  const globals = gi < 0 ? [] : (rest[gi + 1] || '').split(',').map(s => s.trim()).filter(Boolean);
  const patterns = gi < 0 ? rest : rest.slice(0, gi);
  const files = patterns
    .flatMap(a => (a.includes('*') ? fs.globSync(a) : [a]))
    // The sign-in page is not content, and a glob usually sweeps it up.
    .filter(f => path.basename(f) !== 'admin.html');
  if (!files.length) usage();
  const written = {};
  for (const f of files) {
    const out = annotate(fs.readFileSync(f, 'utf8'), { globals });
    fs.writeFileSync(f, out);
    written[f] = out;
    console.log(f, (out.match(/data-e="/g) || []).length, 'keys,', (out.match(/data-e-list/g) || []).length, 'lists');
  }
  const { syncComponents } = await import(path.join(here, '..', 'src', 'annotate.mjs'));
  const { drift } = syncComponents(written);
  for (const [name, n] of Object.entries(drift)) {
    console.warn(`warning: ${n} cop${n > 1 ? 'ies' : 'y'} of component "${name}" differ from the first. Run: handpress components "<glob>" --sync --from <the right page>`);
  }
} else if (command === 'components') {
  // Shared components (data-component="name"): the same block on many pages. The editor keeps the
  // copies identical; this mends copies changed by hand, and checks them in CI (exit 1 on drift).
  const { syncComponents } = await import(path.join(here, '..', 'src', 'annotate.mjs'));
  const fi = rest.indexOf('--from');
  const from = fi < 0 ? null : rest[fi + 1];
  const write = rest.includes('--sync');
  const files = rest.filter((a, i) => !a.startsWith('--') && rest[i - 1] !== '--from')
    .flatMap(a => (a.includes('*') ? fs.globSync(a) : [a]))
    .filter(f => path.basename(f) !== 'admin.html');
  if (from && !files.includes(from)) files.unshift(from);
  if (!files.length) usage();
  const pages = Object.fromEntries(files.map(f => [f, fs.readFileSync(f, 'utf8')]));
  const { files: out, drift, names } = syncComponents(pages, { from, write });
  if (!Object.keys(names).length) console.log('No data-component blocks in these pages.');
  for (const [name, n] of Object.entries(names)) {
    const d = drift[name] || 0;
    console.log(`${name}: ${n} cop${n > 1 ? 'ies' : 'y'}${d ? `, ${d} ${write ? 'updated' : 'differ'}` : ', all the same'}`);
  }
  for (const [f, html] of Object.entries(out)) { fs.writeFileSync(f, html); console.log('wrote', f); }
  if (!write && Object.keys(drift).length) {
    console.error(`\nCopies differ. To make them all like ${from || 'the first copy found'}: handpress components "<glob>" --sync${from ? ' --from ' + from : ' --from <page.html>'}`);
    process.exit(1);
  }
} else if (command === 'blank') {
  // A site from nothing: a page with a few design tokens and an empty canvas. Sign in, click the
  // canvas, and the AI builds it section by section. It loads the editor itself, for editors only.
  const dest = rest.find(a => !a.startsWith('--'));
  if (!dest || !dest.endsWith('.html')) usage();
  if (fs.existsSync(dest)) { console.error(dest, 'already exists'); process.exit(1); }
  const ti = rest.indexOf('--title');
  const title = (ti < 0 ? 'New site' : rest[ti + 1] || 'New site').replace(/[<&]/g, '');
  const ki = rest.indexOf('--kit');
  const kit = ki < 0 ? null : kits().find(k => k.id === rest[ki + 1]);
  if (ki >= 0 && !kit) usage();
  let n = 1;                                          // the canvas is i1; the kit's t0/i0 keys follow it
  const body = kit ? kit.html.replace(/data-e='([tmi])0'/g, (_, k) => `data-e='${k}${++n}'`) : '';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const { annotate } = await import(path.join(here, '..', 'src', 'annotate.mjs'));   // the same output `keys` writes
  fs.writeFileSync(dest, annotate(`<!DOCTYPE html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root { --ink: #1c1b19; --muted: #6b675f; --paper: #fbfaf7; --accent: #2f5fd0; --radius: 14px; --max: 1080px; }
* { box-sizing: border-box; }
body { margin: 0; font: 17px/1.6 system-ui, sans-serif; color: var(--ink); background: var(--paper); }
main > * { padding: 72px max(20px, calc((100% - var(--max)) / 2)); }
h1, h2, h3 { line-height: 1.15; margin: 0 0 .5em; }
h1 { font-size: clamp(2.2rem, 6vw, 4rem); }
h2 { font-size: clamp(1.6rem, 4vw, 2.4rem); }
img { max-width: 100%; height: auto; border-radius: var(--radius); }
a { color: var(--accent); }
</style>
</head><body><main data-e="i1" data-e-list="" data-e-canvas="">${body}</main>
<script>if (/(?:^|;\\s*)ed=1/.test(document.cookie)) { var s = document.createElement('script'); s.src = '/editor.js'; s.defer = true; document.head.appendChild(s); }</script>
</body></html>
`));
  console.log('wrote', dest, '\nNext: list it under pages (or set newPages: true), sign in, and click the empty canvas.');
} else if (command === 'agent') {
  const [what, ...more] = rest, sites = rest.filter(a => !a.startsWith('--')), allow = rest.filter(a => a.startsWith('--allow=')).map(a => new URL('https://' + a.slice(8).replace(/^https:\/\//, '')).hostname);
  const plain = e => e.code === 'ERR_INVALID_URL' || /Invalid URL/.test(e.message) ? 'That is not a web address. Example: https://example.com' : e.message;
  const { service, serviceAt, check } = await import('../src/agent/service.mjs');
  try {
    if (what === 'install') {                          // starts by itself from now on (Mac)
      if (!sites[1]) usage();
      const r = await service().install(sites.slice(1), console.log, allow);
      console.log(`Handpress ${r.version} is running, and starts by itself when you log in.\nIt serves ${r.sites.join(' and ')}. Open the Agent panel there, in Chrome or Edge on this computer.\nYou can close this window. New versions: press Update in the panel. To remove it: npx handpress@latest disconnect`);
    } else if (what === 'status') {
      const r = await service().status();
      if (!r.installed) console.log(r.running ? 'Not installed. A helper is running in a Terminal window.' : 'Not installed.');
      else console.log(`${r.running?.service ? 'Running' : r.running ? 'Installed, but a helper in a Terminal window is running in its place' : 'Installed, but not running'}: Handpress ${r.version}${r.latest ? ` (${r.latest} is available: press Update in the Agent panel)` : r.latest === '' ? ', the newest version' : ''}\nServes: ${r.sites.join(', ')}\nLog: ${r.log}`);
    } else if (what === 'uninstall') {
      console.log(await service().uninstall() ? 'Removed. It no longer starts by itself. The tools and their sign-ins stay in the browser.' : 'There was nothing to remove.');
    } else if (what === 'run') await serviceAt(more[0]).run();      // what macOS starts
    else if (what === 'check') { await check(); process.exit(0); }    // a new version, before it is used
    else {
      if (!sites.length) usage();
      const { relay, PORT } = await import('../src/agent/relay.mjs');
      const { origins } = await relay({ sites, allow }).catch(async e => {
        if (e.code !== 'EADDRINUSE') throw e;
        throw new Error((await service().running())?.service ? 'It is already running by itself in the background. Nothing to do: open the Agent panel.' : `Port ${PORT} is in use. It is probably already running in another window.`);
      });
      console.log(`The Agent is ready for ${origins.join(' and ')}\nOpen the Agent panel there, in Chrome or Edge on this computer. Keep this window open; Ctrl+C stops it.`);
    }
  } catch (e) { console.error(plain(e)); process.exit(1); }
} else {
  usage();
}
