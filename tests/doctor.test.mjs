// @ts-check
// `npm run doctor:test`: a healthy install, then the four failures doctor must name with a fix line.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runCommand } from '../src/install/service.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';
import { getJson, waitFor } from '../src/install/system.mjs';
import { freePort, listen } from '../src/server.mjs';
import { FAKE_TUNNEL, install, tempDir } from './install-helpers.mjs';

/** @param {Awaited<ReturnType<typeof runDoctor>>} report @param {string} name */
const finding = (report, name) => report.findings.find((f) => f.name === name);
/** @param {Awaited<ReturnType<typeof runDoctor>>} report */
const failed = (report) => report.findings.filter((f) => f.state === 'fail').map((f) => f.name);

/** A web server that is not lcc-mcp. @param {number} port */
async function stranger(port) {
  const server = http.createServer((_req, res) => res.writeHead(404).end('not here'));
  await listen(server, port);
  return () => new Promise((r) => server.close(() => r(undefined)));
}

test('a healthy install passes every check and prints the connector URL', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    const report = await runDoctor({ paths: i.paths, env: i.env });
    assert.deepEqual(failed(report), [], JSON.stringify(report.findings));
    assert.equal(report.ok, true);
    assert.equal(report.connectorUrl, i.connectorUrl);
    for (const name of ['Config', 'Owner key', 'Server', 'Service', 'Claude Code', 'Sign in']) assert.equal(finding(report, name)?.state, 'pass', name);
  } finally {
    await i.cleanup();
  }
});

test('failure 1: a tunnel that is not ready', async () => {
  process.env.FAKE_TUNNEL_SILENT = '1';
  const i = await install(['--tunnel', 'cloudflare', '--tunnel-program', FAKE_TUNNEL], { waitMs: 1500 });
  try {
    assert.match(i.text, /Connector URL: not known yet/);
    const report = await runDoctor({ paths: i.paths, env: i.env, fetchImpl: i.fetchImpl });
    assert.deepEqual(failed(report), ['Tunnel']);
    const f = finding(report, 'Tunnel');
    assert.match(f?.detail || '', /The cloudflare tunnel is not ready\. The tunnel has not printed its address yet\./);
    assert.match(f?.fix || '', /^lcc-mcp restart .*tunnel\.log/);
    assert.equal(report.connectorUrl, null);
  } finally {
    delete process.env.FAKE_TUNNEL_SILENT;
    await i.cleanup();
  }
});

test('failure 1b: the tunnel program is not installed', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    i.editConfig((c) => (c.tunnel = { kind: 'ngrok' }));
    const report = await runDoctor({ paths: i.paths, env: { ...i.env, PATH: tempDir('lcc-empty-') } });
    assert.match(finding(report, 'Tunnel')?.fix || '', /Install it from https:\/\/ngrok\.com\/download, then run: lcc-mcp restart/);
  } finally {
    await i.cleanup();
  }
});

test('failure 2: the claude command is not on PATH', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    i.editConfig((c) => (c.dispatch.claude = 'claude'));
    const report = await runDoctor({ paths: i.paths, env: { ...i.env, PATH: tempDir('lcc-empty-') } });
    assert.deepEqual(failed(report), ['Claude Code']);
    const f = finding(report, 'Claude Code');
    assert.match(f?.detail || '', /The command "claude" was not found/);
    assert.match(f?.fix || '', /npm install -g @anthropic-ai\/claude-code/);
    assert.ok(f?.fix?.includes(i.paths.configFile));
  } finally {
    await i.cleanup();
  }
});

test('failure 2b: a Claude Code too old to fence its sessions', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    const healthy = await runDoctor({ paths: i.paths, env: i.env });
    assert.match(finding(healthy, 'Claude Code')?.detail || '', /, version 2\.1\.346$/);
    /** @type {import('../src/install/service.mjs').Runner} */
    const old = (file, args) => (args.includes('--version') ? { code: 0, stdout: '2.1.294 (Claude Code)\n', stderr: '' } : runCommand(file, args));
    const report = await runDoctor({ paths: i.paths, env: i.env, run: old });
    assert.deepEqual(failed(report), ['Claude Code']);
    const f = finding(report, 'Claude Code');
    assert.match(f?.detail || '', /is version 2\.1\.294\. A dispatched session is only fenced to the shared folders from 2\.1\.295 on\./);
    assert.match(f?.fix || '', /^Update it with: npm install -g @anthropic-ai\/claude-code$/);
    /** @type {import('../src/install/service.mjs').Runner} */
    const silent = (file, args) => (args.includes('--version') ? { code: 1, stdout: '', stderr: 'no' } : runCommand(file, args));
    const unknown = await runDoctor({ paths: i.paths, env: i.env, run: silent });
    assert.deepEqual(failed(unknown), []);
    assert.match(finding(unknown, 'Claude Code')?.detail || '', /its version could not be read/);
  } finally {
    await i.cleanup();
  }
});

