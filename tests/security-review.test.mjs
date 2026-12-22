// @ts-check
// One test per hole found in the December 2026 security review. Each one failed on 0.1.0.
// The command lines in here are only matched as text. None of them is ever run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { REUSE_LEEWAY_SECONDS, createAuth } from '../src/auth.mjs';
import { parseConfig, saveConfig } from '../src/config.mjs';
import { STARTER_RULES, SUPERSEDED, checkRules } from '../src/rules.mjs';
import { freePort } from '../src/server.mjs';
import { sessionArgs, sessionSettings } from '../src/sessions/dispatch.mjs';
import { decide } from '../src/sessions/fence-hook.mjs';
import { outsideMention } from '../src/sessions/mentions.mjs';
import { sha } from '../src/store.mjs';
import { sandbox } from './helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/lcc-mcp.mjs', import.meta.url));
// Windows needs a special right to make a link, and has no names that end in a space.
const WIN = process.platform === 'win32';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

/** One raw request, because fetch tidies the address before it sends it. @param {number} port @param {string} target @returns {Promise<string>} */
function raw(port, target) {
  return new Promise((resolve) => {
    let got = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
    s.setTimeout(5000, () => s.destroy());
    s.on('data', (d) => (got += d));
    s.on('error', () => {});
    s.on('close', () => resolve(got.split('\r\n')[0]));
  });
}

