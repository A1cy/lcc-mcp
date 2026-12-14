// @ts-check
// lcc-mcp supervise: what the service runs. It keeps two things alive, the server and (for the
// tunnels that need one) the tunnel program, and starts either again when it dies.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { readSupervisor } from '../install/service.mjs';
import { addressFrom, tunnelPlan } from '../install/tunnels.mjs';
import { resolveProgram } from '../install/which.mjs';
import { appPaths } from '../paths.mjs';

const BIN = fileURLToPath(new URL('../../bin/lcc-mcp.mjs', import.meta.url));
const LOG_CAP = 5 * 1024 * 1024;

/**
 * The public address right now. A quick tunnel gets a new one on every start, so the supervisor
 * writes the live one to tunnel.json and that wins over the config file.
 * @param {import('../paths.mjs').AppPaths} paths
 * @param {import('../config.mjs').Config} config
 */
export function currentBase(paths, config) {
  const t = readTunnelState(paths);
  return (t?.url || config.publicBase).replace(/\/+$/, '');
}

/**
 * @param {import('../paths.mjs').AppPaths} paths
 * @returns {{ kind: string, url: string | null, pid?: number, problem?: string, since: string } | null}
 */
export function readTunnelState(paths) {
  try {
    return JSON.parse(readFileSync(path.join(paths.stateDir, 'tunnel.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {object} opts
 * @param {import('../paths.mjs').AppPaths} opts.paths
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {(line: string) => void} [opts.log]
 * @returns {{ done: Promise<number>, stop: () => void }}
 */
export function supervise({ paths, env = process.env, log = console.log }) {
  mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });
  const config = loadConfig(paths);
  const port = Number(env.LCC_MCP_PORT || config.port);
  const plan = tunnelPlan(config.tunnel, port, config.publicBase);
  const stateFile = path.join(paths.stateDir, 'supervisor.json');
  const tunnelFile = path.join(paths.stateDir, 'tunnel.json');
  const started = new Date().toISOString();
  /** @type {import('node:child_process').ChildProcess | null} */
  let server = null;
  /** @type {import('node:child_process').ChildProcess | null} */
  let tunnel = null;
  /** @type {string | null} */
  let liveBase = null;
  let stopping = false;
  /** @type {Set<NodeJS.Timeout>} */
  const timers = new Set();
  /** @type {(code: number) => void} */
  let finish = () => {};
  const done = new Promise((/** @type {(code: number) => void} */ resolve) => (finish = resolve));

  /** @param {string} name @param {unknown} value */
  const writeState = (name, value) => {
    const tmp = `${name}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(tmp, name);
  };
  const record = () => writeState(stateFile, { pid: process.pid, started, server_pid: server?.pid, tunnel_pid: tunnel?.pid });
  /** @param {string | null} url @param {string} [problem] */
  const recordTunnel = (url, problem) => writeState(tunnelFile, { kind: plan.kind, url, pid: tunnel?.pid, ...(problem ? { problem } : {}), since: new Date().toISOString() });
  /** @param {string} file */
  const logFd = (file) => {
    const full = path.join(paths.logDir, file);
    if (existsSync(full) && statSync(full).size > LOG_CAP) renameSync(full, full.replace(/\.log$/, '.1.log'));
    return openSync(full, 'a');
  };
  /** @param {() => void} fn @param {number} ms */
  const later = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!stopping) fn();
    }, ms);
    timers.add(t);
  };

  let serverDelay = 1000;
  function startServer() {
    const fd = logFd('server.log');
    const born = Date.now();
    const child = spawn(process.execPath, [BIN, 'serve'], {
      env: { ...env, ...(liveBase ? { LCC_MCP_PUBLIC_BASE: liveBase } : {}) },
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    closeSync(fd);
    server = child;
    record();
    log(`server started (pid ${child.pid})`);
    child.on('exit', (code) => {
      if (server === child) server = null;
      if (stopping) return;
      serverDelay = Date.now() - born > 10_000 ? 1000 : Math.min(serverDelay * 2, 15_000);
      log(`server ended (code ${code}), starting it again in ${serverDelay / 1000} s`);
      later(startServer, serverDelay);
    });
  }

  let tunnelDelay = 2000;
  function startTunnel() {
    if (!plan.process || !plan.program) return;
    const cmd = resolveProgram(config.tunnel?.program || plan.program, plan.process, process.platform, env);
    if (!cmd) {
      recordTunnel(null, `The program "${plan.program}" was not found.`);
      log(`tunnel: "${plan.program}" was not found, looking again in 15 s`);
      later(startTunnel, 15_000);
      return;
    }
    const born = Date.now();
    const child = spawn(cmd.file, cmd.args, { env, stdio: ['ignore', 'pipe', 'pipe'], shell: cmd.shell, windowsHide: true });
    tunnel = child;
    record();
    recordTunnel(plan.urlPattern ? null : plan.fixedBase, plan.urlPattern ? 'The tunnel has not printed its address yet.' : undefined);
    log(`tunnel started (${plan.program}, pid ${child.pid})`);
    let seen = '';
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      try {
        appendFileSync(path.join(paths.logDir, 'tunnel.log'), chunk);
      } catch {
        // A full disk must not stop the tunnel.
      }
      if (!plan.urlPattern) return;
      seen = (seen + chunk.toString('utf8')).slice(-65_536);
      const url = addressFrom(seen, plan.urlPattern);
      if (url && url !== liveBase) {
        liveBase = url;
        recordTunnel(url);
        log(`tunnel address: ${url}`);
        // The server tells Claude its own public address, so it starts again with the new one.
        if (server) server.kill();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', () => {});
    child.on('exit', (code) => {
      if (tunnel === child) tunnel = null;
      if (stopping) return;
      tunnelDelay = Date.now() - born > 30_000 ? 2000 : Math.min(tunnelDelay * 2, 30_000);
      recordTunnel(null, `The tunnel program ended (code ${code}).`);
      log(`tunnel ended (code ${code}), starting it again in ${tunnelDelay / 1000} s`);
      later(startTunnel, tunnelDelay);
    });
  }

  function stop() {
    if (stopping) return;
    stopping = true;
    for (const t of timers) clearTimeout(t);
    const kids = [server, tunnel].filter((c) => c !== null);
    let left = kids.length;
    const end = () => {
      rmSync(stateFile, { force: true });
      rmSync(tunnelFile, { force: true });
      finish(0);
    };
    if (!left) return end();
    const hard = setTimeout(() => {
      for (const k of kids) k.kill('SIGKILL');
    }, 5000);
    for (const k of kids) {
      k.once('exit', () => {
        if (--left === 0) {
          clearTimeout(hard);
          end();
        }
      });
      k.kill();
    }
  }

  rmSync(tunnelFile, { force: true });
  record();
  if (plan.process) startTunnel();
  startServer();
  return { done, stop };
}

/**
 * @param {string[]} _args
 * @returns {Promise<number>}
 */
export async function run(_args) {
  const paths = appPaths();
  const other = readSupervisor(paths);
  if (other && other.pid !== process.pid) {
    console.error(`lcc-mcp: already running (pid ${other.pid}). Use "lcc-mcp restart" to start it again.`);
    return 1;
  }
  const stamp = () => new Date().toISOString();
  const s = supervise({ paths, log: (line) => console.log(`${stamp()} ${line}`) });
  process.once('SIGINT', s.stop);
  process.once('SIGTERM', s.stop);
  return await s.done;
}
