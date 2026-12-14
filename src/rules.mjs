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

/** @type {Rule[]} */
export const STARTER_RULES = [
  {
    name: 'push-to-main',
    // Names main, master or HEAD, or names no branch at all (a bare push sends the current branch).
    match: 'git\\s+push\\b.*\\b(main|master|HEAD)\\b|git\\s+push\\b(\\s+-[\\w-]+)*(\\s+[\\w./:@-]+)?\\s*($|[;&|])',
    action: 'refuse',
  },
  {
    name: 'force-push',
    match: 'git\\s+push\\b.*(--force\\b|--force-with-lease\\b|\\s-f\\b)',
    action: 'refuse',
  },
  {
    name: 'recursive-delete',
    match:
      '\\brm\\s+(-[a-z]*r[a-z]*\\b|--recursive\\b)|\\bRemove-Item\\b.*-Recurse|\\b(rd|rmdir|del)\\s+/s\\b|\\bgit\\s+clean\\s+-[a-z]*f',
    action: 'refuse',
  },
  {
    name: 'secrets-files',
    match:
      '(^|[\\s/\\\\\'"=:])(\\.env(\\.[\\w.-]+)?|id_(rsa|ed25519|ecdsa|dsa)|\\.netrc|\\.npmrc|\\.pgpass|credentials(\\.json)?|[\\w.-]+\\.(pem|key|p12|pfx))(?![\\w.-])|[/\\\\]\\.(ssh|aws|gnupg)([/\\\\]|$)',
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
 * Find the first rule that a call trips.
 * @param {Rule[]} rules
 * @param {string} tool
 * @param {string} text   the command line, or the path for read_file
 * @returns {Rule | null}
 */
export function checkRules(rules, tool, text) {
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
    if (re.test(text)) return rule;
  }
  return null;
}
