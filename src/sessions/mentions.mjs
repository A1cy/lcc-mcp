// @ts-check
// Claude Code attaches a file named with @ in a prompt (@notes/plan.md) before the session makes any
// tool call, so the fence script never sees that read. The bridge therefore checks every @ in a
// prompt itself, before the session starts, and refuses the prompt when one could name a file
// outside the shared folders.
//
// Where a file name ends is Claude Code's choice, not ours, so each @ is read every way it could be
// meant (with and without quotes, brackets, trailing punctuation and a #L10 style suffix) and every
// reading has to be allowed. A reading that names nothing inside the shared folders is harmless.
import path from 'node:path';
import { resolveAllowed } from '../tools/read-file.mjs';

const LEAD = /^["'`(<[{]+/;
const TRAIL = /["'`)>\]},.;:!?]+$/;

/**
 * Every way the text after one @ could be read as a path.
 * @param {string} raw
 * @returns {string[]}
 */
function readings(raw) {
  const out = new Set([raw]);
  for (const r of [...out]) out.add(r.replace(LEAD, ''));
  for (const r of [...out]) out.add(r.replace(TRAIL, ''));
  for (const r of [...out]) {
    out.add(r.replace(/#.*$/, ''));
    out.add(r.replace(/:\d[\d:,-]*$/, ''));
  }
  for (const r of [...out]) out.add(r.replace(TRAIL, ''));
  return [...out].filter(Boolean);
}

/**
 * The first @ in the prompt that could name a file outside the shared folders, or null.
 * @param {string} prompt
 * @param {string} folder      where the session starts
 * @param {string[]} roots
 * @param {string[]} denied
 * @returns {{ mention: string, reason: string } | null}
 */
export function outsideMention(prompt, folder, roots, denied) {
  for (const m of String(prompt).matchAll(/@(?:"([^"\n]*)"|'([^'\n]*)'|(\S+))/g)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    for (const reading of new Set([...readings(raw), ...(m[3] ? [] : readings(m[0].slice(1)))])) {
      const target = path.isAbsolute(reading) || reading.startsWith('~') ? reading : path.resolve(folder, reading);
      const allowed = resolveAllowed(target, roots, denied);
      if (!allowed.ok && !allowed.missing) return { mention: m[0], reason: allowed.reason };
    }
  }
  return null;
}
