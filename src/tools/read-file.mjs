// @ts-check
// read_file: read a text file or list a folder, inside the folders the owner chose and nowhere else.
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { LOOSE_CASE, expandHome, isInside } from '../paths.mjs';
import { checkRules } from '../rules.mjs';

const DEFAULT_BYTES = 200_000;
const MAX_BYTES = 1_000_000;
const MAX_ENTRIES = 500;

/**
 * The path as the disk stores it: links followed, and on macOS and Windows the real letter case and
 * long names. The fence compares these, so a different spelling of the same file cannot slip past.
 * @param {string} p
 */
function real(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * @typedef {object} FenceFolders
 * @property {string[]} rootPaths     the shared folders as the disk stores them
 * @property {string[]} deniedPaths   the bridge's own folders as the disk stores them
 * @property {string[]} typedRoots    rootPaths, then the shared folders as the config spells them
 * @property {string[]} typedDenied   deniedPaths, then the bridge's own folders as they were given
 */

/**
 * The folders of the fence, read from the disk. Each one costs a call to the disk, so a caller that
 * checks many paths in one go (the @ names of a prompt) reads them once and passes them along.
 * @param {string[]} roots     as written in the config
 * @param {string[]} denied    folders that are never readable
 * @returns {FenceFolders}
 */
export function fenceFolders(roots, denied) {
  const typed = roots.map((r) => path.resolve(expandHome(r)));
  const rootPaths = typed.map((r) => real(r));
  const deniedPaths = denied.map((d) => real(d));
  // A folder with no link on the way to it is spelled the same both ways. Once is enough.
  const typedRoots = [...new Set([...rootPaths, ...typed])];
  const typedDenied = [...new Set([...deniedPaths, ...denied.map((d) => path.resolve(d))])];
  return { rootPaths, deniedPaths, typedRoots, typedDenied };
}

/**
 * Resolve a requested path and decide whether it may be read. Symlinks are followed first, so a link
 * inside a root that points outside it is refused.
 * @param {string} input       taken as it is. A caller that wants white space dropped does so itself.
 * @param {string[]} roots     as written in the config
 * @param {string[]} denied    folders that are never readable: the bridge's own config and state
 * @param {boolean} [loose]     true where the disk may ignore letter case (macOS)
 * @param {FenceFolders} [folders]  from fenceFolders() for these same roots and denied, when the caller has read them already
 * @returns {{ ok: true, path: string } | { ok: false, reason: string, missing?: boolean }}
 */
export function resolveAllowed(input, roots, denied, loose = LOOSE_CASE, folders) {
  if (!roots.length) return { ok: false, reason: 'No folders are shared. Add one to "roots" in the lcc-mcp config file.' };
  const { rootPaths, deniedPaths, typedRoots, typedDenied } = folders ?? fenceFolders(roots, denied);
  const expanded = expandHome(String(input || ''));
  const lexical = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(rootPaths[0], expanded);
  const outside = `That path is outside the shared folders (${roots.join(', ')}).`;

  // Check the path as written first, so a refusal never reveals whether something exists elsewhere.
  // Where the disk may ignore case, the bridge's own folder is refused in any spelling.
  if (typedDenied.some((d) => isInside(d, lexical, path, loose))) {
    return { ok: false, reason: "That path is inside lcc-mcp's own folder, which is never readable through the bridge." };
  }
  const exact = typedRoots.some((r) => isInside(r, lexical));
  if (!exact && !(loose && typedRoots.some((r) => isInside(r, lexical, path, true)))) return { ok: false, reason: outside };
  // A spelling that only matches with case folded gets "outside" when nothing is there, never "no such file".
  if (!existsSync(lexical)) return exact ? { ok: false, reason: 'No such file or folder.', missing: true } : { ok: false, reason: outside };

  const target = realpathSync.native(lexical);
  if (deniedPaths.some((d) => isInside(d, target))) {
    return { ok: false, reason: "That path leads into lcc-mcp's own folder, which is never readable through the bridge." };
  }
  if (!rootPaths.some((r) => isInside(r, target))) return { ok: false, reason: outside };
  return { ok: true, path: target };
}

export class Changed extends Error {}
// Never follow a link at the last step and never wait on a pipe. Windows has neither flag.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);

/**
 * The start of a file that was already checked. Between the check and this read something on the
 * computer could swap the file for a link or a pipe, so the opened file has to be the checked one.
 * @param {string} file
 * @param {number} maxBytes
 * @param {import('node:fs').Stats} checked   what the fence saw at this path
 * @param {() => import('node:fs').Stats | null} [recheck]   the fence asked again, null when it now refuses
 */
export function readHead(file, maxBytes, checked, recheck) {
  let fd;
  try {
    fd = openSync(file, OPEN_FLAGS);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ELOOP') throw new Changed();
    throw e;
  }
  try {
    const now = fstatSync(fd);
    if (!now.isFile() || now.dev !== checked.dev || now.ino !== checked.ino) throw new Changed();
    // A folder higher up the path can be swapped for a link too, and then the check and the open
    // both follow it to the same outside file. So the fence is asked again once the file is open:
    // what it allows now has to be the file that is open.
    if (recheck) {
      const again = recheck();
      if (!again || again.dev !== now.dev || again.ino !== now.ino) throw new Changed();
    }
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {import('../config.mjs').Config} config
 * @param {import('../paths.mjs').AppPaths} paths
 * @param {string[]} [alsoDeny]
 * @returns {import('./index.mjs').Tool}
 */
export function readFileTool(config, paths, alsoDeny = []) {
  const denied = [...new Set([paths.configDir, paths.stateDir, paths.logDir, ...alsoDeny])];
  return {
    name: 'read_file',
    title: 'Read a file or list a folder',
    description:
      `Read a text file or list a folder on the owner's computer. Only these folders are shared: ${config.roots.join(', ') || '(none)'}. ` +
      `~ is the home folder and a relative path starts at the first shared folder. max_bytes defaults to ${DEFAULT_BYTES}.`,
    inputSchema: { path: z.string(), max_bytes: z.number().int().positive().optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler(args) {
      const asked = String(args.path || '').trim();
      const allowed = resolveAllowed(asked, config.roots, denied);
      if (!allowed.ok) return { ok: false, refused: 'fence', error: allowed.reason };
      const rule = checkRules(config.rules, 'read_file', allowed.path);
      if (rule) return { ok: false, refused: `rule:${rule.name}`, error: `Refused by the rule "${rule.name}" in the lcc-mcp config file.` };

      const st = statSync(allowed.path);
      if (st.isDirectory()) {
        const all = readdirSync(allowed.path, { withFileTypes: true });
        const entries = all.slice(0, MAX_ENTRIES).map((e) => {
          /** @type {{ name: string, type: string, size?: number, modified?: string }} */
          const row = { name: e.name, type: e.isDirectory() ? 'dir' : e.isSymbolicLink() ? 'link' : e.isFile() ? 'file' : 'other' };
          try {
            // Not followed: a link is listed as a link, and nothing about what it points at is told.
            const s = lstatSync(path.join(allowed.path, e.name));
            if (s.isFile()) row.size = s.size;
            row.modified = s.mtime.toISOString();
          } catch {
            // An entry that went away still gets listed by name.
          }
          return row;
        });
        return { ok: true, path: allowed.path, type: 'dir', count: all.length, truncated: all.length > MAX_ENTRIES, entries };
      }
      if (!st.isFile()) return { ok: false, error: 'Not a regular file or folder.' };
      const maxBytes = Math.min(Number(args.max_bytes) || DEFAULT_BYTES, MAX_BYTES);
      let head;
      try {
        head = readHead(allowed.path, maxBytes, st, () => {
          const again = resolveAllowed(asked, config.roots, denied);
          if (!again.ok || again.path !== allowed.path) return null;
          try {
            return statSync(again.path);
          } catch {
            return null;
          }
        });
      } catch (e) {
        if (e instanceof Changed) return { ok: false, refused: 'fence', error: 'That path changed while it was being read, so the read was refused.' };
        throw e;
      }
      if (head.subarray(0, 8000).includes(0)) {
        return { ok: true, path: allowed.path, type: 'file', size: st.size, binary: true, content: '(binary file, not shown)' };
      }
      return { ok: true, path: allowed.path, type: 'file', size: st.size, truncated: st.size > head.length, content: head.toString('utf8') };
    },
  };
}
