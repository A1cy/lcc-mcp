// @ts-check
// The HTTP server: remote MCP over Streamable HTTP (stateless), the OAuth endpoints, /health, the
// off switch and the audit log. It listens on 127.0.0.1 only. A tunnel the owner runs is the one way
// the internet reaches it. It answers only to the host name it is published as and to loopback
// names, so a web page that points its own domain at 127.0.0.1 gets nothing.
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createAuth } from './auth.mjs';
import { createSessions } from './sessions/dispatch.mjs';
import { buildTools } from './tools/index.mjs';

const MAX_BODY = 2_000_000;
/** Before sign in a body is a small form. Anyone on the internet can send one, so the limit is low. */
const MAX_OPEN_BODY = 16_000;
const PAGE_HEADERS = {
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

/** @param {unknown} obj */
const text = (obj) => ({ content: [{ type: /** @type {const} */ ('text'), text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });

/** @param {unknown} args */
function summarize(args) {
  const s = JSON.stringify(args || {});
  return s.length > 300 ? `${s.slice(0, 300)}...` : s;
}

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {string | object} body
 * @param {Record<string, string>} [headers]
 */
function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string';
  res.writeHead(status, {
    'content-type': isJson ? 'application/json' : 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...(isJson ? {} : PAGE_HEADERS),
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

class BodyTooLarge extends Error {}

/**
 * The request body as text. A body past the limit rejects with BodyTooLarge and the connection is
 * left open, so the caller can still be told why (refuseLarge).
 * @param {http.IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<string>}
 */
function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) return reject(new BodyTooLarge('body too large'));
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (size > limit) return; // already refused: the rest falls away
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        return reject(new BodyTooLarge('body too large'));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Answer 413. What is left of the upload is thrown away for at most a second, so the caller gets to
 * read the answer, and then the connection is closed.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {number} [limit]
 */
function refuseLarge(req, res, limit = MAX_BODY) {
  req.resume();
  res.on('finish', () => {
    if (!req.complete) setTimeout(() => req.destroy(), 1000).unref();
  });
  send(res, 413, { error: 'body_too_large', error_description: `A request body here may be at most ${limit} bytes.` });
}

/**
 * @param {string} raw
 * @param {string | undefined} type
 * @returns {Record<string, any>}
 */
function parseForm(raw, type, lists = false) {
  if ((type || '').includes('application/json')) {
    try {
      const v = JSON.parse(raw || '{}');
      if (!v || typeof v !== 'object') return {};
      // Only text is passed on, and lists of text where the caller asks for them.
      const text = (/** @type {unknown} */ x) => typeof x === 'string';
      return Object.fromEntries(Object.entries(v).filter(([, x]) => text(x) || (lists && Array.isArray(x) && x.every(text))));
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

/**
 * The caller's address, for the audit log and the sign in lock. The server only listens on
 * loopback, so its peer is the tunnel, and the last X-Forwarded-For entry is the one the tunnel
 * wrote. Earlier entries come from the caller and can say anything, so they are never used. The
 * header is believed only on a request for the published host name (viaTunnel). A request for a
 * loopback name that carries one is refused before it gets here (askedFor).
 * @param {http.IncomingMessage} req
 * @param {boolean} [viaTunnel]
 */
export function clientAddress(req, viaTunnel = true) {
  const peer = req.socket.remoteAddress || '';
  const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ip = viaTunnel && loopback && forwarded.length ? forwarded[forwarded.length - 1] : peer;
  return ip.replace(/[^0-9a-fA-F:.]/g, '').slice(0, 45);
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Who a request was sent to: the published host name, a loopback name, or neither. Ports are left
 * out of the comparison, since a proxy may add or drop one and no other site can share the name.
 * @param {http.IncomingMessage} req
 * @param {string} publicHostname   lower case, as URL.hostname gives it
 *
 * A request for a loopback name that carries a forwarding header did not start on this computer:
 * something relayed it and put a loopback name in Host. Taking it for a local caller would let
 * anyone on the internet wear the address 127.0.0.1, so it is 'relayed' and refused.
 * @returns {'public' | 'loopback' | 'relayed' | null}
 */
export function askedFor(req, publicHostname) {
  const name = String(req.headers.host || '').trim().toLowerCase().replace(/:\d+$/, '');
  if (name === publicHostname) return 'public';
  if (!LOOPBACK_NAMES.has(name)) return null;
  return req.headers['x-forwarded-for'] !== undefined || req.headers.forwarded !== undefined ? 'relayed' : 'loopback';
}

/** @param {unknown} s */
function escHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

/**
 * @param {object} deps
 * @param {import('./store.mjs').Store} deps.store
 * @param {import('./config.mjs').Config} deps.config
 * @param {string} deps.version
 * @param {import('./addons.mjs').Loaded} [deps.addons]     what loadAddons returned
 * @param {string[]} [deps.alsoDeny]                       more folders read_file must never open
 * @param {() => number} [deps.now]
 */
export function createApp({ store, config: given, version, addons, alsoDeny, now }) {
  const config = addons?.rules.length ? { ...given, rules: [...given.rules, ...addons.rules] } : given;
  const auth = createAuth({ store, publicBase: config.publicBase, now });
  const startedAt = Date.now();
  const sessions = createSessions({ config, paths: store.paths });
  const toolList = buildTools({ config, store, sessions, version, startedAt, extra: addons?.tools, alsoDeny });
  const basePath = new URL(config.publicBase).pathname.replace(/\/+$/, '');
  const publicHostname = new URL(config.publicBase).hostname.toLowerCase();
  const shell = config.shell.enabled ? `shell runs commands in ${config.shell.program}.` : 'The shell tool is switched off on this computer.';
  const instructions =
    `lcc-mcp: tools that run on the owner's own computer. read_file reads inside the folders the owner shared (${config.roots.join(', ') || 'none yet'}). ` +
    `status shows health and system numbers. dispatch_session starts a read-only Claude Code session there to investigate and report, and read_session reads its answer. ${shell} ` +
    'Refusals name the reason: a path outside the shared folders, a rule in the config file, a limit, or the off switch. ' +
    'Do not try to work around a refusal. Tell the owner what was refused and why.';

  /** @param {import('./tools/index.mjs').ToolContext} ctx */
  function buildServer(ctx) {
    const server = new McpServer({ name: 'lcc-mcp', version }, { instructions });
    for (const tool of toolList) {
      /** @param {any} args */
      const handler = async (args) => {
        const started = Date.now();
        // Over HTTP the off switch answers before a call gets this far. Over stdio this is the switch.
        if (store.isOff()) {
          store.logCall({ tool: tool.name, ok: false, refused: 'off_switch', ms: 0, ip: ctx.ip, args: summarize(args) });
          return { ...text({ ok: false, refused: 'off_switch', error: 'lcc-mcp is switched off on this computer. The owner turns it back on with "lcc-mcp on".' }), isError: true };
        }
        try {
          /** @type {any} */
          const out = await tool.handler(args || {}, ctx);
          const ok = out?.ok !== false;
          store.logCall({ tool: tool.name, ok, ...(out?.refused ? { refused: out.refused } : {}), ms: Date.now() - started, ip: ctx.ip, args: summarize(args) });
          return ok ? text(out) : { ...text(out), isError: true };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          store.logCall({ tool: tool.name, ok: false, error: message, ms: Date.now() - started, ip: ctx.ip, args: summarize(args) });
          return { ...text({ ok: false, error: message }), isError: true };
        }
      };
      server.registerTool(
        tool.name,
        /** @type {any} */ ({ title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations }),
        handler,
      );
    }
    // A stateless server can never send tools/list_changed, so it must not promise to.
    server.server.registerCapabilities({ tools: { listChanged: false } });
    return server;
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {import('./tools/index.mjs').ToolContext} ctx
   */
  async function handleMcp(req, res, ctx) {
    if (req.method !== 'POST') {
      return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: POST only)' }, id: null }, { allow: 'POST' });
    }
    /** @type {any} */
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      if (e instanceof BodyTooLarge) {
        store.logCall({ refused: 'body_too_large', path: '/mcp', ip: ctx.ip });
        return refuseLarge(req, res);
      }
      return send(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
    }
    if (body?.method && body.method !== 'tools/call') store.logCall({ rpc: body.method, ip: ctx.ip });
    const server = buildServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(/** @type {any} */ (transport));
    await transport.handleRequest(req, res, body);
  }

  const server = http.createServer(async (req, res) => {
    // A request line can carry an address that does not parse ("//"). Nothing awaits this function, so
    // an error thrown out here would end the whole server, before any sign in.
    /** @type {URL} */
    let url;
    try {
      url = new URL(req.url || '/', 'http://local');
    } catch {
      store.logCall({ refused: 'bad_address', ip: clientAddress(req, askedFor(req, publicHostname) === 'public') });
      return send(res, 400, { error: 'bad_request', error_description: 'The request address could not be read.' });
    }
    let path = url.pathname;
    if (basePath && (path === basePath || path.startsWith(`${basePath}/`))) path = path.slice(basePath.length) || '/';
    const target = askedFor(req, publicHostname);
    const ip = clientAddress(req, target === 'public');
    try {
      if (target === 'relayed') {
        store.logCall({ refused: 'wrong_host', path, ip });
        return send(res, 421, { error: 'wrong_host', error_description: `A proxy sent this request with a loopback name in Host. Set the proxy to pass the original Host header, and set "publicBase" in the lcc-mcp config file to the address people use.` });
      }
      if (!target) {
        store.logCall({ refused: 'wrong_host', path, ip });
        return send(res, 421, { error: 'wrong_host', error_description: `This server is published as ${publicHostname} and answers to no other host name. If its address changed, set "publicBase" in the lcc-mcp config file.` });
      }
      if (path === '/health') return send(res, 200, { ok: true, name: 'lcc-mcp', version, off: store.isOff() });
      if (store.isOff()) {
        store.logCall({ refused: 'off_switch', path, ip });
        return send(res, 503, { error: 'off_switch', error_description: 'lcc-mcp is switched off on this computer. The owner turns it back on with "lcc-mcp on".' });
      }
      if (path.startsWith('/.well-known/oauth-protected-resource')) return send(res, 200, auth.protectedResourceMetadata());
      if (path.startsWith('/.well-known/oauth-authorization-server') || path.startsWith('/.well-known/openid-configuration')) {
        return send(res, 200, auth.authServerMetadata());
      }
      if (path === '/register' && req.method === 'POST') {
        const r = auth.register(parseForm(await readBody(req, MAX_OPEN_BODY), req.headers['content-type'], true), ip);
        store.logCall({ oauth: 'register', ok: r.status === 201, ...(r.status === 429 ? { refused: r.json.error } : {}), ip });
        return send(res, r.status, r.json);
      }
      if (path === '/authorize' && (req.method === 'GET' || req.method === 'POST')) {
        const params = req.method === 'POST' ? parseForm(await readBody(req, MAX_OPEN_BODY), req.headers['content-type']) : Object.fromEntries(url.searchParams);
        const err = auth.validateAuthorize(params);
        if (err) return send(res, 400, `<!doctype html><p>${escHtml(err)}</p>`);
        if (req.method !== 'POST') return send(res, 200, auth.consentPage(params));
        // The key is only taken from this server's own page. Another site that makes a browser post
        // here could burn the wrong key count of whoever is looking at it, so it is not counted.
        const from = String(req.headers['sec-fetch-site'] || '');
        if (from && from !== 'same-origin' && from !== 'none') {
          store.logCall({ oauth: 'authorize', ok: false, refused: 'cross_site', ip });
          return send(res, 403, auth.consentPage(params, 'That came from another site. Type the owner key on this page.'));
        }
        const r = auth.approve(params, ip);
        if ('error' in r) {
          store.logCall({ oauth: 'authorize', ok: false, ...(r.locked ? { refused: 'locked' } : {}), ip });
          return send(res, r.locked ? 429 : 401, auth.consentPage(params, r.error));
        }
        store.logCall({ oauth: 'authorize', ok: true, ip });
        return send(res, 302, '', { location: r.redirect });
      }
      if (path === '/token' && req.method === 'POST') {
        const r = auth.token(parseForm(await readBody(req, MAX_OPEN_BODY), req.headers['content-type']));
        store.logCall({ oauth: `token:${r.status === 200 ? 'ok' : r.json.error}`, ip });
        return send(res, r.status, r.json);
      }
      if (path === '/mcp') {
        if (!auth.checkBearer(req.headers.authorization)) {
          store.logCall({ refused: 'no_bearer', ip });
          return send(res, 401, { error: 'invalid_token' }, {
            'www-authenticate': `Bearer resource_metadata="${auth.base}/.well-known/oauth-protected-resource"`,
          });
        }
        return await handleMcp(req, res, { ip });
      }
      return send(res, 404, { error: 'not_found' });
    } catch (e) {
      if (e instanceof BodyTooLarge && !res.headersSent) {
        store.logCall({ refused: 'body_too_large', path, ip });
        return refuseLarge(req, res, MAX_OPEN_BODY);
      }
      store.logCall({ error: e instanceof Error ? e.message : String(e), path, ip });
      if (!res.headersSent) send(res, 500, { error: 'server_error' });
    }
  });

  // The peer is always the tunnel on this computer. A caller that sends its request a byte at a
  // time, or opens connections and says nothing, is dropped instead of held.
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.maxConnections = 512;

  return { server, auth, tools: toolList, sessions, config, buildServer };
}

/**
 * Listen on the loopback address only.
 * @param {http.Server} server
 * @param {number} port   0 picks any free port
 * @returns {Promise<number>} the port in use
 */
export function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    });
  });
}

/**
 * A port nothing is listening on right now.
 * @returns {Promise<number>}
 */
export async function freePort() {
  const probe = http.createServer();
  const port = await listen(probe, 0);
  await new Promise((r) => probe.close(r));
  return port;
}
