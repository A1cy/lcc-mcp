// @ts-check
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createService, launchdPlist, pickService, readServiceRecord, recordedService, systemdUnit, windowsLauncher, windowsTaskXml, writeServiceRecord } from '../src/install/service.mjs';
import { detectSystem, shellsFound } from '../src/install/system.mjs';
import { addressFrom, tailscaleBase, tunnelPlan } from '../src/install/tunnels.mjs';
import { sandbox } from './helpers.mjs';
import { tempDir } from './install-helpers.mjs';

function spec() {
  const box = sandbox();
  return {
    name: 'lcc-mcp',
    node: '/opt/node 20/bin/node',
    bin: '/opt/lcc-mcp/bin/lcc-mcp.mjs',
    env: { PATH: '/opt/node 20/bin:/usr/bin', LCC_MCP_HOME: '/data/100% mine' },
    paths: box.paths,
  };
}

/** A runner that records what it was asked to run. @param {Record<string, number>} [codes] */
function recorder(codes = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @type {import('../src/install/service.mjs').Runner} */
  const run = (file, args) => {
    const line = [file, ...args].join(' ');
    calls.push(line);
    const hit = Object.keys(codes).find((k) => line.includes(k));
    const stdout = line.includes('is-active') ? 'active\n' : file === 'whoami' ? 'desk\\user\r\n' : '';
    return { code: hit ? codes[hit] : 0, stdout, stderr: hit ? 'refused' : '' };
  };
  return { calls, run };
}

