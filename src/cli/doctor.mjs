// @ts-check
// lcc-mcp doctor: look at every link between Claude and this computer, and for each broken one
// print what is wrong and the exact line that fixes it.
import { readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { recordedService, runCommand } from '../install/service.mjs';
import { getJson, portInUse } from '../install/system.mjs';
import { TUNNEL_PROGRAMS, tunnelPlan } from '../install/tunnels.mjs';
import { resolveProgram } from '../install/which.mjs';
import { appPaths } from '../paths.mjs';
import { createStore } from '../store.mjs';
import { currentBase, readTunnelState } from './supervise.mjs';

/** @typedef {{ name: string, state: 'pass' | 'fail' | 'note', detail: string, fix?: string }} Finding */

/** The first Claude Code that can run a hook which refuses when the hook itself fails. */
export const MIN_CLAUDE_CODE = [2, 1, 295];

/**
 * Where an organisation puts settings no user can override. A policy there can stop Claude Code
 * from running hooks, and the fence of a dispatched session is a hook.
 * @param {NodeJS.Platform} platform
 * @param {NodeJS.ProcessEnv} env
 */
export function policyFile(platform, env) {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') return path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode', 'managed-settings.json');
  return '/etc/claude-code/managed-settings.json';
}

/**
 * Every file a policy can sit in: the main one, the drop-in folder beside it, and on Windows the
 * older ProgramData place.
 * @param {string} main
 * @param {NodeJS.Platform} platform
 * @param {NodeJS.ProcessEnv} env
 */
export function policyFiles(main, platform, env) {
  const join = platform === 'win32' ? path.win32.join : path.join;
  const dirname = platform === 'win32' ? path.win32.dirname : path.dirname;
  const files = [main];
  if (platform === 'win32') files.push(join(env.ProgramData || 'C:\\ProgramData', 'ClaudeCode', 'managed-settings.json'));
  for (const file of [...files]) {
    const dropIns = join(dirname(file), 'managed-settings.d');
    try {
      for (const name of readdirSync(dropIns).sort()) if (name.endsWith('.json')) files.push(join(dropIns, name));
    } catch {
      // No drop-in folder, which is the usual case.
    }
  }
  return files;
}

/**
 * Where the owner's own Claude Code settings are.
 * @param {NodeJS.ProcessEnv} env
 */
export function userSettingsFile(env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.claude'), 'settings.json');
}

/**
 * Walk the same discovery steps Claude takes before it can sign in.
 * @param {string} base
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<string | null>} null when sign in can start, else what went wrong
 */
async function signInProblem(base, fetchImpl) {
  const resource = await getJson(`${base}/.well-known/oauth-protected-resource`, fetchImpl);
  if (!resource) return 'the address does not answer, or what answers there is not lcc-mcp';
  if (resource.resource !== `${base}/mcp`) return `the server there says its address is ${String(resource.resource).replace(/\/mcp$/, '')}`;
  const as = await getJson(`${base}/.well-known/oauth-authorization-server`, fetchImpl);
  if (!as?.registration_endpoint || as.issuer !== base) return 'the sign in details it publishes point somewhere else';
  try {
    const res = await fetchImpl(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(6000) });
    if (res.status !== 401 || !String(res.headers.get('www-authenticate')).includes(base)) return `a call with no token got ${res.status} instead of a sign in request`;
  } catch {
    return 'the address stopped answering';
  }
  return null;
}

/**
 * @param {object} opts
 * @param {import('../paths.mjs').AppPaths} opts.paths
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {import('../install/service.mjs').Runner} [opts.run]
 * @param {NodeJS.Platform} [opts.platform]
 * @param {string} [opts.policy]   the Claude Code policy file to look at, for tests
 * @param {string} [opts.userSettings]   the owner's Claude Code settings file, for tests
 * @returns {Promise<{ ok: boolean, findings: Finding[], connectorUrl: string | null }>}
 */
