// @ts-check
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appPaths } from '../src/paths.mjs';
import { tempDir } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../bin/lcc-mcp.mjs', import.meta.url));

/**
 * Start `lcc-mcp stdio` and talk to it the way a local client does: one JSON message a line.
 * @param {string} home   the app folder for this run
 */
function client(home) {
  const child = spawn(process.execPath, [CLI, 'stdio'], { env: { ...process.env, LCC_MCP_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buffer = '';
  let stderr = '';
  /** @type {Map<number, (message: any) => void>} */
  const waiting = new Map();
  /** @type {string[]} */
  const notJson = [];
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message);
      } catch {
        notJson.push(line);
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  let nextId = 1;
  return {
    notJson,
    /** @param {string} method @param {object} [params] @returns {Promise<any>} */
    ask(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no answer to ${method}. stderr: ${stderr}`)), 15_000);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    /** @param {string} method */
    tell(method) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
    },
    /** Close stdin and wait for the process to end. @returns {Promise<number | null>} */
    end() {
      return new Promise((resolve) => {
        child.on('exit', (code) => resolve(code));
        child.stdin.end();
      });
    },
  };
}

/** @param {ReturnType<typeof client>} c */
async function hello(c) {
  const init = await c.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-test', version: '0' } });
  c.tell('notifications/initialized');
  return init;
}

/** @param {any} answer */
const payload = (answer) => JSON.parse(answer.result.content[0].text);

test('with no config at all, stdio lists the five tools and shares nothing', async () => {
  const home = tempDir('lcc-stdio-');
  const c = client(join(home, 'app'));
  const init = await hello(c);
  assert.equal(init.result.serverInfo.name, 'lcc-mcp');
  const list = await c.ask('tools/list');
  assert.deepEqual(list.result.tools.map((/** @type {{ name: string }} */ t) => t.name).sort(), ['dispatch_session', 'read_file', 'read_session', 'shell', 'status']);
  const status = await c.ask('tools/call', { name: 'status', arguments: {} });
  assert.equal(payload(status).ok, true);
  assert.deepEqual(payload(status).shared_folders, []);
  const read = await c.ask('tools/call', { name: 'read_file', arguments: { path: join(home, 'anything.txt') } });
  assert.equal(read.result.isError, true);
  assert.equal(payload(read).refused, 'fence');
  const shell = await c.ask('tools/call', { name: 'shell', arguments: { command: 'echo hi' } });
  assert.equal(payload(shell).refused, 'shell_off');
  assert.deepEqual(c.notJson, [], 'nothing but protocol messages on stdout');
  assert.equal(await c.end(), 0);
});

test('with a config, stdio keeps the fence, the off switch and the audit log', async () => {
  const home = tempDir('lcc-stdio-');
  const app = join(home, 'app');
  const shared = join(home, 'shared');
  mkdirSync(shared, { recursive: true });
  mkdirSync(app, { recursive: true });
  writeFileSync(join(shared, 'note.txt'), 'over stdio\n');
  writeFileSync(join(home, 'outside.txt'), 'not shared\n');
  writeFileSync(join(app, 'config.json'), JSON.stringify({ publicBase: 'https://bridge.example.com', roots: [shared] }));
  const c = client(app);
  await hello(c);
  const inside = await c.ask('tools/call', { name: 'read_file', arguments: { path: 'note.txt' } });
  assert.equal(payload(inside).content, 'over stdio\n');
  const outside = await c.ask('tools/call', { name: 'read_file', arguments: { path: join(home, 'outside.txt') } });
  assert.equal(payload(outside).refused, 'fence');
  // The owner switches it off from another terminal while this client is connected.
  const paths = appPaths({ LCC_MCP_HOME: app });
  writeFileSync(paths.offFile, '');
  const off = await c.ask('tools/call', { name: 'read_file', arguments: { path: 'note.txt' } });
  assert.equal(off.result.isError, true);
  assert.equal(payload(off).refused, 'off_switch');
  assert.equal(await c.end(), 0);
  const log = readFileSync(paths.callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.tool);
  assert.deepEqual(log.map((l) => [l.ip, l.ok, l.refused || '']), [['stdio', true, ''], ['stdio', false, 'fence'], ['stdio', false, 'off_switch']]);
});
