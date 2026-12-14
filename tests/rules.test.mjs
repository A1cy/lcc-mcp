// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STARTER_RULES, checkRules } from '../src/rules.mjs';

/** @param {string} tool @param {string} text */
const hit = (tool, text) => checkRules(STARTER_RULES, tool, text)?.name ?? null;
const del = ['rm', '-rf'].join(' ');

test('push-to-main: a named main branch, HEAD, or no branch at all', () => {
  for (const c of ['git push origin main', 'git push origin master', 'git push origin HEAD', 'git push', 'git push origin', 'git push -u origin', 'cd app && git push; echo done']) {
    assert.equal(hit('shell', c), 'push-to-main', c);
  }
  for (const c of ['git push origin feature/login', 'git push -u origin fix-123 && echo ok', 'git pushd', 'git status', 'echo push to main later']) {
    assert.equal(hit('shell', c), null, c);
  }
});

test('force-push', () => {
  assert.equal(hit('shell', 'git push --force origin work'), 'force-push');
  assert.equal(hit('shell', 'git push -f origin work'), 'force-push');
  assert.equal(hit('shell', 'git push --force-with-lease origin work'), 'force-push');
});

test('recursive-delete: unix, PowerShell and cmd spellings', () => {
  for (const c of [`${del} build`, 'rm -r build', 'rm -fr build', 'rm --recursive build', 'Remove-Item build -Recurse -Force', 'rd /s /q build', 'git clean -fdx']) {
    assert.equal(hit('shell', c), 'recursive-delete', c);
  }
  for (const c of ['rm notes.txt', 'rm -f notes.txt', 'Remove-Item notes.txt', 'echo perform']) assert.equal(hit('shell', c), null, c);
});

test('secrets-files guards the shell and read_file', () => {
  for (const c of ['cat .env', 'cat app/.env.production', 'type C:\\Users\\user\\.ssh\\id_ed25519', 'cat ~/.aws/credentials', 'openssl x509 -in server.pem', 'cat ~/.netrc']) {
    assert.equal(hit('shell', c), 'secrets-files', c);
  }
  for (const p of ['/home/user/app/.env', '/home/user/.ssh/config', 'C:\\Users\\user\\app\\server.key', '/home/user/app/id_rsa']) {
    assert.equal(hit('read_file', p), 'secrets-files', p);
  }
  for (const p of ['/home/user/app/environment.md', '/home/user/app/keyboard.js', '/home/user/app/src/env.ts']) assert.equal(hit('read_file', p), null, p);
});

test("bridge-config guards the bridge's own files and its switch commands", () => {
  for (const c of ['echo x >> ~/.config/lcc-mcp/config.json', 'cat ~/.local/state/lcc-mcp/owner.json', 'notepad %APPDATA%\\lcc-mcp\\config.json', 'lcc-mcp on', 'lcc-mcp rotate', 'npx lcc-mcp uninstall', 'lcc-mcp init --force --root /']) {
    assert.equal(hit('shell', c), 'bridge-config', c);
  }
  for (const c of ['lcc-mcp doctor', 'lcc-mcp off', 'lcc-mcp canary']) assert.equal(hit('shell', c), null, c);
});

test('a rule guards only the tools it names, shell by default', () => {
  assert.equal(hit('read_file', 'git push origin main'), null);
  assert.equal(checkRules([{ name: 'x', match: 'secret', action: 'refuse', tools: ['read_file'] }], 'shell', 'secret'), null);
});

test('a pattern that does not compile refuses instead of letting everything through', () => {
  const r = checkRules([{ name: 'broken', match: '(', action: 'refuse' }], 'shell', 'echo hi');
  assert.match(r?.name || '', /broken/);
});

test('no rules means nothing is refused', () => {
  assert.equal(checkRules([], 'shell', `${del} /`), null);
});
