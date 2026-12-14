// @ts-check
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLIENT_GRACE_SECONDS, LOCK_AFTER_FAILS, LOCK_MAX_ADDRESSES, LOCK_SECONDS, REGISTER_PER_ADDRESS, REGISTER_WINDOW_SECONDS, createAuth, redirectAllowed } from '../src/auth.mjs';
import { sandbox } from './helpers.mjs';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

function setup() {
  const box = sandbox();
  const key = box.store.newOwnerKey();
  let clock = 1_800_000_000;
  const auth = createAuth({ store: box.store, publicBase: 'https://bridge.example.com/', now: () => clock });
  return { ...box, key, auth, tick: (/** @type {number} */ s) => (clock += s) };
}

/** @param {ReturnType<typeof setup>['auth']} auth */
function flow(auth) {
  const reg = /** @type {any} */ (auth.register({ redirect_uris: [CALLBACK], client_name: 't' }).json);
  const verifier = randomBytes(32).toString('base64url');
  const params = {
    client_id: String(reg.client_id),
    redirect_uri: CALLBACK,
    state: 's',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  };
  return { reg, verifier, params };
}

/** @param {{ redirect: string } | { error: string }} r */
function codeOf(r) {
  assert.ok('redirect' in r, 'expected a redirect');
  return new URL(r.redirect).searchParams.get('code') || '';
}

test('redirect allowlist: the Claude callback and loopback only', () => {
  assert.equal(redirectAllowed(CALLBACK), true);
  assert.equal(redirectAllowed('https://claude.com/api/mcp/auth_callback'), true);
  assert.equal(redirectAllowed('http://localhost:53211/callback'), true);
  assert.equal(redirectAllowed('http://127.0.0.1:1/callback'), true);
  assert.equal(redirectAllowed('https://evil.example/api/mcp/auth_callback'), false);
  assert.equal(redirectAllowed('http://claude.ai/api/mcp/auth_callback'), false);
  assert.equal(redirectAllowed('https://claude.ai.evil.example/api/mcp/auth_callback'), false);
  assert.equal(redirectAllowed('not a url'), false);
});

test('metadata is built from the public address, trailing slash removed', () => {
  const { auth } = setup();
  assert.equal(auth.protectedResourceMetadata().resource, 'https://bridge.example.com/mcp');
  assert.equal(auth.authServerMetadata().token_endpoint, 'https://bridge.example.com/token');
  assert.deepEqual(auth.authServerMetadata().code_challenge_methods_supported, ['S256']);
});

test('register rejects foreign redirect uris', () => {
  const { auth } = setup();
  assert.equal(auth.register({ redirect_uris: ['https://evil.example/cb'] }).status, 400);
  assert.equal(auth.register({ redirect_uris: [] }).status, 400);
  assert.equal(auth.register({}).status, 400);
});

test('the client list is capped, and a full list drops old unused clients, never a fresh one', () => {
  const { auth, store, tick } = setup();
  const first = /** @type {any} */ (auth.register({ redirect_uris: [CALLBACK] }).json).client_id;
  for (let i = 0; i < 99; i++) assert.equal(auth.register({ redirect_uris: [CALLBACK] }).status, 201);
  // Full, and every client is younger than an hour: the owner's fresh one is not pushed out.
  const full = auth.register({ redirect_uris: [CALLBACK] });
  assert.equal(full.status, 429);
  assert.equal(/** @type {any} */ (full.json).error, 'too_many_clients');
  assert.ok(first in store.readJson('clients.json', {}));
  tick(CLIENT_GRACE_SECONDS + 1);
  for (let i = 0; i < 30; i++) assert.equal(auth.register({ redirect_uris: [CALLBACK] }).status, 201);
  const ids = Object.keys(store.readJson('clients.json', {}));
  assert.equal(ids.length, 100);
  assert.equal(ids.includes(first), false, 'the oldest unused client went first');
});

