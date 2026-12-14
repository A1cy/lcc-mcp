// @ts-check
// The small commands: off, on, restart, rotate, uninstall.
import { existsSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { recordedService, runCommand } from '../install/service.mjs';
import { askLine, getJson, parseFlags, portInUse, waitFor } from '../install/system.mjs';
import { TUNNEL_PROGRAMS, tunnelPlan } from '../install/tunnels.mjs';
import { resolveProgram } from '../install/which.mjs';
import { appPaths } from '../paths.mjs';
import { createStore } from '../store.mjs';

/** @param {string[]} _args */
export async function off(_args) {
  const paths = appPaths();
  createStore(paths).setOff(true);
  console.log('lcc-mcp is off. Every call from Claude is refused until you run: lcc-mcp on');
  console.log('Sessions that are already running finish on their own.');
  return 0;
}

/** @param {string[]} _args */
export async function on(_args) {
  const paths = appPaths();
  createStore(paths).setOff(false);
  console.log('lcc-mcp is on again.');
  return 0;
}

/** @param {string[]} _args */
export async function restart(_args) {
  const paths = appPaths();
  const config = loadConfig(paths);
  const service = recordedService(paths);
  if (service.kind === 'none') {
    console.log('No service is registered on this computer. Stop "lcc-mcp supervise" and start it again, or run "lcc-mcp init --force".');
    return 1;
  }
  await service.restart();
  const port = Number(process.env.LCC_MCP_PORT || config.port);
  const up = await waitFor(() => getJson(`http://127.0.0.1:${port}/health`, fetch, 2000).then((h) => h?.name === 'lcc-mcp'), 20_000);
  console.log(up ? `Restarted (${service.status().detail}).` : `Restarted, but nothing answers on port ${port} yet. Run "lcc-mcp doctor".`);
  return up ? 0 : 1;
}

/** @param {string[]} _args */
export async function rotate(_args) {
  const paths = appPaths();
  const key = createStore(paths).newOwnerKey();
  console.log('New owner key (shown this one time, only its hash is stored):');
  console.log(`Owner key: ${key}`);
  console.log('Every token issued under the old key is gone. In Claude, disconnect the connector, connect it again and paste the new key.');
  return 0;
}

/**
 * Take lcc-mcp off this computer: the service, the tunnel route it made, the config and the keys.
 * @param {string[]} args
 */
export async function uninstall(args) {
  const { flags } = parseFlags(args, { bool: ['yes'] });
  const paths = appPaths();
  if (!flags.yes) {
    const answer = await askLine(`Remove the lcc-mcp service, its config (${paths.configDir}) and its keys and logs (${paths.stateDir})? Type yes:`);
    if (answer.toLowerCase() !== 'yes') {
      console.log('Nothing was removed.');
      return 1;
    }
  }
  /** @type {import('../config.mjs').Config | null} */
  let config = null;
  try {
    config = loadConfig(paths);
  } catch {
    config = null;
  }

  const service = recordedService(paths);
  await service.remove();
  console.log(`Service: removed (${service.kind === 'none' ? 'none was registered' : service.where}).`);

  if (config?.tunnel && config.tunnel.kind !== 'none') {
    const plan = tunnelPlan(config.tunnel, config.port, config.publicBase);
    const program = resolveProgram(config.tunnel.program || String(TUNNEL_PROGRAMS[plan.kind]), []);
    for (const step of plan.teardown) {
      if (!program) break;
      const r = runCommand(program.file, [...program.args, ...step]);
      console.log(`Tunnel: ${plan.program} ${step.join(' ')} ${r.code === 0 ? 'done' : `failed, run it by hand (${r.stderr.trim().split('\n').pop()})`}`);
    }
  }

  // Only files lcc-mcp wrote are deleted, and a folder goes only when nothing else is left in it.
  /** @param {string} dir */
  const dropIfEmpty = (dir) => {
    try {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // Something else lives there. Leave it.
    }
  };
  for (const name of ['owner.json', 'tokens.json', 'codes.json', 'clients.json', 'lock.json', 'service.json', 'service.vbs', 'service-task.xml', 'supervisor.json', 'tunnel.json', 'OFF']) {
    rmSync(path.join(paths.stateDir, name), { force: true });
  }
  const leftovers = existsSync(paths.stateDir) ? readdirSync(paths.stateDir, { withFileTypes: true }).filter((d) => d.isFile() && /\.tmp$/.test(d.name)) : [];
  for (const entry of leftovers) rmSync(path.join(paths.stateDir, entry.name), { force: true });
  rmSync(paths.sessionsDir, { recursive: true, force: true });
  rmSync(paths.logDir, { recursive: true, force: true });
  dropIfEmpty(paths.stateDir);
  rmSync(paths.configFile, { force: true });
  dropIfEmpty(paths.configDir);
  const left = [paths.stateDir, paths.configDir].filter((d) => existsSync(d));
  console.log(`Config, keys and logs: removed.${left.length ? ` These folders hold other files and were left: ${left.join(', ')}` : ''}`);

  if (config) {
    const free = await waitFor(async () => !(await portInUse(config.port)), 8000);
    console.log(free ? `Port ${config.port}: free.` : `Port ${config.port}: something still listens there.`);
    if (!free) return 1;
  }
  console.log('lcc-mcp is gone from this computer. In Claude, remove the connector too.');
  return 0;
}
