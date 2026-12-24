// Run by docs/agent.yml on the agent's staged patch: site content only, plain files only.
import { execFileSync } from 'node:child_process';
import { agentMayChange } from '../src/agent.js';
const raw = execFileSync('git', ['diff', '--cached', '--raw', '--no-renames', '-z'], { encoding: 'utf8', maxBuffer: 1e8 }).split('\0').filter(Boolean);
const bad = [];
for (let i = 0; i < raw.length; i += 2) {
  const mode = raw[i].split(' ')[1], path = raw[i + 1];
  if (!['100644', '000000'].includes(mode) || !agentMayChange(path, process.argv[2])) bad.push(path);
}
if (bad.length) { console.log(`::error::The agent may not change ${bad.slice(0, 5).join(', ')}`); process.exit(1); }
console.log(`${raw.length / 2} changed files, all site content`);
