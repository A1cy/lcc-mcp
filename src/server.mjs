// @ts-check
// The HTTP server: remote MCP over Streamable HTTP (stateless), the OAuth endpoints, /health, the
// off switch and the audit log. It listens on 127.0.0.1 only. A tunnel the owner runs is the one way
// the internet reaches it.
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createAuth } from './auth.mjs';
import { buildTools } from './tools/index.mjs';

const MAX_BODY = 2_000_000;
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

/** @param {http.IncomingMessage} req */
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new Error('body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * @param {string} raw
 * @param {string | undefined} type
 * @returns {Record<string, any>}
 */
function parseForm(raw, type) {
  if ((type || '').includes('application/json')) {
    try {
      const v = JSON.parse(raw || '{}');
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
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
 * @param {import('./tools/index.mjs').Tool[]} [deps.tools]   replaces the built in list, for tests
 * @param {() => number} [deps.now]
 */
export function createApp({ store, config, version, tools, now }) {
  const auth = createAuth({ store, publicBase: config.publicBase, now });
  const startedAt = Date.now();
  const toolList = tools || buildTools({ config, store, version, startedAt });
  const basePath = new URL(config.publicBase).pathname.replace(/\/+$/, '');
  const shell = config.shell.enabled ? ` shell runs commands in ${config.shell.program}.` : ' The shell tool is switched off on this computer.';
  const instructions =
    `lcc-mcp: tools that run on the owner's own computer. read_file reads inside the folders the owner shared (${config.roots.join(', ') || 'none yet'}). ` +
    `status shows health and system numbers.${shell} Refusals name the reason: a path outside the shared folders, a rule in the config file, or the off switch. ` +
    'Do not try to work around a refusal. Tell the owner what was refused and why.';

  /** @param {import('./tools/index.mjs').ToolContext} ctx */
  function buildServer(ctx) {
    const server = new McpServer({ name: 'lcc-mcp', version }, { instructions });
    for (const tool of toolList) {
      /** @param {any} args */
      const handler = async (args) => {
        const started = Date.now();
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
    } catch {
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
    const url = new URL(req.url || '/', 'http://local');
    let path = url.pathname;
    if (basePath && (path === basePath || path.startsWith(`${basePath}/`))) path = path.slice(basePath.length) || '/';
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    try {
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
        const r = auth.register(parseForm(await readBody(req), req.headers['content-type']));
        store.logCall({ oauth: 'register', ok: r.status === 201, ip });
        return send(res, r.status, r.json);
      }
      if (path === '/authorize' && (req.method === 'GET' || req.method === 'POST')) {
        const params = req.method === 'POST' ? parseForm(await readBody(req), req.headers['content-type']) : Object.fromEntries(url.searchParams);
        const err = auth.validateAuthorize(params);
        if (err) return send(res, 400, `<!doctype html><p>${escHtml(err)}</p>`);
        if (req.method !== 'POST') return send(res, 200, auth.consentPage(params));
        const r = auth.approve(params);
        if ('error' in r) {
          store.logCall({ oauth: 'authorize', ok: false, ...(r.locked ? { refused: 'locked' } : {}), ip });
          return send(res, r.locked ? 429 : 401, auth.consentPage(params, r.error));
        }
        store.logCall({ oauth: 'authorize', ok: true, ip });
        return send(res, 302, '', { location: r.redirect });
      }
      if (path === '/token' && req.method === 'POST') {
        const r = auth.token(parseForm(await readBody(req), req.headers['content-type']));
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
      store.logCall({ error: e instanceof Error ? e.message : String(e), path, ip });
      if (!res.headersSent) send(res, 500, { error: 'server_error' });
    }
  });

  return { server, auth, tools: toolList };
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
