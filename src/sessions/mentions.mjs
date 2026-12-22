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
import { fenceFolders, resolveAllowed } from '../tools/read-file.mjs';
import { spellings } from './fence-hook.mjs';

const LEAD = /^["'`(<[{]+/;
/** What can close a name or follow it in a sentence. */
const TRAIL = new Set([...'"\'`)>]},.;:!?'].map((ch) => ch.charCodeAt(0)));
/** No system opens a longer path as typed, but one full of "/." steps shrinks to a short one. */
const MAX_NAME = 4096;
/** Every @ costs disk lookups while the server answers nobody else, so a prompt gets a fixed number. */
const MAX_MENTIONS = 2000;
// What a lookup costs is not in the prompt: it depends on the disk and on how deep the path goes.
// So the check gets a fixed time as well, and a prompt that needs more is refused. The clock is
// looked at before every look at the disk, and a look that has started is finished.
const MAX_CHECK_MS = 2000;

// The cuts below take something off the end of a name, and each one walks the name once. A pattern
// that ends in +$ is tried again from every place it could start, so a 4,000 character run of dots
// that stops one letter short of the end of a name cost millions of steps for a single @.

/** @param {number} c */
const isTrail = (c) => TRAIL.has(c);
/** Anything but a plain letter, a digit or an underscore. @param {number} c */
const isNotWord = (c) => !((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c === 95 || (c >= 97 && c <= 122));
/** A digit, a colon, a comma or a dash: what a :10 or :10-20,30 suffix is made of. @param {number} c */
const isLineRef = (c) => (c >= 48 && c <= 58) || c === 44 || c === 45;

/**
 * @param {string} s
 * @param {(code: number) => boolean} drop
 * @returns {string} s without the run of such characters at its end
 */
function dropEnd(s, drop) {
  let end = s.length;
  while (end > 0 && drop(s.charCodeAt(end - 1))) end -= 1;
  return s.slice(0, end);
}

/** s up to its first # that no line break follows. @param {string} s */
function dropHash(s) {
  const lastBreak = Math.max(s.lastIndexOf('\n'), s.lastIndexOf('\r'), s.lastIndexOf('\u2028'), s.lastIndexOf('\u2029'));
  const at = s.indexOf('#', lastBreak + 1);
  return at === -1 ? s : s.slice(0, at);
}

/** s without a line number at its end: a colon and a digit, then only digits, colons, commas and dashes. @param {string} s */
function dropLineRef(s) {
  let start = s.length;
  while (start > 0 && isLineRef(s.charCodeAt(start - 1))) start -= 1;
  for (let i = start; i < s.length - 1; i += 1) {
    const next = s.charCodeAt(i + 1);
    if (s.charCodeAt(i) === 58 && next >= 48 && next <= 57) return s.slice(0, i);
  }
  return s;
}

/**
 * Every way the text after one @ could be read as a path.
 * @param {string} raw
 * @returns {string[]}
 */
export function readings(raw) {
  const out = new Set([raw]);
  for (const r of [...out]) out.add(r.replace(LEAD, ''));
  for (const r of [...out]) out.add(dropEnd(r, isTrail));
  for (const r of [...out]) {
    out.add(dropHash(r));
    out.add(dropLineRef(r));
  }
  for (const r of [...out]) out.add(dropEnd(r, isTrail));
  // Without quotes Claude Code ends the name at its last plain letter, digit or underscore, so
  // @link% is link (seen on 2.1.354).
  for (const r of [...out]) out.add(dropEnd(r, isNotWord));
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
 * @param {() => number} [now]   the clock, in milliseconds. The tests pass their own.
 * @returns {{ mention: string, reason: string } | null}
 */
export function outsideMention(prompt, folder, roots, denied, rules = [], now = () => performance.now()) {
  const text = String(prompt);
  const started = now();
  const late = () => now() - started > MAX_CHECK_MS;
  const slow = { mention: '@', reason: `The names after @ in the prompt took more than ${MAX_CHECK_MS / 1000} seconds to check, and the check stops there.` };
  let seen = 0;
  // Read once for the whole prompt. Reading them again for every name is what made a prompt with
  // many names slow, most of all on Windows.
  /** @type {import('../tools/read-file.mjs').FenceFolders | undefined} */
  let folders;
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
      /** @type {Set<string>} */
      const looked = new Set();
      for (const reading of readings(name)) {
        // spellings() can ask the disk about a name as well, so the clock comes before it too.
        if (late()) return slow;
        for (const target of spellings(reading, folder)) {
          if (looked.has(target)) continue;
          looked.add(target);
          if (late()) return slow;
          folders ??= fenceFolders(roots, denied);
          const allowed = resolveAllowed(target, roots, denied, undefined, folders);
          if (!allowed.ok && !allowed.missing) return { mention, reason: allowed.reason };
          const rule = allowed.ok ? checkRules(rules, 'read_file', allowed.path) : null;
          if (rule) return { mention, reason: `The rule "${rule.name}" in the lcc-mcp config file refuses it.` };
        }
      }
    }
  }
  return null;
}
