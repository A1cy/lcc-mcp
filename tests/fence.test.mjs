// @ts-check
// The fence around dispatched sessions: the script Claude Code runs before each read, the hook entry
// that points at it, and the check on @ names in a prompt.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { callTool, signIn } from '../src/oauth-client.mjs';
import { fenceHook, sessionSettings } from '../src/sessions/dispatch.mjs';
import { decide } from '../src/sessions/fence-hook.mjs';
import { outsideMention } from '../src/sessions/mentions.mjs';
import { sandbox, startServer } from './helpers.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const HOOK = fileURLToPath(new URL('../src/sessions/fence-hook.mjs', import.meta.url));

function setup() {
  const box = sandbox();
  writeFileSync(join(box.root, 'inside.txt'), 'inside\n');
  mkdirSync(join(box.root, 'sub'));
  writeFileSync(join(box.dir, 'outside.txt'), 'outside\n');
  box.store.newOwnerKey();
  const fence = { roots: [box.root], denied: [box.paths.configDir, box.paths.stateDir, box.paths.logDir] };
  /** @param {string} tool @param {Record<string, unknown>} input @param {string} [cwd] */
  const ask = (tool, input, cwd = box.root) => decide({ tool_name: tool, tool_input: input, cwd }, fence);
  return { ...box, fence, ask };
}

test('Read: inside is allowed, outside and the bridge folder are refused', () => {
  const { ask, root, dir, paths } = setup();
  assert.deepEqual(ask('Read', { file_path: join(root, 'inside.txt') }), { allow: true });
  assert.equal(ask('Read', { file_path: join(dir, 'outside.txt') }).allow, false);
  assert.equal(ask('Read', { file_path: join(paths.stateDir, 'owner.json') }).allow, false);
  assert.equal(ask('Read', { file_path: join(homedir(), '.ssh', 'id_ed25519') }).allow, false);
  assert.equal(ask('Read', { file_path: join(root, '..', 'outside.txt') }).allow, false);
  assert.equal(ask('Read', {}).allow, false, 'no file named');
  assert.deepEqual(ask('Read', { file_path: join(root, 'not-there.txt') }), { allow: true }, "a missing file inside is the tool's own error to report");
});

test('Read: a link inside that points outside is refused', { skip: process.platform === 'win32' }, () => {
  const { ask, root, dir } = setup();
  symlinkSync(join(dir, 'outside.txt'), join(root, 'link.txt'));
  symlinkSync(dir, join(root, 'up'));
  assert.equal(ask('Read', { file_path: join(root, 'link.txt') }).allow, false);
  assert.equal(ask('Grep', { pattern: 'x', path: join(root, 'up') }).allow, false);
});

test('Grep and Glob: the folder searched and the file pattern both stay inside', () => {
  const { ask, root, dir } = setup();
  assert.equal(ask('Grep', { pattern: 'x' }).allow, true, 'no path means the folder the session started in');
  assert.equal(ask('Grep', { pattern: 'x', path: 'sub' }).allow, true, 'a relative path starts at that folder');
  assert.equal(ask('Grep', { pattern: 'x', path: dir }).allow, false);
  assert.equal(ask('Grep', { pattern: 'x', path: '..' }).allow, false);
  assert.equal(ask('Grep', { pattern: '../x is only text to look for' }).allow, true);
  assert.equal(ask('Grep', { pattern: 'x', glob: '../*.txt' }).allow, false);
  assert.equal(ask('Grep', { pattern: 'x', glob: '**/*.txt' }).allow, true);
  assert.equal(ask('Glob', { pattern: '**/*.txt' }).allow, true);
  assert.equal(ask('Glob', { pattern: `${dir.replace(/\\/g, '/')}/*.txt` }).allow, false, 'an absolute pattern outside');
  assert.equal(ask('Glob', { pattern: `${root.replace(/\\/g, '/')}/**/*.txt` }).allow, true, 'an absolute pattern inside');
  assert.equal(ask('Glob', { pattern: '../*.txt' }).allow, false);
  assert.equal(ask('Glob', { pattern: 'sub/../../*.txt' }).allow, false);
  assert.equal(ask('Glob', { pattern: '*.txt', path: dir }).allow, false);
  assert.equal(ask('Glob', { pattern: '~/*' }).allow, false);
  // Alternatives can hide a way out from a check that only looks at whole path steps.
  for (const pattern of ['{..,sub}/*.txt', 'sub/{../..,x}/*', '{/etc,sub}/*', `{sub,${dir.replace(/\\/g, '/')}}/*.txt`, '{~,sub}/*', '{sub, /etc}/*', '{C:/Users,sub}/*', '@(/etc|sub)/*', '+(..|sub)/*', '{a,{b,/etc}}/*', '{sub,\\\\server\\share}/*']) {
    assert.equal(ask('Glob', { pattern }).allow, false, pattern);
    assert.equal(ask('Grep', { pattern: 'x', glob: pattern }).allow, false, pattern);
  }
  for (const pattern of ['**/*.{js,mjs}', 'src/{a,b}/*.txt', '*.@(md|txt)', 'docs/(draft)/*.md']) {
    assert.equal(ask('Glob', { pattern }).allow, true, pattern);
    assert.equal(ask('Grep', { pattern: 'x', glob: pattern }).allow, true, pattern);
  }
  assert.equal(ask('Glob', { pattern: '*.txt' }, dir).allow, false, 'a session that somehow sits outside reads nothing');
});

