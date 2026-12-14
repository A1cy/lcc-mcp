#!/usr/bin/env node
// @ts-check
// npm run docs:test: run every command the README tells a reader to type.
//
// Every fenced block marked `sh` in README.md is read line by line and executed against the packed
// tarball in a clean home folder. A line this script does not know how to run fails the test, so a
// command cannot be added to the README without being executed here.
//
// What the sandbox changes, and prints when it does:
//   - "npm install -g lcc-mcp" installs the tarball `npm pack` just made, into a temp prefix.
//   - `init` gets a free port, a background process as its service (so nothing is registered on this
//     computer), and stand-ins for the tunnel program and for Claude Code.
//   - A public address is answered by the local server, the way the tunnel would hand it over.
// The real service managers and two real tunnels are proven by `npm run walk`, not here.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const fixtures = join(repo, 'tests', 'fixtures');
const MIN_COMMANDS = 8;

const T = mkdtempSync(join(tmpdir(), 'lcc-docs-'));
const id = T.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, 'x');
const home = join(T, 'home');
const prefix = join(T, 'install');
const installedRoot = join(prefix, 'node_modules', 'lcc-mcp');
const installedBin = join(installedRoot, 'bin', 'lcc-mcp.mjs');
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, HOME: home, USERPROFILE: home, LCC_MCP_HOME: join(home, 'app') };
delete env.LCC_MCP_PORT;
delete env.LCC_MCP_PUBLIC_BASE;
const configFile = join(home, 'app', 'config.json');
let ran = 0;

/** @param {unknown} cond @param {string} what */
function must(cond, what) {
  if (!cond) throw new Error(what);
}

/** @param {string} cmd @param {string[]} args @param {object} [more] */
function sh(cmd, args, more = {}) {
  // On Windows npm is a .cmd file, which only starts through the command interpreter, as one line.
  const viaShell = process.platform === 'win32' && cmd === 'npm';
  const line = [cmd, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  const opts = { encoding: /** @type {const} */ ('utf8'), env, windowsHide: true, ...more };
  const r = viaShell ? spawnSync(line, { ...opts, shell: true }) : spawnSync(cmd, args, opts);
  return { code: r.status ?? 1, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/** The installed command. @param {string[]} args */
const lcc = (args) => sh(process.execPath, [installedBin, ...args]);

/** @returns {Promise<number>} a port nothing listens on */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {net.AddressInfo} */ (s.address());
      s.close(() => resolve(port));
    });
  });
}

/** Any address that is not local is answered by the local server, the way the tunnel would. */
const tunnelFetch = /** @type {typeof fetch} */ (
  (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== '127.0.0.1') {
      const { port } = JSON.parse(readFileSync(configFile, 'utf8'));
      url.protocol = 'http:';
      url.host = `127.0.0.1:${port}`;
    }
    return fetch(url, init);
  }
);

/**
 * The commands of every `sh` block, in reading order.
 * @param {string} markdown
 * @returns {{ line: string, at: number }[]}
 */
