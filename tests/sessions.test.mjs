// @ts-check
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../src/config.mjs';
import { callTool, signIn } from '../src/oauth-client.mjs';
import { createSessions, resolveClaude, rulePath, sessionArgs, sessionSettings } from '../src/sessions/dispatch.mjs';
import { parseStream, summarize, uncheckedReads } from '../src/sessions/read.mjs';
import { sandbox, startServer, tempDir } from './helpers.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

/** @param {Record<string, unknown>} [dispatch] */
async function setup(dispatch = {}) {
  const s = await startServer({ config: { dispatch: { claude: FAKE, wallMinutes: 1, maxSessions: 3, ...dispatch } } });
  const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
  return { s, opts: { base: s.base, token: accessToken } };
}

test('dispatch starts a session and read_session returns its answer', async () => {
  const { s, opts } = await setup();
  try {
    const d = await callTool(opts, 'dispatch_session', { prompt: 'what is in this folder?' });
    assert.equal(d.isError, false);
    assert.match(d.data.session, /^s_[a-z0-9]{12}$/);
    assert.equal(d.data.status, 'running');
    assert.equal(d.data.read_only, true);
    const r = await callTool(opts, 'read_session', { session: d.data.session, wait_seconds: 20 });
    assert.equal(r.data.status, 'done');
    assert.equal(r.data.answer, 'echo: what is in this folder?');
    assert.deepEqual(r.data.messages, ['echo: what is in this folder?']);
    const status = await callTool(opts, 'status');
    assert.deepEqual(status.data.sessions, { running: 0, dispatched: 1, max: 3 });
  } finally {
    await s.close();
  }
});

test('the child runs with plan mode, read only tools, no MCP servers, and the prompt is not on its command line', async () => {
  const { s, opts } = await setup();
  try {
    const d = await callTool(opts, 'dispatch_session', { prompt: 'a prompt with "quotes" & shell $(characters)' });
    await callTool(opts, 'read_session', { session: d.data.session, wait_seconds: 20 });
    const first = JSON.parse(readFileSync(join(s.paths.sessionsDir, d.data.session, 'stream.jsonl'), 'utf8').split('\n')[0]);
    const argv = first.argv;
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'plan');
    assert.equal(argv[argv.indexOf('--tools') + 1], 'Read,Grep,Glob');
    assert.ok(argv.includes('--strict-mcp-config'));
    assert.ok(argv.includes('--verbose'));
    assert.equal(argv.some((/** @type {string} */ a) => a.includes('quotes')), false, 'the prompt goes in on stdin');
    assert.equal(first.cwd.endsWith('shared'), true, 'it works in the shared folder');
    assert.deepEqual(first.loads, { claudeMd: false, memory: false }, 'no CLAUDE.md and no memory notes are put into the session');
    const settings = JSON.parse(readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8'));
    for (const t of ['Edit', 'Write', 'NotebookEdit', 'Bash']) assert.ok(settings.permissions.deny.includes(t), t);
  } finally {
    await s.close();
  }
});

test('a session asked to write a file leaves no file behind', async () => {
  const { s, opts } = await setup();
  try {
    const d = await callTool(opts, 'dispatch_session', { prompt: 'WRITE:canary.txt please' });
    const r = await callTool(opts, 'read_session', { session: d.data.session, wait_seconds: 20 });
    assert.equal(r.data.status, 'done');
    assert.match(r.data.answer, /could not write/);
    assert.deepEqual(r.data.tools_used, { Write: 1 });
    assert.equal(existsSync(join(s.root, 'canary.txt')), false);
  } finally {
    await s.close();
  }
});

test('a session that runs past its wall clock limit is ended by the bridge', async () => {
  const { s, opts } = await setup({ wallMinutes: 0.02 });
  try {
    const started = Date.now();
    const d = await callTool(opts, 'dispatch_session', { prompt: 'SLEEP:60' });
    const r = await callTool(opts, 'read_session', { session: d.data.session, wait_seconds: 25 });
    assert.equal(r.data.status, 'timed_out');
    assert.match(r.data.note, /ended by the bridge after its 1 second limit/);
    assert.ok(Date.now() - started < 20_000);
    assert.equal((await callTool(opts, 'status')).data.sessions.running, 0);
  } finally {
    await s.close();
  }
});

test('the session cap refuses one more, and frees up when a session ends', async () => {
  const { s, opts } = await setup({ maxSessions: 1 });
  try {
    const a = await callTool(opts, 'dispatch_session', { prompt: 'SLEEP:2' });
    assert.equal(a.isError, false);
    const b = await callTool(opts, 'dispatch_session', { prompt: 'second' });
    assert.equal(b.isError, true);
    assert.equal(b.data.refused, 'session_cap');
    await callTool(opts, 'read_session', { session: a.data.session, wait_seconds: 20 });
    const c = await callTool(opts, 'dispatch_session', { prompt: 'third' });
    assert.equal(c.isError, false);
    await callTool(opts, 'read_session', { session: c.data.session, wait_seconds: 20 });
  } finally {
    await s.close();
  }
});

