#!/usr/bin/env node
// @ts-check
// A stand-in for the Claude Code command, for tests and CI where no real sign in exists. It reads
// the prompt on stdin and prints the same stream-json row shapes the real one prints. It honours the
// read-only flags the way the real one does: with --tools that lacks Write, a write is refused.
//
// Prompt keywords: SLEEP:<seconds>  WRITE:<file name>  FAIL
import { writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
/** @param {string} flag */
const value = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
/** @param {Record<string, unknown>} row */
const emit = (row) => process.stdout.write(`${JSON.stringify(row)}\n`);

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
emit({ type: 'system', subtype: 'init', session_id, cwd: process.cwd(), tools, permissionMode: mode, argv });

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
emit({ type: 'assistant', session_id, message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
emit({ type: 'result', subtype: 'success', is_error: false, result: answer, num_turns: 1, duration_ms: 5, session_id });
