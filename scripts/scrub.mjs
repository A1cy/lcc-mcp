#!/usr/bin/env node
// @ts-check
// scrub: the gate that runs before anything leaves the machine.
//
// It scans three things and exits 1 on any hit:
//   1. every file git knows about (tracked, staged, and new files that are not ignored)
//   2. every file `npm pack` would put in the tarball
//   3. the commit history: author, committer, message and every added line
//
// Generic patterns (home folders, tunnel hosts, email addresses, key shapes, public IPs) live here.
// A private word list is read from outside the repo when it exists, so the words themselves never ship:
//   $LCC_SCRUB_WORDS, else ~/.config/lcc-mcp-dev/scrub-words.txt
// In that file a plain line is a case-insensitive substring, "re:" is a case-sensitive regular
// expression and "rei:" is a case-insensitive one. Lines starting with # are comments.

import { execFileSync, execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * @typedef {object} Rule
 * @property {string} name
 * @property {RegExp} re             global regular expression
 * @property {(m: RegExpExecArray) => boolean} [allow]  true means the match is a known placeholder
 * @property {boolean} [secret]      true means the match is never printed
 */

/**
 * @typedef {object} Hit
 * @property {string} where
 * @property {number} line
 * @property {string} rule
 * @property {string} excerpt
 */

const PLACEHOLDER_USERS = new Set([
  'user', 'you', 'me', 'name', 'username', 'runner', 'runneradmin', 'alice', 'bob', 'example', 'shared', 'public',
]);

/** @param {number[]} o */
function isBoringIp(o) {
  const [a, b, c] = o;
  if (o.some((n) => n > 255)) return true; // not an address at all
  if (a === 127 || a === 0 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100) return true; // the Tailscale resolver, same for everyone
  if (a === 192 && b === 0 && c === 2) return true; // documentation ranges
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a === 255) return true;
  return false;
}

/** @type {Rule[]} */
export const GENERIC_RULES = [
  {
    name: 'home-folder',
    re: /(?:\/home\/|\/Users\/|[A-Za-z]:\\+Users\\+)([A-Za-z0-9._-]+)/g,
    allow: (m) => PLACEHOLDER_USERS.has(m[1].toLowerCase()),
  },
  {
    name: 'tailnet-host',
    re: /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/gi,
    allow: (m) => /example|tailnet|your-/i.test(m[0]),
  },
  {
    name: 'tunnel-host',
    re: /\b([a-z0-9-]+)\.(?:trycloudflare\.com|cfargotunnel\.com|ngrok-free\.app|ngrok-free\.dev|ngrok\.app|ngrok\.dev|ngrok\.io)\b/gi,
    allow: (m) => /^(api|example|your-.*|.*-example)$/i.test(m[1]),
  },
  {
    name: 'email',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    allow: (m) => /@users\.noreply\.github\.com$|@example\.(com|org|net)$|^git@github\.com$|^noreply@github\.com$/i.test(m[0]),
  },
  {
    name: 'public-ip',
    re: /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g,
    allow: (m) => isBoringIp([Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]),
  },
  { name: 'key-shape', secret: true, re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'key-shape', secret: true, re: /\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/g },
  { name: 'key-shape', secret: true, re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'key-shape', secret: true, re: /\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}/g },
  { name: 'key-shape', secret: true, re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'key-shape', secret: true, re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    name: 'key-shape',
    secret: true,
    re: /(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["'][A-Za-z0-9/+_.-]{20,}["']/gi,
  },
];

/** @param {string} s */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Where the private word list is looked for. */
export function defaultWordsPath() {
  return process.env.LCC_SCRUB_WORDS || join(homedir(), '.config', 'lcc-mcp-dev', 'scrub-words.txt');
}

/**
 * Read a private word list into rules. A missing file gives no rules.
 * @param {string} path
 * @returns {Rule[]}
 */
export function loadWords(path) {
  if (!path || !existsSync(path)) return [];
  /** @type {Rule[]} */
  const rules = [];
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('rei:')) rules.push({ name: 'private-word', re: new RegExp(line.slice(4), 'gi') });
    else if (line.startsWith('re:')) rules.push({ name: 'private-word', re: new RegExp(line.slice(3), 'g') });
    else rules.push({ name: 'private-word', re: new RegExp(escapeRe(line), 'gi') });
  }
  return rules;
}

/**
 * Package integrity hashes are random base64 and would trip short words by chance.
 * @param {string} text
 */
function maskHashes(text) {
  return text.replace(/\bsha(?:1|256|384|512)-[A-Za-z0-9+/=]{20,}/g, 'sha-MASKED');
}

/**
 * @param {string} text
 * @param {Rule[]} rules
 * @param {string} where
 * @param {number} [lineOffset]
 * @returns {Hit[]}
 */
export function scanText(text, rules, where, lineOffset = 0) {
  /** @type {Hit[]} */
  const hits = [];
  const lines = maskHashes(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of rules) {
      rule.re.lastIndex = 0;
      /** @type {RegExpExecArray | null} */
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        if (m[0] === '') {
          rule.re.lastIndex++;
          continue;
        }
        if (rule.allow && rule.allow(m)) continue;
        hits.push({
          where,
          line: i + 1 + lineOffset,
          rule: rule.name,
          excerpt: rule.secret ? '<redacted>' : m[0].slice(0, 80),
        });
      }
    }
  }
  return hits;
}

