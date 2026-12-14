// @ts-check
// Find a program on PATH without running a shell, the same way on every system.
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * @param {string} command            a bare name or a path
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string | null} the full path, or null when nothing runnable is found
 */
export function which(command, env = process.env, platform = process.platform) {
  const win = platform === 'win32';
  const exts = win ? ['', ...String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
  /** @param {string} file */
  const runnable = (file) => {
    for (const ext of exts) {
      const full = file + ext;
      try {
        if (!statSync(full).isFile()) continue;
        if (!win) accessSync(full, constants.X_OK);
        return full;
      } catch {
        // Not here, try the next one.
      }
    }
    return null;
  };
  if (/[\\/]/.test(command)) return runnable(path.resolve(command));
  const dirs = String(env.PATH || env.Path || '').split(win ? ';' : ':').filter(Boolean);
  for (const dir of dirs) {
    const hit = runnable(path.join(dir, command));
    if (hit) return hit;
  }
  return null;
}

/**
 * Turn a configured command (Claude Code, a tunnel program) into something spawn can start on this
 * system. A path that ends in .mjs or .js runs through node, which is how tests swap in a stand-in.
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ file: string, args: string[], shell: boolean } | null} null when the command is not found
 */
export function resolveProgram(command, args, platform = process.platform, env = process.env) {
  const expanded = command.startsWith('~') ? path.join(homedir(), command.slice(1)) : command;
  if (/\.(mjs|cjs|js)$/i.test(expanded)) {
    return existsSync(expanded) ? { file: process.execPath, args: [expanded, ...args], shell: false } : null;
  }
  const full = which(expanded, env, platform);
  if (!full) return null;
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(full)) {
    // A .cmd shim only starts through the command interpreter. Every argument here is a fixed flag,
    // an id or a path this program made, so quoting the ones with spaces is enough. The line goes
    // over whole, with no argument list, which is the form Node asks for with a shell.
    const q = (/** @type {string} */ s) => (/[\s&()^]/.test(s) ? `"${s}"` : s);
    return { file: [full, ...args].map(q).join(' '), args: [], shell: true };
  }
  return { file: full, args, shell: false };
}
