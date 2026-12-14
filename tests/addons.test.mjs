// @ts-check
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadAddons } from '../src/addons.mjs';
import { callTool, listTools, signIn } from '../src/oauth-client.mjs';
import { BUILT_IN } from '../src/tools/index.mjs';
import { startServer } from './helpers.mjs';

const HELLO = fileURLToPath(new URL('../examples/addon-hello', import.meta.url));
const WIN = process.platform === 'win32';
const shellOn = { shell: { enabled: true, program: WIN ? 'powershell' : 'bash', timeoutSeconds: 20 } };

/** @param {string} source */
function addonFolder(source) {
  const dir = mkdtempSync(join(tmpdir(), 'lcc-addon-'));
  writeFileSync(join(dir, 'index.mjs'), source);
  return dir;
}

test('the sample add-on loads one tool and one rule', async () => {
  const a = await loadAddons([HELLO], BUILT_IN);
  assert.deepEqual(a.tools.map((t) => t.name), ['memory_free']);
  assert.deepEqual(a.rules.map((r) => r.name), ['no-publish']);
  assert.deepEqual(a.loaded.map((l) => [l.tools, l.rules]), [[['memory_free'], ['no-publish']]]);
});

test('with the add-on named in the config, its tool is listed and its rule is enforced', async () => {
  const addons = await loadAddons([HELLO], BUILT_IN);
  const s = await startServer({ config: { ...shellOn, addons: [HELLO] }, addons });
  try {
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const opts = { base: s.base, token: accessToken };
    const names = (await listTools(opts)).tools.map((t) => t.name);
    assert.ok(names.includes('memory_free'));
    const r = await callTool(opts, 'memory_free', { unit: 'gb' });
    assert.equal(r.isError, false);
    assert.equal(r.data.unit, 'gb');
    assert.ok(r.data.total > 0);
    const bad = await callTool(opts, 'memory_free', { unit: 'parsecs' }).then((x) => x.isError, () => true);
    assert.equal(bad, true, 'the input schema is enforced');
    const refused = await callTool(opts, 'shell', { command: 'npm publish' });
    assert.equal(refused.data.refused, 'rule:no-publish');
    assert.deepEqual((await callTool(opts, 'status')).data.addon_tools, ['memory_free']);
    const log = readFileSync(s.paths.callsLog, 'utf8');
    assert.match(log, /"tool":"memory_free"/);
  } finally {
    await s.close();
  }
});

test('with the add-on removed from the config, the tool and the rule are gone', async () => {
  const addons = await loadAddons([], BUILT_IN);
  const s = await startServer({ config: shellOn, addons });
  try {
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const opts = { base: s.base, token: accessToken };
    assert.equal((await listTools(opts)).tools.some((t) => t.name === 'memory_free'), false);
    const r = await callTool(opts, 'shell', { command: 'echo npm publish' });
    assert.equal(r.isError, false, 'no rule refuses it now');
  } finally {
    await s.close();
  }
});

test('following docs/extending.md gives the same result', async () => {
  const doc = readFileSync(new URL('../docs/extending.md', import.meta.url), 'utf8');
  const block = /```js\n([\s\S]*?)```/.exec(doc);
  assert.ok(block, 'the guide has a code block');
  const a = await loadAddons([addonFolder(block[1])], BUILT_IN);
  assert.deepEqual(a.tools.map((t) => t.name), ['memory_free']);
  assert.deepEqual(a.rules.map((r) => r.name), ['no-publish']);
  const out = /** @type {any} */ (await a.tools[0].handler({}, { ip: 't' }));
  assert.equal(out.ok, true);
});

test('a broken add-on stops the load and says which one and why', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'lcc-addon-'));
  await assert.rejects(loadAddons([empty]), /no index\.mjs/);
  await assert.rejects(loadAddons([addonFolder('export default () => ({ tools: [{ name: "shell", handler() {} }] });')], BUILT_IN), /"shell" is already taken/);
  await assert.rejects(loadAddons([addonFolder('export default () => ({ tools: [{ name: "Bad Name", handler() {} }] });')]), /lower case/);
  await assert.rejects(loadAddons([addonFolder('export default () => ({ tools: [{ name: "no_handler" }] });')]), /no handler/);
  await assert.rejects(loadAddons([addonFolder('export default () => ({ rules: [{ name: "r", match: "(" }] });')]), /does not compile/);
  await assert.rejects(loadAddons([addonFolder('export default 5;')]), /must be a function/);
  await assert.rejects(loadAddons([addonFolder('this is not javascript')]), /did not load/);
});

test('two add-ons cannot claim the same tool name', async () => {
  const one = addonFolder('export default () => ({ tools: [{ name: "twin", handler: () => ({ ok: true }) }] });');
  mkdirSync(join(one, 'copy'));
  writeFileSync(join(one, 'copy', 'index.mjs'), 'export default () => ({ tools: [{ name: "twin", handler: () => ({ ok: true }) }] });');
  await assert.rejects(loadAddons([one, join(one, 'copy')]), /already taken/);
});
