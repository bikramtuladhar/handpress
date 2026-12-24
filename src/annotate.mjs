/**
 * Adds the keys the editor edits by. Run it once over your pages, and again whenever you
 * hand-edit HTML: existing keys are never renumbered.
 *
 *   node annotate.mjs "*.html" --global "header, footer"
 *
 *   data-e="t12"   a block of text, edited in place
 *   data-e="m12"   an image
 *   data-e="i12"   an item of a repeating list that is not itself text
 *   data-e-list    a container whose children can be duplicated, moved and deleted
 *   data-e-canvas  an area to build in, keyed and a list even when empty: add it, or leave <main> empty
 *
 * Keys inside --global blocks (the header and footer repeated on every page) start with "g"
 * and line up across pages, so editing one updates all of them.
 *
 * Shared components: mark any element data-component="name" (lowercase, a-z 0-9 -). Keys inside
 * it are "name.t1", "name.m2"…, numbered from 1 within each copy, so every copy of the component,
 * on any page and any number of times on one page, carries the same keys; the editor applies an
 * edit to one copy to all of them. syncComponents() makes copies that drifted apart identical.
 *
 * Output is written with the same HTML serializer browsers use, so later editor saves produce
 * clean diffs instead of reformatting the whole file.
 */
import fs from 'node:fs';
import { parse, parseFragment, serialize, serializeOuter } from 'parse5';

const SKIP = new Set(['script', 'style', 'svg', 'template', 'noscript', 'select', 'textarea', 'iframe', 'input', 'math', 'video', 'audio']);
const INLINE = new Set(['a', 'abbr', 'b', 'br', 'cite', 'code', 'em', 'i', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'wbr', 'svg']);
const LISTABLE = new Set(['ul', 'ol', 'div', 'section', 'tbody', 'article', 'aside', 'dl', 'nav']);
const WRAPPER = new Set(['div', 'section', 'article']);

const kids = el => (el.childNodes || []).filter(n => n.tagName);
const attr = (el, name) => el.attrs?.find(a => a.name === name)?.value;
const setAttr = (el, name, value) => { if (attr(el, name) === undefined) el.attrs.push({ name, value }); };
const firstClass = el => (attr(el, 'class') || '').trim().split(/\s+/)[0];
const isText = n => n.nodeName === '#text' && n.value.trim();
const inlineOnly = el => kids(el).every(k => INLINE.has(k.tagName) && (k.tagName === 'svg' || inlineOnly(k)));
const hasText = el => (el.childNodes || []).some(n => isText(n) || (n.tagName && n.tagName !== 'svg' && hasText(n)));

