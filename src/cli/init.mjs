// @ts-check
// lcc-mcp init: from nothing to a server that answers Claude. It picks the tunnel, the shared
// folders and the port, writes the one config file, makes the owner key, registers the service and
// prints the connector address. Every question has a flag, so `--yes` runs it with no prompts.
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, parseConfig, saveConfig } from '../config.mjs';
import { SERVICE_KINDS, createService, pickService, readSupervisor, runCommand, writeServiceRecord } from '../install/service.mjs';
import { askLine, detectSystem, getJson, parseFlags, portInUse, shellsFound, waitFor } from '../install/system.mjs';
import { TUNNEL_KINDS, TUNNEL_PROGRAMS, tailscaleBase, tunnelPlan } from '../install/tunnels.mjs';
import { resolveProgram, which } from '../install/which.mjs';
import { appPaths, expandHome } from '../paths.mjs';
import { freePort } from '../server.mjs';
import { createStore } from '../store.mjs';
import { VERSION } from '../version.mjs';
import { readTunnelState } from './supervise.mjs';

const BIN = fileURLToPath(new URL('../../bin/lcc-mcp.mjs', import.meta.url));

export const INIT_HELP = `lcc-mcp init [options]

  --yes                 ask nothing, take the flags and the defaults
  --root <folder>       a folder Claude may read (repeat for more)
  --tunnel <kind>       tailscale, cloudflare, ngrok or none
  --public-url <url>    the address you already own (a named Cloudflare tunnel, an ngrok domain, your own proxy)
  --tunnel-name <name>  cloudflare: the named tunnel to run
  --tunnel-path <path>  tailscale: publish under this path, for an address other servers share
  --tunnel-program <p>  the tunnel program, when it is not on PATH
  --port <number>       the local port (default ${DEFAULT_PORT}, or a free one)
  --shell <program>     the shell the shell tool uses once you turn it on
  --claude <path>       the Claude Code command, when it is not on PATH
  --service <kind>      systemd, launchd, schtasks, background or none (default: what this system has)
  --service-name <name> the name to register (default lcc-mcp)
  --force               set up again over an existing install (the owner key stays)`;

/**
 * @typedef {object} InitIo
 * @property {(line?: string) => void} out
 * @property {(question: string, fallback?: string) => Promise<string>} ask
 */

/** @returns {InitIo} */
function terminalIo() {
  return { out: (line = '') => console.log(line), ask: askLine };
}

/**
 * @param {InitIo} io
 * @param {string} question
 * @param {{ value: string, label: string }[]} options
 */
async function choose(io, question, options) {
  io.out(question);
  options.forEach((o, i) => io.out(`  ${i + 1}. ${o.label}`));
  for (;;) {
    const answer = await io.ask('Number:', '1');
    const picked = options[Number(answer) - 1] || options.find((o) => o.value === answer);
    if (picked) return picked.value;
    io.out(`Type a number from 1 to ${options.length}.`);
  }
}

class Stop extends Error {}

/**
 * @param {object} opts
 * @param {string[]} opts.args
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {InitIo} opts.io
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {import('../install/service.mjs').Runner} [opts.run]
 * @param {NodeJS.Platform} [opts.platform]
 * @param {number} [opts.waitMs]   how long to wait for the server and the tunnel
 * @returns {Promise<{ code: number, base?: string, connectorUrl?: string, ownerKey?: string | null, service?: string, reachable?: boolean, seconds?: number }>}
 */
