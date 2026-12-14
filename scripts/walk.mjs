#!/usr/bin/env node
// @ts-check
// npm run walk: the whole life of an install, from the packed tarball, in a clean home.
// Pack, install, init, sign in, read, log, off and on, shell, canary, a killed server coming back,
// rotate, doctor, uninstall. It must finish in under 180 seconds and leave nothing behind.
//
//   npm run walk                        use the service manager this system has
//   npm run walk -- --service background
//   npm run walk -- --expect-service systemd   fail when init settled for another kind of service
//   npm run walk -- --keep              leave the temp folder in place to look at it
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIMIT_SECONDS = 180;
const repo = fileURLToPath(new URL('..', import.meta.url));
const standInClaude = join(repo, 'tests', 'fixtures', 'fake-claude.mjs');
const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const argv = process.argv.slice(2);
const keep = argv.includes('--keep');
const serviceFlag = argv.includes('--service') ? ['--service', argv[argv.indexOf('--service') + 1]] : [];
const expectService = argv.includes('--expect-service') ? argv[argv.indexOf('--expect-service') + 1] : '';

const T = mkdtempSync(join(tmpdir(), 'lcc-walk-'));
const id = T.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, 'x');
const home = join(T, 'home');
const shared = join(T, 'shared');
const prefix = join(T, 'install');
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, HOME: home, USERPROFILE: home, LCC_MCP_HOME: join(home, 'app') };
delete env.LCC_MCP_PORT;
const started = Date.now();
let step = 0;
let installed = false;

/** @param {number} since */
const secs = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
/** @param {string} title @param {string} [detail] */
function ok(title, detail = '') {
  step += 1;
  console.log(`  ok  ${String(step).padStart(2)}. ${title}${detail ? `  (${detail})` : ''}`);
}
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
/** The installed command. @param {...string} args */
function lcc(...args) {
  return sh(process.execPath, [join(prefix, 'node_modules', 'lcc-mcp', 'bin', 'lcc-mcp.mjs'), ...args]);
}
/** @template T @param {() => Promise<T | null | false | undefined>} fn @param {number} ms @returns {Promise<T | null>} */
async function until(fn, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}
/** @param {string} url */
const getJson = (url) => fetch(url, { signal: AbortSignal.timeout(2000) }).then((r) => r.json());