export async function runDoctor({ paths, env = process.env, fetchImpl = fetch, run = runCommand, platform = process.platform, policy = policyFile(platform, env), userSettings = userSettingsFile(env) }) {
  /** @type {Finding[]} */
  const findings = [];
  /** @param {string} name @param {string} detail */
  const pass = (name, detail) => findings.push({ name, state: 'pass', detail });
  /** @param {string} name @param {string} detail */
  const note = (name, detail) => findings.push({ name, state: 'note', detail });
  /** @param {string} name @param {string} detail @param {string} fix */
  const fail = (name, detail, fix) => findings.push({ name, state: 'fail', detail, fix });
  const done = (/** @type {string | null} */ connectorUrl = null) => ({ ok: findings.every((f) => f.state !== 'fail'), findings, connectorUrl });

  /** @type {import('../config.mjs').Config} */
  let config;
  try {
    config = loadConfig(paths);
  } catch (e) {
    fail('Config', String(e instanceof Error ? e.message : e), 'lcc-mcp init');
    return done();
  }
  pass('Config', paths.configFile);
  const store = createStore(paths);
  if (store.hasOwnerKey()) pass('Owner key', 'set');
  else fail('Owner key', 'No owner key exists, so nobody can sign in.', 'lcc-mcp rotate');
  if (store.isOff()) note('Off switch', 'On. Every call is refused until you run: lcc-mcp on');

  // The server and the service that keeps it running.
  const port = Number(env.LCC_MCP_PORT || config.port);
  const local = `http://127.0.0.1:${port}`;
  const health = await getJson(`${local}/health`, fetchImpl, 3000);
  const serverUp = health?.name === 'lcc-mcp';
  const service = recordedService(paths, { run });
  const status = service.status();
  if (serverUp) {
    pass('Server', `lcc-mcp ${health.version} answers on 127.0.0.1:${port}`);
  } else if (await portInUse(port)) {
    fail('Port', `Port ${port} is used by another program, so the server cannot start.`, `Set "port" in ${paths.configFile} to a free port, then run: lcc-mcp restart`);
  } else if (status.running) {
    fail('Server', `The service is running but nothing answers on 127.0.0.1:${port}. The reason is in ${path.join(paths.logDir, 'server.log')}.`, 'lcc-mcp restart');
  }
  if (service.kind === 'none') {
    if (serverUp) note('Service', 'Not registered. The server runs only while "lcc-mcp supervise" runs.');
    else fail('Service', 'Nothing keeps the server running and it is not up.', 'lcc-mcp init --force');
  } else if (status.running) {
    pass('Service', status.detail);
  } else if (status.registered) {
    fail('Service', `${status.detail} is registered but not running.`, service.startHint);
  } else {
    fail('Service', `The service is not registered (${status.detail}).`, 'lcc-mcp init --force');
  }

  // Claude Code, for dispatch_session.
  const claude = resolveProgram(config.dispatch.claude, ['--version'], platform, env);
  if (claude) {
    // The fence of a dispatched session is a hook that must fail closed, which older versions cannot do.
    const said = run(claude.file, claude.args);
    const found = said.code === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(said.stdout) : null;
    const version = found ? found.slice(1, 4).map(Number) : null;
    const tooOld = version ? [0, 1, 2].reduce((sign, i) => sign || Math.sign(version[i] - MIN_CLAUDE_CODE[i]), 0) < 0 : false;
    if (tooOld) {
      fail(
        'Claude Code',
        `${config.dispatch.claude} is version ${version?.join('.')}. A dispatched session is only fenced to the shared folders from ${MIN_CLAUDE_CODE.join('.')} on.`,
        'Update it with: npm install -g @anthropic-ai/claude-code',
      );
    } else {
      pass('Claude Code', `${config.dispatch.claude}${version ? `, version ${version.join('.')}` : ' (its version could not be read)'}`);
    }
    /** @type {string[]} */
    let stops = [];
    let policyAt = policy;
    for (const file of policyFiles(policy, platform, env)) {
      /** @type {Record<string, unknown>} */
      let managed = {};
      try {
        managed = JSON.parse(readFileSync(file, 'utf8')) || {};
      } catch {
        continue; // No policy file there, which is the usual case.
      }
      const found = ['allowManagedHooksOnly', 'disableAllHooks'].filter((k) => managed[k] === true);
      if (found.length) {
        stops = found;
        policyAt = file;
        break;
      }
    }
    if (stops.length) {
      fail(
        'Claude Code policy',
        `A policy on this computer (${policyAt}) sets ${stops.join(' and ')}, so Claude Code will not run the fence of a dispatched session. lcc-mcp withholds the answer of every session that reads without it, so dispatch_session cannot work here.`,
        `Ask whoever manages this computer to lift it, or leave dispatch_session unused. read_file and status are not affected.`,
      );
    }
    try {
      const own = JSON.parse(readFileSync(userSettings, 'utf8'))?.hooks || {};
      const adding = ['SessionStart', 'UserPromptSubmit'].filter((k) => Array.isArray(own[k]) && own[k].length);
      if (adding.length) {
        note(
          'Your Claude Code hooks',
          `Your own settings (${userSettings}) run a command on ${adding.join(' and ')}. It runs in dispatched sessions too, and what it prints goes into the session, where the caller can ask for it. The fence checks what a session reads with a tool, not what your hooks hand it.`,
        );
      }
    } catch {
      // No settings file of the owner's, or one that does not parse: nothing to say.
    }
  } else {
    fail(
      'Claude Code',
      `The command "${config.dispatch.claude}" was not found, so dispatch_session cannot start a session.`,
      `Install it with: npm install -g @anthropic-ai/claude-code   (or set "dispatch.claude" in ${paths.configFile} to its full path, then run: lcc-mcp restart)`,
    );
  }

  // The tunnel.
  const plan = tunnelPlan(config.tunnel, port, config.publicBase);
  const base = currentBase(paths, config);
  let tunnelOk = true;
  if (plan.kind !== 'none') {
    const programName = String(TUNNEL_PROGRAMS[plan.kind]);
    const program = resolveProgram(config.tunnel?.program || programName, [], platform, env);
    if (!program) {
      tunnelOk = false;
      fail('Tunnel', `The program "${programName}" was not found.`, `Install it from ${plan.install}, then run: lcc-mcp restart`);
    } else if (plan.process) {
      const t = readTunnelState(paths);
      const ready = t && !t.problem && (plan.urlPattern ? Boolean(t.url) : true);
      if (ready) {
        pass('Tunnel', `${plan.kind}, ${t.url}`);
      } else {
        tunnelOk = false;
        const why = t?.problem || (serverUp ? 'The tunnel program has not been started.' : 'The service that starts it is not running.');
        fail('Tunnel', `The ${plan.kind} tunnel is not ready. ${why}`, `lcc-mcp restart   (its output is in ${path.join(paths.logDir, 'tunnel.log')})`);
      }
    } else {
      const r = run(program.file, [...program.args, 'funnel', 'status']);
      if (r.code === 0 && r.stdout.includes(`127.0.0.1:${port}`)) {
        pass('Tunnel', `${plan.kind}, ${base}`);
      } else {
        tunnelOk = false;
        fail('Tunnel', 'Tailscale Funnel has no route to this server.', `tailscale ${plan.setup[0].join(' ')}`);
      }
    }
  }

  // Sign in, through the public address.
  if (store.isOff()) {
    note('Sign in', 'Not checked while the off switch is on.');
  } else if (serverUp && tunnelOk) {
    const problem = await signInProblem(base, fetchImpl);
    if (!problem) {
      pass('Sign in', `Claude can start sign in at ${base}/mcp`);
    } else {
      fail(
        'Sign in',
        `Claude cannot sign in through ${base}: ${problem}.`,
        plan.urlPattern
          ? `lcc-mcp restart   (then look at "${plan.ready}" again)`
          : `Set "publicBase" in ${paths.configFile} to the address your tunnel gives this computer, then run: lcc-mcp restart`,
      );
    }
  } else {
    note('Sign in', 'Not checked, because the lines above must be fixed first.');
  }
  return done(serverUp && tunnelOk ? `${base}/mcp` : null);
}

/**
 * @param {string[]} _args
 * @returns {Promise<number>}
 */
export async function run(_args) {
  const { ok, findings, connectorUrl } = await runDoctor({ paths: appPaths() });
  const label = { pass: 'OK  ', fail: 'FAIL', note: 'NOTE' };
  for (const f of findings) {
    console.log(`  ${label[f.state]}  ${f.name}: ${f.detail}`);
    if (f.fix) console.log(`        Fix: ${f.fix}`);
  }
  console.log('');
  if (connectorUrl) console.log(`Connector URL: ${connectorUrl}`);
  console.log(ok ? 'Everything Claude needs is in place.' : `${findings.filter((f) => f.state === 'fail').length} thing(s) to fix. Run each Fix line, then run "lcc-mcp doctor" again.`);
  return ok ? 0 : 1;
}
