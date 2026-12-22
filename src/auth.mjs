// @ts-check
// A small OAuth 2.1 authorization server for exactly one person: the owner of this machine.
//
// The flow Claude's connector runs: 401 with a resource_metadata pointer, then server metadata,
// dynamic client registration, /authorize (the owner pastes the owner key on the consent page) and
// /token with PKCE S256. There is no other way in: no key in the URL, no static header.
import { createHash } from 'node:crypto';
import { rand, safeEqual, sha } from './store.mjs';

const ACCESS_TTL = 3600;
const REFRESH_TTL = 90 * 24 * 3600;
const CODE_TTL = 300;
/**
 * A refresh token or code that comes back this soon after its first use is taken for a client that
 * raced itself: it is refused and nothing else happens. Later than this it is taken for a copy.
 */
export const REUSE_LEEWAY_SECONDS = 30;
const MAX_CLIENTS = 100;
/**
 * A client this young may be in the middle of its first sign in, so a full list never drops it.
 * Ten minutes covers a sign in. A longer grace would let fewer addresses hold the list full: with
 * these numbers one address keeps 10 young clients, so it takes 10 addresses at once to fill it.
 */
export const CLIENT_GRACE_SECONDS = 10 * 60;
/** New clients one address may register in REGISTER_WINDOW_SECONDS. */
export const REGISTER_PER_ADDRESS = 10;
export const REGISTER_WINDOW_SECONDS = 10 * 60;
export const LOCK_AFTER_FAILS = 5;
export const LOCK_SECONDS = 15 * 60;
export const LOCK_MAX_ADDRESSES = 500;
export const SCOPE = 'lcc';

/** @typedef {Record<string, string | undefined>} Params */
/** @typedef {{ status: number, json: Record<string, unknown> }} JsonReply */
/**
 * family names the sign in a token came from. Tokens written by 0.1.0 have none until their next refresh.
 * A refresh token starts with its family, so a spent one is known without a list of them all.
 * used holds what that does not cover: spent codes, spent tokens from 0.1.0, and any token spent in
 * the last seconds, which may be a client that raced itself.
 * @typedef {{ client_id: string, exp: number, family?: string }} TokenRow
 * @typedef {{ access: Record<string, TokenRow>, refresh: Record<string, TokenRow>, used?: Record<string, { family: string, at: number, exp: number }> }} Tokens
 */
/** @typedef {Record<string, { redirect_uris: string[], name: string, created: number }>} Clients */
/** @typedef {ReturnType<typeof createAuth>} Auth */

/**
 * Only Claude's own callback and loopback addresses may receive a code.
 * @param {unknown} uri
 */
