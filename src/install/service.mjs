// @ts-check
// Keep lcc-mcp running: register `lcc-mcp supervise` with the system's own service manager.
//
//   Linux, WSL with systemd   a systemd user unit
//   macOS                     a launchd agent
//   Windows                   a scheduled task that starts at logon
//   anything else             a background process (it does not come back after a reboot)
//
// What gets registered is always the supervisor, and the supervisor keeps the server and the tunnel
// process alive. So a killed server comes back the same way on every system.
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** @typedef {'systemd' | 'launchd' | 'schtasks' | 'background' | 'none'} ServiceKind */
/** @typedef {{ code: number, stdout: string, stderr: string }} RunResult */
/** @typedef {(file: string, args: string[]) => RunResult} Runner */
/** @typedef {{ registered: boolean, running: boolean, detail: string }} ServiceStatus */

/**
 * @typedef {object} ServiceSpec
 * @property {string} name                       the unit, agent or task name
 * @property {string} node                       full path of the node program
 * @property {string} bin                        full path of bin/lcc-mcp.mjs
 * @property {Record<string, string>} env        variables the service needs (PATH, LCC_MCP_HOME)
 * @property {import('../paths.mjs').AppPaths} paths
 */

export const SERVICE_KINDS = /** @type {ServiceKind[]} */ (['systemd', 'launchd', 'schtasks', 'background', 'none']);