test('SR-1: a request address that does not parse gets a 400 and the server stays up', async () => {
  const box = sandbox();
  box.store.newOwnerKey();
  const port = await freePort();
  saveConfig(box.paths, parseConfig({ publicBase: `http://127.0.0.1:${port}`, port, roots: [box.root] }));
  // The real command in its own process: the hole ended the process, so nothing less shows it.
  const child = spawn(process.execPath, [BIN, 'serve'], { env: { ...process.env, LCC_MCP_HOME: join(box.dir, 'app') }, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the server did not start')), 15_000);
      child.stdout.on('data', (d) => {
        if (!String(d).includes('listening')) return;
        clearTimeout(timer);
        resolve(undefined);
      });
    });
    assert.match(await raw(port, '//'), /^HTTP\/1\.1 400 /);
    assert.match(await raw(port, '/health'), /^HTTP\/1\.1 200 /, 'the next request is answered');
    assert.match(await raw(port, '/authorize?client_id=constructor'), /^HTTP\/1\.1 400 /, 'SR-6');
    for (const where of ['authorize', 'token', 'register']) {
      const odd = { toString: 1, valueOf: 1 };
      const r = await fetch(`http://127.0.0.1:${port}/${where}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: odd, redirect_uris: [odd], grant_type: 'refresh_token', refresh_token: odd, client_name: odd }),
      });
      assert.equal(r.status, 400, `SR-6: a field that is not text, sent to /${where}`);
    }
    assert.equal(child.exitCode, null);
  } finally {
    child.kill();
  }
});

/** @param {unknown} rule */
function gitAndSessions(rule) {
  const box = sandbox();
  const outside = join(box.dir, 'outside.txt');
  writeFileSync(outside, 'outside\n');
  writeFileSync(join(box.root, 'inside.txt'), 'inside\n');
  writeFileSync(join(box.root, 'credentials.json'), '{}\n');
  writeFileSync(join(box.root, 'payroll.csv'), 'x\n');
  const rules = [...STARTER_RULES, ...(rule ? [/** @type {import('../src/rules.mjs').Rule} */ (rule)] : [])];
  const fence = { roots: [box.root], denied: [box.paths.configDir, box.paths.stateDir], rules };
  /** @param {string} tool @param {Record<string, unknown>} input */
  const allows = (tool, input) => decide({ tool_name: tool, tool_input: input, cwd: box.root }, fence).allow;
  /** @param {string} prompt */
  const mention = (prompt) => outsideMention(prompt, box.root, fence.roots, fence.denied, rules) !== null;
  return { ...box, outside, allows, mention };
}

test('SR-2: an @ name with white space after its quote is read the way Claude Code reads it', () => {
  const { root, outside, mention } = gitAndSessions(null);
  for (const p of [`@"\n${outside}"`, `@" ${outside}"`, `@"\t${outside} "`, `@"\u00a0${outside}"`, `@" ../outside.txt"`, `@"a @${outside}"`, `@'a @${outside}'`]) {
    assert.equal(mention(`see ${p} please`), true, JSON.stringify(p));
  }
  assert.equal(mention(`see @"${'/.'.repeat(4000)}${outside}"`), true, 'a very long spelling');
  const started = Date.now();
  assert.equal(mention(`${'@'.repeat(4000)} `.repeat(500)), true, 'a prompt made of @ signs is refused');
  assert.ok(Date.now() - started < 10_000, 'and does not hold the server up');
  if (!WIN) symlinkSync(outside, join(root, 'link'));
  if (!WIN) for (const p of ['@link%', '@link\u0645', '@link\u00e9%']) assert.equal(mention(`see ${p} please`), true, `${p}: Claude Code ends a name at its last plain letter`);
  for (const p of ['@"inside.txt"', `@"${join(root, 'inside.txt')}"`, '@types/node and @"a b"', 'a@b, c@d']) assert.equal(mention(p), false, p);
});

test('SR-3: a path that starts with white space is judged as the path Claude Code opens', () => {
  const { root, dir, outside, allows } = gitAndSessions(null);
  for (const lead of [' ', '\n', '\t', '\u00a0']) {
    assert.equal(allows('Grep', { pattern: 'x', path: `${lead}${dir}` }), false, JSON.stringify(lead));
    assert.equal(allows('Glob', { pattern: '*', path: `${lead}${dir}` }), false, JSON.stringify(lead));
    assert.equal(allows('Glob', { pattern: `${lead}${dir}/*` }), false, JSON.stringify(lead));
    assert.equal(allows('Read', { file_path: `${lead}${outside}` }), false, JSON.stringify(lead));
  }
  assert.equal(allows('Grep', { pattern: 'x', path: ' ..' }), false, 'a relative one');
  for (const p of [' ../*', '../*', 'a.txt ../*', '!../*', '{a,../*}']) {
    assert.equal(allows('Glob', { pattern: p }), false, p);
    assert.equal(allows('Grep', { pattern: 'x', glob: p }), false, p);
  }
  if (!WIN) {
    symlinkSync(outside, join(root, 'notes '));
    writeFileSync(join(root, 'notes'), 'inside\n');
    assert.equal(allows('Read', { file_path: 'notes ' }), false, 'the name with its space is looked at too');
  }
  // A shared folder can hold a decoy with the very name the spelling has before it is trimmed.
  if (!WIN) mkdirSync(join(root, ' ', dir), { recursive: true });
  assert.equal(allows('Grep', { pattern: 'x', path: ` ${dir}` }), false, 'with a decoy in place');
  assert.equal(allows('Grep', { pattern: 'x', path: root }), true);
  assert.equal(allows('Read', { file_path: 'inside.txt' }), true);
});

test('SR-3: a name the fence cannot find is refused, since it cannot say what would be opened', () => {
  const { root, allows } = gitAndSessions(null);
  assert.equal(allows('Read', { file_path: join(root, 'not-there.txt') }), false);
  assert.equal(allows('Grep', { pattern: 'x', path: 'not-there' }), false);
});

test('SR-3: a file whose accents are stored as separate marks can still be read', { skip: process.platform === 'darwin' }, () => {
  const { root, dir, allows, mention } = gitAndSessions(null);
  const name = 'cafe\u0301.txt';
  writeFileSync(join(root, name), 'inside\n');
  assert.equal(allows('Read', { file_path: join(root, name) }), true);
  assert.equal(mention(`see @${name}`), false);
  // The composed name exists too and leads outside, so the pair is refused.
  if (!WIN) {
    symlinkSync(join(dir, 'outside.txt'), join(root, name.normalize('NFC')));
    assert.equal(allows('Read', { file_path: join(root, name) }), false);
    assert.equal(mention(`see @${name}`), true);
  }

  const shared = join(dir, 're\u0301sume\u0301');
  mkdirSync(shared);
  writeFileSync(join(shared, 'a.txt'), 'inside\n');
  assert.deepEqual(decide({ tool_name: 'Read', tool_input: { file_path: 'a.txt' }, cwd: shared }, { roots: [shared], denied: [] }), { allow: true });
});

test("SR-4: a dispatched session loads none of the owner's skills or commands", () => {
  assert.ok(sessionArgs('id', 'settings.json').includes('--disable-slash-commands'));
});

test('SR-5: a refresh token used twice ends every token that came from the same sign in', () => {
  const box = sandbox();
  const key = box.store.newOwnerKey();
  let clock = 1_800_000_000;
  const auth = createAuth({ store: box.store, publicBase: 'https://bridge.example.com', now: () => clock });
  const signIn = (client_id = String(auth.register({ redirect_uris: [CALLBACK] }).json.client_id)) => {
    const verifier = 'v'.repeat(43);
    const r = auth.approve({ client_id, redirect_uri: CALLBACK, owner_key: key, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    assert.ok('redirect' in r);
    const form = { grant_type: 'authorization_code', code: String(new URL(r.redirect).searchParams.get('code')), client_id, redirect_uri: CALLBACK, code_verifier: verifier };
    return { client_id, form, json: /** @type {Record<string, string>} */ (auth.token(form).json) };
  };
  /** @param {string} refresh_token @param {string} [client_id] */
  const refresh = (refresh_token, client_id) => auth.token({ grant_type: 'refresh_token', refresh_token, client_id });

  const other = signIn();
  const owner = signIn();
  const thief = refresh(owner.json.refresh_token);
  assert.equal(thief.status, 200, 'the first use of a copied token cannot be told from the real one');

  // Two requests at the same moment are a client that raced itself, so nothing is ended yet.
  assert.equal(refresh(owner.json.refresh_token).status, 400);
  assert.equal(auth.checkBearer(`Bearer ${thief.json.access_token}`), true);

  clock += REUSE_LEEWAY_SECONDS + 1;
  assert.equal(refresh(owner.json.refresh_token).status, 400);
  assert.equal(auth.checkBearer(`Bearer ${thief.json.access_token}`), false, 'the copy is out');
  assert.equal(refresh(String(thief.json.refresh_token)).status, 400, 'and cannot come back');
  assert.equal(auth.checkBearer(`Bearer ${other.json.access_token}`), true, 'another sign in is not touched');

  // The same for a code that is used twice.
  const again = signIn();
  clock += REUSE_LEEWAY_SECONDS + 1;
  assert.equal(auth.token(again.form).status, 400);
  assert.equal(auth.checkBearer(`Bearer ${again.json.access_token}`), false);

  // The owner signs in again on the same connector. Nothing older from it lives on, seen reused or not.
  const first = signIn();
  const copy = refresh(first.json.refresh_token);
  assert.equal(copy.status, 200);
  signIn(first.client_id);
  assert.equal(auth.checkBearer(`Bearer ${copy.json.access_token}`), false);
  assert.equal(refresh(String(copy.json.refresh_token)).status, 400);

  // A spent code or token shown by another client ends nothing.
  const kept = signIn();
  const next = refresh(kept.json.refresh_token, kept.client_id);
  clock += REUSE_LEEWAY_SECONDS + 1;
  assert.equal(auth.token({ ...kept.form, client_id: 'someone-else' }).status, 400);
  assert.equal(auth.token({ grant_type: 'authorization_code', code: kept.form.code }).status, 400);
  assert.equal(refresh(kept.json.refresh_token, 'someone-else').status, 400);
  assert.equal(auth.checkBearer(`Bearer ${next.json.access_token}`), true);

  // Refreshing a copy many times over does not make the bridge forget the token it came from.
  const victim = signIn();
  let last = victim.json.refresh_token;
  /** @type {ReturnType<typeof refresh>} */
  let r = refresh(last);
  for (let i = 0; i < 300; i++) {
    clock += 1;
    last = String(r.json.refresh_token);
    r = refresh(last);
    assert.equal(r.status, 200);
  }
  clock += REUSE_LEEWAY_SECONDS + 1;
  assert.equal(auth.checkBearer(`Bearer ${r.json.access_token}`), true);
  assert.equal(refresh(victim.json.refresh_token).status, 400);
  assert.equal(auth.checkBearer(`Bearer ${r.json.access_token}`), false);
  assert.equal(refresh(String(r.json.refresh_token)).status, 400);

  // The same for a token that 0.1.0 wrote, which does not say what sign in it is from.
  const tokens = /** @type {any} */ (box.store.readJson('tokens.json', {}));
  tokens.refresh[sha('from-0-1-0')] = { client_id: 'old', exp: clock + 90 * 24 * 3600 };
  box.store.writeJson('tokens.json', tokens);
  const upgraded = refresh('from-0-1-0');
  assert.equal(upgraded.status, 200);
  clock += 24 * 3600;
  const later = refresh(String(upgraded.json.refresh_token));
  assert.equal(refresh('from-0-1-0').status, 400);
  assert.equal(auth.checkBearer(`Bearer ${later.json.access_token}`), false);

  // The list of spent tokens stays short.
  signIn();
  const { used } = /** @type {{ used: object }} */ (box.store.readJson('tokens.json', { used: {} }));
  assert.ok(Object.keys(used).length < 10, String(Object.keys(used).length));

  // A refresh token belongs to one client, and a refusal does not use it up.
  const own = signIn();
  assert.equal(refresh(own.json.refresh_token, 'someone-else').status, 400);
  assert.equal(refresh(own.json.refresh_token, own.client_id).status, 200);
});

