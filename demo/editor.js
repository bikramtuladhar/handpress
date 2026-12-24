/* ==========================================================================
   Edit-in-place for static sites: the browser half.

   Load it only for signed-in editors (see README — one line in your own JS,
   guarded by the "ed" cookie). Visitors never download it.

   How it works: it fetches the page's SOURCE through /api/file and keeps it as
   a second, script-free DOM. Every change is an "op" (set text, set attribute,
   insert after, move, delete, …) applied to the live page (so the editor sees
   it) and to that source DOM (so what gets saved is clean HTML, not whatever
   the site's own JavaScript did to the page at runtime). Elements are matched
   by the data-e keys that annotate.mjs adds.

   Ops are kept in localStorage until Save, so unsaved edits survive Preview,
   going to another page and reloading. On load they're replayed. Undo moves
   the last op to a redo stack and replays; Redo moves it back. Save replays
   each edited page's ops onto its current source: one commit through /api/save.

   Per-site quirks go in window.EDITOR_HOOKS (see README), not in here.
   ========================================================================== */
(function () {
  'use strict';

  var TEXT_ONLY = false;   // this page is generated (a translation): words can change, structure cannot
  var PAGES = [];          // from /api/config (plus pages made here, with newPages on)
  var CFG_PAGES = [], NEW_PAGES = false, DRAFTS = false, TEXT_PAGES = [];
  function isTextPage(p) { return TEXT_PAGES.some(function (t) { return t === p || (/\/\*$/.test(t) && p.indexOf(t.slice(0, -1)) === 0); }); }
  var DATA_FILES = {};     // from /api/config: { 'path/to/data.js': 'label shown in the panel' }
  var GLOBAL_BLOCKS = [];  // selectors of blocks shared by every page (header, footer, …)
  var UPLOAD_DIR = 'uploads';
  var HOOKS = window.EDITOR_HOOKS || {};
  // Parts of pages your JS draws from a data file: [selector, data file, dotted path, label].
  // While editing, each gets an edit button, and when it has one child element per list item,
  // handles on every item (move, duplicate, edit, remove) and “+ Add”.
  var DATA_REGIONS = HOOKS.dataRegions || [];
  // "+ Add" → new blocks: [label, html]. {k} becomes a fresh key.
  var BLOCKS = HOOKS.blocks || [
    ['Paragraph', '<p data-e="{k}">New paragraph</p>'],
    ['Heading', '<h3 data-e="{k}">New heading</h3>'],
    ['Button link', '<a class="button" href="#" data-e="{k}">New button</a>']
  ];
  var FONTS = HOOKS.fonts || [['Default', ''], ['Serif', 'Georgia, serif'], ['Sans-serif', 'system-ui, sans-serif'],
    ['Monospace', 'ui-monospace, monospace']];
  // The page's own web fonts are offered, too, unless the site names its fonts itself.
  function fontList() {
    var out = FONTS.slice();
    if (!HOOKS.fonts && document.fonts) document.fonts.forEach(function (f) {
      var n = f.family.replace(/["']/g, '');
      if (!out.some(function (o) { return o[0] === n; })) out.push([n, '"' + n + '", sans-serif']);
    });
    return out;
  }
  var SIZES = [['Default', ''], ['Small', '0.85em'], ['Large', '1.25em'], ['Larger', '1.6em'], ['Huge', '2.2em']];
  // The Guide, per page: { 'index.html': [[tip, selector for “Show me”], …] }. Opens by itself the first
  // time each page is edited.
  var GUIDE = HOOKS.guide || {};
  var ON_DRAFT = location.pathname === '/api/draft', PAGE = ON_DRAFT ? new URLSearchParams(location.search).get('page') || 'index.html' : pageFile(location.pathname);
  var DRAFT_KEY = 'ed-draft', CLIP_KEY = 'ed-clip', AI_KEY = 'ed-ai', PAGES_KEY = 'ed-pages';
  // The AI assistant (through the back end, or OpenRouter straight from the browser). Per-site extras in
  // window.EDITOR_HOOKS.ai: { context: brand-voice notes, provider: 'openrouter'|'opencode'|…,
  // model: that provider's default model id, actions: [[label, instruction], …] }.
  var AI_HOOKS = HOOKS.ai || {};

  var src = null, srcSha = null;              // this page's source DOM + the sha it came from
  var maxKey = { '': 0, g: 0 };              // highest key number per prefix: '', 'g', or a component's 'name.'
  var dirtyUnits = new Map();                 // text key → the element typed into, since the last sync
  var data = {};                              // path → { obj, sha, prefix, open, templates }
  var editing = false, busy = false, syncTimer = 0;
  var draft = readDraft();                    // { seq, pages: {page: [op]}, global: [op], comps: [op], data: {path: {obj, sha, prefix, n}},
                                              //   redo: [{op, page} | {data…}], hist: [{file, seq, before, sha, prefix}] (data undo) }

  // In the workspace (see openShell) this copy runs inside the page's frame and draws its panels in the window around it.
  var shell = null;
  try { if (window.name === 'ed-canvas' && parent !== window) shell = parent.edShell || null; } catch (e) { /* framed by another site */ }
  var UI = shell ? parent.document : document;

  var $ = function (s, c) { return (c || document).querySelector(s); };
  var $$ = function (s, c) { return Array.prototype.slice.call((c || document).querySelectorAll(s)); };

  function pageFile(path) {
    var p = decodeURIComponent(path).replace(/^\/+/, '');   // the whole path: /ne/about is ne/about.html, not about.html
    if (!p || /\/$/.test(p)) p += 'index.html';
    return /\.html$/.test(p) ? p : p + '.html';
  }
  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'on') Object.keys(attrs.on).forEach(function (ev) { el.addEventListener(ev, attrs.on[ev]); });
      else if (k in el && k !== 'list') el[k] = attrs[k];
      else el.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c || c === '') el.append(c); });
    return el;
  }
  function keyOf(el) { return el.getAttribute('data-e'); }
  // Shared components: an element with data-component="name" is one copy of a block that appears
  // on many pages, or many times on one page. Keys inside it are "name.t3": every copy carries the
  // same keys, and an edit to any copy is applied to all of them, on every page.
  var COMP_KEY = /^([a-z][a-z0-9-]*)\.([tmi])(\d+)$/;
  function compOf(k) { var m = k && COMP_KEY.exec(k); return m ? m[1] : null; }
  function kindOf(k) { var m = COMP_KEY.exec(k); return m ? m[2] : (k || '').replace(/^g/, '').charAt(0); }
  function byKey(d, k) { return d && k ? d.querySelector('[data-e="' + k + '"]') : null; }
  function allByKey(d, k) { return d && k ? Array.prototype.slice.call(d.querySelectorAll('[data-e="' + k + '"]')) : []; }
  // A copy's outer element may also be keyed as an item of a list in its page: that key is the page's.
  function rootless(n) {
    var c = n.cloneNode(true);
    if (!compOf(c.getAttribute('data-e'))) c.removeAttribute('data-e');
    $$('[aria-current]', c).forEach(function (a) { a.removeAttribute('aria-current'); });   // set per page by fixNav
    return c.outerHTML;
  }
  function compsIn(d, name) { return d ? Array.prototype.slice.call(d.querySelectorAll('[data-component="' + name + '"]')) : []; }
  function srcEl(k) { return byKey(src, k); }
  function liveEl(k) { return byKey(document, k); }
  function parseHtml(text) { return new DOMParser().parseFromString(text, 'text/html'); }
  function serialize(d) { return '<!DOCTYPE html>' + d.documentElement.outerHTML; } // same output as scripts/annotate.mjs
  function fragments(d, html) { var t = d.createElement('template'); t.innerHTML = html; return Array.prototype.slice.call(t.content.children); }
  function safeUrl(u) { return !/^\s*(javascript|data|vbscript):/i.test(u); }

  async function api(path, body) {
    var r = await fetch('/api/' + path, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { cache: 'no-store' });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) throw Object.assign(new Error(d.error || 'Error ' + r.status), { status: r.status });
    return d;
  }
  // The site uses clean URLs (/about), Apache maps them to the files (about.html).
  function servedUrl(path) { return '/' + path.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, ''); }
  function pageOfHref(href, page) {
    try { var u = new URL(href, location.origin + '/' + (page || PAGE)); return u.origin === location.origin ? pageFile(u.pathname) : ''; } catch (e) { return ''; }
  }
  // A build may re-stamp asset links (app.js?v=…) after a save: that is still the same page.
  function sameFile(a, b) { var n = function (s) { return s.replace(/\?v=\w+(?=")/g, '').trim(); }; return n(a) === n(b); }
  function fetchServed(path) {
    return fetch(servedUrl(path) + (path.indexOf('?') < 0 ? '?' : '&') + 'v=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.text(); });
  }

  /* ------------------------------------------------------------- drafts */
  function readDraft() {
    try { var d = JSON.parse(localStorage.getItem(DRAFT_KEY)); if (d && d.pages) { d.redo = d.redo || []; d.hist = d.hist || []; d.comps = d.comps || []; d.made = d.made || {}; d.files = d.files || {}; return d; } } catch (e) { /* none or unreadable */ }
    return noDraft();
  }
  // made: whole pages that wait in this browser: new ones, and ones taken over from Claude: page → { html, sha, seq, isNew }.
  // Edits on top of them are ordinary ops. files: other files from Claude: repository path → { content, sha }.
  function noDraft() { return { seq: 0, pages: {}, global: [], comps: [], data: {}, redo: [], hist: [], made: {}, files: {} }; }
  function newDrafts() { return Object.keys(draft.made).filter(function (p) { return draft.made[p].isNew; }); }
  function isDrafted(p) { return !!draft.made[p] || Object.keys(draft.files).length > 0; }
  function openUrl(p) { return isDrafted(p) ? '/api/draft?page=' + encodeURIComponent(p) : servedUrl(p); }
  function writeDraft() {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); return true; }
    catch (e) { refreshBar('Too big to keep as a draft (large images?). Save soon, or it is lost on reload.'); }
  }
  // New images wait for Save in IndexedDB (localStorage holds only ~5 MB): path → { path, type, b64 }.
  var ups = {};
  function idb(mode, fn, db) {
    return new Promise(function (ok, no) {
      var r = indexedDB.open(db || 'ed-uploads', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('u'); };
      r.onerror = function () { no(r.error); };
      r.onsuccess = function () {
        var tx = r.result.transaction('u', mode), out = fn(tx.objectStore('u'));
        tx.oncomplete = function () { r.result.close(); ok(out && out.result); };
        tx.onerror = function () { no(tx.error); };
      };
    });
  }
  function loadUploads() {
    return idb('readonly', function (st) { return st.getAll(); })
      .then(function (all) { (all || []).forEach(function (u) { ups[u.path] = u; }); }, function () { /* no IndexedDB */ });
  }
  function upload(path) { return ups[path]; }
  function liveUrl(v) { var u = v && upload(v); return u ? 'data:' + u.type + ';base64,' + u.b64 : v; }
  function liveCss(v) { return String(v).replace(/url\((["']?)\/?([^)"']+)\1\)/g, function (all, q, p) { return upload(p) ? 'url("' + liveUrl(p) + '")' : all; }); }
  function fixUploads() {                             // pages drawn from data point at not-yet-uploaded files
    $$('img[src^="' + UPLOAD_DIR + '/"], a[href^="' + UPLOAD_DIR + '/"], audio[src^="' + UPLOAD_DIR + '/"], source[src^="' + UPLOAD_DIR + '/"]').forEach(function (n) {
      var a = n.tagName === 'A' ? 'href' : 'src', v = n.getAttribute(a);
      if (upload(v)) n.setAttribute(a, liveUrl(v));
    });
  }
  function listFor(op, page) {
    if (compOf(op.k)) return draft.comps;
    if (op.k && op.k.charAt(0) === 'g') return draft.global;
    page = page || PAGE;
    return (draft.pages[page] = draft.pages[page] || []);
  }
  function isGlobal(op) { var l = listFor(op); return l === draft.global || l === draft.comps; }  // shared by every page
  function opsFor(page) {                               // a drafted page already has the shared edits from before it was made
    var from = (draft.made[page] || {}).seq || 0;
    return (draft.pages[page] || []).concat(draft.global.concat(draft.comps).filter(function (op) { return op.seq > from; })).sort(function (a, b) { return a.seq - b.seq; });
  }
  function touchedComps() {
    var seen = {};
    draft.comps.forEach(function (op) { seen[compOf(op.k)] = true; });
    return Object.keys(seen);
  }
  function pending() {
    var n = draft.global.length + draft.comps.length + Object.keys(draft.made).length + Object.keys(draft.files).length;
    Object.keys(draft.pages).forEach(function (p) { n += draft.pages[p].length; });
    Object.keys(draft.data).forEach(function (p) { n += draft.data[p].n || 0; });
    return n;
  }
  function editedPages() {
    return Object.keys(draft.pages).filter(function (p) { return draft.pages[p].length && !draft.made[p]; }).concat(Object.keys(draft.made));
  }

  // Apply a change to the source DOM and the live page, then remember it.
  function commit(op, skipLive) {
    apply(op, src, skipLive ? null : document);
    record(op);
  }
  function record(op) {
    var list = listFor(op);
    op.seq = ++draft.seq;
    op.at = Date.now();
    if (list === draft.comps) op.page = PAGE;           // the page whose copy is the reference at Save
    var i = op.id ? list.findIndex(function (o) { return o.id === op.id; }) : -1;
    if (op.burst) {                                    // dragging a slider is one step; the next change is its own
      var prev = list[list.length - 1];
      i = prev && prev.id === op.id && op.at - prev.at < 1200 ? list.length - 1 : -1;
    }
    if (i >= 0) list.splice(i, 1);
    list.push(op);
    draft.redo = [];
    writeDraft();
    refreshBar();
    soonLayers();
  }

  // op.t: text | attr | link | img | after | in | replace | move | del | head | select. Returns false if its target is gone.
  // An op on a shared component's key is applied to every copy of it in the document. The copies are
  // found before any is changed, so an op that replaces its own target still reaches each copy once.
  function apply(op, S, L) {
    if (!compOf(op.k)) return applyTo(op, S, L, byKey(S, op.k), byKey(L, op.k));
    var ss = allByKey(S, op.k), ls = allByKey(L, op.k);
    if (!ss.length) return false;
    ss.forEach(function (s, i) { applyTo(op, S, L, s, ls[i] || null); });
    return true;
  }
  function applyTo(op, S, L, s, l) {
    if (op.k && !s) return false;
    switch (op.t) {
      case 'text':
        s.innerHTML = op.html;
        if (l) { l.innerHTML = op.html; l.edReady = true; }
        if (HOOKS.syncUnit) HOOKS.syncUnit(s, l);        // per-site fix-ups (see README)
        break;
      case 'attr':
        [s, l].forEach(function (n, live) {
          if (n) Object.keys(op.a).forEach(function (a) {
            if (op.a[a] == null) n.removeAttribute(a); else n.setAttribute(a, !live ? op.a[a] : a === 'src' ? liveUrl(op.a[a]) : a === 'style' ? liveCss(op.a[a]) : op.a[a]);
          });
        });
        break;
      case 'link':
        [s, l].forEach(function (n) {
          var a = n && anchorAt(n, op.i);
          if (!a) return;
          a.setAttribute('href', op.href);
          if (op.blank) { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener'); }
          else { a.removeAttribute('target'); a.removeAttribute('rel'); }
        });
        break;
      case 'img':                                      // every copy of the old picture in this section is replaced
        [[S, s], [L, l]].forEach(function (p, live) {
          var d = p[0], n = p[1];
          if (!d || !n) return;
          var url = live ? liveUrl(op.path) : op.path;
          var scope = n.closest('section, header, footer, main, figure') || d.body;
          $$('img', scope).forEach(function (im) {
            if (im.getAttribute('src') !== op.old && im !== n) return;
            im.setAttribute('src', url);
            im.removeAttribute('srcset');
            if (op.w && im.hasAttribute('width')) { im.setAttribute('width', op.w); im.setAttribute('height', op.h); }
          });
          $$('a', scope).forEach(function (a) {
            if (a.getAttribute('href') !== op.old) return;
            a.setAttribute('href', url);
            if (a.hasAttribute('data-label')) a.setAttribute('data-label', op.path.split('/').pop());
          });
        });
        break;
      case 'after': case 'before': case 'in': case 'replace': {          // new blocks after / inside / instead of op.k
        var nodes = fragments(S, op.html);
        nodes.forEach(noteKeys);
        var lns = l ? nodes.map(function (n) {
          var ln = document.importNode(n, true);
          [ln].concat($$('img', ln)).forEach(function (im) { if (im.tagName === 'IMG') im.setAttribute('src', liveUrl(im.getAttribute('src'))); });
          return ln;
        }) : [];
        place(s, op.t, nodes);
        if (l) { place(l, op.t, lns); lns.forEach(prepTree); }
        break;
      }
      case 'move':
        [s, l].forEach(function (n) {
          if (!n) return;
          var sib = siblings(n)[siblings(n).indexOf(n) + op.dir];
          if (sib) { if (op.dir < 0) sib.before(n); else sib.after(n); }
        });
        break;
      case 'put':                                        // drag and drop: next to, or into, another block
        if (![[S, s], [L, l]].every(function (p, live) {
          if (!p[0] || !p[1]) return !!live;
          var root = compOf(op.k) ? p[1].closest('[data-component]') : p[0], ref = root && byKey(root, op.ref);
          if (!ref || p[1].contains(ref)) return !!live;
          place(ref, op.how, [p[1]]);
          return true;
        })) return false;
        break;
      case 'at':                                         // an attribute of the block or of what is inside it
        [s, l].forEach(function (n) {
          if (n) holders(n, op.attr).forEach(function (x) { if (x.getAttribute(op.attr) === op.old) x.setAttribute(op.attr, op.v); });
        });
        break;
      case 'css':                                        // phone-only styles, kept in the page's head
        [S, L].forEach(function (d) { if (d) writePhone(d, op.k, op.css); });
        break;
      case 'del':
        s.remove();
        if (l && l !== s) l.remove();
        break;
      case 'head': {
        var m = S.querySelector(op.sel);
        if (!m) return false;
        if (op.sel === 'title') { m.textContent = op.v; if (L) L.title = op.v; } else m.setAttribute('content', op.v);
        break;
      }
      case 'yt':                                         // a YouTube player written into the page
        [s, l].forEach(function (n) {
          var f = n && videos(n)[op.i];
          if (!f) return;
          if (f.tagName === 'IFRAME') {
            f.setAttribute('src', f.getAttribute('src').replace(/(\/embed\/)[\w-]{11}/, '$1' + op.vid));
            if (op.title) f.setAttribute('title', op.title);
            return;
          }
          f.setAttribute('data-yt-id', op.vid);
          f.setAttribute('data-yt-title', op.title);
          $$('img', f).forEach(function (im) { im.setAttribute('src', 'https://i.ytimg.com/vi/' + op.vid + '/hqdefault.jpg'); });
        });
        break;
      case 'clip':                                       // a track's preview clip (null: no clip, button removed)
        [s, l].forEach(function (n, live) {
          var b = n && players(n)[op.i];
          if (!b) return;
          if (!op.path) return b.remove();
          var t = b.tagName === 'AUDIO' && !b.hasAttribute('src') && $('source', b), v = live ? liveUrl(op.path) : op.path;
          if (t) { t.setAttribute('src', v); t.removeAttribute('type'); }
          else b.setAttribute(b.tagName === 'AUDIO' ? 'src' : 'data-audio', v);
          if (live && b.load) b.load();
        });
        break;
      case 'select':
        [S, L].forEach(function (d) {
          var sel = d && d.getElementById(op.sel);
          if (!sel) return;
          var ws = sel.firstChild && sel.firstChild.nodeType === 3 ? sel.firstChild.data : '';   // keep the source indented
          var end = sel.lastChild && sel.lastChild.nodeType === 3 ? sel.lastChild.data : '';
          sel.textContent = '';
          op.options.forEach(function (o) { var opt = d.createElement('option'); opt.value = o[0]; opt.textContent = o[1]; sel.append(ws, opt); });
          sel.append(end);
        });
        break;
    }
    return true;
  }
  function place(n, how, nodes) { n[{ after: 'after', before: 'before', 'in': 'append', replace: 'replaceWith' }[how]].apply(n, nodes); }
  function anchors(el) { return [el.closest('a')].concat($$('a', el)).filter(Boolean); }
  function anchorAt(el, i) { return anchors(el)[i]; }
  function noteKeys(root) {
    [root].concat($$('[data-e]', root)).forEach(function (n) {
      var m = /^(g?|[a-z][a-z0-9-]*\.)[tmi](\d+)$/.exec(n.getAttribute('data-e') || '');
      if (m) maxKey[m[1]] = Math.max(maxKey[m[1]] || 0, +m[2]);
    });
  }

  /* ---------------------------------------------------------- workspace */
  // The editor is a workspace, laid out like a design tool: the page sits in a frame in the middle (at a
  // real desktop, tablet or phone width, scaled to fit), pages, layers and blocks are on the left, and
  // the properties of the selection on the right. Under 900 px the side panels become sheets, opened
  // from a tab bar at the bottom. Two copies of this file run: the one in the window only builds the
  // frame around the page (openShell); the one inside the page's frame is the editor, and draws its
  // panels into the window. Where a site forbids being framed, the editor runs in the page itself, with
  // the same panels and one bar at the bottom.
  var DEVICES = { desktop: 0, tablet: 820, phone: 390 };
  function openShell() {
    var root = document.documentElement, S = window.edShell = { device: 'desktop', auto: true, zoom: 0, z: 1, tab: 'layers', open: {} };
    var frame = S.frame = h('iframe', { title: 'The page you are editing', src: location.pathname + location.search + location.hash });
    frame.name = 'ed-canvas';
    S.board = h('div', { className: 'ed-board' }, [frame]);
    S.root = h('div', { className: 'ed-shell ed-wait', 'data-ed-ui': '' }, [
      S.top = h('div', { className: 'ed-top' }, [h('span', { className: 'ed-status', textContent: 'Loading…' })]),
      S.left = h('div', { className: 'ed-side ed-left' }),
      S.stage = h('div', { className: 'ed-stage' }, [S.board]),
      S.right = h('div', { className: 'ed-side ed-right' }),
      S.nav = h('nav', { className: 'ed-nav', 'aria-label': 'Panels' }),
      h('button', { type: 'button', className: 'ed-sheet-x', textContent: 'Close panel', on: { click: function () { S.sheet(''); } } })
    ]);
    S.narrow = function () { return innerWidth < 900; };
    S.sheet = function (name) {                            // which panel is open on a narrow window: left, right or none
      if (!S.narrow()) name = '';
      S.root.setAttribute('data-sheet', name || '');
      S.layout();
      if (S.onSheet) S.onSheet();
    };
    S.layout = function () {
      if (S.auto) S.device = innerWidth < 600 ? 'phone' : S.narrow() ? 'tablet' : 'desktop';
      var small = innerWidth < 600 && S.device === 'phone';  // on a phone, the page is as wide as the phone
      var bare = small || (S.root.classList.contains('ed-previewing') && S.device === 'desktop'), pad = bare ? 0 : S.narrow() ? 10 : 20;
      var aw = S.stage.clientWidth - pad * 2, ah = S.stage.clientHeight - pad * 2;
      if (aw < 50 || ah < 50) return;
      var w = small ? aw : DEVICES[S.device] || (bare ? aw : Math.max(1280, aw));
      var z = S.z = bare ? 1 : S.zoom || Math.min(1, aw / w), tall = ah / z;
      if (small) tall = ah; else if (S.device === 'phone') tall = Math.min(tall, 844); else if (S.device === 'tablet' && !S.auto) tall = Math.min(tall, 1180);
      frame.style.cssText = 'width:' + w + 'px;height:' + tall + 'px;transform:scale(' + z + ')';
      if (S.over) S.over.style.cssText = frame.style.cssText;
      S.board.style.cssText = 'width:' + w * z + 'px;height:' + tall * z + 'px';
      S.stage.style.padding = pad + 'px';
      try { frame.contentDocument.documentElement.style.setProperty('--ed-z', 1 / z); } catch (e) { /* not there yet */ }
      if (S.onLayout) S.onLayout();
    };
    frame.addEventListener('load', function () {
      var at = null;
      try { at = frame.contentDocument && frame.contentWindow.location; } catch (e) { /* another site, or refused */ }
      if (!at || at.protocol === 'about:') {               // the site forbids frames (X-Frame-Options, CSP): edit in the page
        S.root.remove(); delete window.edShell;
        root.classList.remove('ed-shell-on');
        return boot();
      }
      history.replaceState(history.state, '', at.pathname + at.search + at.hash);   // a reload comes back to this page
      document.title = frame.contentDocument.title;
      S.layout();
    });
    // The page's own copy handles every key, wherever the focus is.
    addEventListener('keydown', function (e) {
      var mod = e.metaKey || e.ctrlKey, w = frame.contentWindow;
      if (e.key === 'Escape') closeMenu();
      if (e.target.closest('input, textarea, select, dialog, .ed-menu') && !(mod && e.key === 's')) return;
      if (w && w.edKey) w.edKey(e);
    }, true);
    addEventListener('pointerdown', function (e) { if (!e.target.closest('.ed-menu')) closeMenu(); }, true);
    S.stage.addEventListener('pointerdown', function (e) { if (e.target === S.stage && S.clear) S.clear(); });
    S.stage.addEventListener('wheel', S.wheel = function (e) {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      S.setZoom(Math.max(.25, Math.min(2, S.z * Math.exp(-e.deltaY / 300))));
    }, { passive: false });
    S.setZoom = function (z) { S.zoom = z; S.layout(); };
    S.setDevice = function (d) { S.auto = false; S.device = d; S.zoom = 0; S.layout(); };
    root.classList.add('ed-shell-on');
    document.body.append(S.root);
    new ResizeObserver(S.layout).observe(S.stage);
  }
  async function start() {
    var bar = false;
    try { bar = !!localStorage.getItem('ed-compact'); } catch (e) { /* storage off */ }   // set it to edit without a frame (the tests do)
    if (!ON_DRAFT && isDrafted(PAGE)) return location.replace(openUrl(PAGE) + location.hash);
    if (shell || bar || parent !== window) return boot();
    try { await api('config'); } catch (e) { return; }      // not an editable site, or the API is not reachable
    openShell();
  }

  /* Icons: 16 × 16 strokes. */
  var ICONS = {
    refresh: 'M13 8a5 5 0 1 1-1.600-3.670M13 2.500v2.700h-2.700',
    clock: 'M8 2.500a5.500 5.500 0 100 11 5.500 5.500 0 000-11zM8 5v3.200l2.200 1.300',
    menu: 'M3 4.5h10M3 8h10M3 11.5h10', select: 'M4 2.5l8.5 5-3.8 1-1.9 3.6z', text: 'M3.5 4.5v-1h9v1M8 3.5v9M6.3 12.5h3.4',
    image: 'M2.5 3h11v10h-11zM2.8 11l3.2-3.4 2.4 2.3 1.8-1.7 3 2.8M10.4 5.6v.1', box: 'M5 2v12M11 2v12M2 5h12M2 11h12',
    sliders: 'M2.5 5h6M11.5 5h2M10 3.5v3M2.5 11h2M7.5 11h6M6 9.500v3',
    section: 'M2.5 5.5h11v5h-11zM4 2.5h8M4 13.5h8', form: 'M2.5 2.5h11v3h-11zM2.5 7.5h11v3h-11zM2.5 13h5', plus: 'M8 3v10M3 8h10',
    desktop: 'M2 3h12v8H2zM6 13.5h4', tablet: 'M3.5 2h9v12h-9zM7.5 12h1', phone: 'M5 2h6v12H5zM7.5 12h1',
    undo: 'M6 3L3 6l3 3M3 6h6.5a3.5 3.5 0 010 7H7', redo: 'M10 3l3 3-3 3M13 6H6.5a3.5 3.5 0 000 7H9', spark: 'M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z',
    caret: 'M6 4l4 4-4 4', eye: 'M1.8 8S4 4 8 4s6.2 4 6.2 4S12 12 8 12 1.8 8 1.8 8zM8 6.6a1.4 1.4 0 100 2.8 1.4 1.4 0 000-2.8z', off: 'M2.5 2.5l11 11M6 4.3A6 6 0 018 4c4 0 6.2 4 6.2 4a11 11 0 01-1.6 2M4 5.4A11 11 0 001.8 8S4 12 8 12c.8 0 1.5-.2 2.2-.4',
    link: 'M7 9a2.5 2.5 0 003.6 0l2-2A2.5 2.5 0 009 3.400l-.8.8M9 7a2.500 2.500 0 00-3.600 0l-2 2A2.500 2.500 0 007 12.600l.8-.8', go: 'M6 3.500h6.500V10M12.500 3.500l-8 8', up: 'M8 13V3M4 7l4-4 4 4', down: 'M8 3v10M4 9l4 4 4-4',
    parent: 'M3 13h5.500V4M5 7l3.500-3.500L12 7', copy: 'M5.500 5.500h8v8h-8zM3 10.500h-.500v-8h8V3', trash: 'M3 4.500h10M6.500 4.500v-2h3v2M4.500 4.500l.5 9h6l.5-9', list: 'M6 4h7.500M6 8h7.500M6 12h7.500M2.800 4h.1M2.800 8h.1M2.800 12h.1', page: 'M4 2h5.500L12.500 5v9H4zM9.500 2v3h3', dots: 'M3.500 8h.1M8 8h.1M12.500 8h.1'
  };
  function ico(name) { return h('span', { className: 'ed-i', 'aria-hidden': 'true', innerHTML: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="' + ICONS[name] + '"/></svg>' }); }
  function itool(icon, label, title, fn, keepFocus) {       // an icon button; its name is there for screen readers
    var b = tool('', title, fn, keepFocus);
    b.classList.add('ed-btn--i');
    b.append(ico(icon), h('span', { className: 'ed-vh', textContent: label }));
    return b;
  }

  /* A small menu at a point: [label, what it does, shortcut] rows, null for a line. */
  function closeMenu() { $$('.ed-menu', UI).forEach(function (n) { n.remove(); }); }
  function menu(x, y, rows, top, clear) {                 // clear: an element to keep in sight
    closeMenu();
    var m = h('div', { className: 'ed-menu', role: 'menu', 'data-ed-ui': '' }, rows.filter(function (r) { return r !== false; }).map(function (r) {
      return r ? h('button', { type: 'button', role: 'menuitem', on: { click: function () { closeMenu(); r[1](); } } }, [h('span', { textContent: r[0] }), r[2] && h('small', { textContent: r[2] })]) : h('hr');
    }));
    if (top) m.prepend(top, h('hr'));
    UI.body.append(m);
    var W = UI.defaultView;
    var w = m.offsetWidth, high = m.offsetHeight, maxX = W.innerWidth - w - 4, maxY = W.innerHeight - high - 4;
    x = Math.max(4, Math.min(x, maxX)); y = Math.max(4, Math.min(y, maxY));
    if (clear) {
      var b = clear.getBoundingClientRect(), a = toUI(b.left, b.top), z = toUI(b.right, b.bottom);
      if (x < z[0] && x + w > a[0] && y < z[1] && y + high > a[1]) {      // below it, above it, beside it, or at the window's edge
        if (z[1] + 14 <= maxY) y = z[1] + 14;
        else if (a[1] - high - 14 >= 4) y = a[1] - high - 14;
        else if (z[0] + 14 <= maxX) x = z[0] + 14;
        else if (a[0] - w - 14 >= 4) x = a[0] - w - 14;
        else x = maxX;
      }
    }
    m.style.left = x + 'px'; m.style.top = y + 'px';
    $('button, select', m).focus({ preventScroll: true });
  }
  function toUI(x, y) {                                 // a point in the page → the same point in the window
    if (!shell) return [x, y];
    var r = shell.frame.getBoundingClientRect();
    return [r.left + x * shell.z, r.top + y * shell.z];
  }
  /* The right-click menu's style controls: for a block, or for the words selected in it. */
  var LOOK_KEY = 'ed-look';
  var TEXT_LOOK = ['font-family', 'font-size', 'font-weight', 'font-style', 'text-decoration-line', 'text-transform', 'letter-spacing', 'color', 'background-color'];
  var BLOCK_LOOK = TEXT_LOOK.concat(['line-height', 'text-align', 'border', 'border-radius', 'box-shadow', 'opacity', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left']);
  function lookCopied() { try { return JSON.parse(localStorage.getItem(LOOK_KEY)); } catch (e) { return null; } }
  // Something to style: read a value, set some. Words become <span data-s>, made at the first change.
  function lookOf(el, range) {
    var spans = null, str = range && range.toString();
    function first() { var n = spans ? spans[0] : range ? range.startContainer : el; return n.nodeType === 1 ? n : n.parentElement; }
    function mark() {
      if (spans) return;
      spans = $$('[data-s]', el).filter(function (n) { return n.textContent === str && range.intersectsNode(n); }).slice(0, 1);
      if (!spans.length) spans = markWords(el, range);
      if (!spans.length) return void (spans = null);
      var last = spans[spans.length - 1];
      range.setStart(spans[0], 0); range.setEnd(last, last.childNodes.length);
      str = range.toString();
    }
    return {
      now: function (p) { return getComputedStyle(first()).getPropertyValue(p); },
      own: function (p) {
        if (!range) return styleOf(el, p);
        var n = first().closest('[data-s]');
        return n && el.contains(n) ? n.style.getPropertyValue(p) : '';
      },
      base: function () { mark(); return parseFloat(getComputedStyle((spans ? spans[0] : el).parentElement).fontSize); },
      set: function (css) {
        if (!range) { setStyle(el, css); return; }
        mark();
        (spans || []).forEach(function (n) {
          Object.keys(css).forEach(function (p) {
            var v = cleanCss(css[p]);
            [n].concat($$('[data-s]', n)).forEach(function (x) { x.style.removeProperty(p); });
            if (v) n.style.setProperty(p, v);
          });
        });
        markDirty(el); syncUnits(); drawFrame();
      },
      clear: function () {
        if (range) { mark(); (spans || []).forEach(function (n) { [n].concat($$('[data-s]', n)).forEach(function (x) { x.removeAttribute('style'); }); }); markDirty(el); syncUnits(); return; }
        if (kindOf(keyOf(el)) === 't' && $('[data-s]', el)) { $$('[data-s]', el).forEach(function (n) { n.removeAttribute('style'); }); markDirty(el); syncUnits(); }
        if (phoneMode()) commit({ t: 'css', k: keyOf(el), css: {} }); else commit({ t: 'attr', k: keyOf(el), a: { style: null } });
        drawFrame();
      },
      words: function () {                              // select them again, for what works on a selection
        window.focus(); el.focus({ preventScroll: true });
        var s = getSelection(); s.removeAllRanges(); s.addRange(range);
      }
    };
  }
  function copyLook(el, look, words) {
    var css = {}, own = srcEl(keyOf(el)).style, text = words || kindOf(keyOf(el)) === 't';
    (words ? TEXT_LOOK : BLOCK_LOOK).forEach(function (p) {
      var v = words ? look.own(p) : own.getPropertyValue(p);
      if (!v && text && /^(font-|text-transform|letter-spacing|color)/.test(p)) v = p === 'color' ? siteColour(look.now(p)) : look.now(p);
      if (v) css[p] = v;
    });
    try { localStorage.setItem(LOOK_KEY, JSON.stringify(css)); } catch (e) { /* storage off */ }
    refreshBar('Style copied. Right-click something else and choose Paste style.');
  }
  function siteColour(c) {                              // the site's name for a colour, so it still follows the theme
    var probe = h('i'), hit = c;
    document.body.append(probe);
    siteColours().some(function (n) { probe.style.color = 'var(' + n + ')'; return getComputedStyle(probe).color === c && (hit = 'var(' + n + ')'); });
    probe.remove();
    return hit;
  }
  function pasteLook(look, words, el) {
    var css = {}, from = lookCopied() || {}, media = !words && kindOf(keyOf(el)) === 'm';
    (words ? TEXT_LOOK : BLOCK_LOOK).forEach(function (p) { if (!media || TEXT_LOOK.indexOf(p) < 0) css[p] = from[p] || ''; });
    look.set(css);
  }
  function lookStrip(el, look, words) {
    var kind = kindOf(keyOf(el)), text = words || kind === 't', later = 0, draws = [];
    function put(p, v) {
      var css = typeof p === 'string' ? {} : p;
      if (css !== p) css[p] = v;
      look.set(css);
      draws.forEach(function (d) { d(); });
      clearTimeout(later);
      later = setTimeout(function () { if (panel && pinned === el) openDesign(); }, 250);     // the panel shows the same values
    }
    function row(label, nodes) { return h('div', { className: 'ed-look', role: 'group', 'aria-label': label }, nodes); }
    function name(t) { return h('span', { textContent: t }); }
    function toggle(label, title, cls, on, flip) {
      var b = h('button', { type: 'button', className: cls || '', title: title, 'aria-label': title, textContent: label, on: { click: flip } });
      draws.push(function () { b.setAttribute('aria-pressed', String(on())); });
      return b;
    }
    // On, or back to how the site has it; `off` only when the site itself has it on.
    function flip(p, on, yes, off) { return function () { if (!on()) return put(p, yes); if (look.own(p)) put(p, ''); if (on()) put(p, off); }; }
    function step(label, read, write, by) {
      var box = h('input', { type: 'text', inputMode: 'numeric', 'aria-label': label, on: { change: function () { var v = parseFloat(box.value); if (v >= 0) write(v); else show(); } } });
      function show() { box.value = read(); }
      function go(d) { return function () { var v = +read() || 0; write(Math.max(0, v + d * by(v))); }; }
      box.addEventListener('keydown', function (e) { var d = { ArrowUp: 1, ArrowDown: -1 }[e.key]; if (d) { e.preventDefault(); go(d)(); } else if (e.key === 'Enter') { e.preventDefault(); box.blur(); } });
      draws.push(show);
      return h('span', { className: 'ed-step' }, [h('button', { type: 'button', textContent: '−', title: label + ': less', 'aria-label': label + ': less', on: { click: go(-1) } }), box, h('button', { type: 'button', textContent: '+', title: label + ': more', 'aria-label': label + ': more', on: { click: go(1) } })]);
    }
    function px(p) { return function () { return Math.round(parseFloat(look.now(p)) || 0); }; }
    function colours(label, p) {
      var any = h('input', { type: 'color', title: label + ': any colour', 'aria-label': label + ': any colour', on: { input: function () { put(p, any.value); } } });
      draws.push(function () { any.value = toHex(look.now(p)) || '#000000'; $$('[data-v]', box).forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-v') === look.own(p))); }); });
      var box = h('div', { className: 'ed-look ed-look--c', role: 'group', 'aria-label': label }, [name(label)].concat(siteColours().slice(0, 7).map(function (c) {
        return h('button', { type: 'button', title: c.replace(/^--/, ''), 'aria-label': label + ': ' + c.replace(/^--/, ''), 'data-v': 'var(' + c + ')', style: 'background:var(' + c + ')', on: { click: function () { put(p, 'var(' + c + ')'); } } });
      }), any, h('button', { type: 'button', className: 'ed-look__x', textContent: '×', title: label + ': back to the site’s own', 'aria-label': label + ': reset', on: { click: function () { put(p, ''); } } })));
      return box;
    }
    var bold = function () { return +look.now('font-weight') >= 600; }, slant = function () { return /italic|oblique/.test(look.now('font-style')); };
    function line(w) {                                  // underline and strike share one property
      function on() { return look.now('text-decoration-line').indexOf(w) >= 0; }
      return [on, function () {
        var v = look.now('text-decoration-line').replace('none', '').split(' ').filter(Boolean);
        put('text-decoration-line', (on() ? v.filter(function (x) { return x !== w; }) : v.concat(w)).join(' ') || 'none');
      }];
    }
    var under = line('underline'), strike = line('line-through');
    var font = text && h('select', { 'aria-label': 'Font', title: 'Font', on: { change: function () { put('font-family', font.value); } } });
    if (font) draws.push(function () {
      var own = look.own('font-family'), list = fontList();
      if (own && !list.some(function (o) { return o[1] === own; })) list = list.concat([[own.split(',')[0].replace(/["']/g, ''), own]]);
      font.replaceChildren.apply(font, list.map(function (o) { return h('option', { value: o[1], textContent: o[1] ? o[0] : 'Font: default', selected: o[1] === own }); }));
    });
    var align = words || kind === 'm' ? [] : [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']].map(function (a) {
      var on = function () { var v = look.now('text-align'); return (v === 'start' ? 'left' : v === 'end' ? 'right' : v) === a[0]; };
      var b = toggle('', 'Align: ' + a[1].toLowerCase(), 'ed-al ed-al--' + a[0], on, function () { put('text-align', look.own('text-align') === a[0] ? '' : a[0]); });
      b.append(h('i'), h('i'), h('i'));
      return b;
    });
    var caps = function () { return look.now('text-transform') === 'uppercase'; }, shade = function () { return look.now('box-shadow') !== 'none'; };
    var strip = h('div', { className: 'ed-looks' }, [
      h('p', { textContent: words ? 'Selected words: “' + words.slice(0, 28) + (words.length > 28 ? '…' : '') + '”' : layerName(el) }),
      !words && phoneMode() && h('p', { className: 'ed-looks__n', textContent: 'Phone view: changes here apply to phones only.' }),
      text && row('Font and size', [font, step('Size', px('font-size'), function (v) {
        if (v < 1) return;
        put('font-size', words ? Math.round(v / look.base() * 1000) / 1000 + 'em' : v + 'px');
      }, function (v) { return v < 24 ? 1 : v < 48 ? 2 : 4; })]),
      (text || align.length) && row('Text style', (text ? [
        toggle('B', 'Bold', 'ed-look__b', bold, flip('font-weight', bold, '700', '400')),
        toggle('I', 'Italic', 'ed-look__i', slant, flip('font-style', slant, 'italic', 'normal')),
        toggle('U', 'Underline', 'ed-look__u', under[0], under[1]),
        toggle('S', 'Strike through', 'ed-look__s', strike[0], strike[1]),
        toggle('AA', 'Capitals', '', caps, flip('text-transform', caps, 'uppercase', 'none'))] : []).concat(align)),
      text && colours('Text', 'color'),
      kind !== 'm' && colours(words ? 'Highlight' : 'Behind', 'background-color'),
      !words && row('Shape', [name('Corners'), step('Corners', px('border-top-left-radius'), function (v) { put('border-radius', v ? v + 'px' : ''); }, function () { return 4; }),
        kind === 'i' ? name('Inside') : null,
        kind === 'i' ? step('Space inside', px('padding-top'), function (v) { v += 'px'; put({ 'padding-top': v, 'padding-right': v, 'padding-bottom': v, 'padding-left': v }); }, function () { return 8; }) : null,
        kind === 'i' ? null : toggle('Shadow', 'Soft shadow', '', shade, flip('box-shadow', shade, '0 2px 8px rgba(0, 0, 0, 0.18)', 'none'))].filter(Boolean))
    ].filter(Boolean));
    draws.forEach(function (d) { d(); });
    return strip;
  }
  function wordMenu(unit, range, x, y) {
    select(unit, true);
    var s = getSelection(); s.removeAllRanges(); s.addRange(range);       // keep them in sight
    range = range.cloneRange();
    var look = lookOf(unit, range), str = range.toString();
    menu(x, y, [
      ['Link…', function () { look.words(); editLink(); }],
      ['Copy the words', function () { look.words(); document.execCommand('copy'); refreshBar('Copied.'); }],
      null,
      ['Copy style', function () { copyLook(unit, look, true); }],
      lookCopied() ? ['Paste style', function () { pasteLook(look, true, unit); }] : false,
      ['Clear styling', function () { look.clear(); }],
      null,
      ['Style the whole block', function () { getSelection().collapseToStart(); blockMenu(unit, x, y); }]
    ], lookStrip(unit, look, str.replace(/\s+/g, ' ').trim()), unit);
  }
  function blockMenu(el, x, y) {
    if (!el || !srcEl(keyOf(el))) return;
    select(el, true);
    var K = /Mac|iP/.test(navigator.platform) ? '⌘' : 'Ctrl ', up = el.parentElement.closest('[data-e]'), text = kindOf(keyOf(el)) === 't';
    if (TEXT_ONLY) return;
    var look = lookOf(el), kind = kindOf(keyOf(el));
    menu(x, y, [
      anchors(el)[0] && text ? ['Edit link', function () { openLink(anchors(el)[0]); }] : false,
      kind === 'm' ? ['Replace picture', function () { openImage(el); }] : false,
      kind === 'i' ? ['Picture behind it', function () { pickBackground(el); }] : false,
      ['Copy style', function () { copyLook(el, look); }],
      lookCopied() ? ['Paste style', function () { pasteLook(look, false, el); }] : false,
      ['Clear styling', function () { look.clear(); if (panel) openDesign(); }],
      null,
      ['Copy', function () { clip(el, 'Copied'); refreshBar('Copied.'); }, K + 'C'],
      clips()[0] ? ['Paste after', function () { select(insertAfter(el, clips()[0].html), true); }, K + 'V'] : false,
      ['Duplicate', function () { dup(el); select(current, true); }, K + 'D'],
      ['Change with AI', function () { askFor(el); }],
      ['More…', function () {
        menu(x, y, [
          ['All style settings', function () { openDesign(); }],
          ['Edit HTML', function () { editHtml(el); }],
          null,
          up && srcEl(keyOf(up)) ? ['Select what’s around it', function () { select(up, true); }, 'Esc'] : false,
          ['Move up', function () { move(el, -1); }, 'Alt ↑'],
          ['Move down', function () { move(el, 1); }, 'Alt ↓'],
          ['Add a section below', function () { openSections(sectionSpot(el)); }],
          text ? false : ['Wrap in a box', function () { wrap(el); }],
          ['Hide', function () { setStyle(el, { display: 'none' }); refreshBar('Hidden. Its eye in Layers shows it again.'); }]
        ], null, el);
      }],
      null,
      ['Delete', function () { del(el); }, '⌫']
    ], lookStrip(el, look), el);
  }
  function wrap(el) {
    if (!fits({ html: '<div>' }, el, 'after')) return refreshBar('This can’t go in a box of its own.');
    var html = srcEl(keyOf(el)).outerHTML;
    select(insertAt(el, '<div data-e="i0" data-e-box="">' + html + '</div>', 'replace'), true);
  }

  /* The window's toolbar, drawn by the copy in the page. */
  var toolBtns = {}, pageBtn = null;
  function buildTop() {
    [[undoBtn, 'undo', 'Undo'], [redoBtn, 'redo', 'Redo']].forEach(function (b) { b[0].classList.add('ed-btn--i'); b[0].replaceChildren(ico(b[1]), h('span', { className: 'ed-vh', textContent: b[2] })); });
    function pick(name, icon, label, title, fn) { return toolBtns[name] = itool(icon, label, title, fn); }
    function dev(d, label, title) {
      return h('button', { type: 'button', className: 'ed-btn ed-btn--i', title: title, 'data-dev': d, on: { click: function () {
        syncUnits(); shell.setDevice(d);
        setTimeout(function () { zoomer.value = 0; if (panel) openDesign(); if (d === 'phone' && !TEXT_ONLY) refreshBar('Phone view: style changes made here apply to phones only.'); }, 60);
      } } }, [ico(d), h('span', { className: 'ed-vh', textContent: label })]);
    }
    var zoomer = h('select', { className: 'ed-select', title: 'Zoom (Ctrl/⌘ + scroll)', on: { change: function () { shell.setZoom(+this.value); } } },
      [[0, 'Fit'], [.5, '50%'], [.75, '75%'], [1, '100%'], [1.5, '150%']].map(function (o) { return h('option', { value: o[0], textContent: o[1], selected: shell.zoom === o[0] }); }));
    var menuBtn = itool('menu', 'Menu', 'Page settings, site data, guide and more', function () {
      var r = menuBtn.getBoundingClientRect();
      menu(r.left, r.bottom + 6, [
        ['Page settings', openPagePanel],
        Object.keys(DATA_FILES).length ? ['Site data', function () { openDataPanel(); }] : false,
        NEW_PAGES ? ['New page', newPage] : false,
        ['Refresh: draw the page again', refresh],
        HISTORY ? ['Checkpoints: earlier versions', openHistory] : false,
        null,
        ['Guide', openGuide],
        ['AI settings', function () { openAiSettings(); }],
        agentBtn.hidden ? false : ['Agent: ask Claude Code', function () { openAgent(); }],
        shell.narrow() ? false : ['Hide or show the panels', function () { shell.root.classList.toggle('ed-focus'); }, '\\'],
        null,
        ['Discard all unsaved edits', discard],
        ['Sign out', signOut]
      ]);
    });
    menuBtn.classList.add('ed-keep');
    var aiBtn = itool('spark', 'AI', 'Change the selected block with AI, or add a new section', function () { askFor(pinned); });
    aiBtn.classList.add('ed-ai-btn');
    pageBtn = h('button', { type: 'button', className: 'ed-btn ed-pagename ed-keep', title: 'Pages', on: { click: function () { leftTab('pages'); } } }, [h('strong', { textContent: pageLabel(PAGE) })]);
    bar = h('div', { className: 'ed-bar ed-bar--top' }, [
      h('span', { className: 'ed-group ed-start' }, [menuBtn, pageBtn, status]),
      h('span', { className: 'ed-group ed-tools', role: 'toolbar', 'aria-label': 'Tools' }, TEXT_ONLY ? [] : [
        pick('select', 'select', 'Select', 'Select and move (V)', function () { arm(null); }),
        pick('text', 'text', 'Text', 'Text: then click where it should go (T)', function () { arm('text'); }),
        pick('image', 'image', 'Picture', 'Picture: then click where it should go (I)', function () { arm('image'); }),
        pick('box', 'box', 'Box', 'Box: an empty container to fill (B)', function () { arm('box'); }),
        pick('section', 'section', 'Section', 'Add a new section (S)', function () { openSections(sectionSpot()); }),
        FORMS && pick('form', 'form', 'Form', 'Add a new form (F)', function () { openSections(sectionSpot(), 'Forms'); }),
        pick('more', 'plus', 'More blocks', 'All blocks: cards, videos, buttons, lists… (A)', function () { leftTab('add'); })
      ]),
      h('span', { className: 'ed-group ed-devices', role: 'group', 'aria-label': 'Screen size' }, [
        dev('desktop', 'Desktop', 'Desktop'), dev('tablet', 'Tablet', 'Tablet, 820 px'), dev('phone', 'Phone', 'Phone, 390 px. Style changes made here apply to phones only')]),
      zoomer,
      h('span', { className: 'ed-group ed-end' }, [undoBtn, redoBtn, itool('refresh', 'Refresh', 'Refresh: draw the page again. Unsaved changes stay', refresh), HISTORY && itool('clock', 'Checkpoints', 'Checkpoints: every save, and the way back', openHistory),
        aiBtn, agentBtn, editBtn, saveBtn])
    ]);
    shell.top.replaceChildren(bar);
    function sheetBtn(name, icon, label, fn) {
      return h('button', { type: 'button', 'data-nav': name, on: { click: function () { if (this.getAttribute('aria-pressed') === 'true') shell.sheet(''); else fn(); } } }, [ico(icon), h('span', { textContent: label })]);
    }
    shell.nav.replaceChildren.apply(shell.nav, [['pages', 'page', 'Pages'], ['layers', 'list', 'Layers'], ['add', 'plus', 'Add']].filter(function (n) { return !(TEXT_ONLY && n[0] === 'add'); })
      .map(function (n) { return sheetBtn(n[0], n[1], n[2], function () { leftTab(n[0]); }); })
      .concat(sheetBtn('edit', 'sliders', 'Edit', function () { openDesign(); shell.sheet('right'); }), h('button', { type: 'button', on: { click: function () { askFor(pinned); } } }, [ico('spark'), h('span', { textContent: 'Ask AI' })])));
    shell.onSheet = function () {
      var open = shell.root.getAttribute('data-sheet'), on = open === 'left' ? shell.tab : open === 'right' ? 'edit' : '';
      $$('[data-nav]', shell.nav).forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-nav') === on)); });
      if (open && pinned) setTimeout(function () { if (pinned) bring(pinned); }, 80);      // still in view beside or above the panel
    };
    shell.onLayout = function () {
      $$('[data-dev]', bar).forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-dev') === shell.device)); });
      drawFrame(); if (current && !itemBar.hidden) showItemBar(current);
    };
    shell.clear = function () { syncUnits(); unselect(); };
    window.edKey = function (e) { onKey(e, true); };
    addEventListener('wheel', shell.wheel, { passive: false });
    addEventListener('pagehide', function () { shell.root.classList.add('ed-wait'); shell.onLayout = null; });
    arm(null);
  }
  function pageLabel(p) {
    var parts = p.replace(/\.html$/, '').split('/'), n = parts.pop().replace(/-/g, ' ');
    return parts.concat(n === 'index' ? 'Home' : n.charAt(0).toUpperCase() + n.slice(1)).join(' / ');
  }

  /* Left: pages, layers, blocks */
  function leftTab(name) {
    if (!shell) return;
    if (name) { shell.tab = name; shell.root.classList.remove('ed-focus'); shell.sheet('left'); }
    if (TEXT_ONLY && shell.tab === 'add') shell.tab = 'layers';
    var was = $('.ed-side__body', shell.left), top = !name && was ? was.scrollTop : 0;
    var tabs = [['pages', 'Pages'], ['layers', 'Layers'], ['add', 'Add']].filter(function (t) { return !(TEXT_ONLY && t[0] === 'add'); });
    var body = h('div', { className: 'ed-side__body' }, { pages: pagesView, layers: layersView, add: libraryView }[shell.tab]());
    shell.left.replaceChildren(h('div', { className: 'ed-tabs', role: 'tablist' }, tabs.map(function (t) {
      return h('button', { type: 'button', role: 'tab', textContent: t[1], 'aria-selected': String(shell.tab === t[0]), on: { click: function () { leftTab(t[0]); } } });
    })), body);
    drawLayers();
    body.scrollTop = top;
  }
  function pagesView() {
    function row(p) {
      var n = (draft.pages[p] || []).length, isNew = (draft.made[p] || {}).isNew;
      if (draft.made[p] && !isNew) n++;
      var b = h('button', { type: 'button', className: 'ed-pagerow', 'aria-current': String(p === PAGE), title: servedUrl(p), on: { click: function () { if (p !== PAGE) go(servedUrl(p)); } } },
        [ico('page'), h('span', { textContent: pageLabel(p) }), isNew ? h('small', { textContent: 'draft' }) : n ? h('small', { textContent: n + ' unsaved' }) : null]);
      return isNew ? h('div', { className: 'ed-draftrow' }, [b, h('button', { type: 'button', className: 'ed-btn', textContent: 'Delete', 'aria-label': 'Delete the draft ' + pageLabel(p), on: { click: function () { dropDraft(p); } } })]) : b;
    }
    var own = PAGES.filter(function (p) { return !isTextPage(p); }), tr = PAGES.filter(isTextPage);
    return [
      NEW_PAGES && h('p', {}, [h('button', { type: 'button', className: 'ed-btn ed-wide', textContent: '+ New page', on: { click: newPage } })]),
      h('div', {}, own.map(row)),
      tr.length ? h('h3', { textContent: 'Translations (words only)' }) : null,
      h('div', {}, tr.map(row))
    ];
  }

  /* Tools: pick one, then click where it goes. */
  var armed = null, armLine = null;
  function fromLibrary(re, fallback) { var b = LIBRARY.filter(function (x) { return re.test(x[2]); })[0]; return b ? b[2] : fallback; }
  function arm(name) {
    if (TEXT_ONLY) name = null;
    armed = !name ? null : name === 'text' ? { name: name, label: 'Text', html: fromLibrary(/^\s*<p[\s>](?!.*class="lbl")/, '<p data-e="t0">New paragraph. Click to write.</p>') }
      : name === 'image' ? { name: name, label: 'Picture', html: fromLibrary(/^\s*<img/, '<img src="' + PIC + '" alt="" width="800" height="500" style="max-width:100%;height:auto" data-e="m0">') }
        : { name: name, label: 'Box', html: '<div data-e="i0" data-e-box=""></div>' };
    Object.keys(toolBtns).forEach(function (k) { toolBtns[k].setAttribute('aria-pressed', String(k === (name || 'select'))); });
    document.documentElement.classList.toggle('ed-arming', !!armed);
    if (armLine) { armLine.remove(); armLine = null; }
    if (armed) { unselect(); refreshBar(armed.label + ': click where it should go. Esc cancels.'); } else if (bar) refreshBar();
  }
  function armMove(e) {
    if (!armed) return;
    if (!armLine) { armLine = h('div', { className: 'ed-drop', 'data-ed-ui': '', hidden: true }); document.body.append(armLine); }
    showDrop(armLine, dropAt(armed, e.clientX, e.clientY));
  }
  function armClick(e) {                                // true when the click placed something
    if (!armed) return false;
    var what = armed, at = dropAt(what, e.clientX, e.clientY);
    arm(null);
    if (!at) { refreshBar('Nothing can go there. Try inside a section.'); return true; }
    try {
      var el = insertAt(at.ref, what.html, at.how);
      select(el, true);
      if (what.name === 'text') { el.focus(); getSelection().selectAllChildren(el); }
      if (what.name === 'image') openImage(el);
    } catch (err) { alert(err.message); }
    return true;
  }
  function showDrop(line, at) {
    line.hidden = !at;
    if (!at) return;
    var r = at.ref.getBoundingClientRect(), t = 4 * (shell ? 1 / shell.z : 1);
    line.classList.toggle('ed-drop--in', at.how === 'in');
    line.style.cssText = at.how === 'in' ? 'left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px'
      : at.across ? 'left:' + ((at.how === 'before' ? r.left : r.right) - t / 2) + 'px;top:' + r.top + 'px;width:' + t + 'px;height:' + r.height + 'px'
        : 'left:' + r.left + 'px;top:' + ((at.how === 'before' ? r.top : r.bottom) - t / 2) + 'px;width:' + r.width + 'px;height:' + t + 'px';
  }

  /* New sections: between any two, or at the end. */
  function topSections() {
    var main = $('main') || document.body;
    return Array.prototype.filter.call(main.children, function (n) { return n.hasAttribute('data-e') && srcEl(keyOf(n)) && n.getBoundingClientRect().height && !n.hasAttribute('data-ed-ui'); });
  }
  function sectionSpot(el) {                            // after the section of el, of the selection, or the one in view
    var all = topSections(), t = el || pinned;
    var main = $('main[data-e]');
    if (!all.length) return main && srcEl(keyOf(main)) ? { ref: main, how: 'in' } : null;
    var s = t && all.filter(function (n) { return n.contains(t); })[0] ||
      all.filter(function (n) { var r = n.getBoundingClientRect(); return r.top < innerHeight / 2 && r.bottom >= innerHeight / 2; })[0] || all[all.length - 1];
    return { ref: s, how: 'after' };
  }
  function openSections(at, only) {
    if (TEXT_ONLY || !src) return;
    if (!at) return alert('This page has no place for a new section.');
    var items = LIBRARY.filter(function (b) { return /^\s*<section/i.test(b[2]) && (!only || b[0] === only); });
    if (!only && at.ref.hasAttribute('data-e-canvas') && !at.ref.children.length) items = STARTERS.map(function (k) { return ['', 'Whole page: ' + k.name, aiSanitize(k.html, 'section')]; }).concat(items);
    var d = modal(only === 'Forms' ? 'Add a form' : 'Add a section', [
      h('p', { className: 'ed-note', textContent: only === 'Forms' ? 'Pick one to start from. Every field, label and button can be changed after.' : 'Pick one to start from. Everything in it can be changed, moved or removed after.' }),
      h('div', { className: 'ed-picks' }, items.map(function (b) {
        return h('button', { type: 'button', className: 'ed-pick', on: { click: function () {
          d.close();
          try { var el = insertAt(at.ref, b[2], at.how); select(el, true); el.scrollIntoView({ block: 'center' }); refreshBar('Added. Click any part of it to change it.'); } catch (e) { alert(e.message); }
        } } }, [thumb(b[2]), h('strong', { textContent: b[1] })]);
      }).concat(h('button', { type: 'button', className: 'ed-pick', on: { click: function () { d.close(); askFor(null, at); } } },
        [h('span', { className: 'ed-thumb ed-thumb--ai' }, [ico('spark')]), h('strong', { textContent: 'Describe it to AI' })])))
    ]);
    d.classList.add('ed-modal--wide');
    $$('.ed-thumb', d).forEach(function (t) { var i = t.firstChild; if (i.style) i.style.setProperty('--s', t.clientWidth / 1200); });
  }
  // A real, tiny rendering of a block, with the site's own styles.
  function thumb(html) {
    var inner = h('div', { className: 'ed-thumb__in', inert: true });
    fragments(document, html).forEach(function (n) { inner.append(n); });
    $$('[data-e], [id], [name]', inner).forEach(function (n) { ['data-e', 'id', 'name'].forEach(function (a) { n.removeAttribute(a); }); });
    return h('span', { className: 'ed-thumb', 'aria-hidden': 'true' }, [inner]);
  }
  var plusEl = null, plusAt = null;
  function buildPlus() {
    plusEl = h('div', { className: 'ed-plus', 'data-ed-ui': '', hidden: true }, [h('button', { type: 'button', textContent: '+ Add section', on: { click: function () { openSections(plusAt); plusEl.hidden = true; } } })]);
    document.body.append(plusEl);
    addEventListener('pointermove', function (e) {
      if (armed) return armMove(e);
      if (!editing || TEXT_ONLY || dragging || e.buttons || e.target.closest && e.target.closest('dialog, .ed-item, .ed-frame')) { plusEl.hidden = true; return; }
      if (plusEl.contains(e.target)) return;
      var z = shell ? 1 / shell.z : 1, all = topSections(), best = null;
      all.forEach(function (n, i) {
        var r = n.getBoundingClientRect();
        [[r.bottom, 'after']].concat(i ? [] : [[r.top, 'before']]).forEach(function (p) {
          var far = Math.abs(e.clientY - p[0]);
          if (far < 18 * z && (!best || far < best.far)) best = { far: far, y: p[0], ref: n, how: p[1], left: r.left, width: r.width };
        });
      });
      plusEl.hidden = !best;
      if (!best) return;
      plusAt = { ref: best.ref, how: best.how };
      plusEl.style.cssText = 'left:' + best.left + 'px;width:' + best.width + 'px;top:' + Math.max(14 * z, Math.min(best.y, innerHeight - 14 * z)) + 'px';
    }, true);
    addEventListener('scroll', function () { plusEl.hidden = true; }, { passive: true, capture: true });
  }

  /* -------------------------------------------------------------- forms */
  // Forms made in the editor: <form data-form="Name"> with data-field parts. The site has to send them
  // somewhere (see README), so the tools for them show only when EDITOR_HOOKS.forms is set.
  var FORMS = HOOKS.forms ? Object.assign({ classes: {} }, HOOKS.forms) : null;
  var FIELD_TYPES = [['text', 'Short text'], ['textarea', 'Long text'], ['email', 'Email'], ['tel', 'Phone'], ['date', 'Date'], ['number', 'Number'], ['select', 'Choose one'], ['checks', 'Choose several'], ['checkbox', 'Tick box']];
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function fieldHtml(f) {
    var c = FORMS.classes, own = !!c.input, name = esc(f.name || slug(f.label.replace(/<[^>]*>/g, '')));
    function at(part, style) { return (c[part] ? ' class="' + c[part] + '"' : '') + (own || !style ? '' : ' style="' + style + '"'); }
    var box = 'font:inherit;padding:10px 12px;border:1px solid;border-radius:8px;width:100%;box-sizing:border-box;background:none;color:inherit';
    var req = f.required ? ' required=""' : '', hint = f.placeholder ? ' placeholder="' + esc(f.placeholder) + '"' : '', wrapAttrs = ' data-e="i0" data-field="' + f.type + '"' + (FORMS.attrs ? ' ' + FORMS.attrs : '');
    var label = '<span' + at('label', 'font-weight:600') + ' data-e="t0">' + f.label + '</span>', opts = f.choices && f.choices.length ? f.choices : ['First choice', 'Second choice'];
    var row = ' style="display:flex;gap:10px;align-items:baseline"';
    if (f.type === 'checkbox') return '<label' + wrapAttrs + row + '><input type="checkbox" name="' + name + '"' + req + '><span data-e="t0">' + f.label + '</span></label>';
    if (f.type === 'checks') return '<fieldset' + wrapAttrs + ' style="border:0;padding:0;margin:0;min-width:0;display:grid;gap:8px"><legend' + at('label', 'font-weight:600') + ' data-e="t0">' + f.label + '</legend>' +
      opts.map(function (o) { return '<label' + row + '><input type="checkbox" name="' + name + '" value="' + esc(o) + '"><span>' + esc(o) + '</span></label>'; }).join('') + '</fieldset>';
    var control = f.type === 'textarea' ? '<textarea' + at('textarea', box + ';min-height:120px') + ' name="' + name + '"' + req + hint + '></textarea>'
      : f.type === 'select' ? '<select' + at('input', box) + ' name="' + name + '"' + req + '><option value="">' + esc(f.placeholder || 'Choose…') + '</option>' + opts.map(function (o) { return '<option>' + esc(o) + '</option>'; }).join('') + '</select>'
        : '<input' + at('input', box) + ' type="' + f.type + '" name="' + name + '"' + ({ email: ' autocomplete="email"', tel: ' autocomplete="tel"' }[f.type] || '') + req + hint + '>';
    return '<label' + wrapAttrs + at('field', 'display:grid;gap:6px') + '>' + label + control + '</label>';
  }
  function readField(s) {
    var i = $('input, textarea, select', s), t = $('[data-e]', s), type = s.getAttribute('data-field');
    return { type: type, name: i ? i.getAttribute('name') : '', required: !!i && i.hasAttribute('required'), label: t ? t.innerHTML : 'Label',
      placeholder: type === 'select' ? ($('option[value=""]', s) || {}).textContent || '' : i && i.getAttribute('placeholder') || '',
      choices: type === 'select' ? $$('option:not([value=""])', s).map(function (o) { return o.textContent; }) : type === 'checks' ? $$('label', s).map(function (l) { return l.textContent.trim(); }) : [] };
  }
  function formHtml(name, fields, send, thanks) {
    var form = '<form data-e="i0" data-e-list="" data-form="' + esc(name) + '" data-thanks="' + esc(thanks) + '" method="post" action="/api/form"' + (FORMS.classes.form ? ' class="' + FORMS.classes.form + '"' : '') + ' style="' + esc(FORMS.style || 'display:grid;gap:20px;max-width:640px') + '">' +
      fields.map(function (f) { return fieldHtml({ type: f[0], label: f[1], required: f[2], placeholder: f[3], choices: f[4] }); }).join('') +
      '<p hidden=""><input name="company" tabindex="-1" autocomplete="off" aria-hidden="true"></p>' +
      (FORMS.button || '<button type="submit" data-e="t0" style="font:inherit;padding:12px 20px;border:0;border-radius:8px;background:#1d1a16;color:#fff;cursor:pointer;justify-self:start">{send}</button>').replace('{send}', esc(send)) + '</form>';
    return (FORMS.section || '<section data-e="i0" style="padding:64px 24px"><h2 data-e="t0">{title}</h2>{form}</section>').replace('{title}', esc(name)).replace('{form}', function () { return form; });
  }
  function formBlocks() {
    if (!FORMS) return [];
    var NAME = ['text', 'Your name', true, ''], MAIL = ['email', 'Email', true, 'you@example.com'], THANKS = 'Thank you. We will write back soon.';
    return [
      ['Forms', 'Contact form', formHtml('Contact', [NAME, MAIL, ['textarea', 'Message', true, '']], 'Send', THANKS)],
      ['Forms', 'Sign-up form', formHtml('Sign up', [NAME, MAIL, ['tel', 'Phone', false, ''], ['checkbox', 'Send me news by email', false]], 'Sign up', 'You are on the list. Thank you.')],
      ['Forms', 'Request form', formHtml('Request', [NAME, MAIL, ['select', 'What is it about?', true, '', ['First choice', 'Second choice', 'Something else']], ['date', 'Date', false, ''], ['textarea', 'Details', false, '']], 'Send request', THANKS)],
      ['Forms', 'Empty form', formHtml('New form', [['text', 'First field', false, '']], 'Send', THANKS)]
    ].concat(FIELD_TYPES.map(function (t) { return ['Form fields', t[1], fieldHtml({ type: t[0], label: t[1], choices: [] })]; }));
  }
  function addField(form, type) {
    var s = srcEl(keyOf(form)), all = $$('[data-field]', form), last = all[all.length - 1], label = FIELD_TYPES.filter(function (t) { return t[0] === type; })[0][1];
    var base = slug(label), name = base, n = 2;
    while ($('[name="' + name + '"]', s)) name = base + '-' + n++;
    var html = fieldHtml({ type: type, label: label, name: name });
    var btn = $('[type=submit]', form), ref = last || btn && (btn.hasAttribute('data-e') ? btn : btn.closest('[data-e]'));
    select(ref && ref !== form ? insertAt(ref, html, last ? 'after' : 'before') : insertAt(form, html, 'in'));
  }
  function formPanel(el, group) {                       // the form and field parts of the properties panel
    var form = el.closest('form[data-form]'), field = el.closest('[data-field]'), out = [];
    if (!form || !srcEl(keyOf(form)) || TEXT_ONLY) return out;
    function row(label, input, note) { return h('label', { className: 'ed-field' }, [h('span', { textContent: label }), input, note && h('small', { textContent: note })]); }
    if (field && srcEl(keyOf(field))) {
      var f = readField(srcEl(keyOf(field)));
      var again = function () { syncUnits(); f.label = readField(srcEl(keyOf(field))).label; select(insertAt(field, fieldHtml(f), 'replace'), true); };
      out.push(group('Field', true, [
        row('Kind of answer', h('select', { className: 'ed-select', on: { change: function () { f.type = this.value; again(); } } }, FIELD_TYPES.map(function (t) { return h('option', { value: t[0], textContent: t[1], selected: t[0] === f.type }); }))),
        /^(checks|checkbox|date)$/.test(f.type) ? null : row(f.type === 'select' ? 'First line' : 'Hint in the empty field', h('input', { value: f.placeholder, on: { change: function () { f.placeholder = this.value.trim(); again(); } } })),
        /^(select|checks)$/.test(f.type) ? row('Choices, one per line', h('textarea', { rows: 5, value: f.choices.join('\n'), on: { change: function () { f.choices = this.value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean); again(); } } })) : null,
        f.type === 'checks' ? null : h('label', { className: 'ed-field ed-field--check' }, [h('span', { textContent: 'Must be filled in' }), h('input', { type: 'checkbox', checked: f.required, on: { change: function () { f.required = this.checked; again(); } } })])
      ]));
    }
    var k = keyOf(form), s = srcEl(k);
    function attr(a) { return h('input', { value: s.getAttribute(a) || '', on: { change: function () { var o = {}; o[a] = this.value.trim() || null; commit({ t: 'attr', id: a + ':' + k, k: k, a: o }); } } }); }
    out.push(group('Form', !field || el === form, [
      row('Name', attr('data-form'), 'Shown with each message you get.'),
      row('After sending, say', attr('data-thanks')),
      h('div', { className: 'ed-field' }, [h('span', { textContent: 'Add a field' }), h('div', { className: 'ed-chips' }, FIELD_TYPES.map(function (t) { return h('button', { type: 'button', textContent: t[1], on: { click: function () { addField(form, t[0]); } } }); }))])
    ]));
    return out;
  }

  /* ------------------------------------------------------------------ bar */
  var bar, status, saveBtn, editBtn, undoBtn, redoBtn;
  function tool(label, title, fn, keepFocus) {
    return h('button', { type: 'button', className: 'ed-btn', title: title, textContent: label, on: {
      mousedown: function (e) { if (keepFocus) e.preventDefault(); }, // keep the text selection for B / I / Link / Style
      click: fn
    } });
  }
  function buildBar() {
    agentBtn = tool('Agent', 'Ask Claude Code to change the site: pages, layout, code, translations', function () { openAgent(); });
    agentBtn.hidden = true;                // shown once the server says this is the owner
    status = h('span', { className: 'ed-status', role: 'status' });
    saveBtn = tool('Save', 'Save all pending edits (every page) and publish', save);
    saveBtn.classList.add('ed-btn--gold');
    editBtn = tool('Preview', 'Use the site normally. Your unsaved edits stay.', function () { if (looking) endLook(); else setEditing(!editing); });
    undoBtn = tool('Undo', 'Undo the last change on this page (Ctrl/⌘+Z outside text)', undo);
    redoBtn = tool('Redo', 'Redo what Undo took back (Ctrl/⌘+Shift+Z)', redo);
    if (shell) return buildTop();
    var pagePick = h('select', { className: 'ed-select', title: 'Go to page (unsaved edits are kept)', on: { change: function () { go(servedUrl(this.value)); } } },
      PAGES.map(function (p) {
        return h('option', { value: p, textContent: p.replace('.html', '') + ((draft.pages[p] || []).length ? ' •' : ''), selected: p === PAGE });
      }));
    bar = h('div', { className: 'ed-bar', 'data-ed-ui': '' }, [
      h('span', { className: 'ed-group' }, [h('strong', { textContent: 'Editor' }), pagePick]),
      h('span', { className: 'ed-group ed-format' }, [
        tool('B', 'Bold (select text first)', function () { document.execCommand('bold'); }, true),
        tool('I', 'Italic (select text first)', function () { document.execCommand('italic'); }, true),
        tool('Link', 'Add, change or remove a link', function () { editLink(); }, true),
        tool('Style', 'Colour, size and font of the selected words (or the whole block)', function () { openStyle(); }, true)
      ]),
      h('span', { className: 'ed-group ed-canvas-tools' }, [
        TEXT_ONLY ? null : tool('+ Add', 'Add text, pictures, columns or whole sections: click, or drag onto the page', openLibrary),
        TEXT_ONLY ? null : tool('Design', 'Size, spacing, colours and layout of the selected block', openDesign),
        tool('Layers', 'Every block on the page, including pop-ups and menus', openLayers)
      ]),
      h('span', { className: 'ed-group' }, [
        tool('Page', 'Page title, description and all images on this page', openPagePanel),
        Object.keys(DATA_FILES).length ? tool('Site data', 'Lists and settings the site renders from its data file', openDataPanel) : null,
        tool('Guide', 'What you can change on this page, and how', openGuide),
        tool('AI', 'Change the selected block with AI, or add a new section', function () { askFor(pinned); }),
        agentBtn,
        NEW_PAGES ? tool('New page', 'Start a new, empty page and build it with AI', newPage) : null
      ]),
      status,
      h('span', { className: 'ed-group ed-end' }, [
        undoBtn,
        redoBtn,
        editBtn,
        tool('Refresh', 'Draw the page again. Unsaved changes stay', refresh),
        HISTORY ? tool('Checkpoints', 'Every save, and the way back', openHistory) : null,
        tool('Discard', 'Throw away all unsaved edits', discard),
        saveBtn,
        tool('Sign out', 'Sign out of the editor', signOut)
      ])
    ]);
    document.body.append(bar);
    // Panels stop where the bar begins, however many rows it wraps to.
    new ResizeObserver(function () { document.documentElement.style.setProperty('--ed-bar', bar.offsetHeight + 'px'); }).observe(bar);
    refreshBar();
  }
  function refreshBar(msg) {
    if (!status) return;
    agentSoon();
    var n = pending(), pages = editedPages().filter(function (p) { return p !== PAGE; });
    if (msg != null) status.textContent = msg;
    else if (looking) status.textContent = 'An earlier version, to look at. Nothing has changed yet.';
    else if (agentNote()) status.textContent = agentNote();
    else if (n && draft.made[PAGE] && draft.made[PAGE].isNew) status.textContent = 'Draft: only you see this page. Save publishes it.' + (editing ? '' : ' · Preview');
    else if (n) status.textContent = n + ' unsaved edit' + (n > 1 ? 's' : '') + (pages.length ? ' (also on ' + pages.join(', ').replace(/\.html/g, '') + ')' : '') +
      (editing ? '' : ' · Preview');
    else status.textContent = editing ? (TEXT_ONLY ? 'Translated page: click any text to edit it. Layout follows the original page' : 'Click any text to edit it, or select a block to move and style it') : 'Preview: the site works as normal';
    saveBtn.disabled = busy || !n || !!AG.state || !!looking;
    saveBtn.textContent = n ? 'Save (' + n + ')' : 'Save';
    undoBtn.disabled = busy || !!AG.state || !!looking || !(opsFor(PAGE).length || draft.hist.length);
    redoBtn.disabled = busy || !!AG.state || !!looking || !draft.redo.length;
    editBtn.textContent = editing ? 'Preview' : 'Edit';
  }
  function lock(msg) {
    setEditing(false);
    dropTrial();
    $$('.ed-btn, .ed-select', bar).forEach(function (b) { if (!/Sign out|Reload/.test(b.textContent) && !b.classList.contains('ed-keep')) b.disabled = true; });
    status.textContent = msg;
    if (!shell) return;
    shell.root.classList.remove('ed-wait', 'ed-previewing');
    leftTab('pages');
    shell.right.replaceChildren(h('div', { className: 'ed-side__body' }, [h('p', { textContent: msg })]));
    shell.sheet('right');
    shell.layout();
  }
  function go(url) {
    syncUnits();
    if (shell && new URL(url, location.href).origin !== location.origin) return void parent.open(url, '_blank', 'noopener');
    var p = pageOfHref(url);
    if (p && isDrafted(p)) url = openUrl(p) + new URL(url, location.href).hash;
    location.href = url;
  }
  // Preview: links to and on drafted pages, which have no address of their own yet.
  function followLink(e) {
    var a = !e.defaultPrevented && !e.metaKey && !e.ctrlKey && e.target.closest('a[href]'), p = a && !a.target && !a.closest('[data-ed-ui]') && pageOfHref(a.href);
    if (!p || !isDrafted(p)) return;
    e.preventDefault();
    if (p !== PAGE || !a.hash) return go(a.href);
    var to = document.getElementById(decodeURIComponent(a.hash.slice(1)));
    if (to) to.scrollIntoView({ behavior: 'smooth' });
  }

  /* ------------------------------------------------------------- editing */
  function setEditing(on) {
    syncUnits();
    if (!on) dropTrial();
    editing = on && !!src && !AG.state && !looking && !holding;
    document.documentElement.classList.toggle('ed-on', editing);
    // Collapsed sections open while editing (their titles are editable text, so a click can't toggle them).
    $$('details').forEach(function (d) {
      if (d.closest('[data-ed-ui]')) return;
      if (editing && !d.open) { d.open = true; d.edOpened = true; }
      else if (!editing && d.edOpened) { d.open = false; d.edOpened = false; }
    });
    $$('[data-e]').forEach(function (el) { prep(el, editing); });
    $$('.ed-region').forEach(function (n) { n.remove(); });
    if (editing) DATA_REGIONS.forEach(function (r) {
      $$(r[0]).forEach(function (el) {
        el.before(h('button', { type: 'button', className: 'ed-btn ed-btn--gold ed-region', 'data-ed-ui': '',
          textContent: '✎ Edit ' + r[3].toLowerCase() + ' (add, change, remove)', on: { click: function () { openDataPanel(r[1], r[2]); } } }));
      });
    });
    if (!editing && itemBar) { itemBar.hidden = true; pinned = held = current = null; conceal(); drawFrame(); if (panel && !shell) { panel.remove(); panel = null; } }
    if (shell) { arm(null); shell.root.classList.toggle('ed-previewing', !editing); shell.layout(); }
    if (editing) decorate();
    else if (Object.keys(data).length) Object.keys(data).forEach(function (p) { previewData(p, data[p].obj); });   // redraw without the handles
    else decorate();
    refreshBar();
  }
  // Text blocks get their source HTML back (undoing whatever site.js did to them) and become editable.
  function prep(el, on) {
    var k = keyOf(el);
    if (kindOf(k) !== 't') return;
    var s = srcEl(k);
    if (!s) return;
    if (on) {
      if (HOOKS.beforeEdit && !el.edReady) el = HOOKS.beforeEdit(el) || el;   // e.g. detach an element the site animates
      if (!el.edReady && !dirtyUnits.has(k)) { el.innerHTML = s.innerHTML; el.edReady = true; }
      el.setAttribute('contenteditable', 'true');
      el.spellcheck = true;
    } else {
      el.removeAttribute('contenteditable');
    }
  }
  function prepTree(root) { [root].concat($$('[data-e]', root)).forEach(function (el) { if (el.hasAttribute('data-e')) prep(el, editing); }); }

  // Copy typed text into ops, tidying what contenteditable leaves behind.
  function syncUnits() {
    clearTimeout(syncTimer);
    dirtyUnits.forEach(function (el, k) {
      var live = el && el.isConnected ? el : liveEl(k);
      if (!live || !srcEl(k)) return;
      var t = live.cloneNode(true);
      $$('[style]:not([data-s])', t).forEach(function (n) { n.removeAttribute('style'); });
      $$('[contenteditable]', t).forEach(function (n) { n.removeAttribute('contenteditable'); });
      $$('[data-s]', t).forEach(function (n) { if (!n.getAttribute('style')) n.removeAttribute('data-s'); });   // cleared
      $$('font, span:not([class]):not([id]):not([data-e]):not([lang]):not([data-s])', t).forEach(function (n) { n.replaceWith.apply(n, n.childNodes); });
      $$('.new-tab', t).forEach(function (n) { n.remove(); });
      commit({ t: 'text', k: k, html: t.innerHTML }, true);   // each pause in typing is an undo step
      if (compOf(k)) allByKey(document, k).forEach(function (n) {    // the other copies on this page follow
        if (n !== live) { n.innerHTML = t.innerHTML; n.edReady = true; }
      });
    });
    dirtyUnits.clear();
  }
  function markDirty(unit) {
    dirtyUnits.set(keyOf(unit), unit);
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncUnits, 700);
    if (!pending()) refreshBar('Unsaved edits');
  }

  function onInput(e) {
    var u = e.target.closest && e.target.closest('[contenteditable][data-e]');
    if (u) markDirty(u);
  }
  function onKey(e, fromPanel) {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); return save(); }
    if (trial && trial.revert && /^(Escape|Enter|Delete|Backspace)$/.test(e.key) && !e.target.closest('button, input, textarea, select')) { e.preventDefault(); if (e.key === 'Escape') dropTrial(true); return; }
    var inText = e.target.closest && e.target.closest('[contenteditable], input, textarea, select');
    if (e.key === 'Escape' && armed) { arm(null); return; }
    if ((e.metaKey || e.ctrlKey) && !inText && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); return redo(); }
    if ((e.metaKey || e.ctrlKey) && !inText && e.key.toLowerCase() === 'z') { e.preventDefault(); return undo(); }
    if (!inText && e.target.closest && onCanvasKey(e, fromPanel)) { e.preventDefault(); return; }
    if (e.key === 'Escape' && editing && inText && inText.hasAttribute('data-e')) { inText.blur(); return; }   // stop typing; Esc again selects the block around
    if (!editing || !e.target.closest || !e.target.closest('[contenteditable]')) return;
    if (e.key === 'Enter' && !e.shiftKey) {             // new blocks come from the item menu
      e.preventDefault();
      refreshBar('Tip: Shift+Enter for a line break. To add a paragraph, use + on the block’s menu.');
    }
  }
  function onPaste(e) {
    if (!editing || !e.target.closest || !e.target.closest('[contenteditable]')) return;
    e.preventDefault();                                 // plain text only: no fonts or colours from Word / web pages
    document.execCommand('insertText', false, (e.clipboardData || window.clipboardData).getData('text/plain'));
  }
  // While editing, clicks never follow links, submit forms, open the lightbox or play audio.
  function onClick(e) {
    if (!editing || e.target.closest('[data-ed-ui]')) return;
    if (trial && trial.revert) { e.preventDefault(); e.stopPropagation(); return refreshBar('Keep or discard the AI’s version first.'); }
    if (armed) { e.preventDefault(); e.stopPropagation(); armClick(e); return; }
    var hit = e.target.closest('[data-e]'), again = !!hit && pinned === hit;
    var box = e.target.closest('dialog'), x = e.target.closest('button, a');
    if (shown.length && (!box || (x && (x.hasAttribute('data-close') || /^close\b/i.test(x.getAttribute('aria-label') || '')))) && !shown.some(function (n) { return n !== box && n.contains(e.target); })) {
      e.preventDefault(); e.stopPropagation(); syncUnits(); conceal(); unselect(); return refreshBar();   // a click beside a pop-up closes it, as on the site
    }
    if (hit && srcEl(keyOf(hit))) select(hit, true); else unselect();
    if (!e.target.closest('dialog') && opensWhat(e.target) && !e.target.closest('.ed-shown')) refreshBar('This opens something. Use “Open” in its menu to edit what’s inside.');
    var cv = e.target.closest('[data-e-canvas]');
    if (cv === e.target && !cv.children.length) { e.preventDefault(); return openSections({ ref: cv, how: 'in' }); }
    var img = e.target.closest('img[data-e]');
    var inUnit = e.target.closest('[contenteditable]');
    if (img && !inUnit && !TEXT_ONLY) { e.preventDefault(); e.stopPropagation(); if (again) openImage(img); else refreshBar('Click the picture again to replace it. Drag its edges to resize it.'); return; }
    var yt = e.target.closest('[data-yt-id]');
    var vid = e.target.closest('[data-video]');
    if (vid && !inUnit && !inRegion(vid)) { e.preventDefault(); e.stopPropagation(); return openDesign(); }
    if (yt && !inRegion(yt)) { e.preventDefault(); e.stopPropagation(); return openVideo(yt); }
    var clip = e.target.closest('[data-audio]');
    if (clip && !inRegion(clip)) { e.preventDefault(); e.stopPropagation(); return openClip(clip); }
    if (inUnit || e.target.closest('a, [type=submit], [data-dialog], [data-href], summary')) { e.preventDefault(); e.stopPropagation(); }
  }
  // Drop-down lists (select boxes) open their options editor instead of the list.
  // The words selected when the right button went down, if it went down on them. The press itself changes the
  // selection: on a Mac it selects the word under the pointer. undefined: no press (the keyboard's menu key).
  var pressed;
  function wordsAt(e) {
    var c = selectionIn();
    if (!c.unit || c.sel.isCollapsed || !c.sel.toString().trim()) return null;
    var r = c.sel.getRangeAt(0);
    if (!c.unit.contains(r.commonAncestorContainer)) return null;
    return (!e || Array.prototype.some.call(r.getClientRects(), function (b) { return e.clientX >= b.left - 2 && e.clientX <= b.right + 2 && e.clientY >= b.top - 2 && e.clientY <= b.bottom + 2; })) && { unit: c.unit, range: r.cloneRange() };
  }
  function onPointerDown(e) {
    pressed = wordsAt(e);
    if (!editing || e.target.closest('[data-ed-ui]')) return;
    var sel = e.target.closest('select[id]');
    if (sel && src.getElementById(sel.id)) { e.preventDefault(); e.stopPropagation(); openSelect(sel.id); }
  }

  /* -------------------------------------------------------------- links */
  function selectionIn() {
    var sel = getSelection();
    var node = sel.rangeCount && sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    return { sel: sel, node: node, unit: node && node.closest && node.closest('[contenteditable][data-e]') };
  }
  function ownerOf(a) { return a.closest('[data-e]') || $$('[data-e]', a)[0]; }

  // From the bar: the link at the cursor, or make the selected words a link.
  function editLink() {
    var c = selectionIn();
    if (!c.unit) return alert('Click into some text first (select words to turn them into a link). Or hover a block and use 🔗.');
    var a = c.node.closest('a');
    if (a) return openLink(a);
    if (c.sel.isCollapsed) return alert('Select the words to turn into a link first.');
    var u = prompt('Link address (e.g. https://…, /about, mailto:hello@example.com):', 'https://');
    if (!u || u === 'https://' || !safeUrl(u)) return;
    document.execCommand('createLink', false, u.trim());
    markDirty(c.unit);
    syncUnits();
  }
  // Link address, text, new tab, and a way to follow it.
  function openLink(a) {
    if (a.hasAttribute('data-config-href')) {
      var p = a.getAttribute('data-config-href');
      if (confirm('This link comes from Site data → ' + p.replace(/\./g, ' → ') + '. Open it there?')) openDataPanel(Object.keys(DATA_FILES)[0], p);
      return;
    }
    var owner = ownerOf(a);
    if (!owner || !srcEl(keyOf(owner))) return alert('This link can’t be edited here.');
    var i = anchors(owner).indexOf(a);
    var textUnit = a.closest('[contenteditable][data-e]');
    var plain = !a.firstElementChild;                   // only plain-text links get a text field
    var url = h('input', { value: a.getAttribute('href') || '' });
    var text = h('input', { value: a.textContent.trim() });
    var blank = h('input', { type: 'checkbox', checked: a.getAttribute('target') === '_blank' });
    modal('Link', [
      h('label', { className: 'ed-field' }, [h('span', { textContent: 'Address' }), url,
        h('small', { textContent: 'https://…, /about, /contact#book, mailto:…, tel:…' })]),
      textUnit && plain && h('label', { className: 'ed-field' }, [h('span', { textContent: 'Text' }), text]),
      h('label', { className: 'ed-field ed-field--check' }, [h('span', { textContent: 'Open in a new tab' }), blank]),
      h('p', {}, [
        tool('Open this link ↗', 'Go to the link (your edits are kept)', function () { go(a.href); }),
        ' ',
        textUnit && textUnit !== a && tool('Remove link', 'Keep the words, drop the link', function () {
          a.replaceWith.apply(a, a.childNodes);
          markDirty(textUnit); syncUnits();
          this.closest('dialog').close();
        })
      ])
    ], function () {
      var v = url.value.trim();
      if (!v || !safeUrl(v)) throw new Error('Enter a link address.');
      if (v !== a.getAttribute('href') || blank.checked !== (a.getAttribute('target') === '_blank')) {
        commit({ t: 'link', id: 'link:' + keyOf(owner) + ':' + i, k: keyOf(owner), i: i, href: v, blank: blank.checked });
      }
      if (textUnit && plain && text.value.trim() !== a.textContent.trim()) {
        a.textContent = text.value.trim();
        markDirty(textUnit); syncUnits();
      }
    });
  }

  /* -------------------------------------------------------------- style */
  function styleFields(el) {
    var st = el ? el.style : {};
    function row(label, input) { return h('label', { className: 'ed-field' }, [h('span', { textContent: label }), input]); }
    function pick(opts, v) { return h('select', { className: 'ed-select' }, opts.map(function (o) { return h('option', { value: o[1], textContent: o[0], selected: o[1] === v }); })); }
    function colour(v) {
      var on = h('input', { type: 'checkbox', checked: !!v, title: 'Use this colour' });
      var c = h('input', { type: 'color', value: toHex(v) || '#000000', on: { input: function () { on.checked = true; } } });
      return { on: on, c: c, el: h('span', { className: 'ed-colour' }, [on, c, h('small', { textContent: 'tick to use' })]) };
    }
    var f = { color: colour(st.color), background: colour(st.backgroundColor), size: pick(SIZES, st.fontSize || ''), font: pick(fontList(), st.fontFamily || '') };
    f.nodes = [row('Text colour', f.color.el), row('Highlight / background', f.background.el), row('Size', f.size), row('Font', f.font)];
    f.css = function () {
      return { color: f.color.on.checked ? f.color.c.value : '', 'background-color': f.background.on.checked ? f.background.c.value : '',
        'font-size': f.size.value, 'font-family': f.font.value };
    };
    return f;
  }
  function toHex(c) {
    var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c || '');
    return m ? '#' + [1, 2, 3].map(function (i) { return ('0' + (+m[i]).toString(16)).slice(-2); }).join('') : /^#[0-9a-f]{6}$/i.test(c || '') ? c : '';
  }
  function cssText(css, base) {
    var t = h('span');
    t.style.cssText = base || '';
    Object.keys(css).forEach(function (p) { if (css[p]) t.style.setProperty(p, css[p]); else t.style.removeProperty(p); });
    return t.style.cssText;
  }
  function markWords(unit, range) {                     // the selected words, each piece in a <span data-s>
    var back = UI.activeElement, s = getSelection();
    window.focus(); unit.focus({ preventScroll: true });
    s.removeAllRanges(); s.addRange(range);
    document.execCommand('styleWithCSS', false, false);
    document.execCommand('fontName', false, 'ed-mark');   // marks every selected piece, across tags
    var out = $$('font[face="ed-mark"], span[style*="ed-mark"]', unit).map(function (n) {
      var sp = h('span', { 'data-s': '' });
      sp.append.apply(sp, n.childNodes);
      n.replaceWith(sp);
      return sp;
    });
    if (back && back.closest('.ed-menu')) { UI.defaultView.focus(); back.focus({ preventScroll: true }); }
    return out;
  }
  // Selected words → a styled <span data-s>. No selection → the whole block (or the hovered item).
  function openStyle(target) {
    var c = selectionIn();
    var range = !target && c.unit && !c.sel.isCollapsed ? c.sel.getRangeAt(0).cloneRange() : null;
    var el = target || c.unit;
    if (!el) return alert('Select some words, or click into a block, first. Or hover a block and use 🎨.');
    var f = styleFields(range ? null : el);
    modal(range ? 'Style the selected words' : 'Style this block', f.nodes.concat([
      h('p', {}, [tool('Clear all styling', 'Remove colours, sizes and fonts set here', function () {
        var k = keyOf(el);
        $$('[data-s]', el).forEach(function (n) { n.replaceWith.apply(n, n.childNodes); });
        if (kindOf(k) === 't') { markDirty(el); syncUnits(); }
        commit({ t: 'attr', id: 'style:' + k, k: k, a: { style: null } });
        this.closest('dialog').close();
      })])
    ]), function () {
      var css = f.css();
      if (range) {
        $('dialog.ed-modal[open]', UI).close(); window.focus();              // an open modal makes the page inert, and commands need the text block
        markWords(c.unit, range).forEach(function (sp) { sp.style.cssText = cssText(css); });
        markDirty(c.unit); syncUnits();
      } else {
        var k = keyOf(el);
        var v = cssText(css, srcEl(k).getAttribute('style'));
        commit({ t: 'attr', id: 'style:' + k, k: k, a: { style: v || null } });
      }
    });
  }

  /* -------------------------------------------------------------- videos */
  // YouTube players: <iframe src=".../embed/ID"> or a click-to-load <div data-yt-id="ID">.
  function videos(n) { return $$('[data-yt-id], iframe[src*="youtube.com/embed/"], iframe[src*="youtube-nocookie.com/embed/"]', n); }
  function players(n) { return $$('[data-audio], audio', n); }
  function inRegion(el) { return DATA_REGIONS.some(function (r) { return el.closest(r[0]); }); }
  function youtubeId(v) {
    var m = /(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/live\/)([\w-]{11})/.exec(v) || /^\s*([\w-]{11})\s*$/.exec(v);
    return m && m[1];
  }
  function openVideo(f) {
    var owner = f.closest('[data-e]');
    if (!owner || !srcEl(keyOf(owner))) return alert('This video can’t be changed here.');
    var i = videos(owner).indexOf(f);
    videoDialog(f.getAttribute('data-yt-id'), f.getAttribute('data-yt-title'), function (vid, title) {
      commit({ t: 'yt', id: 'yt:' + keyOf(owner) + ':' + i, k: keyOf(owner), i: i, vid: vid, title: title });
    });
  }

  function videoDialog(id, title, done, remove) {
    var url = h('input', { value: id ? 'https://www.youtube.com/watch?v=' + id : '', placeholder: 'https://www.youtube.com/watch?v=…' });
    var name = h('input', { value: title || '' });
    var d = modal('YouTube video', [
      h('label', { className: 'ed-field' }, [h('span', { textContent: 'YouTube link' }), url,
        h('small', { textContent: 'Paste the address from YouTube (Share → Copy link works too).' })]),
      h('label', { className: 'ed-field' }, [h('span', { textContent: 'Title' }), name]),
      remove && h('p', {}, [tool('Remove this video', 'Take it off the page', function () { d.close(); remove(); })])
    ], function () {
      var vid = youtubeId(url.value);
      if (!vid) throw new Error('That doesn’t look like a YouTube link.');
      return done(vid, name.value.trim());
    });
  }
  /* --------------------------------------------------------- audio clips */
  function openClip(b) {
    var owner = b.closest('[data-e]');
    if (!owner || !srcEl(keyOf(owner))) return alert('This clip can’t be changed here.');
    var i = players(owner).indexOf(b), picked = null;
    var now = b.tagName === 'AUDIO' ? (b.currentSrc || b.getAttribute('src')) : b.getAttribute('data-audio');
    var player = h('audio', { controls: true, src: now || '', className: 'ed-audio' });
    var file = h('input', { type: 'file', accept: 'audio/mpeg,audio/mp4,audio/x-m4a,audio/ogg,.mp3,.m4a,.ogg', on: { change: function () {
      picked = this.files[0];
      if (picked) player.src = URL.createObjectURL(picked);
    } } });
    var d = modal('Audio', [
      player,
      h('label', { className: 'ed-field' }, [h('span', { textContent: 'Replace with a new file (mp3, m4a or ogg)' }), file,
        h('small', { textContent: 'Up to 10 MB. Short clips load quickest.' })]),
      h('p', {}, [tool('Remove the audio', 'Take this player off the page', function () {
        d.close();
        commit({ t: 'clip', id: 'clip:' + keyOf(owner) + ':' + i, k: keyOf(owner), i: i, path: null });
      })])
    ], async function () {
      if (!picked) return;
      commit({ t: 'clip', id: 'clip:' + keyOf(owner) + ':' + i, k: keyOf(owner), i: i, path: await keepAudio(picked) });
    });
  }
  async function keepAudio(file) {
    if (file.size > 10e6) throw new Error('That file is over 10 MB. Trim it to a short clip first.');
    var ext = (/\.(mp3|m4a|ogg)$/i.exec(file.name) || [, { 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg' }[file.type] || 'm4a'])[1].toLowerCase();
    return keepUpload(UPLOAD_DIR + '/' + slug(file.name) + '-' + Math.random().toString(36).slice(2, 6) + '.' + ext, file.type || 'audio/mpeg', file);
  }

  /* -------------------------------------------------------- select boxes */
  function openSelect(id) {
    var s = src.getElementById(id);
    var rows = $$('option', s).map(function (o) { return [o.getAttribute('value') == null ? o.textContent : o.getAttribute('value'), o.textContent]; });
    var box = h('div');
    function draw() {
      box.textContent = '';
      rows.forEach(function (r, i) {
        box.append(h('div', { className: 'ed-opt' }, [
          h('input', { value: r[1], placeholder: 'Shown to visitors', on: { input: function () { r[1] = this.value; } } }),
          h('input', { value: r[0], placeholder: 'Value (sent with the form)', on: { input: function () { r[0] = this.value; } } }),
          tool('↑', 'Move up', function () { if (i) { rows.splice(i - 1, 0, rows.splice(i, 1)[0]); draw(); } }),
          tool('✕', 'Remove', function () { rows.splice(i, 1); draw(); })
        ]));
      });
      box.append(tool('+ Add option', 'Add a choice at the end', function () { rows.push(['', '']); draw(); box.lastChild.previousSibling.firstChild.focus(); }));
    }
    draw();
    var label = src.querySelector('label[for="' + id + '"]');
    modal('Choices: ' + (label ? label.textContent.trim() : id), [
      h('p', { className: 'ed-note', textContent: 'Left: the text visitors see. Right: the value sent with the form (short, no spaces is best). An option with an empty value works as the “Choose…” prompt.' }),
      box
    ], function () {
      var opts = rows.filter(function (r) { return r[1].trim() || r[0].trim(); }).map(function (r) { return [r[0].trim(), r[1].trim() || r[0].trim()]; });
      if (!opts.length) throw new Error('Keep at least one choice.');
      commit({ t: 'select', id: 'select:' + id, sel: id, options: opts });
    });
  }

  /* -------------------------------------------------------------- items */
  var itemBar, wordTools, current, linkBtns, openBtn, imgBtn, held = null;
  function buildItemBar() {
    linkBtns = [
      tool('🔗', 'Edit this link (address, text, new tab)', function () { openLink(anchors(current)[0]); }),
      tool('↗', 'Open this link (your edits are kept)', function () { go(anchors(current)[0].href); })
    ];
    openBtn = tool('Open', 'Show what this button opens, to edit it', function () { var t = opensWhat(current); if (t) { if (shown.indexOf(t) >= 0) conceal(t); else { reveal(t); refreshBar('Opened. Edit it here; “Open” again closes it.'); } } });
    var grip = h('button', { type: 'button', className: 'ed-btn ed-grip', title: 'Drag to move this block', textContent: '⠿', 'aria-label': 'Drag to move', on: { pointerdown: function (e) { var el = current; if (isFree(el) && pinned === el) return dragFree(e, el); startDrag(e, { el: el, click: function () { select(el, true); } }); } } });
    var words = [tool('B', 'Bold (select words first)', function () { document.execCommand('bold'); }, true), tool('I', 'Italic (select words first)', function () { document.execCommand('italic'); }, true),
      tool('Link', 'Make the selected words a link, or change one', function () { editLink(); }, true), tool('Style', 'Colour, size and font of the selected words', function () { openStyle(); }, true)];
    wordTools = h('span', { className: 'ed-words' }, words);
    if (shell && !TEXT_ONLY) itemBar = h('div', { className: 'ed-item', 'data-ed-ui': '', hidden: true }, [
      grip,
      itool('parent', 'Around', 'Select the block around this one (Esc)', function () { var p = current.parentElement.closest('[data-e]'); if (p && srcEl(keyOf(p))) select(p, true); else refreshBar('Nothing editable around this.'); }),
      wordTools,
      itool('plus', 'Add after', 'Add after this: a paragraph, heading, button, or something you copied', function () { openAdd(current); }),
      itool('copy', 'Duplicate', 'Duplicate this', function () { dup(current); }),
      itool('up', 'Up', 'Move up', function () { move(current, -1); }),
      itool('down', 'Down', 'Move down', function () { move(current, 1); }),
      linkBtns[0] = itool('link', 'Edit link', 'Edit this link (address, text, new tab)', function () { openLink(anchors(current)[0]); }),
      linkBtns[1] = itool('go', 'Open link', 'Open this link (your edits are kept)', function () { go(anchors(current)[0].href); }),
      openBtn,
      imgBtn = tool('Replace', 'Upload another picture, or change its description', function () { openImage(current); }),
      itool('spark', 'AI', 'Change this with AI', function () { askFor(current); }),
      itool('trash', 'Delete', 'Remove this (Undo brings it back)', function () { del(current); })
    ]);
    else itemBar = h('div', { className: 'ed-item', 'data-ed-ui': '', hidden: true }, TEXT_ONLY ? [openBtn, tool('Design', 'Labels and hints of this block', function () { select(current, true); openDesign(); })] : [
      grip,
      tool('⤴', 'Select the block around this one (e.g. the whole card or section)', function () {
        var p = current.parentElement.closest('[data-e]');
        if (p && srcEl(keyOf(p))) select(p, true); else refreshBar('Nothing editable around this.');
      }),
      tool('+', 'Add after this: a new paragraph, heading, button, or something you copied or removed', function () { openAdd(current); }),
      tool('⧉', 'Duplicate this', function () { dup(current); }),
      tool('Copy', 'Copy this, to paste anywhere with + (also on other pages)', function () { clip(current, 'Copied'); refreshBar('Copied. Hover where it should go and use + to paste.'); }),
      tool('↑', 'Move up', function () { move(current, -1); }),
      tool('↓', 'Move down', function () { move(current, 1); }),
      linkBtns[0], linkBtns[1],
      openBtn,
      imgBtn = tool('Replace', 'Upload another picture, or change its description', function () { openImage(current); }),
      tool('Design', 'Size, spacing, colours, layout and details of this block', function () { select(current, true); openDesign(); }),
      tool('AI', 'Change this with AI', function () { askFor(current); }),
      tool('✕', 'Remove this (Undo, or + → paste, brings it back)', function () { del(current); })
    ]);
    document.body.append(itemBar);
    document.addEventListener('pointerover', function (e) {
      if (!editing || dragging || e.target.closest('[data-ed-ui]')) return;
      if (shell) {                                     // the workspace only outlines what a click would select
        var over = armed || (trial && trial.revert) ? null : e.target.closest('[data-e]');
        $$('.ed-hover').forEach(function (n) { n.classList.remove('ed-hover'); });
        if (over && over !== pinned && srcEl(keyOf(over))) over.classList.add('ed-hover');
        return;
      }
      if (pinned && pinned.isConnected) return;          // a clicked block stays selected until another is clicked
      // Stay on the block picked with ⤴ or clicked into while the pointer is on it or on what surrounds it
      // (the menu moves when ⤴ is pressed, leaving the pointer over the enclosing section).
      if (held && held.isConnected && (held.contains(e.target) || e.target.contains(held))) return;
      held = null;
      var it = e.target.closest('[data-e-list] > [data-e]') || e.target.closest('[data-e]');
      if (it && it !== current && srcEl(keyOf(it))) showItemBar(it);
    }, true);
    document.addEventListener('focusin', function (e) {  // typing in a block: its menu acts on that block
      var u = editing && e.target.closest && e.target.closest('[contenteditable][data-e]');
      if (u && u !== pinned) select(u, true);
    });
    addEventListener('scroll', function (e) { if (current && !itemBar.hidden && !(e.target.closest && e.target.closest('[data-ed-ui]'))) showItemBar(current); }, { passive: true, capture: true });
  }
  function rectOf(el) {                                // display:contents boxes have no rect of their own
    var r = el.getBoundingClientRect();
    if (r.width || !el.children.length) return r;
    var rs = Array.prototype.map.call(el.children, function (c) { return c.getBoundingClientRect(); });
    var top = Math.min.apply(null, rs.map(function (x) { return x.top; })), right = Math.max.apply(null, rs.map(function (x) { return x.right; }));
    return { top: top, right: right, width: right - Math.min.apply(null, rs.map(function (x) { return x.left; })),
      height: Math.max.apply(null, rs.map(function (x) { return x.bottom; })) - top };
  }
  function showItemBar(it) {
    var r = rectOf(it);
    if (!r.width || !r.height) return;
    current = it;
    var a = anchors(it)[0];
    linkBtns.forEach(function (b) { b.hidden = !(a && a.hasAttribute('href')); });
    openBtn.hidden = !opensWhat(it);
    if (imgBtn) imgBtn.hidden = it.tagName !== 'IMG';
    itemBar.hidden = false;
    // Above the block, but always on screen: a tall block's menu waits at the top edge.
    if (wordTools) wordTools.hidden = kindOf(keyOf(it)) !== 't';
    if (shell) itemBar.style.maxWidth = (innerWidth - 8) * shell.z + 'px';     // a phone is narrower than the menu: it wraps
    var z = shell ? 1 / shell.z : 1, tall = itemBar.offsetHeight * z, wide = itemBar.offsetWidth * z;
    var low = innerHeight - (bar && !shell ? bar.offsetHeight : 0) - tall - 4, gap = shell ? -8 * z : 2;
    itemBar.style.top = Math.max(4, Math.min(r.top - tall + gap, low)) + 'px';
    var side = !shell && innerWidth > 700 && $('.ed-drawer'), edge = side ? side.getBoundingClientRect().left : innerWidth;   // beside an open panel, not under it
    itemBar.style.left = Math.max(4, Math.min(r.right, edge - 8) - wide) + 'px';
    itemBar.style.visibility = r.top + r.height < 0 || r.top > innerHeight ? 'hidden' : '';
    $$('.ed-current').forEach(function (n) { n.classList.remove('ed-current'); });
    it.classList.add('ed-current');
    var comp = it.closest('[data-component]');
    if (comp && comp !== lastComp) refreshBar('Shared “' + comp.getAttribute('data-component') + '”: edits here change every copy, on every page.');
    lastComp = comp;
  }
  var lastComp = null;
  function siblings(it) { return Array.prototype.filter.call(it.parentElement.children, function (n) { return n.hasAttribute('data-e'); }); }
  function rekey(root, g) {
    [root].concat($$('[data-e]', root)).forEach(function (n) {
      var k = n.getAttribute('data-e');
      if (k) n.setAttribute('data-e', g + kindOf(k) + (maxKey[g] = (maxKey[g] || 0) + 1));
    });
    return root;
  }
  function gOf(it) { var c = compOf(keyOf(it)); return c ? c + '.' : keyOf(it).charAt(0) === 'g' ? 'g' : ''; }
  // New blocks after it, inside it (at the end) or instead of it: one op, one undo step.
  function insertAt(it, html, where) {
    syncUnits();
    var old = srcEl(keyOf(it)), nodes = fragments(src, html).map(function (n) { return rekey(n, gOf(it)); });
    if (!nodes.length) throw new Error('Nothing to add.');
    var gone = [];                                      // a copy must not repeat ids (anchors, form labels)
    nodes.forEach(function (node) {
      [node].concat($$('[id]', node)).forEach(function (n) {
        var dup = n.id && src.getElementById(n.id);
        if (dup && !(where === 'replace' && old.contains(dup))) { gone.push(n.id); n.removeAttribute('id'); }
      });
    });
    nodes.forEach(function (node) {
      [node].concat($$('[aria-labelledby], [aria-describedby], label[for]', node)).forEach(function (n) {
        ['aria-labelledby', 'aria-describedby', 'for'].forEach(function (a) {
          var v = n.getAttribute(a);
          if (v && v.split(/\s+/).some(function (id) { return gone.indexOf(id) >= 0; })) n.removeAttribute(a);
        });
      });
    });
    commit({ t: where, k: keyOf(it), html: nodes.map(function (n) { return n.outerHTML; }).join('') });
    if (where === 'replace') { itemBar.hidden = true; current = null; }
    var live = liveEl(keyOf(nodes[0]));
    if (live) { pinned = held = live; showItemBar(live); drawFrame(); live.scrollIntoView({ block: 'nearest' }); }
    return live;
  }
  function insertAfter(it, html) { return insertAt(it, html, 'after'); }
  function dup(it) { syncUnits(); insertAfter(it, srcEl(keyOf(it)).outerHTML); }
  function move(it, dir) {
    if (!siblings(it)[siblings(it).indexOf(it) + dir]) return;
    syncUnits();
    commit({ t: 'move', k: keyOf(it), dir: dir });
    showItemBar(it);
    drawFrame();
  }
  function del(it) {
    syncUnits();
    clip(it, 'Removed');
    commit({ t: 'del', k: keyOf(it) });
    unselect();
    refreshBar('Removed. Undo brings it back.');
  }

  // Clipboard: what was copied or removed, newest first, shared by all pages.
  function clips() { try { return JSON.parse(localStorage.getItem(CLIP_KEY)) || []; } catch (e) { return []; } }
  function clip(it, how) {
    syncUnits();
    var s = srcEl(keyOf(it));
    var label = how + ': ' + (s.textContent.replace(/\s+/g, ' ').trim().slice(0, 50) || '<' + s.tagName.toLowerCase() + '>') + ' (' + PAGE.replace('.html', '') + ')';
    var list = [{ label: label, html: s.outerHTML }].concat(clips()).slice(0, 12);
    try { localStorage.setItem(CLIP_KEY, JSON.stringify(list)); } catch (e) { /* full: nothing to paste later */ }
  }
  function openAdd(it) {
    var inList = /^(UL|OL)$/.test(it.parentElement.tagName);
    function choice(label, html, note) {
      return h('button', { type: 'button', className: 'ed-choice', on: { click: function () { d.close(); insertAfter(it, html); } } },
        [h('strong', { textContent: label }), note && h('small', { textContent: note })]);
    }
    var pasted = clips().map(function (c) { return choice(c.label, c.html); });
    var d = modal('Add after this', [
      h('h3', { textContent: 'Paste' }),
      pasted.length ? h('div', { className: 'ed-choices' }, pasted) : h('p', { className: 'ed-note', textContent: 'Nothing copied yet. Hover anything and press Copy; removed things also land here.' }),
      h('h3', { textContent: 'New' }),
      h('div', { className: 'ed-choices' }, [choice('Copy of this', srcEl(keyOf(it)).outerHTML, 'same style, then change the text')].concat(BLOCKS.map(function (b) {
        var html = b[1].replace('{k}', 't0');
        return choice(b[0], inList ? '<li data-e="t0">' + html.replace(/ data-e="t0"/, '') + '</li>' : html);
      })))
    ]);
  }

  /* ------------------------------------------------------------- images */
  function fileToBase64(blob) {
    return new Promise(function (ok, no) {
      var r = new FileReader();
      r.onload = function () { ok(String(r.result).split(',')[1]); };
      r.onerror = no;
      r.readAsDataURL(blob);
    });
  }
  function slug(name) {
    return name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'file';
  }
  async function keepUpload(path, type, blob) {
    var rec = { path: path, type: type, b64: await fileToBase64(blob) };
    ups[path] = rec;
    await idb('readwrite', function (st) { st.put(rec, path); }).catch(function () {
      refreshBar('This browser can’t keep new files until Save: save before leaving the page.');
    });
    return path;
  }
  // Big photos are scaled to 2000px on the long side before upload; small ones go up as they are.
  async function prepareImage(file) {
    if (file.type === 'image/svg+xml') {            // vector: no bitmap to resize, keep the file as it is
      return { path: await keepUpload(UPLOAD_DIR + '/' + slug(file.name) + '-' + Math.random().toString(36).slice(2, 6) + '.svg', file.type, file), w: 0, h: 0 };
    }
    var bmp = await createImageBitmap(file);
    var scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    var w = Math.round(bmp.width * scale), hgt = Math.round(bmp.height * scale);
    var ext = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[file.type] || 'jpg';
    var blob = file, type = file.type;
    if (file.type !== 'image/gif' && (scale < 1 || file.size > 700e3)) {
      var c = h('canvas', { width: w, height: hgt });
      c.getContext('2d').drawImage(bmp, 0, 0, w, hgt);
      type = file.type === 'image/png' ? 'image/webp' : 'image/jpeg'; // webp keeps transparency
      ext = type === 'image/webp' ? 'webp' : 'jpg';
      blob = await new Promise(function (ok) { c.toBlob(ok, type, 0.85); });
    }
    var path = await keepUpload(UPLOAD_DIR + '/' + slug(file.name) + '-' + Math.random().toString(36).slice(2, 6) + '.' + ext, type, blob);
    return { path: path, w: w, h: hgt };
  }
  function openImage(img) {
    var k = keyOf(img), s = srcEl(k);
    if (!s) return;
    var picked = null;
    var preview = h('img', { src: img.currentSrc || img.src, className: 'ed-preview', alt: '' });
    var file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/gif,image/svg+xml', on: { change: function () {
      picked = this.files[0];
      if (picked) preview.src = URL.createObjectURL(picked);
    } } });
    var alt = h('textarea', { rows: 3, value: s.getAttribute('alt') || '' });
    var decorative = s.getAttribute('alt') === '' && !s.closest('[data-e-list]');
    modal('Image', [
      preview,
      h('label', { className: 'ed-field' }, [h('span', { textContent: 'Replace with a new image' }), file]),
      h('label', { className: 'ed-field' }, [h('span', { textContent: decorative ? 'Description (empty: decorative, not read out)' : 'Description for screen readers and search engines' }), alt]),
      h('p', { className: 'ed-note', textContent: 'Copies of the same picture in this section (e.g. layered hero images, lightbox links) are replaced together.' })
    ], async function () {
      if (picked) {
        var up = await prepareImage(picked);
        commit({ t: 'img', k: k, old: s.getAttribute('src'), path: up.path, w: up.w, h: up.h });
      }
      if ((s.getAttribute('alt') || '') !== alt.value.trim()) commit({ t: 'attr', id: 'alt:' + k, k: k, a: { alt: alt.value.trim() } });
    });
  }

  /* --------------------------------------------------------- panels / modal */
  function modal(title, body, onOk, okLabel) {
    var d = h('dialog', { className: 'ed-modal', 'data-ed-ui': '' }, [
      h('h2', { textContent: title }),
      h('div', { className: 'ed-modal__body' }, body),
      h('p', { className: 'ed-modal__actions' }, [
        h('button', { type: 'button', className: 'ed-btn', textContent: onOk ? 'Cancel' : 'Close', on: { click: function () { d.close(); } } }),
        onOk && h('button', { type: 'button', className: 'ed-btn ed-btn--gold', textContent: okLabel || 'Apply', on: { click: async function () {
          this.disabled = true;
          try { await onOk(); d.close(); } catch (e) { alert(e.message); this.disabled = false; }
        } } })
      ])
    ]);
    d.addEventListener('close', function () { d.remove(); });
    UI.body.append(d);
    d.showModal();
    return d;
  }
  function drawer(title, body) {
    $$('.ed-drawer:not(.ed-agent)', UI).forEach(function (n) { n.remove(); });
    endLook();
    if (AG.el) AG.el.hidden = true;                      // still there: Claude may be working in it
    if (!shell) panel = null;
    var d = h('aside', { className: 'ed-drawer', 'data-ed-ui': '' }, [
      h('div', { className: 'ed-drawer__head' }, [h('h2', { textContent: title }),
        h('button', { type: 'button', className: 'ed-btn', textContent: 'Close', on: { click: function () { d.remove(); if (panel === d) panel = null; if (d.edClose) d.edClose(); } } })]),
      h('div', { className: 'ed-drawer__body' }, body)
    ]);
    if (shell) shell.root.classList.remove('ed-focus');
    (shell ? shell.root : document.body).append(d);
    return d;
  }
  // The Guide: what you want to do, how, and a button that takes you there.
  function guideParts() {
    var K = /Mac|iP/.test(navigator.platform) ? '⌘' : 'Ctrl+';
    function left(t) { return function () { if (shell) leftTab(t); else if (t === 'add') openLibrary(); else openLayers(); }; }
    var words = ['Words and pictures', ['Click any text and type. Shift+Enter starts a new line.', 'Right-click anything for its font, size, colours, alignment and corners. Select words first to style only those.', 'Copy style and Paste style, in the same menu, make one thing look like another.', 'Shift + right-click opens the browser’s own menu, for spelling.', 'Click a picture to select it, and again to replace it or describe it.']];
    var saving = ['Save, undo, preview', ['Your changes wait in this browser until you press Save, even if you change page or reload. Claude’s unsaved changes do, too. If something looks wrong or missing, press Refresh (the round arrow): the page is drawn again and nothing is lost. The number on Save shows how many.', 'Save publishes all of them, on every page. A card shows how far it is, also after a reload: usually under a minute.', 'Undo steps back through unsaved changes. Preview lets you use the site as a visitor.', HISTORY ? 'Every save is a checkpoint. Open Checkpoints to look at an earlier version, go back to it, or give one a name. Going back is a save, too, so you can undo it.' : ''], HISTORY && [['Open Checkpoints', openHistory]]];
    if (TEXT_ONLY) return [['This is a translated page', ['Click any text to change its words.', 'The layout, pictures and sections follow the original page. Change them there.', 'Need another wording? Select a text and ask AI.']], saving];
    return [
      words,
      ['Add something', ['“Add” has text, buttons, cards, videos and whole sections. Click one, or drag it onto the page.', 'Point between two sections and press “+ Add section”.', 'An empty box or section can be filled by dropping things in, or by AI.'],
        [['Open Add', left('add')], ['Add a section', function () { openSections(sectionSpot()); }], FORMS && ['Add a form', function () { openSections(sectionSpot(), 'Forms'); }]]],
      ['Move and arrange', ['Drag ⠿ to move a block. The blue line shows where it will land.', 'Drag its edges to resize it. Esc selects the block around it.', '“Layers” lists everything, also what is hidden or inside a pop-up. Drag to reorder, double-click to rename, use the eye to hide.', 'To place something anywhere, open Position and choose “Moves freely”.'],
        [['Open Layers', left('layers')]]],
      ['Change how it looks', ['Select a block: its size, spacing, colours and layout are in the panel.', 'In the phone view, style changes apply to phones only.']],
      ['Let AI do it', ['Select one thing, say what you want, and choose how much AI may change: only this block, everything inside it, or only its words.', 'The new version shows on the page. Keep it, try again, or discard it.', agentBtn && !agentBtn.hidden ? 'For bigger work, such as several pages or how the site behaves, use Agent: Claude Code, on your own subscription. Click what you mean first: Claude is told what is selected and which part of the page you see. Its edits show on the page as it works, marked “Not saved yet”. Nothing is live until you press Save. Your chats stay in this browser: carry on after a reload, or open one under Earlier chats.' : ''],
        [['Ask AI', function () { askFor(pinned); }], ['AI settings', function () { openAiSettings(); }], agentBtn && !agentBtn.hidden && ['Open Agent', function () { openAgent(); }]]],
      ['Pages and shared parts', [NEW_PAGES ? 'Start a new page empty, or as a copy of this one. It is a draft that only you see: work on it as long as you like, then press Save and tick it to publish. Nothing links to it until you add a link.' : '', 'The header, menu and footer are shared: change one and every page changes.', 'The page title and the text shown on Google and when shared are in the page settings.', Object.keys(DATA_FILES).length ? 'Some lists and messages come from “Site data”.' : ''],
        [NEW_PAGES && ['New page', newPage], ['Page settings', openPagePanel], Object.keys(DATA_FILES).length && ['Site data', function () { openDataPanel(); }]]],
      saving,
      ['Keyboard', [K + 'Z undo, ' + K + 'S save, ' + K + 'D duplicate, ' + K + 'C and ' + K + 'V copy and paste a block, also to another page.', 'Delete removes the selected block. Alt with ↑ or ↓ moves it.', shell ? 'V select, T text, I picture, B box, S section' + (FORMS ? ', F form' : '') + ', A all blocks.' : '']]
    ];
  }
  function guideTips() {
    return (GUIDE[PAGE] || []).map(function (t) {
      var target = t[1] && $(t[1]);
      return h('li', {}, [h('span', { textContent: t[0] }), target && tool('Show me', 'Scroll to it', function () { showMe(target); })]);
    });
  }
  function openGuide() {
    var tips = guideTips();
    var d = drawer('Guide', (tips.length ? [h('h3', { textContent: 'On this page' }), h('ul', { className: 'ed-guide' }, tips)] : []).concat(guideParts().map(function (g, i) {
      return h('details', { className: 'ed-group-d', open: i < 2 }, [h('summary', { textContent: g[0] }), h('ul', { className: 'ed-guide' }, g[1].filter(Boolean).map(function (t) { return h('li', { textContent: t }); })),
        g[2] && h('p', { className: 'ed-ai-run' }, g[2].filter(Boolean).map(function (b) { return tool(b[0], b[0], function () { d.remove(); b[1](); }); }))]);
    })));
  }
  function welcome() {                                  // once per browser, above the page's own settings
    try { if (TEXT_ONLY || localStorage.getItem('ed-welcome')) return null; } catch (e) { return null; }
    function done() { try { localStorage.setItem('ed-welcome', '1'); } catch (e) { /* storage off */ } box.remove(); }
    var box = h('div', { className: 'ed-askai ed-welcome' }, [h('strong', { textContent: 'New here?' }), h('ol', {}, ['Click anything on the page to change it.', 'Use Add for new blocks, sections and forms.', 'Press Save when you like it. Until then, only you see it.'].map(function (t) { return h('li', { textContent: t }); })),
      h('p', { className: 'ed-ai-run' }, [tool('Open the guide', 'How everything works', function () { done(); openGuide(); }), tool('Got it', 'Do not show this again', done)])]);
    return box;
  }
  function showMe(el) {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('ed-flash'); void el.offsetWidth; el.classList.add('ed-flash');
    setTimeout(function () { el.classList.remove('ed-flash'); }, 2600);
  }
  function openPagePanel() { if (src) drawer('This page · ' + PAGE, pageFields()); }
  function pageFields() {
    function meta(sel) { return src.querySelector(sel); }
    function field(label, value, hint, sels) {
      var input = h(value.length > 70 ? 'textarea' : 'input', { value: value, rows: 3, on: { change: function () {
        var v = this.value;
        sels.forEach(function (sel) { if (meta(sel)) commit({ t: 'head', id: 'head:' + sel, sel: sel, v: v }); });
      } } });
      return h('label', { className: 'ed-field' }, [h('span', { textContent: label }), input, hint && h('small', { textContent: hint })]);
    }
    var title = meta('title'), desc = meta('meta[name=description]'), ogt = meta('meta[property="og:title"]'), ogd = meta('meta[property="og:description"]');
    var imgs = $$('img[data-e]').filter(function (i) { return srcEl(keyOf(i)); });
    return [
      title && field('Page title (browser tab and Google)', title.textContent, null, ['title']),
      desc && field('Description (Google results)', desc.getAttribute('content'), 'About 150 characters.', ['meta[name=description]']),
      ogt && field('Title when shared (WhatsApp, Facebook…)', ogt.getAttribute('content'), null, ['meta[property="og:title"]', 'meta[name="twitter:title"]']),
      ogd && field('Description when shared', ogd.getAttribute('content'), null, ['meta[property="og:description"]', 'meta[name="twitter:description"]']),
      h('h3', { textContent: 'Images on this page (' + imgs.length + ')' }),
      h('div', { className: 'ed-thumbs' }, imgs.map(function (i) {
        return h('button', { type: 'button', title: srcEl(keyOf(i)).getAttribute('alt') || '(decorative)', on: { click: function () { openImage(i); } } },
          [h('img', { src: i.currentSrc || i.src, alt: '' })]);
      }))
    ];
  }

  /* ------------------------------------------------------------ site data */
  async function loadData(path) {
    if (data[path]) return data[path];
    var f = draft.files[(draft.dir || '') + path] || await api('file?path=' + encodeURIComponent(path));
    var m = /^([\s\S]*?window\.[A-Za-z_$][\w$]* = )([\s\S]*);\s*$/.exec(f.content);
    if (!m) throw new Error(path + ' must look like:  window.NAME = { …JSON… };');
    var kept = draft.data[path];
    var obj = kept ? kept.obj : JSON.parse(m[2]);
    return (data[path] = { obj: obj, last: JSON.stringify(obj), sha: kept ? kept.sha : f.sha, prefix: m[1], open: new Set(), templates: templates(JSON.parse(m[2])) });
  }
  // First item of every array, blanked: the template for "Add" once a list has been emptied.
  function templates(obj, path, out) {
    out = out || {};
    if (Array.isArray(obj)) { if (obj.length) out[path] = blank(obj[0]); obj.forEach(function (v) { templates(v, path + '[]', out); }); }
    else if (obj && typeof obj === 'object') Object.keys(obj).forEach(function (k) { templates(obj[k], (path ? path + '.' : '') + k, out); });
    return out;
  }
  function blank(v) {
    if (Array.isArray(v)) return v.map(blank);
    if (v && typeof v === 'object') { var o = {}; Object.keys(v).forEach(function (k) { o[k] = blank(v[k]); }); return o; }
    return typeof v === 'string' ? '' : typeof v === 'boolean' ? false : v;
  }
  function humanize(k) { return String(k).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, function (c) { return c.toUpperCase(); }); }
  function summary(v, i) {
    if (Array.isArray(v)) return v.filter(function (x) { return typeof x !== 'object'; }).join(' → ') || '#' + (i + 1);
    if (v && typeof v === 'object') {
      var name = ['title', 'name', 'label', 'heading', 'caption', 'id'].map(function (k) { return v[k]; }).filter(Boolean)[0] ||
        Object.keys(v).map(function (k) { return v[k]; }).filter(function (x) { return typeof x === 'string' && x.trim(); })[0];
      var when = v.date || v.year;
      return (when ? when + ' · ' : '') + (name || '#' + (i + 1));
    }
    return String(v === null ? '' : v) || '(empty)';
  }

  // pathArg / focus: open this file with this dotted path (e.g. "markets" or "shop.items[2]") expanded.
  async function openDataPanel(pathArg, focus) {
    var pick = h('select', { className: 'ed-select' }, Object.keys(DATA_FILES).map(function (p) {
      return h('option', { value: p, textContent: DATA_FILES[p] });
    }));
    var box = h('div', { className: 'ed-data' });
    drawer('Site data', [pick, h('p', { className: 'ed-note', textContent: 'Changes go public when you Save. “+ Add” at the end of a list adds an entry.' }), box]);
    async function show() {
      box.textContent = 'Loading…';
      try {
        var d = await loadData(pick.value);
        if (typeof focus === 'string') {
          for (var i = 1; i <= focus.length; i++) if (i === focus.length || /[.[]/.test(focus[i])) d.open.add(focus.slice(0, i)); // a, a.b, a.b[2]
          focus = null;
        }
        box.textContent = '';
        render(box, d, pick.value);
        var target = $('details[data-path="' + CSS.escape(focusPath) + '"]', box);
        if (target) target.scrollIntoView({ block: 'start' });
      } catch (e) { box.textContent = e.message; }
    }
    var focusPath = typeof focus === 'string' ? focus : '';
    pick.addEventListener('change', show);
    if (typeof pathArg === 'string') pick.value = pathArg;
    show();
  }

  var burst = {};
  // typing: keystrokes in a row count as one edit (and one undo step); anything else is its own.
  function markData(file, d, typing) {
    var kept = draft.data[file] = draft.data[file] || { sha: d.sha, prefix: d.prefix, n: 0 };
    kept.obj = d.obj;
    if (!typing || !burst[file]) {
      kept.n++;
      draft.hist.push({ file: file, seq: ++draft.seq, before: d.last, sha: kept.sha, prefix: kept.prefix });
      if (draft.hist.length > 40) draft.hist.shift();
      draft.redo = [];
    }
    d.last = JSON.stringify(d.obj);
    clearTimeout(burst[file]);
    burst[file] = typing ? setTimeout(function () { burst[file] = 0; }, 1500) : 0;
    writeDraft(); refreshBar();
  }
  function render(box, d, file) {
    var pt = 0;
    function changed(typing) {
      markData(file, d, typing);
      clearTimeout(pt);
      pt = setTimeout(function () { previewData(file, d.obj); }, 250);
    }
    function rerender() { var y = box.parentElement.scrollTop; box.textContent = ''; render(box, d, file); box.parentElement.scrollTop = y; }
    function node(parent, holder, key, label, path) {
      var v = holder[key];
      if (v && typeof v === 'object') {
        var det = h('details', { open: d.open.has(path), 'data-path': path, on: { toggle: function () { if (det.open) d.open.add(path); else d.open.delete(path); } } });
        det.append(h('summary', { textContent: label + (Array.isArray(v) ? ' (' + v.length + ')' : '') }));
        parent.append(det);
        if (Array.isArray(v)) {
          v.forEach(function (item, i) {
            var row = h('div', { className: 'ed-row' });
            var tools = h('span', { className: 'ed-row__tools' }, [
              tool('⧉', 'Duplicate', function () { v.splice(i + 1, 0, JSON.parse(JSON.stringify(item))); changed(); rerender(); }),
              tool('↑', 'Move up', function () { if (i) { v.splice(i - 1, 0, v.splice(i, 1)[0]); changed(); rerender(); } }),
              tool('↓', 'Move down', function () { if (i < v.length - 1) { v.splice(i + 1, 0, v.splice(i, 1)[0]); changed(); rerender(); } }),
              tool('✕', 'Delete', function () { if (confirm('Delete “' + summary(item, i) + '”?')) { v.splice(i, 1); changed(); rerender(); } })
            ]);
            row.append(tools);
            det.append(row);
            node(row, v, i, item && typeof item === 'object' ? summary(item, i) : '#' + (i + 1), path + '[' + i + ']');
          });
          det.append(tool('+ Add', 'Add a new blank entry at the end', function () {
            var t = v.length ? blank(v[v.length - 1]) : d.templates[path.replace(/\[\d+\]/g, '[]')];
            v.push(t === undefined ? '' : JSON.parse(JSON.stringify(t)));
            d.open.add(path);
            d.open.add(path + '[' + (v.length - 1) + ']');
            changed(); rerender();
          }));
        } else {
          Object.keys(v).forEach(function (k) { node(det, v, k, humanize(k), path + '.' + k); });
        }
        return;
      }
      var input;
      if (typeof v === 'boolean') {
        input = h('input', { type: 'checkbox', checked: v, on: { change: function () { holder[key] = this.checked; changed(true); } } });
      } else if (typeof v === 'number') {
        input = h('input', { type: 'number', step: 'any', value: v, on: { input: function () { holder[key] = this.value === '' ? null : Number(this.value); changed(true); } } });
      } else {
        var s = v == null ? '' : String(v);
        var date = key === 'date' || /^\d{4}-\d\d-\d\d$/.test(s);
        var attrs = { value: s, on: { input: function () {
          var t = this.value;
          holder[key] = v === null ? (t === '' ? null : /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : t) : t;
          changed(true);
        } } };
        if (date) attrs.type = 'date'; else if (s.length > 60) attrs.rows = Math.min(8, Math.ceil(s.length / 55) + 1);
        input = h(!date && s.length > 60 ? 'textarea' : 'input', attrs);
        if (/REPLACE/.test(s)) input.classList.add('ed-placeholder');
      }
      parent.append(h('label', { className: 'ed-field' + (typeof v === 'boolean' ? ' ed-field--check' : '') }, [h('span', { textContent: label }), input]));
    }
    Object.keys(d.obj).forEach(function (k) { node(box, d.obj, k, humanize(k), k); });
  }

  // Show unsaved data on the page, if the site gives a way to redraw from it (see README).
  function previewData(path, obj) {
    if (!HOOKS.dataChanged) return;
    HOOKS.dataChanged(path, obj);
    fixUploads();
    decorate();
  }

  /* ---------------------------------------------------------- on-page handles */
  // While editing: “Change video / audio” buttons on players, and handles on lists drawn from a data
  // file (dataRegions). A region gets per-item handles when it has one child element per list item.
  async function editData(file, fn, redraw) {
    var d = await loadData(file);
    fn(d.obj);
    markData(file, d, redraw === false);
    if (redraw !== false) previewData(file, d.obj);
  }
  function getPath(obj, path) {
    return path.split('.').reduce(function (o, k) { return o == null ? o : o[k]; }, obj);
  }
  function nudge(list, i, dir) { var j = i + dir; if (j >= 0 && j < list.length) list.splice(j, 0, list.splice(i, 1)[0]); }
  function ov(tag, attrs, kids) { attrs.className = 'ed-ov ' + (attrs.className || ''); attrs['data-ed-ui'] = ''; return h(tag, attrs, kids); }
  var IMAGE_FIELDS = ['src', 'image', 'img', 'photo', 'picture'];

  function decorate() {
    $$('.ed-ov').forEach(function (n) { n.remove(); });
    $$('.ed-ov-item').forEach(function (n) { n.classList.remove('ed-ov-item'); });
    if (!editing) return;
    videos(document.body).forEach(function (f) {
      if (f.tagName === 'IFRAME' && !inRegion(f)) f.before(ov('p', { className: 'ed-ov-bar' }, [tool('▶ Change video', 'Paste a different YouTube link', function () { openVideo(f); })]));
    });
    $$('audio').forEach(function (a) {
      if (!inRegion(a)) a.before(ov('p', { className: 'ed-ov-bar' }, [tool('♪ Change audio', 'Upload, replace or remove this audio', function () { openClip(a); })]));
    });
    DATA_REGIONS.forEach(function (r) {
      loadData(r[1]).then(function (d) { if (editing) $$(r[0]).forEach(function (el) { regionHandles(el, r, d); }); }, function () {});
    });
  }
  function regionHandles(el, r, d) {
    var file = r[1], path = r[2], list = getPath(d.obj, path);
    if (!Array.isArray(list)) return;
    var items = Array.prototype.filter.call(el.children, function (c) { return !c.hasAttribute('data-ed-ui'); });
    var tpl = d.templates[path.replace(/\[\d+\]/g, '[]')] || {};
    var field = tpl && typeof tpl === 'object' ? IMAGE_FIELDS.filter(function (k) { return k in tpl; })[0] : null;
    var bar = [tool('+ Add', 'Add a new entry at the end', function () {
      editData(file, function (o) { var l = getPath(o, path); l.push(JSON.parse(JSON.stringify(l.length ? blank(l[l.length - 1]) : tpl))); })
        .then(function () { openDataPanel(file, path + '[' + (getPath(d.obj, path).length - 1) + ']'); });
    })];
    if (field) {
      var pick = h('input', { type: 'file', multiple: true, accept: 'image/jpeg,image/png,image/webp,image/gif,image/svg+xml', hidden: true, on: { change: async function () {
        var files = Array.prototype.slice.call(this.files), added = [];
        try {
          for (var i = 0; i < files.length; i++) {
            refreshBar('Preparing image ' + (i + 1) + ' of ' + files.length + '…');
            var up = await prepareImage(files[i]), item = JSON.parse(JSON.stringify(tpl));
            item[field] = up.path;
            if ('w' in item && up.w) { item.w = up.w; item.h = up.h; }
            added.push(item);
          }
        } catch (e) { alert(e.message); }
        if (added.length) await editData(file, function (o) { Array.prototype.push.apply(getPath(o, path), added); });
        refreshBar(added.length ? 'Added ' + added.length + ' at the end. Use ✎ on each to fill in the rest.' : null);
      } } });
      bar.push(tool('+ Add images', 'Upload one or more images, each becomes a new entry', function () { pick.click(); }), pick);
    }
    el.before(ov('p', { className: 'ed-ov-bar' }, bar));
    if (items.length !== list.length) return;          // can't tell which element is which entry
    items.forEach(function (it, i) {
      it.classList.add('ed-ov-item');
      it.append(ov('span', { className: 'ed-ov-tools' }, [
        tool('↑', 'Move earlier', function () { editData(file, function (o) { nudge(getPath(o, path), i, -1); }); }),
        tool('↓', 'Move later', function () { editData(file, function (o) { nudge(getPath(o, path), i, 1); }); }),
        tool('⧉', 'Duplicate', function () { editData(file, function (o) { var l = getPath(o, path); l.splice(i + 1, 0, JSON.parse(JSON.stringify(l[i]))); }); }),
        tool('✎', 'Edit this entry', function () { openDataPanel(file, path + '[' + i + ']'); }),
        tool('✕', 'Remove', function () { if (confirm('Remove this entry?')) editData(file, function (o) { getPath(o, path).splice(i, 1); }); })
      ]));
    });
  }

  /* ---------------------------------------------------------------- save */
  function fixNav(d, page) {
    $$('header nav a, #mobile-menu nav a', d).forEach(function (a) {
      if (pageOfHref(a.getAttribute('href'), page) === page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
  }

  // The files the unsaved edits make: { files: [{ path, sha, content | base64 }], names }.
  // skip: new pages that stay drafts: they come back in kept, with their edits written into them.
  async function collect(skip) {
    var files = [], names = [], kept = {};
    var shared = touchedComps(), docs = [];
    var pages = draft.global.length || shared.length ? PAGES.slice() : editedPages();
    Object.keys(draft.made).forEach(function (p) { if (pages.indexOf(p) < 0) pages.push(p); });
    for (var i = 0; i < pages.length; i++) {
      var p = pages[i], d, sha, before;
      if (p === PAGE) { d = src; sha = srcSha; before = null; }
      else {
        if (busy) refreshBar('Saving… ' + p);
        var made = draft.made[p], f = made ? { content: made.html, sha: made.sha } : await api('file?path=' + p).catch(function (e) { if (e.status === 404 && CFG_PAGES.indexOf(p) < 0) return null; throw e; });
        if (!f) continue;                             // a page made here that is gone from the repo
        d = parseHtml(f.content); sha = f.sha; before = made ? null : f.content;
        var lost = opsFor(p).filter(function (op) { return !apply(op, d, null) && !isGlobal(op); }).length; // shared-block keys a page lacks are fine
        if (lost) throw new Error(p + ' changed since you edited it (' + lost + ' edit' + (lost > 1 ? 's' : '') + ' no longer fit). Open it, check, and save again.');
      }
      docs.push({ p: p, d: d, sha: sha, before: before });
    }
    // Every copy of an edited component, on every page, becomes the same as the copy on the page it
    // was last edited on: copies that had drifted apart (a hand edit, an older page) are mended too.
    shared.forEach(function (name) {
      var origin = draft.comps.filter(function (op) { return compOf(op.k) === name; }).pop().page;
      var ref = docs.filter(function (x) { return x.p === origin && compsIn(x.d, name).length; })[0] ||
        docs.filter(function (x) { return compsIn(x.d, name).length; })[0];
      if (!ref) return;
      var canon = rootless(compsIn(ref.d, name)[0]);
      docs.forEach(function (x) {
        compsIn(x.d, name).forEach(function (n) {
          if (rootless(n) === canon) return;
          var fresh = fragments(x.d, canon)[0];
          if (n.hasAttribute('data-e')) fresh.setAttribute('data-e', n.getAttribute('data-e'));  // its key in this page stays
          n.replaceWith(fresh);
        });
      });
    });
    docs.forEach(function (x) {
      (GLOBAL_BLOCKS.length || shared.length) && fixNav(x.d, x.p);
      var out = serialize(x.d);
      if (skip && skip.indexOf(x.p) >= 0) { kept[x.p] = { html: out, seq: 0, isNew: true }; return; }
      if (out !== x.before) { files.push({ path: x.p, sha: x.sha, content: out }); names.push(x.p); }
    });
    Object.keys(draft.data).forEach(function (p) {
      var k = draft.data[p];
      if (!k.n) return;
      files.push({ path: p, sha: k.sha, content: k.prefix + JSON.stringify(k.obj, null, 2) + ';\n' });
      names.push(DATA_FILES[p] || p);
    });
    Object.keys(draft.files).forEach(function (p) {
      var dir = draft.dir || '', own = p.indexOf(dir) === 0 ? p.slice(dir.length) : '';
      if (own && draft.data[own] && draft.data[own].n) return;                              // edited since: that is in there already
      files.push(own ? { path: own, sha: draft.files[p].sha, content: draft.files[p].content } : { path: p, repo: true, sha: draft.files[p].sha, content: draft.files[p].content });
      names.push(own || p);
    });
    var html = files.map(function (f) { return f.content; }).join('\n');
    Object.keys(ups).forEach(function (p) {
      if (html.indexOf(p) >= 0) files.push({ path: p, base64: ups[p].b64 });  // only images still used somewhere
    });
    return { files: files, names: names, kept: kept };
  }
  function save() {
    syncUnits();
    if (busy || looking || agentBusy() || !pending()) return;
    var news = newDrafts();
    if (!news.length) return publish();
    // A page that is not finished must not go out with a small change elsewhere.
    var ticks = news.map(function (p) { return h('input', { type: 'checkbox', value: p, checked: p === PAGE }); });
    modal('Publish', [h('p', { textContent: news.length > 1 ? 'These pages are still drafts. Tick the ones to publish now.' : 'This page is still a draft. Tick it to publish it now.' })]
      .concat(news.map(function (p, i) { return h('label', { className: 'ed-field ed-field--check' }, [h('span', { textContent: pageLabel(p) + ' (' + servedUrl(p) + ')' }), ticks[i]]); }))
      .concat(h('p', { className: 'ed-note', textContent: 'Anything left unticked stays a draft that only you see. Your changes to pages that are already public are published.' })),
    function () { publish(ticks.filter(function (t) { return !t.checked; }).map(function (t) { return t.value; })); }, 'Publish');
  }
  async function publish(skip) {
    busy = true;
    refreshBar('Saving…');
    try {
      var out = await collect(skip), files = out.files, names = out.names, keeps = Object.keys(out.kept).length, dir = draft.dir;
      if (!files.length && keeps) { busy = false; return refreshBar('Nothing published. ' + (keeps > 1 ? 'Your drafts are' : 'Your draft is') + ' still here.'); }
      if (!files.length) { clearDraft(); busy = false; return refreshBar(); }
      var news = newDrafts().filter(function (p) { return !out.kept[p]; }), title = news.length === 1 && names.length === 1 ? 'New page ' + news[0] : 'Edit ' + names.join(', ');
      var done = await (dir == null ? api('save', { files: files, message: title })     // pages and data only; what Claude made may be any file
        : api('agent/save', { files: files.map(function (f) { return { path: f.repo ? f.path : dir + f.path, sha: f.sha, content: f.content, base64: f.base64 }; }), message: title }));
      clearDraft(true);
      keepDrafts(out.kept, dir);
      if (news.length) try { localStorage.setItem(PAGES_KEY, JSON.stringify(myPages().concat(news))); } catch (e) { /* picker just won't list it */ }
      saved(files.filter(function (f) { return !f.repo; }), done.commit, savedTitle(title));
    } catch (e) {
      busy = false;
      refreshBar('Not saved: ' + e.message);
      alert('Not saved. Your edits are still here.\n\n' + e.message);
    }
  }
  function keepDrafts(kept, dir) {
    if (!Object.keys(kept).length) return;
    draft.made = kept;
    if (dir != null) draft.dir = dir;
    writeDraft();
  }
  function dropDraft(p) {
    if (busy || agentBusy() || !confirm('Delete the draft “' + pageLabel(p) + '”? This cannot be undone.')) return;
    syncUnits();
    delete draft.made[p]; delete draft.pages[p];
    PAGES = PAGES.filter(function (x) { return x !== p; });
    draft.redo = draft.redo.filter(function (r) { return r.page !== p; });
    writeDraft();
    if (p === PAGE) return go('/');
    leftTab(); refreshBar();
  }
  // keep: the new pictures stay in this browser until they are live, so the saved version can show them.
  function clearDraft(keep) {
    draft = noDraft();
    if (!keep) { ups = {}; idb('readwrite', function (st) { st.clear(); }).catch(function () {}); }
    try {
      localStorage.removeItem(DRAFT_KEY);
      Object.keys(localStorage).forEach(function (k) { if (k.indexOf('ed-up:') === 0) localStorage.removeItem(k); }); // older drafts
    } catch (e) { /* storage off */ }
  }

  /* ------------------------------------------------- publishing, checkpoints */
  // A save is a commit; a deploy then makes it live. Until it is, the canvas shows the saved version, also
  // after a reload, with a card that says how far the deploy is. Every save can be looked at again and put
  // back: that is a new save, so going back can be undone, too.
  var HISTORY = false, PUB_KEY = 'ed-publishing', looking = null, version = null, holding = null;   // holding: shows the version being published; no editing meanwhile
  function readPub() { try { return JSON.parse(localStorage.getItem(PUB_KEY)); } catch (e) { return null; } }
  function writePub(rec) { try { if (rec) localStorage.setItem(PUB_KEY, JSON.stringify(rec)); else localStorage.removeItem(PUB_KEY); } catch (e) { /* storage off */ } }

  // A version of a page over the canvas, to look at only. files: site path → text that differs from the live site.
  function showVersion(page, html, files, y) {
    hideVersion();
    version = versionFrame(page, html, files || {}, y || 0, 'Saved version of ' + pageLabel(page));
    version.className = 'ed-version';
    if (shell) { shell.over = version; shell.board.append(version); shell.layout(); } else document.body.append(version);
  }
  function hideVersion() {
    $$('.ed-version', UI).forEach(function (n) { n.remove(); });      // also one a page before this one left there
    version = null;
    if (shell) shell.over = AG.view || null;
  }
  function placeY() { try { var s = JSON.parse(sessionStorage.getItem('ed-place') || 'null'); return s && s.p === PAGE ? s.y : 0; } catch (e) { return 0; } }

  function pubCard(kids, state) {
    $$('.ed-publish', UI).forEach(function (n) { n.remove(); });
    var c = h('section', { className: 'ed-publish', 'data-ed-ui': '', 'data-state': state || '', 'aria-label': 'Publishing' }, kids);
    (shell ? shell.root : document.body).append(c);
    return c;
  }
  function pubBtn(label, fn, gold) { return h('button', { type: 'button', className: 'ed-btn' + (gold ? ' ed-btn--gold' : ''), textContent: label, on: { click: fn } }); }
  // Asks how the deploy is going until it is over. o: { commit, at, title, live(): is it live? (or not given), done() }
  function watchPublish(o) {
    var at = o.at || Date.now(), info = { state: HISTORY ? 'queued' : 'unknown', steps: [] }, doneAt = 0, over = false;
    var title = h('strong', { role: 'status' }), left = h('span', { className: 'ed-pub-left' }), bar = h('progress', { max: 100, value: 3 }), list = h('ol', {}), note = h('p', { className: 'ed-note' }), acts = h('p', { className: 'ed-ai-run' });
    var card = pubCard([h('div', { className: 'ed-pub-head' }, [title, left]), bar, list, note, acts], 'running');
    function draw() {
      var s = info.steps || [], secs = (Date.now() - at) / 1000, usual = info.usual || 60, bad = info.state === 'failed';
      function kind(n) { return /wrangler|deploy|publish|upload/i.test(n) ? 2 : /build|generate|commit/i.test(n) ? 1 : 0; }
      var rows = [['Saved', 'done']].concat(['Getting ready', 'Building the pages', 'Putting it live'].map(function (label, i) {
        var mine = s.filter(function (x) { return kind(x.name) === i && x.state !== 'skipped'; });
        if (s.length && !mine.length) return null;
        var has = function (st) { return mine.some(function (x) { return x.state === st; }); };
        return [label, has('failed') ? 'failed' : info.state === 'done' || (mine.length && mine.every(function (x) { return x.state === 'done'; })) ? 'done'
          : has('running') || has('done') || (!s.length && i === (info.state === 'unknown' ? 2 : 0)) ? 'running' : 'waiting'];
      }).filter(Boolean));
      if (info.state === 'done' && o.live) rows[rows.length - 1][1] = 'running';      // deployed, on its way to the network
      list.replaceChildren.apply(list, rows.map(function (r) { return h('li', { 'data-s': r[1] }, [r[0], h('span', { className: 'ed-vh', textContent: ': ' + r[1] })]); }));
      card.setAttribute('data-state', bad ? 'failed' : 'running');
      title.textContent = bad ? 'It did not go live' : 'Publishing' + (o.title ? ': ' + o.title : '');
      bar.hidden = bad;
      bar.value = info.state === 'done' ? 97 : Math.min(95, Math.max(3, secs / usual * 100));
      var rest = Math.ceil((usual - secs) / 5) * 5;
      left.textContent = bad ? '' : info.state === 'done' ? 'almost there' : rest > 0 ? 'about ' + rest + ' seconds' : 'any moment now';
      var broke = s.filter(function (x) { return x.state === 'failed'; })[0];
      note.textContent = bad ? 'Your save is kept, and the site still shows the version before it. It stopped at “' + (broke ? broke.name : 'the deploy') + '”.'
        : secs > 240 ? 'This takes longer than usual. Your save is kept. Check that your deploy works, then reload.'
        : o.live ? 'Your changes are saved. You can edit again when this is done, and closing the page is fine.' : 'Your changes are saved. You can go on editing.';
      if (bad && o.failed) o.failed();
      var want = bad ? 'bad' : secs > 240 ? 'slow' : '';
      if (acts.getAttribute('data-k') === want) return;
      acts.setAttribute('data-k', want);
      acts.replaceChildren.apply(acts, !want ? [] : [
        bad && info.run && pubBtn('Try again', async function () {
          this.disabled = true;
          try { await api('publish', { run: info.run }); } catch (e) { note.textContent = 'Could not start it again: ' + e.message; return; }
          at = Date.now(); info = { state: 'queued', steps: [], usual: info.usual }; draw();
        }, true),
        bad && HISTORY && pubBtn('Checkpoints', openHistory), pubBtn('Reload', function () { location.reload(); })].filter(Boolean));
    }
    async function poll() {
      if (over || !card.isConnected) return;
      var got = await Promise.all([
        HISTORY ? api('publish' + (o.commit ? '?commit=' + o.commit : '')).catch(function () { return null; }) : null,
        o.live ? o.live().catch(function () { return false; }) : null]);
      if (over || !card.isConnected) return;
      if (got[0]) info = got[0];
      if (info.state === 'done') doneAt = doneAt || Date.now(); else doneAt = 0;
      if (o.live ? got[1] : info.state === 'done') { over = true; card.setAttribute('data-state', 'done'); return o.done(); }
      if (!o.live && info.state === 'unknown' && Date.now() - at > 9e4) { over = true; writePub(null); return card.remove(); }
      draw();
      setTimeout(poll, info.state === 'failed' ? 8000 : 2500);
    }
    var tick = setInterval(function () { if (over || !card.isConnected) clearInterval(tick); else draw(); }, 1000);
    draw(); poll();
  }
  // Holds the editor, showing the saved version, until the live file matches; then reloads (or opens `then`).
  // o: { commit, title, files: what was saved (site path → text), then, at, y }. expected null: ask the deploy only.
  function waitForPublish(path, expected, o) {
    var files = o.files || {}, y = o.y == null ? scrollY : o.y, rec = { commit: o.commit, at: o.at || Date.now(), title: o.title || '' };
    if (o.commit) writePub(rec);
    lock('Saved. Publishing…');
    if (shell) shell.sheet('');
    holding = function () {
      if (files[PAGE] != null) showVersion(PAGE, files[PAGE], files, y);
      else if (o.then && files[path] != null) showVersion(path, files[path], files, 0);
    };
    holding();
    watchPublish({ commit: o.commit, at: rec.at, title: o.title, live: expected == null ? null : function () { return fetchServed(path).then(function (now) { return sameFile(now, expected); }); },
      failed: function () { busy = false; status.textContent = 'Saved, but not live yet.'; },       // Checkpoints can go back from here
      done: function () {
        writePub(null);
        try { sessionStorage.setItem('ed-live', JSON.stringify(rec)); } catch (e) { /* storage off */ }
        if (o.then) location.href = o.then; else location.reload();
      } });
  }
  function saved(files, commit, title) {                 // after a save: [{ path, content }] of this site
    var by = {}, own = files.filter(function (f) { return f.content != null && !isTextPage(f.path); });
    files.forEach(function (f) { if (f.content != null) by[f.path] = f.content; });
    var w = own.filter(function (f) { return f.path === PAGE; })[0] || own.filter(function (f) { return /\.(html|css|js)$/.test(f.path); })[0] || files.filter(function (f) { return f.content != null; })[0];
    keepPlace();
    waitForPublish(w ? w.path : PAGE, w ? w.content : null, { commit: commit, title: title, files: by });
  }
  // On every page, once it is loaded: a deploy still going (this page is not part of it), or one that just ended.
  function pubResume() {
    var just = null, rec = readPub();
    try { just = JSON.parse(sessionStorage.getItem('ed-live')); sessionStorage.removeItem('ed-live'); } catch (e) { /* storage off */ }
    if (just) return pubDone(just);
    if (!rec || !HISTORY) return;
    if (Date.now() - rec.at > 15 * 60e3) return writePub(null);
    watchPublish({ commit: rec.commit, at: rec.at, title: rec.title, done: function () { writePub(null); pubDone(rec, true); } });
  }
  function pubDone(rec, reload) {
    var card = pubCard([h('div', { className: 'ed-pub-head' }, [h('strong', { role: 'status', textContent: 'It’s live' }), pubBtn('Close', function () { card.remove(); })]),
      h('p', { className: 'ed-note', textContent: (rec.title ? rec.title + '. ' : '') + 'Visitors see it now.' }),
      h('p', { className: 'ed-ai-run' }, [reload && pubBtn('Show it here', function () { keepPlace(); location.reload(); }, true),
        HISTORY && rec.commit && pubBtn('Undo this save', function () { card.remove(); undoSave(rec.commit); }), HISTORY && pubBtn('Checkpoints', function () { card.remove(); openHistory(); })].filter(Boolean))], 'done');
    if (!reload) setTimeout(function () { if (!card.matches(':hover, :focus-within')) card.remove(); }, 20000);
  }

  function savedTitle(t) {
    var m;
    if ((m = /^Edit (\S+\.\w+(?:, \S+)*)$/.exec(t))) { var p = m[1].split(', '); return 'Edited ' + p.slice(0, 3).map(function (f) { return /\.html$/.test(f) ? pageLabel(f) : DATA_FILES[f] || f; }).join(', ') + (p.length > 3 ? ' and ' + (p.length - 3) + ' more' : ''); }
    if ((m = /^New page (\S+\.html)$/.exec(t))) return 'New page: ' + pageLabel(m[1]);
    if ((m = /^Restore: (.*)$/.exec(t))) return 'Went back to: ' + savedTitle(m[1]);
    return t;
  }
  function dayOf(d) {
    var a = new Date(d).setHours(0, 0, 0, 0), days = Math.round((new Date().setHours(0, 0, 0, 0) - a) / 864e5);
    return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : new Date(d).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'long', year: days > 300 ? 'numeric' : undefined });
  }
  function timeOf(d) { return new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  function verName(v) { return v.names.length ? '“' + v.names[0] + '”' : savedTitle(v.title); }

  function openHistory() {
    if (agentBusy()) return;
    var n = pending(), head = '', page = 0, last = '', first = true, people = {};
    var name = h('input', { type: 'text', placeholder: 'e.g. Before the new homepage', maxLength: 60, 'aria-label': 'Name of the checkpoint' });
    var said = h('p', { className: 'ed-note', role: 'status', textContent: n ? 'A checkpoint holds what is saved. Your ' + n + ' unsaved edit' + (n > 1 ? 's are' : ' is') + ' not in it: press Save first.' : 'Every save is kept below by itself. Name one to find it easily.' });
    var add = pubBtn('Save checkpoint', async function () {
      add.disabled = true;
      try { var c = await api('history/checkpoint', { name: name.value }); name.value = ''; said.textContent = 'Checkpoint “' + c.name + '” saved.'; restart(); }
      catch (e) { said.textContent = e.message; }
      add.disabled = false;
    }, true);
    name.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); add.click(); } });
    var list = h('div', { className: 'ed-vers' }), more = pubBtn('Show older', load), look = h('div', { className: 'ed-looking' });
    var d = drawer('Checkpoints', [look, h('div', { className: 'ed-ver-new' }, [name, add]), said, list, more]);
    d.edClose = endLook;                                // closing it goes back to now
    more.hidden = true;
    function restart() { page = 0; last = ''; first = true; load(); }
    async function load() {
      more.disabled = true;
      if (!page) list.replaceChildren(h('p', { className: 'ed-note', textContent: 'Loading…' }));
      try {
        var r = await api('history?page=' + (page + 1));
        if (!page) { list.replaceChildren(); head = r.head; }
        page++;
        r.items.forEach(function (v) { people[v.by] = 1; });
        r.items.forEach(function (v, i) {
          var day = dayOf(v.when), now = first; first = false;
          if (day !== last) { list.append(h('h3', { textContent: day })); last = day; }
          var prev = now && r.items.slice(i + 1)[0];
          list.append(h('article', { className: 'ed-ver', 'data-sha': v.sha }, [
            h('div', {}, [h('strong', { textContent: savedTitle(v.title.replace(/ \[skip ci\]$/, '')) }), h('small', { textContent: timeOf(v.when) + (Object.keys(people).length > 1 ? ' · ' + v.by : '') + (now ? ' · newest' : '') })]),
            v.names.length && h('p', { className: 'ed-ver-names' }, v.names.map(function (t) { return h('span', { textContent: t }); })),
            h('p', { className: 'ed-ai-run' }, now ? [prev && pubBtn('Undo this save', function () { restore(prev, head); })].filter(Boolean)
              : [pubBtn('Look', function () { lookAt(v, head, look); }), pubBtn('Go back to this', function () { restore(v, head); })])
          ].filter(Boolean)));
        });
        if (!list.children.length) list.append(h('p', { className: 'ed-note', textContent: 'Nothing has been saved yet.' }));
        more.hidden = !r.more; more.disabled = false;
      } catch (e) { list.append(h('p', { className: 'ed-note', textContent: 'Could not load the saves: ' + e.message })); }
    }
    load();
  }
  function changeWords(files, dir) {                     // what going back does, in the words of the site
    function names(what) { return files.filter(function (f) { return f.what === what && /\.html$/.test(f.path) && !isTextPage(f.path.slice(dir.length)); }).map(function (f) { return pageLabel(f.path.slice(dir.length)); }); }
    var c = names('changed'), b = names('back'), r = names('removed'), other = files.length - c.length - b.length - r.length;
    return [c.length && 'Pages that change: ' + c.join(', '), b.length && 'Pages that come back: ' + b.join(', '), r.length && 'Pages that go away: ' + r.join(', '),
      other && other + ' other file' + (other > 1 ? 's' : '') + ' (styles, pictures, translations…)'].filter(Boolean);
  }
  async function lookAt(v, head, box, page) {
    if (agentBusy()) return;
    box.replaceChildren(h('p', { className: 'ed-note', textContent: 'Opening ' + verName(v) + '…' }));
    try {
      var r = v.diff = v.diff || await api('history/version?sha=' + v.sha), dir = r.dir;
      var own = function (f) { return f.path.indexOf(dir) === 0 ? f.path.slice(dir.length) : ''; };
      var pages = r.files.filter(function (f) { return /\.html$/.test(f.path) && own(f) && f.what !== 'removed'; }).map(own);
      page = page || (pages.indexOf(PAGE) >= 0 ? PAGE : pages.filter(function (p) { return !isTextPage(p); })[0] || PAGE);
      var parts = r.files.filter(function (f) { return own(f) && f.what !== 'removed' && /\.(css|js)$/.test(f.path); }).slice(0, 20).map(own), files = {};
      v.text = v.text || {};
      await Promise.all(parts.concat(pages.indexOf(page) >= 0 ? page : []).map(async function (p) {
        files[p] = v.text[p] = v.text[p] != null ? v.text[p] : (await api('history/file?sha=' + v.sha + '&path=' + encodeURIComponent(dir + p))).content;
      }));
      if (!box.isConnected) return;
      if (files[page] == null) files[page] = (await api('file?path=' + encodeURIComponent(page))).content;
      looking = v;
      setEditing(false);
      showVersion(page, files[page], files, page === PAGE ? scrollY : 0);
      refreshBar();
      box.replaceChildren.apply(box, [h('strong', { textContent: 'You are looking at ' + verName(v) }), h('small', { textContent: dayOf(v.when) + ', ' + timeOf(v.when) + ' · ' + pageLabel(page) }),
        h('ul', {}, (changeWords(r.files, dir).length ? changeWords(r.files, dir) : ['The site looks the same now.']).map(function (t) { return h('li', { textContent: t }); })),
        pages.length > 1 && h('p', { className: 'ed-ai-run' }, pages.filter(function (p) { return !isTextPage(p); }).slice(0, 12).map(function (p) { var b = pubBtn(pageLabel(p), function () { lookAt(v, head, box, p); }); b.setAttribute('aria-pressed', String(p === page)); return b; })),
        h('p', { className: 'ed-ai-run' }, [r.files.length && pubBtn('Go back to this', function () { restore(v, head); }, true), pubBtn('Back to now', endLook)].filter(Boolean))].filter(Boolean));
      if (shell) shell.layout();
      box.scrollIntoView({ block: 'nearest' });
    } catch (e) { endLook(); box.replaceChildren(h('p', { className: 'ed-note', textContent: 'Could not open it: ' + e.message })); }
  }
  function endLook() {
    if (!looking) return;
    looking = null;
    hideVersion();
    $$('.ed-looking', UI).forEach(function (n) { n.replaceChildren(); });
    if (holding) holding(); else if (!busy && src) setEditing(true);
    if (shell) shell.layout();
  }
  async function undoSave(commit) {                      // back to the save before the newest one
    try {
      var r = await api('history');
      if (!r.items[1] || r.items[0].sha !== commit) return openHistory();       // someone saved since: choose
      restore(r.items[1], r.head);
    } catch (e) { alert('Could not undo the save. ' + e.message); }
  }
  async function restore(v, head) {
    syncUnits();
    if (busy || agentBusy()) return;
    if (pending()) return void modal('Save or discard first', [h('p', { textContent: 'You have ' + pending() + ' unsaved edit' + (pending() > 1 ? 's' : '') + '. They were made on the version you have now, so save them or discard them before you go back.' })]);
    try { var r = v.diff = v.diff || await api('history/version?sha=' + v.sha); } catch (e) { return void alert('Could not open that version. ' + e.message); }
    if (!r.files.length) return void modal('Nothing to change', [h('p', { textContent: 'The site already looks like that version.' })]);
    modal('Go back to ' + verName(v) + '?', [h('p', { textContent: 'The site becomes what it was on ' + dayOf(v.when) + ', ' + timeOf(v.when) + '.' }),
      h('ul', { className: 'ed-guide' }, changeWords(r.files, r.dir).map(function (t) { return h('li', { textContent: t }); })),
      h('p', { className: 'ed-note', textContent: 'The version you have now stays in Checkpoints, so you can return to it.' })], async function () {
      var out = await api('history/restore', { sha: v.sha, head: head, title: v.names[0] || v.title });
      busy = true;
      var own = out.files.filter(function (f) { return f.path.indexOf(r.dir) === 0; }).map(function (f) { return { path: f.path.slice(r.dir.length), what: f.what }; });
      var there = own.filter(function (f) { return f.what !== 'removed' && /\.(html|css|js)$/.test(f.path) && !isTextPage(f.path); });
      var w = there.filter(function (f) { return f.path === PAGE; })[0] || there[0], gone = own.some(function (f) { return f.path === PAGE && f.what === 'removed'; }), files = {};
      await Promise.all(there.slice(0, 20).concat(w || []).map(async function (f) {
        try { files[f.path] = (await api('history/file?sha=' + v.sha + '&path=' + encodeURIComponent(r.dir + f.path))).content; } catch (e) { /* the deploy still tells when it is live */ }
      }));
      looking = null;
      $$('.ed-drawer:not(.ed-agent)', UI).forEach(function (n) { n.remove(); });
      keepPlace();
      waitForPublish(w ? w.path : '', w && files[w.path] != null ? files[w.path] : null, { commit: out.commit, title: 'Back to ' + verName(v), files: files, then: gone ? '/' : '' });
    }, 'Go back');
  }

  function undo() {
    syncUnits();
    if (agentBusy()) return;
    var all = opsFor(PAGE), last = all[all.length - 1], h = draft.hist[draft.hist.length - 1];
    if (h && (!last || h.seq > last.seq)) {             // the latest edit was to Site data: put the file back
      draft.hist.pop();
      var kept = draft.data[h.file];
      draft.redo.push({ data: h, after: JSON.stringify(kept.obj) });
      kept.obj = JSON.parse(h.before);
      if (!--kept.n) delete draft.data[h.file];
      writeDraft();
      return (keepPlace(), location.reload());
    }
    if (!last) return;
    var list = listFor(last);
    list.splice(list.indexOf(last), 1);
    draft.redo.push({ op: last, page: PAGE });
    writeDraft();
    (keepPlace(), location.reload());                                  // replaying what's left is simpler than reversing an op
  }
  function redo() {
    syncUnits();
    if (agentBusy()) return;
    var r = draft.redo.pop();
    if (!r) return;
    if (r.data) {
      var k = draft.data[r.data.file] = draft.data[r.data.file] || { sha: r.data.sha, prefix: r.data.prefix, n: 0 };
      k.obj = JSON.parse(r.after);
      k.n++;
      r.data.seq = ++draft.seq;
      draft.hist.push(r.data);
      writeDraft();
      return (keepPlace(), location.reload());
    }
    r.op.seq = ++draft.seq;
    listFor(r.op, r.page).push(r.op);
    writeDraft();
    (keepPlace(), location.reload());
  }
  function discard() {
    syncUnits();
    if (agentBusy()) return;
    if (!pending()) return refreshBar('Nothing to discard.');
    var news = newDrafts();
    if (!confirm('Throw away all ' + pending() + ' unsaved edits, on every page?' + (news.length ? ' That includes ' + (news.length > 1 ? 'the draft pages ' : 'the draft page ') + news.map(pageLabel).join(', ') + '.' : ''))) return;
    clearDraft();
    (keepPlace(), location.reload());
  }
  async function signOut() {
    syncUnits();
    await api('logout', {}).catch(function () {});
    (shell ? parent : window).location.reload();        // unsaved edits stay in this browser for next time
  }

  /* ---------------------------------------------------------------- boot */
  async function boot() {
    var cfg;
    try {
      cfg = await api('config');
    } catch (e) {
      return;                                       // not an editable site, or the API is not reachable
    }
    PAGES = (CFG_PAGES = cfg.pages || []).slice();
    NEW_PAGES = !!cfg.newPages;
    // ponytail: pages made with "New page" are remembered per browser; the API does not list the repo
    if (NEW_PAGES) myPages().concat(/^[a-z0-9][a-z0-9-]*\.html$/.test(PAGE) ? [PAGE] : []).forEach(function (p) { if (PAGES.indexOf(p) < 0) PAGES.push(p); });
    DATA_FILES = cfg.dataFiles || {};
    TEXT_PAGES = cfg.textPages || [];
    DRAFTS = !!cfg.drafts;
    Object.keys(draft.made).forEach(function (p) { if (PAGES.indexOf(p) < 0) PAGES.push(p); });
    TEXT_ONLY = isTextPage(PAGE);
    AI_SERVER = cfg.ai || null;
    HISTORY = !!cfg.history;
    AGENT_CMD = cfg.agentCommand || '';
    GLOBAL_BLOCKS = cfg.globalBlocks || [];
    UPLOAD_DIR = cfg.uploadDir || 'uploads';
    if (cfg.forceVisible) {                         // elements the site reveals on scroll must stay visible while editing
      document.head.append(h('style', { textContent:
        '.ed-on ' + cfg.forceVisible + '{opacity:1!important;filter:none!important;clip-path:none!important;transform:none!important}' }));
    }
    LIBRARY = LIBRARY.some(function (b) { return /^\s*<section[^]*data-e-box/.test(b[2]); }) ? LIBRARY : BLANKS.concat(LIBRARY);
    LIBRARY = LIBRARY.concat(formBlocks());
    if (NEW_PAGES) api('pages').then(function (d) {       // pages made here by anyone, not just in this browser
      d.pages.forEach(function (p) { if (PAGES.indexOf(p) < 0) PAGES.push(p); });
      if (shell && shell.tab === 'pages') leftTab();
    }, function () { /* an older back end */ });
    document.documentElement.classList.add(shell ? 'ed-canvas' : 'ed-classic');
    buildBar();
    buildItemBar();
    buildCanvas();
    if (!TEXT_ONLY) buildPlus();
    document.addEventListener('input', onInput, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('paste', onPaste, true);
    addEventListener('click', onClick, true);
    addEventListener('click', followLink);
    document.addEventListener('pointerdown', function (e) { if (!e.target.closest('.ed-menu')) closeMenu(); }, true);
    document.addEventListener('contextmenu', function (e) {
      var el = editing && !e.target.closest('[data-ed-ui]') && e.target.closest('[data-e]');
      if (!el || TEXT_ONLY || !srcEl(keyOf(el)) || e.shiftKey) return;     // with Shift: the browser's own menu, for spelling
      if (trial && trial.revert) return;
      e.preventDefault();
      var w = pressed === undefined ? wordsAt() : pressed, at = toUI(e.clientX, e.clientY);
      pressed = undefined;
      if (w && w.unit.contains(w.range.startContainer)) return wordMenu(w.unit, w.range, at[0], at[1]);
      if (!getSelection().isCollapsed) getSelection().collapseToStart();
      blockMenu(el, at[0], at[1]);
    });
    addEventListener('mousedown', onPointerDown, true);
    // A press selects the block, which draws handles under the pointer: they must not catch the click.
    addEventListener('pointerdown', function (e) { if (!e.target.closest('[data-ed-ui]')) document.documentElement.classList.add('ed-press'); }, true);
    ['pointerup', 'pointercancel'].forEach(function (t) { addEventListener(t, function () { setTimeout(function () { document.documentElement.classList.remove('ed-press'); }, 0); }, true); });
    addEventListener('submit', function (e) { if (editing) e.preventDefault(); }, true);
    addEventListener('pagehide', syncUnits);

    ME = api('me').catch(function () { return {}; });
    ME.then(function (me) { if (me.agent) { agentBtn.hidden = false; $$('.ed-ask-agent', UI).forEach(function (n) { n.hidden = false; }); agentListen(); } });
    refreshBar('Loading…');
    var f;
    try {
      f = draft.made[PAGE] ? { content: draft.made[PAGE].html, sha: draft.made[PAGE].sha } : await api('file?path=' + encodeURIComponent(PAGE));
    } catch (e) {
      if (e.status === 401) {
        document.cookie = 'ed=; Path=/; Max-Age=0; Secure; SameSite=Strict';
        lock('Signed out.' + (pending() ? ' Your ' + pending() + ' unsaved edits are kept for when you sign in.' : ''));
        bar.append(h('a', { className: 'ed-btn ed-btn--gold', href: '/admin?next=' + encodeURIComponent(location.pathname + location.search), textContent: 'Sign in' }));
        return;
      }
      return lock(e.status === 400 || e.status === 404 ? 'This page can’t be edited. ' + e.message : 'Editor unavailable: ' + e.message);
    }
    var live = draft.made[PAGE] ? f.content : await fetchServed(PAGE);
    await loadUploads();
    if (!sameFile(live, f.content)) {                    // saved, not live yet: show what was saved
      var rec = readPub() || {}, now = {};
      now[PAGE] = f.content;
      return waitForPublish(PAGE, f.content, { commit: rec.commit, at: rec.at, title: rec.title, files: now, y: placeY() });
    }
    hideVersion();
    if (!pending() && !readPub() && Object.keys(ups).length) clearDraft();      // those pictures are live now
    src = parseHtml(f.content);
    srcSha = f.sha;
    noteKeys(src.body);
    var ops = opsFor(PAGE), lost = ops.filter(function (op) { return !apply(op, src, document) && !isGlobal(op); });
    if (lost.length) {                                  // the page changed underneath the draft
      lost.forEach(function (op) { var l = listFor(op); l.splice(l.indexOf(op), 1); });
      writeDraft();
      alert(lost.length + ' unsaved edit(s) no longer match this page (it was changed elsewhere) and were dropped.');
    }
    Object.keys(draft.data).forEach(function (p) { previewData(p, draft.data[p].obj); });
    setEditing(true);
    if (shell && ON_DRAFT) parent.document.title = document.title;
    if (shell) { shell.root.classList.remove('ed-wait'); openDesign(); leftTab(); shell.layout(); }
    backToPlace();
    pubResume();
    try { if (sessionStorage.getItem('ed-again')) { sessionStorage.removeItem('ed-again'); refreshBar('Drawn again.' + (pending() ? ' Your ' + pending() + ' unsaved edit' + (pending() > 1 ? 's are' : ' is') + ' still here.' : '')); } } catch (e) { /* storage off */ }
    agentRestore();
    if (shell && shell.narrow() && $('.ed-welcome', UI)) shell.sheet('right');
  }

  /* --------------------------------------------------------------- agent */
  // The owner's Claude Code. It runs in this browser, in Linux, in a page served by "handpress agent"
  // on the owner's own computer (src/agent/) and shown here in a frame. That page gets the site's files
  // with the unsaved edits, and hands back what Claude changed: shown over the canvas, then saved as
  // one commit. While Claude has a copy, editing waits, so neither can overwrite the other.
  var AGENT_URL = 'http://127.0.0.1:4117', AGENT_CMD = '', agentBtn = null;
  var AG = {}, ME = Promise.resolve({});
  try { var agHost = shell || window; AG = agHost.edAgent = agHost.edAgent || { state: '' }; } catch (e) { /* no workspace */ }
  function agentTell(type, more) {
    if (AG.up) AG.frame.contentWindow.postMessage(Object.assign({ handpress: 1, type: type }, more), AGENT_URL);
  }
  // Where you are looking, kept up to date in the panel, so Claude can start there instead of searching:
  // the page, the parts of it on screen, the selected element, and the style rules that reach it.
  var AGENT_PARTS = 'main section, main > *, body > header, body > footer, dialog[open]';
  // Runs in this page, and as text inside Claude's version of it, so it uses nothing from out here.
  function agentSeen(sel) {
    var all = Array.prototype.slice.call(document.querySelectorAll(sel)), out = [];
    all.forEach(function (n) {
      if (all.some(function (m) { return m !== n && n.contains(m); })) return;
      var r = n.getBoundingClientRect(), high = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      var k = n.hasAttribute('data-e') ? n : n.querySelector('[data-e]');
      if (!k || !r.width || high < Math.min(120, r.height * .6)) return;
      var key = k.getAttribute('data-e');
      out.push({ k: key, i: Array.prototype.indexOf.call(document.querySelectorAll('[data-e="' + key + '"]'), k), high: high });
    });
    return out.sort(function (a, b) { return b.high - a.high; }).slice(0, 3);
  }
  function agentEl(d, at) { return at && /^[\w.-]{1,80}$/.test(at.k) ? $$('[data-e="' + at.k + '"]', d)[+at.i || 0] || null : null; }
  function agentCss(el) {                               // the site's own rules for it, the strongest usually last
    var out = [];
    Array.prototype.forEach.call(document.styleSheets, function (s) {
      var u; try { u = new URL(s.href); if (u.origin === location.origin) collectCss(s.cssRules, decodeURIComponent(u.pathname).slice(1), ''); } catch (e) { /* another site's, or none */ }
    });
    function collectCss(rules, file, when) {
      Array.prototype.forEach.call(rules, function (r) {
        if (r.selectorText) { if (el.matches(r.selectorText) && !/^(\*|html|body)$/.test(r.selectorText)) out.push({ file: file, sel: r.selectorText.slice(0, 160), when: when }); }
        else if (r.cssRules) collectCss(r.cssRules, file, r.conditionText || when);
      });
    }
    return out.slice(-12);
  }
  function agentContext(type, text) {
    var theirs = !!AG.view, d = theirs ? AG.doc : document, page = theirs ? AG.page : PAGE;
    var el = theirs ? agentEl(d, AG.pick) : pinned && pinned.isConnected ? pinned : null, k = el && keyOf(el);
    var rules = el && (theirs ? page === PAGE && agentEl(document, AG.pick) : el);
    var c = { kept: !!AG.kept, drafts: DRAFTS, news: newDrafts(), page: page, title: pageLabel(page), unsaved: pending(), width: innerWidth, device: shell ? shell.device : '',
      view: (theirs ? AG.seen || [] : agentSeen(AGENT_PARTS)).map(function (at) {
        var n = agentEl(d, at), part = n && (n.closest(AGENT_PARTS) || n);
        return n && { key: at.k, i: +at.i || 0, name: layerName(part) };
      }).filter(Boolean),
      selection: el ? { key: k, i: $$('[data-e="' + k + '"]', d).indexOf(el), name: layerName(el), what: describe(el), css: rules ? agentCss(rules) : [] } : null };
    var now = JSON.stringify(c);
    if (type === 'context' && !text && now === AG.sent) return;
    AG.sent = now;
    c.text = text || '';
    agentTell(type, c);
  }
  var agentTimer = 0;
  function agentSoon() {
    if (!AG.up || AG.el.hidden) return;
    clearTimeout(agentTimer);
    agentTimer = setTimeout(function () { agentContext('context'); }, 120);
  }
  function agentPicked(m) {                             // from Claude's version: a link, a click, or a scroll
    if (typeof m.edHref === 'string') agentShow(pageOfHref(m.edHref));
    else if (m.edAt) { AG.pick = m.edAt.pick; AG.seen = Array.isArray(m.edAt.seen) ? m.edAt.seen.slice(0, 3) : []; AG.y = +m.edAt.y || 0; agentSoon(); }
  }
  function agentNote() {
    return AG.state === 'working' ? 'Claude is working on a copy. You can edit when it is done.'
      : AG.state === 'ready' ? 'This is Claude’s version. Save it, edit it or discard it in the Agent panel.' : '';
  }
  function agentBusy() {                                // true: the caller must wait
    if (!agentNote()) return false;
    refreshBar(); openAgent();
    return true;
  }
  function agentState(s) {
    var was = AG.state;
    AG.state = s === 'working' || s === 'ready' ? s : '';
    agentBtn.textContent = 'Agent' + (s ? ' · ' + s : '');
    if (busy || !src) return;                           // saving, or still loading
    if (AG.state && editing) setEditing(false);
    else if (was && !AG.state) { agentHide(); setEditing(true); }
    else refreshBar();
  }
  // Every page has its own copy of the editor; the frame outlives them, so each copy takes over the listening.
  function agentListen() {
    var win = shell ? parent : window;
    if (AG.on) { win.removeEventListener('message', AG.on); win.removeEventListener('beforeunload', AG.leave); }
    AG.on = function (e) {
      var m = e.data;
      if (AG.view && e.source === AG.view.contentWindow) return agentPicked(m || {});
      if (!AG.frame || e.source !== AG.frame.contentWindow || e.origin !== AGENT_URL || !m || m.handpress !== 1) return;
      var reply = function (job) {
        job.then(function (r) { agentTell('reply', Object.assign({ re: m.type }, r)); }, function (x) { agentTell('reply', { re: m.type, error: x.message }); });
      };
      if (m.type === 'ready') { AG.up = true; AG.kept = !!AG.files && AG.state === 'ready'; AG.el.classList.add('ed-agent-up'); agentContext('hello', AG.text); }
      else if (m.type === 'badge') { if (!AG.kept) agentState(m.text); }      // it is still starting: Claude's changes stay up
      else if (m.type === 'kept') { AG.kept = false; reply(Promise.resolve(AG.files ? { site: agentCopy(), files: AG.files } : {})); }
      else if (m.type === 'site') reply(agentSite());
      else if (m.type === 'result') { AG.files = m.files; agentShow(); agentKeep(); }
      else if (m.type === 'live') { AG.files = m.files; agentShow(/\.html$/.test(m.path) ? m.path.slice(AG.dir.length) : ''); }
      else if (m.type === 'show') agentShow(m.path.slice(AG.dir.length));
      else if (m.type === 'clear') agentDrop();
      else if (m.type === 'save') reply(agentSave(m.title));
      else if (m.type === 'adopt') reply(new Promise(function (ok) { ok(agentAdopt()); }));
    };
    AG.leave = function (e) { if (AG.state === 'working') e.preventDefault(); };
    win.addEventListener('message', AG.on);
    win.addEventListener('beforeunload', AG.leave);
    if (!AG.el) return;
    agentHead();
    if (!AG.files) agentHide(); else if (AG.view && !AG.view.srcdoc) agentShow(AG.page);
    agentState(AG.state);
    agentContext('hello');
  }
  function openAgent(text) {
    AG.text = typeof text === 'string' ? text : '';
    endLook();
    $$('.ed-drawer:not(.ed-agent)', UI).forEach(function (n) { n.remove(); });
    if (!AG.el) {
      AG.el = h('aside', { className: 'ed-drawer ed-agent', 'data-ed-ui': '' }, [h('div', { className: 'ed-drawer__head' }), h('div', { className: 'ed-drawer__body ed-agent-help' })]);
      agentHead();
      (shell ? shell.root : document.body).append(AG.el);
      agentConnect();
    } else if (AG.up) agentContext('context', AG.text);
    AG.el.hidden = false;
    agentSoon();
    if (shell) shell.root.classList.remove('ed-focus');
  }
  function agentHead() {
    $('.ed-drawer__head', AG.el).replaceChildren(h('h2', { textContent: 'Agent · Claude Code' }),
      h('button', { type: 'button', className: 'ed-btn', textContent: 'Close', on: { click: function () { AG.el.hidden = true; } } }));
  }
  function agentConnect() {
    if (AG.frame) AG.frame.remove();
    AG.up = false;
    AG.el.classList.remove('ed-agent-up');
    var help = $('.ed-agent-help', AG.el), cmd = (AGENT_CMD || 'npx handpress agent') + ' ' + location.origin;
    help.replaceChildren(h('p', { role: 'status', textContent: 'Connecting to your computer…' }));
    AG.frame = h('iframe', { title: 'Claude Code', className: 'ed-agent-frame', allow: 'local-network-access; loopback-network; local-network', src: AGENT_URL + '/' });
    AG.el.append(AG.frame);
    setTimeout(function () {
      if (AG.up) return;
      var copy = tool('Copy', 'Copy the command', function () { navigator.clipboard.writeText(cmd).then(function () { copy.textContent = 'Copied'; }); });
      help.replaceChildren(h('p', { textContent: 'Claude Code runs in this browser, through a small helper on your own computer. The helper is not answering.' }),
        h('ol', { className: 'ed-guide' }, [
          h('li', {}, ['On this computer, open Terminal' + (AGENT_CMD ? '' : ' in the site’s folder') + ' and run:', h('code', { className: 'ed-agent-cmd', textContent: cmd }), copy]),
          h('li', { textContent: 'If the browser asks to reach apps or devices on this computer, choose Allow.' }),
          h('li', {}, ['Leave Terminal open, then ', h('button', { type: 'button', className: 'ed-btn ed-btn--gold', textContent: 'Connect', on: { click: agentConnect } })])]),
        h('p', { className: 'ed-note', textContent: 'It works in Chrome and Edge, on the computer where the helper runs.' }));
      if (AG.files) help.append(h('p', { textContent: 'The page shows Claude’s changes from before. They are not saved yet. You can save, edit or discard them without the helper.' }), h('p', { className: 'ed-ai-run' }, [
        pubBtn('Save', function () { agentSave('').catch(function () { /* the bar says why */ }); }, true), DRAFTS && pubBtn('Edit it first', function () { try { agentAdopt(); } catch (e) { alert(e.message); } }), pubBtn('Discard', function () { agentDrop(); agentState(''); })]));
    }, 3000);
  }
  function full(f, dir) { return f.repo ? f.path : dir + f.path; }
  // Everything Claude may see, as it would be if you saved now.
  async function agentSite() {
    syncUnits();
    var site = await api('agent'), text = {}, shas = {}, todo = site.files.slice(), rules = '';
    async function get(sha) {
      var r = await fetch('/api/agent/blob?sha=' + sha);
      if (!r.ok) throw new Error((await r.json().catch(function () { return {}; })).error || 'Could not read the site’s files');
      return r.text();
    }
    async function some() { for (var f; (f = todo.shift());) { shas[f.path] = f.sha; text[f.path] = await get(f.sha); } }
    await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(some));
    if (site.rules) rules = await get(site.rules);
    var mine = await collect();
    mine.files.forEach(function (f) {
      if (f.content == null) return;                    // a new image: its name is enough
      if (shas[full(f, site.dir)] !== f.sha) throw new Error(f.path + ' changed since you opened it. Reload the page, then ask again.');
      text[full(f, site.dir)] = f.content;
    });
    AG.dir = site.dir; AG.text0 = text; AG.shas = shas; AG.mine = mine.files; AG.files = null; AG.kept = false;
    AG.site = { dir: site.dir, media: site.media.concat(mine.files.filter(function (f) { return f.base64; }).map(function (f) { return site.dir + f.path; })), rules: rules,
      globals: GLOBAL_BLOCKS, textPages: TEXT_PAGES, text: Object.keys(text) };
    return agentCopy();
  }
  function agentCopy() { return Object.assign({}, AG.site, { files: AG.site.text.map(function (p) { return { path: p, content: AG.text0[p] }; }) }); }
  // Claude's unsaved changes, kept in this browser like your own: they are still there after a reload.
  function agentKeep() {
    var k = AG.files && { dir: AG.dir, files: AG.files, text0: AG.text0, shas: AG.shas, mine: AG.mine, site: AG.site, page: AG.page };
    return idb('readwrite', function (st) { k ? st.put(k, 'site') : st.clear(); }, 'ed-agent').catch(function () { /* no IndexedDB */ });
  }
  async function agentRestore() {
    var me = await ME, k = me.agent && await idb('readonly', function (st) { return st.get('site'); }, 'ed-agent').catch(function () {});
    if (!k || !k.files || AG.files || AG.state || busy) return;
    ['dir', 'files', 'text0', 'shas', 'mine', 'site'].forEach(function (n) { AG[n] = k[n]; });
    agentState('ready');
    agentShow(k.page === PAGE ? PAGE : '');
    openAgent();
  }
  function agentDrop() { AG.files = null; AG.kept = false; agentKeep(); agentHide(); }
  // One commit: Claude's files, and your unsaved edits to the files it left alone.
  async function agentSave(title) {
    if (busy || !AG.files) throw new Error('There is nothing to save.');
    busy = true;
    refreshBar('Saving…');
    try {
      var by = {}, html = '', news = newDrafts(), kept = {};      // your own drafts that Claude left alone stay drafts
      AG.files.forEach(function (f) { by[f.path] = true; });
      var files = AG.files.map(function (f) { html += f.content; return { path: f.path, content: f.content, sha: AG.shas[f.path] }; });
      AG.mine.forEach(function (f) { if (f.content != null && !by[full(f, AG.dir)]) { if (news.indexOf(f.path) >= 0) { kept[f.path] = { html: f.content, seq: 0, isNew: true }; return; } html += f.content; files.push({ path: full(f, AG.dir), content: f.content, sha: f.sha }); } });
      Object.keys(ups).forEach(function (p) { if (html.indexOf(p) >= 0) files.push({ path: AG.dir + p, base64: ups[p].b64 }); });
      var done = await api('agent/save', { files: files, message: 'Claude: ' + String(title || 'edit the site').slice(0, 150) });
    } catch (e) { busy = false; refreshBar('Not saved: ' + e.message); throw e; }
    clearDraft(true);
    keepDrafts(kept, AG.dir);
    var own = files.filter(function (f) { return f.path.indexOf(AG.dir) === 0; }).map(function (f) { return { path: f.path.slice(AG.dir.length), content: f.content }; });
    AG.state = '';
    agentDrop();
    saved(own, done.commit, 'Claude: ' + String(title || 'edit the site').slice(0, 80));
    return {};
  }

  // Claude's version becomes your own draft: change it by hand, then publish it with Save.
  function agentAdopt() {
    if (busy || !AG.files) throw new Error('There is nothing to edit.');
    var was = JSON.stringify(draft), dir = AG.dir, first = '';
    AG.files.forEach(function (f) {
      var own = f.path.indexOf(dir) === 0 ? f.path.slice(dir.length) : '', sha = AG.shas[f.path];
      if (/\.html$/.test(own) && !isTextPage(own)) {
        draft.made[own] = { html: f.content, sha: sha, seq: draft.seq, isNew: !sha };
        delete draft.pages[own];
        if (!first || own === AG.page) first = own;
      } else { draft.files[f.path] = { content: f.content, sha: sha }; delete draft.data[own]; }
    });
    draft.dir = dir; draft.redo = []; draft.hist = [];
    if (!writeDraft()) { draft = JSON.parse(was); writeDraft(); throw new Error('This is too big to keep as a draft in this browser. Save or discard it here.'); }
    AG.state = '';
    agentDrop();
    setTimeout(function () { go(servedUrl(first || PAGE)); }, 50);      // the panel gets its answer first
    return {};
  }

  // Claude's version of a page, over the canvas. It has no access to this site's sign-in or storage:
  // nobody has looked at its scripts yet.
  function agentShow(page) {
    if (!AG.files) return;
    var now = {};
    AG.files.forEach(function (f) { now[f.path] = f.content; });
    var has = function (p) { return now[AG.dir + p] != null; };
    if (!page) {
      var pages = AG.files.filter(function (f) { return /\.html$/.test(f.path); }).map(function (f) { return f.path.slice(AG.dir.length); });
      page = AG.view && (has(AG.page) || !pages.length) ? AG.page : has(PAGE) || !pages.length ? PAGE : pages[0];
    }
    var html = has(page) ? now[AG.dir + page] : AG.text0[AG.dir + page];
    if (html == null) return refreshBar('That page is not part of this site’s files.');
    AG.mine.forEach(function (f) { if (f.content != null && now[full(f, AG.dir)] == null) now[full(f, AG.dir)] = f.content; });
    var y = AG.view && AG.page === page ? AG.y || 0 : page === PAGE ? scrollY : 0;    // stay where you were looking
    AG.doc = parseHtml(html); AG.page = page; AG.pick = null; AG.seen = []; AG.y = y;
    var files = {};
    Object.keys(now).forEach(function (p) { if (p.indexOf(AG.dir) === 0) files[p.slice(AG.dir.length)] = now[p]; });
    var fresh = versionFrame(page, html, files, y, 'Claude’s version of ' + pageLabel(page), { before: AG.text0[AG.dir + page] });
    fresh.className = 'ed-agent-view';
    AG.view = fresh;
    fresh.classList.add('ed-agent-next');               // what was there stays in sight until this one is drawn
    var showNew = function () {
      if (AG.view !== fresh) return;                    // a newer one is on its way
      $$('.ed-agent-view', UI).forEach(function (n) { if (n !== fresh) n.remove(); });
      fresh.classList.remove('ed-agent-next');
    };
    fresh.drawn.then(function () { fresh.addEventListener('load', function () { setTimeout(showNew, 60); }); setTimeout(showNew, 2500); });
    if (shell) { shell.over = fresh; shell.board.append(fresh); shell.layout(); } else document.body.append(fresh);
    refreshBar();
  }
  // A page as it would be with these files (site path → text), in a frame that can run its scripts but has
  // no access to this site's sign-in or storage. mark: label what differs from mark.before.
  function versionFrame(page, html, files, y, title, mark) {
    var d = parseHtml(html), base = new URL(servedUrl(page), location.origin).href;
    var swap = function (sel, a, make) {
      $$(sel, d).forEach(function (n) {
        var u; try { u = new URL(n.getAttribute(a), base); } catch (e) { return; }
        var p = decodeURIComponent(u.pathname).slice(1);
        if (u.origin === location.origin && files[p] != null) n.setAttribute(a, make(files[p], u));
      });
    };
    if (mark) agentMarkNew(d, mark.before);
    swap('script[src]', 'src', function (js) { return data64('text/javascript', js); });
    swap('img[src]', 'src', function (svg) { return data64('image/svg+xml', svg); });      // drawn by Claude, not on the site yet
    $$('img[src]', d).forEach(function (n) { var v = n.getAttribute('src').replace(/^\//, ''); if (upload(v)) n.setAttribute('src', liveUrl(v)); });
    var shim = '(function(){var s={getItem:function(){return null},setItem:function(){},removeItem:function(){},clear:function(){},key:function(){return null},length:0};' +
      '["localStorage","sessionStorage"].forEach(function(k){Object.defineProperty(window,k,{value:s})});Object.defineProperty(document,"cookie",{get:function(){return ""},set:function(){}});' +
      'addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href]");if(!a||e.defaultPrevented)return;e.preventDefault();var u=new URL(a.href);' +
      'if(u.hash&&u.href.split("#")[0]===document.baseURI.split("#")[0]){var t=document.getElementById(decodeURIComponent(u.hash.slice(1)));if(t)t.scrollIntoView();}else parent.postMessage({edHref:a.href},"*");});' +
      'var pick=null,seen=' + agentSeen + ',tm;function tell(){clearTimeout(tm);tm=setTimeout(function(){parent.postMessage({edAt:{pick:pick,seen:seen(' + JSON.stringify(AGENT_PARTS) + '),y:scrollY}},"*")},100)}' +
      'addEventListener("load",' + agentLabels + ');' +
      'addEventListener("scroll",tell,{passive:true,capture:true});addEventListener("resize",tell);addEventListener("load",function(){scrollTo({top:' + Math.round(y) + ',behavior:"instant"});var n=document.querySelector("[data-ed-now]");if(n){var r=n.getBoundingClientRect();if(r.top<0||r.bottom>innerHeight)n.scrollIntoView({block:r.height>innerHeight*.8?"start":"center",behavior:"instant"});}tell()});' +
      'addEventListener("click",function(e){var n=e.target.closest&&!e.target.closest("a[href]")&&e.target.closest("[data-e]"),o=document.querySelector("[data-ed-pick]");if(o)o.removeAttribute("data-ed-pick");pick=null;' +
      'if(n&&n!==o){n.setAttribute("data-ed-pick","");var k=n.getAttribute("data-e");pick={k:k,i:[].indexOf.call(document.querySelectorAll("[data-e=\\""+k+"\\"]"),n)}}tell()},true)})()';
    d.head.prepend(h('script', { textContent: shim }), h('style', { textContent: '[data-ed-new]{outline:1px dashed #d99a00;outline-offset:3px}[data-ed-pick]{outline:2px solid #0b74de!important;outline-offset:2px!important}@keyframes ed-now{0%,60%{outline-color:#0b74de}to{outline-color:transparent}}[data-ed-now]{outline:3px solid transparent;outline-offset:3px;animation:ed-now 2.2s ease-out}' }));
    if (!$('base', d)) d.head.prepend(h('base', { href: base }));
    var frame = h('iframe', { title: title, 'data-ed-ui': '', sandbox: 'allow-scripts' });
    frame.drawn = Promise.all($$('link[rel~="stylesheet"][href]', d).map(async function (n) {
      var u = new URL(n.getAttribute('href'), base), css = u.origin === location.origin ? files[decodeURIComponent(u.pathname).slice(1)] : null;
      if (u.origin !== location.origin) return;
      if (css == null) css = await asset(u, 'text');
      if (css == null) return;
      n.setAttribute('href', data64('text/css', await cssAssets(css, u, files)));
      n.removeAttribute('integrity');
    }).concat($$('style', d).map(async function (n) { n.textContent = await cssAssets(n.textContent, base, files); }),
      $$('[style*="url("]', d).map(async function (n) { n.setAttribute('style', await cssAssets(n.getAttribute('style'), base, files)); })))
      .catch(function (e) { console.error(e); }).then(function () { frame.srcdoc = serialize(d); });
    return frame;
  }
  function data64(type, s) { return 'data:' + type + ';charset=utf-8,' + encodeURIComponent(s); }
  // That frame counts as another site, and browsers let no other site use this one's masks (how icons and
  // logos are often drawn) or fonts. So they are fetched here and put into the styles themselves.
  var ASSETS = {}, ASSET_TYPES = { svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp', gif: 'image/gif', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf' };
  function asset(u, as) {                               // its text or data: address; null when it cannot be had
    var id = as + ' ' + u.href.split('#')[0];
    return ASSETS[id] = ASSETS[id] || Promise.race([new Promise(function (ok) { setTimeout(ok, 5000, null); }), fetch(u.href, { cache: 'no-cache' }).then(async function (r) {
      if (!r.ok) return null;
      if (as === 'text') return r.text();
      var b = await r.blob();
      return b.size > 400000 ? null : new Promise(function (ok, no) { var f = new FileReader(); f.onload = function () { ok(f.result); }; f.onerror = no; f.readAsDataURL(b); });
    })]).catch(function () { return null; }).then(function (v) { if (v == null) delete ASSETS[id]; return v; });
  }
  async function cssAssets(css, from, files) {
    var re = /url\(\s*(["']?)(?!data:|#)([^"')]+)\1\s*\)/g, to = {};
    await Promise.all((css.match(re) || []).map(async function (m) {
      var v = m.replace(re, '$2').trim(), u; try { u = new URL(v, from); } catch (e) { return; }
      to[v] = u.href;
      if (u.origin !== location.origin) return;
      var path = decodeURIComponent(u.pathname).slice(1), type = ASSET_TYPES[path.split('.').pop().toLowerCase()];
      to[v] = upload(path) ? liveUrl(path) : files[path] != null && type === 'image/svg+xml' ? data64(type, files[path]) + u.hash
        : type && await asset(u, 'data').then(function (x) { return x && x + u.hash; }) || u.href;
    }));
    return css.replace(re, function (all, q, v) { return to[v.trim()] ? 'url("' + to[v.trim()].replace(/"/g, '%22') + '")' : all; })
      .replace(/(@import\s+)(["'])([^"']+)\2/g, function (all, a, q, v) { try { return a + '"' + new URL(v, from).href + '"'; } catch (e) { return all; } });
  }
  // Draw what you see again, with every unsaved change still in it.
  function refresh() {
    if (busy) return;
    ASSETS = {};
    if (AG.files && AG.view) { agentShow(AG.page); return refreshBar('Drawn again. Claude’s changes are not saved yet.'); }
    if (AG.state === 'working' && !shell) return refreshBar();
    if (looking) endLook();
    syncUnits();
    try { sessionStorage.setItem('ed-again', '1'); } catch (e) { /* storage off */ }
    keepPlace();
    location.reload();
  }
  // The smallest elements that differ from what you had: they get a "Not saved yet" label.
  function agentMarkNew(d, before) {
    var was = before == null ? null : parseHtml(before), top = $('main', d) || d.body;
    if (!was) return void top.setAttribute('data-ed-new', '');
    var bare = function (n, deep) {
      var c = n.cloneNode(deep);
      [c].concat($$('[data-ed-now]', c)).forEach(function (x) { x.removeAttribute('data-ed-now'); });
      return c.outerHTML.replace(/\s+/g, ' ');
    };
    var nth = {};
    var twin = new Map($$('[data-e]', d.body).map(function (n) { var k = keyOf(n), i = nth[k] = (nth[k] || 0) + 1; return [n, allByKey(was, k)[i - 1]]; }));
    (function look(n) {                                 // true: something in here is labelled
      var keyed = twin.has(n), old = twin.get(n);
      if (keyed && !old) { n.setAttribute('data-ed-new', ''); return true; }
      if (keyed && bare(n, true) === bare(old, true)) return false;
      var inside = Array.prototype.map.call(n.children, look).some(Boolean);
      if (keyed && (!inside || bare(n) !== bare(old))) { n.setAttribute('data-ed-new', ''); return true; }
      return inside;
    })(d.body);
  }
  // Runs inside Claude's version: draws the labels over the page, so they change nothing in its layout.
  function agentLabels() {
    var box = document.createElement('div'), pairs = [];
    box.style.cssText = 'all:initial;position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none';
    Array.prototype.slice.call(document.querySelectorAll('[data-ed-new]'), 0, 40).forEach(function (n) {
      var l = document.createElement('div');
      l.textContent = 'Not saved yet';
      l.style.cssText = 'all:initial;position:absolute;white-space:nowrap;font:600 11px/16px system-ui,sans-serif;color:#4a3000;background:#ffd666;border-radius:4px;padding:0 6px;pointer-events:none';
      box.append(l); pairs.push([n, l]);
    });
    if (!pairs.length) return;
    document.documentElement.append(box);
    function place() {
      var o = box.getBoundingClientRect();
      pairs.forEach(function (p) {
        var r = p[0].getBoundingClientRect(), show = r.width && r.height;
        p[1].style.display = show ? 'block' : 'none';
        p[1].style.left = Math.max(4, r.left) - o.left + 'px';
        p[1].style.top = (r.top - o.top > 20 ? r.top - 19 : r.top + 3) - o.top + 'px';
      });
    }
    place(); setInterval(place, 300);                   // pages move: menus, fonts, things that slide in
    addEventListener('scroll', place, { passive: true, capture: true }); addEventListener('resize', place);
  }
  function agentHide() {
    $$('.ed-agent-view', UI).forEach(function (n) { n.remove(); });
    AG.view = null;
    if (shell) shell.over = version;
  }

  /* -------------------------------------------------------------- canvas */
  // Direct manipulation: click selects (and stays selected), the ⠿ handle or a library card drags,
  // the edge handles resize, and the Design panel styles. All of it is ordinary ops, so it undoes,
  // drafts and saves like typing. Moves follow the page's flow (before / after / inside a block),
  // never absolute positions, so pages stay responsive.
  var frameEl, panel = null, pinned = null, dragging = null, shown = [];
  var phoneOnly = null;                               // null: decided by the width of the window

  function select(el, keepScroll) {
    if (!el || !srcEl(keyOf(el))) return;
    if (trial && trial.revert) dropTrial();
    askAt = null;
    pinned = held = el;
    showItemBar(el);
    if (!keepScroll) bring(el);
    drawFrame();
    if (panel) openDesign();
    $$('.ed-hover').forEach(function (n) { n.classList.remove('ed-hover'); });
    showLayer(el);
  }
  function bring(el) {                                // scroll to it; inside a pop-up only the pop-up scrolls
    var box = el.closest('dialog'), r = el.getBoundingClientRect();
    var sheet = innerWidth <= 700 && $('.ed-drawer');       // on a phone the panel covers the lower half
    if (sheet) return void scrollBy({ top: r.top - 70, behavior: 'instant' });
    if (r.top >= 60 && r.bottom <= innerHeight - 90) return;
    if (box) box.scrollTop += r.top - box.getBoundingClientRect().top - 80;
    else el.scrollIntoView({ block: r.height > innerHeight - 160 ? 'start' : 'center' });
  }
  function unselect() {
    if (trial && trial.revert) dropTrial();
    pinned = held = null; current = null;
    itemBar.hidden = true;
    $$('.ed-current').forEach(function (n) { n.classList.remove('ed-current'); });
    drawFrame();
    drawLayers();
    if (shell && panel) openDesign();
  }
  function drawFrame() {
    agentSoon();
    if (!frameEl) return;
    var ok = editing && !TEXT_ONLY && pinned && pinned.isConnected && !(trial && trial.revert);
    var r = ok && rectOf(pinned);
    frameEl.hidden = !ok || !r.width;
    if (frameEl.hidden) return;
    var b = pinned.getBoundingClientRect();
    frameEl.classList.toggle('ed-frame--low', b.height < 48);
    frameEl.lastChild.textContent = Math.round(b.width) + ' × ' + Math.round(b.height);
    var x1 = Math.max(b.left, 3), x2 = Math.min(b.right, document.documentElement.clientWidth - 9);   // full-width blocks keep their handles on screen
    frameEl.style.cssText = 'left:' + x1 + 'px;top:' + b.top + 'px;width:' + (x2 - x1) + 'px;height:' + b.height + 'px';
  }
  function buildCanvas() {
    frameEl = h('div', { className: 'ed-frame', 'data-ed-ui': '', hidden: true }, [['e', 'Drag to change the width'], ['s', 'Drag to change the height'], ['se', 'Drag to resize']].map(function (d) {
      return h('i', { className: 'ed-size ed-size--' + d[0], title: d[1], on: { pointerdown: function (e) { startResize(e, d[0]); } } });
    }).concat(h('b', { className: 'ed-dims' })));
    document.body.append(frameEl);
    addEventListener('scroll', drawFrame, { passive: true, capture: true });
    addEventListener('resize', function () { drawFrame(); if (current && !itemBar.hidden) showItemBar(current); });
    new ResizeObserver(drawFrame).observe(document.body);
  }

  /* Styles: on the element (every screen), or in one <style data-ed-css> in the page's head (phones). */
  var PHONE = '@media (max-width:700px){';
  function phoneMode() { return phoneOnly == null ? innerWidth <= 700 && !(shell && shell.auto) : phoneOnly; }   // editing on a phone changes every screen, until told otherwise
  function cleanCss(v) { return String(v == null ? '' : v).replace(/[{}<>;]/g, '').trim(); }
  function phoneRules(d) {
    var st = d.querySelector('style[data-ed-css]'), out = {};
    if (st) st.textContent.replace(/\[data-e="([^"]+)"\]\{([^}]*)\}/g, function (_, k, body) {
      out[k] = {};
      body.split(';').forEach(function (p) { var i = p.indexOf(':'); if (i > 0) out[k][p.slice(0, i).trim()] = p.slice(i + 1).replace('!important', '').trim(); });
    });
    return out;
  }
  function writePhone(d, k, css) {
    var all = phoneRules(d), st = d.querySelector('style[data-ed-css]');
    all[k] = css;
    var lines = Object.keys(all).map(function (key) {
      var body = Object.keys(all[key]).filter(function (p) { return all[key][p]; }).map(function (p) { return p + ':' + all[key][p] + '!important'; }).join(';');
      return body && '[data-e="' + key + '"]{' + body + '}';
    }).filter(Boolean);
    if (!lines.length) { if (st) st.remove(); return; }
    if (!st) { st = d.createElement('style'); st.setAttribute('data-ed-css', ''); d.head.append(st); }
    st.textContent = PHONE + '\n' + lines.join('\n') + '\n}';
  }
  function styleOf(el, prop) {
    if (phoneMode()) return (phoneRules(src)[keyOf(el)] || {})[prop] || '';
    return srcEl(keyOf(el)).style.getPropertyValue(prop);
  }
  function setStyle(el, css) {
    var k = keyOf(el);
    Object.keys(css).forEach(function (p) { css[p] = cleanCss(css[p]); });
    if (phoneMode()) {
      var now = Object.assign({}, phoneRules(src)[k]);
      Object.keys(css).forEach(function (p) { if (css[p]) now[p] = css[p]; else delete now[p]; });
      commit({ t: 'css', id: 'css:' + k, burst: true, k: k, css: now });
    } else {
      commit({ t: 'attr', id: 'style:' + k, burst: true, k: k, a: { style: cssText(css, srcEl(k).getAttribute('style')) || null } });
    }
    drawFrame();
    if (current === el) showItemBar(el);
  }

  /* Resize */
  function startResize(e, dir) {
    var el = pinned;
    if (!el) return;
    e.preventDefault(); e.stopPropagation();
    var r = el.getBoundingClientRect(), x = e.clientX, y = e.clientY, was = el.getAttribute('style'), grip = e.target;
    var isImg = el.tagName === 'IMG', css = {};
    // What 100% means here: the parent's width, or just this cell when the parent is a grid.
    el.style.setProperty('width', '100%', 'important'); el.style.setProperty('max-width', 'none', 'important');
    var room = el.getBoundingClientRect().width || r.width;
    if (was == null) el.removeAttribute('style'); else el.setAttribute('style', was);
    grip.setPointerCapture(e.pointerId);
    function mv(ev) {
      css = {};
      if (dir !== 's') {                              // a share of the parent, so it still fits a phone
        var pct = Math.max(5, Math.min(100, Math.round((r.width + ev.clientX - x) / room * 100)));
        css.width = pct + '%'; css['max-width'] = '100%';
        if (isImg && dir === 'e') css.height = 'auto';
      }
      if (dir !== 'e') {
        var hgt = Math.max(16, Math.round(r.height + ev.clientY - y));
        if (isImg) { css.height = hgt + 'px'; css['object-fit'] = 'cover'; } else css['min-height'] = hgt + 'px';
      }
      Object.keys(css).forEach(function (p) { el.style.setProperty(p, css[p], 'important'); });
      drawFrame();
      refreshBar((css.width ? 'Width ' + css.width : '') + (css.height && css.height !== 'auto' ? ' Height ' + css.height : css['min-height'] ? ' Height ' + css['min-height'] : ''));
    }
    function up() {
      grip.removeEventListener('pointermove', mv); grip.removeEventListener('pointerup', up); grip.removeEventListener('pointercancel', up);
      if (was == null) el.removeAttribute('style'); else el.setAttribute('style', was);
      if (Object.keys(css).length) setStyle(el, css);
      if (panel) openDesign();
    }
    grip.addEventListener('pointermove', mv); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
  }

  /* Drag and drop: what = { el } to move a block, or { html, label } to add one from the library. */
  function sameScope(a, b) { return gOf(a) === gOf(b) && (!compOf(keyOf(a)) || a.closest('[data-component]') === b.closest('[data-component]')); }
  function fits(what, ref, how) {
    var parent = how === 'in' ? ref : ref.parentElement;
    if (!parent || parent.closest('[data-e][contenteditable]')) return false;   // never inside a line of text
    var html = what.el ? '' : what.html, tag = what.el ? what.el.tagName : (/^\s*<([a-z0-9]+)/i.exec(what.html) || [, ''])[1].toUpperCase();
    if ((what.el ? what.el.hasAttribute('data-field') : /^\s*<[^>]*data-field=/.test(html)) && !parent.closest('form')) return false;   // a question belongs in a form
    var list = /^(UL|OL)$/.test(parent.tagName);
    if (/^(TBODY|TR|DL|TABLE)$/.test(parent.tagName)) return !!what.el && what.el.parentElement === parent;
    return list === (tag === 'LI');
  }
  function flowsAcross(el) {                          // are its neighbours beside it, or above and below?
    var sibs = Array.prototype.filter.call(el.parentElement.children, function (n) { return n !== el && n.hasAttribute('data-e') && n.getBoundingClientRect().height; });
    var r = el.getBoundingClientRect(), n = sibs[0] && sibs[0].getBoundingClientRect();
    return !!n && Math.min(r.bottom, n.bottom) - Math.max(r.top, n.top) > Math.min(r.height, n.height) / 2;
  }
  function dropAt(what, x, y) {
    var under = document.elementsFromPoint(x, y).filter(function (n) { return !n.closest('[data-ed-ui]'); })[0];
    var chain = [];
    for (var n = under && under.closest('[data-e]'); n; n = n.parentElement && n.parentElement.closest('[data-e]')) chain.push(n);
    chain = chain.filter(function (c) {
      return srcEl(keyOf(c)) && (!what.el || (c !== what.el && !what.el.contains(c) && sameScope(c, what.el)));
    });
    var empty = chain[0] && kindOf(keyOf(chain[0])) === 'i' && !chain[0].children.length && !chain[0].textContent.trim() ? chain[0] : null;
    if (empty && fits(what, empty, 'in')) return { ref: empty, how: 'in' };
    // Straight on a box (its padding or a gap): next to its nearest part.
    if (chain[0] && chain[0].hasAttribute('data-e-box') && chain[0].children.length && !what.section && !(what.el && (what.el.tagName === 'SECTION' || what.el.parentElement === chain[0].parentElement))) {
      var near = Array.prototype.filter.call(chain[0].children, function (n) { return n !== what.el && n.hasAttribute('data-e') && srcEl(keyOf(n)) && fits(what, n, 'after'); })
        .map(function (n) { var b = n.getBoundingClientRect(); return { n: n, d: Math.hypot(Math.max(b.left - x, 0, x - b.right), Math.max(b.top - y, 0, y - b.bottom)) }; })
        .sort(function (a, b) { return a.d - b.d; })[0];
      if (near) chain.unshift(near.n);
    }
    var ok = chain.filter(function (c) { return fits(what, c, 'after'); });
    // A sibling wins (reordering a list of cards); a whole section goes between sections.
    var ref = what.el && ok.filter(function (c) { return c.parentElement === what.el.parentElement; })[0] ||
      (what.section || (what.el && what.el.tagName === 'SECTION')) && ok.filter(function (c) { return /^(MAIN|BODY)$/.test(c.parentElement.tagName); })[0] || ok[0];
    if (!ref) return null;
    var r = rectOf(ref), across = flowsAcross(ref);
    var box = ref.getBoundingClientRect();
    return { ref: ref, across: across, how: (across ? x < box.left + box.width / 2 : y < r.top + r.height / 2) ? 'before' : 'after' };
  }
  function fromUI(x, y) {                               // a point in the window → the same point in the page
    var r = shell.frame.getBoundingClientRect();
    return [(x - r.left) / shell.z, (y - r.top) / shell.z];
  }
  function startDrag(e, what) {
    if (e.button) return;
    e.preventDefault();
    var win = e.view || window, far = win !== window;      // far: dragged out of a panel, over the page's frame
    var x0 = e.clientX, y0 = e.clientY, going = false, at = null, scroller = 0, px = x0, py = y0;
    var ghost = h('div', { className: 'ed-ghost', 'data-ed-ui': '', textContent: what.label || layerName(what.el) });
    var line = h('div', { className: 'ed-drop', 'data-ed-ui': '', hidden: true }), tline = h('div', { className: 'ed-drop', 'data-ed-ui': '', hidden: true });
    try { e.target.setPointerCapture(e.pointerId); } catch (err) { /* a synthetic event */ }
    function find() {
      at = win === UI.defaultView ? treeDropAt(what, px, py) : null;
      tline.hidden = !at;
      if (at) {
        var r = at.row;
        tline.classList.toggle('ed-drop--in', at.how === 'in');
        tline.style.cssText = 'left:' + r.left + 'px;width:' + r.width + 'px;' + (at.how === 'in' ? 'top:' + r.top + 'px;height:' + r.height + 'px' : 'top:' + ((at.how === 'before' ? r.top : r.bottom) - 1) + 'px;height:2px');
        line.hidden = true;
        return;
      }
      var p = far ? fromUI(px, py) : [px, py];
      if (p[0] >= 0 && p[1] >= 0 && p[0] < innerWidth && p[1] < innerHeight) at = dropAt(what, p[0], p[1]);
      showDrop(line, at);
    }
    function mv(ev) {
      px = ev.clientX; py = ev.clientY;
      if (!going) {
        if (Math.hypot(px - x0, py - y0) < 5) return;
        going = true; dragging = what; syncUnits();
        if (plusEl) plusEl.hidden = true;
        win.document.body.append(ghost, tline);
        document.body.append(line);
        document.documentElement.classList.add('ed-dragging'); UI.documentElement.classList.add('ed-dragging');
        if (what.el) what.el.classList.add('ed-lifted');
        scroller = setInterval(function () {           // near the top or bottom: keep the page moving
          var p = far ? fromUI(px, py) : [px, py];
          if (p[0] < 0 || p[0] > innerWidth) return;
          var d = p[1] < 70 ? -18 : p[1] > innerHeight - (shell ? 70 : 110) ? 18 : 0;
          if (d) { scrollBy(0, d); find(); }
        }, 24);
      }
      ghost.style.transform = 'translate(' + (px + 14) + 'px,' + (py + 10) + 'px)' + (shell && !far ? ' scale(var(--ed-z))' : '');
      find();
    }
    function end(drop) {
      win.removeEventListener('pointermove', mv, true); win.removeEventListener('pointerup', up, true); win.removeEventListener('pointercancel', cancel, true); win.removeEventListener('keydown', escKey, true);
      clearInterval(scroller);
      ghost.remove(); line.remove(); tline.remove(); dragging = null;
      document.documentElement.classList.remove('ed-dragging'); UI.documentElement.classList.remove('ed-dragging');
      if (what.el) what.el.classList.remove('ed-lifted');
      if (!going) return what.click && drop ? what.click() : undefined;
      if (!drop || !at) return refreshBar(drop ? 'Not moved: it can’t go there.' : null);
      if (what.el) {
        commit({ t: 'put', k: keyOf(what.el), ref: keyOf(at.ref), how: at.how });
        select(what.el, true);
        refreshBar();
      } else {
        try { select(insertAt(at.ref, what.html, at.how)); } catch (err) { alert(err.message); }
      }
    }
    function up() { end(true); }
    function cancel() { end(false); }
    function escKey(ev) { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(false); } }
    win.addEventListener('pointermove', mv, true); win.addEventListener('pointerup', up, true); win.addEventListener('pointercancel', cancel, true); win.addEventListener('keydown', escKey, true);
  }
  // Free placing: the block keeps its place in the page's flow and is drawn some way off it (CSS translate).
  var freeKey = null;
  function offsetOf(el) { return (styleOf(el, 'translate') || '0px 0px').split(/\s+/).concat('0px').slice(0, 2).map(function (v) { return parseFloat(v) || 0; }); }
  function isFree(el) { return freeKey === keyOf(el) || !!styleOf(el, 'translate'); }
  function setOffset(el, x, y) { setStyle(el, { translate: x || y ? Math.round(x) + 'px ' + Math.round(y) + 'px' : '' }); }
  function dragFree(e, el) {
    e.preventDefault();
    var x = e.clientX, y = e.clientY, o = offsetOf(el), now = o, grip = e.target, was = el.getAttribute('style');
    grip.setPointerCapture(e.pointerId);
    function mv(ev) {
      now = [o[0] + ev.clientX - x, o[1] + ev.clientY - y];
      el.style.setProperty('translate', now[0] + 'px ' + now[1] + 'px', 'important');
      drawFrame();
      refreshBar('X ' + Math.round(now[0]) + '  Y ' + Math.round(now[1]));
    }
    function up() {
      ['pointermove', 'pointerup', 'pointercancel'].forEach(function (t, i) { grip.removeEventListener(t, i ? up : mv); });
      if (was == null) el.removeAttribute('style'); else el.setAttribute('style', was);
      if (now !== o) { setOffset(el, now[0], now[1]); select(el, true); }
    }
    grip.addEventListener('pointermove', mv); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
  }

  /* Hidden parts: pop-ups, menus and anything behind [hidden] can be opened while editing. Live page only. */
  function reveal(el) {
    for (var n = el; n && n !== document.body; n = n.parentElement) {
      if (n.tagName === 'DIALOG' && !n.open) {
        var y = scrollY;
        if (n.hasAttribute('closedby')) { n.edClosedBy = n.getAttribute('closedby'); n.setAttribute('closedby', 'none'); }   // else the browser closes it on every toolbar click
        n.show(); n.classList.add('ed-shown'); shown.push(n);
        scrollTo({ top: y, behavior: 'instant' });       // show() focuses, which can move the page behind
      }
      else if (n.hasAttribute('hidden')) { n.removeAttribute('hidden'); shown.push(n); }
    }
  }
  function conceal(only) {
    shown = shown.filter(function (n) {
      if (only && n !== only) return true;
      if (n.tagName === 'DIALOG') { n.classList.remove('ed-shown'); if (n.open) n.close(); if (n.edClosedBy) n.setAttribute('closedby', n.edClosedBy); } else n.setAttribute('hidden', '');
      return false;
    });
  }
  function hiddenNow(el) { return !!el && ((el.tagName === 'DIALOG' && !el.open) || el.hasAttribute('hidden')); }
  // What a button opens: data-dialog, aria-controls, popovertarget, or a link to #a-dialog.
  function opensWhat(el) {
    var o = el && el.closest && el.closest('[data-dialog], [aria-controls], [popovertarget], a[href^="#"]');
    if (!o) return null;
    var id = o.getAttribute('data-dialog') || o.getAttribute('aria-controls') || o.getAttribute('popovertarget') || o.getAttribute('href').slice(1);
    var t = id && document.getElementById(id);
    return t && (t.tagName === 'DIALOG' || hiddenNow(t) || shown.indexOf(t) >= 0) ? t : null;
  }

  /* Layers: the page as a tree of blocks, hidden ones included. Click selects, drag reorders, a double
     click renames, the eye hides or shows. */
  var layerTimer = 0, lastRow = {}, treeOpen = shell ? shell.open : {};
  function layerId(el) { return keyOf(el) || '#' + (el.id || el.getAttribute('data-component')); }
  function layerKids(el) {
    return Array.prototype.reduce.call(el.children, function (out, c) {
      if (c.hasAttribute('data-ed-ui') || /^(SCRIPT|STYLE|SVG)$/i.test(c.tagName) || c.getAttribute('aria-hidden') === 'true') return out;
      var own = c.hasAttribute('data-e') && srcEl(keyOf(c));
      return out.concat(own || c.tagName === 'DIALOG' || c.hasAttribute('data-component') ? [c] : layerKids(c));
    }, []);
  }
  function layerIcon(el) {
    var t = el.tagName;
    return t === 'IMG' || t === 'FIGURE' ? 'image' : t === 'SECTION' ? 'section' : t === 'FORM' || el.hasAttribute('data-field') ? 'form' : /^(UL|OL)$/.test(t) ? 'list'
      : t === 'A' ? 'link' : el.hasAttribute('data-e') && kindOf(keyOf(el)) === 't' ? 'text' : 'box';
  }
  function layerRow(el, depth) {
    var keyed = !!el.hasAttribute('data-e') && !!srcEl(keyOf(el)), id = layerId(el), pop = el.tagName === 'DIALOG';
    var gone = keyed && styleOf(el, 'display') === 'none', hid = gone || hiddenNow(el) || !el.getClientRects().length;
    var sub = keyed && kindOf(keyOf(el)) === 't' ? [] : layerKids(el), open = !!treeOpen[id];
    var name = h('span', { className: 'ed-layer__name', textContent: pop ? 'Pop-up: ' + (($('h1,h2,h3,h4', el) || el).textContent.replace(/\s+/g, ' ').trim().slice(0, 40) || el.id)
      : el.hasAttribute('data-component') && !el.getAttribute('data-name') ? 'Shared: ' + el.getAttribute('data-component') : layerName(el) });
    function go() {
      if (lastRow.id === id && Date.now() - lastRow.t < 450 && keyed && !TEXT_ONLY) { lastRow = {}; return rename($$('.ed-layer', UI).filter(function (n) { return n.edEl === el; })[0]); }
      lastRow = { id: id, t: Date.now() };
      reveal(el);
      var t = keyed ? el : $('[data-e]', el);
      if (t) { reveal(t); select(t, true); }
      bring(el);
    }
    function rename(at) {                               // the second of two quick clicks (the first one redrew the list)
      var inp = h('input', { value: el.getAttribute('data-name') || '', placeholder: 'Name of this layer' }), done = false;
      function finish(keep) {
        if (done) return;
        done = true;
        var v = inp.value.trim();
        inp.remove();
        if (keep && v !== (el.getAttribute('data-name') || '')) commit({ t: 'attr', id: 'name:' + id, k: id, a: { 'data-name': v || null } });
        drawLayers();
      }
      inp.addEventListener('blur', function () { finish(true); });
      inp.addEventListener('keydown', function (ev) { ev.stopPropagation(); if (ev.key === 'Enter') finish(true); if (ev.key === 'Escape') finish(false); });
      $('.ed-layer__name', at).replaceWith(inp); inp.focus();
    }
    var row = h('div', { className: 'ed-layer', tabIndex: 0, role: 'treeitem', style: '--d:' + depth, title: hid ? 'Hidden until opened. Click to show it.' : '', on: {
      pointerdown: function (e) {
        if (e.button || e.target.closest('button, input')) return;
        if (keyed && !TEXT_ONLY) startDrag(e, { el: el, click: go }); else go();
        row.focus({ preventScroll: true });
      },
      keydown: function (e) { if (e.key === 'Enter' && e.target === row) { e.preventDefault(); e.stopPropagation(); go(); } },
      contextmenu: function (e) { if (!keyed) return; e.preventDefault(); if (shell) blockMenu.apply(null, [el].concat(fromUI(e.clientX, e.clientY))); else blockMenu(el, e.clientX, e.clientY); }
    } }, [
      sub.length ? h('button', { type: 'button', className: 'ed-caret', title: open ? 'Close' : 'Open', 'aria-label': open ? 'Close' : 'Open', on: { click: function () { treeOpen[id] = !open; drawLayers(); } } }, [ico('caret')]) : h('i', { className: 'ed-caret' }),
      ico(layerIcon(el)), name, hid && !gone ? h('small', { textContent: 'hidden' }) : null,
      keyed && !TEXT_ONLY && !pop ? h('button', { type: 'button', className: 'ed-eye', title: gone ? 'Show' : 'Hide', 'aria-label': gone ? 'Show' : 'Hide', 'aria-pressed': String(gone), on: { click: function () { setStyle(el, { display: gone ? '' : 'none' }); drawLayers(); } } }, [ico(gone ? 'off' : 'eye')]) : null
    ]);
    if (sub.length) row.setAttribute('aria-expanded', String(open));
    row.setAttribute('aria-selected', String(el === pinned));
    row.edEl = el;
    return [row].concat(open ? [].concat.apply([], sub.map(function (c) { return layerRow(c, depth + 1); })) : []);
  }
  function drawLayers() {
    clearTimeout(layerTimer);
    var box = $('.ed-layers', UI);
    if (!box || !src || $('input', box)) return;
    var had = box.contains(UI.activeElement);
    box.replaceChildren.apply(box, [].concat.apply([], layerKids(document.body).map(function (c) { return layerRow(c, 0); })));
    var on = $('[aria-selected=true]', box);
    if (had && on) on.focus({ preventScroll: true });
  }
  function soonLayers() { clearTimeout(layerTimer); layerTimer = setTimeout(drawLayers, 120); }
  function showLayer(el) {                              // open the tree down to it, and scroll the row into view
    for (var n = el.parentElement; n && n !== document.body; n = n.parentElement) if (n.hasAttribute('data-e') || n.tagName === 'DIALOG' || n.hasAttribute('data-component')) treeOpen[layerId(n)] = true;
    drawLayers();
    var row = $('.ed-layers [aria-selected=true]', UI);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }
  function layersView() {
    return [h('div', { className: 'ed-layers', role: 'tree', 'aria-label': 'Layers' }),
      h('p', { className: 'ed-note', textContent: TEXT_ONLY ? 'Click a name to go to it.' : 'Drag to move. Double-click to rename. Right-click for more.' })];
  }
  function openLayers() {
    if (!src) return;
    if (shell) return leftTab('layers');
    drawer('Layers', layersView());
    drawLayers();
  }
  function treeDropAt(what, x, y) {                     // before, after or into the layer under the pointer
    var row = UI.elementFromPoint(x, y);
    row = row && row.closest('.ed-layer');
    var ref = row && row.edEl;
    if (!ref || !ref.hasAttribute('data-e') || !srcEl(keyOf(ref)) || ref === what.el || (what.el && (what.el.contains(ref) || !sameScope(ref, what.el)))) return null;
    var r = row.getBoundingClientRect(), f = (y - r.top) / r.height, how = f < .5 ? 'before' : 'after';
    var into = kindOf(keyOf(ref)) === 'i' && !/^(IMG|HR|IFRAME)$/.test(ref.tagName) && fits(what, ref, 'in');
    if (into && f > .28 && f < .72) how = 'in';
    else if (!fits(what, ref, how)) { if (!into) return null; how = 'in'; }
    return { ref: ref, how: how, row: r };
  }
  function spaced(el) {                                  // the first words of a block, with a space between its parts
    var walk = document.createTreeWalker(el, 4), out = '', n;
    while (out.length < 60 && (n = walk.nextNode())) if (!/^(STYLE|SCRIPT)$/.test(n.parentNode.tagName)) out += n.data + ' ';
    return out.trim() || el.getAttribute('aria-label') || '';
  }
  function layerName(el) {
    var names = { SECTION: 'Section', HEADER: 'Header', FOOTER: 'Footer', NAV: 'Menu', UL: 'List', OL: 'List', LI: 'Item', IMG: 'Image', FIGURE: 'Picture', A: 'Link', BUTTON: 'Button', P: 'Text', H1: 'Heading', H2: 'Heading', H3: 'Heading', H4: 'Heading', ARTICLE: 'Card', FORM: 'Form', MAIN: 'Page', ASIDE: 'Side block', BLOCKQUOTE: 'Quote' };
    if (el.getAttribute('data-name')) return el.getAttribute('data-name');
    if (el.hasAttribute('data-form')) return 'Form: ' + el.getAttribute('data-form');
    var head = kindOf(keyOf(el)) === 't' ? el : $('h1,h2,h3,h4', el) || el;
    if (el.hasAttribute('data-field')) head = $('legend,span', el) || el;
    var text = (el.tagName === 'IMG' ? el.alt : head === el && kindOf(keyOf(el)) !== 't' ? spaced(el) : head.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    return (el.hasAttribute('data-field') ? 'Field' : names[el.tagName] || (kindOf(keyOf(el)) === 't' ? 'Text' : 'Box')) + (text ? ': ' + text.slice(0, 40) + (text.length > 40 ? '…' : '') : '');
  }

  /* Block library: click to add after the selected block, or drag to a spot. */
  var PIC = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='800' height='500'%3E%3Crect width='100%25' height='100%25' fill='%23a39580'/%3E%3C/svg%3E";
  var CARD = '<div data-e="i0"><h3 data-e="t0">Title</h3><p data-e="t0">A short line about it.</p></div>';
  function boxes(n) { return new Array(n + 1).join('<div data-e="i0" data-e-box=""></div>'); }
  function blankSection(n) {
    return '<section data-e="i0" style="padding:64px 24px">' + (n < 2 ? boxes(1)
      : '<div data-e="i0" data-e-list="" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,' + (n > 2 ? 220 : 280) + 'px),1fr));gap:24px">' + boxes(n) + '</div>') + '</section>';
  }
  var BLANKS = [['Sections', 'Empty section', blankSection(1)], ['Sections', 'Two empty columns', blankSection(2)], ['Sections', 'Three empty columns', blankSection(3)]];
  var LIBRARY = HOOKS.library || [
    ['Text', 'Heading', '<h2 data-e="t0">New heading</h2>'],
    ['Text', 'Paragraph', '<p data-e="t0">New paragraph. Click to write.</p>'],
    ['Text', 'Quote', '<blockquote data-e="t0">“Something worth repeating.”</blockquote>'],
    ['Text', 'List', '<ul data-e="i0" data-e-list=""><li data-e="t0">First point</li><li data-e="t0">Second point</li><li data-e="t0">Third point</li></ul>'],
    ['Text', 'Button', '<a class="button" href="#" data-e="t0">New button</a>'],
    ['Media', 'Image', '<img src="' + PIC + '" alt="" width="800" height="500" style="max-width:100%;height:auto" data-e="m0">'],
    ['Media', 'YouTube video', '<div data-e="i0"><iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ" title="Video" loading="lazy" allowfullscreen style="width:100%;aspect-ratio:16/9;border:0"></iframe></div>'],
    ['Sections', 'Heading and text', '<section data-e="i0" style="padding:64px 24px"><h2 data-e="t0">New section</h2><p data-e="t0">Say what it is about.</p></section>'],
    ['Sections', 'Text and image', '<section data-e="i0" style="padding:64px 24px"><div data-e="i0" data-e-list="" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:32px;align-items:center"><div data-e="i0"><h2 data-e="t0">Heading</h2><p data-e="t0">A few lines beside the picture.</p></div><div data-e="i0"><img src="' + PIC + '" alt="" width="800" height="500" style="width:100%;height:auto" data-e="m0"></div></div></section>'],
    ['Sections', 'Three cards', '<section data-e="i0" style="padding:64px 24px"><h2 data-e="t0">Heading</h2><div data-e="i0" data-e-list="" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:24px">' + CARD + CARD + CARD + '</div></section>'],
    ['Layout', 'Two columns', '<div data-e="i0" data-e-list="" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:24px">' + CARD + CARD + '</div>'],
    ['Layout', 'Divider', '<hr data-e="i0">'],
    ['Layout', 'Space', '<div data-e="i0" aria-hidden="true" style="height:48px"></div>']
  ];
  function lastBlock() {
    var main = $('main') || document.body;
    var all = Array.prototype.filter.call(main.children, function (n) { return n.hasAttribute('data-e') && srcEl(keyOf(n)); });
    return all[all.length - 1] || $('[data-e-canvas]') || (main.hasAttribute('data-e') && srcEl(keyOf(main)) ? main : null);
  }
  function addBlock(html, section) {
    if (shell) setTimeout(function () { shell.sheet(''); }, 120);      // after the tap is over, or it would land on the page below
    var t = pinned && pinned.isConnected ? pinned : null;
    if (t && section) for (var n = t; n && n !== document.body; n = n.parentElement) if (n.hasAttribute('data-e') && n.parentElement.tagName === 'MAIN') t = n;
    while (t && !fits({ html: html }, t, 'after')) t = t.parentElement && t.parentElement.closest('[data-e]');
    // An empty box, or a box chosen on purpose, takes the block inside it.
    var box = pinned && pinned.isConnected && !section && (pinned.hasAttribute('data-e-box') ? pinned : $$('[data-e-box]', pinned).filter(function (b) { return !b.children.length; })[0]);
    if (box && fits({ html: html }, box, 'in')) { try { select(insertAt(box, html, 'in')); } catch (e) { alert(e.message); } return; }
    t = t || lastBlock();
    if (!t) return alert('Select a block on the page first.');
    try { select(insertAt(t, html, t.hasAttribute('data-e-canvas') ? 'in' : 'after')); } catch (e) { alert(e.message); }
  }
  function openLibrary() { if (shell) leftTab('add'); else drawer('Add a block', libraryView()); }
  function libraryView() {
    var groups = {};
    LIBRARY.forEach(function (b) { (groups[b[0]] = groups[b[0]] || []).push([b[1], b[2]]); });
    var saved = clips().map(function (c) { return [c.label, c.html]; });
    if (saved.length) groups['Copied or removed'] = saved;
    var body = [h('p', { className: 'ed-note', textContent: 'Drag a block onto the page, or click it to add it after the selected one.' })];
    Object.keys(groups).forEach(function (g) {
      body.push(h('h3', { textContent: g }), h('div', { className: 'ed-lib' }, groups[g].map(function (b) {
        var section = /^\s*<section/i.test(b[1]), add = function () { addBlock(b[1], section); };
        return h('button', { type: 'button', className: 'ed-choice', on: {
          pointerdown: function (e) { startDrag(e, { html: b[1], label: b[0], section: section, click: add }); },
          keydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); add(); } }
        } }, [section && shell ? thumb(b[1]) : null, h('span', { textContent: b[0] })]);
      })));
    });
    return body;
  }

  /* Details: links, labels, hints and other attributes that belong to the selected block. */
  var ATTRS = [['href', 'Link address'], ['data-href', 'Card link'], ['data-video', 'Video link'], ['placeholder', 'Hint in the empty field'],
    ['aria-label', 'Name for screen readers'], ['title', 'Tooltip'], ['datetime', 'Date (YYYY-MM-DD)']].concat(HOOKS.attributes || []);
  var URLISH = /^(href|src|poster|data-href|data-video|data-full)$/;
  function holders(owner, a) {
    return [owner].concat($$('[' + a + ']', owner)).filter(function (n) { return n.hasAttribute(a) && !n.closest('[data-ed-ui]') && (n === owner || n.closest('[data-e]') === owner); });
  }
  function detailFields(el) {
    var k = keyOf(el), s = srcEl(k), out = [];
    ATTRS.forEach(function (A) {
      if (TEXT_ONLY && !/^(aria-label|placeholder|title)$/.test(A[0])) return;
      var seen = [];
      holders(s, A[0]).forEach(function (n) {
        var v = n.getAttribute(A[0]);
        if (seen.indexOf(v) >= 0) return;                // the same value twice (a player and its button) is one field
        seen.push(v);
        var inp = h('input', { value: v, on: { change: function () {
          var nv = this.value.trim();
          if (URLISH.test(A[0]) && !safeUrl(nv)) { alert('That address can’t be used.'); this.value = v; return; }
          commit({ t: 'at', k: k, attr: A[0], old: v, v: nv });
          v = nv;
        } } });
        out.push(h('label', { className: 'ed-field' }, [h('span', { textContent: A[1] }), inp]));
      });
    });
    return out;
  }

  /* Design panel */
  var RANGES = { 'font-size': [10, 96], 'gap': [0, 120], 'border-radius': [0, 80], 'padding': [0, 200], 'margin': [0, 200], 'width': [5, 100], 'max-width': [200, 1600], 'min-height': [0, 1000] };
  function openDesign() {
    var el = pinned;                                      // never what the mouse happens to be over
    if (panel && $('.ed-drawer__body', panel)) var top = $('.ed-drawer__body', panel).scrollTop;
    if (panel && !shell) { panel.remove(); panel = null; }
    if (!el || !el.isConnected || !srcEl(keyOf(el))) {
      panel = side(shell ? nothingSelected() : [askBox(null), h('p', { className: 'ed-note', textContent: 'Or click anything on the page to select it.' })]);
      return tie();
    }
    if (pinned !== el) { pinned = held = el; showItemBar(el); drawFrame(); }
    var now = getComputedStyle(el), kind = kindOf(keyOf(el)), box = /grid|flex/.test(now.display) || el.children.length > 1;
    var words = kind === 't', empty = !words && kind !== 'm' && !el.textContent.trim() && !$('img, input, iframe, video', el);
    function field(label, input) { return h('label', { className: 'ed-field' }, [h('span', { textContent: label }), input]); }
    function put(prop, v) { var c = {}; c[prop] = v; setStyle(el, c); }
    function slide(label, prop, unit) {
      unit = unit || 'px';
      var own = styleOf(el, prop), r = RANGES[prop.replace(/-(top|right|bottom|left)$/, '')] || [0, 200];
      var num = parseFloat(own);
      if (isNaN(num) && unit === 'px') num = parseFloat(now.getPropertyValue(prop));   // var(…), or not set here
      var range = h('input', { type: 'range', min: r[0], max: r[1], value: isNaN(num) ? (unit === '%' ? 100 : 0) : num, 'aria-label': label });
      var text = h('input', { className: 'ed-num', value: own, placeholder: isNaN(num) ? 'auto' : Math.round(num) + unit, 'aria-label': label + ' value' });
      range.addEventListener('input', function () { text.value = range.value + unit; put(prop, text.value); });
      text.addEventListener('change', function () { var v = text.value.trim(); if (/^-?\d+(\.\d+)?$/.test(v)) v += unit; text.value = v; put(prop, v); });
      return h('div', { className: 'ed-slide', 'data-prop': prop }, [h('span', { textContent: label }), range, text]);
    }
    function choose(label, prop, opts, also) {
      var own = styleOf(el, prop), g = h('div', { className: 'ed-seg', role: 'group', 'aria-label': label });
      opts.forEach(function (o) {
        g.append(h('button', { type: 'button', textContent: o[1], title: o[2] || o[1], 'aria-pressed': String(own === o[0]), on: { click: function () {
          var off = this.getAttribute('aria-pressed') === 'true';
          $$('button', g).forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });
          if (!off) this.setAttribute('aria-pressed', 'true');
          var css = also ? also(off ? '' : o[0]) : {};
          css[prop] = off ? '' : o[0];
          setStyle(el, css);
        } } }));
      });
      return h('div', { className: 'ed-field', 'data-prop': prop }, [h('span', { textContent: label }), g]);
    }
    // A small number box: type, use the arrow keys, or drag its name sideways.
    function num(label, own, ph, unit, save) {
      var text = h('input', { className: 'ed-num', value: own, placeholder: ph, 'aria-label': label });
      function put(v) { v = String(v).trim(); if (/^-?\d*\.?\d+$/.test(v)) v += unit; text.value = v; save(v); }
      text.addEventListener('change', function () { put(text.value); });
      text.addEventListener('keydown', function (e) {
        var d = { ArrowUp: 1, ArrowDown: -1 }[e.key];
        if (d) { e.preventDefault(); put((parseFloat(text.value || ph) || 0) + d * (e.shiftKey ? 10 : 1)); }
      });
      var name = h('span', { textContent: label, title: 'Drag sideways to change', on: { pointerdown: function (e) {
        e.preventDefault();
        var x = e.clientX, from = parseFloat(text.value || ph) || 0;
        name.setPointerCapture(e.pointerId);
        name.onpointermove = function (ev) { put(Math.round(from + (ev.clientX - x) / (unit ? 2 : 10))); };
        name.onpointerup = name.onpointercancel = function () { name.onpointermove = name.onpointerup = null; };
      } } });
      return h('div', { className: 'ed-numbox' }, [name, text]);
    }
    function sideBoxes(prop, min) {
      return h('div', { className: 'ed-grid2', 'data-prop': prop }, ['top', 'right', 'bottom', 'left'].map(function (s) {
        var p = prop + '-' + s;
        return num(s[0].toUpperCase() + s.slice(1), styleOf(el, p), String(Math.round(parseFloat(now.getPropertyValue(p)) || 0)), 'px', function (v) { put(p, min === 0 && parseFloat(v) < 0 ? '0px' : v); });
      }));
    }
    function list(label, prop, opts) {
      var own = styleOf(el, prop);
      return field(label, h('select', { className: 'ed-select', 'data-prop': prop, on: { change: function () { put(prop, this.value); } } }, opts.map(function (o) { return h('option', { value: o[1], textContent: o[0], selected: o[1] === own }); })));
    }
    // The site's own colours first, so a page keeps its palette (and its dark theme).
    function colour(label, prop) {
      var own = styleOf(el, prop);
      var any = h('input', { type: 'color', value: toHex(own) || toHex(now.getPropertyValue(prop)) || '#000000', 'aria-label': label + ': any colour', on: { input: function () { put(prop, this.value); mark(''); } } });
      var row = h('div', { className: 'ed-swatches' }, siteColours().map(function (c) {
        return h('button', { type: 'button', title: c, 'data-v': 'var(' + c + ')', style: 'background:var(' + c + ')', on: { click: function () { put(prop, 'var(' + c + ')'); mark('var(' + c + ')'); } } });
      }).concat(any, h('button', { type: 'button', className: 'ed-none', textContent: 'Reset', on: { click: function () { put(prop, ''); mark(''); } } })));
      function mark(v) { $$('[data-v]', row).forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-v') === v)); }); }
      mark(own);
      return h('div', { className: 'ed-field', 'data-prop': prop }, [h('span', { textContent: label }), row]);
    }
    function group(name, open, nodes) { return h('details', { className: 'ed-group-d', open: open }, [h('summary', { textContent: name })].concat(nodes)); }
    var bc = h('p', { className: 'ed-crumbs' });
    for (var n = el, path = []; n; n = n.parentElement && n.parentElement.closest('[data-e]')) if (srcEl(keyOf(n))) path.unshift(n);
    path.slice(-4).forEach(function (p) { bc.append(h('button', { type: 'button', textContent: layerName(p).slice(0, 26), 'aria-current': String(p === el), on: { click: function () { select(p); } } })); });
    var scope = h('div', { className: 'ed-seg', role: 'group', 'aria-label': 'Which screens' }, [[false, 'All screens'], [true, 'Phones only']].map(function (o) {
      return h('button', { type: 'button', textContent: o[1], 'aria-pressed': String(phoneMode() === o[0]), on: { click: function () { phoneOnly = o[0]; openDesign(); } } });
    }));
    var details = detailFields(el);
    var media = [
      kind === 'm' && tool('Replace image', 'Upload another picture, or change its description', function () { openImage(el); }),
      tool('Background image', 'Put a picture behind this block', function () { pickBackground(el); }),
      /url\(/.test(srcEl(keyOf(el)).style.backgroundImage) && tool('Remove background', 'Take the picture away', function () { setStyle(el, { 'background-image': '', 'background-size': '', 'background-position': '' }); openDesign(); }),
      tool('Edit HTML', 'Change this block’s HTML by hand', function () { editHtml(el); })
    ].filter(Boolean);
    var fresh = !$('.ed-drawer') && top == null;
    var o = offsetOf(el), fieldEl = !!el.closest('[data-field]');
    if (trial && trial.revert) { panel = side([bc, askBox(el)]); return tie(); }     // what is on the page is not the real block yet
    panel = side([bc, askBox(el)].concat(formPanel(el, group)).concat(TEXT_ONLY ? [] : [scope, phoneMode() && h('p', { className: 'ed-note', textContent: 'Style changes below apply to screens up to 700 px wide.' })], [
      details.length && !fieldEl && group('Details', true, details)
    ], TEXT_ONLY ? [] : [
      group('Text', kind === 't', [slide('Size', 'font-size'),
        choose('Align', 'text-align', [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']]),
        list('Font', 'font-family', fontList()),
        choose('Weight', 'font-weight', [['300', 'Light'], ['400', 'Normal'], ['600', 'Semi'], ['700', 'Bold']]),
        choose('Line height', 'line-height', [['1.1', 'Tight'], ['1.4', 'Normal'], ['1.7', 'Loose']]),
        choose('Letters', 'text-transform', [['none', 'Aa'], ['uppercase', 'AA'], ['lowercase', 'aa']]),
        colour('Colour', 'color')]),
      (box || el.hasAttribute('data-e-box')) && kind !== 't' && group('Layout', true, [
        choose('Arrange', 'display', [['block', 'Stack'], ['flex', 'Row'], ['grid', 'Grid']], function (v) { return v === 'flex' ? { 'flex-wrap': 'wrap' } : { 'flex-wrap': '' }; }),
        choose('Columns', 'grid-template-columns', [1, 2, 3, 4].map(function (c) { return ['repeat(' + c + ', minmax(0px, 1fr))', String(c), c + ' column' + (c > 1 ? 's' : '') + ' (with Grid)']; })),
        slide('Gap', 'gap'),
        choose('Across', 'justify-content', [['flex-start', 'Start'], ['center', 'Centre'], ['flex-end', 'End'], ['space-between', 'Spread']]),
        choose('Up and down', 'align-items', [['start', 'Top'], ['center', 'Middle'], ['end', 'Bottom'], ['stretch', 'Fill']])]),
      group('Size', false, [slide('Width', 'width', '%'), slide('Widest', 'max-width'), slide('Shortest height', 'min-height'),
        choose('Place', 'margin-inline', [['0px auto', 'Left'], ['auto', 'Centre'], ['auto 0px', 'Right']])]),
      group('Space inside', !!shell && kind === 'i', [sideBoxes('padding', 0)]),
      group('Space outside', false, [sideBoxes('margin')]),
      group('Position', isFree(el), [
        h('div', { className: 'ed-field' }, [h('span', { textContent: 'Dragging it' }), h('div', { className: 'ed-seg', role: 'group', 'aria-label': 'How it moves' }, [[false, 'Reorders'], [true, 'Moves freely']].map(function (m) {
          return h('button', { type: 'button', textContent: m[1], 'aria-pressed': String(isFree(el) === m[0]), on: { click: function () { freeKey = m[0] ? keyOf(el) : null; if (!m[0]) setOffset(el, 0, 0); openDesign(); } } });
        }))]),
        h('div', { className: 'ed-grid2' }, [
          num('X', o[0] ? o[0] + 'px' : '', '0', 'px', function (v) { setOffset(el, parseFloat(v) || 0, offsetOf(el)[1]); }),
          num('Y', o[1] ? o[1] + 'px' : '', '0', 'px', function (v) { setOffset(el, offsetOf(el)[0], parseFloat(v) || 0); }),
          num('Turn', styleOf(el, 'rotate'), '0', 'deg', function (v) { put('rotate', parseFloat(v) ? v : ''); }),
          num('Layer', styleOf(el, 'z-index'), 'auto', '', function (v) { v = /^-?\d+$/.test(v) ? v : ''; setStyle(el, { 'z-index': v, position: v ? 'relative' : '' }); })
        ]),
        h('p', { className: 'ed-note', textContent: 'Moving freely keeps the gap it leaves. Check the phone view after: you can place it differently there.' })]),
      group('Look', false, [colour('Background', 'background-color'), slide('Rounded corners', 'border-radius'),
        choose('Border', 'border', [['1px solid', 'Thin'], ['2px solid', 'Medium'], ['4px solid', 'Thick']]),
        list('See-through', 'opacity', [['Solid', ''], ['90%', '0.9'], ['75%', '0.75'], ['50%', '0.5'], ['25%', '0.25']]),
        choose('Shadow', 'box-shadow', [['0 2px 8px rgba(0, 0, 0, 0.18)', 'Soft'], ['0 12px 32px rgba(0, 0, 0, 0.28)', 'Deep']]),
        choose('Show', 'display', [['none', 'Hide']])]),
      h('p', { className: 'ed-ai-run' }, media),
      h('p', { className: 'ed-ai-run' }, [tool('Reset styles', 'Remove every style set here, on this block', function () {
        if (phoneMode()) commit({ t: 'css', k: keyOf(el), css: {} }); else commit({ t: 'attr', k: keyOf(el), a: { style: null } });
        drawFrame(); openDesign();
      })])
    ]));
    tie();
    if (fresh && innerWidth <= 700) bring(el);
    if (top) $('.ed-drawer__body', panel).scrollTop = top;
    function tie() { panel.classList.add('ed-design'); }
    function side(nodes) {
      if (!shell) return drawer('Edit', nodes);
      shell.right.replaceChildren(h('div', { className: 'ed-drawer__body' }, nodes.filter(Boolean)));
      return shell.right;
    }
  }
  function nothingSelected() {
    var tips = guideTips();
    return [welcome(), h('h2', { textContent: pageLabel(PAGE) }), h('p', { className: 'ed-note', textContent: TEXT_ONLY ? 'A translated page: click any text to change its words. The layout follows the original page.' : 'Click anything on the page to change it. Nothing is published until you Save.' }),
      TEXT_ONLY ? null : h('p', { className: 'ed-ai-run' }, [tool('+ Section', 'Add a new section', function () { openSections(sectionSpot()); }), FORMS && tool('+ Form', 'Add a new form', function () { openSections(sectionSpot(), 'Forms'); }), NEW_PAGES && tool('+ Page', 'Make a new page', newPage)]),
      TEXT_ONLY ? null : askBox(null),
      tips.length ? h('h3', { textContent: 'Good to know' }) : null, tips.length ? h('ul', { className: 'ed-guide' }, tips) : null].concat(pageFields());
  }
  var colourNames = null;
  function siteColours() {
    if (colourNames) return colourNames;
    var seen = {}, probe = h('i');
    Array.prototype.forEach.call(document.styleSheets, function (ss) {
      try {
        (function walk(rules) {
          Array.prototype.forEach.call(rules, function (r) {
            if (r.style && /(^|,)\s*(:root|html|body)/.test(r.selectorText || '')) for (var i = 0; i < r.style.length; i++) if (/^--(?!ed-)/.test(r.style[i])) seen[r.style[i]] = 1;
            if (r.cssRules) walk(r.cssRules);
          });
        })(ss.cssRules);
      } catch (e) { /* another origin's sheet */ }
    });
    document.body.append(probe);
    var used = {};
    colourNames = Object.keys(seen).filter(function (n) {
      probe.style.color = ''; probe.style.color = 'var(' + n + ')';
      var raw = getComputedStyle(document.body).getPropertyValue(n).trim();
      if (!raw || !CSS.supports('color', raw)) return false;
      var c = getComputedStyle(probe).color;
      return used[c] ? false : (used[c] = 1);
    }).slice(0, 14);
    probe.remove();
    return colourNames;
  }
  function pickBackground(el) {
    var f = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', on: { change: async function () {
      if (!f.files[0]) return;
      try {
        var up = await prepareImage(f.files[0]);
        setStyle(el, { 'background-image': 'url("/' + up.path + '")', 'background-size': 'cover', 'background-position': 'center' });
        openDesign();
      } catch (e) { alert(e.message); }
    } } });
    f.click();
  }

  // Undo and redo replay the draft on a fresh page: come back to the same spot with the same block selected.
  function keepPlace() {
    try { sessionStorage.setItem('ed-place', JSON.stringify({ p: PAGE, y: scrollY, k: pinned && keyOf(pinned), d: !!panel })); } catch (e) { /* storage off */ }
  }
  function backToPlace() {
    try {
      var s = JSON.parse(sessionStorage.getItem('ed-place') || 'null');
      sessionStorage.removeItem('ed-place');
      if (!s || s.p !== PAGE) return;
      scrollTo({ top: s.y, behavior: 'instant' });
      var el = s.k && liveEl(s.k);
      if (el) { reveal(el); select(el, true); if (s.d) openDesign(); }
    } catch (e) { /* storage off */ }
  }
  function onCanvasKey(e, fromPanel) {                            // true when handled; never while typing
    var mod = e.metaKey || e.ctrlKey, key = e.key.toLowerCase();
    if (!editing || TEXT_ONLY || (!fromPanel && e.target.closest('[data-ed-ui]'))) return false;
    if (shell && !mod && !e.altKey && !e.shiftKey) {
      var t = { v: 'select', t: 'text', i: 'image', b: 'box', s: 'section', f: 'form', a: 'more' }[key];
      if (t && toolBtns[t]) { toolBtns[t].click(); return true; }
      if (key === '\\') { shell.root.classList.toggle('ed-focus'); return true; }
    }
    if (!pinned) return false;
    var arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (arrow && !mod && !e.altKey && isFree(pinned)) { var o = offsetOf(pinned), by = e.shiftKey ? 10 : 1; setOffset(pinned, o[0] + arrow[0] * by, o[1] + arrow[1] * by); if (panel) openDesign(); return true; }
    if (e.key === 'Enter' && !mod && !(fromPanel && e.target.closest('button'))) {
      if (kindOf(keyOf(pinned)) === 't') { window.focus(); pinned.focus(); getSelection().selectAllChildren(pinned); return true; }
      var kid = $$('[data-e]', pinned).filter(function (n) { return srcEl(keyOf(n)) && n.getClientRects().length; })[0];
      if (kid) { select(kid, true); return true; }
    }
    if (e.key === 'Escape') { var p = pinned.parentElement.closest('[data-e]'); if (p && srcEl(keyOf(p))) select(p, true); else unselect(); return true; }
    if (e.key === 'Delete' || e.key === 'Backspace') { del(pinned); return true; }
    if (mod && key === 'd') { dup(pinned); return true; }
    if (mod && key === 'c' && getSelection().isCollapsed) { clip(pinned, 'Copied'); refreshBar('Copied. Select where it should go, then paste.'); return true; }
    if (mod && key === 'v' && clips()[0]) { addBlock(clips()[0].html, /^\s*<section/i.test(clips()[0].html)); return true; }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { move(pinned, e.key === 'ArrowUp' ? -1 : 1); return true; }
    return false;
  }

  /* ------------------------------------------------------------------- ai */
  var AI_SERVER = null;    // from /api/config when the back end relays AI calls: { ids: [provider], keys: [providers it holds a key for] }
  // AI relayed by the back end when it can (src/ai.js), else OpenRouter straight from the browser.
  // Keys pasted here go only to the chosen provider and are stored encrypted (see aiVault). Every result passes through
  // aiSanitize and is committed as an ordinary op, so AI edits undo, draft and save like typed
  // changes.
  var aiCtx = null, aiModelCache = {};

  // AI providers the editor can talk to.
  // Each keeps its own key and model, so switching back and forth loses nothing.
  var AI_PROVIDERS = {
    openrouter: {
      label: 'OpenRouter',
      base: 'https://openrouter.ai/api/v1',
      keyHint: 'sk-or-v1-…',
      keyHelp: 'Free key from openrouter.ai/keys.',
      defaultModel: 'openrouter/free',
      defaultLabel: 'Auto — routes to a free model',
      headers: function (key) { return { 'Authorization': 'Bearer ' + key, 'HTTP-Referer': location.origin, 'X-Title': 'Handpress' }; },
      models: async function () {
        var d = await (await fetch('https://openrouter.ai/api/v1/models')).json();
        return (d.data || []).filter(function (m) { return m.pricing && (+m.pricing.prompt === 0 || /:free$/.test(m.id)); })
          .filter(function (m) { return !/rerank|embedding|whisper|tts|moderation/i.test(m.id); })
          .sort(function (a, b) { return (/:free$/.test(b.id) ? 1 : 0) - (/:free$/.test(a.id) ? 1 : 0) || String(a.name).localeCompare(String(b.name)); })
          .map(function (m) { return [m.id, m.name + (/:free$/.test(m.id) ? ' (free)' : '')]; });
      }
    },
    // The rest go through the back end (src/ai.js), which has their addresses and, often, their keys.
    opencode: { label: 'opencode', relay: true, keyHint: 'opencode key', keyHelp: 'Key from opencode.ai/auth.', defaultModel: '' },
    cloudflare: { label: 'Cloudflare Workers AI', relay: true, keyHint: '', keyHelp: '', defaultModel: '' },
    anthropic: { label: 'Claude (Anthropic)', relay: true, keyHint: 'sk-ant-…', keyHelp: 'Key from platform.claude.com.', defaultModel: 'claude-opus-5-6', defaultLabel: 'Claude Opus 5.6' },
    gemini: { label: 'Google Gemini', relay: true, keyHint: 'Gemini API key', keyHelp: 'Key from aistudio.google.com.', defaultModel: '' },
    openai: { label: 'OpenAI', relay: true, keyHint: 'sk-…', keyHelp: 'Key from platform.openai.com.', defaultModel: '' },
    groq: { label: 'Groq', relay: true, keyHint: 'gsk_…', keyHelp: 'Key from console.groq.com.', defaultModel: '' }
  };
  function serverKey(id) { return !!AI_SERVER && AI_SERVER.keys.indexOf(id) >= 0; }
  // Through the server only when needed: it holds the key, or the provider refuses calls from a web page.
  function relayed(id) { return serverKey(id) || (!!AI_SERVER && !!AI_PROVIDERS[id].relay && AI_SERVER.ids.indexOf(id) >= 0); }   // set by the site's owner: nothing to paste

  function aiHas(id) { return !!AI_PROVIDERS[id] && (!AI_HOOKS.providers || AI_HOOKS.providers.indexOf(id) >= 0) && (relayed(id) || !AI_PROVIDERS[id].relay); }

  // Settings in localStorage (ed-ai): { provider, models: {provider: model id}, sealed: {provider: encrypted key} }.
  function aiRaw() { try { var s = JSON.parse(localStorage.getItem(AI_KEY)); return s && typeof s === 'object' ? s : {}; } catch (e) { return {}; } }
  function aiSettings() {
    var def = aiHas(AI_HOOKS.provider) ? AI_HOOKS.provider : (AI_SERVER && AI_SERVER.keys.filter(aiHas)[0]) || 'openrouter';
    var s = aiRaw(), d = { provider: aiHas(s.provider) ? s.provider : def, models: {}, sealed: s.sealed || {} };
    if (AI_HOOKS.model) d.models[def] = AI_HOOKS.model;          // the hook's default, until the owner picks one
    if (!s.provider && s.model) d.models.openrouter = s.model;  // the earliest single-OpenRouter shape
    Object.assign(d.models, s.models || {});
    return d;
  }
  function writeAiSettings(s) {
    try { localStorage.setItem(AI_KEY, JSON.stringify({ provider: s.provider, models: s.models, sealed: s.sealed })); }
    catch (e) { /* private mode: settings last for this session only */ }
  }
  function aiPatch(fn) { var s = aiSettings(); fn(s); writeAiSettings(s); }

  // API keys are encrypted with an AES-GCM key made in this browser and kept in IndexedDB as a
  // non-extractable CryptoKey: the editor can use it, but no script can read it out. A copy of
  // localStorage (a synced profile, a backup, a malicious extension reading storage, a screenshot
  // of dev tools) holds only ciphertext, useless anywhere else. Script running on this page could
  // still decrypt, which no in-browser scheme can prevent.
  var vault = null, aiMemKeys = {};                   // aiMemKeys: when this browser cannot encrypt (no https)
  function aiVault() {
    return vault || (vault = idb('readonly', function (st) { return st.get('k'); }, 'ed-ai-vault').then(function (k) {
      return k || crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']).then(function (nk) {
        return idb('readwrite', function (st) { st.put(nk, 'k'); }, 'ed-ai-vault').then(function () { return nk; });
      });
    }));
  }
  async function aiSeal(text) {
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, await aiVault(), new TextEncoder().encode(text)));
    var all = new Uint8Array(12 + ct.length); all.set(iv); all.set(ct, 12);
    return btoa(String.fromCharCode.apply(null, all));
  }
  async function aiUnseal(b64) {
    if (!b64) return '';
    try {
      var all = Uint8Array.from(atob(b64), function (c) { return c.charCodeAt(0); });
      return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await aiVault(), all.slice(12)));
    } catch (e) { return ''; }                         // site data cleared: the key has to be pasted again
  }
  async function aiGetKey(pid) { return aiMemKeys[pid] || aiUnseal(aiSettings().sealed[pid]); }
  async function aiSetKey(pid, key) {
    var sealed = '';
    try { if (key) sealed = await aiSeal(key); delete aiMemKeys[pid]; }
    catch (e) { aiMemKeys[pid] = key; }               // ponytail: kept for this page load only, never stored in plain text
    aiPatch(function (s) { if (sealed) s.sealed[pid] = sealed; else delete s.sealed[pid]; });
  }
  async function aiMigrate() {                         // earlier versions kept keys in plain text: seal them
    var raw = aiRaw(), plain = raw.keys || (raw.key ? { openrouter: raw.key } : null);
    if (!plain) return;
    for (var pid in plain) if (plain[pid] && AI_PROVIDERS[pid]) await aiSetKey(pid, plain[pid]);
    aiPatch(function () {});                           // rewrite without the plain-text fields
  }

  async function aiAsk(system, user, opts) {
    opts = opts || {};
    var s = aiSettings(), p = AI_PROVIDERS[s.provider] || AI_PROVIDERS.openrouter;
    var key = await aiGetKey(s.provider), model = s.models[s.provider] || p.defaultModel;
    if (!model) throw new Error('Choose a model under “Model & key” first.');
    if (!key && !serverKey(s.provider)) throw new Error('No ' + p.label + ' API key yet. Add one under “Model & key” (' + p.keyHint + ').');
    if (relayed(s.provider)) {
      return aiRead((await aiRelay('ai', key, { provider: s.provider, model: model, system: system, user: user, json: !!opts.json, maxTokens: opts.maxTokens })).text, opts);
    }
    var body = {
      model: model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_tokens: opts.maxTokens || 900,
      temperature: opts.temperature == null ? 0.7 : opts.temperature
    };
    if (opts.json) body.response_format = { type: 'json_object' };
    var r;
    try {
      r = await fetch(p.base + '/chat/completions', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, p.headers(key)),
        body: JSON.stringify(body)
      });
    } catch (e) {
      throw new Error('Could not reach ' + p.label + ' (network or blocked). Check the connection and try again.');
    }
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) {
      var m = (d.error && d.error.message) || d.message || 'Error ' + r.status;
      if (r.status === 401) throw new Error(p.label + ' rejected the API key. Copy it again (' + p.keyHint + ').');
      if (r.status === 402) throw new Error('This ' + p.label + ' model needs credits. Pick a free model under “Model & key”.');
      if (r.status === 429) throw new Error('Rate limited on “' + model + '” (' + p.label + '). Wait a moment, or pick another model.');
      throw new Error(p.label + ': ' + m);
    }
    var content = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    if (!content) throw new Error('The model returned nothing. Try again, or pick another model.');
    return aiRead(content, opts);
  }
  async function aiRelay(path, key, body) {
    var hd = key ? { 'x-ai-key': key } : {};
    if (body) hd['content-type'] = 'application/json';
    var r = await fetch('/api/' + path, body ? { method: 'POST', headers: hd, body: JSON.stringify(body) } : { headers: hd, cache: 'no-store' });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(d.error || 'Error ' + r.status);
    return d;
  }
  function aiRead(content, opts) {
    if (opts.json) {
      var jm = /\{[\s\S]*\}/.exec(String(content));
      if (!jm) throw new Error('Expected JSON from the model. Try again, or pick another model.');
      try { return JSON.parse(jm[0]); } catch (e) { throw new Error('The model’s JSON was not valid. Try again.'); }
    }
    return String(content).replace(/^\s*```(?:html)?\s*|\s*```\s*$/g, '');
  }

  // The provider's models, with its default pinned first; free ones come first in the rest.
  async function aiModels(pid) {
    if (aiModelCache[pid]) return aiModelCache[pid];
    var p = AI_PROVIDERS[pid];
    var list = relayed(pid)
      ? (await aiRelay('ai?provider=' + pid, await aiGetKey(pid))).models.map(function (m) { return [m.id, m.name + (m.free ? ' (free)' : '')]; })
      : await p.models();
    if (!list.length) return p.defaultModel ? [[p.defaultModel, p.defaultLabel]] : [];   // not cached: a key may come
    if (!p.defaultModel) return (aiModelCache[pid] = list);
    return (aiModelCache[pid] = [[p.defaultModel, p.defaultLabel]]
      .concat(list.filter(function (m) { return m[0] !== p.defaultModel; })));
  }

  // What the AI knows about the site: its CSS (tokens, element and class rules used here), the
  // page's HTML outline, voice. Rebuilt after each AI edit; capped so free-model context stays cheap.
  function buildDesignContext() {
    if (aiCtx) return aiCtx;
    var used = {}, rules = [];
    $$('[class]').forEach(function (n) {
      if (n.closest('[data-ed-ui]')) return;
      String(n.getAttribute('class') || '').split(/\s+/).forEach(function (c) { if (c && !/^ed-/.test(c)) used[c] = 1; });
    });
    var BASIC = /(^|[\s,>+~(])(:root|html|body|main|section|article|header|footer|nav|h[1-6]|p|a|ul|ol|li|img|figure|blockquote|button|table)\b/;
    function wanted(t) {
      var sel = t.split('{')[0];
      if (/\.ed-|\[data-ed|\.ed-on/.test(sel)) return false;     // the editor's own chrome
      return BASIC.test(sel) || (sel.match(/\.[a-zA-Z][\w-]*/g) || []).some(function (c) { return used[c.slice(1)]; });
    }
    Array.prototype.forEach.call(document.styleSheets, function (ss) {
      if (ss.href && ss.href.indexOf(location.origin) !== 0) return;   // same-origin only
      if (ss.ownerNode && ss.ownerNode.closest && ss.ownerNode.closest('[data-ed-ui]')) return;
      try { Array.prototype.forEach.call(ss.cssRules || [], function (r) { var t = r.cssText.replace(/\s+/g, ' '); if (wanted(t)) rules.push(t.slice(0, 400)); }); }
      catch (e) { /* unreadable sheet */ }
    });
    var outline = '';
    if (src) {
      var b = src.body.cloneNode(true);
      $$('script, style, noscript, template', b).forEach(function (n) { n.remove(); });
      $$('svg', b).forEach(function (n) { n.textContent = ''; });
      (function trim(n) {
        Array.prototype.slice.call(n.childNodes).forEach(function (c) {
          if (c.nodeType === 3) c.data = c.data.replace(/\s+/g, ' ').slice(0, 80);
          else if (c.nodeType === 1) { c.removeAttribute('data-e'); c.removeAttribute('data-e-list'); trim(c); }
        });
      })(b);
      outline = b.innerHTML.replace(/>\s+</g, '><').slice(0, 6000);
    }
    aiCtx = [
      'You are an expert front-end developer writing HTML for a hand-built static website. You know semantic HTML5 and CSS well.',
      'SITE CSS (the page already loads it; reuse its classes and custom properties):\n' + (rules.join('\n').slice(0, 7000) || '(no stylesheet: a blank site)'),
      'CURRENT PAGE HTML (outline, text shortened):\n' + (outline || '(empty)'),
      BLOCKS.length ? 'Block templates the site offers:\n' + BLOCKS.map(function (b) { return b[0] + ': ' + b[1]; }).join('\n') : '',
      GUIDE[PAGE] && GUIDE[PAGE].length ? 'What belongs on this page: ' + GUIDE[PAGE].map(function (t) { return t[0]; }).join(' ') : '',
      AI_HOOKS.context ? 'Brand voice notes from the site author: ' + AI_HOOKS.context : '',
      'RULES\n' + [
        '- Match the voice, tone and length of the existing copy.',
        '- Reuse the classes and section shapes above. Where no class fits (e.g. a blank page), use inline style="" on containers, built on the CSS custom properties (var(--…)) when there are any; keep it responsive (flex/grid with wrap, max-width, no fixed pixel widths).',
        '- Semantic HTML: section, h2/h3, p, ul, figure, a. Images: real https URLs or the site’s own, always with alt.',
        '- For new content: mark each editable text element data-e="t0" (list items data-e="i0"); the editor assigns final keys.',
        '- No <script>, <style>, <iframe>, forms, inline event handlers, or javascript: links.',
        '- Return only what was asked: no preamble, no explanations, no markdown fences.'
      ].join('\n')
    ].filter(Boolean).join('\n\n');
    return aiCtx;
  }

  // Model output before it touches the page: dangerous tags/attributes out. 'section' output keeps
  // its data-e keys (insertAt's rekey() numbers them fresh) and every top-level element gets one, so
  // whatever the AI adds can be selected, moved and edited; a fallback keys text leaves when the
  // model forgot them. 'text' unwraps a single wrapper the model echoed; 'clean' only cleans.
  var AI_DROP = /^(script|style|iframe|object|embed|form|input|button|textarea|select|meta|link|base|noscript)$/i;
  var AI_INLINE = /^(A|EM|STRONG|B|I|BR|SPAN|CODE|SMALL|SUP|SUB|MARK)$/;
  function aiKeyFallback(root) {
    if (root.querySelector('[data-e]')) return;
    var keyed = [];
    [root].concat($$('*', root)).forEach(function (n) {
      if (/^(SCRIPT|STYLE)$/i.test(n.tagName) || !n.textContent.trim()) return;
      if (keyed.some(function (p) { return p.contains(n); })) return;                         // inside something already keyed
      var kids = Array.prototype.slice.call(n.children);
      if (kids.length && !kids.every(function (c) { return AI_INLINE.test(c.tagName); })) return;   // a container: key its children
      n.setAttribute('data-e', 't0');
      keyed.push(n);
    });
  }
  function aiSanitize(html, mode) {
    var wrap = src.createElement('div');
    wrap.innerHTML = String(html == null ? '' : html);
    $$('*', wrap).forEach(function (n) {
      if (AI_DROP.test(n.tagName)) { n.remove(); return; }
      Array.prototype.slice.call(n.attributes).forEach(function (a) {
        if (/^on/i.test(a.name)) n.removeAttribute(a.name);
        else if (/^(href|src|action|formaction|xlink:href)$/i.test(a.name) && !safeUrl(a.value)) n.removeAttribute(a.name);
      });
      n.removeAttribute('data-ed-ui');
      n.removeAttribute('contenteditable');
    });
    if (mode === 'text') {
      var kids = Array.prototype.slice.call(wrap.children);
      if (kids.length === 1 && /^(P|DIV|H1|H2|H3|H4|H5|H6|SECTION|ARTICLE|BLOCKQUOTE|LI|UL|OL)$/.test(kids[0].tagName) &&
        !kids[0].hasAttribute('data-e') && !wrap.textContent.replace(kids[0].textContent, '').trim()) return kids[0].innerHTML;
    }
    if (mode !== 'section') return wrap.innerHTML;
    aiKeyFallback(wrap);
    Array.prototype.forEach.call(wrap.children, function (c) { if (!c.hasAttribute('data-e')) c.setAttribute('data-e', 'i0'); });
    return wrap.innerHTML.trim();
  }
  // An in-place edit must not add, drop or rename the data-e keys inside a block: drafts and ops
  // point at them, and the annotator numbers them. Guard against a model that restructures.
  function aiSameKeys(el, html) {
    var probe = src.createElement('div');
    probe.innerHTML = html;
    var keys = function (root) { return $$('[data-e]', root).map(keyOf).sort().join(','); };
    return keys(el) === keys(probe);
  }

  // Where the AI works when opened from the bar: an empty canvas, else the last editable block.
  function describe(el) {
    var cls = String(el.getAttribute('class') || '').split(/\s+/).filter(function (c) { return c && !/^ed-/.test(c); })[0];
    var text = el.textContent.replace(/\s+/g, ' ').trim();
    return '<' + el.tagName.toLowerCase() + (cls ? '.' + cls : '') + '>' +
      (el.hasAttribute('data-e-canvas') ? ' page canvas' + (el.children.length ? '' : ' (empty)') : text ? ' “' + text.slice(0, 48) + (text.length > 48 ? '…' : '') + '”' : '');
  }
  function crumbs(el) {                                 // where it sits: "main > section.features > div.cards"
    var out = [];
    for (var n = el.parentElement; n && n !== document.body; n = n.parentElement) {
      var c = String(n.getAttribute('class') || '').split(/\s+/).filter(function (x) { return x && !/^ed-/.test(x); })[0];
      out.unshift(n.tagName.toLowerCase() + (c ? '.' + c : ''));
    }
    return out.join(' > ') || 'body';
  }
  // Asking AI always works the same way: the box in the panel names what it is about (the selected block,
  // or a new section when nothing is selected) and how much may change. The answer is tried on the page
  // itself; Keep makes it one ordinary, undoable edit, Discard puts the page back.
  var AI_MODES = { style: 'Only this', replace: 'Everything inside', edit: 'Only the words', 'in': 'Add inside', after: 'Add below' };
  var AI_HINTS = { edit: 'e.g. shorter and friendlier', style: 'e.g. dark background, more space, rounded', replace: 'e.g. two columns, photo on the left', 'in': 'What should go here? e.g. three price cards', after: 'What should it be? e.g. a section with three price cards' };
  var AI_QUICK = {
    edit: [['Shorter', 'Make it noticeably shorter, keeping the key point.'], ['Clearer', 'Make it clearer and easier to read, same meaning.'], ['Friendlier', 'Make it warmer and friendlier, same meaning.']].concat(AI_HOOKS.actions || []),
    style: [['More space', 'Give it more breathing room.'], ['Dark', 'Give it a dark background with readable text.'], ['Rounded', 'Give it a soft background and rounded corners.']],
    replace: [['Two columns', 'Lay it out in two columns that stack on a phone.'], ['Simpler', 'Make it simpler and calmer: fewer words and parts.']],
    'in': [['Three cards', 'Three cards, each with a short title and one line.'], ['Questions', 'Four common questions with short answers.'], ['Call to action', 'A short headline, one line and a button.']]
  };
  AI_QUICK.after = AI_QUICK['in'];
  var trial = null, askAt = null, askMode = null;        // trial: { el, mode, text, busy, msg, html, revert }
  function dropTrial(redraw) {
    var t = trial;
    trial = null;
    if (t && t.revert) t.revert();
    if (redraw) { if (pinned) select(pinned, true); else openDesign(); }
  }
  function askFor(el, at) {                             // open the box, ready to type
    if (!src) return;
    if (el) select(el, true); else if (at) unselect();
    askAt = at || null;
    openDesign();
    if (shell) { shell.root.classList.remove('ed-focus'); shell.sheet('right'); }
    var box = $('.ed-askai textarea', panel);
    if (box) { box.scrollIntoView({ block: 'nearest' }); box.focus({ preventScroll: true }); }
  }
  function aiConnected(pid) { return serverKey(pid) || !!aiMemKeys[pid] || !!aiSettings().sealed[pid]; }
  function askBox(el) {
    var t = trial, pid = aiSettings().provider, connected = aiConnected(pid), spot = el || (askAt || sectionSpot() || {}).ref;
    if (!spot) return null;
    function box(title, kids) { return h('div', { className: 'ed-askai' }, [h('strong', {}, [ico('spark'), title])].concat(kids)); }
    if (t && t.busy) return box('Working on it…', [h('p', { className: 'ed-ask-said', role: 'status', textContent: '“' + t.text + '”' }), tool('Stop', 'Forget this request', function () { dropTrial(true); })]);
    if (t && t.revert) return box('Here is AI’s version', [
      h('p', { className: 'ed-ask-said', role: 'status', textContent: 'It’s on the page now, but not kept yet.' }),
      h('p', { className: 'ed-ai-run' }, [h('button', { type: 'button', className: 'ed-btn ed-btn--gold', textContent: 'Keep', on: { click: keepTrial } }),
        tool('Try again', 'Ask for another version', function () { askAi(t.el, t.mode, t.text); }), tool('Discard', 'Put the page back (Esc)', function () { dropTrial(true); })]),
      h('button', { type: 'button', className: 'ed-textlink', textContent: t.mode === 'style' ? 'Edit its CSS first' : 'Edit its HTML first', on: { click: function () { editTrial(); } } })]);
    var kind = kindOf(keyOf(spot)), empty = kind === 'i' && !spot.textContent.trim() && !$('img, input, iframe, video', spot);
    var modes = !el ? [askAt ? askAt.how === 'in' ? 'in' : 'after' : (sectionSpot() || {}).how === 'in' ? 'in' : 'after'] : TEXT_ONLY ? ['edit'] : empty ? ['in'] : kind === 't' ? ['edit', 'style'] : kind === 'm' ? ['style'] : ['style', 'replace', 'edit', 'in', 'after'];
    var mode = modes.indexOf(askMode) >= 0 ? askMode : modes.indexOf('replace') >= 0 ? 'replace' : modes[0];
    if (t && t.mode && modes.indexOf(t.mode) >= 0) mode = t.mode;
    var seg = modes.length < 2 ? null : h('div', { className: 'ed-seg', role: 'group', 'aria-label': 'What AI may change' }, modes.map(function (m) {
      return h('button', { type: 'button', 'data-m': m, textContent: kind === 't' ? { edit: 'Its words', style: 'Its look' }[m] : AI_MODES[m], on: { click: function () { mode = askMode = m; draw(); } } });
    }));
    var ask = h('textarea', { rows: 2, value: t ? t.text : '', 'aria-label': 'Ask AI', on: { keydown: function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(); } } } });
    var chips = h('div', { className: 'ed-chips' });
    function draw() {
      ask.placeholder = AI_HINTS[mode];
      $$('button', seg || h('i')).forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-m') === mode)); });
      chips.replaceChildren.apply(chips, AI_QUICK[mode].map(function (q) { return h('button', { type: 'button', title: q[1], textContent: q[0], on: { click: function () { run(q[1]); } } }); }));
    }
    function run(text) {
      text = typeof text === 'string' ? text : ask.value.trim();
      if (!text) return ask.focus();
      var inner = mode === 'in' && el && empty && $('[data-e-box]', el), go = function () { askAi(inner || spot, mode, text); };
      if (aiConnected(aiSettings().provider)) go(); else openAiSettings(go);
    }
    draw();
    return box(!el ? 'Add a section with AI' : empty ? 'Fill this with AI' : 'Change with AI', [seg, ask, chips,
      t && t.msg ? h('p', { className: 'ed-ask-err', role: 'alert', textContent: t.msg }) : null,
      h('div', { className: 'ed-ask-end' }, [h('button', { type: 'button', className: 'ed-textlink', textContent: connected ? AI_PROVIDERS[pid].label : 'Connect an AI', title: 'AI settings', on: { click: function () { openAiSettings(); } } }),
        h('button', { type: 'button', className: 'ed-btn ed-btn--gold', textContent: !el ? 'Add' : empty ? 'Fill' : 'Go', on: { click: run } })]),
      h('button', { type: 'button', className: 'ed-textlink ed-ask-agent', hidden: !agentBtn || agentBtn.hidden, textContent: 'A bigger change? Ask Claude Code', on: { click: function () { openAgent(ask.value.trim()); } } })]);
  }
  async function askAi(el, mode, text) {
    syncUnits();
    dropTrial();
    var t = trial = { el: el, mode: mode, text: text, busy: true };
    openDesign();
    try {
      var html = await aiWrite(el, mode, text);
      if (trial !== t) return;                          // stopped, or asked something else meanwhile
      if (!editing || !el.isConnected) throw new Error('That block is gone. Select another.');
      t.html = html;
      t.revert = tryOn(el, mode, html);
    } catch (e) { t.msg = e.message; }
    if (trial !== t) return;
    t.busy = false;
    itemBar.hidden = !!t.revert || !current;
    drawFrame();
    openDesign();
  }
  function tryOn(el, mode, html) {                      // show it on the page only; returns what puts the page back
    var was = el.getAttribute('style'), added = [];
    if (mode === 'style') el.style.cssText = cssText(cssFrom(html), was);
    else {
      if (mode === 'edit') {
        var copy = el.cloneNode(false);
        copy.innerHTML = aiSanitize(html, 'clean');
        copy.removeAttribute('contenteditable');
        added = [copy];
      } else added = fragments(document, aiSanitize(html, 'section')).filter(function (n) { return n.nodeType === 1; });
      added.forEach(function (n) { [n].concat($$('[data-e]', n)).forEach(function (x) { x.removeAttribute('data-e'); }); n.classList.add('ed-try'); });
      if (mode === 'in') el.append.apply(el, added); else el.after.apply(el, added);
      if (mode === 'edit' || mode === 'replace') el.classList.add('ed-away');
    }
    (added[0] || el).scrollIntoView({ block: 'nearest', behavior: 'instant' });
    return function () {
      added.forEach(function (n) { n.remove(); });
      el.classList.remove('ed-away');
      if (mode === 'style') { if (was == null) el.removeAttribute('style'); else el.setAttribute('style', was); }
    };
  }
  function keepTrial() {
    var t = trial, k = keyOf(t.el), now = t.el;
    dropTrial();
    try {
      if (!srcEl(k)) throw new Error('That block is gone. Select another.');
      if (t.mode === 'style') setStyle(t.el, cssFrom(t.html));
      else if (t.mode === 'edit') commit({ t: 'text', id: 'text:' + k, k: k, html: aiSanitize(t.html, 'clean') });
      else now = insertAt(t.el, aiSanitize(t.html, 'section'), t.mode) || t.el;
      aiCtx = null;                                     // the page changed: rebuild what the AI knows
      if (!now.isConnected) now = liveEl(k);
      select(now, true);
      openDesign();
      refreshBar('Kept. Undo takes it back.');
    } catch (e) { trial = { el: t.el, mode: t.mode, text: t.text, msg: e.message }; openDesign(); }
  }
  function sameParts(el, html) { if (!aiSameKeys(srcEl(keyOf(el)), html)) throw new Error('That changes which parts can be edited. Keep every data-e as it is, or edit the block around it.'); }
  function codeBox(title, note, value, save, label) {
    var code = h('textarea', { rows: 14, value: value, spellcheck: false, className: 'ed-code', 'aria-label': title });
    modal(title, [h('p', { className: 'ed-note', textContent: note }), code], function () { save(code.value); }, label).classList.add('ed-modal--wide');
  }
  function editTrial() {
    var t = trial;
    codeBox(t.mode === 'style' ? 'Edit the CSS' : 'Edit the HTML', 'Changes show on the page. Then keep or discard them.', t.html, function (v) {
      if (!v.trim()) throw new Error('It can’t be empty. Close this and press Discard instead.');
      if (t.mode === 'edit') sameParts(t.el, aiSanitize(v, 'clean'));
      t.revert(); t.html = v; t.revert = tryOn(t.el, t.mode, v);
    }, 'Show it');
  }
  function editHtml(el) {
    syncUnits();
    var k = keyOf(el), words = kindOf(k) === 't', sk = srcEl(k);
    codeBox('Edit HTML', words ? 'What is inside this text.' : 'The whole block. Undo takes a change back.', words ? sk.innerHTML : sk.outerHTML, function (v) {
      if (words) { v = aiSanitize(v, 'clean'); sameParts(el, v); commit({ t: 'text', id: 'text:' + k, k: k, html: v }); select(liveEl(k), true); }
      else { v = aiSanitize(v, 'section'); if (!v.trim()) throw new Error('It can’t be empty. Use Delete to remove the block.'); select(insertAt(el, v, 'replace'), true); }
    });
  }
  function openAiSettings(then) {
    var body = h('div'), keyIn, modelSel, typed, pid;
    async function keep() {
      if (keyIn.isConnected && !serverKey(pid)) await aiSetKey(pid, keyIn.value.trim());
      var m = typed.value.trim() || modelSel.value;
      if (m) aiPatch(function (x) { x.models[pid] = m; });
    }
    async function draw() {
      await aiMigrate();
      pid = aiSettings().provider;
      var p = AI_PROVIDERS[pid], id = pid, want = aiSettings().models[pid] || p.defaultModel, note = h('p', { className: 'ed-note', role: 'status' });
      keyIn = h('input', { type: 'password', value: await aiGetKey(pid), placeholder: p.keyHint, autocomplete: 'off', spellcheck: false, on: { change: async function () { await aiSetKey(id, this.value.trim()); delete aiModelCache[id]; models(); } } });
      modelSel = h('select', { className: 'ed-select', 'data-ai': 'model' }, [h('option', { value: want, textContent: want || 'Picked for you' })]);
      typed = h('input', { placeholder: 'Or type a model id' });
      function models() {
        return aiModels(id).then(function (list) {
          if (!list.length || id !== pid) return;
          var pick = want || list[0][0];
          if (!list.some(function (m) { return m[0] === pick; })) list = list.concat([[pick, pick]]);
          modelSel.replaceChildren.apply(modelSel, list.map(function (m) { return h('option', { value: m[0], textContent: m[1], selected: m[0] === pick }); }));
        }).catch(function (e) { note.textContent = 'Could not load the list of models: ' + e.message; });
      }
      body.replaceChildren(
        h('label', { className: 'ed-field' }, [h('span', { textContent: 'AI service' }), h('select', { className: 'ed-select', 'data-ai': 'provider', on: { change: async function () { var next = this.value; await keep(); aiPatch(function (x) { x.provider = next; }); draw(); } } },
          Object.keys(AI_PROVIDERS).filter(aiHas).map(function (x) { return h('option', { value: x, textContent: AI_PROVIDERS[x].label + (serverKey(x) ? ' (ready to use)' : ''), selected: x === pid }); }))]),
        serverKey(pid) ? h('p', { className: 'ed-note', textContent: 'Ready to use: this site is already connected to ' + p.label + '.' }) : h('label', { className: 'ed-field' }, [h('span', { textContent: 'Your ' + p.label + ' key' }), keyIn,
          h('small', { textContent: p.keyHelp + ' Kept encrypted in this browser and sent only to ' + p.label + (relayed(pid) ? ', through this site’s server, which does not keep it.' : '.') })]),
        h('details', { className: 'ed-group-d' }, [h('summary', { textContent: 'Model' }), h('div', { className: 'ed-field' }, [modelSel, typed, h('small', { textContent: 'Free models have limits. If one stops answering, pick another.' })]), note]));
      models();
    }
    modal('AI settings', [body], async function () {
      await keep();
      if (!aiConnected(pid)) throw new Error('Add a key first, or choose a service that is ready to use.');
      if (then) then(); else if (panel) openDesign();
    }, then ? 'Connect and go' : 'Done');
    draw();
  }

  // Starter kits: a whole first draft for an empty canvas, picked as-is or adapted by the AI. Inline
  // styles on the blank page's CSS variables (with fallbacks), so they read well on any site, and
  // t0/i0 keys that Apply renumbers like AI output.
  // ponytail: `handpress blank --kit` reads this array straight out of editor.js, so it stays JSON.
  var STARTERS = /*starters*/[
    { "id": "landing", "name": "Landing page", "about": "Headline, three selling points, a call to action",
      "html": "<section data-e='i0'><p data-e='t0' style='color:var(--accent,#2f5fd0);font-weight:600'>New</p><h1 data-e='t0'>Say what you do in one line</h1><p data-e='t0' style='font-size:1.2em;color:var(--muted,#6b675f);max-width:36em'>One or two sentences on who it is for and why it helps. Keep it plain.</p><p data-e='t0'><a href='#contact' style='display:inline-block;padding:.75em 1.4em;border-radius:999px;background:var(--accent,#2f5fd0);color:#fff;text-decoration:none'>Get started</a></p></section><section data-e='i0'><h2 data-e='t0'>Why people choose us</h2><div data-e-list='' style='display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:20px'><article data-e='i0' style='padding:24px;border:1px solid rgba(0,0,0,.12);border-radius:var(--radius,14px)'><h3 data-e='t0'>Fast</h3><p data-e='t0'>A short line about the first benefit.</p></article><article data-e='i0' style='padding:24px;border:1px solid rgba(0,0,0,.12);border-radius:var(--radius,14px)'><h3 data-e='t0'>Friendly</h3><p data-e='t0'>A short line about the second benefit.</p></article><article data-e='i0' style='padding:24px;border:1px solid rgba(0,0,0,.12);border-radius:var(--radius,14px)'><h3 data-e='t0'>Fair</h3><p data-e='t0'>A short line about the third benefit.</p></article></div></section><section id='contact' data-e='i0' style='text-align:center'><h2 data-e='t0'>Ready when you are</h2><p data-e='t0'>Write to <a href='mailto:hello@example.com'>hello@example.com</a> and we reply within a day.</p></section>" },
    { "id": "studio", "name": "Studio / portfolio", "about": "Short intro, selected work, contact",
      "html": "<section data-e='i0'><h1 data-e='t0'>Hi, I make things</h1><p data-e='t0' style='font-size:1.2em;color:var(--muted,#6b675f);max-width:36em'>Designer and maker in a small studio. I take on a handful of projects a year.</p></section><section data-e='i0'><h2 data-e='t0'>Selected work</h2><ul data-e-list='' style='list-style:none;padding:0;margin:0;display:grid;gap:12px'><li data-e='i0' style='padding:20px 0;border-top:1px solid rgba(0,0,0,.12)'><h3 data-e='t0'>Project one</h3><p data-e='t0'>What it was, who it was for, what came of it.</p></li><li data-e='i0' style='padding:20px 0;border-top:1px solid rgba(0,0,0,.12)'><h3 data-e='t0'>Project two</h3><p data-e='t0'>What it was, who it was for, what came of it.</p></li><li data-e='i0' style='padding:20px 0;border-top:1px solid rgba(0,0,0,.12)'><h3 data-e='t0'>Project three</h3><p data-e='t0'>What it was, who it was for, what came of it.</p></li></ul></section><section data-e='i0'><h2 data-e='t0'>Work with me</h2><p data-e='t0'>Say hello at <a href='mailto:hello@example.com'>hello@example.com</a>.</p></section>" },
    { "id": "bakery", "name": "Bakery (the example site)", "about": "A small shop: welcome, this week, opening hours",
      "html": "<section data-e='i0'><p data-e='t0' style='color:var(--accent,#2f5fd0);font-weight:600'>Since 2011</p><h1 data-e='t0'>Bread, slowly</h1><p data-e='t0' style='font-size:1.2em;color:var(--muted,#6b675f);max-width:36em'>Four loaves, two pastries, one oven. We open at seven and stop when the shelves are empty.</p></section><section data-e='i0'><h2 data-e='t0'>This week</h2><div data-e-list='' style='display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:20px'><article data-e='i0' style='padding:24px;border:1px solid rgba(0,0,0,.12);border-radius:var(--radius,14px)'><h3 data-e='t0'>Country sourdough</h3><p data-e='t0'>Three days, one starter, a dark crust.</p></article><article data-e='i0' style='padding:24px;border:1px solid rgba(0,0,0,.12);border-radius:var(--radius,14px)'><h3 data-e='t0'>Seeded rye</h3><p data-e='t0'>Caraway, linseed and a close crumb.</p></article></div></section><section data-e='i0'><h2 data-e='t0'>Opening hours</h2><ul data-e-list=''><li data-e='t0'>Tuesday to Friday, 7am to 3pm</li><li data-e='t0'>Saturday, 7am to 1pm</li><li data-e='t0'>Sunday and Monday, closed</li></ul></section>" }
  ]/*end*/;

  function cssLines(css) {
    return Object.keys(css || {}).filter(function (p) { return /^[a-z-]+$/.test(p) && !/^(behavior|-moz-binding)$/.test(p) && !/url\(|expression/i.test(css[p]); }).map(function (p) { return p + ': ' + cleanCss(css[p]) + ';'; }).join('\n');
  }
  function cssFrom(text) {
    var o = {};
    String(text).split(/;|\n/).forEach(function (l) { var i = l.indexOf(':'), p = l.slice(0, i).trim().toLowerCase(); if (i > 0 && /^[a-z-]+$/.test(p)) o[p] = l.slice(i + 1).trim(); });
    return o;
  }
  async function aiWrite(t, m, inst) {                   // the new HTML (or CSS, for a change of look) for one block
    await aiMigrate();
    var sk = srcEl(keyOf(t)), s = aiSettings(), pid = s.provider;
    if (!sk) throw new Error('That block is gone. Select another.');
    if (m === 'replace' && ($('form, iframe, script', sk) || sk.matches('form, iframe'))) throw new Error('This holds a form or a player, which AI can’t rebuild. Select a part of it, or choose “Only this”.');
    if (!s.models[pid] && !AI_PROVIDERS[pid].defaultModel) {
      var first = (await aiModels(pid))[0];
      if (first) aiPatch(function (x) { x.models[pid] = first[0]; });
    }
    var where = '\nIt sits at: ' + crumbs(t) + '\n\nThe element:\n' + sk.outerHTML.slice(0, 6000);
    var json = '\nReturn JSON only, in the form {"html": "…"}. Mark editable text elements data-e="t0" (list items data-e="i0").';
    var ask = {
      edit: 'Rewrite the content INSIDE the HTML element below. Change only the visible words: keep the element and its child elements, the same classes, and every data-e attribute exactly as it appears.\nInstruction: ' + inst +
        '\nReturn only the new inner HTML (nothing wrapped around the whole element, no markdown fences).' + where,
      replace: 'Redesign the HTML element below. Write its complete replacement: one or more top-level elements that take its place, same purpose unless told otherwise.\nInstruction: ' + inst + json + where,
      in: 'Write new HTML to put INSIDE the element below, after what it already contains (if anything): one or more top-level elements that are direct children of it.\nInstruction: ' + inst + json + where,
      style: 'Change only the look of the HTML element below, with inline CSS on that one element. Its content and children stay as they are. Prefer the site’s custom properties (var(--…)); keep it responsive.\nInstruction: ' + inst +
        '\nReturn JSON only, in the form {"css": {"background-color": "…", "padding": "…"}}: just the properties to change; an empty string removes one.\nIts computed colours: text ' + getComputedStyle(t).color + ', background ' + getComputedStyle(t).backgroundColor + where,
      after: 'Write new HTML to insert right AFTER the element below, as its sibling: one or more top-level elements that fit there.\nInstruction: ' + inst + json + where
    }[m];
    var out = await aiAsk(buildDesignContext(), ask, { json: m !== 'edit', maxTokens: m === 'edit' ? 4000 : 12000 });
    var html = m === 'style' ? cssLines(out && out.css) : m === 'edit' ? aiSanitize(out, 'text') : aiSanitize(out && out.html, 'section');
    if (!html || !html.trim()) throw new Error('The AI sent back nothing. Try again.');
    if (m === 'edit' && !aiSameKeys(sk, html)) throw new Error('That would have changed more than the words, so nothing was changed. Try again, or choose “Everything inside”.');
    return html;
  }

  // A new, empty page: this page's <head> and shared blocks (header, footer) around an empty canvas
  // that the AI (or + / paste) fills. A draft in this browser until it is published with Save.
  function newPage() {
    var name = h('input', { placeholder: 'Workshops' }), where = h('small', { textContent: 'Its address is made from the name.' });
    name.addEventListener('input', function () { where.textContent = 'Address: /' + pageSlug(name.value); });
    var from = h('select', { className: 'ed-select' }, [h('option', { value: '', textContent: 'An empty page' }), h('option', { value: 'copy', textContent: 'A copy of this page (' + pageLabel(PAGE) + ')' })]);
    if (TEXT_ONLY) return alert('Open an original page first: translations are made from those.');
    modal('New page', [
      h('label', { className: 'ed-field' }, [h('span', { textContent: 'Name' }), name, where]),
      h('label', { className: 'ed-field' }, [h('span', { textContent: 'Start from' }), from]),
      h('p', { className: 'ed-note', textContent: (DRAFTS ? 'It starts as a draft that only you see, with the same header and footer. Save publishes it when you are ready.' : 'The page is published right away, with the same header and footer.') + ' Nothing links to it until you add a link, for example in the menu.' })
    ], function () { return makePage(name.value.trim(), from.value === 'copy'); }, DRAFTS ? 'Make a draft' : '');
    name.focus();
  }
  function pageSlug(name) { return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60); }
  async function makePage(name, copy) {
    var file = pageSlug(name) + '.html';
    if (file === '.html') throw new Error('Give the page a name, in Latin letters or numbers.');
    if (file === 'admin.html' || PAGES.indexOf(file) >= 0) throw new Error('“' + file + '” is taken. Pick another name.');
    syncUnits();
    var d = parseHtml(serialize(src)), keep = GLOBAL_BLOCKS.join(',');
    if (!copy) Array.prototype.slice.call(d.body.children).forEach(function (n) {
      if (n.tagName !== 'SCRIPT' && !(keep && n.matches(keep)) && !n.hasAttribute('data-component')) n.remove();
    });
    if (!copy) blankMain();
    function blankMain() {
    var main = d.createElement('main');
    main.setAttribute('data-e', 'i1'); main.setAttribute('data-e-list', ''); main.setAttribute('data-e-canvas', '');
    var top = d.body.querySelector(':scope > header');
    if (top) top.after(main); else d.body.prepend(main);
    main.id = ($('main', src) || {}).id || '';
    if (!main.id) main.removeAttribute('id');
    }
    d.title = name;
    $$('meta[name=description], meta[property="og:description"], meta[property="og:url"], link[rel=canonical], link[rel=alternate][hreflang]', d).forEach(function (m) { m.remove(); });
    $$('meta[property="og:title"]', d).forEach(function (m) { m.setAttribute('content', name); });
    fixNav(d, file);
    if (HOOKS.newPage) HOOKS.newPage(d, file, !!copy);     // e.g. drop a body class only the original page needs
    var html = serialize(d);
    if (DRAFTS) {
      draft.made[file] = { html: html, seq: draft.seq, isNew: true };
      if (!writeDraft()) { delete draft.made[file]; throw new Error('This browser has no room for another draft. Save first, then try again.'); }
      return go(servedUrl(file));
    }
    refreshBar('Creating ' + file + '…');
    try { var done = await api('save', { files: [{ path: file, content: html }], message: 'New page ' + file }); }
    catch (e) { refreshBar(); throw new Error('Could not create the page. ' + e.message); }
    try { localStorage.setItem(PAGES_KEY, JSON.stringify(myPages().concat(file))); } catch (e) { /* picker just won't list it */ }
    var made = {};
    made[file] = html;
    waitForPublish(file, html, { commit: done.commit, title: 'New page: ' + pageLabel(file), files: made, then: servedUrl(file) });
  }
  function myPages() { try { return JSON.parse(localStorage.getItem(PAGES_KEY)) || []; } catch (e) { return []; } }

  /* -------------------------------------------------------------- styles */
  var css = [
    ':root{--ed-ink:#1e1e1e;--ed-paper:#fff;--ed-gold:#0b74de;--ed-line:#dcdcdc;--ed-z:1}',
    '.ed-classic body{padding-bottom:64px}',
    '.ed-bar{position:fixed;inset:auto 0 0 0;z-index:2147483000;display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:8px 12px;background:#fff;color:var(--ed-ink);border-top:1px solid var(--ed-line);font:14px/1.3 system-ui,sans-serif}.ed-classic .ed-bar .ed-btn:not(.ed-btn--gold){border-color:var(--ed-line);background:#fff}.ed-classic .ed-bar .ed-btn:hover:not(:disabled,.ed-btn--gold){background:#f0f0f0}',
    '.ed-group{display:flex;gap:6px;align-items:center}.ed-end{margin-left:auto}',
    '.ed-status{flex:1 1 180px;opacity:.85;min-width:0}',
    '.ed-btn{font:inherit;font-size:13px;padding:6px 10px;border-radius:6px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);color:inherit;cursor:pointer;text-decoration:none;white-space:nowrap}',
    '.ed-btn:hover:not(:disabled){background:rgba(255,255,255,.18)}.ed-btn:disabled{opacity:.45;cursor:default}',
    '.ed-btn--gold{background:var(--ed-gold);border-color:var(--ed-gold);color:#fff!important;font-weight:600}.ed-btn--gold:hover:not(:disabled){background:#0962bd}',
    '.ed-format .ed-btn:first-child{font-weight:700}.ed-format .ed-btn:nth-child(2){font-style:italic}',
    '.ed-select{font:inherit;font-size:13px;padding:5px;border-radius:6px;max-width:100%;color:var(--ed-ink);background:#fff}',
    '.ed-on [contenteditable]{outline:1px dashed rgba(13,127,242,.55);outline-offset:2px;cursor:text}',
    '.ed-on [contenteditable]:hover{outline:1px solid var(--ed-gold)}',
    '.ed-on [contenteditable]:focus{outline:2px solid var(--ed-gold);background:rgba(190,222,255,.25)}',
    '.ed-on [contenteditable]:empty::before{content:"(empty)";opacity:.5}',
    '.ed-on img[data-e]{cursor:pointer}.ed-on img[data-e]:hover{outline:3px solid var(--ed-gold);outline-offset:-3px}',
    '.ed-on select[id]{cursor:pointer;outline:1px dashed rgba(13,127,242,.8)}',
    '.ed-on .ed-current,.ed-on .ed-current[style*=contents]>*,.ed-on .dl-grid>.ed-current>*{box-shadow:0 0 0 2px rgba(13,127,242,.5)}',
    '.ed-region{display:block;margin:8px 0;position:relative;z-index:5}',
    '.ed-ov-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0;font:13px/1.4 system-ui,sans-serif;color:var(--ed-ink)}',
    '.ed-ov-bar .ed-btn,.ed-ov-tools .ed-btn,.ed-ov-row .ed-btn{color:#fff;background:var(--ed-ink);border-color:var(--ed-ink)}',
    '.ed-ov-bar span{background:#e8f2ff;padding:4px 8px;border-radius:6px}',
    '.ed-on .ed-ov-item{position:relative}',
    '.ed-ov-tools{position:absolute;top:6px;right:6px;display:flex;gap:2px;z-index:6;opacity:.85}.ed-ov-tools:hover{opacity:1}', // no hover on touch screens
    '.ed-ov-tools .ed-btn,.ed-ov-row .ed-btn{padding:2px 7px}',
    '.ed-ov-row{white-space:nowrap}',
    '.ed-audio{display:block;width:100%;margin:0 0 12px}',
    '.ed-guide{padding-left:18px;margin:0 0 8px}.ed-guide li{margin:0 0 10px}.ed-guide li .ed-btn{margin-left:6px;padding:2px 8px;font-size:12px}',
    '@keyframes ed-flash{0%,100%{box-shadow:0 0 0 0 rgba(13,127,242,0)}20%,60%{box-shadow:0 0 0 6px rgba(13,127,242,.9)}}',
    '.ed-flash{animation:ed-flash 1.3s ease-in-out 2;border-radius:6px}',
    '.ed-on [data-audio],.ed-on [data-yt-id]{outline:2px dashed rgba(13,127,242,.8);outline-offset:2px;cursor:pointer}',
    '.ed-press .ed-frame *,.ed-press .ed-item{pointer-events:none!important}.ed-frame--low .ed-size--s{display:none}',
    '.ed-item{position:fixed;z-index:2147483001;display:flex;flex-wrap:wrap;gap:2px;padding:3px;border-radius:8px;background:var(--ed-ink);box-shadow:0 2px 10px rgba(0,0,0,.3);font:13px system-ui,sans-serif;color:#fff;max-width:calc(100vw - 8px)}',
    '.ed-item .ed-btn{padding:3px 8px}',
    '.ed-modal{border:0;border-radius:12px;padding:20px;width:min(560px,calc(100vw - 32px));background:var(--ed-paper);color:var(--ed-ink);font:15px/1.45 system-ui,sans-serif}',
    '.ed-modal::backdrop{background:rgba(20,15,10,.55)}.ed-modal h2{font:600 18px system-ui,sans-serif;margin:0 0 12px}',
    '.ed-modal h3{font:600 14px system-ui,sans-serif;margin:14px 0 6px}',
    '.ed-modal li{margin:0 0 8px}',
    '.ed-modal__actions{display:flex;justify-content:flex-end;gap:8px;margin:16px 0 0}',
    '.ed-modal .ed-btn,.ed-drawer .ed-btn{color:var(--ed-ink);border-color:var(--ed-line);background:#fff}',
    '.ed-modal .ed-btn--gold,.ed-drawer .ed-btn--gold{background:var(--ed-gold);border-color:var(--ed-gold)}',
    '.ed-choices{display:grid;gap:6px}',
    '.ed-choice{display:grid;gap:2px;text-align:left;font:14px/1.3 system-ui,sans-serif;padding:8px 10px;border:1px solid var(--ed-line);border-radius:8px;background:#fff;color:var(--ed-ink);cursor:pointer}',
    '.ed-choice:hover{border-color:var(--ed-gold)}.ed-choice small{opacity:.7}',
    '.ed-opt{display:grid;grid-template-columns:1fr 1fr auto auto;gap:4px;margin:0 0 6px}',
    '.ed-opt input,.ed-modal .ed-select{font:14px system-ui,sans-serif;padding:6px 8px;border:1px solid var(--ed-line);border-radius:6px;min-width:0}',
    '.ed-colour{display:flex;gap:8px;align-items:center}.ed-colour input[type=color]{width:48px;height:30px;padding:0;border:1px solid var(--ed-line)}',
    '.ed-preview{display:block;max-width:100%;max-height:260px;margin:0 auto 12px;object-fit:contain;background:#eee}',
    '.ed-field{display:grid;gap:4px;margin:0 0 12px}.ed-field>span{font-weight:600;font-size:13px}.ed-field small{opacity:.7}',
    '.ed-field input:not([type=checkbox]):not([type=color]),.ed-field textarea{font:14px/1.4 system-ui,sans-serif;padding:7px 8px;border:1px solid var(--ed-line);border-radius:6px;width:100%;box-sizing:border-box;background:#fff;color:var(--ed-ink)}',
    '.ed-field--check{grid-template-columns:1fr auto;align-items:center}',
    '.ed-placeholder{background:#e8f2ff!important}',
    '.ed-note{font-size:13px;opacity:.75;margin:8px 0 12px}',
    '.ed-drawer{position:fixed;top:0;right:0;bottom:var(--ed-bar,56px);z-index:2147483002;width:min(460px,100vw);display:flex;flex-direction:column;background:var(--ed-paper);color:var(--ed-ink);font:14px/1.4 system-ui,sans-serif;box-shadow:-6px 0 24px rgba(0,0,0,.25)}',
    '.ed-drawer__head{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid var(--ed-line)}',
    '.ed-drawer__head h2{font:600 16px system-ui,sans-serif;margin:0}',
    '.ed-drawer__body{overflow:auto;padding:12px 16px 40px}.ed-drawer h3{font:600 14px system-ui,sans-serif;margin:16px 0 8px}',
    '.ed-drawer .ed-select{width:100%;margin-bottom:4px}',
    '.ed-thumbs{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:8px}',
    '.ed-thumbs button{padding:0;border:1px solid var(--ed-line);border-radius:6px;overflow:hidden;cursor:pointer;aspect-ratio:1;background:#eee}',
    '.ed-thumbs img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ed-data details{border-left:2px solid var(--ed-line);padding-left:10px;margin:6px 0}',
    '.ed-data summary{cursor:pointer;font-weight:600;padding:4px 0}',
    '.ed-row{position:relative;padding-top:4px}.ed-row__tools{float:right;display:flex;gap:2px}.ed-row__tools .ed-btn{padding:1px 6px;font-size:12px}',
    '.ed-frame{position:fixed;z-index:2147482500;pointer-events:none;outline:2px solid var(--ed-gold);outline-offset:1px;box-sizing:border-box}.ed-frame[hidden]{display:none}',
    '.ed-size{position:absolute;width:14px;height:14px;border-radius:50%;background:#fff;border:2px solid var(--ed-gold);box-sizing:border-box;pointer-events:auto;touch-action:none}.ed-size::after{content:"";position:absolute;inset:-8px}',
    '.ed-size--e{right:-8px;top:calc(50% - 7px);cursor:ew-resize}.ed-size--s{bottom:-8px;left:calc(50% - 7px);cursor:ns-resize}.ed-size--se{right:-8px;bottom:-8px;cursor:nwse-resize}',
    '.ed-grip{cursor:grab;touch-action:none}.ed-dragging,.ed-dragging *{cursor:grabbing!important;user-select:none!important}.ed-lifted{opacity:.4!important}',
    '.ed-ghost{position:fixed;left:0;top:0;z-index:2147483600;pointer-events:none;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:6px 10px;border-radius:8px;background:var(--ed-ink);color:#fff;font:13px system-ui,sans-serif}',
    '.ed-drop{position:fixed;z-index:2147483500;pointer-events:none;background:var(--ed-gold);border-radius:3px}.ed-drop[hidden]{display:none}',
    'dialog.ed-shown{position:fixed!important;inset:16px 16px 84px!important;margin:auto!important;max-height:calc(100vh - 110px)!important;overflow:auto!important;z-index:2147482000!important;opacity:1!important;transform:none!important;box-shadow:0 0 0 100vmax rgba(20,15,10,.55)}',
    '.ed-lib{display:grid;grid-template-columns:1fr 1fr;gap:8px}.ed-lib .ed-choice{cursor:grab;touch-action:none;min-height:44px;align-items:center}',
    '.ed-design{width:min(320px,100vw)}.ed-crumbs{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 12px}.ed-crumbs button{font:12px system-ui,sans-serif;padding:3px 7px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink);cursor:pointer}.ed-crumbs [aria-current=true]{background:var(--ed-ink);color:#fff}',
    '.ed-agent[hidden]{display:none}.ed-agent-frame{flex:1;width:100%;min-height:0;border:0;display:none}.ed-agent-up .ed-agent-frame{display:block}.ed-agent-up .ed-agent-help{display:none}.ed-agent-cmd{display:block;margin:6px 0;padding:8px;border-radius:6px;background:#f2f2f2;color:var(--ed-ink);font:12px/1.5 ui-monospace,monospace;overflow-wrap:anywhere;user-select:all}:is(.ed-agent-view,.ed-version){position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff;z-index:2147482600}.ed-agent-next{visibility:hidden}.ed-board{position:relative}.ed-board :is(.ed-agent-view,.ed-version){position:absolute;inset:0 auto auto 0;z-index:1}',
    '.ed-group-d{border-top:1px solid var(--ed-line);padding:4px 0}.ed-group-d>summary{cursor:pointer;font-weight:600;padding:8px 0}',
    '.ed-slide{display:grid;grid-template-columns:84px 1fr 68px;gap:8px;align-items:center;margin:0 0 8px;font-size:13px}.ed-slide input{min-width:0;width:100%;box-sizing:border-box;accent-color:var(--ed-gold)}.ed-num{font:13px system-ui,sans-serif;padding:5px 6px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink)}',
    '.ed-seg{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 6px}.ed-seg button{flex:1;font:13px system-ui,sans-serif;padding:6px 8px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink);cursor:pointer}.ed-seg [aria-pressed=true]{background:var(--ed-ink);color:#fff}',
    '.ed-swatches{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.ed-swatches button[data-v],.ed-swatches input[type=color]{width:28px;height:28px;padding:0;border-radius:6px;border:1px solid var(--ed-line);cursor:pointer}.ed-swatches [aria-pressed=true]{outline:2px solid var(--ed-gold);outline-offset:2px}.ed-none{font:12px system-ui,sans-serif;padding:5px 8px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink);cursor:pointer}',
    '.ed-ov [hidden],.ed-item [hidden],.ed-item[hidden]{display:none!important}',
    ':is(.ed-shell,.ed-modal,.ed-drawer,.ed-menu,.ed-item) :focus-visible{outline:2px solid var(--ed-gold);outline-offset:1px}',
    '.ed-ai-run{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 8px}',
    '.ed-on [data-e-canvas]:empty{display:grid;place-items:center;min-height:55vh;margin:16px;border:2px dashed var(--ed-gold);border-radius:12px;cursor:pointer;background:rgba(190,222,255,.15)}',
    '.ed-on [data-e-canvas]:empty::before{content:"Empty canvas \\2014  click to add its first section";font:16px system-ui,sans-serif;color:#0a5fb8}',
    '@media (max-width:700px){.ed-classic body{padding-bottom:170px}.ed-status{order:9;flex-basis:100%}.ed-end{margin-left:0}.ed-drawer{top:auto;left:0;width:auto;height:52vh;border-radius:14px 14px 0 0;box-shadow:0 -6px 24px rgba(0,0,0,.25)}}',
    // shared by both layouts
    '.ed-vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}.ed-i{display:inline-flex;width:16px;height:16px;flex:none}.ed-i svg{display:block;width:16px;height:16px}.ed-words{display:inline-flex;gap:2px}.ed-words[hidden]{display:none!important}.ed-words .ed-btn:first-child{font-weight:700}.ed-words .ed-btn:nth-child(2){font-style:italic}',
    '.ed-btn--i{position:relative;display:inline-flex;align-items:center;justify-content:center;padding:6px}',
    '.ed-menu{position:fixed;z-index:2147483646;min-width:210px;max-height:calc(100vh - 8px);overflow:auto;padding:6px;border-radius:10px;background:#1e1e1e;color:#fff;font:13px/1.3 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.3)}.ed-menu button{display:flex;justify-content:space-between;gap:24px;width:100%;min-height:0;margin:0;padding:7px 10px;border:0;border-radius:6px;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}.ed-menu button:hover,.ed-menu button:focus-visible{background:var(--ed-gold);outline:0}.ed-menu small{opacity:.65}.ed-menu hr{border:0;border-top:1px solid #444;margin:6px 4px}',
    '.ed-looks{width:284px;padding:4px 4px 2px}.ed-looks p{margin:0 0 8px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ed-looks .ed-looks__n{font-weight:400;opacity:.75;white-space:normal}.ed-look{display:flex;align-items:center;gap:4px;margin:0 0 8px}.ed-look>span:not(.ed-step){flex:none;min-width:54px;opacity:.75}.ed-look>.ed-step~span:not(.ed-step){min-width:0;margin-left:4px}',
    '.ed-menu .ed-look button{justify-content:center;gap:0;width:auto;min-width:30px;height:30px;padding:0 7px;align-items:center}.ed-look select{flex:1;min-width:0;height:30px;padding:0 6px;border:1px solid #555;border-radius:6px;background:#2c2c2c;color:#fff;font:inherit}.ed-menu .ed-look [aria-pressed=true]:not([data-v]){background:#0b74de;color:#fff}.ed-step{display:inline-flex;border:1px solid #555;border-radius:6px;background:#2c2c2c}.ed-menu .ed-step button{min-width:24px;height:28px;padding:0}.ed-step input{width:34px;border:0;padding:0;background:none;color:#fff;font:inherit;text-align:center}',
    '.ed-look__b{font-weight:700!important}.ed-look__i{font-style:italic!important}.ed-look__u{text-decoration:underline!important}.ed-look__s{text-decoration:line-through!important}.ed-menu .ed-look .ed-al{flex-direction:column;gap:3px;align-items:flex-start}.ed-al i{display:block;width:14px;height:1.5px;background:currentColor}.ed-al i:nth-child(2){width:9px}.ed-menu .ed-look .ed-al--center{align-items:center}.ed-menu .ed-look .ed-al--right{align-items:flex-end}',
    '.ed-menu .ed-look--c [data-v],.ed-look--c input[type=color]{min-width:0;width:20px;height:20px;padding:0;border:1px solid #777;border-radius:50%;cursor:pointer}.ed-look--c input[type=color]{overflow:hidden;border-radius:5px;background:none}.ed-menu .ed-look--c [data-v][aria-pressed=true]{outline:2px solid #6db3ff;outline-offset:1px}.ed-menu .ed-look .ed-look__x{min-width:22px;height:22px;padding:0;font-size:16px}',
    '.ed-layers{font:12px/1.3 system-ui,sans-serif}.ed-layer{position:relative;display:flex;align-items:center;gap:6px;height:30px;padding:0 6px 0 calc(4px + var(--d)*14px);border-radius:6px;cursor:default;user-select:none;touch-action:pan-y;outline:0}.ed-layer:hover{background:#f2f2f2}.ed-layer:focus-visible{box-shadow:inset 0 0 0 2px var(--ed-gold)}.ed-layer[aria-selected=true]{background:#dcebff}.ed-layer>.ed-i{opacity:.6}.ed-layer__name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ed-layer small{opacity:.6;font-size:11px}.ed-layer input{flex:1;min-width:0;font:inherit;padding:3px 5px;border:1px solid var(--ed-gold);border-radius:4px}',
    '.ed-caret,.ed-eye{display:inline-flex;align-items:center;justify-content:center;flex:none;width:18px;height:24px;margin:0;padding:0;border:0;background:none;color:inherit;cursor:pointer}.ed-caret .ed-i{transition:transform .12s}[aria-expanded=true]>.ed-caret .ed-i{transform:rotate(90deg)}.ed-eye{width:24px;opacity:0}.ed-layer:hover .ed-eye,.ed-eye:focus-visible,.ed-eye[aria-pressed=true]{opacity:.8}@media (hover:none){.ed-eye{opacity:.6}}',
    '.ed-drop--in{background:rgba(13,127,242,.14);outline:2px solid var(--ed-gold);outline-offset:-2px}',
    '.ed-plus{position:fixed;z-index:2147482400;height:0;border-top:calc(2px*var(--ed-z)) solid var(--ed-gold);pointer-events:none}.ed-plus[hidden]{display:none}.ed-plus button{position:absolute;left:50%;top:0;transform:translate(-50%,-50%) scale(var(--ed-z));pointer-events:auto;margin:0;padding:6px 14px;border:0;border-radius:99px;background:var(--ed-gold);color:#fff;font:600 13px/1.2 system-ui,sans-serif;white-space:nowrap;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25)}',
    '.ed-on [data-e-box]:empty{min-height:96px;border-radius:8px;outline:1px dashed rgba(13,127,242,.6);outline-offset:-1px;display:grid!important;place-items:center;background:rgba(13,127,242,.05)}.ed-on [data-e-box]:empty::before{content:"Empty. Drop something here, or ask AI to fill it";padding:8px;font:calc(13px*var(--ed-z))/1.4 system-ui,sans-serif;color:#0b74de;text-align:center}',
    '.ed-arming,.ed-arming *{cursor:crosshair!important}.ed-dims{display:none}',
    '.ed-grid2{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:0 0 10px}.ed-numbox{display:flex;align-items:center;border:1px solid var(--ed-line);border-radius:6px;background:#fff;min-width:0}.ed-numbox span{flex:none;width:46px;padding:0 0 0 8px;font-size:12px;color:#666;cursor:ew-resize;user-select:none;touch-action:none}.ed-numbox .ed-num{flex:1;width:100%;min-width:0;border:0;background:none;text-align:right}.ed-numbox:focus-within{border-color:var(--ed-gold)}',
    '.ed-chips{display:flex;flex-wrap:wrap;gap:6px}.ed-chips button{margin:0;font:12px/1.2 system-ui,sans-serif;padding:6px 9px;border:1px solid var(--ed-line);border-radius:99px;background:#fff;color:var(--ed-ink);cursor:pointer}.ed-chips button:hover{border-color:var(--ed-gold)}',
    '.ed-askai{display:grid;gap:8px;margin:0 0 12px;padding:10px;border-radius:10px;background:#eef5ff}.ed-askai strong{display:flex;gap:6px;align-items:center;font-size:13px}.ed-askai textarea{font:13px/1.4 system-ui,sans-serif;width:100%;min-height:0;box-sizing:border-box;padding:7px 8px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink);resize:vertical}.ed-askai .ed-seg{margin:0}.ed-askai .ed-seg button{flex:1 0 auto;font-size:12px;padding:6px 7px}.ed-askai>.ed-btn{justify-self:start}.ed-askai .ed-ai-run{margin:0}.ed-askai p{margin:0}.ed-ask-end{display:flex;justify-content:space-between;align-items:center;gap:8px}.ed-ask-said{font-size:13px;overflow-wrap:anywhere}.ed-ask-err{color:#a3261b;font-size:13px}.ed-askai ol{margin:0;padding-left:18px;font-size:13px}.ed-askai li{margin:0 0 4px}.ed-textlink{justify-self:start;margin:0;padding:2px 0;border:0;background:none;color:#0a5fb8;font:12px/1.4 system-ui,sans-serif;text-align:left;text-decoration:underline;cursor:pointer}.ed-textlink[hidden]{display:none}',
    '.ed-away{display:none!important}.ed-try{outline:2px dashed var(--ed-gold)!important;outline-offset:3px}.ed-code{width:100%;box-sizing:border-box;padding:10px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink);font:12px/1.5 ui-monospace,monospace;resize:vertical}',
    '.ed-modal--wide{width:min(960px,calc(100vw - 32px))}.ed-picks{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px;max-height:62vh;overflow:auto;padding:2px}.ed-pick{display:grid;gap:8px;align-content:start;margin:0;padding:8px;border:1px solid var(--ed-line);border-radius:10px;background:#fff;color:var(--ed-ink);font:13px/1.3 system-ui,sans-serif;text-align:left;cursor:pointer}.ed-pick:hover,.ed-pick:focus-visible{border-color:var(--ed-gold);box-shadow:0 0 0 1px var(--ed-gold);outline:0}',
    '.ed-thumb{position:relative;display:block;height:120px;overflow:hidden;border-radius:6px;background:var(--ed-thumb,#f5f5f5);pointer-events:none}.ed-thumb--ai{display:grid;place-items:center;color:var(--ed-gold)}.ed-thumb__in{position:absolute;left:0;top:0;width:1200px;transform:scale(var(--s,.17));transform-origin:0 0;text-align:left}.ed-thumb__in [data-e-box]:empty,.ed-thumb__in div:empty:not([aria-hidden]){min-height:340px;border:6px dashed #9bbbe0;border-radius:24px}',
    // the workspace, in the window
    '.ed-shell-on{overflow:hidden!important}.ed-shell-on>body{padding:0!important;overflow:hidden!important}.ed-shell-on>body>:not([data-ed-ui]){display:none!important}',
    '.ed-shell{position:fixed;inset:0;z-index:2147482000;display:grid;grid-template:48px minmax(0,1fr)/248px minmax(0,1fr) 296px;background:#ececec;color:var(--ed-ink);font:13px/1.4 system-ui,sans-serif;letter-spacing:normal;text-align:left}.ed-top{grid-column:1/-1;background:#fff;border-bottom:1px solid var(--ed-line);z-index:2}',
    '.ed-publish{position:fixed;left:50%;bottom:calc(var(--ed-bar,0px) + 20px);transform:translateX(-50%);z-index:2147483003;box-sizing:border-box;width:min(380px,calc(100vw - 24px));padding:14px 16px;border-radius:12px;background:#fff;color:#1e1e1e;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.25),0 0 0 1px rgba(0,0,0,.08)}.ed-shell>.ed-publish{--ed-bar:0px}.ed-pub-head{display:flex;justify-content:space-between;align-items:center;gap:10px}.ed-pub-head strong{font-size:14px;min-width:0;overflow-wrap:anywhere}.ed-pub-left{flex:none;color:#666;font-variant-numeric:tabular-nums}.ed-publish progress{display:block;width:100%;height:6px;margin:10px 0;accent-color:#0b74de}.ed-publish progress[hidden]{display:none}.ed-publish ol{list-style:none;margin:8px 0 0;padding:0}.ed-publish li{display:flex;gap:8px;align-items:center;padding:3px 0;color:#777}.ed-publish li::before{content:"";flex:none;box-sizing:border-box;width:14px;height:14px;border:2px solid #ccc;border-radius:50%}.ed-publish li[data-s=done]{color:#1e1e1e}.ed-publish li[data-s=done]::before{content:"✓";border:0;background:#1a7f4b;color:#fff;font:700 10px/14px system-ui;text-align:center}.ed-publish li[data-s=running]{color:#1e1e1e;font-weight:600}.ed-publish li[data-s=running]::before{border-color:#0b74de #cfe3fa #cfe3fa;animation:ed-spin 1s linear infinite}.ed-publish li[data-s=failed]::before{content:"!";border:0;background:#c0392b;color:#fff;font:700 10px/14px system-ui;text-align:center}@keyframes ed-spin{to{transform:rotate(1turn)}}.ed-publish .ed-note{margin:8px 0 0;opacity:1;color:#555}.ed-publish .ed-ai-run{margin:10px 0 0}.ed-publish .ed-ai-run:empty{display:none}.ed-publish .ed-btn{color:#1e1e1e;background:#fff;border-color:#d5d5d5}.ed-publish .ed-btn--gold{background:var(--ed-gold);border-color:var(--ed-gold);color:#fff}@media (max-width:899px){.ed-shell>.ed-publish{bottom:66px}}@media (prefers-reduced-motion:reduce){.ed-publish li::before{animation:none!important}}',
    '.ed-ver-new{display:flex;gap:8px}.ed-ver-new input{flex:1;min-width:0;box-sizing:border-box;padding:7px 9px;border:1px solid #ccc;border-radius:6px;font:14px system-ui,sans-serif}.ed-ver{padding:10px 0;border-top:1px solid var(--ed-line)}.ed-ver>div{display:grid;gap:2px}.ed-ver strong{font-weight:600;overflow-wrap:anywhere}.ed-ver small,.ed-looking small{color:#666}.ed-ver .ed-ai-run{margin:8px 0 0}.ed-ver-names{display:flex;flex-wrap:wrap;gap:4px;margin:6px 0 0}.ed-ver-names span{padding:1px 8px;border-radius:9px;background:#dcebff;color:#0a5fb8;font-size:12px;font-weight:600}@media (min-width:900px){.ed-shell.ed-previewing:has(.ed-looking:not(:empty)){grid-template-columns:0 minmax(0,1fr) 420px}}.ed-looking{display:grid;gap:4px}.ed-looking:not(:empty){margin:0 0 14px;padding:12px;border-radius:8px;background:#eef5ff}.ed-looking ul{margin:4px 0;padding-left:18px}.ed-looking p{margin:4px 0 0}.ed-looking [aria-pressed=true]{background:#dcebff;border-color:#0b74de}',
    '.ed-side{background:#fff;min-height:0;display:flex;flex-direction:column}.ed-left{border-right:1px solid var(--ed-line)}.ed-right{border-left:1px solid var(--ed-line);width:auto!important}.ed-side__body,.ed-right .ed-drawer__body{flex:1;min-height:0;overflow:auto;padding:10px 12px 40px;overscroll-behavior:contain}.ed-left .ed-side__body{padding:8px}.ed-side h2{font:600 15px/1.3 system-ui,sans-serif;margin:4px 0 8px}.ed-side h3{font:600 12px/1.3 system-ui,sans-serif;margin:16px 0 8px}',
    '.ed-stage{grid-row:2;grid-column:2;overflow:auto;box-sizing:border-box;min-width:0}.ed-board{margin:0 auto;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.12),0 6px 24px rgba(0,0,0,.08);overflow:hidden;overflow:clip}.ed-board iframe{display:block;border:0;max-width:none;transform-origin:0 0;background:#fff}',
    '.ed-previewing,.ed-focus{grid-template-columns:0 minmax(0,1fr) 0}.ed-previewing .ed-side,.ed-focus .ed-side{visibility:hidden;overflow:hidden;border:0}.ed-previewing .ed-tools{visibility:hidden}.ed-wait .ed-side{pointer-events:none;opacity:.6}',
    '.ed-bar--top{position:static;height:100%;box-sizing:border-box;flex-wrap:nowrap;gap:10px;padding:0 10px;background:none;color:var(--ed-ink);font-size:13px;box-shadow:none}.ed-bar--top .ed-btn{border-color:transparent;background:none;min-height:32px;margin:0}.ed-bar--top .ed-btn:hover:not(:disabled){background:#f0f0f0}.ed-bar--top [aria-pressed=true]{background:#dcebff!important;color:#0a5fb8}.ed-bar--top .ed-btn--gold{background:var(--ed-gold)}.ed-bar--top .ed-btn--gold:hover:not(:disabled){background:#0962bd}.ed-bar--top .ed-status{flex:0 1 auto;font-size:12px;opacity:.7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ed-bar--top .ed-select{border:1px solid transparent;background:none;height:32px;flex:none}.ed-bar--top .ed-group{gap:2px;flex:none}.ed-bar--top .ed-start{flex:1 1 0;min-width:0}.ed-bar--top .ed-end{flex:1 1 0;justify-content:flex-end;margin:0;gap:4px}.ed-pagename{max-width:160px;overflow:hidden;text-overflow:ellipsis}.ed-tools .ed-btn{min-width:34px}',
    '.ed-tabs{display:flex;gap:2px;padding:8px 8px 0}.ed-tabs button{margin:0;flex:1;padding:6px;border:0;border-radius:6px;background:none;color:#666;font:600 12px/1.3 system-ui,sans-serif;cursor:pointer}.ed-tabs button:hover{background:#f2f2f2}.ed-tabs [aria-selected=true]{background:#ededed;color:var(--ed-ink)}',
    '.ed-draftrow{display:flex;gap:4px;align-items:center}.ed-draftrow .ed-btn{padding:3px 8px;font-size:12px}',
    '.ed-pagerow{display:flex;align-items:center;gap:8px;width:100%;margin:0;padding:7px 8px;border:0;border-radius:6px;background:none;color:inherit;font:13px/1.3 system-ui,sans-serif;text-align:left;cursor:pointer}.ed-pagerow:hover{background:#f2f2f2}.ed-pagerow[aria-current=true]{background:#dcebff;font-weight:600}.ed-pagerow span:not(.ed-i){flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}.ed-pagerow small{color:#0a5fb8}.ed-wide{width:100%}.ed-side .ed-btn{color:var(--ed-ink);border-color:var(--ed-line);background:#fff}.ed-side .ed-btn:hover{border-color:var(--ed-gold)}.ed-side .ed-btn--gold{background:var(--ed-gold);border-color:var(--ed-gold)}',
    '.ed-right .ed-slide{grid-template-columns:78px minmax(0,1fr) 58px;font-size:12px}.ed-right .ed-field>span{font-size:12px;font-weight:500;color:#555}.ed-right .ed-select{width:100%;border:1px solid var(--ed-line);height:32px}.ed-right .ed-seg button{font-size:12px;padding:6px 4px;margin:0}.ed-right summary{font-size:13px}.ed-left .ed-lib{gap:6px}.ed-left .ed-choice{padding:8px;font-size:12px;margin:0;min-height:36px}.ed-left .ed-choice .ed-thumb{--s:.079;height:52px}',
    '.ed-shell>.ed-drawer{top:49px;bottom:0;width:min(420px,60vw)}@media (min-width:900px){.ed-shell:has(>.ed-agent:not([hidden])){grid-template-columns:248px minmax(0,1fr) 420px}.ed-shell.ed-previewing:has(>.ed-agent:not([hidden])){grid-template-columns:0 minmax(0,1fr) 420px}}.ed-shell .ed-design{width:auto}.ed-nav,.ed-sheet-x{display:none}.ed-bar--top .ed-pagename{flex:none;max-width:150px}',
    // narrow windows: the panels are sheets, opened from the tab bar
    // tablet: the open panel stands beside the page, which shrinks to fit; phone: it covers the lower half
    '@media (max-width:899px){.ed-shell,.ed-shell.ed-focus{grid-template:48px 34px minmax(0,1fr) 54px/minmax(0,1fr)}.ed-stage{grid-area:2/1/4/2}.ed-side{display:none}.ed-bar--top :is(.ed-tools,.ed-ai-btn,.ed-select){display:none}.ed-nav{grid-area:4/1/5/-1;display:flex;background:#fff;border-top:1px solid var(--ed-line);z-index:3}.ed-nav button{flex:1;display:grid;place-items:center;align-content:center;gap:2px;margin:0;padding:4px;border:0;background:none;color:#555;font:11px/1.2 system-ui,sans-serif;cursor:pointer}.ed-nav [aria-pressed=true]{color:#0a5fb8;font-weight:600;background:#eef5ff}.ed-sheet-x{border:0;margin:0;padding:0 14px;background:#fff;color:#0a5fb8;font:600 12px/1.2 system-ui,sans-serif;text-align:right;cursor:pointer}[data-sheet=left]>.ed-left,[data-sheet=right]>.ed-right,.ed-shell:is([data-sheet=left],[data-sheet=right])>.ed-sheet-x{display:flex;justify-content:flex-end;align-items:center}[data-sheet=left]>.ed-left,[data-sheet=right]>.ed-right{align-items:stretch;justify-content:flex-start}.ed-previewing>:is(.ed-nav,.ed-sheet-x,.ed-side){display:none!important}.ed-shell.ed-previewing{grid-template:48px 0 minmax(0,1fr) 0/minmax(0,1fr)}.ed-shell>.ed-drawer{width:min(420px,100vw);z-index:4;height:auto;left:auto;border-radius:0}:is(.ed-lib .ed-choice,.ed-layer){touch-action:pan-y}}',
    '@media (min-width:600px) and (max-width:899px){.ed-shell[data-sheet=left]:not(.ed-previewing){grid-template-columns:300px minmax(0,1fr)}.ed-shell[data-sheet=left]:not(.ed-previewing)>.ed-stage{grid-column:2}.ed-shell[data-sheet=right]:not(.ed-previewing){grid-template-columns:minmax(0,1fr) 300px}.ed-shell>.ed-bar--top{grid-column:1/-1}[data-sheet=left]>.ed-left{grid-area:3/1}[data-sheet=left]>.ed-sheet-x{grid-area:2/1}[data-sheet=right]>.ed-right{grid-area:3/2}[data-sheet=right]>.ed-sheet-x{grid-area:2/2}.ed-bar--top .ed-status{max-width:34vw}}',
    '@media (max-width:599px){.ed-shell,.ed-shell.ed-focus{grid-template:70px minmax(0,1fr) auto auto 54px/minmax(0,1fr)}.ed-stage{grid-area:2/1}.ed-nav{grid-area:5/1}.ed-devices{display:none!important}.ed-bar--top{height:48px;position:relative;gap:4px;padding:0 6px}.ed-bar--top .ed-status{position:absolute;left:14px;right:14px;top:47px}.ed-bar--top .ed-end>.ed-btn:not(.ed-btn--i,.ed-btn--gold){padding:6px}.ed-end>[title^="Ask Claude"]{display:none}.ed-bar--top .ed-pagename{max-width:96px}[data-sheet=left]>.ed-left,[data-sheet=right]>.ed-right{grid-area:4/1;height:42vh;border:0}.ed-sheet-x{grid-area:3/1;height:34px;border-top:1px solid var(--ed-line);box-shadow:0 -4px 14px rgba(0,0,0,.08);z-index:1}.ed-shell.ed-previewing{grid-template:70px minmax(0,1fr) 0 0 0/minmax(0,1fr)}.ed-shell>.ed-drawer{top:71px;left:0;width:auto}.ed-side input:not([type=range],[type=color],[type=checkbox]),.ed-side textarea,.ed-side select{font-size:16px!important}}',
    // the workspace, inside the page's frame
    '.ed-canvas.ed-on [contenteditable]{outline:0}.ed-canvas.ed-on [contenteditable]:focus{outline:0;background:none}.ed-canvas.ed-on img[data-e]:hover{outline:0}.ed-canvas.ed-on .ed-current,.ed-canvas.ed-on .ed-current[style*=contents]>*{box-shadow:none}.ed-canvas.ed-on [data-e].ed-hover{outline:calc(1.5px*var(--ed-z)) solid var(--ed-gold)!important;outline-offset:0!important}',
    '.ed-canvas .ed-item{transform:scale(var(--ed-z));transform-origin:0 0;max-width:none;width:max-content}.ed-canvas .ed-item .ed-btn{border-color:transparent;background:none;min-height:28px;margin:0}.ed-canvas .ed-item .ed-btn:hover{background:rgba(255,255,255,.18)}',
    '.ed-canvas .ed-frame{outline-width:calc(1.5px*var(--ed-z));outline-offset:0}.ed-canvas .ed-size{transform:scale(calc(var(--ed-z)*.8));border-radius:3px}.ed-canvas .ed-dims{display:block;position:absolute;left:50%;top:100%;transform:translate(-50%,calc(6px*var(--ed-z))) scale(var(--ed-z));transform-origin:50% 0;padding:1px 6px;border-radius:4px;background:var(--ed-gold);color:#fff;font:600 11px/1.5 system-ui,sans-serif;white-space:nowrap}.ed-canvas .ed-ghost{transform-origin:0 0}',
    '.ed-canvas.ed-on [data-e-canvas]:empty::before{content:"This page is empty. Click to add its first section";font-size:calc(16px*var(--ed-z))}'
  ].join('\n');
  document.head.append(h('style', { 'data-ed-ui': '', textContent: css }));

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