/** Enough of a CSS selector to name shared blocks: "footer", "#menu", ".site-header", "header.top". */
function matches(el, selector) {
  const m = /^([a-z0-9]+)?(?:#([\w-]+))?(?:\.([\w-]+))?$/i.exec(selector.trim());
  if (!m) return false;
  const [, tag, id, cls] = m;
  if (tag && el.tagName !== tag.toLowerCase()) return false;
  if (id && attr(el, 'id') !== id) return false;
  if (cls && !(attr(el, 'class') || '').split(/\s+/).includes(cls)) return false;
  return !!(tag || id || cls);
}

const COMP_KEY = /^([a-z][a-z0-9-]*)\.([tmi])(\d+)$/;
const COMP_NAME = /^[a-z][a-z0-9-]*$/;
// A copy's outer element may carry a key of the page it sits in (an item of a list there); that key
// is the page's, not the component's, so copies are compared and copied without it.
// aria-current marks the page a nav is on, so it differs between copies by design.
const rootless = html => html.replace(/^(<[^>]*?)\s+data-e="(?![a-z][a-z0-9-]*\.)[^"]*"/, '$1').replace(/\s+aria-current="[^"]*"/g, '');
function componentName(el) {
  const v = attr(el, 'data-component');
  if (v === undefined) return null;
  if (!COMP_NAME.test(v)) throw new Error(`data-component="${v}": use lowercase letters, digits and dashes, starting with a letter`);
  return v;
}

function isUnit(el) {
  if (!inlineOnly(el) || !hasText(el)) return false;
  // Several inline children and no loose text (e.g. <h1><span>A</span> <span>B</span></h1>):
  // key each child instead, so they can be edited separately.
  return el.childNodes.some(isText) || kids(el).length < 2;
}

export function annotate(html, { globals = [] } = {}) {
  const doc = parse(html);
  const body = kids(kids(doc).find(n => n.tagName === 'html')).find(n => n.tagName === 'body');
  const all = [];
  (function collect(el) { all.push(el); if (!SKIP.has(el.tagName)) kids(el).forEach(collect); })(body);
  const max = { '': 0, g: 0 };
  all.forEach(el => {
    const m = /^(g?)[tmi](\d+)$/.exec(attr(el, 'data-e') || '');
    if (m) max[m[1]] = Math.max(max[m[1]], +m[2]);
  });
  const key = (el, kind, g) => setAttr(el, 'data-e', g + kind + (max[g] = (max[g] || 0) + 1));

  (function walk(el, g) {
    if (SKIP.has(el.tagName)) return;
    if (globals.some(sel => matches(el, sel))) g = 'g';
    const comp = componentName(el);
    if (comp) {                       // numbering restarts in each copy, after the keys it already has
      g = comp + '.';
      max[g] = 0;
      (function scan(n) {
        const m = COMP_KEY.exec(attr(n, 'data-e') || '');
        if (m && m[1] === comp) max[g] = Math.max(max[g], +m[3]);
        if (!SKIP.has(n.tagName)) kids(n).forEach(scan);
      })(el);
    }
    if (el.tagName === 'img') return key(el, 'm', g);
    if (el !== body && isUnit(el)) return key(el, 't', g);
    const ch = kids(el).filter(k => !SKIP.has(k.tagName));
    // <main>: its sections can be added, copied, moved and removed like any other list. An empty
    // one is a canvas, so there is something to build in.
    if (el.tagName === 'main' && !ch.length) setAttr(el, 'data-e-canvas', '');
    const canvas = attr(el, 'data-e-canvas') !== undefined;
    const list = canvas || (el.tagName === 'main' && ch.length > 0) || LISTABLE.has(el.tagName) && ch.length >= 2 &&
      ch.every(k => k.tagName === ch[0].tagName && !SKIP.has(k.tagName) &&
        (!WRAPPER.has(k.tagName) || firstClass(k) === firstClass(ch[0]))); // layout wrappers must also share a class
    ch.forEach(k => walk(k, g));
    // A link with no words of its own (an icon) still needs a key: its address is content.
    if (el.tagName === 'a' && attr(el, 'href') !== undefined && !ch.length) return key(el, 'i', g);
    if (list) {
      setAttr(el, 'data-e-list', '');
      ch.forEach(k => key(k, 'i', g)); // no-op for children already keyed as text or image
    }
    if (canvas) key(el, 'i', g);
  })(body, '');
  return serialize(doc);
}

/**
 * Shared components across pages: { name: [{ file, html }] } for every copy, in file order.
 * `from` (a file name) makes every copy of each component a copy of the first one in that file;
 * without it, the first copy found is the reference. Returns { files: { file: html }, drift: { name: n } }
 * where drift counts the copies that differed (and, with write, were replaced).
 */
export function syncComponents(pages, { from = null, write = false, only = null } = {}) {
  const docs = Object.fromEntries(Object.entries(pages).map(([f, html]) => [f, parse(html)]));
  const order = Object.keys(docs);
  if (from) { if (!docs[from]) throw new Error(from + ' is not among the pages'); order.splice(order.indexOf(from), 1); order.unshift(from); }
  const copies = {};
  for (const f of order) {
    (function find(n) {
      const name = n.tagName && componentName(n);
      if (name && (!only || only.includes(name))) (copies[name] ||= []).push({ f, n });
      (n.childNodes || []).forEach(find);
      if (n.content) find(n.content);
    })(docs[f]);
  }
  const drift = {}, changed = new Set();
  for (const [name, list] of Object.entries(copies)) {
    const ref = rootless(serializeOuter(list[0].n));
    for (const { f, n } of list.slice(1)) {
      if (rootless(serializeOuter(n)) === ref) continue;
      drift[name] = (drift[name] || 0) + 1;
      if (!write) continue;
      const parent = n.parentNode;
      const fresh = parseFragment(parent, ref).childNodes.filter(c => c.tagName)[0];
      const own = attr(n, 'data-e');               // the copy's place in its page keeps its own key
      if (own !== undefined) fresh.attrs.push({ name: 'data-e', value: own });
      const current = new Set();                   // and its own "you are here" links
      (function mark(x) { if (x.tagName === 'a' && attr(x, 'aria-current') !== undefined) current.add(attr(x, 'href')); (x.childNodes || []).forEach(mark); })(n);
      (function setCurrent(x) {
        if (x.tagName === 'a' && current.has(attr(x, 'href')) && attr(x, 'aria-current') === undefined) x.attrs.push({ name: 'aria-current', value: 'page' });
        (x.childNodes || []).forEach(setCurrent);
      })(fresh);
      fresh.parentNode = parent;
      parent.childNodes[parent.childNodes.indexOf(n)] = fresh;
      changed.add(f);
    }
  }
  const files = {};
  for (const f of changed) files[f] = serialize(docs[f]);
  return { files, drift, names: Object.fromEntries(Object.entries(copies).map(([k, v]) => [k, v.length])) };
}

if (typeof process !== 'undefined' && import.meta.url === `file://${process.argv?.[1]}`) {
  const args = process.argv.slice(2);
  const gi = args.indexOf('--global');
  const globals = gi < 0 ? [] : (args[gi + 1] || '').split(',').map(s => s.trim()).filter(Boolean);
  const patterns = gi < 0 ? args : args.slice(0, gi);
  const files = patterns.flatMap(a => (a.includes('*') ? fs.globSync(a) : [a]));
  if (!files.length) {
    console.error('usage: node annotate.mjs "*.html" [--global "header.site-header, footer"]');
    process.exit(1);
  }
  for (const f of files) {
    const out = annotate(fs.readFileSync(f, 'utf8'), { globals });
    if (annotate(out, { globals }) !== out) throw new Error(`${f}: annotate is not idempotent — please report this`);
    fs.writeFileSync(f, out);
    console.log(f, (out.match(/data-e="/g) || []).length, 'keys,', (out.match(/data-e-list/g) || []).length, 'lists');
  }
}
