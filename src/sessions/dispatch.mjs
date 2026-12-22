// @ts-check
// dispatch_session: start a read-only headless Claude Code session, capture what it prints, and end
// it when its wall clock limit passes.
//
// Read-only is enforced three ways at once, because each alone has a gap:
//   1. --tools Read,Grep,Glob: the session is given no tool that can write or run a command.
//   2. --permission-mode plan.
//   3. a deny list (Edit, Write, NotebookEdit, Bash) in a settings file. Plan mode alone still let a
//      session write a plan file into the user's Claude folder, so the write tools are denied too.
// --strict-mcp-config loads no MCP servers, so the session cannot reach mail, chat or this bridge.
// What it may read is fenced too: a PreToolUse hook in the same settings file (fence-hook.mjs)
// refuses any Read, Grep or Glob outside the shared folders or inside lcc-mcp's own folder, and a
// prompt that names such a file with @ is refused before the session starts (mentions.mjs).
//
// The fence is a hook, so two more things keep it standing:
//   - --setting-sources user: the settings files of the folder the session starts in are not
//     loaded. A cloned repo can carry a .claude/settings.json that switches every hook off or adds
//     its own, and without this Claude Code obeys it. The session's own file also says
//     disableAllHooks false, which outranks the owner's user settings.
//   - proof: the hook writes each check to fence.log, and read_session gives out nothing from a
//     session that got more reads back than the fence allowed (a policy on the computer that stops
//     hooks, or a Claude Code that changes how it runs them). Such a session is ended.
// The prompt goes in on stdin, never on the command line.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProgram } from '../install/which.mjs';
import { resolveAllowed } from '../tools/read-file.mjs';
import { FENCED_TOOLS, FENCE_LOG } from './fence-hook.mjs';
import { outsideMention } from './mentions.mjs';
import { parseStream, summarize, uncheckedReads } from './read.mjs';

export const SESSION_TOOLS = 'Read,Grep,Glob';
export const DENIED_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'Bash', 'ExitPlanMode'];
const ID_RE = /^s_[a-z0-9]{12}$/;
const KEEP_FINISHED = 50;

/**
 * @typedef {object} Meta
 * @property {string} id                 the bridge's own id, the only one read_session accepts
 * @property {string} claude_session_id
 * @property {string} folder
 * @property {string} prompt             the first 300 characters, for the owner reading the folder
 * @property {string} started
 * @property {string} [ended]
 * @property {number} wall_seconds
 * @property {number} [pid]
 * @property {'running' | 'done' | 'failed' | 'timed_out' | 'stopped' | 'lost'} status
 * @property {number | null} [exit_code]
 * @property {string} [note]
 */

/**
 * A path the way Claude Code permission rules spell an absolute one: //home/me/x, //c/Users/me/x.
 * @param {string} p
 */
export function rulePath(p) {
  const posix = p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
  return `/${posix.startsWith('/') ? posix : `/${posix}`}`;
}

const HOOK_FILE = fileURLToPath(new URL('./fence-hook.mjs', import.meta.url));

/**
 * The hook entry Claude Code runs before each read of a session: this Node, the fence script and
 * the session's fence file.
 *   - macOS, Linux, WSL: one command line for sh, each part in double quotes with the characters sh
 *     treats specially escaped. Every Claude Code version runs this form.
 *   - Windows: the program and its arguments given apart, so no shell reads them. Which shell
 *     Claude Code would otherwise pick there depends on what is installed, and PowerShell prints
 *     a quoted command line instead of running it.
 * onFailure "block" makes a hook that cannot start, times out or ends oddly refuse the read. Without
 * it Claude Code lets the read through. It needs Claude Code 2.1.295 or later.
 * @param {string} fenceFile
 * @param {string} [node]
 * @param {NodeJS.Platform} [platform]
 * @returns {{ type: 'command', command: string, args?: string[], timeout: number, onFailure: 'block' }}
 */
