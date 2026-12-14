// @ts-check
// Where lcc-mcp keeps its files on each system. Nothing is ever written inside the package folder.
//
//   Linux, WSL   config  ~/.config/lcc-mcp          state  ~/.local/state/lcc-mcp
//   macOS        both    ~/Library/Application Support/lcc-mcp
//   Windows      both    %APPDATA%\lcc-mcp
//
// LCC_MCP_HOME puts everything under one folder. Tests and the timed install walk use it.
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * @typedef {object} AppPaths
 * @property {string} configDir
 * @property {string} stateDir
 * @property {string} logDir
 * @property {string} configFile
 * @property {string} offFile     its presence is the off switch
 * @property {string} callsLog    the audit log
 * @property {string} sessionsDir captured output of dispatched sessions
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @param {string} [home]
 * @returns {AppPaths}
 */
export function appPaths(env = process.env, platform = process.platform, home = homedir()) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  /** @type {string} */
  let configDir;
  /** @type {string} */
  let stateDir;
  if (env.LCC_MCP_HOME) {
    configDir = env.LCC_MCP_HOME;
    stateDir = p.join(env.LCC_MCP_HOME, 'state');
  } else if (platform === 'win32') {
    configDir = p.join(env.APPDATA || p.join(home, 'AppData', 'Roaming'), 'lcc-mcp');
    stateDir = p.join(configDir, 'state');
  } else if (platform === 'darwin') {
    configDir = p.join(home, 'Library', 'Application Support', 'lcc-mcp');
    stateDir = p.join(configDir, 'state');
  } else {
    configDir = p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'lcc-mcp');
    stateDir = p.join(env.XDG_STATE_HOME || p.join(home, '.local', 'state'), 'lcc-mcp');
  }
  const logDir = p.join(stateDir, 'logs');
  return {
    configDir,
    stateDir,
    logDir,
    configFile: p.join(configDir, 'config.json'),
    offFile: p.join(stateDir, 'OFF'),
    callsLog: p.join(logDir, 'calls.jsonl'),
    sessionsDir: p.join(stateDir, 'sessions'),
  };
}

/**
 * Turn a leading ~ into the home folder. Both slash kinds count, so "~\code" works on Windows.
 * @param {string} input
 * @param {string} [home]
 */
export function expandHome(input, home = homedir()) {
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(home, input.slice(2));
  return input;
}

/**
 * True when target is root itself or sits below it. Pure string work on already resolved paths.
 * macOS volumes ignore case by default, so there the comparison does too (Windows paths already do).
 * @param {string} root
 * @param {string} target
 * @param {path.PlatformPath} [impl]
 * @param {boolean} [foldCase]
 */
export function isInside(root, target, impl = path, foldCase = process.platform === 'darwin') {
  const rel = foldCase ? impl.relative(root.toLowerCase(), target.toLowerCase()) : impl.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${impl.sep}`) && !impl.isAbsolute(rel));
}
