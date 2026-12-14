// @ts-check
// Small facts about the computer that `init` and `doctor` need.
import net from 'node:net';
import os from 'node:os';
import readline from 'node:readline';
import { which } from './which.mjs';

/** @typedef {'windows' | 'macos' | 'wsl' | 'linux'} SystemKind */

/**
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [release]
 * @returns {{ kind: SystemKind, label: string }}
 */
export function detectSystem(platform = process.platform, env = process.env, release = os.release()) {
  if (platform === 'win32') return { kind: 'windows', label: 'Windows' };
  if (platform === 'darwin') return { kind: 'macos', label: 'macOS' };
  if (env.WSL_DISTRO_NAME || /microsoft/i.test(release)) return { kind: 'wsl', label: 'Linux inside WSL' };
  return { kind: 'linux', label: 'Linux' };
}

const WINDOWS_SHELLS = ['powershell', 'pwsh', 'cmd', 'bash', 'wsl'];
const UNIX_SHELLS = ['bash', 'zsh', 'sh'];

/**
 * The shells the shell tool could use on this computer, best first.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string[]}
 */
export function shellsFound(env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? WINDOWS_SHELLS : UNIX_SHELLS;
  return names.filter((name) => which(name, env, platform));
}

/**
 * True when something already listens on this local port.
 * @param {number} port
 * @returns {Promise<boolean>}
 */
export function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const end = (/** @type {boolean} */ used) => {
      socket.destroy();
      resolve(used);
    };
    socket.setTimeout(1500, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}

/**
 * Try something until it gives a value or the time is up.
 * @template T
 * @param {() => Promise<T | null | undefined | false> | T | null | undefined | false} fn
 * @param {number} ms
 * @param {number} [every]
 * @returns {Promise<T | null>}
 */
export async function waitFor(fn, ms, every = 250) {
  const until = Date.now() + ms;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // Not yet.
    }
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, every));
  }
}

/**
 * GET a JSON document, or null when anything at all goes wrong.
 * @param {string} url
 * @param {typeof fetch} [fetchImpl]
 * @param {number} [ms]
 * @returns {Promise<any>}
 */
export async function getJson(url, fetchImpl = fetch, ms = 6000) {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Read `--name value` and `--name` flags. A flag named in `many` may repeat.
 * @param {string[]} args
 * @param {{ bool?: string[], many?: string[] }} [shape]
 * @returns {{ flags: Record<string, string | true>, lists: Record<string, string[]>, rest: string[] }}
 */
export function parseFlags(args, shape = {}) {
  /** @type {Record<string, string | true>} */
  const flags = {};
  /** @type {Record<string, string[]>} */
  const lists = {};
  /** @type {string[]} */
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) {
      rest.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq > 0 ? eq : undefined);
    if (shape.bool?.includes(name)) {
      flags[name] = true;
      continue;
    }
    const value = eq > 0 ? a.slice(eq + 1) : args[++i];
    if (value === undefined) throw new Error(`--${name} needs a value.`);
    if (shape.many?.includes(name)) (lists[name] ||= []).push(value);
    else flags[name] = value;
  }
  return { flags, lists, rest };
}

/**
 * Ask one question on the terminal. When the input is closed (a pipe, a script) the answer is the
 * fallback, so a command never hangs or ends without saying what it did.
 * @param {string} question
 * @param {string} [fallback]
 * @returns {Promise<string>}
 */
export function askLine(question, fallback = '') {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.on('close', () => {
      if (!answered) resolve(fallback);
    });
    rl.question(`${question}${fallback ? ` [${fallback}]` : ''} `, (answer) => {
      answered = true;
      rl.close();
      resolve(answer.trim() || fallback);
    });
  });
}
