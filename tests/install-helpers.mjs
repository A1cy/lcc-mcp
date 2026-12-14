// @ts-check
// Shared by the init and doctor tests: run the real `init` into a temp app folder with a background
// service, and reach "public" stand-in addresses by sending them to the local port.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers.mjs';
import { runInit } from '../src/cli/init.mjs';
import { recordedService } from '../src/install/service.mjs';
import { appPaths } from '../src/paths.mjs';
import { portInUse } from '../src/install/system.mjs';

export const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
export const FAKE_TUNNEL = fileURLToPath(new URL('./fixtures/fake-cloudflared.mjs', import.meta.url));
export const FAKE_TAILSCALE = fileURLToPath(new URL('./fixtures/fake-tailscale.mjs', import.meta.url));

/**
 * A fetch that sends any address that is not local to the local port in the config file, the way a
 * real tunnel would.
 * @param {import('../src/paths.mjs').AppPaths} paths
 * @returns {typeof fetch}
 */
export function tunnelFetch(paths) {
  return /** @type {typeof fetch} */ (
    (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== '127.0.0.1') {
        const { port } = JSON.parse(readFileSync(paths.configFile, 'utf8'));
        url.protocol = 'http:';
        url.host = `127.0.0.1:${port}`;
      }
      return fetch(url, init);
    }
  );
}

/**
 * @param {string[]} [extra]   more init flags
 * @param {{ answers?: string[], platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, waitMs?: number, home?: ReturnType<typeof freshHome> }} [opts]
 */
export async function install(extra = [], opts = {}) {
  const home = opts.home || freshHome();
  const env = { ...process.env, ...opts.env, LCC_MCP_HOME: home.app };
  const paths = appPaths(env);
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const questions = [];
  const answers = [...(opts.answers || [])];
  const fetchImpl = tunnelFetch(paths);
  // Test files run side by side, so every install gets its own port.
  const port = extra.includes('--port') ? [] : ['--port', String(await ownPort())];
  const args = extra.includes('--no-defaults')
    ? [...extra.filter((a) => a !== '--no-defaults'), ...port]
    : ['--yes', '--root', home.root, '--service', 'background', '--claude', FAKE_CLAUDE, ...port, ...extra];
  const result = await runInit({
    args,
    env,
    fetchImpl,
    platform: opts.platform,
    waitMs: opts.waitMs ?? 15_000,
    io: {
      out: (line = '') => lines.push(line),
      async ask(question, fallback) {
        questions.push(question);
        return answers.shift() ?? fallback ?? '';
      },
    },
  });
  const text = lines.join('\n');
  return {
    ...result,
    home,
    env,
    paths,
    text,
    lines,
    questions,
    fetchImpl,
    config: () => JSON.parse(readFileSync(paths.configFile, 'utf8')),
    /** @param {(c: any) => void} change */
    editConfig(change) {
      const c = JSON.parse(readFileSync(paths.configFile, 'utf8'));
      change(c);
      writeFileSync(paths.configFile, JSON.stringify(c, null, 2));
    },
    service: () => recordedService(paths),
    async cleanup() {
      await recordedService(paths).remove();
      rmSync(home.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

// Two test files asking the system for a free port at the same moment can get the same one, so each
// test process walks its own range.
let nextPort = 30000 + ((process.pid * 37) % 20000);
async function ownPort() {
  for (;;) {
    const port = nextPort++;
    if (!(await portInUse(port))) return port;
  }
}

export function freshHome() {
  const dir = tempDir('lcc-install-');
  const root = join(dir, 'shared');
  mkdirSync(root);
  writeFileSync(join(root, 'hello.txt'), 'hello from the shared folder\n');
  return { dir, root, app: join(dir, 'app') };
}

export { tempDir };
