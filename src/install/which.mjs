// @ts-check
// Find a program on PATH without running a shell, the same way on every system.
import { accessSync, constants, statSync } from 'node:fs';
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
