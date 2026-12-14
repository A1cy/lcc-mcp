// @ts-check
// The tool list. Built once per server from the config, so a tool that is off is not even listed.
import { readFileTool } from './read-file.mjs';
import { sessionTools } from './sessions.mjs';
import { shellTool } from './shell.mjs';
import { statusTool } from './status.mjs';

/**
 * @typedef {object} ToolContext
 * @property {string} ip
 */

/**
 * @typedef {object} Tool
 * @property {string} name
 * @property {string} title
 * @property {string} description
 * @property {Record<string, import('zod').ZodType>} inputSchema
 * @property {Record<string, boolean>} [annotations]
 * @property {(args: any, ctx: ToolContext) => unknown | Promise<unknown>} handler  returns a plain object. ok:false marks a refusal or failure
 */

export const BUILT_IN = ['read_file', 'status', 'shell', 'dispatch_session', 'read_session'];

/**
 * @param {object} deps
 * @param {import('../config.mjs').Config} deps.config   with add-on rules already merged in
 * @param {import('../store.mjs').Store} deps.store
 * @param {import('../sessions/dispatch.mjs').Sessions} deps.sessions
 * @param {string} deps.version
 * @param {number} deps.startedAt
 * @param {Tool[]} [deps.extra]        tools from add-ons
 * @param {string[]} [deps.alsoDeny]   more folders read_file must never open
 * @returns {Tool[]}
 */
export function buildTools({ config, store, sessions, version, startedAt, extra = [], alsoDeny = [] }) {
  return [
    readFileTool(config, store.paths, alsoDeny),
    statusTool(config, store, { version, startedAt, sessions: () => sessions.counts(), addons: extra.map((t) => t.name) }),
    shellTool(config, store.paths),
    ...sessionTools(config, sessions),
    ...extra,
  ];
}
