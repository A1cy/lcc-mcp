// @ts-check
// Claude Code attaches a file named with @ in a prompt (@notes/plan.md) before the session makes any
// tool call, so the fence script never sees that read. The bridge therefore checks every @ in a
// prompt itself, before the session starts, and refuses the prompt when one could name a file
// outside the shared folders.
//
// Where a file name ends is Claude Code's choice, not ours, so each @ is read every way it could be
// meant (with and without quotes, brackets, trailing punctuation and a #L10 style suffix) and every
// reading has to be allowed. A reading that names nothing inside the shared folders is harmless.
//
// Claude Code drops white space around the name it finds in quotes, a line break included, so
// @" /etc/hosts" is /etc/hosts. spellings() in fence-hook.mjs covers that. And every @ is looked at
// on its own, also one that sits inside the quotes of another.
import { checkRules } from '../rules.mjs';
import { resolveAllowed } from '../tools/read-file.mjs';
import { spellings } from './fence-hook.mjs';

const LEAD = /^["'`(<[{]+/;
const TRAIL = /["'`)>\]},.;:!?]+$/;
/** No system opens a longer path as typed, but one full of "/." steps shrinks to a short one. */
const MAX_NAME = 4096;
/** Every @ costs disk lookups while the server answers nobody else, so a prompt gets a fixed number. */
const MAX_MENTIONS = 2000;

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
  // Without quotes Claude Code ends the name at its last plain letter, digit or underscore, so
  // @link% is link (seen on 2.1.354).
  for (const r of [...out]) out.add(r.replace(/\W+$/, ''));
  return [...out].filter(Boolean);
}

/**
 * The first @ in the prompt that could name a file outside the shared folders, or null. A file that
 * a read_file rule guards counts too: Claude Code attaches it without asking the fence.
 * @param {string} prompt
 * @param {string} folder      where the session starts
 * @param {string[]} roots
 * @param {string[]} denied
 * @param {import('../rules.mjs').Rule[]} [rules]
 * @returns {{ mention: string, reason: string } | null}
 */
export function outsideMention(prompt, folder, roots, denied, rules = []) {
  const text = String(prompt);
  let seen = 0;
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    seen += 1;
    if (seen > MAX_MENTIONS) return { mention: '@', reason: `The prompt has more than ${MAX_MENTIONS} @ signs, too many to check.` };
    /** @type {string[]} */
    const names = [];
    const quote = text[at + 1];
    if (quote === '"' || quote === "'") {
      const end = text.indexOf(quote, at + 2);
      if (end !== -1) names.push(text.slice(at + 2, end));
    }
    const plain = /\S*/y;
    plain.lastIndex = at + 1;
    names.push(plain.exec(text)?.[0] ?? '');
    for (const name of names) {
      const mention = `@${name.slice(0, 200)}`;
      if (name.length > MAX_NAME) return { mention, reason: 'The name is too long to check.' };
      for (const target of new Set(readings(name).flatMap((r) => spellings(r, folder)))) {
        const allowed = resolveAllowed(target, roots, denied);
        if (!allowed.ok && !allowed.missing) return { mention, reason: allowed.reason };
        const rule = allowed.ok ? checkRules(rules, 'read_file', allowed.path) : null;
        if (rule) return { mention, reason: `The rule "${rule.name}" in the lcc-mcp config file refuses it.` };
      }
    }
  }
  return null;
}
