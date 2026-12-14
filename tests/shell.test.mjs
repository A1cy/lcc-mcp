// @ts-check
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { STARTER_RULES } from '../src/rules.mjs';
import { callTool, listTools, signIn } from '../src/oauth-client.mjs';
import { shellCommand } from '../src/tools/shell.mjs';
import { startServer } from './helpers.mjs';

const WIN = process.platform === 'win32';
const PROGRAM = WIN ? 'powershell' : 'bash';
const on = { shell: { enabled: true, program: PROGRAM, timeoutSeconds: 20 } };

/** @param {Record<string, unknown>} [config] */
async function setup(config) {
  const s = await startServer({ config });
  const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
  return { s, opts: { base: s.base, token: accessToken } };
}

/** @param {string} file */
const refusals = (file) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.tool === 'shell' && l.refused);

test('how each shell takes a command line', () => {
  assert.deepEqual(shellCommand('bash', 'echo hi').args, ['-lc', 'echo hi']);
  assert.deepEqual(shellCommand('/bin/sh', 'echo hi').args, ['-c', 'echo hi']);
  assert.deepEqual(shellCommand('pwsh', 'echo hi').args.slice(-2), ['-Command', 'echo hi']);
  assert.deepEqual(shellCommand('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'dir').args.slice(-2), ['-Command', 'dir']);
  assert.deepEqual(shellCommand('cmd.exe', 'dir /b'), { file: 'cmd.exe', args: ['/d', '/s', '/c', '"dir /b"'], verbatim: true });
  assert.deepEqual(shellCommand('wsl', 'ls').args, ['--', 'bash', '-lc', 'ls']);
});

test('off by default: refused, and the refusal names the config line', async () => {
  const { s, opts } = await setup();
  try {
    const r = await callTool(opts, 'shell', { command: 'echo hi' });
    assert.equal(r.isError, true);
    assert.equal(r.data.refused, 'shell_off');
    assert.ok(r.data.error.includes('"shell": { "enabled": true }'));
    assert.ok(r.data.error.includes(s.paths.configFile));
    const tool = (await listTools(opts)).tools.find((t) => t.name === 'shell');
    assert.match(tool?.description || '', /Switched off/);
    assert.ok(tool?.description.includes(PROGRAM), 'the description names the shell program');
  } finally {
    await s.close();
  }
});

test('enabled: runs in the configured shell and the description names it', async () => {
  const { s, opts } = await setup(on);
  try {
    const r = await callTool(opts, 'shell', { command: 'echo hello-from-shell' });
    assert.equal(r.isError, false);
    assert.equal(r.data.exit_code, 0);
    assert.match(r.data.stdout, /hello-from-shell/);
    const tool = (await listTools(opts)).tools.find((t) => t.name === 'shell');
    assert.ok(tool?.description.includes(` in ${PROGRAM} `));
    assert.match(tool?.description || '', /push-to-main, force-push, recursive-delete, secrets-files, bridge-config/);
    const code = await callTool(opts, 'shell', { command: 'exit 3' });
    assert.equal(code.data.exit_code, 3);
  } finally {
    await s.close();
  }
});

test('it starts in the first shared folder, and cwd can name another', async () => {
  const { s, opts } = await setup(on);
  try {
    mkdirSync(join(s.root, 'sub'));
    const here = await callTool(opts, 'shell', { command: WIN ? '(Get-Location).Path' : 'pwd' });
    assert.ok(here.data.stdout.trim().endsWith('shared'));
    const sub = await callTool(opts, 'shell', { command: WIN ? '(Get-Location).Path' : 'pwd', cwd: 'sub' });
    assert.ok(sub.data.stdout.trim().endsWith('sub'));
    const missing = await callTool(opts, 'shell', { command: 'echo x', cwd: 'no-such-folder' });
    assert.equal(missing.isError, true);
  } finally {
    await s.close();
  }
});

test('cwd outside the shared folders is refused before anything runs', async () => {
  const { s, opts } = await setup(on);
  try {
    const marker = join(s.dir, 'ran.txt');
    for (const cwd of [s.dir, join(s.root, '..'), s.paths.stateDir]) {
      const r = await callTool(opts, 'shell', { command: WIN ? `Set-Content -Path '${marker}' -Value x` : `echo x > '${marker}'`, cwd });
      assert.equal(r.isError, true, cwd);
      assert.equal(r.data.refused, 'fence', cwd);
    }
    assert.equal(existsSync(marker), false, 'the command never ran');
    assert.equal(refusals(s.paths.callsLog).filter((l) => l.refused === 'fence').length, 3);
  } finally {
    await s.close();
  }
});

test('a command that runs past its limit is ended', async () => {
  const { s, opts } = await setup(on);
  try {
    const started = Date.now();
    const r = await callTool(opts, 'shell', { command: WIN ? 'Start-Sleep -Seconds 30' : 'sleep 30', timeout_seconds: 1 });
    assert.equal(r.data.timed_out, true);
    assert.ok(Date.now() - started < 15_000);
  } finally {
    await s.close();
  }
});

test('starter rules refuse their commands by name, and each refusal is in the audit log', async () => {
  const { s, opts } = await setup(on);
  try {
    const cases = [
      ['git push origin main', 'push-to-main'],
      [['rm', '-rf', 'build'].join(' '), 'recursive-delete'],
      ['cat .env', 'secrets-files'],
      ['echo x >> ~/.config/lcc-mcp/config.json', 'bridge-config'],
    ];
    for (const [command, rule] of cases) {
      const r = await callTool(opts, 'shell', { command });
      assert.equal(r.isError, true, command);
      assert.equal(r.data.refused, `rule:${rule}`, command);
      assert.ok(r.data.error.includes(rule));
    }
    assert.deepEqual(refusals(s.paths.callsLog).map((l) => l.refused), cases.map(([, rule]) => `rule:${rule}`));
  } finally {
    await s.close();
  }
});

test('with one rule deleted from the config, that command runs', async () => {
  const remove = WIN ? 'Remove-Item gone -Recurse -Force' : ['rm', '-r', 'gone'].join(' ');
  const withRule = await setup(on);
  try {
    mkdirSync(join(withRule.s.root, 'gone', 'inner'), { recursive: true });
    const r = await callTool(withRule.opts, 'shell', { command: remove });
    assert.equal(r.data.refused, 'rule:recursive-delete');
    assert.equal(existsSync(join(withRule.s.root, 'gone')), true, 'nothing was deleted');
  } finally {
    await withRule.s.close();
  }
  const without = await setup({ ...on, rules: STARTER_RULES.filter((r) => r.name !== 'recursive-delete') });
  try {
    mkdirSync(join(without.s.root, 'gone', 'inner'), { recursive: true });
    const r = await callTool(without.opts, 'shell', { command: remove });
    assert.equal(r.isError, false);
    assert.equal(r.data.exit_code, 0);
    assert.equal(existsSync(join(without.s.root, 'gone')), false, 'the folder is gone');
    const still = await callTool(without.opts, 'shell', { command: 'cat .env' });
    assert.equal(still.data.refused, 'rule:secrets-files', 'the other rules still stand');
  } finally {
    await without.s.close();
  }
});