test('the systemd unit runs the supervisor, restarts always and carries the environment', () => {
  const unit = systemdUnit(spec());
  assert.match(unit, /^ExecStart="\/opt\/node 20\/bin\/node" "\/opt\/lcc-mcp\/bin\/lcc-mcp\.mjs" supervise$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^Environment="PATH=\/opt\/node 20\/bin:\/usr\/bin"$/m);
  assert.match(unit, /^Environment="LCC_MCP_HOME=\/data\/100%% mine"$/m, 'a percent sign is doubled for systemd');
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test('systemd: install, restart, status and remove use the user manager', async () => {
  const home = tempDir('lcc-home-');
  const r = recorder();
  const service = createService('systemd', spec(), { run: r.run, home });
  await service.install();
  const unitFile = join(home, '.config', 'systemd', 'user', 'lcc-mcp.service');
  assert.equal(readFileSync(unitFile, 'utf8'), systemdUnit(spec()).replace(/lcc-test-\w+/g, (m) => m));
  assert.deepEqual(r.calls, ['systemctl --user daemon-reload', 'systemctl --user enable lcc-mcp.service', 'systemctl --user restart lcc-mcp.service']);
  assert.deepEqual(service.status(), { registered: true, running: true, detail: 'systemd user unit lcc-mcp.service' });
  assert.equal(service.startHint, 'systemctl --user start lcc-mcp');
  await service.remove();
  assert.equal(existsSync(unitFile), false);
  assert.ok(r.calls.includes('systemctl --user disable --now lcc-mcp.service'));
  assert.equal(service.status().registered, false);
});

test('systemd: a manager that refuses is reported with its own words', async () => {
  const r = recorder({ enable: 1 });
  const service = createService('systemd', spec(), { run: r.run, home: tempDir('lcc-home-') });
  await assert.rejects(service.install(), /systemctl enable failed: refused/);
});

test('the launchd agent keeps the supervisor alive and escapes its values', async () => {
  const s = { ...spec(), env: { PATH: '/usr/bin', NOTE: 'a<b&c' } };
  const plist = launchdPlist(s);
  assert.match(plist, /<key>Label<\/key><string>com\.lcc-mcp\.lcc-mcp<\/string>/);
  assert.match(plist, /<string>supervise<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<string>a&lt;b&amp;c<\/string>/);
  const home = tempDir('lcc-home-');
  const r = recorder();
  const service = createService('launchd', s, { run: r.run, home, uid: 501 });
  await service.install();
  const file = join(home, 'Library', 'LaunchAgents', 'com.lcc-mcp.lcc-mcp.plist');
  assert.equal(existsSync(file), true);
  assert.deepEqual(r.calls, [`launchctl bootstrap gui/501 ${file}`]);
  await service.remove();
  assert.ok(r.calls.includes('launchctl bootout gui/501/com.lcc-mcp.lcc-mcp'));
  assert.equal(existsSync(file), false);
});

test('launchd: an older system that has no bootstrap falls back to load', async () => {
  const r = recorder({ bootstrap: 5 });
  const service = createService('launchd', spec(), { run: r.run, home: tempDir('lcc-home-'), uid: 501 });
  await service.install();
  assert.match(r.calls[1], /^launchctl load -w /);
});

test('the Windows task starts at logon through a hidden launcher script', async () => {
  const s = { ...spec(), node: 'C:\\Program Files\\nodejs\\node.exe', bin: 'C:\\Users\\user\\lcc\\bin\\lcc-mcp.mjs', env: { LCC_MCP_HOME: 'C:\\Users\\user\\lcc "home"' } };
  const script = windowsLauncher(s);
  assert.match(script, /sh\.Run """C:\\Program Files\\nodejs\\node\.exe"" ""C:\\Users\\user\\lcc\\bin\\lcc-mcp\.mjs"" supervise", 0, False/);
  assert.match(script, /env\("LCC_MCP_HOME"\) = "C:\\Users\\user\\lcc ""home"""/);
  const r = recorder();
  const service = createService('schtasks', s, { run: r.run });
  await service.install();
  // The task is made from XML with a trigger for this one account, which needs no administrator.
  assert.equal(r.calls[0], 'whoami');
  assert.match(r.calls[1], /^schtasks \/Create \/TN lcc-mcp \/XML .*service-task\.xml \/F$/);
  assert.equal(r.calls[2], 'schtasks /Run /TN lcc-mcp');
  assert.equal(existsSync(join(s.paths.stateDir, 'service.vbs')), true);
  assert.equal(existsSync(join(s.paths.stateDir, 'service-task.xml')), false, 'the XML file is removed once the task exists');
  const xml = windowsTaskXml('C:\\Users\\user\\a & b\\service.vbs', 'desk\\user');
  assert.match(xml, /<LogonTrigger><Enabled>true<\/Enabled><UserId>desk\\user<\/UserId><\/LogonTrigger>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<Command>wscript\.exe<\/Command><Arguments>&quot;C:\\Users\\user\\a &amp; b\\service\.vbs&quot;<\/Arguments>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  await service.remove();
  assert.ok(r.calls.includes('schtasks /Delete /TN lcc-mcp /F'));
  assert.equal(existsSync(join(s.paths.stateDir, 'service.vbs')), false);
});

test('each system gets its own manager, and Linux without systemd gets a background process', () => {
  const ok = recorder();
  const none = recorder({ 'show-environment': 1 });
  assert.equal(pickService('win32', ok.run), 'schtasks');
  assert.equal(pickService('darwin', ok.run), 'launchd');
  assert.equal(pickService('linux', ok.run), 'systemd');
  assert.equal(pickService('linux', none.run), 'background');
  assert.equal(pickService('freebsd', ok.run), 'background');
});

test('what init registered is written down and found again', () => {
  const s = spec();
  assert.equal(readServiceRecord(s.paths), null);
  assert.equal(recordedService(s.paths).kind, 'none');
  writeServiceRecord(s.paths, { kind: 'systemd', name: 'lcc-mcp-two', node: s.node, bin: s.bin, env: s.env });
  assert.equal(readServiceRecord(s.paths)?.name, 'lcc-mcp-two');
  const again = recordedService(s.paths, { run: recorder().run });
  assert.equal(again.kind, 'systemd');
  assert.equal(again.startHint, 'systemctl --user start lcc-mcp-two');
});

test('the system is named, and WSL is told apart from Linux', () => {
  assert.equal(detectSystem('win32', {}, '10.0').kind, 'windows');
  assert.equal(detectSystem('darwin', {}, '24.0').kind, 'macos');
  assert.equal(detectSystem('linux', {}, '6.8.0-generic').kind, 'linux');
  assert.equal(detectSystem('linux', {}, '6.6.0-microsoft-standard-WSL2').kind, 'wsl');
  assert.equal(detectSystem('linux', { WSL_DISTRO_NAME: 'Ubuntu' }, '6.8.0').kind, 'wsl');
  assert.ok(shellsFound().length >= 1);
});

test('tunnel plans: what runs, and how the address is found', () => {
  const quick = tunnelPlan({ kind: 'cloudflare' }, 47800);
  assert.deepEqual(quick.process, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:47800']);
  assert.equal(quick.fixedBase, null);
  assert.equal(addressFrom('2026 INF |  https://calm-river-example.trycloudflare.com  |', quick.urlPattern), 'https://calm-river-example.trycloudflare.com');
  assert.equal(addressFrom('no address here', quick.urlPattern), null);

  const named = tunnelPlan({ kind: 'cloudflare', detail: 'laptop' }, 47800, 'https://bridge.example.com/');
  assert.deepEqual(named.process, ['tunnel', '--no-autoupdate', 'run', '--url', 'http://127.0.0.1:47800', 'laptop']);
  assert.equal(named.fixedBase, 'https://bridge.example.com');
  assert.equal(named.urlPattern, null);
  assert.throws(() => tunnelPlan({ kind: 'cloudflare', detail: 'laptop' }, 47800), /--public-url/);

  const ngrok = tunnelPlan({ kind: 'ngrok' }, 47800);
  assert.deepEqual(ngrok.process, ['http', '47800', '--log', 'stdout', '--log-format', 'json']);
  assert.equal(addressFrom('{"msg":"started tunnel","url":"https://demo-example.ngrok-free.app"}', ngrok.urlPattern), 'https://demo-example.ngrok-free.app');
  const ngrokFixed = tunnelPlan({ kind: 'ngrok' }, 47800, 'https://your-domain.ngrok.app');
  assert.equal(ngrokFixed.process?.at(-1), '--url=https://your-domain.ngrok.app');
  assert.equal(ngrokFixed.fixedBase, 'https://your-domain.ngrok.app');

  const funnel = tunnelPlan({ kind: 'tailscale', path: '/lcc/' }, 47800, 'https://box.tailnet-example.ts.net/lcc');
  assert.equal(funnel.process, null);
  assert.deepEqual(funnel.setup, [['funnel', '--bg', '--set-path', '/lcc', 'http://127.0.0.1:47800/lcc']]);
  assert.deepEqual(funnel.teardown, [['funnel', '--https=443', '--set-path', '/lcc', 'off']]);
  assert.deepEqual(tunnelPlan({ kind: 'tailscale' }, 47800).setup, [['funnel', '--bg', '--set-path', '/', 'http://127.0.0.1:47800']]);
  assert.throws(() => tunnelPlan({ kind: 'tailscale', path: '/a b; echo' }, 47800), /must start with \//);

  const none = tunnelPlan(undefined, 47800);
  assert.equal(none.fixedBase, 'http://127.0.0.1:47800');
  assert.equal(tunnelPlan({ kind: 'none' }, 47800, 'https://proxy.example.com').fixedBase, 'https://proxy.example.com');
});

test('the Tailscale address comes from its status, or a fix line when it cannot', () => {
  const up = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tailnet-example.ts.net.' } });
  assert.deepEqual(tailscaleBase(up, '/lcc'), { ok: true, base: 'https://box.tailnet-example.ts.net/lcc' });
  assert.deepEqual(tailscaleBase(up), { ok: true, base: 'https://box.tailnet-example.ts.net' });
  const stopped = tailscaleBase(JSON.stringify({ BackendState: 'Stopped' }));
  assert.equal(stopped.ok, false);
  assert.match(stopped.ok ? '' : stopped.fix, /tailscale up/);
  assert.equal(tailscaleBase('not json').ok, false);
  assert.equal(tailscaleBase(JSON.stringify({ BackendState: 'Running', Self: {} })).ok, false);
});