test('failure 2c: a policy on the computer that stops Claude Code from running the fence', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    const policy = join(tempDir('lcc-policy-'), 'managed-settings.json');
    writeFileSync(policy, JSON.stringify({ allowManagedHooksOnly: true }));
    const report = await runDoctor({ paths: i.paths, env: i.env, policy });
    assert.deepEqual(failed(report), ['Claude Code policy']);
    assert.match(finding(report, 'Claude Code policy')?.detail || '', /sets allowManagedHooksOnly, so Claude Code will not run the fence/);
    writeFileSync(policy, JSON.stringify({ permissions: { deny: [] } }));
    assert.deepEqual(failed(await runDoctor({ paths: i.paths, env: i.env, policy })), [], 'a policy that leaves hooks alone is fine');
    mkdirSync(join(dirname(policy), 'managed-settings.d'));
    writeFileSync(join(dirname(policy), 'managed-settings.d', '10-hooks.json'), JSON.stringify({ disableAllHooks: true }));
    const dropIn = await runDoctor({ paths: i.paths, env: i.env, policy });
    assert.deepEqual(failed(dropIn), ['Claude Code policy'], 'a policy in the drop-in folder counts too');
    assert.match(finding(dropIn, 'Claude Code policy')?.detail || '', /10-hooks\.json\) sets disableAllHooks/);
  } finally {
    await i.cleanup();
  }
});

test('a hook of your own that prints into every session is a note, not a failure', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    const userSettings = join(tempDir('lcc-own-'), 'settings.json');
    writeFileSync(userSettings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'cat notes.md' }] }] } }));
    const report = await runDoctor({ paths: i.paths, env: i.env, userSettings });
    assert.deepEqual(failed(report), []);
    assert.equal(finding(report, 'Your Claude Code hooks')?.state, 'note');
    assert.match(finding(report, 'Your Claude Code hooks')?.detail || '', /run a command on SessionStart\. It runs in dispatched sessions too/);
    writeFileSync(userSettings, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'true' }] }] } }));
    assert.equal(finding(await runDoctor({ paths: i.paths, env: i.env, userSettings }), 'Your Claude Code hooks'), undefined, 'a hook that only checks tool calls adds nothing to a session');
  } finally {
    await i.cleanup();
  }
});

test('failure 3a: another program holds the port', async () => {
  const i = await install(['--tunnel', 'none']);
  const port = i.config().port;
  await i.service().stop();
  const close = await stranger(port);
  try {
    await i.service().restart();
    const report = await runDoctor({ paths: i.paths, env: i.env });
    assert.ok(failed(report).includes('Port'), JSON.stringify(report.findings));
    const f = finding(report, 'Port');
    assert.match(f?.detail || '', new RegExp(`Port ${port} is used by another program`));
    assert.match(f?.fix || '', /Set "port" in .*config\.json to a free port, then run: lcc-mcp restart/);
    assert.equal(finding(report, 'Service')?.state, 'pass', 'the service itself is running');
  } finally {
    await close();
    await i.cleanup();
  }
});

test('failure 3b: the service is stopped', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    await i.service().stop();
    const report = await runDoctor({ paths: i.paths, env: i.env });
    assert.deepEqual(failed(report), ['Service']);
    const f = finding(report, 'Service');
    assert.match(f?.detail || '', /registered but not running/);
    assert.equal(f?.fix, 'lcc-mcp restart');
    assert.equal(finding(report, 'Sign in')?.state, 'note');
  } finally {
    await i.cleanup();
  }
});

test('failure 4: publicBase points at the wrong address, so sign in fails', async () => {
  const i = await install(['--tunnel', 'none']);
  const wrongPort = await freePort();
  const close = await stranger(wrongPort);
  try {
    i.editConfig((c) => (c.publicBase = `http://127.0.0.1:${wrongPort}`));
    await i.service().restart();
    await waitFor(() => getJson(`http://127.0.0.1:${i.config().port}/health`, fetch, 500), 15_000);
    const report = await runDoctor({ paths: i.paths, env: i.env });
    assert.deepEqual(failed(report), ['Sign in']);
    const f = finding(report, 'Sign in');
    assert.match(f?.detail || '', new RegExp(`Claude cannot sign in through http://127\\.0\\.0\\.1:${wrongPort}`));
    assert.match(f?.fix || '', /Set "publicBase" in .*config\.json to the address your tunnel gives this computer, then run: lcc-mcp restart/);

    // The server is fine, but it believes it lives somewhere else.
    i.editConfig((c) => (c.publicBase = 'https://bridge.example.com'));
    const report2 = await runDoctor({ paths: i.paths, env: i.env, fetchImpl: i.fetchImpl });
    assert.match(finding(report2, 'Sign in')?.detail || '', /the server there says its address is http:\/\/127\.0\.0\.1:/);
  } finally {
    await close();
    await i.cleanup();
  }
});

test('no config at all is one clear line', async () => {
  const i = await install(['--no-defaults', '--yes', '--tunnel', 'none', '--service', 'none']);
  const report = await runDoctor({ paths: i.paths, env: i.env });
  assert.deepEqual(failed(report), ['Config']);
  assert.equal(finding(report, 'Config')?.fix, 'lcc-mcp init');
});

test('the off switch is a note, not a failure', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    (await import('../src/store.mjs')).createStore(i.paths).setOff(true);
    const report = await runDoctor({ paths: i.paths, env: i.env });
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    assert.match(finding(report, 'Off switch')?.detail || '', /lcc-mcp on/);
  } finally {
    await i.cleanup();
  }
});