test('SR-6: a client id that is a built in object name is an unknown client', () => {
  const box = sandbox();
  const auth = createAuth({ store: box.store, publicBase: 'https://bridge.example.com' });
  for (const client_id of ['constructor', '__proto__', 'toString']) {
    assert.equal(auth.validateAuthorize({ client_id, redirect_uri: CALLBACK, code_challenge: 'x', code_challenge_method: 'S256' }), 'unknown client_id');
  }
});

test('SR-7: a rule that guards read_file guards a dispatched session too', () => {
  const { root, paths, allows, mention } = gitAndSessions({ name: 'payroll', match: 'payroll', action: 'refuse', tools: ['read_file'] });
  for (const name of ['credentials.json', 'payroll.csv']) {
    assert.equal(allows('Read', { file_path: join(root, name) }), false, name);
    assert.equal(allows('Grep', { pattern: 'x', path: name }), false, name);
    assert.equal(mention(`see @${name}`), true, name);
  }
  for (const glob of ['payroll.csv', 'credentials.json', '*.txt payroll.csv', '{a.txt,payroll.csv}', ' payroll.csv', '**/payroll.csv', '.ssh/config']) {
    assert.equal(allows('Grep', { pattern: '.', path: root, glob, output_mode: 'content' }), false, glob);
  }
  assert.equal(allows('Grep', { pattern: '.', path: root, glob: '*.{ts,tsx}' }), true);
  assert.equal(allows('Read', { file_path: join(root, 'inside.txt') }), true);
  // A search over a whole folder is filtered by Claude Code, from this list.
  const deny = sessionSettings(paths).permissions.deny;
  for (const glob of ['**/credentials.json', '**/credentials', '**/.pgpass', '**/.netrc', '**/.npmrc', '**/*.p12', '**/*.pfx', '**/id_ecdsa', '**/id_dsa', '**/.ssh/**', '**/.aws/**', '**/.gnupg/**']) assert.ok(deny.includes(`Read(${glob})`), glob);
});

