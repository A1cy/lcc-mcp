// @ts-check
// shell: run a command in the shell the owner chose. Off until the owner turns it on.
import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { expandHome } from '../paths.mjs';
import { checkRules } from '../rules.mjs';

const MAX_OUT = 100_000;

/** @param {string} s */
const clip = (s) => (s.length > MAX_OUT ? `${s.slice(0, MAX_OUT)}\n[cut: ${s.length - MAX_OUT} more characters]` : s);

/**
 * How each shell takes one command line.
 * @param {string} program   a name or a full path: bash, zsh, sh, powershell, pwsh, cmd, wsl
 * @param {string} command
 * @returns {{ file: string, args: string[], verbatim: boolean }}
 */
export function shellCommand(program, command) {
  const name = program.split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, '') || '';
  if (name === 'powershell' || name === 'pwsh') {
    return { file: program, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], verbatim: false };
  }
  if (name === 'cmd') return { file: program, args: ['/d', '/s', '/c', `"${command}"`], verbatim: true };
  if (name === 'wsl') return { file: program, args: ['--', 'bash', '-lc', command], verbatim: false };
  if (name === 'bash' || name === 'zsh') return { file: program, args: ['-lc', command], verbatim: false };
  return { file: program, args: ['-c', command], verbatim: false };
}

/**
 * @param {import('../config.mjs').Config} config
 * @param {import('../paths.mjs').AppPaths} paths
 * @returns {import('./index.mjs').Tool}
 */
export function shellTool(config, paths) {
  const { enabled, program, timeoutSeconds } = config.shell;
  const howToEnable = `The owner turns it on by setting "shell": { "enabled": true } in ${paths.configFile}, then running: lcc-mcp restart`;
  return {
    name: 'shell',
    title: enabled ? `Run a command (${program})` : 'Run a command (switched off)',
    description: enabled
      ? `Run one command line on the owner's computer in ${program} and return its exit code and output. It starts in the first shared folder unless cwd says otherwise. ` +
        `These rules refuse a command before it runs: ${config.rules.filter((r) => !r.tools || r.tools.includes('shell')).map((r) => r.name).join(', ') || '(none)'}. ` +
        `Default time limit ${timeoutSeconds} seconds.`
      : `Switched off on this computer, so every call is refused. ${howToEnable} When on, it runs commands in ${program}.`,
    inputSchema: { command: z.string(), cwd: z.string().optional(), timeout_seconds: z.number().positive().optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    handler(args) {
      if (!enabled) return { ok: false, refused: 'shell_off', error: `The shell tool is switched off. ${howToEnable}` };
      const command = String(args.command ?? '').trim();
      if (!command) return { ok: false, error: 'command is empty.' };
      const rule = checkRules(config.rules, 'shell', command);
      if (rule) {
        return { ok: false, refused: `rule:${rule.name}`, error: `Refused by the rule "${rule.name}" in the lcc-mcp config file. Do not rephrase the command to get around it. Tell the owner.` };
      }
      const firstRoot = config.roots[0] ? path.resolve(expandHome(config.roots[0])) : homedir();
      const cwd = args.cwd ? path.resolve(firstRoot, expandHome(String(args.cwd))) : firstRoot;
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { ok: false, error: `cwd is not a folder: ${cwd}` };
      const limit = Math.min(Math.max(Number(args.timeout_seconds) || timeoutSeconds, 1), 600);
      const cmd = shellCommand(program, command);
      return new Promise((resolve) => {
        const child = spawn(cmd.file, cmd.args, {
          cwd,
          env: { ...process.env, LCC_MCP_CALL: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
          windowsVerbatimArguments: cmd.verbatim,
        });
        let out = '';
        let err = '';
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          if (!child.pid) return;
          if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
          else {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          }
        }, limit * 1000);
        child.stdout.on('data', (d) => {
          if (out.length < MAX_OUT * 2) out += d;
        });
        child.stderr.on('data', (d) => {
          if (err.length < MAX_OUT * 2) err += d;
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          resolve({ ok: false, error: `Could not start ${program}: ${e.message}` });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ ok: true, exit_code: code ?? -1, ...(timedOut ? { timed_out: true, note: `ended after ${limit} seconds` } : {}), stdout: clip(out), stderr: clip(err) });
        });
      });
    },
  };
}