test('one address can register only a few clients at a time', () => {
  const { auth, tick } = setup();
  for (let i = 0; i < REGISTER_PER_ADDRESS; i++) assert.equal(auth.register({ redirect_uris: [CALLBACK] }, '203.0.113.5').status, 201);
  const more = auth.register({ redirect_uris: [CALLBACK] }, '203.0.113.5');
  assert.equal(more.status, 429);
  assert.equal(/** @type {any} */ (more.json).error, 'slow_down');
  assert.equal(auth.register({ redirect_uris: [CALLBACK] }, '203.0.113.6').status, 201, 'another address is not affected');
  tick(REGISTER_WINDOW_SECONDS + 1);
  assert.equal(auth.register({ redirect_uris: [CALLBACK] }, '203.0.113.5').status, 201, 'and the limit ends');
});

test('a flood from many addresses does not give an address a fresh count', () => {
  const { auth, tick } = setup();
  for (let i = 0; i < REGISTER_PER_ADDRESS; i++) auth.register({ redirect_uris: [CALLBACK] }, '203.0.113.5');
  for (let i = 0; i < LOCK_MAX_ADDRESSES + 20; i++) auth.register({ redirect_uris: [CALLBACK] }, `198.51.${Math.floor(i / 250)}.${i % 250}`);
  const again = auth.register({ redirect_uris: [CALLBACK] }, '203.0.113.5');
  assert.equal(again.status, 429);
  assert.equal(/** @type {any} */ (again.json).error, 'slow_down', 'the first address is still counted');
  const late = auth.register({ redirect_uris: [CALLBACK] }, '192.0.2.77');
  assert.equal(/** @type {any} */ (late.json).error, 'slow_down', 'a full table refuses an address it has not seen');
  tick(REGISTER_WINDOW_SECONDS + 1);
  assert.notEqual(/** @type {any} */ (auth.register({ redirect_uris: [CALLBACK] }, '192.0.2.77').json).error, 'slow_down', 'and it clears with the window');
});

test('two addresses at full speed cannot hold the client list full', () => {
  const { auth, tick } = setup();
  for (let window = 0; window < 6; window++) {
    for (const address of ['203.0.113.5', '203.0.113.6']) {
      for (let i = 0; i < REGISTER_PER_ADDRESS; i++) auth.register({ redirect_uris: [CALLBACK] }, address);
    }
    tick(REGISTER_WINDOW_SECONDS + 1);
  }
  assert.equal(auth.register({ redirect_uris: [CALLBACK] }, '198.51.100.9').status, 201, 'a new connector still gets in');
  assert.ok(CLIENT_GRACE_SECONDS <= REGISTER_WINDOW_SECONDS, 'the grace is no longer than the window the limit counts in');
});

test('a wrong code at the token step does not rewrite the code file', () => {
  const { auth, store } = setup();
  let writes = 0;
  const writeJson = store.writeJson;
  store.writeJson = (name, value) => {
    if (name === 'codes.json') writes += 1;
    return writeJson(name, value);
  };
  assert.equal(auth.token({ grant_type: 'authorization_code', code: 'nope' }).status, 400);
  assert.equal(writes, 0);
});

test('authorize needs S256, a registered redirect and the owner key', () => {
  const { auth, key } = setup();
  const { params } = flow(auth);
  assert.equal(auth.validateAuthorize({ ...params, code_challenge_method: 'plain' }), 'PKCE S256 required');
  assert.equal(auth.validateAuthorize({ ...params, redirect_uri: 'http://localhost:1/x' }), 'redirect_uri not registered');
  assert.equal(auth.validateAuthorize({ ...params, client_id: 'nope' }), 'unknown client_id');
  assert.equal(auth.validateAuthorize(params), '');
  assert.ok('error' in auth.approve({ ...params, owner_key: 'wrong' }));
  assert.ok(codeOf(auth.approve({ ...params, owner_key: key })).length > 20);
});

