#!/usr/bin/env node
// A stand-in for cloudflared and ngrok in tests. It prints a public address the way the real
// program does, then stays open until it is ended. FAKE_TUNNEL_SILENT=1 makes it never print one.
const argv = process.argv.slice(2);
const target = argv.find((a) => /^http:\/\/127\.0\.0\.1:\d+$/.test(a));
const port = target ? target.split(':').pop() : argv.find((a) => /^\d+$/.test(a));
const ngrok = argv[0] === 'http';
process.stderr.write('stand-in tunnel: connecting\n');
if (!process.env.FAKE_TUNNEL_SILENT) {
  setTimeout(() => {
    if (ngrok) process.stdout.write(`${JSON.stringify({ lvl: 'info', msg: 'started tunnel', url: `https://lcc-${port}.ngrok-free.app` })}\n`);
    else process.stderr.write(`INF |  https://lcc-${port}.trycloudflare.com  |\n`);
  }, 150);
}
setInterval(() => {}, 1000);
process.on('SIGTERM', () => process.exit(0));