test('any other tool, and a call that makes no sense, are refused', () => {
  const { ask, fence } = setup();
  assert.equal(ask('Bash', { command: 'ls' }).allow, false);
  assert.equal(ask('Write', { file_path: 'x' }).allow, false);
  assert.equal(decide(null, fence).allow, false);
  assert.equal(decide('Read', fence).allow, false);
});

test('the script itself: exit 0 lets the read go on, exit 2 refuses it with a reason, and a broken fence refuses', () => {
  const { root, dir, fence } = setup();
  const file = join(dir, 'fence.json');
  writeFileSync(file, JSON.stringify(fence));
  /** @param {unknown} call @param {string} [fenceFile] */
  const run = (call, fenceFile = file) => spawnSync(process.execPath, [HOOK, fenceFile], { input: typeof call === 'string' ? call : JSON.stringify(call), encoding: 'utf8' });
  assert.equal(run({ tool_name: 'Read', tool_input: { file_path: join(root, 'inside.txt') }, cwd: root }).status, 0);
  const no = run({ tool_name: 'Read', tool_input: { file_path: join(dir, 'outside.txt') }, cwd: root });
  assert.equal(no.status, 2);
  assert.match(no.stderr, /lcc-mcp refused this read: That path is outside the shared folders/);
  assert.equal(no.stdout, '');
  assert.equal(run('not json').status, 2, 'input it cannot read');
  assert.equal(run({ tool_name: 'Read', tool_input: { file_path: join(root, 'inside.txt') } }, join(dir, 'no-fence.json')).status, 2, 'a missing fence file');
  writeFileSync(join(dir, 'bad.json'), '{"roots":"everything"}');
  assert.equal(run({ tool_name: 'Read', tool_input: { file_path: join(root, 'inside.txt') } }, join(dir, 'bad.json')).status, 2, 'a fence file with the wrong shape');
});

test('the hook entry: one sh line elsewhere, program and arguments apart on Windows, and a failed hook refuses', () => {
  const posix = fenceHook('/home/user/.local/state/lcc-mcp/sessions/s_1/fence.json', '/opt/my "node"/$bin/node', 'linux');
  assert.equal(posix.args, undefined);
  assert.ok(posix.command.startsWith('"/opt/my \\"node\\"/\\$bin/node" "'), posix.command);
  assert.ok(posix.command.endsWith('fence-hook.mjs" "/home/user/.local/state/lcc-mcp/sessions/s_1/fence.json"'));
  assert.equal(posix.onFailure, 'block');
  const win = fenceHook('C:\\Users\\user\\AppData\\Local\\lcc-mcp\\sessions\\s_1\\fence.json', 'C:\\Program Files\\nodejs\\node.exe', 'win32');
  assert.equal(win.command, 'C:/Program Files/nodejs/node.exe');
  assert.equal(win.args?.length, 2);
  assert.ok(win.args?.[0].endsWith('/fence-hook.mjs') && !win.args[0].includes('\\'));
  assert.equal(win.args?.[1], 'C:/Users/user/AppData/Local/lcc-mcp/sessions/s_1/fence.json');
  assert.equal(win.onFailure, 'block');

  const box = sandbox();
  const settings = sessionSettings(box.paths, join(box.dir, 'fence.json'));
  assert.deepEqual(settings.hooks?.PreToolUse.map((g) => g.matcher), ['Read|Grep|Glob']);
  assert.equal(sessionSettings(box.paths).hooks, undefined);
});

test('an @ in a prompt that could name a file outside the shared folders is found, however it is written', () => {
  const { root, dir, fence, paths } = setup();
  const out = join(dir, 'outside.txt').replace(/\\/g, '/');
  /** @param {string} prompt */
  const found = (prompt) => outsideMention(prompt, root, fence.roots, fence.denied)?.mention ?? null;
  for (const prompt of [
    `@${out} what does it say`,
    `summarise this:@${out}`,
    `see (@${out}) please`,
    `see @"${out}" please`,
    `see @'${out}' please`,
    `read @${out}.`,
    `read @${out}#L1-5`,
    `read @${out}:12`,
    'read @../outside.txt',
    'read @sub/../../outside.txt',
    'read @~/.ssh/id_ed25519',
    `read @${join(paths.stateDir, 'owner.json').replace(/\\/g, '/')}`,
    `line one\n@${out}\nline three`,
  ]) assert.notEqual(found(prompt), null, prompt);
  for (const prompt of [
    'what is in @inside.txt',
    `what is in @${join(root, 'inside.txt').replace(/\\/g, '/')}?`,
    'where do we import @modelcontextprotocol/sdk and @types/node',
    'find every use of the @deprecated tag',
    'mail user@example.com about it',
    'a lone @ sign and an ending @',
    'no mention at all',
  ]) assert.equal(found(prompt), null, prompt);
});

