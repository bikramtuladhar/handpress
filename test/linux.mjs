/** For the tests: the helper with a pretend API, and a shell in the Agent panel's Linux, to change files there as a tool would. */
import assert from 'node:assert/strict';
import { relay, PORT } from '../src/agent/relay.mjs';
export const helper = (base, api = 'http://pretend.test:1') => relay({ sites: [base], test: { api }, log() {} });
export const inPanel = async (page, fn, arg) => {
  for (const end = Date.now() + 40000; ; await page.waitForTimeout(150)) {
    const at = page.frames().find(f => f.url().startsWith(`http://127.0.0.1:${PORT}`));
    if (at && await at.evaluate(() => !!window.test?.vm).catch(() => false)) return at.evaluate(fn, arg);
    assert.ok(Date.now() < end, 'Linux has started');
  }
};
export const sh = (page, cmd, env = {}) => inPanel(page, ([cmd, env]) => window.test.run('sh', ['-c', cmd], { cwd: '/work', env: { PATH: '/usr/bin:/bin', ...env } }).then(r => ({ code: r.exitCode, out: r.stdout, err: r.stderr })), [cmd, env]);
/** disk(page)(path): a file's text, or null. disk(page)(path, text): writes it. */
export const disk = page => async (p, text) => {
  const r = await sh(page, text == null ? 'cat "$P"' : 'mkdir -p "$(dirname "$P")" && printf %s "$T" > "$P"', { P: p, ...(text == null ? {} : { T: text }) });
  if (text != null) assert.equal(r.code, 0, r.err);
  return r.code ? null : r.out;
};
