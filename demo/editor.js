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
  var CFG_PAGES = [], NEW_PAGES = false;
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
  var SIZES = [['Default', ''], ['Small', '0.85em'], ['Large', '1.25em'], ['Larger', '1.6em'], ['Huge', '2.2em']];
  // The Guide, per page: { 'index.html': [[tip, selector for “Show me”], …] }. Opens by itself the first
  // time each page is edited.
  var GUIDE = HOOKS.guide || {};
  var PAGE = pageFile(location.pathname);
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
  function kindOf(k) { var m = COMP_KEY.exec(k); return m ? m[2] : k.replace(/^g/, '').charAt(0); }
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
    try { var d = JSON.parse(localStorage.getItem(DRAFT_KEY)); if (d && d.pages) { d.redo = d.redo || []; d.hist = d.hist || []; d.comps = d.comps || []; return d; } } catch (e) { /* none or unreadable */ }
    return { seq: 0, pages: {}, global: [], comps: [], data: {}, redo: [], hist: [] };
  }
  function writeDraft() {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); }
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
  function opsFor(page) { return (draft.pages[page] || []).concat(draft.global, draft.comps).sort(function (a, b) { return a.seq - b.seq; }); }
  function touchedComps() {
    var seen = {};
    draft.comps.forEach(function (op) { seen[compOf(op.k)] = true; });
    return Object.keys(seen);
  }
  function pending() {
    var n = draft.global.length + draft.comps.length;
    Object.keys(draft.pages).forEach(function (p) { n += draft.pages[p].length; });
    Object.keys(draft.data).forEach(function (p) { n += draft.data[p].n || 0; });
    return n;
  }
  function editedPages() {
    return Object.keys(draft.pages).filter(function (p) { return draft.pages[p].length; });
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
    if (i >= 0) list.splice(i, 1);                     // text edits: only the latest version of a block is kept
    list.push(op);
    draft.redo = [];
    writeDraft();
    refreshBar();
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

  /* ------------------------------------------------------------------ bar */
  var bar, status, saveBtn, editBtn, undoBtn, redoBtn;
  function tool(label, title, fn, keepFocus) {
    return h('button', { type: 'button', className: 'ed-btn', title: title, textContent: label, on: {
      mousedown: function (e) { if (keepFocus) e.preventDefault(); }, // keep the text selection for B / I / Link / Style
      click: fn
    } });
  }
  function buildBar() {
    agentBtn = IN_FRAME ? null : tool('Agent', 'Ask Claude Code to change the site: pages, layout, code, translations', openAgent);
    if (agentBtn) agentBtn.hidden = true;                // shown once the server says this is the owner
    status = h('span', { className: 'ed-status', role: 'status' });
    saveBtn = tool('Save', 'Save all pending edits (every page) and publish', save);
    saveBtn.classList.add('ed-btn--gold');
    editBtn = tool('Preview', 'Use the site normally. Your unsaved edits stay.', function () { setEditing(!editing); });
    undoBtn = tool('Undo', 'Undo the last change on this page (Ctrl/⌘+Z outside text)', undo);
    redoBtn = tool('Redo', 'Redo what Undo took back (Ctrl/⌘+Shift+Z)', redo);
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
        tool('Layers', 'Every block on the page, including pop-ups and menus', openLayers),
        IN_FRAME ? null : tool('Phone', 'Edit the page as a phone shows it', function () { openDevice(390, 'Phone'); }),
        IN_FRAME ? null : tool('Tablet', 'Edit the page as a tablet shows it', function () { openDevice(820, 'Tablet'); })
      ]),
      h('span', { className: 'ed-group' }, [
        tool('Page', 'Page title, description and all images on this page', openPagePanel),
        Object.keys(DATA_FILES).length ? tool('Site data', 'Lists and settings the site renders from its data file', openDataPanel) : null,
        tool('Guide', 'What you can change on this page, and how', openGuide),
        tool('AI', 'Write, rewrite, redesign or build with AI: pick any spot on the page', function () { openAi(); }),
        agentBtn,
        NEW_PAGES && !IN_FRAME ? tool('New page', 'Start a new, empty page and build it with AI', newPage) : null
      ]),
      status,
      h('span', { className: 'ed-group ed-end' }, [
        undoBtn,
        redoBtn,
        editBtn,
        tool('Discard', 'Throw away all unsaved edits', discard),
        saveBtn,
        tool('Sign out', 'Sign out of the editor', signOut)
      ])
    ]);
    if (IN_FRAME) bar.classList.add('ed-bar--slim');
    document.body.append(bar);
    // Panels stop where the bar begins, however many rows it wraps to.
    new ResizeObserver(function () { document.documentElement.style.setProperty('--ed-bar', bar.offsetHeight + 'px'); }).observe(bar);
    refreshBar();
  }
  function refreshBar(msg) {
    var n = pending(), pages = editedPages().filter(function (p) { return p !== PAGE; });
    if (msg != null) status.textContent = msg;
    else if (n) status.textContent = n + ' unsaved edit' + (n > 1 ? 's' : '') + (pages.length ? ' (also on ' + pages.join(', ').replace(/\.html/g, '') + ')' : '') +
      (editing ? '' : ' · Preview');
    else status.textContent = editing ? (TEXT_ONLY ? 'Translated page: click any text to edit it. Layout follows the original page' : 'Click any text to edit it, or select a block to move and style it') : 'Preview: the site works as normal';
    saveBtn.disabled = busy || !n;
    saveBtn.textContent = n ? 'Save (' + n + ')' : 'Save';
    undoBtn.disabled = busy || !(opsFor(PAGE).length || draft.hist.length);
    redoBtn.disabled = busy || !draft.redo.length;
    editBtn.textContent = editing ? 'Preview' : 'Edit';
  }
  function lock(msg) {
    setEditing(false);
    if (aiPanel) { aiPanel.remove(); aiPanel = null; }
    $$('.ed-btn, .ed-select', bar).forEach(function (b) { if (!/Sign out|Reload/.test(b.textContent)) b.disabled = true; });
    status.textContent = msg;
  }
  function go(url) { syncUnits(); location.href = url; }

  /* ------------------------------------------------------------- editing */
  function setEditing(on) {
    syncUnits();
    editing = on && !!src;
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
    if (!editing && itemBar) { itemBar.hidden = true; pinned = held = current = null; conceal(); drawFrame(); if (panel) { panel.remove(); panel = null; } }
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
      $$('font, span:not([class]):not([id]):not([data-e]):not([lang]):not([data-s])', t).forEach(function (n) { n.replaceWith.apply(n, n.childNodes); });
      $$('.new-tab', t).forEach(function (n) { n.remove(); });
      commit({ t: 'text', id: 'text:' + k, k: k, html: t.innerHTML }, true);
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
  function onKey(e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); return save(); }
    if (e.key === 'Escape' && picking) { stopPicking(); return; }
    var inText = e.target.closest && e.target.closest('[contenteditable], input, textarea');
    if ((e.metaKey || e.ctrlKey) && !inText && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); return redo(); }
    if ((e.metaKey || e.ctrlKey) && !inText && e.key.toLowerCase() === 'z') { e.preventDefault(); return undo(); }
    if (!inText && e.target.closest && onCanvasKey(e)) { e.preventDefault(); return; }
    if (e.key === 'Escape' && editing && inText && inText.hasAttribute('data-e')) { inText.blur(); return; }   // stop typing; Esc again selects the block around
    if (!editing || !e.target.closest || !e.target.closest('[contenteditable]')) return;
    if (e.key === 'Enter' && !e.shiftKey) {             // new blocks come from the item menu
      e.preventDefault();
      refreshBar('Tip: Shift+Enter for a line break. To add a paragraph, hover a block and use + (add after).');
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
    if (picking) {                                      // the AI panel's "Pick on page"
      e.preventDefault(); e.stopPropagation();
      var f = picking, el = e.target.closest('[data-e]');
      stopPicking();
      return f(el);
    }
    var hit = e.target.closest('[data-e]'), again = !!hit && pinned === hit;
    var box = e.target.closest('dialog'), x = e.target.closest('button, a');
    if (shown.length && (!box || (x && (x.hasAttribute('data-close') || /^close\b/i.test(x.getAttribute('aria-label') || '')))) && !shown.some(function (n) { return n !== box && n.contains(e.target); })) {
      e.preventDefault(); e.stopPropagation(); syncUnits(); conceal(); unselect(); return refreshBar();   // a click beside a pop-up closes it, as on the site
    }
    if (hit && srcEl(keyOf(hit))) select(hit, true); else unselect();
    if (!e.target.closest('dialog') && opensWhat(e.target) && !e.target.closest('.ed-shown')) refreshBar('This opens something. Use “Open” in its menu to edit what’s inside.');
    var cv = e.target.closest('[data-e-canvas]');
    if (cv === e.target && !cv.children.length) { e.preventDefault(); return openAi(cv, 'in'); }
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
  function onPointerDown(e) {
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
    var f = { color: colour(st.color), background: colour(st.backgroundColor), size: pick(SIZES, st.fontSize || ''), font: pick(FONTS, st.fontFamily || '') };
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
        $('dialog.ed-modal[open]').close();              // an open modal makes the page inert, and commands need the text block
        var s = getSelection();
        c.unit.focus();
        s.removeAllRanges(); s.addRange(range);
        document.execCommand('styleWithCSS', false, false);
        document.execCommand('fontName', false, 'ed-mark');   // marks every selected piece, across tags
        $$('font[face="ed-mark"], span[style*="ed-mark"]', c.unit).forEach(function (n) {
          var sp = h('span', { 'data-s': '' });
          sp.style.cssText = cssText(css);
          sp.append.apply(sp, n.childNodes);
          n.replaceWith(sp);
        });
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
  var itemBar, current, linkBtns, openBtn, imgBtn, held = null;
  function buildItemBar() {
    linkBtns = [
      tool('🔗', 'Edit this link (address, text, new tab)', function () { openLink(anchors(current)[0]); }),
      tool('↗', 'Open this link (your edits are kept)', function () { go(anchors(current)[0].href); })
    ];
    openBtn = tool('Open', 'Show what this button opens, to edit it', function () { var t = opensWhat(current); if (t) { if (shown.indexOf(t) >= 0) conceal(t); else { reveal(t); refreshBar('Opened. Edit it here; “Open” again closes it.'); } } });
    var grip = h('button', { type: 'button', className: 'ed-btn ed-grip', title: 'Drag to move this block', textContent: '⠿', 'aria-label': 'Drag to move', on: { pointerdown: function (e) { var el = current; startDrag(e, { el: el, click: function () { select(el, true); } }); } } });
    itemBar = h('div', { className: 'ed-item', 'data-ed-ui': '', hidden: true }, TEXT_ONLY ? [openBtn, tool('Design', 'Labels and hints of this block', function () { select(current, true); openDesign(); })] : [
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
      tool('AI', 'Rewrite this block with AI, redesign it, build inside it, or add after it', function () { openAi(current); }),
      tool('✕', 'Remove this (Undo, or + → paste, brings it back)', function () { del(current); })
    ]);
    document.body.append(itemBar);
    document.addEventListener('pointerover', function (e) {
      if (!editing || dragging || e.target.closest('[data-ed-ui]')) return;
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
    var low = innerHeight - (bar ? bar.offsetHeight : 0) - itemBar.offsetHeight - 4;
    itemBar.style.top = Math.max(4, Math.min(r.top - itemBar.offsetHeight + 2, low)) + 'px';
    itemBar.style.left = Math.max(4, Math.min(r.right, innerWidth - 8) - itemBar.offsetWidth) + 'px';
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
    var last = siblings(it).length < 2;
    if (!confirm(last ? 'Remove this? It is the only one here; Undo brings it back.' : 'Remove this? (Undo, or + → paste, brings it back.)')) return;
    syncUnits();
    clip(it, 'Removed');
    commit({ t: 'del', k: keyOf(it) });
    unselect();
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
  function modal(title, body, onOk) {
    var d = h('dialog', { className: 'ed-modal', 'data-ed-ui': '' }, [
      h('h2', { textContent: title }),
      h('div', { className: 'ed-modal__body' }, body),
      h('p', { className: 'ed-modal__actions' }, [
        h('button', { type: 'button', className: 'ed-btn', textContent: onOk ? 'Cancel' : 'Close', on: { click: function () { d.close(); } } }),
        onOk && h('button', { type: 'button', className: 'ed-btn ed-btn--gold', textContent: 'Apply', on: { click: async function () {
          this.disabled = true;
          try { await onOk(); d.close(); } catch (e) { alert(e.message); this.disabled = false; }
        } } })
      ])
    ]);
    d.addEventListener('close', function () { d.remove(); });
    document.body.append(d);
    d.showModal();
    return d;
  }
  function drawer(title, body) {
    $$('.ed-drawer').forEach(function (n) { n.remove(); }); panel = null;
    var d = h('aside', { className: 'ed-drawer', 'data-ed-ui': '' }, [
      h('div', { className: 'ed-drawer__head' }, [h('h2', { textContent: title }),
        h('button', { type: 'button', className: 'ed-btn', textContent: 'Close', on: { click: function () { d.remove(); if (panel === d) panel = null; } } })]),
      h('div', { className: 'ed-drawer__body' }, body)
    ]);
    document.body.append(d);
    return d;
  }
  function openGuide() {
    var tips = GUIDE[PAGE] || [];
    drawer('Guide · ' + PAGE.replace('.html', ''), [
      h('h3', { textContent: 'On this page' }),
      tips.length ? h('ul', { className: 'ed-guide' }, tips.map(function (t) {
        var target = t[1] && $(t[1]);
        return h('li', {}, [h('span', { textContent: t[0] }), target && tool('Show me', 'Scroll to it', function () { showMe(target); })]);
      })) : h('p', { className: 'ed-note', textContent: 'Nothing special here: see below.' }),
      h('h3', { textContent: 'Everywhere' }),
      h('ul', { className: 'ed-guide' }, [
        'Click any text on the page and type. Shift+Enter makes a line break.',
        'Click a block to select it. Drag ⠿ to move it, drag its edges to resize it, and open Design for spacing, colours, columns and more. Esc selects the block around it; Delete removes it; Ctrl/⌘+D duplicates it.',
        '“+ Add” has ready-made blocks: click one, or drag it to where it should go. “Layers” lists everything on the page, including pop-ups and menus.',
        '“Phone” and “Tablet” show the page at that size, and you can edit it there. Styles set in the phone view apply to phones only.',
        'Select words, then B / I / Link / Style in the bar. Style sets colour, size and font. Pasted text arrives plain.',
        'Whole sections have a menu too (hover the space around the text): copy a section, move it, remove it, or paste it on another page.',
        'YouTube videos have a “Change video” button: paste a new link. To add one, ⧉ duplicates the block around a video, then change its link.',
        'Audio players have a “Change audio” button: upload, replace or remove the file.',
        'Hover a card, list entry or section for its menu; click into text for that block’s menu, and ⤴ for the block around it. + adds after it (a new paragraph, heading or button, a copy, or anything you copied or removed), ⧉ duplicates, Copy copies it to paste elsewhere (other pages too), ↑ ↓ move, 🔗 edits its link, ↗ follows the link, 🎨 styles it, ✕ removes it.',
        'Undo / Redo step back and forward through your unsaved edits. Removed something? Undo, or + → paste it back.',
        'Click a drop-down list (e.g. on Contact) to change its choices.',
        'Click a picture to replace it or change its description. “Page” lists every image, including ones you can’t click.',
        'The header, menu and footer are shared: editing them here changes every page.',
        'Lists the site draws from its data file are edited under “Site data”. Buttons on the page take you straight there, and their items have handles to move, edit or remove them.',
        'Edits are kept in this browser until you Save, even in Preview, on other pages, or after a reload. The counter shows how many are waiting. Save publishes all of them; every save is kept in the history.',
        'Use Preview to click around the site normally, then Edit to continue.'
      ].map(function (t) { return h('li', { textContent: t }); })),
      h('p', { className: 'ed-note', textContent: 'This guide opens by itself the first time you edit each page. The Guide button brings it back.' })
    ]);
  }
  function showMe(el) {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('ed-flash'); void el.offsetWidth; el.classList.add('ed-flash');
    setTimeout(function () { el.classList.remove('ed-flash'); }, 2600);
  }
  function guideOnce() {
    try {
      if (localStorage.getItem('ed-guide:' + PAGE)) return;
      localStorage.setItem('ed-guide:' + PAGE, '1');
    } catch (e) { return; }
    openGuide();
  }

  function openPagePanel() {
    if (!src) return;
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
    drawer('This page · ' + PAGE, [
      title && field('Page title (browser tab and Google)', title.textContent, null, ['title']),
      desc && field('Description (Google results)', desc.getAttribute('content'), 'About 150 characters.', ['meta[name=description]']),
      ogt && field('Title when shared (WhatsApp, Facebook…)', ogt.getAttribute('content'), null, ['meta[property="og:title"]', 'meta[name="twitter:title"]']),
      ogd && field('Description when shared', ogd.getAttribute('content'), null, ['meta[property="og:description"]', 'meta[name="twitter:description"]']),
      h('h3', { textContent: 'Images on this page (' + imgs.length + ')' }),
      h('div', { className: 'ed-thumbs' }, imgs.map(function (i) {
        return h('button', { type: 'button', title: srcEl(keyOf(i)).getAttribute('alt') || '(decorative)', on: { click: function () { openImage(i); } } },
          [h('img', { src: i.currentSrc || i.src, alt: '' })]);
      }))
    ]);
  }

  /* ------------------------------------------------------------ site data */
  async function loadData(path) {
    if (data[path]) return data[path];
    var f = await api('file?path=' + encodeURIComponent(path));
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

  async function save() {
    syncUnits();
    if (busy || !pending()) return;
    busy = true;
    refreshBar('Saving…');
    try {
      var files = [], names = [];
      var shared = touchedComps(), docs = [];
      var pages = draft.global.length || shared.length ? PAGES.slice() : editedPages();
      for (var i = 0; i < pages.length; i++) {
        var p = pages[i], d, sha, before;
        if (p === PAGE) { d = src; sha = srcSha; before = null; }
        else {
          refreshBar('Saving… ' + p);
          var f = await api('file?path=' + p).catch(function (e) { if (e.status === 404 && CFG_PAGES.indexOf(p) < 0) return null; throw e; });
          if (!f) continue;                             // a page made here that is gone from the repo
          d = parseHtml(f.content); sha = f.sha; before = f.content;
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
        if (out !== x.before) { files.push({ path: x.p, sha: x.sha, content: out }); names.push(x.p); }
      });
      Object.keys(draft.data).forEach(function (p) {
        var k = draft.data[p];
        if (!k.n) return;
        files.push({ path: p, sha: k.sha, content: k.prefix + JSON.stringify(k.obj, null, 2) + ';\n' });
        names.push(DATA_FILES[p] || p);
      });
      var html = files.map(function (f) { return f.content; }).join('\n');
      Object.keys(ups).forEach(function (p) {
        if (html.indexOf(p) >= 0) files.push({ path: p, base64: ups[p].b64 });  // only images still used somewhere
      });
      if (!files.length) { clearDraft(); busy = false; return refreshBar(); }
      await api('save', { files: files, message: 'Edit ' + names.join(', ') });
      clearDraft();
      var watch = files.filter(function (f) { return f.content; })[0];
      waitForPublish(watch.path, watch.content, 'Saved. Publishing… this page refreshes by itself when it’s live (about a minute).');
    } catch (e) {
      busy = false;
      refreshBar('Not saved: ' + e.message);
      alert('Not saved. Your edits are still here.\n\n' + e.message);
    }
  }
  function clearDraft() {
    draft = { seq: 0, pages: {}, global: [], comps: [], data: {}, redo: [], hist: [] };
    ups = {};
    idb('readwrite', function (st) { st.clear(); }).catch(function () {});
    try {
      localStorage.removeItem(DRAFT_KEY);
      Object.keys(localStorage).forEach(function (k) { if (k.indexOf('ed-up:') === 0) localStorage.removeItem(k); }); // older drafts
    } catch (e) { /* storage off */ }
  }

  // After a save (or when the server is ahead of the live site), wait until the live file matches, then reload.
  function waitForPublish(path, expected, msg, then) {
    lock(msg);
    bar.append(tool('Reload', 'Reload now', function () { location.reload(); }));
    var started = Date.now();
    (function poll() {
      fetchServed(path).then(function (live) {
        if (sameFile(live, expected)) return then ? (location.href = then) : location.reload();
        if (Date.now() - started > 4 * 60e3) status.textContent = 'Still publishing after 4 minutes. Check that your deploy succeeded, then Reload.';
        setTimeout(poll, 5000);
      }, function () { setTimeout(poll, 5000); });
    })();
  }

  function undo() {
    syncUnits();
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
    if (!pending()) return (keepPlace(), location.reload());
    if (!confirm('Throw away all ' + pending() + ' unsaved edits, on every page?')) return;
    clearDraft();
    (keepPlace(), location.reload());
  }
  async function signOut() {
    syncUnits();
    await api('logout', {}).catch(function () {});
    location.reload();                                  // unsaved edits stay in this browser for next time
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
    TEXT_ONLY = (cfg.textPages || []).indexOf(PAGE) >= 0;
    AI_SERVER = cfg.ai || null;
    GLOBAL_BLOCKS = cfg.globalBlocks || [];
    UPLOAD_DIR = cfg.uploadDir || 'uploads';
    if (cfg.forceVisible) {                         // elements the site reveals on scroll must stay visible while editing
      document.head.append(h('style', { textContent:
        '.ed-on ' + cfg.forceVisible + '{opacity:1!important;filter:none!important;clip-path:none!important;transform:none!important}' }));
    }
    buildBar();
    buildItemBar();
    buildCanvas();
    document.addEventListener('input', onInput, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('paste', onPaste, true);
    addEventListener('click', onClick, true);
    addEventListener('mousedown', onPointerDown, true);
    // A press selects the block, which draws handles under the pointer: they must not catch the click.
    addEventListener('pointerdown', function (e) { if (!e.target.closest('[data-ed-ui]')) document.documentElement.classList.add('ed-press'); }, true);
    ['pointerup', 'pointercancel'].forEach(function (t) { addEventListener(t, function () { setTimeout(function () { document.documentElement.classList.remove('ed-press'); }, 0); }, true); });
    addEventListener('submit', function (e) { if (editing) e.preventDefault(); }, true);
    addEventListener('pagehide', syncUnits);

    if (agentBtn) api('me').then(function (me) { if (me.agent) { agentBtn.hidden = false; if (agentJob().run) agentPoll(); } }, function () {});
    refreshBar('Loading…');
    var f;
    try {
      f = await api('file?path=' + encodeURIComponent(PAGE));
    } catch (e) {
      if (e.status === 401) {
        document.cookie = 'ed=; Path=/; Max-Age=0; Secure; SameSite=Strict';
        lock('Signed out.' + (pending() ? ' Your ' + pending() + ' unsaved edits are kept for when you sign in.' : ''));
        bar.append(h('a', { className: 'ed-btn ed-btn--gold', href: '/admin?next=' + encodeURIComponent(location.pathname), textContent: 'Sign in' }));
        return;
      }
      return lock(e.status === 400 || e.status === 404 ? 'This page can’t be edited. ' + e.message : 'Editor unavailable: ' + e.message);
    }
    var live = await fetchServed(PAGE);
    if (!sameFile(live, f.content)) return waitForPublish(PAGE, f.content, 'A newer version of this page is still publishing. It will refresh by itself when live.');
    await loadUploads();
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
    backToPlace();
    if (!IN_FRAME) guideOnce();
  }

  /* --------------------------------------------------------------- agent */
  // The owner's coding agent (src/agent.js): it edits the repository in a GitHub job, on a draft
  // branch. Nothing here touches the page: the result is a preview link, then Publish or Discard.
  var AGENT_KEY = 'ed-agent', agentBtn = null, agentTimer = 0, agentView = null;
  function agentJob() { try { return JSON.parse(localStorage.getItem(AGENT_KEY)) || {}; } catch (e) { return {}; } }
  function agentKeep(j) { if (j) localStorage.setItem(AGENT_KEY, JSON.stringify(j)); else localStorage.removeItem(AGENT_KEY); }
  function agentBadge(t) { agentBtn.textContent = 'Agent' + (t ? ' · ' + t : ''); }

  async function agentPoll() {                          // keeps going with the panel closed, and after a reload
    clearTimeout(agentTimer);
    var j = agentJob(), r;
    if (!j.id) return;
    try { r = await api('agent?id=' + j.id + (j.run ? '&run=' + j.run : '')); } catch (e) {
      if (e.status === 404) { agentKeep(null); agentBadge(''); r = { state: 'gone', error: e.message }; }
      else r = { state: 'retry', error: e.message };
    }
    if (agentJob().run !== j.run) return;                // replaced meanwhile
    var going = /queued|working|retry/.test(r.state);
    if (r.state === 'queued' && Date.now() - j.at > 3 * 60e3) r.slow = true;
    agentBadge(going ? 'working' : r.state === 'ready' ? 'ready' : r.state === 'failed' ? 'stopped' : '');
    if (agentView && agentView.isConnected) agentShow(r);
    if (going) agentTimer = setTimeout(agentPoll, 5000);
  }
  async function openAgent() {
    var body = h('div', { className: 'ed-agent' });
    agentView = body;
    drawer('Agent · Claude Code', [body]);
    body.append(h('p', { className: 'ed-note', textContent: 'Loading…' }));
    if (!agentJob().id) {                                // a draft started on another device
      try { var d = (await api('agent')).drafts[0]; if (d) agentKeep({ id: d.id }); } catch (e) { return agentShow({ state: 'none', error: e.message }); }
    }
    if (agentJob().id) agentPoll(); else agentShow({ state: 'none' });
  }
  function agentShow(r) {
    var j = agentJob(), body = agentView, typed = ($('textarea', body) || {}).value;
    var key = JSON.stringify(r);
    if (body.edKey === key) return;                      // nothing new: keep the cursor where it is
    body.edKey = key;
    var err = h('p', { className: 'ed-note ed-agent-err', role: 'alert', textContent: r.error || '' });
    function act(b, busyText, fn) {
      return async function () {
        var was = b().textContent; b().disabled = true; b().textContent = busyText; err.textContent = '';
        try { await fn(); } catch (e) { err.textContent = e.message; b().disabled = false; b().textContent = was; }
      };
    }
    function ask(label, hint) {
      var box = h('textarea', { rows: 5, placeholder: hint, 'aria-label': label, value: typed || (r.state === 'failed' || r.state === 'cancelled' ? j.prompt || '' : '') });
      var at = pinned && pinned.isConnected ? pinned : null;
      var here = at && h('input', { type: 'checkbox', checked: true });
      var send = tool('Send to Claude', 'Start Claude Code on this', act(function () { return send; }, 'Sending…', async function () {
        var text = box.value.trim();
        if (!text) { box.focus(); throw new Error('Say what to change.'); }
        var where = '\n\n(Asked from the page ' + PAGE + (here && here.checked ? ', about the element with data-e="' + keyOf(at) + '": ' + describe(at) : '') + '.)';
        var n = await api('agent', { prompt: text + where, id: j.id });
        agentKeep({ id: n.id, run: n.run, prompt: text, at: Date.now() });
        body.edKey = ''; box.value = '';
        agentShow({ state: 'queued' }); agentBadge('working');
        agentTimer = setTimeout(agentPoll, 4000);
      }));
      if (r.state !== 'ready') send.classList.add('ed-btn--gold');
      return [h('label', { className: 'ed-field' }, [h('span', { textContent: label }), box]),
        here && h('label', { className: 'ed-agent-here' }, [here, h('span', { textContent: 'About the selected block: ' + layerName(at) })]),
        pending() ? h('p', { className: 'ed-note', textContent: 'You have ' + pending() + ' unsaved edit(s). Claude works from the saved site, so Save them first if they matter here.' }) : null,
        h('p', { className: 'ed-acts' }, [send])];
    }
    var drop = tool(/queued|working|retry/.test(r.state) ? 'Stop' : 'Discard', 'Delete this draft. The live site is not affected.', act(function () { return drop; }, 'Discarding…', async function () {
      await api('agent/discard', { id: j.id, run: j.run });
      clearTimeout(agentTimer); agentKeep(null); agentBadge(''); agentShow({ state: 'none' });
    }));
    var parts;
    if (/queued|working|retry/.test(r.state)) {
      var step = r.state === 'queued' ? 'Waiting for GitHub to start' : r.state === 'retry' ? 'Checking again' : r.step || 'Starting';
      parts = [h('p', { className: 'ed-agent-ask', textContent: j.prompt || '' }),
        h('p', { className: 'ed-agent-step', role: 'status', textContent: step + '…' }),
        h('p', { className: 'ed-note', textContent: r.slow ? 'This is taking longer than usual to start. Check the Actions tab of the repository.' : 'Usually a few minutes. You can close this panel or leave the page.' }),
        h('p', { className: 'ed-acts' }, [r.log && agentLink('Watch on GitHub', r.log), drop])];
    } else if (r.state === 'ready') {
      var main = r.files.filter(function (f) { return !/(^|\/)search\.json$|\.built\.json$/.test(f.path); });
      var pub = tool('Publish', 'Put this on the live site', act(function () { return pub; }, 'Publishing…', async function () {
        await api('agent/publish', { id: j.id, sha: r.sha });
        agentKeep(null); agentBadge(''); agentShow({ state: 'published' });
      }));
      pub.classList.add('ed-btn--gold');
      parts = [h('p', { className: 'ed-agent-ask', textContent: r.title || j.prompt || '' }), h('p', { className: 'ed-agent-said', textContent: r.summary })].concat(main.length ? [
        h('p', { className: 'ed-acts' }, [r.preview && agentLink('Open preview', r.preview + servedUrl(PAGE)), pub, drop]),
        r.preview ? null : h('p', { className: 'ed-note', textContent: 'No preview link was made for this draft.' }),
        h('details', {}, [h('summary', { textContent: main.length + ' changed file' + (main.length > 1 ? 's' : '') }), h('ul', { className: 'ed-agent-files' }, main.map(function (f) {
          return h('li', {}, [h('code', { textContent: f.path }), h('span', { textContent: f.status === 'added' ? 'new' : f.status === 'removed' ? 'deleted' : '+' + f.added + ' −' + f.removed })]);
        }))])] : [h('p', { className: 'ed-acts' }, [drop])]).concat(ask('Ask for a change', 'e.g. Make the heading smaller and add the date'));
    } else {
      var said = { published: 'Published. The live site updates in a minute or two; reload then.', cancelled: 'Stopped.', gone: 'That draft was removed.',
        failed: 'It stopped at “' + (r.step || 'start') + '”. Nothing changed on the site.' }[r.state];
      if (r.state !== 'failed' && r.state !== 'cancelled') j = {};
      parts = [said && h('p', { className: 'ed-agent-said', role: 'status', textContent: said }), r.log && h('p', { className: 'ed-acts' }, [agentLink('See why on GitHub', r.log), j.id && drop])]
        .concat(ask(r.state === 'failed' || r.state === 'cancelled' ? 'Try again' : 'What should change?', 'e.g. Add a page for the March tour, in both languages, and link it in the menu'),
          h('p', { className: 'ed-note', textContent: 'Claude Code edits the site’s files on a draft. You see a preview first; nothing goes live until you press Publish.' }));
    }
    body.replaceChildren.apply(body, parts.concat(err).filter(Boolean));
  }
  function agentLink(text, url) { return h('a', { className: 'ed-btn', href: url, target: '_blank', rel: 'noopener', textContent: text }); }

  /* -------------------------------------------------------------- canvas */
  // Direct manipulation: click selects (and stays selected), the ⠿ handle or a library card drags,
  // the edge handles resize, and the Design panel styles. All of it is ordinary ops, so it undoes,
  // drafts and saves like typing. Moves follow the page's flow (before / after / inside a block),
  // never absolute positions, so pages stay responsive.
  var frameEl, panel = null, pinned = null, dragging = null, shown = [];
  var IN_FRAME = window.name === 'ed-device';
  var phoneOnly = null;                               // null: decided by the width of the window

  function select(el, keepScroll) {
    if (!el || !srcEl(keyOf(el))) return;
    pinned = held = el;
    showItemBar(el);
    if (!keepScroll) bring(el);
    drawFrame();
    if (panel) openDesign();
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
    pinned = held = null; current = null;
    itemBar.hidden = true;
    $$('.ed-current').forEach(function (n) { n.classList.remove('ed-current'); });
    drawFrame();
  }
  function drawFrame() {
    if (!frameEl) return;
    var ok = editing && !TEXT_ONLY && pinned && pinned.isConnected;
    var r = ok && rectOf(pinned);
    frameEl.hidden = !ok || !r.width;
    if (frameEl.hidden) return;
    var b = pinned.getBoundingClientRect();
    frameEl.classList.toggle('ed-frame--low', b.height < 48);
    var x1 = Math.max(b.left, 3), x2 = Math.min(b.right, document.documentElement.clientWidth - 9);   // full-width blocks keep their handles on screen
    frameEl.style.cssText = 'left:' + x1 + 'px;top:' + b.top + 'px;width:' + (x2 - x1) + 'px;height:' + b.height + 'px';
  }
  function buildCanvas() {
    frameEl = h('div', { className: 'ed-frame', 'data-ed-ui': '', hidden: true }, [['e', 'Drag to change the width'], ['s', 'Drag to change the height'], ['se', 'Drag to resize']].map(function (d) {
      return h('i', { className: 'ed-size ed-size--' + d[0], title: d[1], on: { pointerdown: function (e) { startResize(e, d[0]); } } });
    }));
    document.body.append(frameEl);
    addEventListener('scroll', drawFrame, { passive: true, capture: true });
    addEventListener('resize', function () { drawFrame(); if (current && !itemBar.hidden) showItemBar(current); });
    new ResizeObserver(drawFrame).observe(document.body);
  }

  /* Styles: on the element (every screen), or in one <style data-ed-css> in the page's head (phones). */
  var PHONE = '@media (max-width:700px){';
  function phoneMode() { return phoneOnly == null ? innerWidth <= 700 : phoneOnly; }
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
    var tag = what.el ? what.el.tagName : (/^\s*<([a-z0-9]+)/i.exec(what.html) || [, ''])[1].toUpperCase();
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
    var ok = chain.filter(function (c) { return fits(what, c, 'after'); });
    // A sibling wins (reordering a list of cards); a whole section goes between sections.
    var ref = what.el && ok.filter(function (c) { return c.parentElement === what.el.parentElement; })[0] ||
      (what.section || (what.el && what.el.tagName === 'SECTION')) && ok.filter(function (c) { return /^(MAIN|BODY)$/.test(c.parentElement.tagName); })[0] || ok[0];
    if (!ref) return null;
    var r = rectOf(ref), across = flowsAcross(ref);
    var box = ref.getBoundingClientRect();
    return { ref: ref, across: across, how: (across ? x < box.left + box.width / 2 : y < r.top + r.height / 2) ? 'before' : 'after' };
  }
  function startDrag(e, what) {
    if (e.button) return;
    e.preventDefault();
    var x0 = e.clientX, y0 = e.clientY, going = false, at = null, scroller = 0, px = x0, py = y0;
    var ghost = h('div', { className: 'ed-ghost', 'data-ed-ui': '', textContent: what.label || layerName(what.el) });
    var line = h('div', { className: 'ed-drop', 'data-ed-ui': '', hidden: true });
    function find() {
      at = dropAt(what, px, py);
      line.hidden = !at;
      if (!at) return;
      var r = at.ref.getBoundingClientRect();
      line.style.cssText = at.how === 'in' ? 'left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;opacity:.35'
        : at.across ? 'left:' + ((at.how === 'before' ? r.left : r.right) - 2) + 'px;top:' + r.top + 'px;width:4px;height:' + r.height + 'px'
          : 'left:' + r.left + 'px;top:' + ((at.how === 'before' ? r.top : r.bottom) - 2) + 'px;width:' + r.width + 'px;height:4px';
    }
    function mv(ev) {
      px = ev.clientX; py = ev.clientY;
      if (!going) {
        if (Math.hypot(px - x0, py - y0) < 5) return;
        going = true; dragging = what; syncUnits();
        document.body.append(ghost, line);
        document.documentElement.classList.add('ed-dragging');
        if (what.el) what.el.classList.add('ed-lifted');
        scroller = setInterval(function () {           // near the top or bottom: keep the page moving
          var d = py < 70 ? -18 : py > innerHeight - 110 ? 18 : 0;
          if (d) { scrollBy(0, d); find(); }
        }, 24);
      }
      ghost.style.transform = 'translate(' + (px + 14) + 'px,' + (py + 10) + 'px)';
      find();
    }
    function end(drop) {
      removeEventListener('pointermove', mv, true); removeEventListener('pointerup', up, true); removeEventListener('pointercancel', cancel, true); removeEventListener('keydown', esc, true);
      clearInterval(scroller);
      ghost.remove(); line.remove(); dragging = null;
      document.documentElement.classList.remove('ed-dragging');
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
    function esc(ev) { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(false); } }
    addEventListener('pointermove', mv, true); addEventListener('pointerup', up, true); addEventListener('pointercancel', cancel, true); addEventListener('keydown', esc, true);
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

  /* Layers: the page as a list of blocks, hidden ones included. */
  function openLayers() {
    if (!src) return;
    function kids(el) {
      return Array.prototype.reduce.call(el.children, function (out, c) {
        if (c.hasAttribute('data-ed-ui') || /^(SCRIPT|STYLE|SVG)$/i.test(c.tagName) || c.getAttribute('aria-hidden') === 'true') return out;
        var own = c.hasAttribute('data-e') && srcEl(keyOf(c));
        return out.concat(own || c.tagName === 'DIALOG' || c.hasAttribute('data-component') ? [c] : kids(c));
      }, []);
    }
    function row(el) {
      var keyed = el.hasAttribute('data-e'), hid = hiddenNow(el) || !el.getClientRects().length;
      var name = el.tagName === 'DIALOG' ? 'Pop-up: ' + (($('h1,h2,h3,h4', el) || el).textContent.replace(/\s+/g, ' ').trim().slice(0, 40) || el.id)
        : el.hasAttribute('data-component') ? 'Shared: ' + el.getAttribute('data-component') : layerName(el);
      var btn = h('button', { type: 'button', className: 'ed-layer', title: hid ? 'Hidden until opened. Click to show it.' : 'Select it on the page', on: { click: function (e) {
        e.preventDefault(); e.stopPropagation();
        reveal(el);
        var t = keyed ? el : $('[data-e]', el);
        if (t) { reveal(t); select(t); }
        bring(el);
        var tag = $('small', btn); if (tag) tag.remove();
        showItemBar(t || el);
      } } }, [h('span', { textContent: name }), hid && h('small', { textContent: 'hidden' })]);
      var sub = kindOf(keyed ? keyOf(el) : 'i0') === 't' ? [] : kids(el);
      if (!sub.length) return h('li', {}, [btn]);
      var det = h('details', { on: { toggle: function () { if (det.open && !det.edFull) { det.edFull = true; det.append(h('ul', {}, sub.map(row))); } } } }, [h('summary', {}, [btn])]);
      return h('li', {}, [det]);
    }
    drawer('Layers', [h('p', { className: 'ed-note', textContent: 'Every block on this page, including pop-ups and menus you normally can’t see. Click a name to select it.' }),
      h('ul', { className: 'ed-layers' }, kids(document.body).map(row))]);
  }
  function layerName(el) {
    var names = { SECTION: 'Section', HEADER: 'Header', FOOTER: 'Footer', NAV: 'Menu', UL: 'List', OL: 'List', LI: 'Item', IMG: 'Image', FIGURE: 'Picture', A: 'Link', BUTTON: 'Button', P: 'Text', H1: 'Heading', H2: 'Heading', H3: 'Heading', H4: 'Heading', ARTICLE: 'Card', FORM: 'Form', MAIN: 'Page', ASIDE: 'Side block', BLOCKQUOTE: 'Quote' };
    var head = kindOf(keyOf(el)) === 't' ? el : $('h1,h2,h3,h4', el) || el;
    var text = (el.tagName === 'IMG' ? el.alt : head.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    return (names[el.tagName] || 'Block') + (text ? ': ' + text.slice(0, 40) + (text.length > 40 ? '…' : '') : '');
  }

  /* Block library: click to add after the selected block, or drag to a spot. */
  var PIC = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='800' height='500'%3E%3Crect width='100%25' height='100%25' fill='%23a39580'/%3E%3C/svg%3E";
  var CARD = '<div data-e="i0"><h3 data-e="t0">Title</h3><p data-e="t0">A short line about it.</p></div>';
  var LIBRARY = HOOKS.library || [
    ['Text', 'Heading', '<h2 data-e="t0">New heading</h2>'],
    ['Text', 'Paragraph', '<p data-e="t0">New paragraph. Click to write.</p>'],
    ['Text', 'Quote', '<blockquote data-e="t0">“Something worth repeating.”</blockquote>'],
    ['Text', 'List', '<ul data-e="i0" data-e-list=""><li data-e="t0">First point</li><li data-e="t0">Second point</li><li data-e="t0">Third point</li></ul>'],
    ['Text', 'Button', '<a class="button" href="#" data-e="t0">New button</a>'],
    ['Media', 'Image', '<img src="' + PIC + '" alt="" width="800" height="500" style="max-width:100%;height:auto" data-e="m0">'],
    ['Media', 'YouTube video', '<div data-e="i0"><iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ" title="Video" loading="lazy" allowfullscreen style="width:100%;aspect-ratio:16/9;border:0"></iframe></div>'],
    ['Layout', 'Section', '<section data-e="i0" style="padding:64px 24px"><h2 data-e="t0">New section</h2><p data-e="t0">Say what it is about.</p></section>'],
    ['Layout', 'Text and image', '<section data-e="i0" style="padding:64px 24px"><div data-e="i0" data-e-list="" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:32px;align-items:center"><div data-e="i0"><h2 data-e="t0">Heading</h2><p data-e="t0">A few lines beside the picture.</p></div><div data-e="i0"><img src="' + PIC + '" alt="" width="800" height="500" style="width:100%;height:auto" data-e="m0"></div></div></section>'],
    ['Layout', 'Three cards', '<section data-e="i0" style="padding:64px 24px"><h2 data-e="t0">Heading</h2><div data-e="i0" data-e-list="" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:24px">' + CARD + CARD + CARD + '</div></section>'],
    ['Layout', 'Two columns', '<div data-e="i0" data-e-list="" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:24px">' + CARD + CARD + '</div>'],
    ['Layout', 'Divider', '<hr data-e="i0">'],
    ['Layout', 'Space', '<div data-e="i0" aria-hidden="true" style="height:48px"></div>']
  ];
  function lastBlock() {
    var main = $('main') || document.body;
    var all = Array.prototype.filter.call(main.children, function (n) { return n.hasAttribute('data-e') && srcEl(keyOf(n)); });
    return all[all.length - 1] || aiDefaultTarget();
  }
  function addBlock(html, section) {
    var t = pinned && pinned.isConnected ? pinned : null;
    if (t && section) for (var n = t; n && n !== document.body; n = n.parentElement) if (n.hasAttribute('data-e') && n.parentElement.tagName === 'MAIN') t = n;
    while (t && !fits({ html: html }, t, 'after')) t = t.parentElement && t.parentElement.closest('[data-e]');
    t = t || lastBlock();
    if (!t) return alert('Select a block on the page first.');
    try { select(insertAt(t, html, t.hasAttribute('data-e-canvas') ? 'in' : 'after')); } catch (e) { alert(e.message); }
  }
  function openLibrary() {
    var groups = {};
    LIBRARY.forEach(function (b) { (groups[b[0]] = groups[b[0]] || []).push([b[1], b[2]]); });
    var saved = clips().map(function (c) { return [c.label, c.html]; });
    if (saved.length) groups['Copied or removed'] = saved;
    var body = [h('p', { className: 'ed-note', textContent: 'Drag a block onto the page, or click it to add it after the selected one.' })];
    Object.keys(groups).forEach(function (g) {
      body.push(h('h3', { textContent: g }), h('div', { className: 'ed-lib' }, groups[g].map(function (b) {
        var section = /^\s*<section/i.test(b[1]), add = function () { addBlock(b[1], section); };
        return h('button', { type: 'button', className: 'ed-choice', textContent: b[0], on: {
          pointerdown: function (e) { startDrag(e, { html: b[1], label: b[0], section: section, click: add }); },
          keydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); add(); } }
        } });
      })));
    });
    drawer('Add a block', body);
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
    var el = pinned || current;
    if (panel) { var top = $('.ed-drawer__body', panel).scrollTop; panel.remove(); panel = null; }
    if (!el || !el.isConnected || !srcEl(keyOf(el))) {
      panel = drawer('Design', [h('p', { className: 'ed-note', textContent: 'Click anything on the page to select it.' })]);
      return tie();
    }
    if (pinned !== el) { pinned = held = el; showItemBar(el); drawFrame(); }
    var now = getComputedStyle(el), kind = kindOf(keyOf(el)), box = /grid|flex/.test(now.display) || el.children.length > 1;
    function field(label, input) { return h('label', { className: 'ed-field' }, [h('span', { textContent: label }), input]); }
    function put(prop, v) { var c = {}; c[prop] = v; setStyle(el, c); }
    function slide(label, prop, unit) {
      unit = unit || 'px';
      var own = styleOf(el, prop), r = RANGES[prop.replace(/-(top|right|bottom|left)$/, '')] || [0, 200];
      var num = parseFloat(own || (unit === 'px' ? now.getPropertyValue(prop) : '')) ;
      var range = h('input', { type: 'range', min: r[0], max: r[1], value: isNaN(num) ? (unit === '%' ? 100 : 0) : num, 'aria-label': label });
      var text = h('input', { className: 'ed-num', value: own, placeholder: isNaN(num) ? 'auto' : Math.round(num) + unit, 'aria-label': label + ' value' });
      range.addEventListener('input', function () { text.value = range.value + unit; put(prop, text.value); });
      text.addEventListener('change', function () { var v = text.value.trim(); if (/^-?\d+(\.\d+)?$/.test(v)) v += unit; text.value = v; put(prop, v); });
      return h('div', { className: 'ed-slide', 'data-prop': prop }, [h('span', { textContent: label }), range, text]);
    }
    function choose(label, prop, opts) {
      var own = styleOf(el, prop), g = h('div', { className: 'ed-seg', role: 'group', 'aria-label': label });
      opts.forEach(function (o) {
        g.append(h('button', { type: 'button', textContent: o[1], title: o[2] || o[1], 'aria-pressed': String(own === o[0]), on: { click: function () {
          var off = this.getAttribute('aria-pressed') === 'true';
          $$('button', g).forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });
          if (!off) this.setAttribute('aria-pressed', 'true');
          put(prop, off ? '' : o[0]);
        } } }));
      });
      return h('div', { className: 'ed-field', 'data-prop': prop }, [h('span', { textContent: label }), g]);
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
    var sides = ['top', 'right', 'bottom', 'left'];
    var details = detailFields(el);
    var media = [
      kind === 'm' && tool('Replace image', 'Upload another picture, or change its description', function () { openImage(el); }),
      tool('Background image', 'Put a picture behind this block', function () { pickBackground(el); }),
      /url\(/.test(srcEl(keyOf(el)).style.backgroundImage) && tool('Remove background', 'Take the picture away', function () { setStyle(el, { 'background-image': '', 'background-size': '', 'background-position': '' }); openDesign(); }),
      tool('Edit HTML', 'Change this block’s HTML by hand', function () { openAi(el); })
    ].filter(Boolean);
    var fresh = !$('.ed-drawer') && top == null;
    panel = drawer('Design', [bc].concat(TEXT_ONLY ? [] : [scope, phoneMode() && h('p', { className: 'ed-note', textContent: 'Style changes below apply to screens up to 700 px wide.' })], [
      details.length && group('Details', true, details)
    ], TEXT_ONLY ? [] : [
      group('Text', kind === 't', [slide('Size', 'font-size'),
        choose('Align', 'text-align', [['left', 'Left'], ['center', 'Centre'], ['right', 'Right']]),
        choose('Weight', 'font-weight', [['300', 'Light'], ['400', 'Normal'], ['600', 'Semi'], ['700', 'Bold']]),
        choose('Line height', 'line-height', [['1.1', 'Tight'], ['1.4', 'Normal'], ['1.7', 'Loose']]),
        colour('Colour', 'color')]),
      box && kind !== 't' && group('Layout', true, [
        choose('Arrange', 'display', [['block', 'Stack'], ['flex', 'Row'], ['grid', 'Grid']]),
        choose('Columns', 'grid-template-columns', [1, 2, 3, 4].map(function (c) { return ['repeat(' + c + ', minmax(0px, 1fr))', String(c), c + ' column' + (c > 1 ? 's' : '') + ' (with Grid)']; })),
        slide('Gap', 'gap'),
        choose('Across', 'justify-content', [['flex-start', 'Start'], ['center', 'Centre'], ['flex-end', 'End'], ['space-between', 'Spread']]),
        choose('Up and down', 'align-items', [['start', 'Top'], ['center', 'Middle'], ['end', 'Bottom'], ['stretch', 'Fill']])]),
      group('Size', false, [slide('Width', 'width', '%'), slide('Widest', 'max-width'), slide('Shortest height', 'min-height'),
        choose('Place', 'margin-inline', [['0px auto', 'Left'], ['auto', 'Centre'], ['auto 0px', 'Right']])]),
      group('Space inside', false, sides.map(function (s) { return slide(s[0].toUpperCase() + s.slice(1), 'padding-' + s); })),
      group('Space outside', false, sides.map(function (s) { return slide(s[0].toUpperCase() + s.slice(1), 'margin-' + s); })),
      group('Look', false, [colour('Background', 'background-color'), slide('Rounded corners', 'border-radius'),
        choose('Border', 'border', [['1px solid', 'Thin'], ['2px solid', 'Medium'], ['4px solid', 'Thick']]),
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

  /* Phone and tablet: the real page in a narrow frame, with this same editor running inside it. */
  function openDevice(w, name) {
    syncUnits();
    var fr = h('iframe', { src: location.pathname, title: name + ' view', style: 'width:' + w + 'px' });
    fr.name = 'ed-device';
    var box = h('div', { className: 'ed-device', 'data-ed-ui': '' }, [
      h('p', {}, [h('strong', { textContent: name + ' · ' + w + ' px' }), h('span', { textContent: w <= 700 ? 'Edit right here. Style changes made in this view apply to phones only.' : 'Edit right here.' }),
        tool('Back to desktop', 'Your edits are kept', function () { box.remove(); keepPlace(); location.reload(); })]), fr]);
    document.body.append(box);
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
  function onCanvasKey(e) {                            // true when handled; never while typing
    var mod = e.metaKey || e.ctrlKey, key = e.key.toLowerCase();
    if (!editing || !pinned || TEXT_ONLY || e.target.closest('[data-ed-ui]')) return false;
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
  var aiCtx = null, aiModelCache = {}, aiPanel = null, aiPos = null, picking = null;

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
  function aiAnchor() {
    if (!src) return null;
    var all = $$('[data-e]', src.body).filter(function (n) { var k = keyOf(n) || ''; return !/^g/.test(k) && !compOf(k); });
    return all[all.length - 1] || null;
  }
  function aiDefaultTarget() {
    if (pinned && pinned.isConnected) return pinned;      // the selected block
    var c = $('[data-e-canvas]'), a = aiAnchor();
    if (c && !c.children.length) return c;
    return (a && liveEl(keyOf(a))) || c;
  }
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
  function stopPicking() { picking = null; document.documentElement.classList.remove('ed-picking'); }

  // The AI panel: one movable window for everything AI. It works on a target — the hovered block,
  // one picked on the page, or the page's canvas — in one of four ways (AI_MODES), shows the result
  // as a preview and as HTML that can be edited by hand, and applies it as one undoable edit.
  var AI_MODES = [
    ['edit', 'Rewrite its words (keep the layout)'],
    ['replace', 'Redesign it (layout may change)'],
    ['in', 'Build new content inside it'],
    ['after', 'Add a new block after it']
  ];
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

  async function openAi(target, mode) {
    if (!src) return;                                         // still loading, or the page can't be edited
    syncUnits();
    stopPicking();
    if (aiPanel) aiPanel.remove();
    await aiMigrate();
    var t = target || aiDefaultTarget();
    var s = aiSettings(), pid = s.provider, p = AI_PROVIDERS[pid];
    var result = null, running = false;
    var keyIn = h('input', { type: 'password', value: await aiGetKey(pid), placeholder: p.keyHint, autocomplete: 'off', spellcheck: false,
      on: { change: async function () { await aiSetKey(pid, this.value.trim()); delete aiModelCache[pid]; loadModels(); } } });
    var provSel = h('select', { className: 'ed-select', 'data-ai': 'provider', on: { change: async function () {
      await aiSetKey(pid, keyIn.value.trim());                 // keep what was typed before switching
      var next = this.value;
      aiPatch(function (x) { x.provider = next; });
      openAi(t, modeSel.value);                                // redraw for the chosen provider
    } } }, Object.keys(AI_PROVIDERS).filter(aiHas).map(function (id) {
      return h('option', { value: id, textContent: AI_PROVIDERS[id].label, selected: id === pid });
    }));
    function setModel(v) { aiPatch(function (x) { x.models[pid] = v; }); }
    var modelSel = h('select', { className: 'ed-select', 'data-ai': 'model', on: { change: function () { modelCustom.value = ''; setModel(this.value); } } });
    var modelCustom = h('input', { placeholder: '…or type any model id', on: { change: function () {
      var v = this.value.trim();
      if (!v) return;
      if (!$$('option', modelSel).some(function (o) { return o.value === v; })) modelSel.append(h('option', { value: v, textContent: v }));
      modelSel.value = v;
      setModel(v);
    } } });
    var want = s.models[pid] || p.defaultModel;
    modelSel.append(h('option', { value: want, textContent: want || 'Add a key to see the models' }));
    var note = h('p', { className: 'ed-note', role: 'status' });
    function loadModels() { return aiModels(pid).then(function (list) {
      if (!list.length) return;
      if (!want) { want = list[0][0]; setModel(want); }
      modelSel.textContent = '';
      list.forEach(function (m) { modelSel.append(h('option', { value: m[0], textContent: m[1], selected: m[0] === want })); });
      if (!list.some(function (m) { return m[0] === want; })) modelSel.append(h('option', { value: want, textContent: want, selected: true }));
    }).catch(function (e) {
      note.textContent = 'Could not load the model list: ' + e.message + ' A typed model id still works.';
    }); }
    loadModels();

    var targetLabel = h('code', { className: 'ed-ai-target' });
    var modeSel = h('select', { className: 'ed-select', 'data-ai': 'mode', on: { change: function () { clearResult(); syncMode(); } } },
      AI_MODES.map(function (m) { return h('option', { value: m[0], textContent: m[1] }); }));
    var quick = h('div', { className: 'ed-choices ed-ai-quick' });
    [['Rewrite', 'Rewrite the content of this block, keeping the same meaning and structure.'],
      ['Improve', 'Improve the content of this block: clearer and more engaging, same structure.'],
      ['Shorter', 'Make the content of this block noticeably shorter, keeping the key point.'],
      ['Longer', 'Expand the content of this block with a little more detail, same tone.']
    ].concat(AI_HOOKS.actions || []).forEach(function (a) {
      quick.append(h('button', { type: 'button', className: 'ed-choice', title: a[1], on: { click: function () { generate(a[1]); } } }, [h('strong', { textContent: a[0] })]));
    });
    var kits = h('div', { className: 'ed-field' }, [h('span', { textContent: 'Or start from a kit' }),
      h('div', { className: 'ed-choices ed-ai-quick' }, STARTERS.map(function (k) {
        return h('button', { type: 'button', className: 'ed-choice', 'data-kit': k.id, on: { click: function () { useKit(k); } } },
          [h('strong', { textContent: k.name }), h('small', { textContent: k.about })]);
      }))]);
    function useKit(k) {                                      // as is, or adapted when there is an instruction
      var inst = promptIn.value.trim();
      if (inst) return generate('Start from this starter kit and adapt it: words, and the layout where asked. Keep its data-e and data-e-list attributes.\nInstruction: ' + inst + '\nStarter kit:\n' + k.html);
      setResult(k.html);
      note.textContent = 'Starter loaded. Apply it, edit the HTML, or type an instruction and pick the kit again to have the AI adapt it.';
    }
    var promptIn = h('textarea', { rows: 3, 'data-ai': 'prompt', on: { keydown: function (e) {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); generate(); }
    } } });
    var preview = h('div', { className: 'ed-ai-render', hidden: true });
    var htmlIn = h('textarea', { rows: 7, 'data-ai': 'html', spellcheck: false, placeholder: 'The HTML that Apply puts on the page. Edit it by hand if you like.',
      on: { input: function () { setResult(this.value, true); } } });

    function setTarget(el) {
      if (!el || !srcEl(keyOf(el))) { note.textContent = 'Pick a block on the page.'; return; }
      $$('.ed-ai-on').forEach(function (n) { n.classList.remove('ed-ai-on'); });
      t = el;
      t.classList.add('ed-ai-on');
      targetLabel.textContent = describe(t);
      var k = kindOf(keyOf(t)), empty = !t.children.length && !t.textContent.trim();
      $('option[value=edit]', modeSel).disabled = k === 'm' || empty;
      $('option[value=in]', modeSel).disabled = k === 't' || k === 'm';
      clearResult();
      syncMode();
    }
    function syncMode() {
      if (modeSel.selectedOptions[0].disabled) modeSel.value = $$('option', modeSel).filter(function (o) { return !o.disabled; })[0].value;
      var m = modeSel.value;
      quick.hidden = m !== 'edit';
      kits.hidden = !(m === 'in' && t && t.hasAttribute('data-e-canvas'));
      promptIn.placeholder = {
        edit: 'Optional: how to rewrite it, e.g. “friendlier, mention the Saturday market”',
        replace: 'How should it look and read? e.g. “a two-column layout: photo left, text and a button right”',
        in: t && t.hasAttribute('data-e-canvas') && !t.children.length
          ? 'Describe the page, or its first section, e.g. “a hero for a pottery studio: big headline, one line, a button to book a class”'
          : 'What to build here, e.g. “three pricing cards” or “an FAQ with four questions”',
        after: 'What comes next, e.g. “a short testimonial from a customer”'
      }[m];
    }
    function clearResult() { result = null; htmlIn.value = ''; preview.hidden = true; }
    function setResult(html, typed) {
      result = html;
      if (!typed) htmlIn.value = html;
      preview.innerHTML = aiSanitize(html, modeSel.value === 'edit' ? 'clean' : 'section');
      $$('[data-e]', preview).forEach(function (n) { n.removeAttribute('data-e'); });   // never mistaken for the real blocks
      preview.hidden = !html.trim();
    }
    async function generate(instruction) {
      if (running) return;
      var m = modeSel.value, sk = t && srcEl(keyOf(t));
      if (!sk) { note.textContent = t ? 'That block is gone. Pick another.' : 'Pick a block on the page first (Pick on page).'; return; }
      var inst = instruction || promptIn.value.trim() || (m === 'edit' ? 'Rewrite the content, keeping the same meaning.' : '');
      if (!inst) { note.textContent = 'Describe what you want first.'; promptIn.focus(); return; }
      running = true;
      clearResult();
      note.textContent = 'Writing…';
      await aiSetKey(pid, keyIn.value.trim());
      setModel(modelCustom.value.trim() || modelSel.value || p.defaultModel);
      var where = '\nIt sits at: ' + crumbs(t) + '\n\nThe element:\n' + sk.outerHTML.slice(0, 6000);
      var json = '\nReturn JSON only, in the form {"html": "…"}. Mark editable text elements data-e="t0" (list items data-e="i0").';
      var ask = {
        edit: 'Rewrite the content INSIDE the HTML element below. Change only the visible words: keep the element and its child elements, the same classes, and every data-e attribute exactly as it appears.\nInstruction: ' + inst +
          '\nReturn only the new inner HTML (nothing wrapped around the whole element, no markdown fences).' + where,
        replace: 'Redesign the HTML element below. Write its complete replacement: one or more top-level elements that take its place, same purpose unless told otherwise.\nInstruction: ' + inst + json + where,
        in: 'Write new HTML to put INSIDE the element below, after what it already contains (if anything): one or more top-level elements that are direct children of it.\nInstruction: ' + inst + json + where,
        after: 'Write new HTML to insert right AFTER the element below, as its sibling: one or more top-level elements that fit there.\nInstruction: ' + inst + json + where
      }[m];
      try {
        var out = await aiAsk(buildDesignContext(), ask, { json: m !== 'edit', maxTokens: m === 'edit' ? 4000 : 12000 });
        var html = m === 'edit' ? aiSanitize(out, 'text') : aiSanitize(out && out.html, 'section');
        if (!html || !html.trim()) throw new Error('The model returned empty content. Try again.');
        if (m === 'edit' && !aiSameKeys(sk, html)) throw new Error('That would have changed the block’s structure, so it was left alone. Try again, or choose “Redesign it”.');
        setResult(html);
        note.textContent = 'Check the preview (edit the HTML below if you like), then Apply.';
      } catch (e) {
        note.textContent = e.message;
      }
      running = false;
    }
    function handEdit() {                                     // the block's own HTML, to change by hand
      var sk = t && srcEl(keyOf(t));
      if (!sk) return;
      if (modeSel.value !== 'edit') modeSel.value = 'replace';
      syncMode();
      setResult(modeSel.value === 'edit' ? sk.innerHTML : sk.outerHTML);
      note.textContent = 'Edit the HTML, watch the preview, then Apply.';
      htmlIn.focus();
    }
    function applyResult() {
      try {
        if (result == null || !result.trim()) throw new Error('Generate something first (or use Edit HTML).');
        var m = modeSel.value, k = t && keyOf(t), sk = srcEl(k);
        if (!sk) throw new Error(t ? 'That block is gone. Pick another.' : 'Pick a block on the page first (Pick on page).');
        if (m === 'edit') {
          var html = aiSanitize(result, 'clean');
          if (!aiSameKeys(sk, html)) throw new Error('That changes which parts are editable. Choose “Redesign it” to change the layout.');
          commit({ t: 'text', id: 'text:' + k, k: k, html: html });
        } else {
          var live = insertAt(t, aiSanitize(result, 'section'), m);
          if (m === 'replace' && live) setTarget(live);
          else targetLabel.textContent = describe(t);         // no longer "(empty)"
        }
        aiCtx = null;                                         // the page changed: rebuild what the AI knows
        clearResult();
        note.textContent = 'Applied — Undo takes it back. Carry on, or pick another spot.';
        refreshBar('AI edit applied — undoable like any other edit.');
      } catch (e) { note.textContent = e.message; }
    }

    var head = h('div', { className: 'ed-ai__head', title: 'Drag to move' }, [
      h('h2', { textContent: 'AI · ' + p.label }),
      h('button', { type: 'button', className: 'ed-btn', textContent: 'Close', on: { click: close } })
    ]);
    var panel = aiPanel = h('div', { className: 'ed-ai', 'data-ed-ui': '', role: 'dialog', 'aria-label': 'AI assistant' }, [
      head,
      h('div', { className: 'ed-ai__body' }, [
        h('details', { className: 'ed-ai-settings', open: !keyIn.value && !serverKey(pid) }, [
          h('summary', { textContent: 'Model & key' }),
          h('label', { className: 'ed-field' }, [h('span', { textContent: 'AI provider' }), provSel]),
          serverKey(pid) ? h('p', { className: 'ed-note', textContent: 'Ready to use: the site already has access to ' + p.label + '.' }) : h('label', { className: 'ed-field' }, [h('span', { textContent: p.label + ' API key' }), keyIn,
            h('small', { textContent: p.keyHelp + ' Stored encrypted in this browser; sent only to ' + p.label + (relayed(pid) ? ', through this site’s server, which does not keep it.' : '.') })]),
          h('label', { className: 'ed-field' }, [h('span', { textContent: 'Model' }), modelSel, modelCustom,
            h('small', { textContent: pid === 'openrouter'
              ? 'openrouter/free picks a free model automatically. Free models have strict rate limits.'
              : 'Models marked (free) cost nothing. Free models rotate, so refresh if one disappears.' })])
        ]),
        h('div', { className: 'ed-field' }, [h('span', { textContent: 'Working on' }), targetLabel,
          h('p', { className: 'ed-ai-run' }, [
            tool('Pick on page', 'Click any block on the page — a section, a card, a heading, the empty canvas', function () {
              picking = setTarget;
              document.documentElement.classList.add('ed-picking');
              note.textContent = 'Click a block on the page (Esc to cancel).';
            }),
            tool('⤴ Bigger', 'The block around this one (e.g. the whole card or section)', function () {
              var up = t && t.parentElement && t.parentElement.closest('[data-e]');
              if (up && srcEl(keyOf(up))) setTarget(up); else note.textContent = 'Nothing editable around this.';
            }),
            tool('Edit HTML', 'Change this block’s HTML by hand', handEdit)
          ])]),
        h('label', { className: 'ed-field' }, [h('span', { textContent: 'What to do' }), modeSel]),
        quick,
        h('label', { className: 'ed-field' }, [h('span', { textContent: 'Instruction' }), promptIn]),
        kits,
        h('p', { className: 'ed-ai-run' }, [tool('Generate', 'Ask the AI (⌘/Ctrl+Enter)', function () { generate(); })]),
        note,
        preview,
        h('label', { className: 'ed-field' }, [h('span', { textContent: 'HTML' }), htmlIn]),
        h('p', { className: 'ed-ai-run' }, [h('button', { type: 'button', className: 'ed-btn ed-btn--gold', textContent: 'Apply', on: { click: applyResult } })])
      ])
    ]);
    function close() {
      stopPicking();
      $$('.ed-ai-on').forEach(function (n) { n.classList.remove('ed-ai-on'); });
      panel.remove();
      if (aiPanel === panel) aiPanel = null;
    }
    // Drag by the title bar; the position is kept for the next time it opens.
    head.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return;
      var r = panel.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      head.setPointerCapture(e.pointerId);
      function mv(ev) {
        aiPos = [Math.max(0, Math.min(ev.clientX - dx, innerWidth - 80)), Math.max(0, Math.min(ev.clientY - dy, innerHeight - 40))];
        place();
      }
      function up() { head.removeEventListener('pointermove', mv); head.removeEventListener('pointerup', up); }
      head.addEventListener('pointermove', mv);
      head.addEventListener('pointerup', up);
    });
    function place() { if (aiPos) { panel.style.left = aiPos[0] + 'px'; panel.style.top = aiPos[1] + 'px'; panel.style.right = panel.style.bottom = 'auto'; } }
    place();
    document.body.append(panel);
    if (mode) modeSel.value = mode;
    else if (t && t.hasAttribute('data-e-canvas')) modeSel.value = 'in';
    if (t) setTarget(t); else note.textContent = 'Pick a block on the page to work on.';
    (keyIn.value || serverKey(pid) ? promptIn : keyIn).focus();
  }

  // A new, empty page: this page's <head> and shared blocks (header, footer) around an empty canvas
  // that the AI (or + / paste) fills. Saved at once, so it opens and edits like any other page.
  async function newPage() {
    var name = (prompt('Name of the new page, e.g. “Workshops”. Its address becomes /workshops.') || '').trim();
    if (!name) return;
    var file = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) + '.html';
    if (file === '.html' || file === 'admin.html' || PAGES.indexOf(file) >= 0) return alert('“' + file + '” is taken. Pick another name.');
    var d = parseHtml(serialize(src)), keep = GLOBAL_BLOCKS.join(',');
    Array.prototype.slice.call(d.body.children).forEach(function (n) {
      if (n.tagName !== 'SCRIPT' && !(keep && n.matches(keep))) n.remove();
    });
    var main = d.createElement('main');
    main.setAttribute('data-e', 'i1'); main.setAttribute('data-e-list', ''); main.setAttribute('data-e-canvas', '');
    var top = d.body.querySelector(':scope > header');
    if (top) top.after(main); else d.body.prepend(main);
    d.title = name;
    $$('meta[name=description], meta[property="og:description"], meta[property="og:url"]', d).forEach(function (m) { m.remove(); });
    $$('meta[property="og:title"]', d).forEach(function (m) { m.setAttribute('content', name); });
    fixNav(d, file);
    var html = serialize(d);
    refreshBar('Creating ' + file + '…');
    try { await api('save', { files: [{ path: file, content: html }], message: 'New page ' + file }); }
    catch (e) { refreshBar(); return alert('Could not create the page.\n\n' + e.message); }
    try { localStorage.setItem(PAGES_KEY, JSON.stringify(myPages().concat(file))); } catch (e) { /* picker just won't list it */ }
    waitForPublish(file, html, 'Created ' + file + '. It opens by itself when it’s live — build it with AI from the empty canvas.', servedUrl(file));
  }
  function myPages() { try { return JSON.parse(localStorage.getItem(PAGES_KEY)) || []; } catch (e) { return []; } }

  /* -------------------------------------------------------------- styles */
  var css = [
    ':root{--ed-ink:#1d1a16;--ed-paper:#fbf6ec;--ed-gold:#c98a2e;--ed-line:rgba(0,0,0,.18)}',
    'body{padding-bottom:64px}',
    '.ed-bar{position:fixed;inset:auto 0 0 0;z-index:2147483000;display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:8px 12px;background:var(--ed-ink);color:#f4ead6;font:14px/1.3 system-ui,sans-serif;box-shadow:0 -4px 18px rgba(0,0,0,.25)}',
    '.ed-group{display:flex;gap:6px;align-items:center}.ed-end{margin-left:auto}',
    '.ed-bar--slim{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}.ed-bar--slim .ed-group{flex:none;flex-wrap:nowrap}.ed-bar--slim .ed-status{order:9;flex:none!important;max-width:240px;white-space:nowrap}.ed-bar--slim .ed-end{order:-1;margin-left:0}',
    '.ed-status{flex:1 1 180px;opacity:.85;min-width:0}',
    '.ed-btn{font:inherit;font-size:13px;padding:6px 10px;border-radius:6px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);color:inherit;cursor:pointer;text-decoration:none;white-space:nowrap}',
    '.ed-btn:hover:not(:disabled){background:rgba(255,255,255,.18)}.ed-btn:disabled{opacity:.45;cursor:default}',
    '.ed-btn--gold{background:var(--ed-gold);border-color:var(--ed-gold);color:#1d1a16;font-weight:600}',
    '.ed-format .ed-btn:first-child{font-weight:700}.ed-format .ed-btn:nth-child(2){font-style:italic}',
    '.ed-select{font:inherit;font-size:13px;padding:5px;border-radius:6px;max-width:100%;color:var(--ed-ink);background:#fff}',
    '.ed-on [contenteditable]{outline:1px dashed rgba(201,138,46,.55);outline-offset:2px;cursor:text}',
    '.ed-on [contenteditable]:hover{outline:1px solid var(--ed-gold)}',
    '.ed-on [contenteditable]:focus{outline:2px solid var(--ed-gold);background:rgba(255,236,190,.25)}',
    '.ed-on [contenteditable]:empty::before{content:"(empty)";opacity:.5}',
    '.ed-on img[data-e]{cursor:pointer}.ed-on img[data-e]:hover{outline:3px solid var(--ed-gold);outline-offset:-3px}',
    '.ed-on select[id]{cursor:pointer;outline:1px dashed rgba(201,138,46,.8)}',
    '.ed-on .ed-current,.ed-on .ed-current[style*=contents]>*,.ed-on .dl-grid>.ed-current>*{box-shadow:0 0 0 2px rgba(201,138,46,.5)}',
    '.ed-region{display:block;margin:8px 0;position:relative;z-index:5}',
    '.ed-ov-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0;font:13px/1.4 system-ui,sans-serif;color:var(--ed-ink)}',
    '.ed-ov-bar .ed-btn,.ed-ov-tools .ed-btn,.ed-ov-row .ed-btn{color:#f4ead6;background:var(--ed-ink);border-color:var(--ed-ink)}',
    '.ed-ov-bar span{background:#fff4d6;padding:4px 8px;border-radius:6px}',
    '.ed-on .ed-ov-item{position:relative}',
    '.ed-ov-tools{position:absolute;top:6px;right:6px;display:flex;gap:2px;z-index:6;opacity:.85}.ed-ov-tools:hover{opacity:1}', // no hover on touch screens
    '.ed-ov-tools .ed-btn,.ed-ov-row .ed-btn{padding:2px 7px}',
    '.ed-ov-row{white-space:nowrap}',
    '.ed-audio{display:block;width:100%;margin:0 0 12px}',
    '.ed-guide{padding-left:18px;margin:0 0 8px}.ed-guide li{margin:0 0 10px}.ed-guide li .ed-btn{margin-left:6px;padding:2px 8px;font-size:12px}',
    '@keyframes ed-flash{0%,100%{box-shadow:0 0 0 0 rgba(201,138,46,0)}20%,60%{box-shadow:0 0 0 6px rgba(201,138,46,.9)}}',
    '.ed-flash{animation:ed-flash 1.3s ease-in-out 2;border-radius:6px}',
    '.ed-on [data-audio],.ed-on [data-yt-id]{outline:2px dashed rgba(201,138,46,.8);outline-offset:2px;cursor:pointer}',
    '.ed-press .ed-frame *,.ed-press .ed-item{pointer-events:none!important}.ed-frame--low .ed-size--s{display:none}',
    '.ed-item{position:fixed;z-index:2147483001;display:flex;flex-wrap:wrap;gap:2px;padding:3px;border-radius:8px;background:var(--ed-ink);box-shadow:0 2px 10px rgba(0,0,0,.3);font:13px system-ui,sans-serif;color:#f4ead6;max-width:calc(100vw - 8px)}',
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
    '.ed-placeholder{background:#fff4d6!important}',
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
    '.ed-ghost{position:fixed;left:0;top:0;z-index:2147483600;pointer-events:none;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:6px 10px;border-radius:8px;background:var(--ed-ink);color:#f4ead6;font:13px system-ui,sans-serif}',
    '.ed-drop{position:fixed;z-index:2147483500;pointer-events:none;background:var(--ed-gold);border-radius:3px}.ed-drop[hidden]{display:none}',
    'dialog.ed-shown{position:fixed!important;inset:16px 16px 84px!important;margin:auto!important;max-height:calc(100vh - 110px)!important;overflow:auto!important;z-index:2147482000!important;opacity:1!important;transform:none!important;box-shadow:0 0 0 100vmax rgba(20,15,10,.55)}',
    '.ed-lib{display:grid;grid-template-columns:1fr 1fr;gap:8px}.ed-lib .ed-choice{cursor:grab;touch-action:none;min-height:44px;align-items:center}',
    '.ed-layers,.ed-layers ul{list-style:none;margin:0;padding:0}.ed-layers ul{padding-left:16px;border-left:1px solid var(--ed-line)}.ed-layers summary{display:flex;cursor:pointer}.ed-layers summary::before{content:"▸";width:16px;padding-top:7px}.ed-layers details[open]>summary::before{content:"▾"}.ed-layers li>.ed-layer{margin-left:16px}',
    '.ed-layer{flex:1;display:flex;justify-content:space-between;gap:8px;min-width:0;text-align:left;font:13px/1.4 system-ui,sans-serif;padding:6px 8px;border:0;border-radius:6px;background:none;color:inherit;cursor:pointer}.ed-layer:hover{background:rgba(0,0,0,.07)}.ed-layer small{opacity:.7}',
    '.ed-design{width:min(320px,100vw)}.ed-crumbs{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 12px}.ed-crumbs button{font:12px system-ui,sans-serif;padding:3px 7px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink);cursor:pointer}.ed-crumbs [aria-current=true]{background:var(--ed-ink);color:#fff}',
    '.ed-agent{display:grid;gap:10px;align-content:start}.ed-agent p{margin:0}.ed-agent textarea{width:100%;box-sizing:border-box}.ed-agent-ask{font-weight:600}.ed-agent-said{white-space:pre-wrap;overflow-wrap:anywhere}.ed-agent-err:empty{display:none}.ed-agent-err{color:#a3261b!important}.ed-agent-here{display:flex;gap:8px;align-items:baseline}.ed-agent-files{list-style:none;margin:8px 0 0;padding:0;display:grid;gap:4px}.ed-agent-files li{display:flex;justify-content:space-between;gap:12px}.ed-agent-files code{overflow-wrap:anywhere}.ed-acts{display:flex;flex-wrap:wrap;gap:8px}',
    '.ed-group-d{border-top:1px solid var(--ed-line);padding:4px 0}.ed-group-d>summary{cursor:pointer;font-weight:600;padding:8px 0}',
    '.ed-slide{display:grid;grid-template-columns:84px 1fr 68px;gap:8px;align-items:center;margin:0 0 8px;font-size:13px}.ed-slide input{min-width:0;width:100%;box-sizing:border-box;accent-color:var(--ed-gold)}.ed-num{font:13px system-ui,sans-serif;padding:5px 6px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink)}',
    '.ed-seg{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 6px}.ed-seg button{flex:1;font:13px system-ui,sans-serif;padding:6px 8px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink);cursor:pointer}.ed-seg [aria-pressed=true]{background:var(--ed-ink);color:#fff}',
    '.ed-swatches{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.ed-swatches button[data-v],.ed-swatches input[type=color]{width:28px;height:28px;padding:0;border-radius:6px;border:1px solid var(--ed-line);cursor:pointer}.ed-swatches [aria-pressed=true]{outline:2px solid var(--ed-gold);outline-offset:2px}.ed-none{font:12px system-ui,sans-serif;padding:5px 8px;border:1px solid var(--ed-line);border-radius:6px;background:#fff;color:var(--ed-ink);cursor:pointer}',
    '.ed-device{position:fixed;inset:0;z-index:2147483640;display:flex;flex-direction:column;align-items:center;gap:10px;padding:10px;background:#2a2622;color:#f4ead6;font:14px system-ui,sans-serif}.ed-device p{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:0}.ed-device iframe{flex:1;max-width:100%;border:0;border-radius:14px;background:#fff}',
    '.ed-ov [hidden],.ed-item [hidden]{display:none!important}',
    '.ed-ai-run{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 8px}',
    '.ed-ai-render{border:1px solid var(--ed-line);border-radius:8px;padding:10px;background:#fff;margin:6px 0 12px;max-height:260px;overflow:auto}',
    '.ed-ai{position:fixed;margin:0;padding:0;box-sizing:border-box;right:16px;bottom:72px;z-index:2147483002;width:min(440px,calc(100vw - 16px));max-height:calc(100vh - 90px);display:flex;flex-direction:column;background:var(--ed-paper);color:var(--ed-ink);font:14px/1.4 system-ui,sans-serif;border-radius:12px;box-shadow:0 10px 40px rgba(0,0,0,.35)}',
    '.ed-ai__head{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--ed-line);cursor:move;touch-action:none;user-select:none}',
    '.ed-ai__head h2{font:600 15px system-ui,sans-serif;margin:0}',
    '.ed-ai__body{overflow:auto;padding:12px 14px}',
    '.ed-ai .ed-btn{color:var(--ed-ink);border-color:var(--ed-line);background:#fff}.ed-ai .ed-btn--gold{background:var(--ed-gold);border-color:var(--ed-gold)}',
    '.ed-ai .ed-select{width:100%;margin-bottom:4px}',
    '.ed-ai textarea[data-ai=html]{font:12px/1.45 ui-monospace,monospace}',
    '.ed-ai-settings{margin:0 0 12px;border:1px solid var(--ed-line);border-radius:8px;padding:6px 10px}.ed-ai-settings summary{cursor:pointer;font-weight:600}',
    '.ed-ai-target{display:block;font:12px ui-monospace,monospace;background:#fff;border:1px solid var(--ed-line);border-radius:6px;padding:5px 7px;overflow-wrap:anywhere}',
    '.ed-ai-quick{grid-template-columns:repeat(auto-fill,minmax(90px,1fr));margin:0 0 12px}',
    '.ed-on .ed-ai-on{outline:2px solid #3a7bd5!important;outline-offset:3px}',
    '.ed-ai [hidden]{display:none!important}',
    '.ed-picking,.ed-picking *{cursor:crosshair!important}',
    '.ed-on [data-e-canvas]:empty{display:grid;place-items:center;min-height:55vh;margin:16px;border:2px dashed var(--ed-gold);border-radius:12px;cursor:pointer;background:rgba(255,236,190,.15)}',
    '.ed-on [data-e-canvas]:empty::before{content:"Empty canvas \\2014  click to build this page with AI or a starter kit";font:16px system-ui,sans-serif;color:#8a6420}',
    '@media (max-width:700px){body{padding-bottom:170px}.ed-status{order:9;flex-basis:100%}.ed-end{margin-left:0}.ed-drawer{top:auto;left:0;width:auto;height:52vh;border-radius:14px 14px 0 0;box-shadow:0 -6px 24px rgba(0,0,0,.25)}.ed-ai{left:8px;right:8px;bottom:8px;width:auto;max-height:70vh}}'
  ].join('\n');
  document.head.append(h('style', { 'data-ed-ui': '', textContent: css }));

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
