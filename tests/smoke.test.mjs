// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/lcc-mcp.mjs', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** @param {string[]} args */
function run(args) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
}

test('--version prints the package version', () => {
  const r = run(['--version']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), pkg.version);
});

test('help exits 0 and names the tool', () => {
  const r = run(['help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /lcc-mcp/);
});

test('asking a command for help never runs the command', () => {
  const home = mkdtempSync(join(tmpdir(), 'lcc-help-'));
  for (const command of ['rotate', 'off', 'uninstall', 'doctor', 'canary', 'stdio', 'serve']) {
    const r = spawnSync(process.execPath, [bin, command, '--help'], { encoding: 'utf8', env: { ...process.env, LCC_MCP_HOME: home }, timeout: 20_000 });
    assert.equal(r.status, 0, command);
    assert.match(r.stdout, new RegExp(`^lcc-mcp ${command}: `), command);
  }
  assert.deepEqual(readdirSync(home), [], 'no key, no switch, no log was written');
  assert.match(run(['init', '--help']).stdout, /--tunnel <kind>/);
});

test('an unknown command exits 2', () => {
  const r = run(['no-such-command']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command/);
});