async function main() {
  console.log(`lcc-mcp walk in ${T}`);
  mkdirSync(home, { recursive: true });
  mkdirSync(join(shared, 'notes'), { recursive: true });
  writeFileSync(join(shared, 'hello.txt'), 'hello from the walk\n');
  writeFileSync(join(shared, 'notes', 'todo.md'), '# todo\n');
  writeFileSync(join(T, 'outside.txt'), 'not shared\n');

  // 1. Pack and install, the way a stranger gets it.
  let t = Date.now();
  const pack = sh('npm', ['pack', '--silent', '--pack-destination', T], { cwd: repo, env: process.env });
  must(pack.code === 0, `npm pack failed:\n${pack.out}`);
  const tarball = readdirSync(T).find((f) => f.endsWith('.tgz'));
  must(tarball, 'npm pack made no tarball');
  const sinceInstall = Date.now();
  const inst = sh('npm', ['install', '--silent', '--no-audit', '--no-fund', '--prefix', prefix, join(T, String(tarball))]);
  must(inst.code === 0, `npm install failed:\n${inst.out}`);
  must(readdirSync(join(prefix, 'node_modules', '.bin')).some((f) => f.startsWith('lcc-mcp')), 'the lcc-mcp command was not installed');
  ok('Pack the repo and install the tarball in a clean home', secs(t));

  // 2. init.
  t = Date.now();
  const init = lcc('init', '--yes', '--tunnel', 'none', '--root', shared, '--service-name', `lcc-mcp-walk-${id}`, '--claude', standInClaude, ...serviceFlag);
  installed = true;
  must(init.code === 0, `init failed:\n${init.out}`);
  const connector = /^Connector URL: (\S+)\/mcp$/m.exec(init.out)?.[1];
  const keys = init.out.match(/lcc_[\w-]{20,}/g) || [];
  must(connector, `init printed no connector URL:\n${init.out}`);
  must(keys.length === 1, `init must print the owner key exactly once, it printed it ${keys.length} time(s)`);
  const base = String(connector);
  let ownerKey = keys[0];

  const pkg = join(prefix, 'node_modules', 'lcc-mcp', 'src');
  const client = await import(pathToFileURL(join(pkg, 'oauth-client.mjs')).href);
  const { signIn, listTools } = client;
  // After the server restarts, this process still holds a connection to the old one. The first call
  // on it fails before it reaches the server, so that one failure is tried again.
  /** @param {{ base: string, token: string }} opts @param {string} name @param {Record<string, unknown>} [args] @returns {Promise<{ isError: boolean, data: any }>} */
  const callTool = (opts, name, args) =>
    client.callTool(opts, name, args).catch((/** @type {Error} */ e) => {
      if (e.message !== 'fetch failed') throw e;
      return client.callTool(opts, name, args);
    });
  const { appPaths } = await import(pathToFileURL(join(pkg, 'paths.mjs')).href);
  const paths = appPaths(env);
  const config = () => JSON.parse(readFileSync(paths.configFile, 'utf8'));
  const port = config().port;
  const auditLines = () => (existsSync(paths.callsLog) ? readFileSync(paths.callsLog, 'utf8').split('\n').filter(Boolean) : []);
  const supervisor = () => JSON.parse(readFileSync(join(paths.stateDir, 'supervisor.json'), 'utf8'));
  /** @type {string} */
  const service = JSON.parse(readFileSync(join(paths.stateDir, 'service.json'), 'utf8')).kind;
  if (expectService && service !== expectService) throw new Error(`init registered the service as "${service}", and this run expects "${expectService}"`);
  ok('lcc-mcp init prints the connector URL and the owner key once', `${secs(t)}, service: ${service}`);

  // 3. Sign in the way Claude does and ask the first question.
  let { accessToken } = await signIn({ base, ownerKey });
  let session = { base, token: accessToken };
  const status = await callTool(session, 'status');
  must(status.data.ok === true, `status did not answer: ${JSON.stringify(status.data)}`);
  const firstAnswer = Date.now() - sinceInstall;
  const st = status.data;
  must(st.version === version, `status says version ${st.version}, the package is ${version}`);
  must(Number.isInteger(st.uptime_seconds) && st.uptime_seconds >= 0, 'status has no uptime');
  must(st.sessions?.dispatched === 0 && st.sessions?.running === 0, 'status does not count dispatched sessions');
  must(st.system?.platform === process.platform && st.system?.cpus > 0 && st.system?.memory_total_mb > 0, 'status has no system numbers');
  must(!('error' in st) && status.isError === false, 'status came back with an error');
  ok('Sign in with the owner key, and the status tool answers', `${(firstAnswer / 1000).toFixed(1)} s from install to first answer`);
  console.log(`       status: version ${st.version}, up ${st.uptime_seconds} s, ${st.sessions.dispatched} sessions dispatched, ${st.system.platform} ${st.system.arch}, ${st.system.cpus} CPUs, ${st.system.memory_total_mb} MB`);

  // 4. read_file and its fence.
  const file = await callTool(session, 'read_file', { path: 'hello.txt' });
  must(file.data.content === 'hello from the walk\n', 'read_file did not return the file');
  const folder = await callTool(session, 'read_file', { path: '.' });
  must(JSON.stringify(folder.data).includes('notes'), 'read_file did not list the folder');
  const outside = await callTool(session, 'read_file', { path: join(T, 'outside.txt') });
  must(outside.data.refused === 'fence', `a file outside the shared folder was not refused: ${JSON.stringify(outside.data)}`);
  const keyFile = await callTool(session, 'read_file', { path: join(paths.stateDir, 'owner.json') });
  must(keyFile.data.refused, 'the owner key file was not refused');
  ok('read_file reads a file and a folder, and refuses a path outside the shared folder and the key file');

  // 5. Every call is one line in the audit log.
  const before = auditLines().length;
  await callTool(session, 'status');
  await callTool(session, 'read_file', { path: 'hello.txt' });
  await callTool(session, 'read_file', { path: join(T, 'outside.txt') });
  const added = auditLines().slice(before).map((l) => JSON.parse(l));
  must(added.length === 3, `three calls made ${added.length} audit line(s)`);
  must(added[2].ok === false, 'the refused call is not marked as refused in the audit log');
  ok('Three calls made three audit log lines, the refused one marked');

  // 6. The off switch.
  must(lcc('off').code === 0, 'lcc-mcp off failed');
  const offCall = await callTool(session, 'status').then(() => 'answered', (/** @type {Error} */ e) => e.message);
  must(/503/.test(offCall), `with the off switch on, a call was not refused: ${offCall}`);
  const health = await getJson(`${base}/health`);
  must(health.ok === true && health.off === true, 'health should still answer while off');
  must(lcc('on').code === 0, 'lcc-mcp on failed');
  must((await callTool(session, 'status')).data.ok === true, 'after "on", calls should work again');
  ok('lcc-mcp off refuses every call while /health still answers, and lcc-mcp on brings it back');

  // 7. Canary, on the untouched default install.
  const canary = lcc('canary');
  must(canary.code === 0, `canary failed:\n${canary.out}`);
  ok('lcc-mcp canary passes on the default install', (/(\d+ passed[^\n]*)/.exec(canary.out) || ['', ''])[1]);

  // 8. The shell tool: off by default, on after one config line and a restart.
  const refused = await callTool(session, 'shell', { command: 'echo hi' });
  must(refused.data.refused === 'shell_off', 'the shell tool should be off after a default init');
  must(refused.data.error.includes('"shell": { "enabled": true }') && refused.data.error.includes(paths.configFile), 'the refusal does not name the config line');
  const c = config();
  c.shell.enabled = true;
  writeFileSync(paths.configFile, JSON.stringify(c, null, 2));
  const restart = lcc('restart');
  must(restart.code === 0, `restart failed:\n${restart.out}`);
  const echo = await callTool(session, 'shell', { command: 'echo walk-ok' });
  must(echo.data.exit_code === 0 && String(echo.data.stdout).includes('walk-ok'), `the shell tool did not run the command: ${JSON.stringify(echo.data)}`);
  const tools = await listTools(session);
  const shellTool = tools.tools.find((/** @type {{ name: string }} */ x) => x.name === 'shell');
  must(shellTool?.description.includes(` in ${c.shell.program} `), 'the shell tool description does not name the shell');
  const pushed = await callTool(session, 'shell', { command: 'git push origin main' });
  must(pushed.data.refused === 'rule:push-to-main', 'the push rule did not refuse');
  ok(`The shell tool refuses by default and names the config line. Turned on, it runs in ${c.shell.program} and the rules still refuse`);

  // 9. A killed server comes back.
  const sup = supervisor();
  process.kill(sup.server_pid, 'SIGKILL');
  await until(async () => !(await getJson(`${base}/health`).catch(() => null)), 3000);
  const back = await until(() => getJson(`${base}/health`), 20_000);
  must(back?.name === 'lcc-mcp', 'the server did not come back after it was killed');
  must(supervisor().server_pid !== sup.server_pid, 'the server pid did not change');
  let how = 'server process killed, back';
  if (service === 'systemd' || service === 'launchd') {
    process.kill(sup.pid, 'SIGKILL');
    const again = await until(async () => {
      const now = supervisor();
      return now.pid !== sup.pid && (await getJson(`${base}/health`)) ? now : null;
    }, 30_000);
    must(again, 'the service manager did not start the supervisor again');
    how += ', then the whole service killed, back';
  }
  must((await callTool(session, 'status')).data.ok === true, 'the token should still work after the restart');
  ok('The service brings the server back after a kill', how);

  // 10. rotate.
  const rotate = lcc('rotate');
  const newKey = /lcc_[\w-]{20,}/.exec(rotate.out)?.[0];
  must(rotate.code === 0 && newKey && newKey !== ownerKey, `rotate did not print a new key:\n${rotate.out}`);
  const oldToken = await callTool(session, 'status').then(() => 'answered', (/** @type {Error} */ e) => e.message);
  must(/401/.test(oldToken), `the old token still works after rotate: ${oldToken}`);
  const oldKey = await signIn({ base, ownerKey }).then(() => 'signed in', () => 'refused');
  must(oldKey === 'refused', 'the old owner key still signs in');
  ownerKey = String(newKey);
  ({ accessToken } = await signIn({ base, ownerKey }));
  session = { base, token: accessToken };
  must((await callTool(session, 'status')).data.ok === true, 'the new key does not work');
  ok('lcc-mcp rotate: the old key and the old token are refused, the new key signs in');

  // 11. doctor.
  const doctor = lcc('doctor');
  must(doctor.code === 0, `doctor found a problem:\n${doctor.out}`);
  must(doctor.out.includes(`Connector URL: ${base}/mcp`), 'doctor did not print the connector URL');
  ok('lcc-mcp doctor finds nothing to fix');

  // 12. uninstall.
  const un = lcc('uninstall', '--yes');
  installed = false;
  must(un.code === 0, `uninstall failed:\n${un.out}`);
  must(!existsSync(paths.configFile), 'the config file is still there');
  must(!existsSync(join(paths.stateDir, 'owner.json')), 'the owner key is still there');
  must(!existsSync(paths.stateDir) && !existsSync(paths.logDir), 'state or logs are still there');
  must(!(await getJson(`${base}/health`).catch(() => null)), `something still answers on port ${port}`);
  must(lcc('doctor').code === 1, 'doctor should say there is no install any more');
  ok('lcc-mcp uninstall: service, config and key gone, the port is free');

  const total = (Date.now() - started) / 1000;
  console.log('');
  console.log(`Install to first answer: ${(firstAnswer / 1000).toFixed(1)} s. Whole walk: ${total.toFixed(1)} s. Limit: ${LIMIT_SECONDS} s.`);
  must(total < LIMIT_SECONDS, `the walk took ${total.toFixed(1)} s, over the ${LIMIT_SECONDS} s limit`);
  console.log(`WALK PASSED (${step} steps)`);
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  console.error(`\nWALK FAILED at step ${step + 1}: ${e instanceof Error ? e.message : e}`);
} finally {
  if (installed) lcc('uninstall', '--yes');
  if (keep) console.log(`Kept: ${T}`);
  else rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(code);
