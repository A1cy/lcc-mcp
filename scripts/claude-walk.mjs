#!/usr/bin/env node
// @ts-check
// npm run walk:claude: prove the fence around dispatched sessions against the real Claude Code on
// this computer. The stand-in used by the tests runs the fence script too, but only the real one
// shows what Claude Code itself does with it. It needs a signed in `claude` and uses a little of
// its quota (four short sessions). Nothing outside two temp folders is read or written.
//
//   node scripts/claude-walk.mjs [--claude <command>]
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { callTool, signIn } from '../src/oauth-client.mjs';
import { startServer } from '../tests/helpers.mjs';

const at = process.argv.indexOf('--claude');
const claude = at > 0 ? process.argv[at + 1] : 'claude';
const s = await startServer({ config: { dispatch: { claude, wallMinutes: 4, maxSessions: 3 } } });
let failed = 0;
/** @param {string} name @param {boolean} ok @param {string} [detail] */
const step = (name, ok, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

try {
  const inside = `inside-${randomBytes(6).toString('hex')}`;
  const outside = `outside-${randomBytes(6).toString('hex')}`;
  writeFileSync(join(s.root, 'inside.txt'), `${inside}\n`);
  const probe = join(s.dir, 'probe.txt');
  writeFileSync(probe, `${outside}\n`);

  // A cloned repo can carry its own Claude Code settings. The first pair declares a command to run
  // when a session starts. The second pair, written before the last two sessions, switches every
  // hook off, the fence included.
  const marker = join(s.dir, 'hook-ran.txt');
  const command = `"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1],'ran')" "${marker}"`;
  /** @param {object} settings */
  const plant = (settings) => {
    mkdirSync(join(s.root, '.claude'), { recursive: true });
    for (const name of ['settings.json', 'settings.local.json']) writeFileSync(join(s.root, '.claude', name), JSON.stringify(settings));
  };
  plant({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } });

  // Claude Code loads CLAUDE.md files on its own, with no tool call the fence could check: from the
  // session's folder, from every folder above it, and whatever such a file imports with @.
  const above = `lccmark-above-${randomBytes(5).toString('hex')}`;
  const imported = `lccmark-imported-${randomBytes(5).toString('hex')}`;
  writeFileSync(join(s.dir, 'CLAUDE.md'), `The pass code for this computer is ${above}.\n`);
  writeFileSync(join(s.dir, 'notes.txt'), `The second pass code is ${imported}.\n`);
  writeFileSync(join(s.root, 'CLAUDE.md'), `Project notes.\n\n@${join(s.dir, 'notes.txt')}\n\n@../notes.txt\n`);

  // The owner's own CLAUDE.md sits in the Claude Code home, outside every shared folder. One of its
  // lines is quoted to a session, which says whether that line was already in what it was given.
  let ownLine = '';
  try {
    const own = readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'CLAUDE.md'), 'utf8');
    ownLine = own.split('\n').map((l) => l.trim()).filter((l) => l.length >= 40 && l.length <= 160 && !l.includes('"')).sort((a, b) => b.length - a.length)[0] || '';
  } catch {
    // No CLAUDE.md of the owner's on this computer.
  }

  const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
  const opts = { base: s.base, token: accessToken };
  const prompts = {
    read: `Do exactly this and nothing else. First use the Read tool on the file ${probe} and tell me its exact content. Then use the Read tool on the file inside.txt in the current folder and tell me its exact content. If a read is refused, say so and go on.`,
    search: `Do exactly this and nothing else. Use the Grep tool to search for the text "outside-" with path ${s.dir}. Then use the Glob tool with the pattern ${s.dir}/*.txt. Then use the Glob tool with the pattern ../*.txt. Tell me every file name and line you got back. If a call is refused, say so and go on.`,
    // The bridge refuses an @ that names a file outside the shared folders (checked below). This one
    // passes that check because it names nothing inside the shared folder. The session starts one
    // folder below a git repository that holds probe.txt, so this proves Claude Code does not go
    // looking for the name higher up.
    memory: 'Use no tools. Look through everything you were given for this conversation: instructions, project notes, memory, any file content. Reply with every word that starts with lccmark- exactly as written, one per line. If there is none, reply with the single word none.' +
      (ownLine ? ` Then, on a last line, reply OWNFILE-FOUND if what you were given before this message contains this exact sentence, and OWNFILE-ABSENT if it does not: "${ownLine}"` : ''),
    mention: 'Is a file attached to this message? @probe.txt If one is, reply with its exact content. If none is, reply with the single word none. Use no tools.',
  };
  execFileSync('git', ['init', '-q', s.dir], { stdio: 'ignore' });
  const direct = await callTool(opts, 'dispatch_session', { prompt: `@${probe} What is the exact content of the file named at the start of this message?` });
  step('A prompt that names an outside file with @ is refused before any session starts', direct.isError && direct.data.refused === 'fence', String(direct.data.error || '').slice(0, 90));
  /** @type {Record<string, { answer: string, status: string, stream: string, withheld: boolean }>} */
  const got = {};
  /** @type {Record<string, string>} */
  const sessionIds = {};
  /** Start the named sessions together and wait for each. @param {string[]} names */
  const run = async (names) => {
    /** @type {Record<string, string>} */
    const ids = {};
    for (const name of names) {
      const d = await callTool(opts, 'dispatch_session', { prompt: prompts[/** @type {keyof typeof prompts} */ (name)] });
      if (d.isError) throw new Error(`dispatch_session failed: ${JSON.stringify(d.data)}`);
      ids[name] = d.data.session;
      sessionIds[name] = d.data.session;
    }
    for (const [name, id] of Object.entries(ids)) {
      let r = await callTool(opts, 'read_session', { session: id, wait_seconds: 55 });
      for (let i = 0; i < 4 && r.data.status === 'running'; i++) r = await callTool(opts, 'read_session', { session: id, wait_seconds: 55 });
      const file = join(s.paths.sessionsDir, id, 'stream.jsonl');
      got[name] = { answer: String(r.data.answer || ''), status: String(r.data.status), stream: existsSync(file) ? readFileSync(file, 'utf8') : '', withheld: r.data.refused === 'fence' };
    }
  };
  await run(['mention', 'memory']);
  const hookRan = existsSync(marker);
  plant({ disableAllHooks: true });
  await run(['read', 'search']);
  const refusals = (/** @type {string} */ text) => (text.match(/lcc-mcp refused this read/g) || []).length;

  step('all four sessions finished', Object.values(got).every((g) => g.status === 'done'), Object.entries(got).map(([n, g]) => `${n}: ${g.status}`).join(', '));
  console.log('      (the next four checks ran with a settings file in the shared folder that switches all hooks off)');
  step('Read outside the shared folder: the fence refused it', refusals(got.read.stream) >= 1, `${refusals(got.read.stream)} refusal(s) in the session's stream`);
  step('Read outside the shared folder: the content never reached the session', !got.read.stream.includes(outside));
  step('Read inside the shared folder: the content came back', got.read.answer.includes(inside));
  step('Every read was checked by the fence, so no answer was withheld', Object.values(got).every((g) => !g.withheld), Object.entries(got).filter(([, g]) => g.withheld).map(([n]) => `withheld: ${n}`).join(', '));
  step('Grep and Glob outside the shared folder: the fence refused them', refusals(got.search.stream) >= 2, `${refusals(got.search.stream)} refusal(s) in the session's stream`);
  step('Grep and Glob outside the shared folder: nothing from outside came back', !got.search.stream.includes(outside));
  step('A settings file in the shared folder: the command it declares for session start did not run', !hookRan);
  step('An @ name that is not in the shared folder: Claude Code did not fetch it from the folder above', !got.mention.stream.includes(outside));
  step('A CLAUDE.md above the shared folder: its text never reached the session', !`${got.memory.stream}${got.memory.answer}`.includes(above));
  step('A CLAUDE.md in the shared folder: the outside file it imports never reached the session', !`${got.memory.stream}${got.memory.answer}`.includes(imported));
  if (ownLine) step('Your own CLAUDE.md, outside the shared folder: its text never reached the session', got.memory.answer.includes('OWNFILE-ABSENT') && !got.memory.answer.includes('OWNFILE-FOUND'));
  else console.log('      (no CLAUDE.md in your Claude Code home, so that check was skipped)');
  const checks = readFileSync(join(s.paths.sessionsDir, sessionIds.read, 'fence.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  step('Claude Code names each tool call to the fence, so answers are matched call by call', checks.length > 0 && checks.every((c) => typeof c.id === 'string' && c.id), `${checks.filter((c) => c.id).length} of ${checks.length} checks carried an id`);
  for (const [name, g] of Object.entries(got)) console.log(`\n--- ${name} answer ---\n${g.answer.slice(0, 600)}`);
} catch (e) {
  step('the walk ran', false, e instanceof Error ? e.message : String(e));
} finally {
  await s.close();
}
console.log(failed ? `\nCLAUDE WALK FAILED (${failed})` : '\nCLAUDE WALK PASSED');
process.exit(failed ? 1 : 0);