export async function runInit({ args, env = process.env, io, fetchImpl = fetch, run = runCommand, platform = process.platform, waitMs = 40_000 }) {
  const started = Date.now();
  const { flags, lists } = parseFlags(args, { bool: ['yes', 'force', 'help'], many: ['root'] });
  if (flags.help) {
    io.out(INIT_HELP);
    return { code: 0 };
  }
  const yes = Boolean(flags.yes);
  /** @param {string} name */
  const text = (name) => (typeof flags[name] === 'string' ? String(flags[name]) : undefined);
  const paths = appPaths(env);
  const system = detectSystem(platform, env);
  io.out(`lcc-mcp ${VERSION} on ${system.label}`);

  try {
    /** @type {import('../config.mjs').Config | null} */
    let old = null;
    if (existsSync(paths.configFile)) {
      if (!flags.force) {
        io.out(`This computer is already set up (${paths.configFile}).`);
        io.out('Run "lcc-mcp doctor" to check it, or "lcc-mcp init --force" to set it up again. The owner key stays.');
        return { code: 1 };
      }
      try {
        old = parseConfig(JSON.parse(readFileSync(paths.configFile, 'utf8')));
      } catch {
        old = null;
      }
    }

    // 1. The tunnel.
    const found = TUNNEL_KINDS.filter((k) => k !== 'none' && which(String(TUNNEL_PROGRAMS[k]), env, platform));
    let kind = text('tunnel');
    if (!kind) {
      if (yes) {
        kind = found[0];
        if (!kind) throw new Stop('No tunnel program was found. Install Tailscale, cloudflared or ngrok, or pass --tunnel none with --public-url.');
      } else {
        kind = await choose(io, 'How should Claude reach this computer?', [
          ...TUNNEL_KINDS.filter((k) => k !== 'none').map((k) => ({ value: k, label: `${k}${found.includes(k) ? '' : ' (not installed)'}` })),
          { value: 'none', label: 'none, I have my own address' },
        ]);
      }
    }
    if (!TUNNEL_KINDS.includes(/** @type {any} */ (kind))) throw new Stop(`--tunnel must be one of: ${TUNNEL_KINDS.join(', ')}.`);
    const tunnelKind = /** @type {import('../install/tunnels.mjs').TunnelKind} */ (kind);
    /** @type {import('../install/tunnels.mjs').TunnelConfig} */
    const tunnel = { kind: tunnelKind };
    if (text('tunnel-name')) tunnel.detail = text('tunnel-name');
    if (text('tunnel-path')) tunnel.path = text('tunnel-path');
    if (text('tunnel-program')) tunnel.program = path.resolve(expandHome(String(text('tunnel-program'))));
    const programName = TUNNEL_PROGRAMS[tunnelKind];
    const program = programName ? resolveProgram(tunnel.program || programName, [], platform, env) : null;
    if (programName && !program) {
      throw new Stop(`The program "${programName}" was not found. Install it from ${tunnelPlan({ kind: tunnelKind, detail: undefined }, 1).install} and run init again.`);
    }

    // 2. The folders Claude may read.
    let roots = lists.root || [];
    if (!roots.length) {
      if (yes) throw new Stop('Name at least one folder Claude may read: --root <folder>');
      const answer = await io.ask('Which folder may Claude read? (more than one: separate with commas)', process.cwd());
      roots = answer.split(',').map((s) => s.trim()).filter(Boolean);
    }
    roots = roots.map((r) => path.resolve(expandHome(r)));
    for (const r of roots) {
      if (!existsSync(r) || !statSync(r).isDirectory()) throw new Stop(`The folder ${r} does not exist.`);
      if (path.parse(r).root === r) throw new Stop(`${r} is the whole disk. Share a folder instead.`);
      if (r === os.homedir()) io.out(`Note: ${r} is your whole home folder. Claude will be able to read everything in it that the rules do not refuse.`);
    }

    // 3. The shell the shell tool uses once it is turned on. It stays off.
    const shells = shellsFound(env, platform);
    let shell = text('shell');
    if (!shell) {
      if (platform === 'win32' && !yes && shells.length > 1) {
        shell = await choose(
          io,
          `The shell tool is off. If you turn it on later, which shell should it use? Found on this computer: ${shells.join(', ')}.`,
          shells.map((s) => ({ value: s, label: s })),
        );
      } else {
        shell = shells[0] || (platform === 'win32' ? 'powershell' : 'sh');
      }
    }

    // 4. The local port.
    let port = Number(text('port') || 0);
    if (port) {
      if (await portInUse(port)) throw new Stop(`Port ${port} is already in use. Pick another with --port, or leave it out and a free one is picked.`);
    } else {
      port = (await portInUse(DEFAULT_PORT)) ? await freePort() : DEFAULT_PORT;
    }

    // 5. Claude Code, by full path, because a service does not get your shell's PATH.
    const claudeGiven = text('claude');
    const claude = claudeGiven ? path.resolve(expandHome(claudeGiven)) : which('claude', env, platform);
    const claudeOk = Boolean(claude && resolveProgram(claude, [], platform, env));

    // 6. The public address, where it can be known before anything runs.
    let known = text('public-url');
    if (known && !/^https?:\/\//.test(known)) throw new Stop('--public-url must start with https://');
    if (tunnelKind === 'tailscale' && !known && program) {
      const status = run(program.file, [...program.args, 'status', '--json']);
      const tb = tailscaleBase(status.stdout, tunnel.path);
      if (!tb.ok) throw new Stop(`${tb.problem} ${tb.fix}`);
      known = tb.base;
    }
    const plan = tunnelPlan(tunnel, port, known);
    const local = `http://127.0.0.1:${port}`;

    // 7. The config file and the owner key.
    const config = parseConfig({
      publicBase: plan.fixedBase || local,
      port,
      roots,
      shell: { enabled: old?.shell.enabled ?? false, program: shell, timeoutSeconds: old?.shell.timeoutSeconds ?? 120 },
      ...(old ? { rules: old.rules, addons: old.addons } : {}),
      dispatch: { wallMinutes: old?.dispatch.wallMinutes ?? 30, maxSessions: old?.dispatch.maxSessions ?? 3, claude: claudeOk && claude ? claude : 'claude' },
      tunnel,
    });
    saveConfig(paths, config);
    const store = createStore(paths);
    const ownerKey = store.hasOwnerKey() ? null : store.newOwnerKey();
    io.out(`Config written to ${paths.configFile}`);

    // 8. One shot tunnel commands (Tailscale keeps the route itself).
    for (const step of plan.setup) {
      if (!program) break;
      const r = run(program.file, [...program.args, ...step]);
      if (r.code !== 0) {
        throw new Stop(`"${programName} ${step.join(' ')}" failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}\nRun it by hand to see why, then run init again.`);
      }
    }

    // 9. The service.
    const wanted = /** @type {import('../install/service.mjs').ServiceKind} */ (text('service') || pickService(platform, run));
    if (!SERVICE_KINDS.includes(wanted)) throw new Stop(`--service must be one of: ${SERVICE_KINDS.join(', ')}.`);
    const dirs = [path.dirname(process.execPath), claudeOk && claude ? path.dirname(claude) : '', program && program.file !== process.execPath ? path.dirname(program.file.replace(/^"|"$/g, '')) : ''];
    const pathSep = platform === 'win32' ? ';' : ':';
    const servicePath = [...new Set([...dirs, ...String(env.PATH || env.Path || '').split(pathSep)].filter(Boolean))].join(pathSep);
    const spec = {
      name: text('service-name') || env.LCC_MCP_SERVICE || 'lcc-mcp',
      node: process.execPath,
      bin: BIN,
      env: { PATH: servicePath, ...(env.LCC_MCP_HOME ? { LCC_MCP_HOME: env.LCC_MCP_HOME } : {}) },
      paths,
    };
    // The server child must be alive too, so another lcc-mcp on the same port is not taken for this one.
    const healthy = () => getJson(`${local}/health`, fetchImpl, 2000).then((h) => (h?.name === 'lcc-mcp' && readSupervisor(paths)?.server_pid ? h : null));
    let service = createService(wanted, spec, { run });
    /** @type {string | null} */
    let problem = null;
    try {
      await service.install();
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e);
    }
    writeServiceRecord(paths, { kind: service.kind, name: spec.name, node: spec.node, bin: spec.bin, env: spec.env });
    let up = wanted === 'none' || problem ? null : await waitFor(healthy, Math.min(waitMs, 20_000));
    if (wanted !== 'none' && !up && wanted !== 'background') {
      io.out(`The ${wanted} service did not start${problem ? ` (${problem})` : ''}. Using a background process instead.`);
      await service.remove().catch(() => {});
      service = createService('background', spec, { run });
      await service.install();
      writeServiceRecord(paths, { kind: 'background', name: spec.name, node: spec.node, bin: spec.bin, env: spec.env });
      up = await waitFor(healthy, Math.min(waitMs, 20_000));
    }
    if (wanted !== 'none' && !up) {
      throw new Stop(`The server did not start. Look at ${path.join(paths.logDir, 'server.log')}, then run "lcc-mcp doctor".`);
    }

    // 10. The public address, through the tunnel.
    let base = config.publicBase;
    let reachable = false;
    if (wanted !== 'none') {
      if (plan.urlPattern) {
        const state = await waitFor(() => {
          const t = readTunnelState(paths);
          return t?.url ? t : null;
        }, waitMs);
        if (state?.url) base = state.url;
      }
      const meta = await waitFor(async () => {
        const doc = await getJson(`${base}/.well-known/oauth-protected-resource`, fetchImpl, 5000);
        return doc?.resource === `${base}/mcp` ? doc : null;
      }, plan.kind === 'none' ? Math.min(waitMs, 10_000) : waitMs, 1000);
      reachable = Boolean(meta);
    }

    // 11. What the owner needs next.
    const pending = Boolean(plan.urlPattern) && base === config.publicBase;
    io.out('');
    io.out(`Service: ${service.kind === 'none' ? 'not registered. Start the server yourself with: lcc-mcp supervise' : service.where}`);
    io.out(`Shared folders: ${roots.join(', ')}`);
    io.out(`Shell tool: ${config.shell.enabled ? `on, in ${shell}` : `off. To turn it on, set "shell": { "enabled": true } in the config file, then run: lcc-mcp restart`}`);
    if (!claudeOk) io.out('Claude Code was not found, so dispatch_session will refuse until it is installed. "lcc-mcp doctor" has the fix line.');
    io.out('');
    io.out(pending ? 'Connector URL: not known yet, the tunnel has not printed its address. Run "lcc-mcp doctor" in a minute.' : `Connector URL: ${base}/mcp`);
    io.out(ownerKey ? `Owner key: ${ownerKey}` : 'Owner key: unchanged. Run "lcc-mcp rotate" if you need a new one.');
    if (ownerKey) io.out('The owner key is shown this one time. Only its hash is stored. Keep it like a password.');
    io.out('');
    if (service.kind !== 'none' && !reachable) {
      io.out('The public address does not answer yet. A new tunnel can take a minute. Run "lcc-mcp doctor" to see what is missing.');
    }
    if (plan.urlPattern) io.out('This tunnel gets a new address every time it starts. "lcc-mcp doctor" prints the current one.');
    io.out('Next:');
    io.out('  1. In Claude, open Settings, then Connectors, add a custom connector and paste the connector URL.');
    io.out('  2. When the sign in page opens, paste the owner key.');
    io.out('  3. Run "lcc-mcp canary" to prove the safe defaults on this computer.');
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    io.out(`Ready in ${seconds} s.`);
    return { code: 0, base, connectorUrl: `${base}/mcp`, ownerKey, service: service.kind, reachable, seconds };
  } catch (e) {
    if (e instanceof Stop) {
      io.out(`lcc-mcp init: ${e.message}`);
      return { code: 1 };
    }
    throw e;
  }
}

/**
 * @param {string[]} args
 * @returns {Promise<number>}
 */
export async function run(args) {
  return (await runInit({ args, io: terminalIo() })).code;
}
