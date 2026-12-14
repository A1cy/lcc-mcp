#!/usr/bin/env node
// @ts-check
import { readFileSync } from 'node:fs';

/** @type {{ version: string }} */
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/**
 * Each command lives in its own module and is loaded only when asked for, so `--version` and `help`
 * stay instant.
 * @type {Record<string, { summary: string, load: () => Promise<{ run: (args: string[]) => Promise<number> | number }> }>}
 */
const COMMANDS = {
  init: { summary: 'Set up this computer: tunnel, folders, service, owner key', load: () => import('../src/cli/init.mjs') },
  doctor: { summary: 'Check every link and print the fix for each broken one', load: () => import('../src/cli/doctor.mjs') },
  canary: { summary: 'Prove the safe defaults hold on this computer', load: () => import('../src/cli/canary.mjs') },
  off: { summary: 'Refuse every call from Claude until "on"', load: () => import('../src/cli/manage.mjs').then((m) => ({ run: m.off })) },
  on: { summary: 'Accept calls again', load: () => import('../src/cli/manage.mjs').then((m) => ({ run: m.on })) },
  restart: { summary: 'Start the service again, after a config change', load: () => import('../src/cli/manage.mjs').then((m) => ({ run: m.restart })) },
  rotate: { summary: 'Make a new owner key and drop every token', load: () => import('../src/cli/manage.mjs').then((m) => ({ run: m.rotate })) },
  uninstall: { summary: 'Remove the service, the config and the keys', load: () => import('../src/cli/manage.mjs').then((m) => ({ run: m.uninstall })) },
  serve: { summary: 'Run the server in the foreground', load: () => import('../src/cli/serve.mjs') },
  supervise: { summary: 'Run the server and the tunnel and keep both alive (the service runs this)', load: () => import('../src/cli/supervise.mjs') },
  stdio: { summary: 'Speak MCP on stdin and stdout, for a local client or a directory that inspects the tools', load: () => import('../src/cli/stdio.mjs') },
};

function help() {
  const lines = [
    `lcc-mcp ${pkg.version}`,
    'Local Cloud Claude: let Claude Duet work on your own machine through a tunnel you own.',
    '',
    'Usage: lcc-mcp <command> [options]',
    '',
    ...Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(10)} ${c.summary}`),
    '  help       Show this text',
    '  --version  Print the version',
  ];
  console.log(lines.join('\n'));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(pkg.version);
    return 0;
  }
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    help();
    return 0;
  }
  const entry = COMMANDS[command];
  if (!entry) {
    console.error(`lcc-mcp: unknown command "${command}". Run "lcc-mcp help".`);
    return 2;
  }
  // Asking for help never runs the command. init prints its own, longer text.
  if (command !== 'init' && (args.includes('--help') || args.includes('-h'))) {
    console.log(`lcc-mcp ${command}: ${entry.summary}`);
    console.log('Run "lcc-mcp help" for every command.');
    return 0;
  }
  const mod = await entry.load();
  return await mod.run(args);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(`lcc-mcp: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
