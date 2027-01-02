/**
 * The three tools the Agent panel can work with, each its maker's own program, unmodified, in the Linux that runs in
 * this browser. The owner uses it on its own screen, and signs in there with their own account.
 *
 * signedIn(): whether there is an account. login: what to run first when there is none (Claude Code asks by itself).
 * start(): what to run, going on with the last session if there is one. slow: said until its screen is there.
 */
const NPM = 'https://registry.npmjs.org/', HOME = '/data/owner';

export function makeTools({ conf, run }) {
  const pretend = !!conf.test;                              // the tests: a made-up API on this computer, no sign-in
  const bin = t => `/data/${t.id}/${t.version}`;
  const any = async (t, sh) => (await run('sh', ['-c', sh], { env: t.vars })).exitCode === 0;

  const claude = {
    id: 'claude', name: 'Claude Code', plan: 'Your own Claude account', size: 165,
    version: '2.1.358', bytes: 165077512, url: v => `${NPM}@anthropic-ai/claude-code-linux-arm64-musl/-/claude-code-linux-arm64-musl-${v}.tgz`,
    strip: 1, main: 'claude', take: { 'package/claude': 'a2230d0f55f27861ab333ed08f6ca78b995e67e7834e4de0f19c07c3f909ae96' },
    legal: 'https://code.claude.com/docs/en/legal-and-compliance',
    env: t => ({ PATH: `${bin(t)}:/usr/bin:/bin`, HOME, CLAUDE_CONFIG_DIR: HOME + '/.claude', LANG: 'C.UTF-8', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...(pretend ? { ANTHROPIC_BASE_URL: conf.test.api, ANTHROPIC_API_KEY: 'pretend' } : {}) }),
    signedIn: async () => true,
    // Its edits in /work go through without a question, everything else asks. It cannot read where the sign-ins are.
    // Remote Control is off: nothing here is to be driven from another device.
    async start() {
      return ['--permission-mode', 'acceptEdits', '--settings', JSON.stringify({ cleanupPeriodDays: 3650, disableRemoteControl: true,
        hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'cat /work/.handpress/looking-at.md 2>/dev/null || true' }] }] },     // what is selected goes along with each request
        permissions: { deny: ['Read(//data/**)', 'Edit(//data/**)', 'Read(//proc/**)', 'Read(//root/**)'] } }),
        ...(await any(this, 'ls "$CLAUDE_CONFIG_DIR"/projects/-work/*.jsonl') ? ['--continue'] : [])];
    }
  };

  // Codex works with shell commands. Its own sandbox (bwrap) runs them: they see the site's copy and the system's
  // programs, not the sign-in, and have no network.
  const codex = {
    id: 'codex', name: 'Codex', plan: 'Your ChatGPT plan', size: 166,
    version: '0.180.0', bytes: 165824016, url: v => `${NPM}@openai/codex/-/codex-${v}-linux-arm64.tgz`,
    strip: 3, main: 'bin/codex', take: Object.fromEntries(Object.entries({
      'bin/codex': 'd18547f82cd1c96d6610efd397cf313a64da3803bc2ee037fe20002ff65d624e',
      'bin/codex-code-mode-host': '5b04ca9d454276596cfe9eae0b86122f6ce48cf999162dd72de374df59745773',
      'codex-resources/bwrap': '57eb29cd8959f47ebf021e5fce49f1a154f60e8a8470f6f17a7226d32d044115',
      'codex-path/rg': 'f2d163ba909715818890c754b4faef6cff0d67025b503577a4700f8177b8dc12',
      'codex-package.json': '21fb18a7cbf41ac1d35cd1c61b31ad48609dfef162685ed3f490a407c04d6bb9'
    }).map(([f, sum]) => ['package/vendor/aarch64-unknown-linux-musl/' + f, sum])),
    legal: 'https://openai.com/policies/terms-of-use/',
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
[projects."/work"]
trust_level = "trusted"
[permissions.site.filesystem]
":minimal" = "read"
"/data/codex" = "read"
"/work" = "write"
[permissions.site.network]
enabled = false
[analytics]
enabled = false
[features]
shell_snapshot = false
daemon_auto_start = false
daemon_updates = false
`;                                                         // a snapshot would sit beside the sign-in, where commands cannot read it; so would the daemon, a second copy that updates itself
      await run('sh', ['-c', 'mkdir -p "$CODEX_HOME" && printf %s "$TOML" > "$CODEX_HOME/config.toml"'], { env: { ...this.vars, TOML: toml } });
    },
    async signedIn() { return pretend || (await run('codex', ['login', 'status'], { env: this.vars })).exitCode === 0; },
    login: ['login', '--device-auth'],                     // a code to type on OpenAI's page: that page cannot come back to this Linux
    async start() { return await any(this, 'find "$CODEX_HOME/sessions" -name "*.jsonl" | grep -q .') ? ['resume', '--last'] : []; }
  };

  // opencode opens at once, and the owner connects a provider there with /connect and their own key. The free models of
  // opencode itself are not for apps to offer: without an opencode account that provider is off (it would offer them to
  // anyone), and with one they are left out. FREE is what "opencode models" lists without an account, for this version.
  // OpenCode Go is a provider of its own, with free models of its own: GO_FREE, from the same version's model list. They are
  // named only when Go is connected, because naming a provider here switches it on.
  const FREE = ['beam-free', 'big-pickle', 'deepseek-v4.1-flash-free', 'flint-40b-free', 'glm-5.3-flash-free', 'hy4-flash-free', 'iceman-free', 'inkling-2-small-free', 'longcat-2.5-free', 'mimo-v2.6-flash-free', 'nemotron-3.5-lightning-free', 'nemotron-3.5-super-vl-free'];
  const GO_FREE = ['beam-free', 'hy4-flash-free', 'iceman-contributor-free', 'longcat-2.5-free'];
  const opencode = {
    id: 'opencode', name: 'opencode', plan: 'Your own opencode account, or your key for another provider', size: 78, slow: 'It usually takes about a minute here.',
    version: '1.19.6', bytes: 77882144, url: v => `${NPM}opencode-linux-arm64-musl/-/opencode-linux-arm64-musl-${v}.tgz`,
    strip: 2, main: 'opencode', take: { 'package/bin/opencode': 'd906a85a0c0a9a99b4f9c486b32f23137d2e2472bb02530b8560d00b2c873fe9' }, libs: ['/libgcc.apk', '/libstdc++.apk'],
    legal: 'https://opencode.ai/legal/terms-of-service',
    env: (t, account, go) => ({ PATH: `${bin(t)}:/usr/bin:/bin`, LD_LIBRARY_PATH: `${bin(t)}/usr/lib`, HOME, LANG: 'C.UTF-8', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ share: 'disabled', autoupdate: false, permission: { edit: 'allow', bash: 'ask', webfetch: 'deny', websearch: 'deny', external_directory: 'deny' },
        ...(pretend ? { enabled_providers: ['pretend'], model: 'pretend/pretend', provider: { pretend: { npm: '@ai-sdk/openai-compatible', options: { baseURL: conf.test.api + '/v1', apiKey: 'x' }, models: { pretend: { name: 'Pretend' } } } } }
          : { ...(account ? {} : { disabled_providers: ['opencode'] }),
            provider: { ...(account && { opencode: { blacklist: FREE } }), ...(go && { 'opencode-go': { blacklist: GO_FREE } }) } }) }) }),
    // asking the program itself would take ten seconds
    async signedIn() { return pretend || any(this, 'grep -q \'"opencode"\' "$HOME/.local/share/opencode/auth.json"'); },
    async hasGo() { return any(this, 'grep -q \'"opencode-go"\' "$HOME/.local/share/opencode/auth.json"'); },
    async prepare() { this.vars = this.env(this, await this.signedIn(), await this.hasGo()); },
    open: true,                                            // no account needed to open it
    login: ['auth', 'login', '--provider', 'opencode'],
    get loginVars() { return this.env(this, true); },
    // --continue without an earlier session ends in "Unexpected server error"; the database is there before the first one
    async start() { return await any(this, 'cat "$HOME"/.local/share/opencode/opencode.db* | grep -q "ses_[0-9a-zA-Z]"') ? ['--continue'] : []; }
  };

  const all = { claude, codex, opencode };
  for (const t of Object.values(all)) { t.bin = bin(t); t.vars = t.env(t); }
  return all;
}
