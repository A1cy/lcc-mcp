// @ts-check
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LOCK_AFTER_FAILS, LOCK_SECONDS, createAuth, redirectAllowed } from '../src/auth.mjs';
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

test('the client list is capped and idle clients are dropped first', () => {
  const { auth, store } = setup();
  for (let i = 0; i < 130; i++) assert.equal(auth.register({ redirect_uris: [CALLBACK] }).status, 201);
  assert.ok(Object.keys(store.readJson('clients.json', {})).length <= 100);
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