test('SR-8: common spellings of a push to main, a forced push and a recursive delete are refused', () => {
  /** @param {string} text */
  const hit = (text) => checkRules(STARTER_RULES, 'shell', text)?.name ?? null;
  for (const c of ['git -C app push origin main', 'git --no-pager push origin main', 'git -c a.b=c push', 'git --git-dir x/.git push origin main', 'git push origin \\\n main', 'git -C "my app" push origin main', "git -c user.name='A B' push origin main", 'git --config-env a=b push origin main']) assert.equal(hit(c), 'push-to-main', c);
  for (const c of ['git push origin +work', 'git -C app push --force origin work', 'git push -uf origin work', 'git push origin "+work"']) assert.equal(hit(c), 'force-push', c);
  for (const c of ['rm -f -r build', 'rm build -rf', 'rm --force --recursive build', 'rm -r\\\nf build', 'git -C app clean -fdx', 'git clean -d -f', 'rd /q /s build', 'rd /q/s build', 'rd /s/q build', 'del /f /s /q build', 'Remove-Item build -r', 'rm "-rf" build']) assert.equal(hit(c), 'recursive-delete', c);
  for (const c of ['git -C app push origin feature/login', 'git -C app status', 'rm -f notes.txt', 'rm notes.txt && ls -r', 'rm a-r.txt', 'git clean -n', 'git log --grep push',
    'docker run --rm -v a:/w python pip install -r requirements.txt', 'docker run --rm alpine ls -r', 'git push origin work && chmod +x deploy.sh', 'git push origin work; ps -ef', 'rmdir /srv/old']) assert.equal(hit(c), null, c);
  for (const s of ['rm ', 'rm -', 'git clean ', 'git push ', 'git push a ', 'git -C ', 'git -c "', "git -c '", 'git -c a"b" ', 'rd ', 'Remove-Item ', '-C ', '--a=b ', 'a"b"']) {
    const lap = Date.now();
    hit(`git ${s.repeat(Math.ceil(100_000 / s.length))}x`);
    assert.ok(Date.now() - lap < 5000, `100 KB of ${JSON.stringify(s)} took ${Date.now() - lap} ms`);
  }
});

test('SR-8: a config saved by 0.1.0 gets the new patterns, and a rule the owner changed is left alone', () => {
  const old = Object.entries(SUPERSEDED).map(([name, match]) => ({ name, match, action: 'refuse' }));
  assert.equal(old.length, 3);
  const mine = { name: 'force-push', match: 'my own', action: 'refuse' };
  const { rules } = parseConfig({ publicBase: 'https://bridge.example.com', rules: [...old, mine] });
  for (const { name } of old) assert.equal(rules.find((r) => r.name === name)?.match, STARTER_RULES.find((r) => r.name === name)?.match, name);
  assert.equal(rules[3].match, 'my own');
});
