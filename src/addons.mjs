// @ts-check
// Add-ons: extra tools and rules from folders the owner names in the config. See docs/extending.md.
//
// An add-on is a folder with an index.mjs whose default export is a function. It gets { z } (zod, for
// input schemas) and returns { tools, rules }. Add-ons are code the owner chose to run with the
// bridge's own rights, so one that fails to load stops the server: a rule that silently went missing
// would be worse than a server that says why it did not start.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ruleSchema } from './config.mjs';
import { expandHome } from './paths.mjs';

const NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;

/**
 * @typedef {object} Loaded
 * @property {import('./tools/index.mjs').Tool[]} tools
 * @property {import('./rules.mjs').Rule[]} rules
 * @property {{ folder: string, tools: string[], rules: string[] }[]} loaded
 */

/**
 * @param {string[]} folders      as written in the config
 * @param {string[]} [reserved]   tool names an add-on may not take
 * @returns {Promise<Loaded>}
 */
export async function loadAddons(folders, reserved = []) {
  /** @type {Loaded} */
  const result = { tools: [], rules: [], loaded: [] };
  const taken = new Set(reserved);
  for (const written of folders) {
    const folder = path.resolve(expandHome(written));
    const entry = path.join(folder, 'index.mjs');
    /** @param {string} why */
    const bad = (why) => new Error(`Add-on ${written}: ${why}`);
    if (!existsSync(entry)) throw bad(`no index.mjs in ${folder}`);
    /** @type {any} */
    let mod;
    try {
      mod = await import(pathToFileURL(entry).href);
    } catch (e) {
      throw bad(`index.mjs did not load: ${e instanceof Error ? e.message : e}`);
    }
    const made = typeof mod.default === 'function' ? await mod.default({ z }) : mod.default;
    if (!made || typeof made !== 'object') throw bad('the default export must be a function that returns { tools, rules }');
    const names = { folder, tools: /** @type {string[]} */ ([]), rules: /** @type {string[]} */ ([]) };
    for (const tool of made.tools || []) {
      if (!NAME_RE.test(String(tool?.name))) throw bad(`tool name "${tool?.name}" must be lower case letters, digits and _`);
      if (taken.has(tool.name)) throw bad(`the tool name "${tool.name}" is already taken`);
      if (typeof tool.handler !== 'function') throw bad(`tool "${tool.name}" has no handler function`);
      taken.add(tool.name);
      result.tools.push({
        name: tool.name,
        title: String(tool.title || tool.name),
        description: String(tool.description || ''),
        inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {},
        annotations: tool.annotations,
        handler: tool.handler,
      });
      names.tools.push(tool.name);
    }
    for (const rule of made.rules || []) {
      const parsed = ruleSchema.safeParse(rule);
      if (!parsed.success) throw bad(`rule ${JSON.stringify(rule?.name)} is not valid: ${parsed.error.issues[0].message}`);
      try {
        new RegExp(parsed.data.match, 'i');
      } catch {
        throw bad(`rule "${parsed.data.name}" has a pattern that does not compile`);
      }
      result.rules.push(parsed.data);
      names.rules.push(parsed.data.name);
    }
    result.loaded.push(names);
  }
  return result;
}
