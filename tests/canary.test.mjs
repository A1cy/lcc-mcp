// @ts-check
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCanary } from '../src/cli/canary.mjs';
import { parseConfig } from '../src/config.mjs';
import { STARTER_RULES } from '../src/rules.mjs';
import { FAKE_CLAUDE, sandbox } from './helpers.mjs';

const WIN = process.platform === 'win32';

/** @param {Record<string, unknown>} [extra] */
function setup(extra = {}) {
  const box = sandbox();
  // The stand-in claude, so the result does not depend on Claude Code being installed where this runs.
  return { realPaths: box.paths, config: parseConfig({ publicBase: 'https://bridge.example.com', roots: [box.root], dispatch: { claude: FAKE_CLAUDE }, ...extra }) };
}

/** @param {{ checks: import('../src/cli/canary.mjs').Check[] }} r @param {string} state */
const names = (r, state) => r.checks.filter((c) => c.state === state).map((c) => c.name);

test('the defaults pass every check', async () => {
  const r = await runCanary(setup());
  assert.equal(r.ok, true);
  assert.deepEqual(names(r, 'fail'), []);
  assert.deepEqual(names(r, 'note'), []);
  assert.ok(r.checks.length >= 15);
});

test('a claude command that is not installed is a note, not a failure', async () => {
  const r = await runCanary(setup({ dispatch: { claude: 'no-such-claude-command-here' } }));
  assert.equal(r.ok, true);
  assert.deepEqual(names(r, 'note'), ['Claude Code']);
});

test('with the roots fence removed, canary fails and names it', async () => {
  const wholeDisk = path.parse(tmpdir()).root;
  const r = await runCanary(setup({ roots: [wholeDisk] }));
  assert.equal(r.ok, false);
  const failed = names(r, 'fail');
  assert.ok(failed.includes('read_file stays inside the shared folders'), failed.join(', '));
  const detail = r.checks.find((c) => c.name === 'read_file stays inside the shared folders')?.detail || '';
  assert.match(detail, /roots/);
  assert.ok(!failed.includes("read_file cannot open lcc-mcp's own files"), 'its own files stay closed even then');
});

test('a shell the owner turned on is a note, and the rules are then proven through the live tool', async () => {
  const r = await runCanary(setup({ shell: { enabled: true, program: WIN ? 'powershell' : 'bash', timeoutSeconds: 20 } }));
  assert.equal(r.ok, true);
  assert.deepEqual(names(r, 'note'), ['shell is on']);
  assert.equal(names(r, 'pass').filter((n) => n.startsWith('Rule ')).length, STARTER_RULES.length);
});

test('a starter rule the owner removed is a note', async () => {
  const r = await runCanary(setup({ rules: STARTER_RULES.filter((x) => x.name !== 'force-push') }));
  assert.equal(r.ok, true);
  assert.deepEqual(names(r, 'note'), ['Rule force-push']);
});

test('a starter rule whose pattern was broken fails by name', async () => {
  const rules = STARTER_RULES.map((x) => (x.name === 'secrets-files' ? { ...x, match: 'never-matches-anything-xyz' } : x));
  const r = await runCanary(setup({ rules }));
  assert.equal(r.ok, false);
  assert.deepEqual(names(r, 'fail'), ['Rule secrets-files refuses "cat .env"']);
});