test('a code is single use and bound to PKCE; bearer and refresh work', () => {
  const { auth, key } = setup();
  const { reg, verifier, params } = flow(auth);
  const client_id = String(reg.client_id);
  const code = codeOf(auth.approve({ ...params, owner_key: key }));
  assert.equal(auth.token({ grant_type: 'authorization_code', code, code_verifier: 'bad', client_id, redirect_uri: CALLBACK }).status, 400);
  const code2 = codeOf(auth.approve({ ...params, owner_key: key }));
  const ok = auth.token({ grant_type: 'authorization_code', code: code2, code_verifier: verifier, client_id, redirect_uri: CALLBACK });
  assert.equal(ok.status, 200);
  assert.equal(auth.token({ grant_type: 'authorization_code', code: code2, code_verifier: verifier, client_id, redirect_uri: CALLBACK }).status, 400, 'code reuse refused');
  assert.equal(auth.checkBearer(`Bearer ${ok.json.access_token}`), true);
  assert.equal(auth.checkBearer('Bearer nope'), false);
  assert.equal(auth.checkBearer(undefined), false);
  const r = auth.token({ grant_type: 'refresh_token', refresh_token: String(ok.json.refresh_token) });
  assert.equal(r.status, 200);
  assert.equal(auth.token({ grant_type: 'refresh_token', refresh_token: String(ok.json.refresh_token) }).status, 400, 'a refresh token is single use');
  assert.equal(auth.token({ grant_type: 'password' }).status, 400);
});

test('an access token stops working after an hour', () => {
  const { auth, key, tick } = setup();
  const { reg, verifier, params } = flow(auth);
  const ok = auth.token({ grant_type: 'authorization_code', code: codeOf(auth.approve({ ...params, owner_key: key })), code_verifier: verifier, client_id: String(reg.client_id), redirect_uri: CALLBACK });
  assert.equal(auth.checkBearer(`Bearer ${ok.json.access_token}`), true);
  tick(3601);
  assert.equal(auth.checkBearer(`Bearer ${ok.json.access_token}`), false);
});

test('wrong keys lock sign in, and the right key is refused until the lock ends', () => {
  const { auth, key, tick } = setup();
  const { params } = flow(auth);
  for (let i = 0; i < LOCK_AFTER_FAILS - 1; i++) {
    const r = auth.approve({ ...params, owner_key: `wrong-${i}` });
    assert.ok('error' in r && !r.locked, 'not locked yet');
  }
  const last = auth.approve({ ...params, owner_key: 'wrong-last' });
  assert.ok('error' in last && last.locked, 'the last wrong key locks');
  const right = auth.approve({ ...params, owner_key: key });
  assert.ok('error' in right && right.locked, 'the right key is refused while locked');
  assert.ok(auth.lockedFor() > 0);
  tick(LOCK_SECONDS + 1);
  assert.equal(auth.lockedFor(), 0);
  assert.ok('redirect' in auth.approve({ ...params, owner_key: key }), 'the right key works after the lock');
});

test('the lock is per address: wrong keys from one place do not lock the owner out elsewhere', () => {
  const { auth, key, tick } = setup();
  const { params } = flow(auth);
  const stranger = '203.0.113.9';
  const owner = '198.51.100.4';
  for (let i = 0; i < LOCK_AFTER_FAILS; i++) auth.approve({ ...params, owner_key: `wrong-${i}` }, stranger);
  assert.ok(auth.lockedFor(stranger) > 0, 'the stranger is locked');
  assert.equal(auth.lockedFor(owner), 0);
  assert.ok('redirect' in auth.approve({ ...params, owner_key: key }, owner), 'the owner signs in from another address');
  const again = auth.approve({ ...flow(auth).params, owner_key: key }, stranger);
  assert.ok('error' in again && again.locked, 'the right key is still refused from the locked address');
  tick(LOCK_SECONDS + 1);
  assert.equal(auth.lockedFor(stranger), 0);
});