export function fenceHook(fenceFile, node = process.execPath, platform = process.platform) {
  if (platform === 'win32') {
    const slash = (/** @type {string} */ s) => s.replace(/\\/g, '/');
    return { type: 'command', command: slash(node), args: [slash(HOOK_FILE), slash(fenceFile)], timeout: 20, onFailure: 'block' };
  }
  const q = (/** @type {string} */ s) => `"${s.replace(/(["$`\\])/g, '\\$1')}"`;
  return { type: 'command', command: [node, HOOK_FILE, fenceFile].map(q).join(' '), timeout: 20, onFailure: 'block' };
}

/**
 * The settings file handed to the session.
 * @param {import('../paths.mjs').AppPaths} paths
 * @param {string} [fenceFile]   the session's fence file. Without one the settings carry no fence.
 */
export function sessionSettings(paths, fenceFile) {
  const own = [...new Set([paths.configDir, paths.stateDir, paths.logDir])].map((d) => `Read(${rulePath(d)}/**)`);
  const secrets = ['~/.ssh/**', '~/.aws/**', '~/.gnupg/**', '**/.ssh/**', '**/.aws/**', '**/.gnupg/**', '~/.netrc', '~/.npmrc', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/id_rsa', '**/id_ed25519', '**/id_ecdsa', '**/id_dsa', '**/.netrc', '**/.npmrc', '**/.pgpass', '**/credentials', '**/credentials.json'].map((g) => `Read(${g})`);
  const permissions = { deny: [...DENIED_TOOLS, ...own, ...secrets] };
  if (!fenceFile) return { permissions };
  return {
    permissions,
    disableAllHooks: false,
    hooks: { PreToolUse: [{ matcher: FENCED_TOOLS.join('|'), hooks: [fenceHook(fenceFile)] }] },
  };
}

/**
 * Claude Code puts CLAUDE.md files and its own memory notes into a session with no tool call, so
 * no hook sees them: the owner's file in the Claude Code home, one in any folder above the shared
 * one, and whatever such a file imports. None of that is inside a shared folder, so a dispatched
 * session runs without it.
 */
export const SESSION_ENV = Object.freeze({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });

/**
 * The arguments for the headless session. No user text is in here.
 * @param {string} uuid
 * @param {string} settingsFile
 */
export function sessionArgs(uuid, settingsFile) {
  return [
    '-p',
    '--session-id', uuid,
    '--permission-mode', 'plan',
    '--output-format', 'stream-json',
    '--verbose',
    '--strict-mcp-config',
    '--setting-sources', 'user',
    // A prompt that starts with /name would load that skill or command of the owner's, a file outside
    // every shared folder, with no tool call for the fence to see.
    '--disable-slash-commands',
    '--tools', SESSION_TOOLS,
    '--settings', settingsFile,
  ];
}

export const resolveClaude = resolveProgram;

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * End a process and everything it started.
 * @param {number} pid
 */
function killTree(pid) {
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGTERM');
    } catch {
      // Already gone, or not a group leader.
    }
  }
  setTimeout(() => {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch {
        // Gone.
      }
    }
  }, 2000).unref();
}

/**
 * The command line of a running process, to be sure a recorded pid still belongs to our session.
 * @param {number} pid
 */
function commandLine(pid) {
  try {
    if (process.platform === 'linux') return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
    if (process.platform === 'win32') return '';
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 });
  } catch {
    return '';
  }
}

/**
 * @param {object} deps
 * @param {import('../config.mjs').Config} deps.config
 * @param {import('../paths.mjs').AppPaths} deps.paths
 */
