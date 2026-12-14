// @ts-check
// Shared test setup: a throwaway app folder, a config, and a real server on a free loopback port.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../src/config.mjs';
import { appPaths } from '../src/paths.mjs';
import { createApp, freePort, listen } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';

/** The stand-in for Claude Code, so no test depends on the real one being installed. */
export const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

// Whatever a test does, its temp folders go when the test process ends, and no supervisor it
// started keeps running.
/** @type {string[]} */
const made = [];
process.on('exit', () => {
  for (const dir of made) {
    try {
      const { pid } = JSON.parse(readFileSync(join(dir, 'app', 'state', 'supervisor.json'), 'utf8'));
      process.kill(pid, 'SIGTERM');
    } catch {
      // No supervisor was left running.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A temp folder that is removed when the test process ends. @param {string} prefix */
export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** A fresh folder that holds an app folder and one shared root. */
export function sandbox() {
  const dir = realpathSync(tempDir('lcc-test-'));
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
 * @param {import('../src/addons.mjs').Loaded} [opts.addons]
 */
export async function startServer(opts = {}) {
  const box = opts.box || sandbox();
  const ownerKey = box.store.newOwnerKey();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = parseConfig({ publicBase: base, port, roots: [box.root], ...opts.config });
  const app = createApp({ store: box.store, config, version: '0.0.0-test', now: opts.now, addons: opts.addons });
  await listen(app.server, port);
  return {
    ...box,
    ...app,
    base,
    port,
    config,
    ownerKey,
    close: () => {
      app.sessions.stopAll();
      return new Promise((r) => app.server.close(() => r(undefined)));
    },
  };
}