/** @type {Runner} */
export function runCommand(file, args) {
  try {
    const stdout = execFileSync(file, args, { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    const err = /** @type {{ status?: number | null, stdout?: unknown, stderr?: unknown, message?: string }} */ (e);
    return { code: typeof err.status === 'number' ? err.status : 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || err.message || '') };
  }
}

/**
 * Which manager this system has.
 * @param {NodeJS.Platform} [platform]
 * @param {Runner} [run]
 * @returns {ServiceKind}
 */
export function pickService(platform = process.platform, run = runCommand) {
  if (platform === 'win32') return 'schtasks';
  if (platform === 'darwin') return 'launchd';
  if (platform === 'linux' && run('systemctl', ['--user', 'show-environment']).code === 0) return 'systemd';
  return 'background';
}

/** @param {string} value */
const unitQuote = (value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

/** @param {ServiceSpec} spec */
export function systemdUnit(spec) {
  const env = Object.entries(spec.env).map(([k, v]) => `Environment=${unitQuote(`${k}=${v}`)}`);
  return [
    '[Unit]',
    'Description=lcc-mcp, the bridge between Claude and this computer',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=${unitQuote(spec.node)} ${unitQuote(spec.bin)} supervise`,
    ...env,
    'Restart=always',
    'RestartSec=2',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** @param {string} s */
const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** @param {string} name */
export const launchdLabel = (name) => `com.lcc-mcp.${name}`;

/** @param {ServiceSpec} spec */
export function launchdPlist(spec) {
  const env = Object.entries(spec.env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`);
  const log = path.join(spec.paths.logDir, 'service.log');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${xml(launchdLabel(spec.name))}</string>`,
    '  <key>ProgramArguments</key>',
    `  <array><string>${xml(spec.node)}</string><string>${xml(spec.bin)}</string><string>supervise</string></array>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...env,
    '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * A scheduled task's command line is capped at 261 characters and would open a console window, so
 * the task runs a small script that starts the supervisor hidden.
 * @param {ServiceSpec} spec
 */
export function windowsLauncher(spec) {
  /** @param {string} s */
  const q = (s) => s.replace(/"/g, '""');
  const env = Object.entries(spec.env).map(([k, v]) => `env("${q(k)}") = "${q(v)}"`);
  return [
    "' Started by the lcc-mcp scheduled task. It runs the supervisor with no window.",
    'Set sh = CreateObject("WScript.Shell")',
    'Set env = sh.Environment("Process")',
    ...env,
    `sh.Run """${q(spec.node)}"" ""${q(spec.bin)}"" supervise", 0, False`,
    '',
  ].join('\r\n');
}

/**
 * The scheduled task as Task Scheduler's own XML. `schtasks /SC ONLOGON` asks for a task that runs
 * when anyone signs in, which Windows only lets an administrator make. A task that runs when this
 * one user signs in needs no administrator, and the XML form is the way to ask for it.
 * @param {string} launcher   full path of the .vbs launcher
 * @param {string} user       the account as `whoami` prints it
 */
export function windowsTaskXml(launcher, user) {
  /** @param {string} s */
  const x = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo><Description>lcc-mcp, the bridge between Claude and this computer</Description></RegistrationInfo>',
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${x(user)}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${x(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    `  <Actions Context="Author"><Exec><Command>wscript.exe</Command><Arguments>${x(`"${launcher}"`)}</Arguments></Exec></Actions>`,
    '</Task>',
    '',
  ].join('\r\n');
}

/** @param {number} pid */
function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The supervisor writes its pid here. Every manager can be asked "is it running" through it.
 * @param {import('../paths.mjs').AppPaths} paths
 * @returns {{ pid: number, server_pid?: number, tunnel_pid?: number } | null}
 */
export function readSupervisor(paths) {
  try {
    const row = JSON.parse(readFileSync(path.join(paths.stateDir, 'supervisor.json'), 'utf8'));
    return alive(Number(row.pid)) ? row : null;
  } catch {
    return null;
  }
}

/**
 * @param {import('../paths.mjs').AppPaths} paths
 * @param {number} [waitMs]
 */
async function stopSupervisor(paths, waitMs = 8000) {
  const row = readSupervisor(paths);
  if (!row) return;
  if (process.platform === 'win32') {
    // Windows has no signal the supervisor could catch, so its children are ended with it.
    runCommand('taskkill', ['/pid', String(row.pid), '/T', '/F']);
  } else {
    try {
      process.kill(row.pid, 'SIGTERM');
    } catch {
      return;
    }
  }
  const until = Date.now() + waitMs;
  while (alive(row.pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  if (alive(row.pid)) {
    try {
      process.kill(row.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/**
 * @typedef {object} Service
 * @property {ServiceKind} kind
 * @property {string} name
 * @property {() => Promise<void>} install    register it and start it
 * @property {() => Promise<void>} restart
 * @property {() => Promise<void>} stop
 * @property {() => Promise<void>} remove     stop it and take the registration away
 * @property {() => ServiceStatus} status
 * @property {string} startHint               the command a person types to start it
 * @property {string} where                   what was registered, for the install report
 */

/**
 * @param {ServiceKind} kind
 * @param {ServiceSpec} spec
 * @param {{ run?: Runner, home?: string, uid?: number }} [deps]
 * @returns {Service}
 */
export function createService(kind, spec, deps = {}) {
  const run = deps.run || runCommand;
  // The home folder from the user database, not from $HOME: the service manager reads the real one.
  const home = deps.home || os.userInfo().homedir;
  const { paths, name } = spec;
  const running = () => Boolean(readSupervisor(paths));
  /** @param {RunResult} r @param {string} what */
  const must = (r, what) => {
    if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
  };

  if (kind === 'systemd') {
    const unitFile = path.join(home, '.config', 'systemd', 'user', `${name}.service`);
    const unit = `${name}.service`;
    return {
      kind,
      name,
      where: unitFile,
      startHint: `systemctl --user start ${name}`,
      async install() {
        mkdirSync(path.dirname(unitFile), { recursive: true });
        writeFileSync(unitFile, systemdUnit(spec));
        must(run('systemctl', ['--user', 'daemon-reload']), 'systemctl daemon-reload');
        must(run('systemctl', ['--user', 'enable', unit]), 'systemctl enable');
        must(run('systemctl', ['--user', 'restart', unit]), 'systemctl start');
      },
      async restart() {
        must(run('systemctl', ['--user', 'restart', unit]), 'systemctl restart');
      },
      async stop() {
        run('systemctl', ['--user', 'stop', unit]);
      },
      async remove() {
        run('systemctl', ['--user', 'disable', '--now', unit]);
        rmSync(unitFile, { force: true });
        run('systemctl', ['--user', 'daemon-reload']);
      },
      status() {
        const registered = existsSync(unitFile);
        const active = registered && run('systemctl', ['--user', 'is-active', unit]).stdout.trim() === 'active';
        return { registered, running: active, detail: registered ? `systemd user unit ${unit}` : 'no systemd user unit' };
      },
    };
  }

  if (kind === 'launchd') {
    const label = launchdLabel(name);
    const plist = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    const domain = `gui/${deps.uid ?? os.userInfo().uid}`;
    const load = () => {
      if (run('launchctl', ['bootstrap', domain, plist]).code !== 0) must(run('launchctl', ['load', '-w', plist]), 'launchctl load');
    };
    const unload = () => {
      if (run('launchctl', ['bootout', `${domain}/${label}`]).code !== 0) run('launchctl', ['unload', plist]);
    };
    return {
      kind,
      name,
      where: plist,
      startHint: `launchctl kickstart ${domain}/${label}`,
      async install() {
        mkdirSync(path.dirname(plist), { recursive: true });
        mkdirSync(paths.logDir, { recursive: true });
        if (existsSync(plist)) unload();
        writeFileSync(plist, launchdPlist(spec));
        load();
      },
      async restart() {
        if (run('launchctl', ['kickstart', '-k', `${domain}/${label}`]).code !== 0) {
          unload();
          load();
        }
      },
      async stop() {
        unload();
        await stopSupervisor(paths);
      },
      async remove() {
        unload();
        await stopSupervisor(paths);
        rmSync(plist, { force: true });
      },
      status() {
        const registered = existsSync(plist);
        return { registered, running: registered && running(), detail: registered ? `launchd agent ${label}` : 'no launchd agent' };
      },
    };
  }

  if (kind === 'schtasks') {
    const launcher = path.join(paths.stateDir, 'service.vbs');
    const taskFile = path.join(paths.stateDir, 'service-task.xml');
    return {
      kind,
      name,
      where: `scheduled task ${name}`,
      startHint: `schtasks /Run /TN ${name}`,
      async install() {
        mkdirSync(paths.stateDir, { recursive: true });
        writeFileSync(launcher, windowsLauncher(spec));
        const who = run('whoami', []);
        if (who.code !== 0 || !who.stdout.trim()) throw new Error('whoami did not name the signed in account');
        // Task Scheduler reads UTF-16 with a byte order mark.
        writeFileSync(taskFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(windowsTaskXml(launcher, who.stdout.trim()), 'utf16le')]));
        const made = run('schtasks', ['/Create', '/TN', name, '/XML', taskFile, '/F']);
        rmSync(taskFile, { force: true });
        must(made, 'schtasks /Create');
        await stopSupervisor(paths);
        must(run('schtasks', ['/Run', '/TN', name]), 'schtasks /Run');
      },
      async restart() {
        await stopSupervisor(paths);
        must(run('schtasks', ['/Run', '/TN', name]), 'schtasks /Run');
      },
      async stop() {
        run('schtasks', ['/End', '/TN', name]);
        await stopSupervisor(paths);
      },
      async remove() {
        run('schtasks', ['/End', '/TN', name]);
        await stopSupervisor(paths);
        run('schtasks', ['/Delete', '/TN', name, '/F']);
        rmSync(launcher, { force: true });
      },
      status() {
        const registered = run('schtasks', ['/Query', '/TN', name]).code === 0;
        return { registered, running: registered && running(), detail: registered ? `scheduled task ${name}` : 'no scheduled task' };
      },
    };
  }

  if (kind === 'background') {
    // Returns once the supervisor has written its record, so "is it running" is true right after.
    const start = async () => {
      mkdirSync(paths.logDir, { recursive: true });
      const out = openSync(path.join(paths.logDir, 'service.log'), 'a');
      const child = spawn(spec.node, [spec.bin, 'supervise'], { detached: true, stdio: ['ignore', out, out], env: { ...process.env, ...spec.env }, windowsHide: true });
      child.unref();
      closeSync(out);
      for (let i = 0; i < 50 && !readSupervisor(paths); i++) await new Promise((r) => setTimeout(r, 100));
    };
    return {
      kind,
      name,
      where: 'a background process (it will not start by itself after a reboot)',
      startHint: 'lcc-mcp restart',
      async install() {
        await stopSupervisor(paths);
        await start();
      },
      async restart() {
        await stopSupervisor(paths);
        await start();
      },
      async stop() {
        await stopSupervisor(paths);
      },
      async remove() {
        await stopSupervisor(paths);
      },
      status() {
        return { registered: true, running: running(), detail: 'the background process' };
      },
    };
  }

  return {
    kind: 'none',
    name,
    where: 'nothing registered',
    startHint: 'lcc-mcp supervise',
    async install() {},
    async restart() {},
    async stop() {
      await stopSupervisor(paths);
    },
    async remove() {
      await stopSupervisor(paths);
    },
    status() {
      const up = running();
      return { registered: false, running: up, detail: 'no service, started by hand' };
    },
  };
}

/**
 * What `init` registered, so the other commands can find it again.
 * @param {import('../paths.mjs').AppPaths} paths
 * @returns {{ kind: ServiceKind, name: string, node: string, bin: string, env: Record<string, string> } | null}
 */
export function readServiceRecord(paths) {
  try {
    const row = JSON.parse(readFileSync(path.join(paths.stateDir, 'service.json'), 'utf8'));
    return SERVICE_KINDS.includes(row.kind) && typeof row.name === 'string' ? row : null;
  } catch {
    return null;
  }
}

/**
 * @param {import('../paths.mjs').AppPaths} paths
 * @param {{ kind: ServiceKind, name: string, node: string, bin: string, env: Record<string, string> }} row
 */
export function writeServiceRecord(paths, row) {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(paths.stateDir, 'service.json'), `${JSON.stringify(row, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The service as recorded, or one that only knows the supervisor's pid when nothing was recorded.
 * @param {import('../paths.mjs').AppPaths} paths
 * @param {{ run?: Runner }} [deps]
 * @returns {Service}
 */
export function recordedService(paths, deps = {}) {
  const row = readServiceRecord(paths);
  if (!row) return createService('none', { name: 'lcc-mcp', node: process.execPath, bin: '', env: {}, paths }, deps);
  return createService(row.kind, { name: row.name, node: row.node, bin: row.bin, env: row.env, paths }, deps);
}
