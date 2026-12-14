// @ts-check
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readTunnelState } from '../src/cli/supervise.mjs';
import { readSupervisor } from '../src/install/service.mjs';
import { getJson, parseFlags, waitFor } from '../src/install/system.mjs';
import { callTool, listTools, signIn } from '../src/oauth-client.mjs';
import { FAKE_CLAUDE, FAKE_TAILSCALE, FAKE_TUNNEL, freshHome, install, tempDir } from './install-helpers.mjs';

/** @param {string} text @param {RegExp} re */
const count = (text, re) => (text.match(re) || []).length;

test('init with no tunnel: config, key and service, then a signed in tool call', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    assert.equal(i.code, 0, i.text);
    assert.equal(count(i.text, /^Connector URL: /gm), 1);
    assert.equal(count(i.text, /lcc_[\w-]{20,}/g), 1, 'the owner key is printed once');
    assert.match(i.text, /Ready in [\d.]+ s\./);
    const config = i.config();
    assert.equal(i.connectorUrl, `http://127.0.0.1:${config.port}/mcp`);
    assert.deepEqual(config.roots, [i.home.root]);
    assert.equal(config.shell.enabled, false);
    assert.equal(config.rules.length, 5);
    assert.equal(i.reachable, true);
    assert.equal(readFileSync(join(i.paths.stateDir, 'owner.json'), 'utf8').includes(String(i.ownerKey)), false, 'only a hash is stored');

    const { accessToken } = await signIn({ base: String(i.base), ownerKey: String(i.ownerKey) });
    const opts = { base: String(i.base), token: accessToken };
    assert.equal((await listTools(opts)).tools.length, 5);
    const file = await callTool(opts, 'read_file', { path: 'hello.txt' });
    assert.equal(file.data.content, 'hello from the shared folder\n');
    const shell = await callTool(opts, 'shell', { command: 'echo hi' });
    assert.equal(shell.data.refused, 'shell_off');
  } finally {
    await i.cleanup();
  }
});

test('a second init is refused, and --force keeps the owner key and the owner edits', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    const again = await install(['--tunnel', 'none'], { home: i.home });
    assert.equal(again.code, 1);
    assert.match(again.text, /already set up/);
    i.editConfig((c) => {
      c.shell.enabled = true;
      c.rules = c.rules.filter((/** @type {{ name: string }} */ r) => r.name !== 'force-push');
    });
    const forced = await install(['--tunnel', 'none', '--force'], { home: i.home });
    assert.equal(forced.code, 0, forced.text);
    assert.match(forced.text, /Owner key: unchanged/);
    assert.equal(forced.ownerKey, null);
    assert.equal(forced.config().shell.enabled, true);
    assert.equal(forced.config().rules.length, 4);
    const { accessToken } = await signIn({ base: String(forced.base), ownerKey: String(i.ownerKey) });
    assert.ok(accessToken, 'the first key still signs in');
  } finally {
    await i.cleanup();
  }
});

test('the service brings the server back after it is killed', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    const before = readSupervisor(i.paths);
    assert.ok(before?.server_pid);
    process.kill(Number(before.server_pid), 'SIGKILL');
    const health = `http://127.0.0.1:${i.config().port}/health`;
    await waitFor(async () => !(await getJson(health, fetch, 500)), 3000, 50);
    const back = await waitFor(() => getJson(health, fetch, 1000), 15_000);
    assert.equal(back?.name, 'lcc-mcp');
    assert.notEqual(readSupervisor(i.paths)?.server_pid, before.server_pid);
  } finally {
    await i.cleanup();
  }
});

test('init with a Cloudflare quick tunnel: the address comes from the tunnel program', async () => {
  const i = await install(['--tunnel', 'cloudflare', '--tunnel-program', FAKE_TUNNEL]);
  try {
    assert.equal(i.code, 0, i.text);
    const port = i.config().port;
    assert.equal(i.connectorUrl, `https://lcc-${port}.trycloudflare.com/mcp`);
    assert.match(i.text, /new address every time it starts/);
    assert.equal(readTunnelState(i.paths)?.url, `https://lcc-${port}.trycloudflare.com`);
    assert.equal(i.reachable, true);
    const { accessToken } = await signIn({ base: String(i.base), ownerKey: String(i.ownerKey), fetchImpl: i.fetchImpl });
    const status = await callTool({ base: String(i.base), token: accessToken, fetchImpl: i.fetchImpl }, 'status');
    assert.equal(status.data.ok, true);
    const tunnelPid = Number(readSupervisor(i.paths)?.tunnel_pid);
    assert.ok(tunnelPid);
    await i.service().remove();
    assert.throws(() => process.kill(tunnelPid, 0), 'the tunnel program ends with the service');
  } finally {
    await i.cleanup();
  }
});

test('init with ngrok: the address comes from its log', async () => {
  const i = await install(['--tunnel', 'ngrok', '--tunnel-program', FAKE_TUNNEL]);
  try {
    assert.equal(i.code, 0, i.text);
    assert.equal(i.connectorUrl, `https://lcc-${i.config().port}.ngrok-free.app/mcp`);
    const { accessToken } = await signIn({ base: String(i.base), ownerKey: String(i.ownerKey), fetchImpl: i.fetchImpl });
    assert.ok(accessToken);
  } finally {
    await i.cleanup();
  }
});

