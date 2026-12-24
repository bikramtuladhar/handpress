/**
 * AI for the editor, relayed by the back end: GET /api/ai?provider=… lists models, POST /api/ai asks.
 *
 * Why relay at all: most providers refuse calls made straight from a web page (no CORS), and a key
 * kept as a Worker secret never reaches a browser. Signed-in editors only (see worker.js).
 *
 * A key comes from the Worker's secrets (shared by every editor) or, when there is none, from the
 * editor's own browser with each request; that one is passed on and never stored or logged.
 */
const fail = (status, message) => Object.assign(new Error(message), { status });
const bearer = key => ({ authorization: `Bearer ${key}` });
const freeFirst = list => list.sort((a, b) => b.free - a.free || a.name.localeCompare(b.name));
const plain = d => (d.data || []).map(m => ({ id: m.id.replace(/^models\//, ''), name: m.display_name || m.name || m.id, free: false }));

export const PROVIDERS = {
  opencode: {
    base: 'https://opencode.ai/inference/openai/v1', secret: 'OPENCODE_API_KEY', headers: bearer,
    // models.dev is the catalogue opencode reads: it says what is free, what is retired, and which
    // models speak another API than /chat/completions (those carry provider.npm). Free ones are left
    // out: opencode only answers those inside its own app.
    models: async () => {
      const d = await (await fetch('https://models.dev/api.json', { cf: { cacheTtl: 3600 } })).json();
      return freeFirst(Object.values(d.opencode?.models || {})
        .filter(m => m.status !== 'deprecated' && [undefined, '@ai-sdk/openai-compatible'].includes(m.provider?.npm) && (m.modalities?.output || ['text']).includes('text'))
        .map(m => ({ id: m.id, name: m.name || m.id, free: !!m.cost && !+m.cost.input && !+m.cost.output })).filter(m => !m.free));
    }
  },
  openrouter: {
    base: 'https://openrouter.ai/api/v1', secret: 'OPENROUTER_API_KEY', headers: bearer,
    pick: d => freeFirst((d.data || []).map(m => ({ id: m.id, name: m.name || m.id, free: /:free$/.test(m.id) || m.id === 'openrouter/free' })))
  },
  anthropic: {
    base: 'https://api.anthropic.com/v1', secret: 'ANTHROPIC_API_KEY',
    headers: key => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
    ask: q => ['/messages', { model: q.model, max_tokens: q.maxTokens, system: q.system, messages: [{ role: 'user', content: q.user }] }],
    read: d => {
      if (d.stop_reason === 'refusal') throw fail(422, 'The model declined this request. Reword it, or pick another model.');
      return (d.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    }
  },
  openai: {
    base: 'https://api.openai.com/v1', secret: 'OPENAI_API_KEY', headers: bearer, limit: 'max_completion_tokens',
    pick: d => plain(d).filter(m => /^(gpt|o\d|chat)/.test(m.id) && !/audio|realtime|image|tts|transcribe|search|embedding|instruct/.test(m.id))
  },
  gemini: {
    base: 'https://generativelanguage.googleapis.com/v1beta/openai', secret: 'GEMINI_API_KEY', headers: bearer,
    pick: d => plain(d).filter(m => /^gemini/.test(m.id) && !/embedding|image|tts|audio|live/.test(m.id))
  },
  groq: {
    base: 'https://api.groq.com/openai/v1', secret: 'GROQ_API_KEY', headers: bearer,
    pick: d => plain(d).filter(m => !/whisper|tts|guard/.test(m.id))
  }
};
// Workers AI needs no key, only `"ai": { "binding": "AI" }` in the Worker's config.
const hasWorkersAi = env => !!env.AI?.run;

/** For /api/config: which providers the relay offers, and which already have a key on the server. */
export const aiInfo = env => ({
  ids: [...Object.keys(PROVIDERS), ...(hasWorkersAi(env) ? ['cloudflare'] : [])],
  keys: [...Object.keys(PROVIDERS).filter(id => env[PROVIDERS[id].secret]), ...(hasWorkersAi(env) ? ['cloudflare'] : [])]
});

async function call(url, init) {
  let r;
  try { r = await fetch(url, init); } catch { throw fail(502, 'The AI provider could not be reached. Try again.'); }
  const d = await r.json().catch(() => ({}));
  if (r.ok) return d;
  const said = String((Array.isArray(d) ? d[0] : d)?.error?.message || d.message || '').slice(0, 300);
  // 401 would read as "signed out" to the editor, so the provider's own refusals get other codes.
  if (r.status === 401 || r.status === 403) throw fail(424, `The provider rejected the API key. ${said}`.trim());
  if (r.status === 402) throw fail(402, `This model needs credit. Pick a free one. ${said}`.trim());
  if (r.status === 429) throw fail(429, `Limit reached for this model. Wait, or pick another. ${said}`.trim());
  throw fail(502, said || `The AI provider answered ${r.status}.`);
}

export async function aiModels(env, id, key) {
  if (id === 'cloudflare' && hasWorkersAi(env)) {
    const list = env.AI.models ? await env.AI.models({ task: 'Text Generation', per_page: 100 }) : [];
    return list.map(m => ({ id: m.name, name: m.name.replace(/^@\w+\//, ''), free: false }));
  }
  const p = Object.hasOwn(PROVIDERS, id) && PROVIDERS[id];
  if (!p) throw fail(400, 'Unknown AI provider');
  if (p.models) return p.models();
  key = env[p.secret] || key;
  if (!key && id !== 'openrouter') return [];            // they list models to key holders only
  return (p.pick || plain)(await call(p.base + '/models?limit=200', { headers: key ? p.headers(key) : {} }));
}

export async function aiAsk(env, body, key) {
  const q = { provider: body.provider, model: String(body.model || ''), system: String(body.system || ''), user: String(body.user || ''), json: !!body.json,
    maxTokens: Math.min(16000, Math.max(256, +body.maxTokens || 4000)) };
  if (!/^[@\w][\w.:/@-]{0,120}$/.test(q.model)) throw fail(400, 'Choose a model first.');
  if (!q.user) throw fail(400, 'Nothing to ask');
  if (q.system.length + q.user.length > 200_000) throw fail(413, 'That block is too big for the AI. Pick a smaller one.');
  const messages = [{ role: 'system', content: q.system }, { role: 'user', content: q.user }];

  if (q.provider === 'cloudflare' && hasWorkersAi(env)) {
    const d = await env.AI.run(q.model, { messages, max_tokens: Math.min(q.maxTokens, 4096) }).catch(e => { throw fail(502, `Workers AI: ${e.message}`); });
    return textOr(typeof d.response === 'object' && d.response ? JSON.stringify(d.response) : d.response || d.choices?.[0]?.message?.content);
  }
  const p = Object.hasOwn(PROVIDERS, q.provider) && PROVIDERS[q.provider];
  if (!p) throw fail(400, 'Unknown AI provider');
  key = env[p.secret] || key;
  if (!key) throw fail(424, 'This provider needs an API key. Add one under “Model & key”.');
  const [path, payload] = p.ask ? p.ask(q) : ['/chat/completions', {
    model: q.model, messages, [p.limit || 'max_tokens']: q.maxTokens, ...(q.json ? { response_format: { type: 'json_object' } } : {})
  }];
  const d = await call(p.base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...p.headers(key) }, body: JSON.stringify(payload) });
  return textOr(p.read ? p.read(d) : d.choices?.[0]?.message?.content);
}
const textOr = t => { if (!t) throw fail(502, 'The model returned nothing. Try again, or pick another model.'); return String(t); };