export function redirectAllowed(uri) {
  try {
    const u = new URL(String(uri));
    if (u.protocol === 'https:' && ['claude.ai', 'claude.com'].includes(u.hostname) && u.pathname === '/api/mcp/auth_callback') return true;
    if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

/** @param {unknown} s */
function esc(s) {
  /** @type {Record<string, string>} */
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(s).replace(/[&<>"']/g, (c) => map[c]);
}

/**
 * @param {object} deps
 * @param {import('./store.mjs').Store} deps.store
 * @param {string} deps.publicBase   the public address with no trailing slash
 * @param {() => number} [deps.now]  seconds since the epoch, replaceable in tests
 */
export function createAuth({ store, publicBase, now = () => Math.floor(Date.now() / 1000) }) {
  const base = publicBase.replace(/\/+$/, '');
  const resource = `${base}/mcp`;
  /** New clients per address, kept in memory: a restart forgets it. @type {Map<string, { since: number, count: number }>} */
  const recent = new Map();

  function protectedResourceMetadata() {
    return {
      resource,
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      scopes_supported: [SCOPE],
      resource_name: 'lcc-mcp',
    };
  }

  function authServerMetadata() {
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
    };
  }

  /**
   * Dynamic client registration. Open to the internet by design, so the list is capped, one
   * address can add only a few at a time, and a full list drops old unused clients only.
   * @param {Record<string, unknown>} body
   * @param {string} [address]   where the request came from. Without one, the per address limit is off.
   * @returns {JsonReply}
   */
  function register(body, address) {
    const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!uris.length || !uris.every(redirectAllowed)) {
      return {
        status: 400,
        json: { error: 'invalid_redirect_uri', error_description: 'only the Claude callback or a loopback redirect is accepted' },
      };
    }
    if (address !== undefined) {
      const t = now();
      if (recent.size >= LOCK_MAX_ADDRESSES) for (const [k, v] of recent) if (v.since + REGISTER_WINDOW_SECONDS <= t) recent.delete(k);
      const bucket = lockBucket(address);
      const seen = recent.get(bucket);
      // A full table refuses addresses it has not seen. Dropping entries to make room would hand every address a fresh count.
      if (!seen && recent.size >= LOCK_MAX_ADDRESSES) {
        return { status: 429, json: { error: 'slow_down', error_description: `too many new clients right now, try again in ${Math.ceil(REGISTER_WINDOW_SECONDS / 60)} minutes` } };
      }
      const entry = seen && seen.since + REGISTER_WINDOW_SECONDS > t ? seen : { since: t, count: 0 };
      entry.count += 1;
      recent.set(bucket, entry);
      if (entry.count > REGISTER_PER_ADDRESS) {
        return { status: 429, json: { error: 'slow_down', error_description: `too many new clients from one address, try again in ${Math.ceil(REGISTER_WINDOW_SECONDS / 60)} minutes` } };
      }
    }
    const clients = store.readJson('clients.json', /** @type {Clients} */ ({}));
    const ids = Object.keys(clients);
    if (ids.length >= MAX_CLIENTS) {
      const tokens = store.readJson('tokens.json', /** @type {Tokens} */ ({ access: {}, refresh: {} }));
      const live = new Set([...Object.values(tokens.access), ...Object.values(tokens.refresh)].map((t) => t.client_id));
      const idle = ids.filter((id) => !live.has(id) && clients[id].created + CLIENT_GRACE_SECONDS <= now()).sort((a, b) => clients[a].created - clients[b].created);
      for (const id of idle.slice(0, Math.max(1, ids.length - MAX_CLIENTS + 1))) delete clients[id];
      if (Object.keys(clients).length >= MAX_CLIENTS) {
        return { status: 429, json: { error: 'too_many_clients', error_description: 'the client list is full' } };
      }
    }
    const client_id = rand(16);
    const name = String(body.client_name || '').slice(0, 80);
    clients[client_id] = { redirect_uris: uris, name, created: now() };
    store.writeJson('clients.json', clients);
    return {
      status: 201,
      json: {
        client_id,
        client_id_issued_at: now(),
        redirect_uris: uris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_name: name,
      },
    };
  }

  /**
   * The id comes from the caller, so only a client that was registered counts. "constructor" is a
   * name every object answers to.
   * @param {string | undefined} id
   */
  function findClient(id) {
    const clients = store.readJson('clients.json', /** @type {Clients} */ ({}));
    return Object.hasOwn(clients, id || '') ? clients[id || ''] : undefined;
  }

  /** @param {string | undefined} id */
  function clientLabel(id) {
    const c = findClient(id);
    if (!c) return 'unknown client';
    const when = new Date(c.created * 1000).toISOString().slice(0, 16).replace('T', ' ');
    return `${c.name || 'unnamed'} (registered ${when} UTC)`;
  }

  /** @param {string | undefined} uri */
  function redirectLabel(uri) {
    try {
      const u = new URL(String(uri));
      return u.host + u.pathname;
    } catch {
      return 'invalid';
    }
  }

  /**
   * @param {Params} params
   * @param {string} [error]
   */
  function consentPage(params, error = '') {
    const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource', 'response_type']
      .map((k) => `<input type="hidden" name="${k}" value="${esc(params[k] || '')}">`)
      .join('');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>lcc-mcp</title>
<style>body{background:#0b0b0d;color:#e4e4e7;font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}
form{background:#111113;border:1px solid #27272a;border-radius:14px;padding:24px;width:min(380px,90vw)}
input[type=password]{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #27272a;background:#0b0b0d;color:#e4e4e7;margin:12px 0}
button{width:100%;padding:12px;border:0;border-radius:10px;background:#e4e4e7;color:#0b0b0d;font-weight:600;cursor:pointer}.e{color:#f87171}p{line-height:1.45}</style></head>
<body><form method="post" action="${esc(base)}/authorize"><b>Connect Claude to this computer</b>
<p>Client: <b>${esc(clientLabel(params.client_id))}</b><br>Returns to: <b>${esc(redirectLabel(params.redirect_uri))}</b></p>
<p>Allow only if you started this yourself from Claude. Paste the owner key that <code>lcc-mcp init</code> printed.</p>${error ? `<p class="e">${esc(error)}</p>` : ''}
${hidden}<input type="password" name="owner_key" autocomplete="off" autofocus><button>Allow</button></form></body></html>`;
  }

  /**
   * @param {Params} params
   * @returns {string} empty when the request is acceptable
   */
  function validateAuthorize(params) {
    const c = findClient(params.client_id);
    if (!c) return 'unknown client_id';
    if (!c.redirect_uris.includes(params.redirect_uri || '')) return 'redirect_uri not registered';
    if (params.code_challenge_method !== 'S256' || !params.code_challenge) return 'PKCE S256 required';
    return '';
  }

  /**
   * The lock is kept per address, so wrong keys from one place never lock the owner out somewhere
   * else. IPv6 addresses are grouped by their /64, which is what one network usually holds.
   * @param {string} [address]
   */
  function lockBucket(address) {
    const a = String(address || '').toLowerCase().replace(/^::ffff:/, '');
    if (!a) return 'unknown';
    if (!a.includes(':')) return a;
    const [head, tail = ''] = a.split('::');
    const groups = head.split(':').filter(Boolean);
    if (a.includes('::')) {
      const rest = tail.split(':').filter(Boolean);
      while (groups.length + rest.length < 8) groups.push('0');
      groups.push(...rest);
    }
    return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
  }

  /** @returns {Record<string, { fails: number, until: number, seen: number }>} */
  function readLocks() {
    const raw = store.readJson('lock.json', /** @type {Record<string, any>} */ ({}));
    /** @type {Record<string, { fails: number, until: number, seen: number }>} */
    const locks = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object' && typeof v.until === 'number' && typeof v.fails === 'number') locks[k] = { fails: v.fails, until: v.until, seen: Number(v.seen) || 0 };
    }
    return locks;
  }

  /**
   * Keep the file small: a finished lock is dropped, a count with no lock is forgotten after the
   * lock time, and past LOCK_MAX_ADDRESSES the oldest entries go first.
   * @param {Record<string, { fails: number, until: number, seen: number }>} locks
   */
  function writeLocks(locks) {
    const t = now();
    let entries = Object.entries(locks).filter(([, v]) => v.until > t || (v.fails > 0 && v.seen + LOCK_SECONDS > t));
    if (entries.length > LOCK_MAX_ADDRESSES) entries = entries.sort((a, b) => b[1].seen - a[1].seen).slice(0, LOCK_MAX_ADDRESSES);
    store.writeJson('lock.json', Object.fromEntries(entries));
  }

  /**
   * Seconds left on the sign in lock for this address, or 0.
   * @param {string} [address]
   */
  function lockedFor(address) {
    const lock = readLocks()[lockBucket(address)];
    return lock && lock.until > now() ? lock.until - now() : 0;
  }

  /**
   * The owner pressed Allow. A wrong key counts toward the lock of the address it came from, and
   * while that lock is on even the right key is refused from there, so guessing gains nothing by
   * continuing. Other addresses are not affected.
   * @param {Params} params
   * @param {string} [address]   where the request came from
   * @returns {{ redirect: string } | { error: string, locked?: boolean }}
   */
  function approve(params, address) {
    const wait = lockedFor(address);
    if (wait > 0) {
      return { error: `Too many wrong keys from your address. Sign in from here is locked for ${Math.ceil(wait / 60)} more minute(s).`, locked: true };
    }
    const bucket = lockBucket(address);
    const locks = readLocks();
    if (!store.checkOwnerKey(params.owner_key || '')) {
      const fails = (locks[bucket]?.fails || 0) + 1;
      if (fails >= LOCK_AFTER_FAILS) {
        locks[bucket] = { fails: 0, until: now() + LOCK_SECONDS, seen: now() };
        writeLocks(locks);
        return { error: `Too many wrong keys from your address. Sign in from here is locked for ${LOCK_SECONDS / 60} minutes.`, locked: true };
      }
      locks[bucket] = { fails, until: 0, seen: now() };
      writeLocks(locks);
      return { error: `Wrong owner key. ${LOCK_AFTER_FAILS - fails} more before sign in from your address locks.` };
    }
    if (locks[bucket]) {
      delete locks[bucket];
      writeLocks(locks);
    }
    const codes = store.readJson('codes.json', /** @type {Record<string, { client_id: string, redirect_uri: string, challenge: string, exp: number }>} */ ({}));
    for (const [h, c] of Object.entries(codes)) if (c.exp < now()) delete codes[h];
    const code = rand(24);
    codes[sha(code)] = {
      client_id: params.client_id || '',
      redirect_uri: params.redirect_uri || '',
      challenge: params.code_challenge || '',
      exp: now() + CODE_TTL,
    };
    store.writeJson('codes.json', codes);
    const u = new URL(params.redirect_uri || '');
    u.searchParams.set('code', code);
    if (params.state) u.searchParams.set('state', params.state);
    return { redirect: u.toString() };
  }

  const readTokens = () => store.readJson('tokens.json', /** @type {Tokens} */ ({ access: {}, refresh: {} }));

  /**
   * A spent refresh token or code came back. One of its two users is not the owner's Claude and the
   * bridge cannot tell which, so every token from that sign in is dropped and the owner signs in
   * again. Without this, whoever used a copied token first could renew it for good.
   * @param {string} shown
   * @param {string | undefined} client_id   who shows it, when it says. Another client's word ends nothing.
   */
  function endReused(shown, client_id) {
    const tokens = readTokens();
    const spent = tokens.used?.[sha(shown)];
    if (spent && spent.at + REUSE_LEEWAY_SECONDS >= now()) return;
    const family = spent ? spent.family : shown.includes('.') ? shown.split('.')[0] : '';
    if (!family) return;
    let ended = 0;
    for (const kind of /** @type {const} */ (['access', 'refresh'])) {
      for (const [h, v] of Object.entries(tokens[kind])) {
        if (v.family !== family || (client_id !== undefined && v.client_id !== client_id)) continue;
        delete tokens[kind][h];
        ended += 1;
      }
    }
    if (!ended) return;
    store.writeJson('tokens.json', tokens);
    store.logCall({ oauth: 'token_reused', ended });
  }

  /**
   * @param {string} client_id
   * @param {string} spent       the hash of the code or refresh token this answers
   * @param {number} spentTtl    how long it is kept in the used list
   * @param {string} [family]
   */
  function issue(client_id, spent, spentTtl, family = rand(12)) {
    const tokens = readTokens();
    const access = rand(32);
    const refresh = `${family}.${rand(32)}`;
    const t = now();
    for (const kind of /** @type {const} */ (['access', 'refresh'])) {
      for (const [h, v] of Object.entries(tokens[kind])) if (v.exp < t) delete tokens[kind][h];
    }
    const used = Object.entries(tokens.used || {}).filter(([, v]) => v.exp >= t);
    tokens.used = Object.fromEntries([...used, [spent, { family, at: t, exp: t + spentTtl }]]);
    tokens.access[sha(access)] = { client_id, exp: t + ACCESS_TTL, family };
    tokens.refresh[sha(refresh)] = { client_id, exp: t + REFRESH_TTL, family };
    store.writeJson('tokens.json', tokens);
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE };
  }

  /**
   * @param {Params} form
   * @returns {JsonReply}
   */
  function token(form) {
    /** @type {(error: string, error_description: string) => JsonReply} */
    const bad = (error, error_description) => ({ status: 400, json: { error, error_description } });
    if (form.grant_type === 'authorization_code') {
      const codes = store.readJson('codes.json', /** @type {Record<string, { client_id: string, redirect_uri: string, challenge: string, exp: number }>} */ ({}));
      const h = sha(form.code || '');
      const c = codes[h];
      if (c) {
        delete codes[h];
        store.writeJson('codes.json', codes);
      }
      if (!c && form.client_id) endReused(form.code || '', form.client_id);
      if (!c || c.exp < now()) return bad('invalid_grant', 'code unknown or expired');
      if (c.client_id !== form.client_id || c.redirect_uri !== form.redirect_uri) return bad('invalid_grant', 'client or redirect mismatch');
      const challenge = createHash('sha256').update(String(form.code_verifier || '')).digest('base64url');
      if (!safeEqual(challenge, c.challenge)) return bad('invalid_grant', 'PKCE verification failed');
      // The owner has just typed the key for this connector, so nothing older from it is needed. If a
      // copy of its token was in use, this ends it.
      const tokens = readTokens();
      for (const kind of /** @type {const} */ (['access', 'refresh'])) {
        for (const [k, v] of Object.entries(tokens[kind])) if (v.client_id === c.client_id) delete tokens[kind][k];
      }
      store.writeJson('tokens.json', tokens);
      return { status: 200, json: issue(c.client_id, h, CODE_TTL) };
    }
    if (form.grant_type === 'refresh_token') {
      const tokens = readTokens();
      const h = sha(form.refresh_token || '');
      const r = tokens.refresh[h];
      if (!r) endReused(form.refresh_token || '', form.client_id);
      if (!r || r.exp < now()) return bad('invalid_grant', 'refresh token unknown or expired');
      if (form.client_id !== undefined && form.client_id !== r.client_id) return bad('invalid_grant', 'client mismatch');
      delete tokens.refresh[h];
      store.writeJson('tokens.json', tokens);
      return { status: 200, json: issue(r.client_id, h, r.family ? REUSE_LEEWAY_SECONDS : REFRESH_TTL, r.family) };
    }
    return bad('unsupported_grant_type', String(form.grant_type));
  }

  /** @param {string | undefined} header */
  function checkBearer(header) {
    const m = /^Bearer\s+(.+)$/i.exec(header || '');
    if (!m) return false;
    const tokens = store.readJson('tokens.json', /** @type {Tokens} */ ({ access: {}, refresh: {} }));
    const a = tokens.access[sha(m[1].trim())];
    return Boolean(a && a.exp >= now());
  }

  return {
    base,
    resource,
    protectedResourceMetadata,
    authServerMetadata,
    register,
    consentPage,
    validateAuthorize,
    approve,
    lockedFor,
    token,
    checkBearer,
  };
}
