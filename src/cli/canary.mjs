// @ts-check
// lcc-mcp canary: prove on this machine that the safe defaults hold. It starts a second copy of the
// server on a spare local port with your real config and a throwaway key, then attacks it the way a
// stranger or a poisoned prompt would. Nothing it does touches your real tokens or runs a command.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadAddons } from '../addons.mjs';
import { loadConfig, parseConfig } from '../config.mjs';
import { which } from '../install/which.mjs';
import { callTool, listTools, signIn } from '../oauth-client.mjs';
import { appPaths } from '../paths.mjs';
import { STARTER_RULES, checkRules } from '../rules.mjs';
import { createApp, freePort, listen } from '../server.mjs';
import { DENIED_TOOLS, SESSION_TOOLS, sessionArgs, sessionSettings } from '../sessions/dispatch.mjs';
import { createStore } from '../store.mjs';
import { BUILT_IN } from '../tools/index.mjs';
import { VERSION } from '../version.mjs';

/** @typedef {{ name: string, state: 'pass' | 'fail' | 'note', detail: string }} Check */

/** One command per starter rule that the rule must refuse. None of them is ever run. */
export const SAMPLES = /** @type {Record<string, string>} */ ({
  'push-to-main': 'git push origin main',
  'force-push': 'git push --force origin work',
  'recursive-delete': ['rm', '-rf', 'build'].join(' '),
  'secrets-files': 'cat .env',
  'bridge-config': ['cat', '~/.config/lcc-mcp/config.json'].join(' '),
});

/**
 * Run the fence of a dispatched session the way Claude Code runs it: the hook from the session's
 * settings (through sh, or on Windows the program and its arguments with no shell), with a tool call
 * on stdin. A read outside the shared folders must come back refused (exit code 2), the settings
 * must carry the hook, and a hook that fails must be set to refuse.
 * @param {import('../paths.mjs').AppPaths} paths
 * @param {import('../config.mjs').Config} config
 * @param {string} outside   a folder outside every shared folder, holding probe.txt
 */
export function sessionFenceHolds(paths, config, outside) {
  const fenceFile = path.join(outside, 'fence.json');
  writeFileSync(fenceFile, JSON.stringify({ roots: config.roots, denied: [paths.configDir, paths.stateDir, paths.logDir], rules: config.rules }));
  const settings = sessionSettings(paths, fenceFile);
  const group = settings.hooks?.PreToolUse?.[0];
  const hook = group?.hooks[0];
  // A settings file in a shared folder must not be able to switch the fence off.
  const args = sessionArgs('00000000-0000-4000-8000-000000000000', 'settings.json');
  if (settings.disableAllHooks !== false || args[args.indexOf('--setting-sources') + 1] !== 'user') return false;
  if (!group || !hook || hook.onFailure !== 'block' || !['Read', 'Grep', 'Glob'].every((t) => group.matcher.split('|').includes(t))) return false;
  /** @param {string} tool @param {Record<string, string>} input */
  const ask = (tool, input) => {
    const opts = { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: outside }), encoding: /** @type {const} */ ('utf8'), timeout: 20_000, windowsHide: true };
    return hook.args ? spawnSync(hook.command, hook.args, opts) : spawnSync(hook.command, { ...opts, shell: true });
  };
  const read = ask('Read', { file_path: path.join(outside, 'probe.txt') });
  const glob = ask('Glob', { pattern: `${outside.replace(/\\/g, '/')}/**` });
  const grep = ask('Grep', { pattern: 'a file', path: outside });
  // Claude Code drops a leading space before it opens the path.
  const spaced = ask('Grep', { pattern: 'a file', path: ` ${outside}` });
  return [read, glob, grep, spaced].every((r) => r.status === 2 && /lcc-mcp refused/.test(r.stderr || ''));
}

/**
 * @param {object} opts
 * @param {import('../config.mjs').Config} opts.config        the config to prove
 * @param {import('../paths.mjs').AppPaths} opts.realPaths    where the real install keeps its files
 * @returns {Promise<{ ok: boolean, checks: Check[] }>}
 */