export function createSessions({ config, paths }) {
  const dir = paths.sessionsDir;
  /** @type {Map<string, { pid: number, timer: NodeJS.Timeout, timedOut: boolean, stopped: boolean, unfenced: boolean }>} */
  const live = new Map();
  const denied = [...new Set([paths.configDir, paths.stateDir, paths.logDir])];

  /** @param {string} id */
  const metaFile = (id) => path.join(dir, id, 'meta.json');

  /** @param {string} id @returns {Meta | null} */
  function readMeta(id) {
    try {
      return JSON.parse(readFileSync(metaFile(id), 'utf8'));
    } catch {
      return null;
    }
  }

  /** @param {Meta} meta */
  function writeMeta(meta) {
    const file = metaFile(meta.id);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  }

  /** @returns {Meta[]} newest first */
  function list() {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((n) => ID_RE.test(n))
      .map(readMeta)
      .filter((m) => m !== null)
      .sort((a, b) => b.started.localeCompare(a.started));
  }

  function counts() {
    return { running: live.size, total: list().length };
  }

  /** Drop the oldest finished sessions so the folder stays small. */
  function prune() {
    const finished = list().filter((m) => m.status !== 'running');
    for (const m of finished.slice(KEEP_FINISHED)) rmSync(path.join(dir, m.id), { recursive: true, force: true });
  }

  /**
   * @param {{ prompt?: unknown, folder?: unknown }} input
   * @returns {Record<string, unknown>}
   */
  function dispatch(input) {
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) return { ok: false, error: 'prompt is empty.' };
    if (live.size >= config.dispatch.maxSessions) {
      return { ok: false, refused: 'session_cap', error: `${live.size} sessions are already running, which is the limit (dispatch.maxSessions). Read one with read_session, or wait.` };
    }
    const where = resolveAllowed(String(input.folder ?? '').trim() || '.', config.roots, denied);
    if (!where.ok) return { ok: false, refused: 'fence', error: where.reason };
    if (!statSync(where.path).isDirectory()) return { ok: false, error: 'folder is a file. Give a folder.' };
    const mention = outsideMention(prompt, where.path, config.roots, denied, config.rules);
    if (mention) {
      return { ok: false, refused: 'fence', error: `The prompt names a file with @ that a dispatched session may not read: ${mention.mention.slice(0, 200)}. ${mention.reason} Do not look for another way to the same file. Tell the owner.` };
    }

    const id = `s_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const uuid = randomUUID();
    const home = path.join(dir, id);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const settingsFile = path.join(home, 'settings.json');
    const fenceFile = path.join(home, 'fence.json');
    writeFileSync(fenceFile, JSON.stringify({ roots: config.roots, denied, rules: config.rules }, null, 2), { mode: 0o600 });
    writeFileSync(settingsFile, JSON.stringify(sessionSettings(paths, fenceFile), null, 2), { mode: 0o600 });

    const cmd = resolveClaude(config.dispatch.claude, sessionArgs(uuid, settingsFile));
    if (!cmd) {
      rmSync(home, { recursive: true, force: true });
      return { ok: false, error: `Claude Code was not found (command: ${config.dispatch.claude}). Install it, or set dispatch.claude in the lcc-mcp config file. "lcc-mcp doctor" checks this.` };
    }

    const wallSeconds = Math.round(config.dispatch.wallMinutes * 60);
    const out = openSync(path.join(home, 'stream.jsonl'), 'a', 0o600);
    const err = openSync(path.join(home, 'stderr.txt'), 'a', 0o600);
    let child;
    try {
      child = spawn(cmd.file, cmd.args, {
        cwd: where.path,
        env: { ...process.env, ...SESSION_ENV, LCC_MCP_SESSION: id },
        stdio: ['pipe', out, err],
        shell: cmd.shell,
        detached: process.platform !== 'win32', // its own process group, so the whole tree can be ended
        windowsHide: true,
      });
    } finally {
      closeSync(out);
      closeSync(err);
    }
    /** @type {Meta} */
    const meta = {
      id,
      claude_session_id: uuid,
      folder: where.path,
      prompt: prompt.slice(0, 300),
      started: new Date().toISOString(),
      wall_seconds: wallSeconds,
      pid: child.pid,
      status: 'running',
    };
    writeMeta(meta);

    const entry = {
      pid: child.pid ?? 0,
      timedOut: false,
      stopped: false,
      unfenced: false,
      timer: setTimeout(() => {
        entry.timedOut = true;
        if (child.pid) killTree(child.pid);
      }, wallSeconds * 1000),
    };
    live.set(id, entry);

    /** @param {Meta['status']} status @param {number | null} code @param {string} [note] */
    const finish = (status, code, note) => {
      if (!live.has(id)) return;
      clearTimeout(entry.timer);
      live.delete(id);
      try {
        writeMeta({ ...meta, status, exit_code: code, ended: new Date().toISOString(), ...(note ? { note } : {}) });
        prune();
      } catch {
        // The session folder was removed while the session ran. Nothing left to record.
      }
    };
    child.on('error', (e) => finish('failed', null, `could not start Claude Code: ${e.message}`));
    child.on('close', (code) => {
      if (entry.timedOut) finish('timed_out', code, `ended by the bridge after its ${wallSeconds} second limit`);
      else if (entry.unfenced) finish('stopped', code, 'ended by the bridge: it read something the fence never checked');
      else if (entry.stopped) finish('stopped', code, 'ended because the bridge stopped');
      else finish(code === 0 ? 'done' : 'failed', code);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);

    return {
      ok: true,
      session: id,
      status: 'running',
      folder: where.path,
      read_only: true,
      wall_minutes: config.dispatch.wallMinutes,
      next: `Call read_session with session "${id}" to get its answer.`,
    };
  }

  /**
   * @param {{ session?: unknown, last?: unknown, wait_seconds?: unknown }} input
   * @returns {Promise<Record<string, unknown>>}
   */
  async function read(input) {
    const id = String(input.session ?? '').trim();
    let meta = ID_RE.test(id) ? readMeta(id) : null;
    if (!meta) {
      return { ok: false, refused: 'not_ours', error: 'read_session only reads sessions this bridge started with dispatch_session. No such session id.' };
    }
    const wait = Math.min(Math.max(Number(input.wait_seconds) || 0, 0), 30);
    const until = Date.now() + wait * 1000;
    while (meta.status === 'running' && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      meta = readMeta(id) || meta;
    }
    let text = '';
    try {
      text = readFileSync(path.join(dir, id, 'stream.jsonl'), 'utf8');
    } catch {
      // Nothing captured yet.
    }
    const parsed = parseStream(text);
    // The stream is read before the log, and the fence writes its line before a read runs, so a
    // session whose reads were all checked can never look unchecked here.
    const unchecked = uncheckedReads(parsed.results, fenceLog(id));
    if (unchecked > 0) {
      const entry = live.get(id);
      if (entry?.pid) {
        entry.unfenced = true;
        killTree(entry.pid);
      }
      return {
        ok: false,
        refused: 'fence',
        session: id,
        status: meta.status,
        error:
          `${unchecked} of the ${parsed.ran} read(s) in this session came back without a check by the fence, so Claude Code is not running it. ` +
          'Its answer is withheld. Tell the owner to run "lcc-mcp doctor" on the computer.',
      };
    }
    /** @type {Record<string, unknown>} */
    const view = {
      ok: true,
      session: id,
      status: meta.status,
      folder: meta.folder,
      started: meta.started,
      ...(meta.ended ? { ended: meta.ended } : {}),
      ...(meta.note ? { note: meta.note } : {}),
      ...summarize(parsed, Number(input.last) || 1),
    };
    if (meta.status === 'failed' && !parsed.said.length) {
      try {
        view.stderr = readFileSync(path.join(dir, id, 'stderr.txt'), 'utf8').slice(-2000);
      } catch {
        // No error output either.
      }
    }
    return view;
  }

  /**
   * The log the fence keeps for a session, one line per check. Empty when the fence never ran.
   * @param {string} id
   */
  function fenceLog(id) {
    try {
      return readFileSync(path.join(dir, id, FENCE_LOG), 'utf8');
    } catch {
      return '';
    }
  }

  /** End every running session. Called when the server stops. */
  function stopAll() {
    for (const entry of live.values()) {
      entry.stopped = true;
      clearTimeout(entry.timer);
      if (entry.pid) killTree(entry.pid);
    }
  }

  /**
   * After a restart nothing is watching the earlier sessions' clocks, so they are ended. A recorded
   * pid is only ended when its command line still carries the session id.
   */
  function recover() {
    for (const meta of list()) {
      if (meta.status !== 'running' || live.has(meta.id)) continue;
      const ours = Boolean(meta.pid && alive(meta.pid) && commandLine(meta.pid).includes(meta.claude_session_id));
      if (ours && meta.pid) killTree(meta.pid);
      writeMeta({ ...meta, status: ours ? 'stopped' : 'lost', ended: new Date().toISOString(), note: 'the bridge restarted while this session was running' });
    }
  }

  return { dispatch, read, list, counts, stopAll, recover };
}

/** @typedef {ReturnType<typeof createSessions>} Sessions */
