#!/usr/bin/env node
// @ts-check
// The fence around a dispatched session. Claude Code runs this before every Read, Grep and Glob of
// a session lcc-mcp started (a PreToolUse hook in that session's settings file). A path outside the
// folders the owner shared, or inside lcc-mcp's own folder, is refused before the tool runs.
//
//   node fence-hook.mjs <fence.json>      the tool call arrives as JSON on stdin
//   exit 0  the call may go on
//   exit 2  the call is refused, and the reason on stderr is shown to the session
//
// Anything this script cannot read or understand is refused.
//
// Each check is also written to fence.log beside the fence file. The bridge compares that log with
// the reads the session made, and gives out no answer from a session that read something this
// script never checked. So a Claude Code that skips its hooks, for any reason, gets nothing out.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expandHome } from '../paths.mjs';
import { checkRules } from '../rules.mjs';
import { resolveAllowed } from '../tools/read-file.mjs';

export const FENCED_TOOLS = ['Read', 'Grep', 'Glob'];
/** One line per check, next to the session's fence file. The bridge counts the lines (dispatch.mjs). */
export const FENCE_LOG = 'fence.log';
const GLOB_CHARS = /[*?[\]{}]/;

/** @param {string} p @param {string} folder */
const fromFolder = (p, folder) => (path.isAbsolute(p) || p.startsWith('~') ? p : path.resolve(folder, p));

/**
 * The full paths Claude Code may turn a name into before it opens it. It drops white space at both
 * ends (Grep and Glob, Claude Code 2.1.354), so what the fence sees is not always what is opened
 * and it has to like every one. The name as typed comes first. The name with its accents joined up
 * counts only when something has that name: a disk can hold the other form and nothing else.
 * @param {string} p
 * @param {string} folder
 * @returns {string[]}
 */
export function spellings(p, folder) {
  const trimmed = p.trim();
  const out = [p, trimmed].filter(Boolean).map((s) => fromFolder(s, folder));
  const composed = trimmed.normalize('NFC');
  if (composed && composed !== trimmed && existsSync(expandHome(fromFolder(composed, folder)))) out.push(fromFolder(composed, folder));
  return [...new Set(out)];
}

/**
 * True when a file pattern could reach outside the folder it starts in: a ".." step, or, in a
 * pattern with alternatives (braces or round brackets), a ".." anywhere or one that starts at the
 * disk root, the home folder or a drive. Alternatives are not expanded here. A pattern whose
 * meaning is not plain is refused.
 * @param {string} pattern
 * @returns {boolean}
 */
function climbs(pattern) {
  const p = String(pattern);
  // Grep takes several patterns in one line, so a step can also follow a space, a comma or a "!".
  if (p.split(/[\\/\s,!{}()|]/).includes('..')) return true;
  if (!/[{(]/.test(p)) return false;
  return p.includes('..') || /[{(,|]\s*(?:[\\/~]|[A-Za-z]:)/.test(p);
}

/**
 * The folder a glob pattern starts from when it is absolute, or null when it is relative.
 * @param {string} pattern
 * @returns {string | null}
 */
function globBase(pattern) {
  const p = String(pattern);
  if (!path.isAbsolute(p) && !p.startsWith('~')) return null;
  const parts = p.split(/[\\/]/);
  const at = parts.findIndex((part) => GLOB_CHARS.test(part));
  const fixed = at === -1 ? parts : parts.slice(0, at);
  return fixed.join('/') || '/';
}

/**
 * @param {unknown} call                                    what Claude Code sends a PreToolUse hook
 * @param {{ roots: string[], denied: string[], rules?: import('../rules.mjs').Rule[] }} fence
 * @returns {{ allow: true } | { allow: false, reason: string }}
 */
export function decide(call, fence) {
  const c = /** @type {{ tool_name?: unknown, tool_input?: Record<string, unknown>, cwd?: unknown }} */ (call && typeof call === 'object' ? call : {});
  const tool = String(c.tool_name || '');
  const input = c.tool_input && typeof c.tool_input === 'object' ? c.tool_input : {};
  const cwd = String(c.cwd || fence.roots[0] || '');
  if (!FENCED_TOOLS.includes(tool)) return { allow: false, reason: `The tool ${tool || '(none)'} is not one a dispatched session may use.` };

  /** @type {string[]} */
  const targets = [];
  /** @type {string[]} */
  const named = [];
  if (tool === 'Read') {
    if (!input.file_path) return { allow: false, reason: 'No file was named.' };
    targets.push(String(input.file_path));
  } else {
    targets.push(String(input.path || cwd));
    // Grep's pattern is text to look for. Its glob, and Glob's pattern, choose files.
    const filePatterns = tool === 'Glob' ? [input.pattern] : [input.glob];
    for (const pattern of filePatterns.filter(Boolean)) {
      if (climbs(String(pattern))) return { allow: false, reason: 'A file pattern may not use "..", and its alternatives may not start at the disk root, the home folder or a drive.' };
      for (const spelling of new Set([String(pattern), String(pattern).trim()])) {
        const base = globBase(spelling);
        if (base) targets.push(base);
      }
      // Grep shows the lines of the files its glob names. A wildcard is not worked out here.
      if (tool === 'Grep') for (const name of [String(pattern), ...String(pattern).split(/[\s,!{}()|]+/)].filter(Boolean)) named.push(path.join('/', name));
    }
  }
  for (const target of targets) {
    for (const [i, spelling] of spellings(target, cwd).entries()) {
      const allowed = resolveAllowed(spelling, fence.roots, fence.denied);
      // The name as typed has to be there. If Claude Code reads it in some way this script does not
      // know, what it opens is not what was looked for here.
      if (!allowed.ok && (i === 0 || !allowed.missing)) return { allow: false, reason: allowed.reason };
      if (allowed.ok) named.push(allowed.path);
    }
  }
  for (const name of named) {
    const rule = checkRules(fence.rules || [], 'read_file', name);
    if (rule) return { allow: false, reason: `The rule "${rule.name}" in the lcc-mcp config file refuses it.` };
  }
  return { allow: true };
}

/** @returns {Promise<string>} */
function readStdin() {
  return new Promise((resolve) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (text += d));
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', () => resolve(text));
  });
}

async function main() {
  /** @type {{ allow: true } | { allow: false, reason: string }} */
  let verdict;
  /** @type {any} */
  let call = null;
  const fenceFile = String(process.argv[2]);
  try {
    const fence = JSON.parse(readFileSync(fenceFile, 'utf8'));
    if (!Array.isArray(fence.roots) || !Array.isArray(fence.denied) || !Array.isArray(fence.rules)) throw new Error('the fence file is not complete');
    call = JSON.parse(await readStdin());
    verdict = decide(call, fence);
  } catch (e) {
    verdict = { allow: false, reason: `The fence could not be checked (${e instanceof Error ? e.message : e}).` };
  }
  try {
    const row = { tool: String(call?.tool_name || ''), id: typeof call?.tool_use_id === 'string' ? call.tool_use_id : null, allow: verdict.allow };
    appendFileSync(path.join(path.dirname(fenceFile), FENCE_LOG), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (e) {
    // A read the log does not show would cost the session its whole answer, so it is refused here.
    if (verdict.allow) verdict = { allow: false, reason: `The fence could not record this check (${e instanceof Error ? e.message : e}).` };
  }
  if (verdict.allow) process.exit(0);
  process.stderr.write(`lcc-mcp refused this read: ${verdict.reason} A dispatched session reads only inside the folders the owner shared. Do not look for another way to the same file. Say in your answer that it was refused.\n`);
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