test('init with Tailscale Funnel: a route under a path, and uninstall data to take it away', async () => {
  const state = join(tempDir('lcc-ts-'), 'routes.json');
  process.env.FAKE_TS_STATE = state;
  const i = await install(['--tunnel', 'tailscale', '--tunnel-path', '/lcc', '--tunnel-program', FAKE_TAILSCALE]);
  try {
    assert.equal(i.code, 0, i.text);
    const port = i.config().port;
    assert.equal(i.connectorUrl, 'https://box.tailnet-example.ts.net/lcc/mcp');
    assert.deepEqual(JSON.parse(readFileSync(state, 'utf8')), { '/lcc': `http://127.0.0.1:${port}/lcc` });
    assert.equal(i.config().publicBase, 'https://box.tailnet-example.ts.net/lcc');
    const { accessToken } = await signIn({ base: String(i.base), ownerKey: String(i.ownerKey), fetchImpl: i.fetchImpl });
    const file = await callTool({ base: String(i.base), token: accessToken, fetchImpl: i.fetchImpl }, 'read_file', { path: 'hello.txt' });
    assert.equal(file.isError, false);
  } finally {
    delete process.env.FAKE_TS_STATE;
    await i.cleanup();
  }
});

test('init stops with a plain reason when it cannot go on', async () => {
  const noRoot = await install(['--no-defaults', '--yes', '--tunnel', 'none', '--service', 'none']);
  assert.equal(noRoot.code, 1);
  assert.match(noRoot.text, /--root <folder>/);
  const badTunnel = await install(['--tunnel', 'carrier-pigeon']);
  assert.equal(badTunnel.code, 1);
  assert.match(badTunnel.text, /tailscale, cloudflare, ngrok, none/);
  const missing = await install(['--tunnel', 'ngrok'], { env: { PATH: tempDir('lcc-empty-') } });
  assert.equal(missing.code, 1);
  assert.match(missing.text, /"ngrok" was not found\. Install it from https:\/\/ngrok\.com\/download/);
  const noFolder = await install(['--no-defaults', '--yes', '--tunnel', 'none', '--service', 'none', '--root', join(tmpdir(), 'no-such-folder-here')]);
  assert.equal(noFolder.code, 1);
  assert.match(noFolder.text, /does not exist/);
  const down = await install(['--tunnel', 'tailscale', '--tunnel-program', FAKE_TAILSCALE], { env: { FAKE_TS_DOWN: '1' } });
  process.env.FAKE_TS_DOWN = '1';
  try {
    const stopped = await install(['--tunnel', 'tailscale', '--tunnel-program', FAKE_TAILSCALE]);
    assert.equal(stopped.code, 1);
    assert.match(stopped.text, /Tailscale is not connected.*tailscale up/);
    assert.equal(existsSync(stopped.paths.configFile), false, 'nothing is written when the tunnel cannot work');
  } finally {
    delete process.env.FAKE_TS_DOWN;
    await down.cleanup();
  }
});

test('on Windows, init asks which shell to use and lists the ones it found', async () => {
  const bin = tempDir('lcc-winbin-');
  for (const name of ['powershell.EXE', 'cmd.EXE', 'bash.EXE']) writeFileSync(join(bin, name), '');
  const home = freshHome();
  const i = await install(['--no-defaults', '--tunnel', 'none', '--root', home.root, '--service', 'none'], {
    home,
    platform: 'win32',
    env: { PATH: bin, PATHEXT: '.EXE;.CMD' },
    answers: ['2'],
  });
  try {
    assert.equal(i.code, 0, i.text);
    assert.match(i.text, /which shell should it use\? Found on this computer: powershell, cmd, bash\./);
    assert.equal(i.config().shell.program, 'cmd');
    assert.equal(i.config().shell.enabled, false);
    assert.match(i.text, /Start the server yourself with: lcc-mcp supervise/);
  } finally {
    await i.cleanup();
  }
});

// The test above hands init a made up Windows. This one runs the real command on a real one.
test('on a real Windows computer, the command itself asks and lists shells that are there', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const home = freshHome();
  const cli = fileURLToPath(new URL('../bin/lcc-mcp.mjs', import.meta.url));
  const env = { ...process.env, LCC_MCP_HOME: home.app };
  const r = spawnSync(process.execPath, [cli, 'init', '--tunnel', 'none', '--root', home.root, '--service', 'none', '--claude', FAKE_CLAUDE, '--port', '47989'], { env, input: '2\n', encoding: 'utf8', windowsHide: true });
  const text = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, text);
  const found = /which shell should it use\? Found on this computer: ([a-z, ]+)\./.exec(text);
  assert.ok(found, text);
  const shells = found[1].split(', ');
  assert.ok(shells.length >= 2 && shells.includes('cmd'), `a Windows computer has cmd and at least one more: ${found[1]}`);
  const config = JSON.parse(readFileSync(join(home.app, 'config.json'), 'utf8'));
  assert.equal(config.shell.program, shells[1], 'the second shell in the list was the one picked');
  assert.equal(config.shell.enabled, false);
});

test('without --yes, init asks for the tunnel and the folder', async () => {
  const home = freshHome();
  const i = await install(['--no-defaults', '--service', 'none'], { home, answers: ['4', home.root] });
  try {
    assert.equal(i.code, 0, i.text);
    assert.match(i.text, /How should Claude reach this computer\?/);
    assert.match(i.questions.join('\n'), /Which folder may Claude read\?/);
    assert.equal(i.config().tunnel.kind, 'none');
    assert.deepEqual(i.config().roots, [home.root]);
  } finally {
    await i.cleanup();
  }
});

test('flags: values, repeats, switches and a missing value', () => {
  const f = parseFlags(['--yes', '--root', '/a', '--root=/b', '--port', '5000', 'extra'], { bool: ['yes'], many: ['root'] });
  assert.deepEqual(f.flags, { yes: true, port: '5000' });
  assert.deepEqual(f.lists, { root: ['/a', '/b'] });
  assert.deepEqual(f.rest, ['extra']);
  assert.throws(() => parseFlags(['--port']), /needs a value/);
});
