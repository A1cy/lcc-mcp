// @ts-check
// Shared test setup: a throwaway app folder, a config, and a real server on a free loopback port.
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../src/config.mjs';
import { appPaths } from '../src/paths.mjs';
import { createApp, listen } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

/** A fresh folder that holds an app folder and one shared root. */
export function sandbox() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lcc-test-')));
  const root = join(dir, 'shared');
  mkdirSync(root);
  const paths = appPaths({ LCC_MCP_HOME: join(dir, 'app') });
  return { dir, root, paths, store: createStore(paths) };
}

/**
 * Start a real server. publicBase is the loopback address it ends up on, so the sign in client can
 * follow the metadata exactly as Claude would follow a tunnel address.
 * @param {object} [opts]
 * @param {Record<string, unknown>} [opts.config]
 * @param {ReturnType<typeof sandbox>} [opts.box]
 * @param {() => number} [opts.now]
 * @param {import('../src/tools/index.mjs').Tool[]} [opts.tools]
 */
export async function startServer(opts = {}) {
  const box = opts.box || sandbox();
  const ownerKey = box.store.newOwnerKey();
  // The port is not known until the server listens, so listen on a bare server first to reserve one.
  const probe = (await import('node:http')).createServer();
  const port = await listen(probe, 0);
  await new Promise((r) => probe.close(r));
  const base = `http://127.0.0.1:${port}`;
  const config = parseConfig({ publicBase: base, port, roots: [box.root], ...opts.config });
  const app = createApp({ store: box.store, config, version: '0.0.0-test', now: opts.now, tools: opts.tools });
  await listen(app.server, port);
  return {
    ...box,
    ...app,
    base,
    port,
    config,
    ownerKey,
    close: () => new Promise((r) => app.server.close(() => r(undefined))),
  };
}
