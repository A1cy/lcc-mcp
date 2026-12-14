// @ts-check
// A small client that signs in the way Claude's connector does and then speaks MCP. The canary, the
// doctor, the timed install walk and the tests all use it, so the sign in path is exercised for real
// and never mocked.
import { createHash, randomBytes } from 'node:crypto';

const REDIRECT = 'http://127.0.0.1:1/callback';

/**
 * @param {string} what
 * @param {Response} res
 */
async function fail(what, res) {
  const body = (await res.text().catch(() => '')).slice(0, 200);
  return new Error(`${what} answered ${res.status}${body ? `: ${body}` : ''}`);
}

/**
 * Run the whole sign in: 401, discovery, registration, consent with the owner key, token.
 * @param {object} opts
 * @param {string} opts.base        the address the connector is given, without /mcp
 * @param {string} opts.ownerKey
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<{ accessToken: string, refreshToken: string, tokenEndpoint: string, clientId: string }>}
 */
export async function signIn({ base, ownerKey, fetchImpl = fetch }) {
  const root = base.replace(/\/+$/, '');
  const first = await fetchImpl(`${root}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  if (first.status !== 401) throw await fail('The MCP endpoint without a token', first);
  const pointer = /resource_metadata="([^"]+)"/.exec(first.headers.get('www-authenticate') || '');
  if (!pointer) throw new Error('The 401 answer carries no resource_metadata pointer');

  const prm = await fetchImpl(pointer[1]);
  if (!prm.ok) throw await fail('Protected resource metadata', prm);
  /** @type {any} */
  const resourceMeta = await prm.json();
  const issuer = String(resourceMeta.authorization_servers?.[0] || '').replace(/\/+$/, '');
  if (!issuer) throw new Error('Protected resource metadata names no authorization server');

  const asm = await fetchImpl(`${issuer}/.well-known/oauth-authorization-server`);
  if (!asm.ok) throw await fail('Authorization server metadata', asm);
  /** @type {any} */
  const meta = await asm.json();

  const reg = await fetchImpl(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'lcc-mcp self check' }),
  });
  if (reg.status !== 201) throw await fail('Client registration', reg);
  /** @type {any} */
  const client = await reg.json();

  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    state: randomBytes(8).toString('hex'),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: (meta.scopes_supported || []).join(' '),
    resource: resourceMeta.resource,
  });
  const page = await fetchImpl(`${meta.authorization_endpoint}?${params}`);
  if (!page.ok) throw await fail('The consent page', page);

  const form = new URLSearchParams(params);
  form.set('owner_key', ownerKey);
  const approve = await fetchImpl(meta.authorization_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
  });
  if (approve.status !== 302) throw await fail('The consent form', approve);
  const back = new URL(approve.headers.get('location') || '');
  if (back.searchParams.get('state') !== params.get('state')) throw new Error('The state value did not come back unchanged');
  const code = back.searchParams.get('code');
  if (!code) throw new Error('No code came back from the consent form');

  const tok = await fetchImpl(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT }).toString(),
  });
  if (!tok.ok) throw await fail('The token endpoint', tok);
  /** @type {any} */
  const tokens = await tok.json();
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, tokenEndpoint: meta.token_endpoint, clientId: client.client_id };
}

let nextId = 1;

/**
 * One MCP request. Returns the JSON-RPC result or throws on a JSON-RPC error.
 * @param {object} opts
 * @param {string} opts.base
 * @param {string} opts.token
 * @param {string} opts.method
 * @param {Record<string, unknown>} [opts.params]
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<any>}
 */
export async function rpc({ base, token, method, params = {}, fetchImpl = fetch }) {
  const res = await fetchImpl(`${base.replace(/\/+$/, '')}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  if (!res.ok) throw await fail(`MCP ${method}`, res);
  /** @type {any} */
  const body = await res.json();
  if (body.error) throw new Error(`MCP ${method} failed: ${body.error.message}`);
  return body.result;
}

/**
 * Open an MCP session far enough to call tools: initialize, then list.
 * @param {{ base: string, token: string, fetchImpl?: typeof fetch }} opts
 * @returns {Promise<{ serverInfo: any, tools: { name: string, description: string }[] }>}
 */
export async function listTools(opts) {
  const init = await rpc({
    ...opts,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lcc-mcp-self-check', version: '1' } },
  });
  const list = await rpc({ ...opts, method: 'tools/list' });
  return { serverInfo: init.serverInfo, tools: list.tools };
}

/**
 * Call a tool and decode its JSON answer.
 * @param {{ base: string, token: string, fetchImpl?: typeof fetch }} opts
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @returns {Promise<{ isError: boolean, data: any }>}
 */
export async function callTool(opts, name, args = {}) {
  const result = await rpc({ ...opts, method: 'tools/call', params: { name, arguments: args } });
  const raw = result.content?.[0]?.text ?? '';
  /** @type {any} */
  let data = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // Some answers are plain text.
  }
  return { isError: Boolean(result.isError), data };
}
