// @ts-check
// Every planted string here is assembled at run time, so this file itself stays clean under the scrub.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GENERIC_RULES, loadWords, scanText } from '../scripts/scrub.mjs';

const scrub = fileURLToPath(new URL('../scripts/scrub.mjs', import.meta.url));
const PLANTED = ['zz', 'planted', 'word'].join('');

/**
 * @param {Record<string, string>} files
 * @param {string[]} words
 */
function fixture(files, words) {
  const root = mkdtempSync(join(tmpdir(), 'lcc-scrub-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(repo, name), body);
  const wordsFile = join(root, 'words.txt');
  writeFileSync(wordsFile, words.join('\n'));
  return { repo, wordsFile };
}

/**
 * @param {string} repo
 * @param {string} wordsFile
 */
function runScrub(repo, wordsFile) {
  return spawnSync(process.execPath, [scrub, '--root', repo, '--words', wordsFile], { encoding: 'utf8' });
}

/** @param {string} text */
function rulesHit(text) {
  return scanText(text, GENERIC_RULES, 'x').map((h) => h.rule);
}

test('a clean folder exits 0', () => {
  const { repo, wordsFile } = fixture({ 'a.txt': 'nothing to see\n' }, [PLANTED]);
  const r = runScrub(repo, wordsFile);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /scrub: 0 hit\(s\)/);
});

test('a planted private word exits 1 and names the file and line', () => {
  const { repo, wordsFile } = fixture({ 'a.txt': `line one\nhello ${PLANTED.toUpperCase()} there\n` }, [PLANTED]);
  const r = runScrub(repo, wordsFile);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /HIT a\.txt:2 \[private-word\]/);
});

test('a private word in a file name is caught', () => {
  const { repo, wordsFile } = fixture({ [`${PLANTED}.md`]: 'clean body\n' }, [PLANTED]);
  const r = runScrub(repo, wordsFile);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /file name/);
});

test('word list syntax: re: is case sensitive, rei: is not', () => {
  const { wordsFile } = fixture({}, ['# comment', 're:\\bQX\\b', 'rei:\\bkw\\b']);
  const rules = loadWords(wordsFile);
  assert.equal(rules.length, 2);
  assert.equal(scanText('QX here', rules, 'x').length, 1);
  assert.equal(scanText('qx here, QXy too', rules, 'x').length, 0);
  assert.equal(scanText('Kw here', rules, 'x').length, 1);
});

test('generic patterns catch a real looking home folder, tunnel host, email, IP and key', () => {
  const home = ['', 'home', 'realperson', 'code'].join('/');
  const mac = ['', 'Users', 'realperson', 'code'].join('/');
  const win = ['C:', 'Users', 'realperson'].join('\\');
  const tailnet = ['box', 'tail1234ab', 'ts', 'net'].join('.');
  const quick = ['lazy-blue-fox', 'trycloudflare', 'com'].join('.');
  const mail = ['someone', ['corp', 'io'].join('.')].join('@');
  const ip = [8, 8, 4, 4].join('.');
  const key = ['sk', 'ant', 'a'.repeat(30)].join('-');
  assert.deepEqual(rulesHit(home), ['home-folder']);
  assert.deepEqual(rulesHit(mac), ['home-folder']);
  assert.deepEqual(rulesHit(win), ['home-folder']);
  assert.deepEqual(rulesHit(tailnet), ['tailnet-host']);
  assert.deepEqual(rulesHit(quick), ['tunnel-host']);
  assert.deepEqual(rulesHit(mail), ['email']);
  assert.deepEqual(rulesHit(ip), ['public-ip']);
  assert.deepEqual(rulesHit(key), ['key-shape']);
});

test('a key is never printed', () => {
  const key = ['ghp', 'B'.repeat(36)].join('_');
  const [hit] = scanText(`token ${key}`, GENERIC_RULES, 'x');
  assert.equal(hit.excerpt, '<redacted>');
});

test('placeholders and local addresses pass', () => {
  const samples = [
    ['', 'home', 'user', 'projects'].join('/'),
    ['', 'Users', 'runner', 'work'].join('/'),
    ['your-machine', 'your-tailnet', 'ts', 'net'].join('.'),
    ['me', ['example', 'com'].join('.')].join('@'),
    ['git', ['github', 'com'].join('.')].join('@'),
    [127, 0, 0, 1].join('.'),
    [192, 168, 1, 20].join('.'),
    'http://localhost:47800/health',
    'zod@4.6.7 and typescript@5.9.3',
  ];
  for (const s of samples) assert.deepEqual(rulesHit(s), [], s);
});

test('a package integrity hash cannot trip a short word', () => {
  const hash = `sha512-${'Ab'.repeat(20)}${PLANTED}${'Cd'.repeat(10)}==`;
  const { wordsFile } = fixture({}, [PLANTED]);
  assert.equal(scanText(`"integrity": "${hash}"`, loadWords(wordsFile), 'x').length, 0);
});
