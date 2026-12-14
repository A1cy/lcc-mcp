// @ts-check
// Small JSON file state: the owner key hash, OAuth clients, codes and tokens, the off switch and the
// audit log. Everything sits in the per-system app folder with owner-only file modes where the
// system has them.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

/** @param {number} [n] */
export const rand = (n = 32) => randomBytes(n).toString('base64url');

/** @param {string} s */
export const sha = (s) => createHash('sha256').update(String(s)).digest('hex');

/**
 * Constant time string compare.
 * @param {string} a
 * @param {string} b
 */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/** @typedef {ReturnType<typeof createStore>} Store */

/**
 * @param {import('./paths.mjs').AppPaths} paths
 */
export function createStore(paths) {
  mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.logDir, { recursive: true, mode: 0o700 });

  /**
   * @template T
   * @param {string} name
   * @param {T} fallback
   * @returns {T}
   */
  function readJson(name, fallback) {
    const p = join(paths.stateDir, name);
    if (!existsSync(p)) return fallback;
    try {
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      return fallback;
    }
  }

  /**
   * Write through a temp file so a crash never leaves half a file.
   * @param {string} name
   * @param {unknown} value
   */
  function writeJson(name, value) {
    const p = join(paths.stateDir, name);
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(tmp, p);
  }

  /** True once an owner key exists. */
  function hasOwnerKey() {
    return Boolean(readJson('owner.json', /** @type {{ hash?: string } | null} */ (null))?.hash);
  }

  /**
   * Make a new owner key and return it. Only its hash is stored, so this return value is the one
   * and only time the key can be shown. Every token issued under the old key is dropped.
   */
  function newOwnerKey() {
    const key = `lcc_${rand(24)}`;
    writeJson('owner.json', { hash: sha(key), created: new Date().toISOString() });
    writeJson('tokens.json', { access: {}, refresh: {} });
    writeJson('codes.json', {});
    writeJson('lock.json', { fails: 0, until: 0 });
    return key;
  }

  /** @param {string} candidate */
  function checkOwnerKey(candidate) {
    const owner = readJson('owner.json', /** @type {{ hash?: string } | null} */ (null));
    if (!owner?.hash || !candidate) return false;
    return safeEqual(sha(candidate), owner.hash);
  }

  function isOff() {
    return existsSync(paths.offFile);
  }

  /** @param {boolean} off */
  function setOff(off) {
    if (off) writeFileSync(paths.offFile, `${new Date().toISOString()}\n`, { mode: 0o600 });
    else rmSync(paths.offFile, { force: true });
  }

  /**
   * One line per call in the audit log.
   * @param {Record<string, unknown>} row
   */
  function logCall(row) {
    try {
      if (existsSync(paths.callsLog) && statSync(paths.callsLog).size > LOG_ROTATE_BYTES) {
        renameSync(paths.callsLog, paths.callsLog.replace(/\.jsonl$/, '.1.jsonl'));
      }
      appendFileSync(paths.callsLog, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
    } catch {
      // A full disk must not take the server down with it.
    }
  }

  return { paths, readJson, writeJson, hasOwnerKey, newOwnerKey, checkOwnerKey, isOff, setOff, logCall };
}
