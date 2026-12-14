// @ts-check
// The small commands, run the way an owner runs them: through the command line.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getJson } from '../src/install/system.mjs';
import { callTool, signIn } from '../src/oauth-client.mjs';
import { install } from './install-helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/lcc-mcp.mjs', import.meta.url));
/** @param {NodeJS.ProcessEnv} env @param {...string} args */
function cli(env, ...args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, input: '' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('off, on, rotate, restart and uninstall from the command line', async () => {
  const i = await install(['--tunnel', 'none']);
  try {
    const base = String(i.base);
    const { accessToken } = await signIn({ base, ownerKey: String(i.ownerKey) });
    const session = { base, token: accessToken };

    assert.match(cli(i.env, 'off').out, /lcc-mcp on/);
    await assert.rejects(callTool(session, 'status'), /503/);
    assert.equal(cli(i.env, 'on').code, 0);
    assert.equal((await callTool(session, 'status')).data.ok, true);

    const rotate = cli(i.env, 'rotate');
    const key = /lcc_[\w-]{20,}/.exec(rotate.out)?.[0];
    assert.ok(key && key !== i.ownerKey);
    assert.equal((rotate.out.match(/lcc_[\w-]{20,}/g) || []).length, 1, 'the new key is printed once');
    await assert.rejects(callTool(session, 'status'), /401/);
    await assert.rejects(signIn({ base, ownerKey: String(i.ownerKey) }));
    assert.ok((await signIn({ base, ownerKey: String(key) })).accessToken);

    const restart = cli(i.env, 'restart');
    assert.equal(restart.code, 0, restart.out);
    assert.match(restart.out, /^Restarted \(the background process\)\.$/m);

    // Uninstall asks first, and an empty answer removes nothing.
    const asked = cli(i.env, 'uninstall');
    assert.equal(asked.code, 1);
    assert.match(asked.out, /Nothing was removed/);
    assert.equal(existsSync(i.paths.configFile), true);

    // A file lcc-mcp did not write is left where it is.
    const mine = join(i.paths.stateDir, 'my-notes.txt');
    writeFileSync(mine, 'keep me');
    const un = cli(i.env, 'uninstall', '--yes');
    assert.equal(un.code, 0, un.out);
    assert.match(un.out, /These folders hold other files and were left/);
    assert.equal(existsSync(mine), true);
    assert.equal(existsSync(i.paths.configFile), false);
    assert.equal(existsSync(join(i.paths.stateDir, 'owner.json')), false);
    assert.equal(existsSync(i.paths.logDir), false);
    assert.match(un.out, /Port \d+: free\./);
    assert.equal(await getJson(`${base}/health`, fetch, 500), null);

    const doctor = cli(i.env, 'doctor');
    assert.equal(doctor.code, 1);
    assert.match(doctor.out, /Fix: lcc-mcp init/);
  } finally {
    await i.cleanup();
  }
});

test('restart with nothing registered says what to do', async () => {
  const i = await install(['--no-defaults', '--yes', '--tunnel', 'none', '--service', 'none', '--root', process.cwd()]);
  try {
    const r = cli(i.env, 'restart');
    assert.equal(r.code, 1);
    assert.match(r.out, /No service is registered/);
  } finally {
    await i.cleanup();
  }
});