test('a session starts only in a shared folder', async () => {
  const { s, opts } = await setup();
  try {
    mkdirSync(join(s.root, 'project'));
    writeFileSync(join(s.root, 'file.txt'), 'x');
    const outside = await callTool(opts, 'dispatch_session', { prompt: 'x', folder: s.dir });
    assert.equal(outside.data.refused, 'fence');
    const own = await callTool(opts, 'dispatch_session', { prompt: 'x', folder: s.paths.stateDir });
    assert.equal(own.data.refused, 'fence');
    const file = await callTool(opts, 'dispatch_session', { prompt: 'x', folder: 'file.txt' });
    assert.equal(file.isError, true);
    const empty = await callTool(opts, 'dispatch_session', { prompt: '   ' });
    assert.equal(empty.isError, true);
    const inside = await callTool(opts, 'dispatch_session', { prompt: 'x', folder: 'project' });
    assert.equal(inside.isError, false);
    assert.ok(inside.data.folder.endsWith('project'));
    await callTool(opts, 'read_session', { session: inside.data.session, wait_seconds: 20 });
  } finally {
    await s.close();
  }
});

test('read_session refuses anything the bridge did not start', async () => {
  const { s, opts } = await setup();
  try {
    for (const id of ['0b0e2f6e-58a1-4c9f-9d3a-1f2e3d4c5b6a', '../../etc', 's_../../../x', '', 's_000000000000']) {
      const r = await callTool(opts, 'read_session', { session: id });
      assert.equal(r.isError, true, id);
      assert.equal(r.data.refused, 'not_ours', id);
    }
    const d = await callTool(opts, 'dispatch_session', { prompt: 'mine' });
    await callTool(opts, 'read_session', { session: d.data.session, wait_seconds: 20 });
    const meta = JSON.parse(readFileSync(join(s.paths.sessionsDir, d.data.session, 'meta.json'), 'utf8'));
    const byClaudeId = await callTool(opts, 'read_session', { session: meta.claude_session_id });
    assert.equal(byClaudeId.data.refused, 'not_ours', 'even its own Claude Code id is not accepted, only the bridge id');
  } finally {
    await s.close();
  }
});

test('a missing Claude Code command is named with the fix', async () => {
  const { s, opts } = await setup({ claude: 'no-such-claude-command-here' });
  try {
    const d = await callTool(opts, 'dispatch_session', { prompt: 'x' });
    assert.equal(d.isError, true);
    assert.match(d.data.error, /Claude Code was not found .*dispatch\.claude/);
    assert.equal((await callTool(opts, 'status')).data.sessions.dispatched, 0);
  } finally {
    await s.close();
  }
});

test('a session that fails reports failed and shows its error output', async () => {
  const { s, opts } = await setup();
  try {
    const d = await callTool(opts, 'dispatch_session', { prompt: 'FAIL' });
    const r = await callTool(opts, 'read_session', { session: d.data.session, wait_seconds: 20 });
    assert.equal(r.data.status, 'failed');
    assert.match(r.data.stderr, /asked to fail/);
  } finally {
    await s.close();
  }
});

test('stopping the bridge ends running sessions', async () => {
  const { s, opts } = await setup();
  const d = await callTool(opts, 'dispatch_session', { prompt: 'SLEEP:60' });
  const meta = () => JSON.parse(readFileSync(join(s.paths.sessionsDir, d.data.session, 'meta.json'), 'utf8'));
  const pid = meta().pid;
  await s.close();
  for (let i = 0; i < 80 && meta().status === 'running'; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(meta().status, 'stopped');
  assert.throws(() => process.kill(pid, 0), 'the child process is gone');
});

test('after a restart, a session recorded as running is closed out', () => {
  const box = sandbox();
  const config = parseConfig({ publicBase: 'https://bridge.example.com', roots: [box.root] });
  const id = 's_abcdef012345';
  mkdirSync(join(box.paths.sessionsDir, id), { recursive: true });
  writeFileSync(
    join(box.paths.sessionsDir, id, 'meta.json'),
    JSON.stringify({ id, claude_session_id: 'x', folder: box.root, prompt: 'p', started: new Date().toISOString(), wall_seconds: 60, pid: 2 ** 22 + 12345, status: 'running' }),
  );
  const sessions = createSessions({ config, paths: box.paths });
  sessions.recover();
  const meta = sessions.list()[0];
  assert.equal(meta.status, 'lost');
  assert.match(meta.note || '', /restarted/);
});

test('parseStream: text, tool counts, the result row, a half written last line, subagent rows left out', () => {
  const rows = [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'first' }, { type: 'tool_use', name: 'Read', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } },
    { type: 'assistant', parent_tool_use_id: 't9', message: { content: [{ type: 'text', text: 'from a subagent' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }, { type: 'tool_use', name: 'Grep', input: {} }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'final answer' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'final answer', num_turns: 3, duration_ms: 1200 },
  ];
  const text = `${rows.map((r) => JSON.stringify(r)).join('\n')}\n{"type":"assis`;
  const parsed = parseStream(text);
  assert.deepEqual(parsed.said, ['first', 'final answer']);
  assert.deepEqual(parsed.tools, { Read: 2, Grep: 1 });
  assert.equal(parsed.ran, 1);
  assert.deepEqual(parsed.results, ['t1']);
  const refusedRow = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'refused' }] } });
  assert.equal(parseStream(refusedRow).ran, 0, 'a read that came back as an error handed over nothing');
  assert.equal(parsed.result?.turns, 3);
  const view = summarize(parsed, 5);
  assert.equal(view.answer, 'final answer');
  assert.deepEqual(view.messages, ['first', 'final answer']);
  assert.equal(summarize(parseStream(''), 1).answer, '');
  assert.equal(summarize({ said: ['x'.repeat(30_000)], tools: {}, ran: 0, results: [], result: null }, 1).answer.length < 21_000, true);
});

