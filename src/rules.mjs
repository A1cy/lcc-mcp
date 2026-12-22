// @ts-check
// Starter rules: a tripwire, not a wall.
//
// A rule is a regular expression checked against the text of a call before it runs. Pattern rules on
// free text can be walked around by anyone who tries (a script file, a variable, an alias). They exist
// to stop the obvious mistake and to leave a line in the audit log. The real protection is that the
// shell is off until the owner turns it on, and that Claude asks before a tool call.

/**
 * @typedef {object} Rule
 * @property {string} name
 * @property {string} match              a JavaScript regular expression, checked case-insensitively
 * @property {'refuse'} action
 * @property {string[]} [tools]          which tools it guards. Default: shell only
 */

/** One word of a command line, quotes and what is in them included. */
const WORD = `(?:[^\\s"']|"[^"]*"|'[^']*')+`;
const GIT_VALUE = '(?:c|-git-dir|-work-tree|-namespace|-config-env)';
/** git, then any options of its own (-C folder, -c key=value, --no-pager), up to its subcommand. */
const GIT = `\\bgit(?:\\.exe)?(?:\\s+(?:-${GIT_VALUE}\\s+${WORD}|-(?!${GIT_VALUE}\\s)[\\w-]+(?:=${WORD})?)){0,20}\\s+`;
/** The words before an option, in the same command. Bounded, so a long line cannot hold the server up. */
const WORDS = '(?:[^;&|\\n]{0,500}\\s)?["\']?';

/** @type {Rule[]} */
export const STARTER_RULES = [
  {
    name: 'push-to-main',
    // Names main, master or HEAD, or names no branch at all (a bare push sends the current branch).
    match: `${GIT}push\\b.{0,2000}\\b(main|master|HEAD)\\b|${GIT}push\\b(\\s+-[\\w-]+){0,20}(\\s+[\\w./:@-]+)?\\s*($|[;&|])`,
    action: 'refuse',
  },
  {
    name: 'force-push',
    match: `${GIT}push\\s+${WORDS}(--force\\b|--force-with-lease\\b|-[a-z]*f[a-z]*\\b|\\+[\\w/])`,
    action: 'refuse',
  },
  {
    name: 'recursive-delete',
    match:
      `(?<!-)\\brm\\s+${WORDS}(-[a-z]*r[a-z]*\\b|--recursive\\b)|\\bRemove-Item\\s+${WORDS}-r|\\b(rd|rmdir|del)\\s+${WORDS}(/[a-z])*/s(?!\\w|/\\w\\w)|${GIT}clean\\s+${WORDS}(-[a-z]*f|--force\\b)`,
    action: 'refuse',
  },
  {
    name: 'secrets-files',
    // A name counts at the start, or after a space, a slash, a quote, = or :, or after a sign a
    // shell puts between words (; , | & < > a backtick, and the brackets of a group or a list), or
    // after the @ that curl and others put before a file to send (curl -d @.env), and unless a
    // letter, a digit, _, . or - follows it. The keys folders are names like the rest: .ssh needs no
    // slash in front (cd ~ && tar cz .ssh) and none after (tar cz ~/.ssh | base64). A name that only
    // the shell puts together gets past the rule: ~/.ss? and ~/.{ssh,aws} are two.
    match:
      '(^|[\\s/\\\\\'"`=:;,|&<>(){}@])(\\.env(\\.[\\w.-]+)?|id_(rsa|ed25519|ecdsa|dsa)|\\.netrc|\\.npmrc|\\.pgpass|credentials(\\.json)?|[\\w.-]+\\.(pem|key|p12|pfx)|\\.(ssh|aws|gnupg))(?![\\w.-])',
    action: 'refuse',
    tools: ['shell', 'read_file'],
  },
  {
    name: 'bridge-config',
    match: '(\\.config|\\.local[/\\\\]state|Application Support|AppData[/\\\\]Roaming|%APPDATA%|\\$env:APPDATA|\\$XDG_(CONFIG|STATE)_HOME)[/\\\\]lcc-mcp\\b|\\blcc-mcp\\s+(on|rotate|uninstall|init)\\b',
    action: 'refuse',
  },
];

/**
 * Starter patterns as earlier releases shipped them: the first three in 0.1.0, secrets-files in 0.1.0
 * and 0.1.1. init saves the rules in the config file, so an install keeps the old text for good.
 * parseConfig swaps a pattern that is still word for word one of these for the one above. A rule the
 * owner changed is not touched.
 * @type {Record<string, string>}
 */
export const SUPERSEDED = {
  'push-to-main': 'git\\s+push\\b.*\\b(main|master|HEAD)\\b|git\\s+push\\b(\\s+-[\\w-]+)*(\\s+[\\w./:@-]+)?\\s*($|[;&|])',
  'force-push': 'git\\s+push\\b.*(--force\\b|--force-with-lease\\b|\\s-f\\b)',
  'recursive-delete': '\\brm\\s+(-[a-z]*r[a-z]*\\b|--recursive\\b)|\\bRemove-Item\\b.*-Recurse|\\b(rd|rmdir|del)\\s+/s\\b|\\bgit\\s+clean\\s+-[a-z]*f',
  'secrets-files':
    '(^|[\\s/\\\\\'"=:])(\\.env(\\.[\\w.-]+)?|id_(rsa|ed25519|ecdsa|dsa)|\\.netrc|\\.npmrc|\\.pgpass|credentials(\\.json)?|[\\w.-]+\\.(pem|key|p12|pfx))(?![\\w.-])|[/\\\\]\\.(ssh|aws|gnupg)([/\\\\]|$)',
};

/** @param {Rule[]} rules @returns {Rule[]} */
export function upgradeRules(rules) {
  return rules.map((r) => {
    const current = Object.hasOwn(SUPERSEDED, r.name) && SUPERSEDED[r.name] === r.match && STARTER_RULES.find((s) => s.name === r.name);
    return current ? { ...r, match: current.match } : r;
  });
}

/**
 * Find the first rule that a call trips.
 * @param {Rule[]} rules
 * @param {string} tool
 * @param {string} text   the command line, or the path for read_file
 * @returns {Rule | null}
 */
export function checkRules(rules, tool, text) {
  // A shell joins a line that ends in its continuation mark with the next one before it runs it.
  const joined = text.replace(/[\\`^]\r?\n/g, '');
  for (const rule of rules) {
    const tools = rule.tools && rule.tools.length ? rule.tools : ['shell'];
    if (!tools.includes(tool)) continue;
    let re;
    try {
      re = new RegExp(rule.match, 'i');
    } catch {
      // A broken pattern must fail closed: the owner wrote a rule and it cannot be checked.
      return { ...rule, name: `${rule.name} (pattern does not compile)` };
    }
    if (re.test(text) || (joined !== text && re.test(joined))) return rule;
  }
  return null;
}
