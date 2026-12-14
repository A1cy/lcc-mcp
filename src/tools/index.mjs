// @ts-check
// The tool list. Built once per server from the config, so a tool that is off is not even listed.
import { readFileTool } from './read-file.mjs';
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

/**
 * @param {object} deps
 * @param {import('../config.mjs').Config} deps.config
 * @param {import('../store.mjs').Store} deps.store
 * @param {string} deps.version
 * @param {number} deps.startedAt
 * @returns {Tool[]}
 */
export function buildTools({ config, store, version, startedAt }) {
  return [readFileTool(config, store.paths), statusTool(config, store, { version, startedAt })];
}
