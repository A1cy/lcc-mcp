// @ts-check
import assert from 'node:assert/strict';
import { mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/config.mjs';
import { Changed, readFileTool, readHead, resolveAllowed } from '../src/tools/read-file.mjs';
import { sandbox } from './helpers.mjs';

/** @param {Record<string, unknown>} [extra] */
function setup(extra = {}) {
  const box = sandbox();
  writeFileSync(join(box.root, 'hello.txt'), 'hello world\n');
  mkdirSync(join(box.root, 'sub'));
  writeFileSync(join(box.root, 'sub', 'deep.txt'), 'deep\n');
  writeFileSync(join(box.dir, 'outside.txt'), 'secret outside\n');
  box.store.newOwnerKey();
  const config = parseConfig({ publicBase: 'https://bridge.example.com', roots: [box.root], ...extra });
  const tool = readFileTool(config, box.paths);
  /** @param {Record<string, unknown>} args */
  const call = (args) => /** @type {any} */ (tool.handler(args, { ip: 't' }));
  return { ...box, config, call };
}

test('reads a file inside the root', () => {
  const { call, root } = setup();
  const r = call({ path: join(root, 'hello.txt') });
  assert.equal(r.ok, true);
  assert.equal(r.content, 'hello world\n');
  assert.equal(r.truncated, false);
});

test('a relative path starts at the first root', () => {
  const { call } = setup();
  assert.equal(call({ path: 'sub/deep.txt' }).content, 'deep\n');
});

test('lists a folder with node:fs, no shell', () => {
  const { call, root } = setup();
  const r = call({ path: root });
  assert.equal(r.type, 'dir');
  assert.deepEqual(r.entries.map((/** @type {any} */ e) => `${e.name}:${e.type}`).sort(), ['hello.txt:file', 'sub:dir']);
  assert.equal(r.entries.find((/** @type {any} */ e) => e.name === 'hello.txt').size, 12);
});

test('max_bytes truncates and says so', () => {
  const { call } = setup();
  const r = call({ path: 'hello.txt', max_bytes: 5 });
  assert.equal(r.content, 'hello');
  assert.equal(r.truncated, true);
});

test('a path outside the root is refused, existing or not, with the same words', () => {
  const { call, dir } = setup();
  const a = call({ path: join(dir, 'outside.txt') });
  const b = call({ path: join(dir, 'no-such-file.txt') });
  assert.equal(a.ok, false);
  assert.equal(a.refused, 'fence');
  assert.equal(a.error, b.error, 'a refusal does not reveal what exists outside');
});

test('.. cannot climb out of the root', () => {
  const { call, root } = setup();
  assert.equal(call({ path: join(root, '..', 'outside.txt') }).refused, 'fence');
  assert.equal(call({ path: '../outside.txt' }).refused, 'fence');
  assert.equal(call({ path: 'sub/../../outside.txt' }).refused, 'fence');
});

test('a symlink inside the root that points outside is refused', { skip: process.platform === 'win32' }, () => {
  const { call, root, dir } = setup();
  symlinkSync(join(dir, 'outside.txt'), join(root, 'link.txt'));
  const r = call({ path: 'link.txt' });
  assert.equal(r.ok, false);
  assert.equal(r.refused, 'fence');
});

test('a link in a listing is shown as a link, with nothing about the file it points at', { skip: process.platform === 'win32' }, () => {
  const { call, root, dir } = setup();
  symlinkSync(join(dir, 'outside.txt'), join(root, 'link.txt'));
  const row = call({ path: root }).entries.find((/** @type {any} */ e) => e.name === 'link.txt');
  assert.equal(row.type, 'link');
  assert.equal('size' in row, false);
});

test('a file swapped after the fence checked it is not read', () => {
  const { root, dir } = setup();
  const checked = statSync(join(root, 'hello.txt'));
  assert.equal(readHead(join(root, 'hello.txt'), 100, checked).toString(), 'hello world\n');
  // A folder higher up was swapped: the fence, asked again, now allows another file or none.
  assert.equal(readHead(join(root, 'hello.txt'), 100, checked, () => checked).toString(), 'hello world\n');
  assert.throws(() => readHead(join(root, 'hello.txt'), 100, checked, () => statSync(join(dir, 'outside.txt'))), Changed);
  assert.throws(() => readHead(join(root, 'hello.txt'), 100, checked, () => null), Changed);
  // Another file now sits where the checked one was.
  assert.throws(() => readHead(join(dir, 'outside.txt'), 100, checked), Changed);
  if (process.platform !== 'win32') {
    symlinkSync(join(dir, 'outside.txt'), join(root, 'swapped.txt'));
    assert.throws(() => readHead(join(root, 'swapped.txt'), 100, checked), Changed, 'a link at the last step is not followed');
  }
});

test("the bridge's own folder is never readable, even when a root contains it", () => {
  const box = sandbox();
  box.store.newOwnerKey();
  const config = parseConfig({ publicBase: 'https://bridge.example.com', roots: [box.dir] });
  const tool = readFileTool(config, box.paths);
  for (const p of [join(box.paths.stateDir, 'owner.json'), join(box.paths.stateDir, 'tokens.json'), box.paths.configFile, box.paths.stateDir]) {
    const r = /** @type {any} */ (tool.handler({ path: p }, { ip: 't' }));
    assert.equal(r.ok, false, p);
    assert.equal(r.refused, 'fence', p);
    assert.match(r.error, /own folder/);
  }
});

test('a symlink into the bridge folder is refused', { skip: process.platform === 'win32' }, () => {
  const box = sandbox();
  box.store.newOwnerKey();
  symlinkSync(join(box.paths.stateDir, 'owner.json'), join(box.root, 'innocent.json'));
  const config = parseConfig({ publicBase: 'https://bridge.example.com', roots: [box.root] });
  const r = /** @type {any} */ (readFileTool(config, box.paths).handler({ path: 'innocent.json' }, { ip: 't' }));
  assert.equal(r.ok, false);
  assert.match(r.error, /own folder/);
});

test('with no roots nothing is readable', () => {
  const r = resolveAllowed('/etc/hostname', [], []);
  assert.equal(r.ok, false);
});

test('~ is the home folder with either slash', () => {
  const a = resolveAllowed('~/', [homedir()], []);
  const b = resolveAllowed('~\\', [homedir()], []);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
});

test('the secrets rule also guards read_file, and removing the rule lifts it', () => {
  const { call, root, config, paths } = setup();
  writeFileSync(join(root, '.env'), 'TOKEN=abc\n');
  writeFileSync(join(root, 'server.pem'), 'x\n');
  assert.equal(call({ path: '.env' }).refused, 'rule:secrets-files');
  assert.equal(call({ path: 'server.pem' }).refused, 'rule:secrets-files');
  assert.equal(call({ path: 'hello.txt' }).ok, true);
  const open = readFileTool({ ...config, rules: [] }, paths);
  assert.equal(/** @type {any} */ (open.handler({ path: '.env' }, { ip: 't' })).ok, true);
});

test('a binary file is not dumped', () => {
  const { call, root } = setup();
  writeFileSync(join(root, 'blob.bin'), Buffer.from([1, 2, 0, 3, 4]));
  const r = call({ path: 'blob.bin' });
  assert.equal(r.binary, true);
});

test('where the disk may ignore case, a typed path may differ in case, but the real path decides', { skip: process.platform !== 'linux' }, () => {
  // Linux tells case apart, so "shared" and "SHARED" here are two different folders: the case a
  // macOS volume that tells case apart is in. The loose comparison must not let one stand for the other.
  const { root, dir, paths } = setup();
  const twin = join(dir, 'SHARED');
  mkdirSync(twin);
  writeFileSync(join(twin, 'secret.txt'), 'not shared\n');
  const denied = [paths.configDir, paths.stateDir];
  const loose = resolveAllowed(join(twin, 'secret.txt'), [root], denied, true);
  assert.equal(loose.ok, false);
  const nothing = resolveAllowed(join(twin, 'no-such-file.txt'), [root], denied, true);
  assert.equal(nothing.ok, false);
  assert.equal(!loose.ok && !nothing.ok && loose.reason === nothing.reason, true, 'no hint about what exists in the other folder');
  assert.equal(resolveAllowed(join(root, 'hello.txt'), [root], denied, true).ok, true);
  const inside = resolveAllowed(join(root, 'no-such-file.txt'), [root], denied, true);
  assert.equal(!inside.ok && inside.missing, true, 'a missing file inside the root still reads as missing');
});

test("where the disk may ignore case, the bridge's own folder is refused in any spelling", () => {
  const { paths, dir } = setup();
  const shout = join(paths.stateDir.toUpperCase(), 'owner.json');
  const r = resolveAllowed(shout, [dir], [paths.configDir, paths.stateDir], true);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : '', /own folder/);
});
