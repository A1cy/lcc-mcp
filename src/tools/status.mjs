// @ts-check
// status: health and system numbers, from node:os only so it reads the same on every system.
import os from 'node:os';

/**
 * @param {import('../config.mjs').Config} config
 * @param {import('../store.mjs').Store} store
 * @param {{ version: string, startedAt: number, sessions?: () => { running: number, total: number }, addons?: string[] }} info
 * @returns {import('./index.mjs').Tool}
 */
export function statusTool(config, store, info) {
  return {
    name: 'status',
    title: 'Computer status',
    description:
      'Health of the bridge and of the computer it runs on: version, uptime, the off switch, which folders are shared, whether the shell is on, ' +
      'dispatched sessions, and system numbers (platform, CPU count, load, memory).',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler() {
      const sessions = info.sessions ? info.sessions() : { running: 0, total: 0 };
      const mb = (/** @type {number} */ n) => Math.round(n / 1048576);
      return {
        ok: true,
        name: 'lcc-mcp',
        version: info.version,
        uptime_seconds: Math.round((Date.now() - info.startedAt) / 1000),
        off_switch: store.isOff(),
        shared_folders: config.roots,
        shell: config.shell.enabled ? { enabled: true, program: config.shell.program } : { enabled: false },
        rules: config.rules.map((r) => r.name),
        addon_tools: info.addons || [],
        sessions: { running: sessions.running, dispatched: sessions.total, max: config.dispatch.maxSessions },
        system: {
          platform: os.platform(),
          release: os.release(),
          arch: os.arch(),
          hostname: os.hostname(),
          node: process.version,
          cpus: os.cpus().length,
          load: os.loadavg().map((n) => Math.round(n * 100) / 100),
          memory_total_mb: mb(os.totalmem()),
          memory_free_mb: mb(os.freemem()),
          system_uptime_seconds: Math.round(os.uptime()),
        },
      };
    },
  };
}
