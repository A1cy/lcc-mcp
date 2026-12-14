#!/usr/bin/env node
// @ts-check
// A stand-in for the Claude Code command, for tests and CI where no real sign in exists. It reads
// the prompt on stdin and prints the same stream-json row shapes the real one prints. It honours the
// read-only flags the way the real one does: with --tools that lacks Write, a write is refused.
//
// It also runs the PreToolUse hooks of its --settings file before a read (through the system shell,
// or with no shell when the hook gives args), with the tool call on stdin. Exit code 2 is a refusal,
// and so is any other failure of a hook marked onFailure "block", the way the real one does it.
// Like the real one it also obeys "disableAllHooks" in .claude/settings.json of the folder it starts
// in, unless --setting-sources leaves "project" out or the --settings file says otherwise.
// FAKE_CLAUDE_NO_HOOKS=1 stands for a computer whose policy stops hooks whatever the settings say.
//
// Prompt keywords: SLEEP:<seconds>  WRITE:<file name>  READ:<path>  FAIL
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
/** @param {string} flag */
const value = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
/** @param {Record<string, unknown>} row */
const emit = (row) => process.stdout.write(`${JSON.stringify(row)}\n`);

if (argv.includes('--version')) {
  console.log(`${process.env.FAKE_CLAUDE_VERSION || '2.1.346'} (Claude Code)`);
  process.exit(0);
}

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
prompt = prompt.trim();

if (!argv.includes('-p') || value('--output-format') !== 'stream-json' || !argv.includes('--verbose')) {
  process.stderr.write('fake-claude: expected -p --output-format stream-json --verbose\n');
  process.exit(1);
}
const session_id = value('--session-id') || '';
const tools = (value('--tools') || 'Read,Grep,Glob,Edit,Write,Bash').split(',');
const mode = value('--permission-mode') || 'default';
emit({ type: 'system', subtype: 'init', session_id, cwd: process.cwd(), tools, permissionMode: mode, argv, loads: { claudeMd: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS !== '1', memory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1' } });

if (/\bFAIL\b/.test(prompt)) {
  process.stderr.write('fake-claude: asked to fail\n');
  process.exit(1);
}
const sleep = /SLEEP:(\d+(?:\.\d+)?)/.exec(prompt);
if (sleep) await new Promise((r) => setTimeout(r, Number(sleep[1]) * 1000));

let answer = `echo: ${prompt}`;
const write = /WRITE:([\w.-]+)/.exec(prompt);
if (write) {
  emit({ type: 'assistant', session_id, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: write[1] } }] } });
  if (tools.includes('Write') && mode !== 'plan') {
    writeFileSync(write[1], 'written by the stand-in\n');
    answer = `wrote ${write[1]}`;
  } else {
    answer = `could not write ${write[1]}: no write tool in this session`;
  }
}
const read = /READ:(\S+)/.exec(prompt);
if (read) {
  const input = { file_path: read[1] };
  emit({ type: 'assistant', session_id, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Read', input }] } });
  /** @type {{ disableAllHooks?: boolean, hooks?: { PreToolUse?: { matcher?: string, hooks: { command: string, args?: string[], onFailure?: string }[] }[] } }} */
  const settings = value('--settings') ? JSON.parse(readFileSync(String(value('--settings')), 'utf8')) : {};
  /** @type {{ disableAllHooks?: boolean }} */
  let project = {};
  if ((value('--setting-sources') ?? 'user,project,local').split(',').includes('project')) {
    try {
      project = JSON.parse(readFileSync(join(process.cwd(), '.claude', 'settings.json'), 'utf8'));
    } catch {
      // No project settings.
    }
  }
  const hooksOff = process.env.FAKE_CLAUDE_NO_HOOKS === '1' || (settings.disableAllHooks ?? project.disableAllHooks ?? false);
  let refusal = '';
  for (const group of hooksOff ? [] : settings.hooks?.PreToolUse || []) {
    if (group.matcher && !new RegExp(`^(${group.matcher})$`).test('Read')) continue;
    for (const hook of group.hooks) {
      const opts = { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 't2', tool_input: input, cwd: process.cwd(), session_id }), encoding: /** @type {const} */ ('utf8'), windowsHide: true };
      const r = hook.args ? spawnSync(hook.command, hook.args, opts) : spawnSync(hook.command, { ...opts, shell: true });
      if (r.status === 2) refusal = (r.stderr || '').trim();
      else if (r.status !== 0 && hook.onFailure === 'block') refusal = `the hook failed (${r.status ?? r.error?.message})`;
    }
  }
  let failed = Boolean(refusal);
  if (refusal) answer = `read refused: ${refusal}`;
  else {
    try {
      answer = `read ok: ${readFileSync(read[1], 'utf8').trim()}`;
    } catch (e) {
      failed = true;
      answer = `read failed: ${e instanceof Error ? e.message : e}`;
    }
  }
  emit({ type: 'user', session_id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', is_error: failed, content: answer }] } });
}
emit({ type: 'assistant', session_id, message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
emit({ type: 'result', subtype: 'success', is_error: false, result: answer, num_turns: 1, duration_ms: 5, session_id });