test('one IPv6 network counts as one address, and a mapped IPv4 address is that IPv4 address', () => {
  const { auth, tick } = setup();
  const { params } = flow(auth);
  for (let i = 0; i < LOCK_AFTER_FAILS; i++) auth.approve({ ...params, owner_key: 'wrong' }, `2001:db8:1:2::${i + 1}`);
  assert.ok(auth.lockedFor('2001:db8:1:2:aaaa:bbbb:cccc:dddd') > 0, 'same /64');
  assert.ok(auth.lockedFor('2001:0db8:0001:0002::9') > 0, 'same /64 written with leading zeros');
  assert.equal(auth.lockedFor('2001:db8:1:3::1'), 0, 'the next /64 is someone else');
  tick(LOCK_SECONDS + 1);
  for (let i = 0; i < LOCK_AFTER_FAILS; i++) auth.approve({ ...params, owner_key: 'wrong' }, '::ffff:192.0.2.7');
  assert.ok(auth.lockedFor('192.0.2.7') > 0);
});

test('a right key clears the count for its address, and the lock file stays small', () => {
  const { auth, key, paths, tick } = setup();
  const { params } = flow(auth);
  auth.approve({ ...params, owner_key: 'wrong' }, '192.0.2.1');
  assert.ok('redirect' in auth.approve({ ...params, owner_key: key }, '192.0.2.1'));
  for (let i = 0; i < LOCK_AFTER_FAILS - 1; i++) {
    const r = auth.approve({ ...flow(auth).params, owner_key: 'wrong' }, '192.0.2.1');
    assert.ok('error' in r && !r.locked, 'the count started again from zero');
  }
  for (let i = 0; i < LOCK_MAX_ADDRESSES + 50; i++) {
    tick(1);
    auth.approve({ ...params, owner_key: 'wrong' }, `10.${i >> 8}.${i & 255}.1`);
  }
  const file = JSON.parse(readFileSync(join(paths.stateDir, 'lock.json'), 'utf8'));
  assert.ok(Object.keys(file).length <= LOCK_MAX_ADDRESSES);
  tick(LOCK_SECONDS + 1);
  auth.approve({ ...params, owner_key: 'wrong' }, '192.0.2.200');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(paths.stateDir, 'lock.json'), 'utf8'))), ['192.0.2.200'], 'old counts are forgotten');
});

test('a right key resets the wrong key count', () => {
  const { auth, key } = setup();
  const { params } = flow(auth);
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < LOCK_AFTER_FAILS - 1; i++) auth.approve({ ...params, owner_key: 'wrong' });
    assert.ok('redirect' in auth.approve({ ...params, owner_key: key }));
  }
});

test('the owner key is stored only as a hash, and a new key drops old tokens', () => {
  const { auth, key, store, paths } = setup();
  const onDisk = readFileSync(join(paths.stateDir, 'owner.json'), 'utf8');
  assert.equal(onDisk.includes(key), false, 'the key itself is not on disk');
  assert.equal(store.checkOwnerKey(key), true);
  const { reg, verifier, params } = flow(auth);
  const ok = auth.token({ grant_type: 'authorization_code', code: codeOf(auth.approve({ ...params, owner_key: key })), code_verifier: verifier, client_id: String(reg.client_id), redirect_uri: CALLBACK });
  assert.equal(readFileSync(join(paths.stateDir, 'tokens.json'), 'utf8').includes(String(ok.json.access_token)), false, 'tokens are stored hashed');
  const key2 = store.newOwnerKey();
  assert.notEqual(key2, key);
  assert.equal(store.checkOwnerKey(key), false);
  assert.equal(auth.checkBearer(`Bearer ${ok.json.access_token}`), false, 'old tokens are gone');
});

test('the consent page escapes what it shows', () => {
  const { auth } = setup();
  const page = auth.consentPage({ client_id: 'x', redirect_uri: CALLBACK, state: '"><script>alert(1)</script>' }, '<b>oops</b>');
  assert.equal(page.includes('<script>'), false);
  assert.equal(page.includes('<b>oops</b>'), false);
});