export function commandsIn(markdown) {
  /** @type {{ line: string, at: number }[]} */
  const found = [];
  let inside = false;
  markdown.split(/\r?\n/).forEach((text, i) => {
    const fence = /^```(\S*)\s*$/.exec(text);
    if (fence) {
      inside = !inside && fence[1] === 'sh';
      return;
    }
    const line = text.trim();
    if (inside && line && !line.startsWith('#')) found.push({ line, at: i + 1 });
  });
  return found;
}

/** Split a command line into words. Double quotes keep a word together. @param {string} line */
export function words(line) {
  return (line.match(/"[^"]*"|\S+/g) || []).map((w) => (w.startsWith('"') ? w.slice(1, -1) : w));
}

/** @param {string} from @param {string} file */
const installed = (from, file) => import(pathToFileURL(join(installedRoot, from, file)).href);

/** @param {string[]} args  what follows "lcc-mcp init" in the README */
async function runInitLine(args) {
  if (existsSync(configFile)) {
    // Each quickstart is written for a computer that has no lcc-mcp yet.
    const reset = lcc(['uninstall', '--yes']);
    must(reset.code === 0, `the sandbox could not reset between two init lines:\n${reset.out}`);
    console.log('        sandbox: removed the last install, as on a fresh computer');
  }
  const kind = args[args.indexOf('--tunnel') + 1];
  const standIn = kind === 'tailscale' ? 'fake-tailscale.mjs' : kind === 'none' ? '' : 'fake-cloudflared.mjs';
  const adds = [
    '--port', String(await freePort()),
    '--service', 'background',
    '--service-name', `lcc-mcp-docs-${id}`,
    '--claude', join(fixtures, 'fake-claude.mjs'),
    ...(standIn ? ['--tunnel-program', join(fixtures, standIn)] : []),
  ];
  console.log(`        sandbox adds: ${adds.map((a) => a.replace(repo, '').replace(/\\/g, '/')).join(' ')}`);
  const { runInit } = await installed(join('src', 'cli'), 'init.mjs');
  /** @type {string[]} */
  const lines = [];
  const result = await runInit({
    args: [...args, ...adds],
    env,
    fetchImpl: tunnelFetch,
    waitMs: 20_000,
    io: {
      out: (/** @type {string} */ line = '') => lines.push(line),
      ask: async (/** @type {string} */ question) => {
        throw new Error(`init asked a question, so the README command is not complete: ${question}`);
      },
    },
  });
  const text = lines.join('\n');
  must(result.code === 0, `init exited ${result.code}:\n${text}`);
  must(result.reachable, `the public address did not answer:\n${text}`);
  must(/^Owner key: lcc_/m.test(text), `init printed no owner key:\n${text}`);
  // The owner key is a real secret on a real computer, so it is not printed here either.
  console.log(`        connector URL ${result.connectorUrl}, service ${result.service}, ready in ${result.seconds} s`);
}

async function runDoctorLine() {
  const [{ runDoctor }, { appPaths }] = await Promise.all([installed(join('src', 'cli'), 'doctor.mjs'), installed('src', 'paths.mjs')]);
  const report = await runDoctor({ paths: appPaths(env), env, fetchImpl: tunnelFetch });
  const failed = report.findings.filter((/** @type {{ state: string }} */ f) => f.state === 'fail');
  must(report.ok && failed.length === 0, `doctor found problems: ${JSON.stringify(failed)}`);
  console.log(`        ${report.findings.length} checks, 0 failed, connector URL ${report.connectorUrl}`);
}

/** @param {{ line: string, at: number }} command */
async function runLine({ line, at }) {
  const argv = words(line);
  console.log(`  run   README.md:${at}  ${line}`);
  if (line === 'npm install -g lcc-mcp') {
    const pack = sh('npm', ['pack', '--silent', '--pack-destination', T], { cwd: repo, env: process.env });
    must(pack.code === 0, `npm pack failed:\n${pack.out}`);
    const tarball = readdirSync(T).find((f) => f.endsWith('.tgz'));
    must(tarball, 'npm pack made no tarball');
    const inst = sh('npm', ['install', '--silent', '--no-audit', '--no-fund', '--prefix', prefix, join(T, String(tarball))]);
    must(inst.code === 0 && existsSync(installedBin), `the install failed:\n${inst.out}`);
    console.log(`        sandbox: installed ${tarball}, the package this repo would publish`);
  } else if (argv[0] === 'lcc-mcp' && existsSync(installedBin)) {
    if (argv[1] === 'init') await runInitLine(argv.slice(2));
    else if (argv[1] === 'doctor' && argv.length === 2) await runDoctorLine();
    else {
      const r = lcc(argv.slice(1));
      must(r.code === 0, `exit ${r.code}:\n${r.out}`);
      const last = r.out.trim().split(/\r?\n/).filter((l) => !/^Owner key:/.test(l)).pop() || '';
      console.log(`        exit 0. ${last.slice(0, 140)}`);
    }
  } else {
    throw new Error(
      argv[0] === 'lcc-mcp'
        ? 'this line runs lcc-mcp before the README installed it'
        : 'the docs test does not know how to run this line. Teach scripts/docs-test.mjs, or take the line out of the sh block.',
    );
  }
  ran += 1;
}

async function main() {
  const commands = commandsIn(readFileSync(join(repo, 'README.md'), 'utf8'));
  console.log(`docs:test: ${commands.length} command line(s) in the sh blocks of README.md`);
  must(commands.length >= MIN_COMMANDS, `expected at least ${MIN_COMMANDS} commands in README.md, found ${commands.length}. Did the quickstart lose its sh blocks?`);
  // `init` expands a leading ~ itself, from the home folder of this process.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  mkdirSync(join(home, 'projects'), { recursive: true });
  writeFileSync(join(home, 'projects', 'notes.txt'), 'a file in the shared folder\n');
  for (const command of commands) {
    try {
      await runLine(command);
    } catch (e) {
      throw new Error(`README.md:${command.at}  ${command.line}\n${e instanceof Error ? e.message : String(e)}`);
    }
  }
  must(!existsSync(configFile), 'the README ends without "lcc-mcp uninstall", so its last install was left on the computer');
  console.log(`DOCS TEST PASSED: ${ran} of ${commands.length} README command(s) executed.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let code = 0;
  try {
    await main();
  } catch (e) {
    code = 1;
    console.error(`DOCS TEST FAILED\n${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (existsSync(configFile) && existsSync(installedBin)) lcc(['uninstall', '--yes']);
    try {
      rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      console.error(`(could not remove ${T})`);
    }
  }
  process.exit(code);
}
