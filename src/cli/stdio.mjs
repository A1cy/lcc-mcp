// @ts-check
// lcc-mcp stdio: the same tools over stdin and stdout, for a client on this computer and for a
// directory that starts the server to read its tool list. No tunnel, no port and no sign in: whoever
// starts this process already is the user. The fence, the rules, the off switch and the audit log
// are the same ones the HTTP server uses. Nothing but protocol messages may go to stdout.
import { existsSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadAddons } from '../addons.mjs';
import { loadConfig, parseConfig } from '../config.mjs';
import { appPaths } from '../paths.mjs';
import { createApp } from '../server.mjs';
import { createStore } from '../store.mjs';
import { BUILT_IN } from '../tools/index.mjs';
import { VERSION } from '../version.mjs';

/**
 * @param {string[]} _args
 * @returns {Promise<number>}
 */
export async function run(_args) {
  const paths = appPaths();
  // Before `init` there is no config. The defaults share no folder and keep the shell off.
  const config = existsSync(paths.configFile) ? loadConfig(paths) : parseConfig({ publicBase: 'http://127.0.0.1' });
  const store = createStore(paths);
  const addons = await loadAddons(config.addons, BUILT_IN);
  const app = createApp({ store, config, version: VERSION, addons });
  const server = app.buildServer({ ip: 'stdio' });
  const transport = new StdioServerTransport();
  return await new Promise((resolve) => {
    const stop = () => {
      app.sessions.stopAll();
      resolve(0);
    };
    transport.onclose = stop;
    process.stdin.on('end', stop);
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    server.connect(transport).catch((e) => {
      console.error(`lcc-mcp stdio: ${e instanceof Error ? e.message : String(e)}`);
      resolve(1);
    });
  });
}
