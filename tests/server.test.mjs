// @ts-check
// The real thing over HTTP: sign in the way Claude does, then speak MCP.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { callTool, listTools, signIn } from '../src/oauth-client.mjs';
import { LOCK_AFTER_FAILS } from '../src/auth.mjs';
import { startServer } from './helpers.mjs';

/** @param {string} file */
function logLines(file) {
  return readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

/**
 * One request with every header as given, the Host header too, which fetch does not let a caller set.
 * @param {number} port
 * @param {{ method?: string, path?: string, headers?: Record<string, string>, body?: string }} [o]
 * @returns {Promise<{ status: number, text: string, json: any }>}
 */
function raw(port, { method = 'GET', path = '/health', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // Not JSON: a page.
        }
        resolve({ status: res.statusCode || 0, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('no token: 401 with a resource_metadata pointer', async () => {
  const s = await startServer();
  try {
    const res = await fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') || '', /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
  } finally {
    await s.close();
  }
});

test('full sign in, then tools/list shows the five tools, and read_file and status answer', async () => {
  const s = await startServer();
  try {
    writeFileSync(join(s.root, 'note.txt'), 'from the shared folder\n');
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const opts = { base: s.base, token: accessToken };
    const { serverInfo, tools } = await listTools(opts);
    assert.equal(serverInfo.name, 'lcc-mcp');
    assert.deepEqual(tools.map((t) => t.name).sort(), ['dispatch_session', 'read_file', 'read_session', 'shell', 'status']);
    const file = await callTool(opts, 'read_file', { path: 'note.txt' });
    assert.equal(file.isError, false);
    assert.equal(file.data.content, 'from the shared folder\n');
    const status = await callTool(opts, 'status');
    assert.equal(status.isError, false);
    assert.equal(status.data.name, 'lcc-mcp');
    assert.equal(status.data.shell.enabled, false);
    assert.equal(status.data.version, '0.0.0-test');
    assert.ok(Number.isInteger(status.data.uptime_seconds) && status.data.uptime_seconds >= 0);
    assert.deepEqual(status.data.sessions, { running: 0, dispatched: 0, max: 3 });
    assert.equal(status.data.system.platform, process.platform);
    assert.ok(status.data.system.cpus > 0);
    assert.ok(status.data.system.memory_total_mb > 0);
    assert.equal(status.data.system.load.length, 3);
    assert.equal('error' in status.data, false);
  } finally {
    await s.close();
  }
});

test('a refusal comes back as a tool error that names the reason', async () => {
  const s = await startServer();
  try {
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const r = await callTool({ base: s.base, token: accessToken }, 'read_file', { path: join(s.paths.stateDir, 'owner.json') });
    assert.equal(r.isError, true);
    assert.equal(r.data.refused, 'fence');
  } finally {
    await s.close();
  }
});

test('there is no key in URL path', async () => {
  const s = await startServer();
  try {
    for (const p of [`/k/${encodeURIComponent(s.ownerKey)}/mcp`, `/${encodeURIComponent(s.ownerKey)}/mcp`, `/mcp?key=${encodeURIComponent(s.ownerKey)}`]) {
      const res = await fetch(`${s.base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.ok(res.status === 404 || res.status === 401, `${p} gave ${res.status}`);
    }
    const res = await fetch(`${s.base}/k/${encodeURIComponent(s.ownerKey)}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 404);
  } finally {
    await s.close();
  }
});

test('a wrong owner key fails sign in, and repeated wrong keys lock out the right one', async () => {
  const s = await startServer();
  try {
    for (let i = 0; i < LOCK_AFTER_FAILS; i++) {
      await assert.rejects(signIn({ base: s.base, ownerKey: 'lcc_wrong' }), /consent form answered (401|429)/);
    }
    await assert.rejects(signIn({ base: s.base, ownerKey: s.ownerKey }), /consent form answered 429/);
  } finally {
    await s.close();
  }
});

test('the audit log gets one line per tool call with time, tool and outcome', async () => {
  const s = await startServer();
  try {
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const opts = { base: s.base, token: accessToken };
    await callTool(opts, 'status');
    await callTool(opts, 'read_file', { path: '.' });
    await callTool(opts, 'read_file', { path: '/definitely/outside' });
    const calls = logLines(s.paths.callsLog).filter((l) => l.tool);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map((c) => [c.tool, c.ok]), [['status', true], ['read_file', true], ['read_file', false]]);
    assert.equal(calls[2].refused, 'fence');
    for (const c of calls) assert.match(c.ts, /^\d{4}-\d\d-\d\dT/);
  } finally {
    await s.close();
  }
});

test('the off switch refuses everything except /health, and on brings it back', async () => {
  const s = await startServer();
  try {
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const opts = { base: s.base, token: accessToken };
    s.store.setOff(true);
    await assert.rejects(callTool(opts, 'status'), /answered 503/);
    const meta = await fetch(`${s.base}/.well-known/oauth-authorization-server`);
    assert.equal(meta.status, 503);
    const health = await fetch(`${s.base}/health`);
    assert.equal(health.status, 200);
    assert.equal((/** @type {any} */ (await health.json())).off, true);
    s.store.setOff(false);
    assert.equal((await callTool(opts, 'status')).isError, false);
  } finally {
    await s.close();
  }
});

test('a public address with a path prefix works with and without the prefix stripped', async () => {
  const box = (await import('./helpers.mjs')).sandbox();
  const s = await startServer({ box });
  await s.close();
  const { createApp, listen } = await import('../src/server.mjs');
  const { parseConfig } = await import('../src/config.mjs');
  const config = parseConfig({ publicBase: `http://127.0.0.1:${s.port}/lcc`, port: s.port, roots: [box.root] });
  const app = createApp({ store: box.store, config, version: 't' });
  await listen(app.server, s.port);
  try {
    const { accessToken } = await signIn({ base: `http://127.0.0.1:${s.port}/lcc`, ownerKey: s.ownerKey });
    assert.equal((await callTool({ base: `http://127.0.0.1:${s.port}/lcc`, token: accessToken }, 'status')).isError, false);
    assert.equal((await callTool({ base: `http://127.0.0.1:${s.port}`, token: accessToken }, 'status')).isError, false);
  } finally {
    await new Promise((r) => app.server.close(() => r(undefined)));
  }
});

test('GET /mcp is refused, unknown paths are 404, an oversized body is not accepted', async () => {
  const s = await startServer();
  try {
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    const get = await fetch(`${s.base}/mcp`, { headers: { authorization: `Bearer ${accessToken}` } });
    assert.equal(get.status, 405);
    assert.equal((await fetch(`${s.base}/nope`)).status, 404);
    // The answer has to arrive: a server that just hangs up leaves some callers waiting for ever.
    const post = (/** @type {string} */ path, /** @type {Record<string, string>} */ headers = {}) =>
      fetch(`${s.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: 'x'.repeat(2_100_000), signal: AbortSignal.timeout(15_000) });
    const big = await post('/register');
    assert.equal(big.status, 413);
    assert.equal((await big.json()).error, 'body_too_large');
    assert.equal((await post('/mcp', { authorization: `Bearer ${accessToken}` })).status, 413);
    assert.equal((await fetch(`${s.base}/health`)).status, 200, 'the server still answers after refusing');
    assert.equal(logLines(s.paths.callsLog).filter((l) => l.refused === 'body_too_large').length, 2, 'both refusals are in the audit log');
  } finally {
    await s.close();
  }
});

test('the audit log takes the address the tunnel wrote, never the one the caller claims', async () => {
  const s = await startServer();
  try {
    await fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7, 203.0.113.9' }, body: '{}' });
    await fetch(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '<script>"\\n' }, body: '{}' });
    const lines = logLines(s.paths.callsLog).filter((l) => l.refused === 'no_bearer');
    assert.equal(lines[0].ip, '203.0.113.9');
    assert.equal(/[<>"\\]/.test(lines[1].ip), false);
  } finally {
    await s.close();
  }
});

test('the server answers only to the name it is published as and to loopback names', async () => {
  const s = await startServer();
  try {
    // A page on another domain that points its own name at 127.0.0.1 arrives with that name.
    const other = await raw(s.port, { headers: { host: `evil.example:${s.port}` } });
    assert.equal(other.status, 421);
    assert.equal(other.json.error, 'wrong_host');
    assert.equal((await raw(s.port, { method: 'POST', path: '/register', headers: { host: 'evil.example', 'content-type': 'application/json' }, body: '{}' })).status, 421);
    assert.equal((await raw(s.port, { headers: { host: `localhost:${s.port}` } })).status, 200);
    assert.equal((await raw(s.port, { headers: { host: `127.0.0.1:${s.port}` } })).status, 200);
    assert.equal(logLines(s.paths.callsLog).filter((l) => l.refused === 'wrong_host').length, 2);
  } finally {
    await s.close();
  }
});

test('the forwarded address is believed only on a request for the published name', async () => {
  const s = await startServer({ config: { publicBase: 'https://bridge.example.com' } });
  try {
    const headers = { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7, 203.0.113.9' };
    await raw(s.port, { method: 'POST', path: '/mcp', headers: { ...headers, host: 'bridge.example.com' }, body: '{}' });
    // A relay that puts a loopback name in Host must not make an internet caller look local.
    const relayed = await raw(s.port, { method: 'POST', path: '/mcp', headers: { ...headers, host: `127.0.0.1:${s.port}` }, body: '{}' });
    assert.equal(relayed.status, 421);
    assert.match(relayed.json.error_description, /pass the original Host header/);
    assert.equal((await raw(s.port, { method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json', forwarded: 'for=203.0.113.9', host: 'localhost' }, body: '{}' })).status, 421);
    assert.equal((await raw(s.port, { method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json', host: `127.0.0.1:${s.port}` }, body: '{}' })).status, 401, 'a local caller with no forwarding header is served');
    const lines = logLines(s.paths.callsLog);
    const unsigned = lines.filter((l) => l.refused === 'no_bearer');
    assert.equal(unsigned[0].ip, '203.0.113.9', 'through the tunnel: the entry the tunnel wrote');
    assert.match(unsigned[1].ip, /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/);
    const refused = lines.filter((l) => l.refused === 'wrong_host');
    assert.equal(refused.length, 2);
    for (const l of refused) assert.match(l.ip, /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/, 'and the header it carried is not believed');
  } finally {
    await s.close();
  }
});

test('a wrong key posted from another site is refused and does not count toward the lock', async () => {
  const s = await startServer();
  try {
    const reg = await (await fetch(`${s.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) })).json();
    const form = new URLSearchParams({
      response_type: 'code',
      client_id: reg.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
      owner_key: 'lcc_wrong',
    }).toString();
    const headers = { host: `127.0.0.1:${s.port}`, 'content-type': 'application/x-www-form-urlencoded' };
    for (let i = 0; i < LOCK_AFTER_FAILS + 2; i++) {
      const r = await raw(s.port, { method: 'POST', path: '/authorize', headers: { ...headers, 'sec-fetch-site': 'cross-site' }, body: form });
      assert.equal(r.status, 403);
      assert.match(r.text, /That came from another site/);
    }
    assert.equal((await raw(s.port, { method: 'POST', path: '/authorize', headers: { ...headers, 'sec-fetch-site': 'same-origin' }, body: form })).status, 401, "the server's own page still counts a wrong key");
    const { accessToken } = await signIn({ base: s.base, ownerKey: s.ownerKey });
    assert.ok(accessToken, 'and the owner is not locked out');
  } finally {
    await s.close();
  }
});

test('before sign in a body may only be small', async () => {
  const s = await startServer();
  try {
    for (const path of ['/register', '/token', '/authorize']) {
      const r = await raw(s.port, { method: 'POST', path, headers: { host: `127.0.0.1:${s.port}`, 'content-type': 'application/json' }, body: JSON.stringify({ pad: 'x'.repeat(20_000) }) });
      assert.equal(r.status, 413, path);
      assert.match(r.json.error_description, /at most 16000 bytes/);
    }
  } finally {
    await s.close();
  }
});
