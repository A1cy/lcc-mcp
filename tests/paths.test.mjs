// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { appPaths, expandHome, isInside } from '../src/paths.mjs';

const H = ['', 'home', 'user'].join('/');

test('Linux keeps config and state in the XDG folders', () => {
  const p = appPaths({}, 'linux', H);
  assert.equal(p.configFile, `${H}/.config/lcc-mcp/config.json`);
  assert.equal(p.stateDir, `${H}/.local/state/lcc-mcp`);
  assert.equal(p.callsLog, `${H}/.local/state/lcc-mcp/logs/calls.jsonl`);
});

test('XDG variables are honoured', () => {
  const p = appPaths({ XDG_CONFIG_HOME: '/c', XDG_STATE_HOME: '/s' }, 'linux', H);
  assert.equal(p.configDir, '/c/lcc-mcp');
  assert.equal(p.stateDir, '/s/lcc-mcp');
});

test('macOS uses Application Support', () => {
  const mac = ['', 'Users', 'user'].join('/');
  const p = appPaths({}, 'darwin', mac);
  assert.equal(p.configDir, `${mac}/Library/Application Support/lcc-mcp`);
  assert.equal(p.offFile, `${mac}/Library/Application Support/lcc-mcp/state/OFF`);
});

test('Windows uses APPDATA with backslashes', () => {
  const appdata = ['C:', 'Users', 'user', 'AppData', 'Roaming'].join('\\');
  const p = appPaths({ APPDATA: appdata }, 'win32', ['C:', 'Users', 'user'].join('\\'));
  assert.equal(p.configFile, `${appdata}\\lcc-mcp\\config.json`);
  assert.equal(p.stateDir, `${appdata}\\lcc-mcp\\state`);
});

test('LCC_MCP_HOME puts everything under one folder', () => {
  const p = appPaths({ LCC_MCP_HOME: '/tmp/x' }, 'linux', H);
  assert.equal(p.configFile, '/tmp/x/config.json');
  assert.equal(p.stateDir, '/tmp/x/state');
});

test('~ expands with either slash', () => {
  assert.equal(expandHome('~', H), H);
  assert.equal(expandHome('~/code', H), path.join(H, 'code'));
  assert.equal(expandHome('~\\code', H), path.join(H, 'code'));
  assert.equal(expandHome('/abs/~/x', H), '/abs/~/x');
});

test('isInside: posix', () => {
  assert.equal(isInside('/a/b', '/a/b', path.posix), true);
  assert.equal(isInside('/a/b', '/a/b/c/d', path.posix), true);
  assert.equal(isInside('/a/b', '/a/bc', path.posix), false);
  assert.equal(isInside('/a/b', '/a', path.posix), false);
  assert.equal(isInside('/a/b', '/a/b/../c', path.posix), false);
});

test('isInside: Windows paths, case and drive letters', () => {
  const w = path.win32;
  assert.equal(isInside('C:\\Code', 'c:\\code\\app\\x.txt', w), true);
  assert.equal(isInside('C:\\Code', 'C:\\Codex', w), false);
  assert.equal(isInside('C:\\Code', 'D:\\Code\\x', w), false);
  assert.equal(isInside('C:\\Code', 'C:\\Code\\..\\Windows', w), false);
});

test('isInside: a child whose name starts with two dots is still inside', () => {
  assert.equal(isInside('/a/b', '/a/b/..cache/x', path.posix, false), true);
});

test('isInside: case is exact unless the caller asks for the loose comparison', () => {
  assert.equal(isInside('/Users/user/Code', '/Users/user/code/x.txt', path.posix), false);
  assert.equal(isInside('/Users/user/Library/Application Support/lcc-mcp', '/Users/user/Library/Application Support/LCC-MCP/state/owner.json', path.posix, true), true);
  assert.equal(isInside('/Users/user/Library/Application Support/lcc-mcp', '/Users/user/Library/Application Support/LCC-MCP/state/owner.json', path.posix, false), false);
});
