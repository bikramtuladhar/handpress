/**
 * The three tools the Agent panel can work with, each its maker's own program, unmodified, in the Linux
 * that runs in this browser. The owner signs in to Claude Code on its own screen, in any way it offers, to Codex
 * with their own ChatGPT plan ("Continue with ChatGPT", kept by the helper, or Codex's own sign-in), and to opencode
 * with their opencode account, if they want more than its free models.
 *
 * ask() runs one request; with talk it can only read. What the tool does on the way goes to on.step, what it says to on.said, on.session is the chat's own name in the
 * tool, on.touched means that files may have changed, and it ends with { answer, bad, gone }. gone: the tool no longer has this chat, so it must be told again.
 * list() gives the models the tool itself offers this account: { id, name, about }, the first being its own choice.
 */
const text = new TextDecoder(), bytes = new TextEncoder();
const parsed = l => { try { return JSON.parse(l); } catch { return null; } };
const local = p => String(p || '').replace(/^\/work\//, '');
const NPM = 'https://registry.npmjs.org/';
const HOME = '/data/owner', PORT = 4096;

export function makeTools({ conf, spawn, run, helper }) {
  const pretend = conf.test && !conf.test.accounts;         // most tests skip the sign-ins
  const bin = t => `/data/${t.id}/${t.version}`;
  // One program run: its input, its lines, how it ended. The input can also be a talk: a function that gets a way to send.
  async function follow(me, file, args, o, input, line) {
    const p = me.proc = await spawn(file, args, { pty: false, cwd: '/work', ...o });
    if (me.stop) p.kill('SIGTERM');
    let err = '', buf = '';
    const errs = p.stderr.pipeTo(new WritableStream({ write(b) { err += text.decode(b); } })).catch(() => {});
    const outs = p.stdout.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({ write(s) { buf += s; const ls = buf.split('\n'); buf = ls.pop(); ls.forEach(line); } })).catch(() => {});
    const w = p.stdin.getWriter(), send = t => w.write(bytes.encode(t));
    if (typeof input === 'function') { await Promise.race([input(send), p.ended]); await w.close().catch(() => {}); } else { await send(input); await w.close(); }
    const end = await p.ended; await Promise.all([errs, outs]);
    if (buf) line(buf);
    return { code: end.code, err };
  }

  // Asks a tool for its models. It stops for a request (hush), so that two of them never run at once.
  const look = async (t, args, input, line) => { const me = t.looking = {}; const late = setTimeout(() => { me.stop = true; me.proc?.kill('SIGTERM'); }, 60000); try { await follow(me, t.main.split('/').pop(), args, { env: t.vars }, input, line); } finally { clearTimeout(late); if (t.looking === me) t.looking = null; } };
  const hush = t => { if (t.looking) { t.looking.stop = true; t.looking.proc?.kill('SIGTERM'); } };

  const claude = {
    id: 'claude', name: 'Claude Code', by: 'Claude', maker: 'Anthropic', plan: 'Your own Claude account', size: 165,
    version: '2.1.358', bytes: 165077512, url: v => `${NPM}@anthropic-ai/claude-code-linux-arm64-musl/-/claude-code-linux-arm64-musl-${v}.tgz`,
    strip: 1, main: 'claude', take: { 'package/claude': 'a2230d0f55f27861ab333ed08f6ca78b995e67e7834e4de0f19c07c3f909ae96' },
    signIn: 'own', legal: 'https://code.claude.com/docs/en/legal-and-compliance', how: 'You can read, search, edit and write files. You have no shell.',
    env: t => ({ PATH: `${bin(t)}:/usr/bin:/bin`, HOME, CLAUDE_CONFIG_DIR: HOME + '/.claude', LANG: 'C.UTF-8', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...(conf.test ? { ANTHROPIC_BASE_URL: conf.test.api, ANTHROPIC_API_KEY: 'pretend' } : {}) }),
    async signedIn() {
      let r;
      for (let i = 0; i < 2; i++) {
        r = await run('claude', ['auth', 'status'], { env: this.vars });
        const s = parsed(r.stdout); if (s) return s.loggedIn === true;      // no clear answer: ask once more, do not make the owner sign in for it
      }
      throw new Error('Claude Code did not say whether you are signed in. ' + r.out.slice(-200));
    },
    // Its own sign-in screen, as it ships. It gets no tools there: it is only for signing in.
    // Remote Control is off: nothing here is to be driven from another device.
    login: ['/login', '--settings', '{"disableRemoteControl":true}', '--setting-sources', 'user', '--strict-mcp-config', '--tools', ''],
    // Changes when a sign-in was stored, whichever way was chosen. Only dates, sizes and a count: Handpress does not read the sign-in itself.
    async mark() { return (await run('sh', ['-c', 'cd "$CLAUDE_CONFIG_DIR" && { stat -c "%n %Y %s" .credentials.json settings.json; grep -cE "primaryApiKey|accountUuid" .claude.json; } 2>/dev/null'], { env: this.vars })).stdout; },
    // Claude Code's own settings file, where its set-up for cloud providers writes, too.
    async setEnv(env) {
      const old = parsed((await run('sh', ['-c', 'cat "$CLAUDE_CONFIG_DIR/settings.json" 2>/dev/null'], { env: this.vars })).stdout) || {};
      if (env) old.env = env; else delete old.env;
      const p = await spawn('sh', ['-c', 'umask 077; cat > "$CLAUDE_CONFIG_DIR/settings.new" && mv "$CLAUDE_CONFIG_DIR/settings.new" "$CLAUDE_CONFIG_DIR/settings.json"'], { pty: false, env: this.vars });
      p.stdout.cancel(); p.stderr.cancel();
      const w = p.stdin.getWriter(); await w.write(bytes.encode(JSON.stringify(old, null, 2))); await w.close();
      if ((await p.ended).code) throw new Error('Claude Code’s settings could not be written.');
    },
    async signOut() { await run('claude', ['auth', 'logout'], { env: this.vars }); await this.setEnv(null); },
    forget(id) { return run('sh', ['-c', `rm -f ${HOME}/.claude/projects/*/${id}.jsonl`]); },
    async list() {
      let got = null;
      await look(this, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--setting-sources', 'user'],
        JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n', l => { got = parsed(l)?.response?.response?.models || got; });
      return (got || []).filter(m => m.value).map(m => ({ id: m.value === 'default' ? '' : m.value, name: m.value === 'default' ? 'Default' : m.displayName || m.value, about: String(m.description || '').replace(/ · \$.*$/, '') }));
    },
    async ask({ prompt, rules, session, model, talk, me, on }) {
      hush(this);
      const STEP = { Read: 'Reading', Edit: 'Changing', Write: 'Writing', Glob: 'Looking for files', Grep: 'Searching the site' }, edits = new Set(), may = talk ? 'Read,Glob,Grep' : 'Read,Edit,Write,Glob,Grep';
      let answer = '', bad = '', saying = '';
      const end = await follow(me, 'claude', ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
        '--strict-mcp-config', '--setting-sources', 'user', '--settings', '{"cleanupPeriodDays":3650,"disableRemoteControl":true}', '--append-system-prompt', rules,
        '--tools', may, '--allowedTools', may, ...(talk ? ['--include-partial-messages'] : []), ...(model ? ['--model', model] : []), '--disallowedTools', 'Read(//data/**),Edit(//data/**),Read(//proc/**),Read(//home/**),Read(//root/**)',
        ...(session ? ['--resume', session] : [])], { env: this.vars }, prompt, l => {
        const e = parsed(l); if (!e) return;
        if (e.session_id && !/No conversation found/.test(JSON.stringify(e.errors || e.result || ''))) on.session(e.session_id);
        if (e.type === 'stream_event') {
          if (e.event?.type === 'message_start') saying = '';
          if (e.event?.delta?.type === 'text_delta') on.said(saying += e.event.delta.text);
        }
        if (e.type === 'assistant') for (const c of e.message?.content || []) {
          if (c.type === 'tool_use' && /^(Edit|Write)$/.test(c.name)) edits.add(c.id);
          if (c.type === 'tool_use') { const f = local(c.input?.file_path); on.step((STEP[c.name] || 'Working') + (f && STEP[c.name] ? ' ' + f : '')); }
          else if (c.type === 'text' && c.text.trim()) on.said(c.text);
        }
        if (e.type === 'user' && Array.isArray(e.message?.content)) for (const c of e.message.content) if (c.type === 'tool_result' && !c.is_error && edits.has(c.tool_use_id)) on.touched();
        if (e.type === 'result') { answer = e.result || ''; if (e.is_error) bad = answer || 'Claude stopped before it finished.'; }
      });
      return finish(this, end, answer, bad, session && /No conversation found/i.test(end.err + bad));
    }
  };

  // Codex works with shell commands. Its own sandbox (bwrap) runs them: they see the site's copy and the system's
  // programs, not the sign-in, and have no network.
  const codex = {
    id: 'codex', name: 'Codex', by: 'Codex', maker: 'OpenAI', plan: 'Your ChatGPT plan', size: 166,
    version: '0.180.0', bytes: 165824016, url: v => `${NPM}@openai/codex/-/codex-${v}-linux-arm64.tgz`,
    strip: 3, main: 'bin/codex', take: Object.fromEntries(Object.entries({
      'bin/codex': 'd18547f82cd1c96d6610efd397cf313a64da3803bc2ee037fe20002ff65d624e',
      'bin/codex-code-mode-host': '5b04ca9d454276596cfe9eae0b86122f6ce48cf999162dd72de374df59745773',
      'codex-resources/bwrap': '57eb29cd8959f47ebf021e5fce49f1a154f60e8a8470f6f17a7226d32d044115',
      'codex-path/rg': 'f2d163ba909715818890c754b4faef6cff0d67025b503577a4700f8177b8dc12',
      'codex-package.json': '21fb18a7cbf41ac1d35cd1c61b31ad48609dfef162685ed3f490a407c04d6bb9'
    }).map(([f, sum]) => ['package/vendor/aarch64-unknown-linux-musl/' + f, sum])),
    signIn: 'chatgpt', legal: 'https://openai.com/policies/terms-of-use/', how: 'You can read, search and edit files, also with a shell that has the usual small Linux tools and rg. It has no network, and no npm, node or git.',
    env: t => ({ PATH: `${bin(t)}/bin:${bin(t)}/codex-path:/usr/bin:/bin`, HOME, CODEX_HOME: HOME + '/.codex', LANG: 'C.UTF-8', ...(pretend ? { PRETEND_KEY: 'pretend' } : {}) }),
    async prepare() {
      const toml = `default_permissions = "site"
approval_policy = "never"
web_search = "disabled"
check_for_update_on_startup = false
${pretend ? `model_provider = "pretend"
[model_providers.pretend]
name = "pretend"
base_url = "${conf.test.api}/v1"
wire_api = "responses"
env_key = "PRETEND_KEY"
` : 'forced_login_method = "chatgpt"\n'}[shell_environment_policy]
ignore_default_excludes = false
exclude = ["ACCESS_TOKEN"]
[permissions.site.filesystem]
":minimal" = "read"
"/data/codex" = "read"
"/work" = "write"
[permissions.site.network]
enabled = false
[permissions.look.filesystem]
":minimal" = "read"
"/data/codex" = "read"
"/work" = "read"
[permissions.look.network]
enabled = false
[analytics]
enabled = false
[features]
shell_snapshot = false
`;                                                     // a snapshot would sit beside the sign-in, where commands cannot read it. Nor do they get the sign-in in their environment.
      await run('sh', ['-c', 'mkdir -p "$CODEX_HOME" && printf %s "$TOML" > "$CODEX_HOME/config.toml"'], { env: { ...this.vars, TOML: toml } });
    },
    // onPlan: signed in with "Continue with ChatGPT". Codex's own sign-in stays as the other way.
    async signedIn() {
      this.state = await helper('status'); this.onPlan = this.state.signedIn;
      return this.onPlan || (await run('codex', ['login', 'status'], { env: this.vars })).exitCode === 0;
    },
    async signOut() {
      const was = this.onPlan ? await helper('out') : null; this.onPlan = false;
      if (!was) await run('codex', ['logout'], { env: this.vars });
      return was && !was.ended ? 'You are signed out here, but OpenAI could not be told. You can also remove Handpress in ChatGPT’s settings.' : '';
    },
    forget(id) { return run('sh', ['-c', `find ${HOME}/.codex/sessions -name '*${id}.jsonl' -exec rm -f {} +`]); },
    async list() {
      if (this.onPlan) return (await helper('models')).models;
      let all = '';
      await look(this, ['debug', 'models'], '', l => { all += l + '\n'; });
      const got = (parsed(all)?.models || []).filter(m => m.visibility === 'list').sort((a, b) => a.priority - b.priority).map(m => ({ id: m.slug, name: m.display_name || m.slug, about: m.description || '' }));
      return got.length ? [{ id: '', name: 'Default', about: 'Codex picks its recommended model.' }, ...got] : [];
    },
    // On the plan, Codex runs as OpenAI describes it for apps: its app-server, with the owner's access token.
    async askPlan({ prompt, rules, session, model, talk, me, on }) {
      const { token } = await helper('token'), P = 'model_providers.openai_chatgpt_plan.', id = 'openai_chatgpt_plan';
      if (!this.models) this.models = (await helper('models')).models;
      model = this.models.find(m => m.id === model)?.id || this.models[0]?.id;
      if (!model) return { bad: 'OpenAI offers no model for your ChatGPT plan right now.' };
      if (me.stop) return {};
      let answer = '', bad = '', manage = false, gone = false, over, n = 0, send; const texts = {}, waits = {}, finished = new Promise(ok => { over = ok; });
      const ask = (method, params) => new Promise((ok, no) => { waits[++n] = { ok, no }; send(JSON.stringify({ id: n, method, params }) + '\n').catch(no); });
      const set = { model, modelProvider: id, cwd: '/work', approvalPolicy: 'never', developerInstructions: rules };
      const end = await follow(me, 'codex', ['app-server', '--listen', 'stdio://', ...Object.entries({
        model_provider: id, [P + 'name']: 'ChatGPT plan', [P + 'base_url']: conf.test ? conf.test.api + '/v1' : 'https://api.openai.com/v1', [P + 'env_key']: 'ACCESS_TOKEN', [P + 'wire_api']: 'responses',
        [P + 'requires_openai_auth']: false, [P + 'supports_websockets']: false, default_permissions: talk ? 'look' : 'site' }).flatMap(([k, v]) => ['-c', `${k}=${JSON.stringify(v)}`])], { env: { ...this.vars, ACCESS_TOKEN: token } }, async go => {
        send = go;
        try {
          await ask('initialize', { clientInfo: { name: 'Handpress', title: 'Handpress', version: conf.version }, capabilities: null });
          await send(JSON.stringify({ method: 'initialized' }) + '\n');
          let r; try { r = await (session ? ask('thread/resume', { threadId: session, ...set }) : ask('thread/start', set)); } catch (e) { gone = !!session && /not found|no rollout/i.test(e.message); throw e; }
          on.session(r.thread.id);
          await ask('turn/start', { threadId: r.thread.id, input: [{ type: 'text', text: prompt, text_elements: [] }] });
          await finished;
        } catch (e) { bad ||= e.message; }
      }, l => {
        const m = parsed(l), p = m?.params, i = p?.item; if (!m) return;
        if (m.method && m.id !== undefined) return void send(JSON.stringify({ id: m.id, error: { code: -32601, message: 'Nobody can answer here.' } }) + '\n').catch(() => {});
        if (m.id !== undefined) { const w = waits[m.id]; delete waits[m.id]; return void (m.error ? w?.no(new Error(m.error.message || 'Codex refused the request.')) : w?.ok(m.result)); }
        if (m.method === 'item/started' && i.type === 'commandExecution') on.step(this.doing(i.command));
        if (m.method === 'item/started' && i.type === 'fileChange') on.step('Changing ' + (i.changes || []).map(c => local(c.path)).join(', '));
        if (m.method === 'item/completed' && (i.type === 'commandExecution' || i.type === 'fileChange')) on.touched();
        if (talk && m.method === 'item/agentMessage/delta') on.said(texts[p.itemId] = (texts[p.itemId] || '') + p.delta);
        if (m.method === 'item/completed' && i.type === 'agentMessage') { answer = i.text || ''; on.said(answer); }
        if (m.method === 'turn/completed') {
          const e = p.turn.error, all = e ? `${e.message} ${e.additionalDetails || ''}` : '';
          if (p.turn.status !== 'completed') bad = e?.message || 'Codex stopped before it finished.';
          manage = e?.codexErrorInfo === 'usageLimitExceeded' || (e?.codexErrorInfo !== 'contextWindowExceeded' && /usage_limit_exceeded|\b429\b|limit\b[^.]*\b(reached|exceeded)|(reached|exceeded)[^.]*\blimit/i.test(all.replace(/retry limit/, '')));      // Codex passes on OpenAI's sentence or a 429, not its code
          if (manage) bad = 'Usage limit reached. It can be the limit of your ChatGPT plan, or the one you set for Handpress.';
          else if (/not_eligible|\b403\b/.test(all)) bad = `OpenAI does not let this account use its ChatGPT plan here. It said: “${(e.message || '').replace(/^unexpected status 403 Forbidden: /, '').replace(/,? url: [^]*$/, '').slice(0, 200)}” Plus and Pro plans can be used in most places. You can also sign out and use Codex’s own sign-in.`;
          else if (/usage_unavailable|user_unavailable/.test(all)) bad = 'OpenAI could not check your plan right now. Try again in a few minutes.';
          else if (e?.codexErrorInfo === 'unauthorized' || /\b401\b|invalid_user/.test(all)) bad = 'OpenAI did not accept your sign-in (401).';
          over();
        }
      });
      return { ...finish(this, end, answer, bad, gone), manage };
    },
    doing: c => /\b(sed -i|apply_patch|tee|cat >|>)/.test(c) ? 'Changing files' : /\b(rg|grep|find|ls)\b/.test(c) ? 'Searching the site' : 'Reading the site’s files',
    async ask(o) {
      const { prompt, rules, session, model, talk, me, on } = o;
      hush(this);
      if (this.onPlan) return this.askPlan(o);
      let answer = '', bad = '';                             // the permissions are said each time: a resumed chat keeps its last ones
      const end = await follow(me, 'codex', ['exec', '--json', '--skip-git-repo-check', '-c', `default_permissions="${talk ? 'look' : 'site'}"`, ...(model ? ['-c', 'model=' + JSON.stringify(model)] : []), '-c', 'developer_instructions=' + JSON.stringify(rules), ...(session ? ['resume', session] : []), '-'], { env: this.vars }, prompt, l => {
        const e = parsed(l), i = e?.item; if (!e) return;
        if (e.type === 'thread.started') on.session(e.thread_id);
        if (e.type === 'item.started' && i.type === 'command_execution') on.step(this.doing(i.command));
        if (e.type === 'item.started' && i.type === 'file_change') on.step('Changing ' + (i.changes || []).map(c => local(c.path)).join(', '));
        if (e.type === 'item.completed' && (i.type === 'command_execution' || i.type === 'file_change')) on.touched();
        if (e.type === 'item.completed' && i.type === 'agent_message') { answer = i.text || ''; on.said(answer); }
        if (e.type === 'turn.failed') bad = e.error?.message || 'Codex stopped before it finished.';
      });
      return finish(this, end, answer, bad, session && /no rollout found|thread\/resume failed/i.test(end.err));
    }
  };

  // opencode takes up to a minute to start in here, so its own server is started once and then kept running.
  const api = `http://127.0.0.1:${PORT}`, JSON_BODY = ['--header', 'Content-Type: application/json'];
  const DENY = Object.fromEntries(['*', 'bash', 'task', 'webfetch', 'websearch', 'codesearch', 'skill', 'question', 'external_directory'].map(k => [k, 'deny'])), MAY = { read: 'allow', edit: 'allow', write: 'allow', glob: 'allow', grep: 'allow', list: 'allow' };
  const LEARNS = /pickle|nemotron|mimo|muse|tidepool|iceman|flint/;      // as its terms say, December 2026
  const opencode = {
    id: 'opencode', name: 'opencode', by: 'opencode', maker: 'opencode', plan: 'Free models without an account, more with one', size: 78,
    version: '1.19.6', bytes: 77882144, url: v => `${NPM}opencode-linux-arm64-musl/-/opencode-linux-arm64-musl-${v}.tgz`,
    strip: 2, main: 'opencode', take: { 'package/bin/opencode': 'd906a85a0c0a9a99b4f9c486b32f23137d2e2472bb02530b8560d00b2c873fe9' }, libs: ['/libgcc.apk', '/libstdc++.apk'],
    signIn: null, legal: 'https://opencode.ai/legal/terms-of-service', how: 'You can read, search, edit and write files. You have no shell.',
    // shown once, before it is downloaded
    notice: ['opencode’s terms allow only your own, internal use: not work for, or for the benefit of, someone else.', 'If this site belongs to a client or anyone else, choose another tool, or ask opencode for written approval first.'],
    caution: 'Those marked “may learn from you” can keep what they are sent and use it to improve. Free models come and go: if one stops working, choose another.',
    terms: 'https://opencode.ai/docs/zen/#privacy',
    env: t => ({ PATH: `${bin(t)}:/usr/bin:/bin`, LD_LIBRARY_PATH: `${bin(t)}/usr/lib`, HOME, LANG: 'C.UTF-8', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ share: 'disabled', autoupdate: false, enabled_providers: pretend ? ['pretend'] : ['opencode', 'opencode-go'],
        permission: { ...DENY, ...MAY },
        agent: { talk: { mode: 'primary', permission: { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow' } } },
        ...(pretend ? { provider: { pretend: { npm: '@ai-sdk/openai-compatible', options: { baseURL: conf.test.api + '/v1', apiKey: 'x' }, models: { pretend: { name: 'Pretend' } } } } } : {}) }),
      OPENCODE_PERMISSION: JSON.stringify({ ...DENY, ...MAY }) }),      // again: the settings of an account come after the ones above
    prepare() { this.up().catch(() => {}); },               // start early; ask() waits for it
    up() {
      return this.starting ||= (async () => {
        const p = this.server = await spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(PORT)], { pty: false, cwd: '/work', env: this.vars });
        let said = '', over = false;
        for (const o of [p.stdout, p.stderr]) o.pipeTo(new WritableStream({ write(b) { said = (said + text.decode(b)).slice(-600); } })).catch(() => {});
        p.ended.then(() => { over = true; if (this.server === p) this.starting = this.server = null; });
        for (let i = 0; i < 90 && !over; i++) {
          if (/"healthy":true/.test((await this.get('/global/health', 3)).stdout)) { this.account = await this.who(); return this.models = await this.free(); }
          await new Promise(ok => setTimeout(ok, 1000));
        }
        p.kill('SIGTERM');
        throw new Error('opencode did not start. ' + said.trim().slice(-200));
      })().catch(e => { this.starting = null; throw e; });
    },
    rest() { this.server?.kill('SIGTERM'); this.server = this.starting = null; },
    get(path, wait = 20) { return run('wget', ['-q', '-T', String(wait), '-O', '-', api + path], {}); },
    list() { return this.up(); },                          // they come with its start
    // The account, if there is one: opencode's own sign-in, which it keeps itself.
    async who() { return pretend ? '' : parsed((await this.get('/experimental/console/orgs', 30)).stdout)?.orgs?.[0]?.accountEmail || ''; },
    login: ['console', 'login', ...(conf.test?.accounts ? [conf.test.api + '/console'] : [])],
    async signOut() {
      const mail = this.account || await this.who();
      if (!mail) throw new Error('opencode did not say which account it uses. Check your connection and try again.');
      const r = await run('opencode', ['console', 'logout', mail], { env: this.vars });
      if (!/Logged out/.test(r.out)) throw new Error('opencode did not sign out. Try again.');
      this.rest(); this.account = '';
    },
    async free() {                                         // without an account the free ones, with one also those it pays for
      let all;                                             // slow the first time, and slower on a busy computer
      for (let i = 0; i < 3 && !all; i++) all = parsed((await this.get('/config/providers', 60)).stdout)?.providers;
      if (!all) throw new Error('opencode did not say which models it has. Try again.');
      const live = conf.test ? null : await fetch('https://opencode.ai/zen/v1/models').then(r => r.json()).then(r => new Set(r.data.map(m => m.id))).catch(() => null);      // which are still on offer
      const got = all.flatMap(p => Object.values(p.models || {}).map(m => {
        const go = p.id === 'opencode-go', paid = go || !!(m.cost?.input || m.cost?.output), learns = !paid && LEARNS.test(m.id);
        return { id: go ? 'opencode-go/' + m.id : m.id, model: m.id, from: p.id, paid, name: (m.name || m.id) + (go ? ' (your Go plan)' : paid ? ' (paid from your balance)' : learns ? ' (may learn from you)' : ''), order: go ? 3 : paid ? 4 : learns ? 2 : /^deepseek/.test(m.id) ? 0 : 1 };
      }));
      return got.filter(m => (!m.paid || this.account) && (m.from !== 'opencode' || !live || live.has(m.model))).sort((a, b) => a.order - b.order);
    },
    async signedIn() { return true; },
    async forget(id) { await this.up(); return run('sh', ['-c', `printf 'DELETE /session/${id} HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n' | nc -w 10 127.0.0.1 ${PORT}`]); },
    async ask({ prompt, rules, session, model, talk, me, on }) {
      if (!this.models) on.step('Starting opencode. This takes up to a minute, once.');
      await this.up();
      if (me.stop) return {};
      const pick = this.models.find(m => m.id === model) || this.models[0];
      if (!pick) throw new Error('opencode offers no model right now. Try again later, or choose another tool.');
      if (!session) session = parsed((await run('wget', ['-q', '-T', '30', '-O', '-', ...JSON_BODY, '--post-data', '{}', api + '/session'], {})).stdout)?.id;
      if (!/^ses_\w+$/.test(session || '')) throw new Error('opencode did not start a chat. Try again.');
      const STEP = { read: 'Reading', edit: 'Changing', write: 'Writing', glob: 'Looking for files', grep: 'Searching the site', list: 'Looking for files' }, seen = new Set(), texts = {};
      on.session(session);
      let answer = '', bad = '', said = null;
      // events run beside the request; stopping also tells the server to stop
      const end = await follow(me, 'sh', ['-c', `cat > /tmp/ask.json
stop() { wget -q -T 5 -O /dev/null --post-data '{}' ${api}/session/${session}/abort; kill $E $R 2>/dev/null; exit 143; }
trap stop TERM
wget -q -T 900 -O - ${api}/event & E=$!
sleep 1
wget -T 1800 -O /tmp/said.json --header 'Content-Type: application/json' --post-file /tmp/ask.json ${api}/session/${session}/message 2>/tmp/said.err & R=$!
wait $R; C=$?
sleep 1; kill $E 2>/dev/null
[ $C = 0 ] || cat /tmp/said.err >&2
echo; echo "SAID $(tr -d '\\n' < /tmp/said.json)"
exit $C`], { env: this.vars }, JSON.stringify({ model: { providerID: pick.from, modelID: pick.model }, ...(talk ? { agent: 'talk' } : {}), system: rules, parts: [{ type: 'text', text: prompt }] }), l => {
        if (l.startsWith('SAID ')) { said = parsed(l.slice(5)); return; }
        const e = l.startsWith('data: ') && parsed(l.slice(6)), part = e?.properties?.part;
        if (!e || (part?.sessionID || e.properties?.sessionID) !== session) return;
        if (e.type === 'session.error') bad = e.properties.error?.data?.message || 'opencode stopped before it finished.';
        if (e.type === 'message.part.updated' && part.type === 'text') texts[part.id] ??= '';
        if (talk && e.type === 'message.part.delta' && e.properties.field === 'text' && e.properties.partID in texts) on.said(texts[e.properties.partID] += e.properties.delta);
        if (e.type !== 'message.part.updated' || part.type !== 'tool' || !part.state?.input) return;
        const f = local(part.state.input.filePath), key = part.callID + part.state.status;
        if (seen.has(key)) return; seen.add(key);
        if (part.state.status === 'running') on.step((STEP[part.tool] || 'Working') + (f ? ' ' + f : ''));
        if (part.state.status === 'completed' && /^(edit|write)$/.test(part.tool)) on.touched();
      });
      answer = (said?.parts || []).filter(p => p.type === 'text').map(p => p.text).join('\n').trim();
      bad ||= said?.info?.error?.data?.message || '';
      return finish(this, end, answer, bad, !said && /404/.test(end.err));
    }
  };

  const finish = (t, end, answer, bad, gone) => ({ answer, gone: !!gone, bad: bad || (end.code !== 0 || !answer ? end.err.trim().slice(-300) || `${t.by} stopped before it finished.` : '') });
  const all = { claude, codex, opencode };
  for (const t of Object.values(all)) { t.bin = bin(t); t.vars = t.env(t); }
  return all;
}