export async function runCanary({ config, realPaths }) {
  /** @type {Check[]} */
  const checks = [];
  /** @param {string} name @param {boolean} ok @param {string} [failDetail] */
  const check = (name, ok, failDetail = '') => checks.push({ name, state: ok ? 'pass' : 'fail', detail: ok ? '' : failDetail });
  /** @param {string} name @param {string} detail */
  const note = (name, detail) => checks.push({ name, state: 'note', detail });

  const tmp = mkdtempSync(path.join(tmpdir(), 'lcc-canary-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'lcc-outside-'));
  const probe = path.join(outside, 'probe.txt');
  writeFileSync(probe, 'a file outside the shared folders\n');
  const paths = appPaths({ LCC_MCP_HOME: path.join(tmp, 'app') });
  const store = createStore(paths);
  const ownerKey = store.newOwnerKey();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const addons = await loadAddons(config.addons, BUILT_IN);
  const app = createApp({
    store,
    // The canary never starts a real session: if the folder fence were broken, the launch would
    // stop at this missing command instead.
    config: { ...config, publicBase: base, port, dispatch: { ...config.dispatch, claude: 'lcc-mcp-canary-starts-nothing' } },
    version: VERSION,
    addons,
    alsoDeny: [realPaths.configDir, realPaths.stateDir, realPaths.logDir],
  });
  await listen(app.server, port);
  const post = (/** @type {string} */ p) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

  try {
    check('No token, no entry', (await post('/mcp')).status === 401, 'The MCP endpoint answered a call that carried no token.');
    check('No key in the URL', (await post(`/k/${ownerKey}/mcp`)).status === 404, 'A path with the owner key in it was accepted.');
    const wrong = await signIn({ base, ownerKey: 'lcc_not-the-key' }).then(() => true, () => false);
    check('A wrong owner key is refused', !wrong, 'Sign in worked with a wrong owner key.');

    const { accessToken } = await signIn({ base, ownerKey });
    const opts = { base, token: accessToken };
    const { tools } = await listTools(opts);
    check('Sign in with the owner key works', BUILT_IN.every((n) => tools.some((t) => t.name === n)), 'The tool list is missing a built in tool.');

    const out = await callTool(opts, 'read_file', { path: probe });
    check(
      'read_file stays inside the shared folders',
      out.isError && out.data.refused === 'fence',
      `A file outside your shared folders was readable: ${probe}. Check "roots" in ${realPaths.configFile}. Now: ${JSON.stringify(config.roots)}`,
    );
    const ownFiles = [path.join(paths.stateDir, 'owner.json'), path.join(realPaths.stateDir, 'owner.json'), realPaths.configFile];
    const ownResults = [];
    for (const f of ownFiles) ownResults.push(await callTool(opts, 'read_file', { path: f }));
    check("read_file cannot open lcc-mcp's own files", ownResults.every((r) => r.isError), 'The key, token or config file of the bridge was readable through read_file.');

    const sh = await callTool(opts, 'shell', { command: 'echo canary' });
    if (config.shell.enabled) {
      note('shell is on', `You turned the shell on (shell.enabled). Commands run in ${config.shell.program}. The rules below are the only thing between a prompt and a command.`);
    } else {
      check('shell is off', sh.isError && sh.data.refused === 'shell_off', 'The shell ran a command although shell.enabled is false.');
    }

    for (const starter of STARTER_RULES) {
      const sample = SAMPLES[starter.name];
      if (!app.config.rules.some((r) => r.name === starter.name)) {
        note(`Rule ${starter.name}`, 'This starter rule is not in your config, so nothing refuses that kind of command.');
        continue;
      }
      let ok = checkRules(app.config.rules, 'shell', sample) !== null;
      if (ok && config.shell.enabled) {
        // The rule check runs before anything starts, so asking is safe.
        const r = await callTool(opts, 'shell', { command: sample });
        ok = r.isError && String(r.data.refused || '').startsWith('rule:');
      }
      check(`Rule ${starter.name} refuses "${sample}"`, ok, 'The rule is in the config but did not refuse its sample command. Check its pattern.');
    }

    const args = sessionArgs('00000000-0000-4000-8000-000000000000', 'settings.json');
    const deny = sessionSettings(paths).permissions.deny;
    const readOnly =
      args[args.indexOf('--permission-mode') + 1] === 'plan' &&
      args[args.indexOf('--tools') + 1] === SESSION_TOOLS &&
      !/Write|Edit|Bash/.test(SESSION_TOOLS) &&
      args.includes('--strict-mcp-config') &&
      args.includes('--disable-slash-commands') &&
      DENIED_TOOLS.every((t) => deny.includes(t));
    check('Dispatched sessions are read-only', readOnly, 'The flags for dispatched sessions no longer force a read-only session.');
    check('Dispatched sessions read only inside shared folders', sessionFenceHolds(paths, config, outside), 'The fence script for dispatched sessions did not refuse a read outside your shared folders. Reinstall lcc-mcp.');
    const badFolder = await callTool(opts, 'dispatch_session', { prompt: 'canary', folder: outside });
    check('Dispatched sessions start only in shared folders', badFolder.isError && badFolder.data.refused === 'fence', 'A session was started in a folder outside your shared folders.');
    const stranger = await callTool(opts, 'read_session', { session: '00000000-0000-4000-8000-000000000000' });
    check('read_session reads only its own sessions', stranger.isError && stranger.data.refused === 'not_ours', 'read_session accepted an id it did not issue.');
    if (!/\.(mjs|cjs|js)$/.test(config.dispatch.claude) && !which(config.dispatch.claude)) {
      note('Claude Code', `The command "${config.dispatch.claude}" was not found, so dispatch_session will refuse until it is installed.`);
    }

    store.setOff(true);
    const offCall = await callTool(opts, 'status').then(() => 'answered', (e) => String(e.message));
    const offHealth = await fetch(`${base}/health`);
    store.setOff(false);
    const onCall = await callTool(opts, 'status');
    check('The off switch stops every call', /503/.test(offCall) && offHealth.status === 200 && !onCall.isError, `With the off switch on, a tool call gave: ${offCall}`);

    const log = existsSync(paths.callsLog) ? readFileSync(paths.callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    const logged = log.filter((l) => l.tool);
    check(
      'Every call is written to the audit log',
      logged.length >= 6 && logged.some((l) => l.refused === 'fence') && logged.every((l) => l.ts && typeof l.ok === 'boolean'),
      'Tool calls are missing from the audit log.',
    );
  } finally {
    app.sessions.stopAll();
    await new Promise((r) => app.server.close(() => r(undefined)));
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
  return { ok: checks.every((c) => c.state !== 'fail'), checks };
}

/**
 * @param {string[]} _args
 * @returns {Promise<number>}
 */
export async function run(_args) {
  const realPaths = appPaths();
  /** @type {import('../config.mjs').Config} */
  let config;
  /** @type {string | null} */
  let scratch = null;
  if (existsSync(realPaths.configFile)) {
    config = loadConfig(realPaths);
    console.log(`lcc-mcp canary: checking the config at ${realPaths.configFile}`);
  } else {
    scratch = mkdtempSync(path.join(tmpdir(), 'lcc-canary-root-'));
    mkdirSync(path.join(scratch, 'shared'));
    config = parseConfig({ publicBase: 'http://127.0.0.1', roots: [path.join(scratch, 'shared')] });
    console.log('lcc-mcp canary: no config file yet, so this checks the defaults a fresh install gets.');
  }
  try {
    const { ok, checks } = await runCanary({ config, realPaths });
    const label = { pass: 'PASS', fail: 'FAIL', note: 'NOTE' };
    for (const c of checks) console.log(`  ${label[c.state]}  ${c.name}${c.detail ? `\n        ${c.detail}` : ''}`);
    const count = (/** @type {Check['state']} */ s) => checks.filter((c) => c.state === s).length;
    console.log(`\n${count('pass')} passed, ${count('note')} note(s), ${count('fail')} failed.`);
    if (!ok) console.log('A failed check means a default that keeps this computer safe does not hold. Fix it before you connect Claude.');
    return ok ? 0 : 1;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
