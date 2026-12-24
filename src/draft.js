/**
 * GET /api/draft?page=name.html: shows a page that is not published yet, for the editor's canvas.
 * The draft is in this browser only (localStorage), so this answer is the same for everyone and holds
 * nothing: its script puts the drafted page in its own place, with drafted styles and scripts in place of
 * the live ones. Without a draft of that page it goes to the real one.
 */
function show() {
  const q = new URLSearchParams(location.search).get('page') || '';
  if (!/^[a-z0-9_][\w-]*(\/[\w-]+)*\.html$/i.test(q)) return location.replace('/');
  const served = '/' + q.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, ''), base = location.origin + served;
  let d = {};
  try { d = JSON.parse(localStorage.getItem('ed-draft')) || {}; } catch { /* none, or storage is off */ }
  const made = d.made?.[q], files = {};
  for (const [p, f] of Object.entries(d.files || {})) if (p.startsWith(d.dir || '')) files['/' + p.slice((d.dir || '').length)] = f.content;
  (async () => {
    if (!made && !Object.keys(files).length) return location.replace((await fetch(served, { cache: 'no-store' })).ok ? served + location.hash : '/');
    const doc = new DOMParser().parseFromString(made ? made.html : await (await fetch(served, { cache: 'no-store' })).text(), 'text/html');
    const mine = (v, from) => { try { const u = new URL(v, from); return u.origin === location.origin ? files[decodeURIComponent(u.pathname)] : null; } catch { return null; } };
    const blob = (type, s) => URL.createObjectURL(new Blob([s], { type }));
    const svg = (v, from) => /\.svg([?#]|$)/i.test(v) && mine(v, from) != null ? 'data:image/svg+xml,' + encodeURIComponent(mine(v, from)) : '';
    const css = (s, from) => s.replace(/url\(\s*(["']?)(?!data:|#)([^"')]+)\1\s*\)/g, (all, _, v) => { try { return `url("${svg(v, from) || new URL(v, from).href}")`; } catch { return all; } })
      .replace(/(@import\s+)(["'])([^"']+)\2/g, (all, a, _, v) => { try { return `${a}"${new URL(v, from).href}"`; } catch { return all; } });
    for (const [sel, a] of [['link[rel~="stylesheet"][href]', 'href'], ['script[src]', 'src'], ['img[src]', 'src']]) for (const n of doc.querySelectorAll(sel)) {
      const v = n.getAttribute(a), s = mine(v, base);
      if (a === 'href' && (s != null || Object.keys(files).some(p => p.endsWith('.svg')))) {
        const from = new URL(v, base);
        if (from.origin === location.origin) n.setAttribute(a, blob('text/css', css(s ?? await (await fetch(from)).text(), from)));
      } else if (n.tagName === 'SCRIPT' && s != null) n.setAttribute(a, blob('text/javascript', s));
      else if (n.tagName === 'IMG' && svg(v, base)) n.setAttribute(a, svg(v, base));
    }
    if (!doc.querySelector('base')) { const b = doc.createElement('base'); b.href = base; doc.head.prepend(b); }
    doc.querySelectorAll('noscript').forEach(n => n.remove());      // it was read without scripts, so what is inside would show
    // Not document.write: Chrome drops the scripts of a page written after loading. So they are run here, in a page's order.
    const all = [...doc.querySelectorAll('script')], late = s => s.type === 'module' || (s.src && s.defer);
    document.replaceChild(document.adoptNode(doc.documentElement), document.documentElement);
    for (const old of [...all.filter(s => !late(s)), ...all.filter(late)]) {
      const s = document.createElement('script');
      for (const a of old.attributes) s.setAttribute(a.name, a.value);
      s.textContent = old.textContent; s.async = old.async && old.hasAttribute('async');
      await new Promise(ok => { if (s.src && !s.async) { s.onload = s.onerror = ok; old.replaceWith(s); } else { old.replaceWith(s); ok(); } });
    }
    document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true })); dispatchEvent(new Event('load'));
  })();
}
// __name: Wrangler's bundler puts calls to it into functions; in the browser it must exist.
export const draftPage = () => new Response(`<!DOCTYPE html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Draft</title><script>var __name = f => f;addEventListener('load', ${show}, { once: true })</script>`,
  { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
