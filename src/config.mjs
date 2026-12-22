// @ts-check
// The one config file, written by `lcc-mcp init` and safe to edit by hand.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { STARTER_RULES, upgradeRules } from './rules.mjs';

export const DEFAULT_PORT = 47800;

export const ruleSchema = z.object({
  name: z.string().min(1),
  match: z.string().min(1),
  action: z.literal('refuse').default('refuse'),
  tools: z.array(z.string()).optional(),
});

export const configSchema = z.object({
  publicBase: z.string().url().refine((u) => /^https?:\/\//.test(u), 'publicBase must start with https://'),
  port: z.number().int().min(1024).max(65535).default(DEFAULT_PORT),
  roots: z.array(z.string().min(1)).default([]),
  shell: z
    .object({
      enabled: z.boolean().default(false),
      program: z.string().min(1).default(process.platform === 'win32' ? 'powershell' : 'bash'),
      timeoutSeconds: z.number().int().min(1).max(600).default(120),
    })
    .default({ enabled: false, program: process.platform === 'win32' ? 'powershell' : 'bash', timeoutSeconds: 120 }),
  rules: z.array(ruleSchema).default(STARTER_RULES),
  dispatch: z
    .object({
      wallMinutes: z.number().min(0.01).max(240).default(30),
      maxSessions: z.number().int().min(1).max(10).default(3),
      claude: z.string().min(1).default('claude'),
    })
    .default({ wallMinutes: 30, maxSessions: 3, claude: 'claude' }),
  addons: z.array(z.string().min(1)).default([]),
  tunnel: z
    .object({
      kind: z.enum(['tailscale', 'cloudflare', 'ngrok', 'none']),
      // cloudflare: the name of a named tunnel. Left out, a quick tunnel is used.
      detail: z.string().optional(),
      // tailscale: the path of the Funnel route, when the address is shared with other servers.
      path: z.string().optional(),
      // The tunnel program, when it is not on PATH under its usual name.
      program: z.string().optional(),
    })
    .optional(),
});

/** @typedef {z.infer<typeof configSchema>} Config */

/**
 * Check a raw object and fill in defaults. Throws one readable line per problem.
 * @param {unknown} raw
 * @returns {Config}
 */
export function parseConfig(raw) {
  const result = configSchema.safeParse(raw);
  if (result.success) {
    return { ...result.data, rules: upgradeRules(result.data.rules), publicBase: result.data.publicBase.replace(/\/+$/, '') };
  }
  const lines = result.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`);
  throw new Error(`The config file is not valid:\n${lines.join('\n')}`);
}

/**
 * @param {import('./paths.mjs').AppPaths} paths
 * @returns {Config}
 */
export function loadConfig(paths) {
  if (!existsSync(paths.configFile)) {
    throw new Error(`No config file at ${paths.configFile}. Run "lcc-mcp init" first.`);
  }
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(readFileSync(paths.configFile, 'utf8'));
  } catch (e) {
    throw new Error(`The config file at ${paths.configFile} is not valid JSON: ${e instanceof Error ? e.message : e}`);
  }
  return parseConfig(raw);
}

/**
 * @param {import('./paths.mjs').AppPaths} paths
 * @param {Config} config
 */
export function saveConfig(paths, config) {
  mkdirSync(dirname(paths.configFile), { recursive: true, mode: 0o700 });
  const tmp = `${paths.configFile}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, paths.configFile);
}
