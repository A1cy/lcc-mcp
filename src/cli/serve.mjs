// @ts-check
import { loadAddons } from '../addons.mjs';
import { loadConfig } from '../config.mjs';
import { appPaths } from '../paths.mjs';
import { createApp, listen } from '../server.mjs';
import { createStore } from '../store.mjs';
import { BUILT_IN } from '../tools/index.mjs';
import { VERSION } from '../version.mjs';

/**
 * Run the server in the foreground. The service that `init` registers runs exactly this.
 * @param {string[]} _args
 * @returns {Promise<number>}
 */
export async function run(_args) {
  const paths = appPaths();
  const loaded = loadConfig(paths);
  // The supervisor passes the live tunnel address when it differs from the one in the config file.
  const config = process.env.LCC_MCP_PUBLIC_BASE ? { ...loaded, publicBase: process.env.LCC_MCP_PUBLIC_BASE.replace(/\/+$/, '') } : loaded;
  const store = createStore(paths);
  const port = Number(process.env.LCC_MCP_PORT || config.port);
  const addons = await loadAddons(config.addons, BUILT_IN);
  const { server, sessions } = createApp({ store, config, version: VERSION, addons });
  sessions.recover();
  try {
    await listen(server, port);
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === 'EADDRINUSE') {
      console.error(`lcc-mcp: port ${port} is already in use. Change "port" in ${paths.configFile}, or run "lcc-mcp doctor".`);
      return 1;
    }
    throw e;
  }
  console.log(`lcc-mcp ${VERSION} listening on http://127.0.0.1:${port}, published as ${config.publicBase}`);
  for (const a of addons.loaded) console.log(`Add-on ${a.folder}: tools [${a.tools.join(', ')}], rules [${a.rules.join(', ')}]`);
  if (!store.hasOwnerKey()) console.log('No owner key exists yet. Run "lcc-mcp rotate" to make one.');
  return await new Promise((resolve) => {
    const stop = () => {
      sessions.stopAll();
      server.close(() => resolve(0));
      server.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