test('each read that came back is matched to its own fence check', () => {
  const log = (/** @type {object[]} */ ...rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
  assert.equal(uncheckedReads(['a', 'b'], log({ tool: 'Read', id: 'a', allow: true }, { tool: 'Grep', id: 'b', allow: true })), 0);
  assert.equal(uncheckedReads(['a'], log({ tool: 'Read', id: 'a', allow: false })), 1, 'a refused check covers nothing');
  assert.equal(uncheckedReads(['a'], ''), 1, 'no log, no check');
  // The fence allowed read a, which then failed and handed nothing back. Read z came back and was never checked.
  assert.equal(uncheckedReads(['z'], log({ tool: 'Read', id: 'a', allow: true })), 1, 'an allowed read that failed does not cover another one');
  assert.equal(uncheckedReads(['a', 'a'], log({ tool: 'Read', id: 'a', allow: true })), 0, 'the same result seen twice is one read');
  // A Claude Code that gives the fence no id: one check covers one result.
  assert.equal(uncheckedReads(['a', 'b'], log({ tool: 'Read', id: null, allow: true }, { tool: 'Read', id: null, allow: true })), 0);
  assert.equal(uncheckedReads(['a', 'b'], log({ tool: 'Read', id: null, allow: true })), 1);
  assert.equal(uncheckedReads(['a'], `${JSON.stringify({ tool: 'Read', id: 'a', allow: true })}\n{"tool":"Read","id":"b","al`), 0, 'a half written line is skipped');
});

test('permission rule paths are spelled the way Claude Code reads them', () => {
  assert.equal(rulePath(['', 'home', 'user', 'x'].join('/')), '//home/user/x');
  assert.equal(rulePath('C:\\Users\\user\\AppData\\Roaming\\lcc-mcp'), '//c/Users/user/AppData/Roaming/lcc-mcp');
  const box = sandbox();
  const deny = sessionSettings(box.paths).permissions.deny;
  assert.ok(deny.includes(`Read(${rulePath(box.paths.stateDir)}/**)`));
  assert.ok(deny.includes('Read(~/.ssh/**)'));
});

test('the session arguments carry no user text', () => {
  const args = sessionArgs('id-1', '/tmp/s.json');
  assert.deepEqual(args, ['-p', '--session-id', 'id-1', '--permission-mode', 'plan', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--setting-sources', 'user', '--disable-slash-commands', '--tools', 'Read,Grep,Glob', '--settings', '/tmp/s.json']);
});

test('the Claude Code command resolves per system', () => {
  const viaNode = resolveClaude(FAKE, ['-p']);
  assert.equal(viaNode?.file, process.execPath);
  assert.deepEqual(viaNode?.args, [FAKE, '-p']);
  assert.equal(resolveClaude('no-such-claude-command-here', []), null);
  assert.equal(resolveClaude(join(tmpdir(), 'missing-script.mjs'), []), null);
  // A Windows npm install gives a .cmd shim, which only starts through the command interpreter.
  const dir = tempDir('lcc shim ');
  writeFileSync(join(dir, 'claude.CMD'), '@echo off\n');
  const shim = resolveClaude('claude', ['-p', '--settings', 'C:\\Users\\user\\My Files\\s.json'], 'win32', { PATH: dir, PATHEXT: '.EXE;.CMD' });
  assert.equal(shim?.shell, true);
  assert.equal(shim?.file, `"${join(dir, 'claude.CMD')}" -p --settings "C:\\Users\\user\\My Files\\s.json"`);
  assert.deepEqual(shim?.args, []);
});
