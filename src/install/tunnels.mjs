// @ts-check
// The three tunnels lcc-mcp can set up, as plain data: which program each one needs, the command
// that keeps it open, and how its public address is found. The supervisor and `init` do the running.
//
//   tailscale   Funnel. Tailscale itself keeps the route, so there is no process to watch.
//   cloudflare  A quick tunnel (a new address on every start) or a named tunnel you already made.
//   ngrok       A random address, or the static domain from your ngrok account.
//   none        You bring your own address (a reverse proxy, or 127.0.0.1 for a local trial).

/** @typedef {'tailscale' | 'cloudflare' | 'ngrok' | 'none'} TunnelKind */
/** @typedef {{ kind: TunnelKind, detail?: string, path?: string, program?: string }} TunnelConfig */

/**
 * @typedef {object} TunnelPlan
 * @property {TunnelKind} kind
 * @property {string | null} program           the program that must be installed, or null
 * @property {string[] | null} process         arguments of the long running tunnel process, or null
 * @property {RegExp | null} urlPattern        how the public address is read from that process's output
 * @property {string[][]} setup                one shot commands `init` runs (arguments only)
 * @property {string[][]} teardown             one shot commands `uninstall` runs
 * @property {string | null} fixedBase         the public address when it is known before anything runs
 * @property {string} install                  where to get the program
 * @property {string} ready                    the command a person runs to look at the tunnel
 */

export const TUNNEL_KINDS = /** @type {TunnelKind[]} */ (['tailscale', 'cloudflare', 'ngrok', 'none']);

export const TUNNEL_PROGRAMS = /** @type {Record<TunnelKind, string | null>} */ ({
  tailscale: 'tailscale',
  cloudflare: 'cloudflared',
  ngrok: 'ngrok',
  none: null,
});

/** @param {string | undefined} p */
function cleanPath(p) {
  const t = String(p || '').trim().replace(/\/+$/, '');
  if (!t) return '';
  if (!/^\/[\w./-]*$/.test(t)) throw new Error(`The tunnel path "${p}" must start with / and hold only letters, digits, ".", "_", "-" and "/".`);
  return t;
}

/**
 * @param {TunnelConfig | undefined} tunnel
 * @param {number} port
 * @param {string} [publicUrl]  an address the owner already has (a named tunnel's hostname, a static domain)
 * @returns {TunnelPlan}
 */
export function tunnelPlan(tunnel, port, publicUrl) {
  const kind = tunnel?.kind || 'none';
  const local = `http://127.0.0.1:${port}`;
  // The config holds the local address until a tunnel gives a public one. That is not an address the owner has.
  const given = publicUrl ? publicUrl.replace(/\/+$/, '') : null;
  const known = given && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(given) ? given : null;
  if (kind === 'tailscale') {
    const p = cleanPath(tunnel?.path);
    return {
      kind,
      program: 'tailscale',
      process: null,
      urlPattern: null,
      // The target keeps the path, so the server sees the same path the public address has.
      setup: [['funnel', '--bg', '--set-path', p || '/', `${local}${p}`]],
      teardown: [['funnel', '--https=443', '--set-path', p || '/', 'off']],
      fixedBase: known,
      install: 'https://tailscale.com/download',
      ready: 'tailscale funnel status',
    };
  }
  if (kind === 'cloudflare') {
    const named = tunnel?.detail;
    if (named && !known) throw new Error('A named Cloudflare tunnel needs its public address. Pass --public-url https://your.host.name');
    return {
      kind,
      program: 'cloudflared',
      process: named ? ['tunnel', '--no-autoupdate', 'run', '--url', local, named] : ['tunnel', '--no-autoupdate', '--url', local],
      urlPattern: named ? null : /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i,
      setup: [],
      teardown: [],
      fixedBase: named ? known : null,
      install: 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
      ready: named ? `cloudflared tunnel info ${named}` : 'lcc-mcp doctor',
    };
  }
  if (kind === 'ngrok') {
    return {
      kind,
      program: 'ngrok',
      process: ['http', String(port), '--log', 'stdout', '--log-format', 'json', ...(known ? [`--url=${known}`] : [])],
      urlPattern: known ? null : /https:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|dev|io)/i,
      setup: [],
      teardown: [],
      fixedBase: known,
      install: 'https://ngrok.com/download',
      ready: 'ngrok diagnose',
    };
  }
  return { kind: 'none', program: null, process: null, urlPattern: null, setup: [], teardown: [], fixedBase: known || local, install: '', ready: '' };
}

/**
 * The public address of a Funnel route, from `tailscale status --json`.
 * @param {string} statusJson
 * @param {string} [routePath]
 * @returns {{ ok: true, base: string } | { ok: false, problem: string, fix: string }}
 */
export function tailscaleBase(statusJson, routePath) {
  /** @type {any} */
  let status;
  try {
    status = JSON.parse(statusJson);
  } catch {
    return { ok: false, problem: 'Tailscale did not answer.', fix: 'Start Tailscale, then run: tailscale up' };
  }
  if (status.BackendState !== 'Running') {
    return { ok: false, problem: `Tailscale is not connected (state: ${status.BackendState || 'unknown'}).`, fix: 'Run: tailscale up' };
  }
  const name = String(status.Self?.DNSName || '').replace(/\.$/, '');
  if (!name) return { ok: false, problem: 'This device has no Tailscale DNS name.', fix: 'Turn on MagicDNS and HTTPS in the Tailscale admin console, under DNS.' };
  return { ok: true, base: `https://${name}${cleanPath(routePath)}` };
}

/**
 * Pull the first public address out of a tunnel program's output.
 * @param {string} text
 * @param {RegExp | null} pattern
 * @returns {string | null}
 */
export function addressFrom(text, pattern) {
  if (!pattern) return null;
  const m = pattern.exec(text);
  return m ? m[0].replace(/\/+$/, '') : null;
}