/** @param {Buffer} buf */
function looksBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

/**
 * @param {string} root
 * @param {string[]} files  paths relative to root
 * @param {Rule[]} rules
 * @returns {Hit[]}
 */
export function scanFiles(root, files, rules) {
  /** @type {Hit[]} */
  const hits = [];
  for (const rel of files) {
    hits.push(...scanText(rel, rules, `${rel} (file name)`).map((h) => ({ ...h, line: 0 })));
    const abs = join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const buf = readFileSync(abs);
    if (looksBinary(buf)) continue;
    hits.push(...scanText(buf.toString('utf8'), rules, rel));
  }
  return hits;
}

/**
 * @param {string} dir
 * @param {string} [prefix]
 * @returns {string[]}
 */
function walk(dir, prefix = '') {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/**
 * @param {string} root
 * @param {string[]} args
 */
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

/**
 * Every file git knows about, plus new files that are not ignored. A folder that is not a repo is walked.
 * @param {string} root
 * @returns {string[]}
 */
export function listFiles(root) {
  if (!existsSync(join(root, '.git'))) return walk(root);
  return git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
}

/**
 * The files `npm pack` would ship. Empty when the folder has no package.json.
 * @param {string} root
 * @returns {string[]}
 */
export function listPackFiles(root) {
  if (!existsSync(join(root, 'package.json'))) return [];
  // A fixed string with no input in it. A shell is needed because npm is a .cmd file on Windows.
  const out = execSync('npm pack --dry-run --json', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  /** @type {{ files: { path: string }[] }[]} */
  const parsed = JSON.parse(out);
  return parsed.flatMap((p) => p.files.map((f) => f.path));
}

/**
 * Author, committer, message and added lines of every commit.
 * @param {string} root
 * @param {Rule[]} rules
 * @returns {{ hits: Hit[], commits: number }}
 */
export function scanHistory(root, rules) {
  if (!existsSync(join(root, '.git'))) return { hits: [], commits: 0 };
  try {
    git(root, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    return { hits: [], commits: 0 };
  }
  /** @type {Hit[]} */
  const hits = [];
  const meta = git(root, ['log', '--all', '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e']);
  const records = meta.split('\x1e').map((r) => r.trim()).filter(Boolean);
  for (const record of records) {
    const [hash, an, ae, cn, ce, body] = record.split('\x1f');
    const where = `commit ${hash.slice(0, 10)}`;
    hits.push(...scanText(`${an}\n${ae}\n${cn}\n${ce}`, rules, `${where} (author or committer)`));
    hits.push(...scanText(body || '', rules, `${where} (message)`));
  }
  const patch = git(root, ['log', '--all', '-p', '--no-color', '--no-ext-diff', '--format=%x1e%H']);
  for (const chunk of patch.split('\x1e').filter(Boolean)) {
    const nl = chunk.indexOf('\n');
    const hash = chunk.slice(0, nl === -1 ? undefined : nl).trim();
    const added = chunk
      .split('\n')
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1))
      .join('\n');
    hits.push(...scanText(added, rules, `commit ${hash.slice(0, 10)} (added lines)`).map((h) => ({ ...h, line: 0 })));
  }
  return { hits, commits: records.length };
}

/**
 * @param {string[]} argv
 * @returns {number} exit code
 */
export function main(argv) {
  /** @type {{ root: string, words: string, history: boolean, pack: boolean }} */
  const opts = { root: process.cwd(), words: defaultWordsPath(), history: true, pack: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = resolve(argv[++i]);
    else if (a === '--words') opts.words = resolve(argv[++i]);
    else if (a === '--no-history') opts.history = false;
    else if (a === '--no-pack') opts.pack = false;
    else {
      console.error(`scrub: unknown option ${a}`);
      return 2;
    }
  }
  const wordRules = loadWords(opts.words);
  const rules = [...GENERIC_RULES, ...wordRules];

  const files = listFiles(opts.root);
  const packFiles = opts.pack ? listPackFiles(opts.root) : [];
  const all = [...new Set([...files, ...packFiles])];
  const hits = scanFiles(opts.root, all, rules);
  const history = opts.history ? scanHistory(opts.root, rules) : { hits: [], commits: 0 };
  hits.push(...history.hits);

  const seen = new Set();
  for (const h of hits) {
    const key = `${h.where}:${h.line}:${h.rule}:${h.excerpt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    console.log(`HIT ${h.where}${h.line ? `:${h.line}` : ''} [${h.rule}] ${h.excerpt}`);
  }
  const words = wordRules.length ? `loaded ${wordRules.length} entries` : 'not present, generic patterns only';
  console.log(
    `scrub: ${seen.size} hit(s). Scanned ${files.length} repo file(s), ${packFiles.length} tarball file(s), ` +
      `${history.commits} commit(s). Private word list: ${words}.`,
  );
  return seen.size === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
