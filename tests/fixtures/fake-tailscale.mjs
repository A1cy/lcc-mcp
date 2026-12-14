#!/usr/bin/env node
// A stand-in for the tailscale command in tests. Routes are kept in the file FAKE_TS_STATE names.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const file = process.env.FAKE_TS_STATE || '';
const routes = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const save = () => file && writeFileSync(file, JSON.stringify(routes));
/** @param {string} name */
const flag = (name) => argv[argv.indexOf(name) + 1];

if (argv[0] === 'status' && argv.includes('--json')) {
  console.log(JSON.stringify({ BackendState: process.env.FAKE_TS_DOWN ? 'Stopped' : 'Running', Self: { DNSName: 'box.tailnet-example.ts.net.' } }));
} else if (argv[0] === 'funnel' && argv[1] === 'status') {
  console.log('https://box.tailnet-example.ts.net (Funnel on)');
  for (const [p, target] of Object.entries(routes)) console.log(`|-- ${p} proxy ${target}`);
} else if (argv[0] === 'funnel' && argv.at(-1) === 'off') {
  delete routes[flag('--set-path')];
  save();
} else if (argv[0] === 'funnel' && argv.includes('--bg')) {
  routes[flag('--set-path')] = argv.at(-1);
  save();
  console.log('Available on the internet');
} else {
  console.error(`fake-tailscale: unexpected arguments ${argv.join(' ')}`);
  process.exit(2);
}