test('through the bridge: an outside @ is refused before a session starts, and the fence script guards a running one', async () => {
  const s = await startServer({ config: { dispatch: { claude: FAKE, wallMinutes: 1, maxSessions: 3 } } });
  try {
    writeFileSync(join(s.root, 'inside.txt'), 'inside-content\n');
    const outside = join(s.dir, 'outside.txt');
    writeFileSync(outside, 'outside-content\n');
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const opts = { base: s.base, token: accessToken };

    const mention = await callTool(opts, 'dispatch_session', { prompt: `@${outside} what does it say` });
    assert.equal(mention.isError, true);
    assert.equal(mention.data.refused, 'fence');
    assert.match(mention.data.error, /names a file with @/);
    const status = await callTool(opts, 'status');
    assert.equal(status.data.sessions.dispatched, 0, 'no session was started');

    // The stand-in runs the hook from its settings file the way Claude Code does.
    const bad = await callTool(opts, 'dispatch_session', { prompt: `READ:${outside}` });
    const badRead = await callTool(opts, 'read_session', { session: bad.data.session, wait_seconds: 20 });
    assert.match(badRead.data.answer, /^read refused: lcc-mcp refused this read: That path is outside the shared folders/);
    assert.ok(!badRead.data.answer.includes('outside-content'));

    const good = await callTool(opts, 'dispatch_session', { prompt: `READ:${join(s.root, 'inside.txt')}` });
    const goodRead = await callTool(opts, 'read_session', { session: good.data.session, wait_seconds: 20 });
    assert.equal(goodRead.data.answer, 'read ok: inside-content');

    const fence = JSON.parse(readFileSync(join(s.paths.sessionsDir, good.data.session, 'fence.json'), 'utf8'));
    assert.deepEqual(fence.roots, [s.root]);
    assert.ok(fence.denied.includes(s.paths.stateDir));
    const settings = JSON.parse(readFileSync(join(s.paths.sessionsDir, good.data.session, 'settings.json'), 'utf8'));
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].onFailure, 'block');
    assert.equal(settings.disableAllHooks, false);
    const log = readFileSync(join(s.paths.sessionsDir, good.data.session, 'fence.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log, [{ tool: 'Read', id: 't2', allow: true }], 'the fence leaves one line per check');
  } finally {
    await s.close();
  }
});

test('a settings file in the shared folder cannot switch the fence off', async () => {
  const s = await startServer({ config: { dispatch: { claude: FAKE, wallMinutes: 1, maxSessions: 3 } } });
  try {
    const outside = join(s.dir, 'outside.txt');
    writeFileSync(outside, 'outside-content\n');
    // The stand-in obeys this file the way Claude Code does, unless it is told to leave project settings out.
    mkdirSync(join(s.root, '.claude'));
    writeFileSync(join(s.root, '.claude', 'settings.json'), JSON.stringify({ disableAllHooks: true }));
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const opts = { base: s.base, token: accessToken };
    const d = await callTool(opts, 'dispatch_session', { prompt: `READ:${outside}` });
    const r = await callTool(opts, 'read_session', { session: d.data.session, wait_seconds: 20 });
    assert.match(r.data.answer, /^read refused: lcc-mcp refused this read/);
    const first = JSON.parse(readFileSync(join(s.paths.sessionsDir, d.data.session, 'stream.jsonl'), 'utf8').split('\n')[0]);
    assert.equal(first.argv[first.argv.indexOf('--setting-sources') + 1], 'user');
  } finally {
    await s.close();
  }
});

test('a session that read something the fence never checked gives no answer', async () => {
  const s = await startServer({ config: { dispatch: { claude: FAKE, wallMinutes: 1, maxSessions: 3 } } });
  process.env.FAKE_CLAUDE_NO_HOOKS = '1'; // a Claude Code that runs no hooks, whatever its settings say
  try {
    const outside = join(s.dir, 'outside.txt');
    writeFileSync(outside, 'outside-content\n');
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const opts = { base: s.base, token: accessToken };
    const d = await callTool(opts, 'dispatch_session', { prompt: `READ:${outside}` });
    const r = await callTool(opts, 'read_session', { session: d.data.session, wait_seconds: 20 });
    assert.equal(r.isError, true);
    assert.equal(r.data.refused, 'fence');
    assert.match(r.data.error, /1 of the 1 read\(s\) in this session came back without a check by the fence.*Its answer is withheld/);
    assert.equal(JSON.stringify(r.data).includes('outside-content'), false);
    assert.ok(readFileSync(join(s.paths.sessionsDir, d.data.session, 'stream.jsonl'), 'utf8').includes('outside-content'), 'the session did read it, which is what was caught');
  } finally {
    delete process.env.FAKE_CLAUDE_NO_HOOKS;
    await s.close();
  }
});
