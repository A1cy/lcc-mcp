# lcc-mcp

**Local Cloud Claude.** Let Claude Duet work on your own computer, through a tunnel you own. No relay in the middle.

[![CI](https://github.com/A1cy/lcc-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/A1cy/lcc-mcp/actions/workflows/ci.yml)
![Node 20 or newer](https://img.shields.io/badge/node-20%2B-339933)
![MIT](https://img.shields.io/badge/license-MIT-blue)

![The install walk: the package goes in, init runs, a client signs in and reads a file](docs/assets/walk.gif)

Claude Duet runs on claude.ai. Your code, your logs and your Claude Code sit on your laptop. lcc-mcp is a small server on that laptop that Duet reaches as a custom connector, so from your phone you can ask "why did last night's build fail?" and Duet reads the log, or starts a read-only Claude Code session in the repo and brings back what it found.

One command sets it up on Linux, WSL, macOS or Windows. On the CI runners the whole walk, from installing the package to the first answered tool call, takes 14 to 38 seconds.

- [How it fits together](#how-it-fits-together)
- [Quickstart](#quickstart)
- [The five tools](#the-five-tools)
- [Day to day](#day-to-day)
- [A client on the same computer](#a-client-on-the-same-computer)
- [Compared with the relay approach](#compared-with-the-relay-approach)
- [What is proven, and what is not](#what-is-proven-and-what-is-not)

## How it fits together

![Claude Duet reaches a tunnel you own over HTTPS, and the tunnel hands the call to lcc-mcp on 127.0.0.1](docs/assets/architecture.svg)

The server listens on `127.0.0.1` only. The tunnel is a program you already trust and run yourself: Tailscale Funnel, Cloudflare Tunnel or ngrok. Keys, tokens and the audit log stay on your disk, and I run no service that your calls pass through.

## Quickstart

A guided version of these steps, where you pick your system, tunnel and folder and every command fills itself in: **[a1cy.github.io/lcc-mcp](https://a1cy.github.io/lcc-mcp/)**

You need Node 20 or newer and one of the three tunnel programs, installed and signed in. Claude Code is only needed for the two session tools.

```sh
npm install -g lcc-mcp
```

Then one `init` line, by tunnel. Each one shares the folder `~/projects` with Claude. Use your own folder, and repeat `--root` for more.

Tailscale Funnel, on your tailnet address:

```sh
lcc-mcp init --yes --tunnel tailscale --root ~/projects
```

Cloudflare, a quick tunnel with no account:

```sh
lcc-mcp init --yes --tunnel cloudflare --root ~/projects
```

ngrok:

```sh
lcc-mcp init --yes --tunnel ngrok --root ~/projects
```

An address you already own (a named Cloudflare tunnel, an ngrok domain, your own proxy):

```sh
lcc-mcp init --yes --tunnel none --public-url https://bridge.example.com --root ~/projects
```

Leave out `--yes` and `init` asks each question instead. `lcc-mcp init --help` lists every flag.

`init` ends by printing two things: a **connector URL** and an **owner key**. The key is shown that one time.

1. In Claude, open Settings, then Connectors, add a custom connector and paste the connector URL.
2. When the sign in page opens, paste the owner key.
3. In the connector's tool permissions, leave the tools on "Needs approval" until you trust the setup.

Now ask Claude something only your computer can answer, for example: "List the folder you can read on my computer and tell me what is in it."

Then check the install from your side:

```sh
lcc-mcp doctor
lcc-mcp canary
```

`doctor` tests every link (config, service, tunnel, sign in, Claude Code) and prints a fix line for each broken one. `canary` proves the safe defaults on this computer: 18 checks, each one an attack the defaults must refuse.

### The same commands on every system

| System | What `init` registers so it survives a restart | Note |
|---|---|---|
| Linux | a systemd user service | |
| WSL | a systemd user service | needs systemd switched on in WSL, otherwise a background process |
| macOS | a launchd agent | |
| Windows | a scheduled task at your sign in | no administrator needed. `~/projects` works in PowerShell and cmd too, lcc-mcp expands it |

A quick Cloudflare or free ngrok tunnel gets a new address every time it starts, and `lcc-mcp doctor` prints the current one. For an address that stays, use Tailscale Funnel or `--public-url`.

## The five tools

| Tool | What Claude can do with it | Default |
|---|---|---|
| `read_file` | Read a file or list a folder inside the folders you shared | on |
| `status` | See health, version, running sessions, CPU and memory | on |
| `dispatch_session` | Start a read-only Claude Code session in a shared folder to investigate and report | on, 3 at a time, 30 minutes each |
| `read_session` | Read what that session answered | on |
| `shell` | Run a command in your shell | **off** |

A dispatched session cannot write, edit or run commands, and it reads only inside the shared folders. That fence needs Claude Code 2.1.295 or newer.

To turn the shell on, set `"shell": { "enabled": true }` in the config file and run `lcc-mcp restart`. Five starter rules then refuse the commands you would regret most: a push to main, a force push, a recursive delete, reading a secrets file, and editing lcc-mcp's own config. Rules match the text of a command, so they catch the obvious and the accidental. They are a tripwire and no sandbox. [SECURITY.md](SECURITY.md) says what the defaults stop and what they do not.

## Day to day

```sh
lcc-mcp off
lcc-mcp on
lcc-mcp rotate
lcc-mcp restart
```

`off` refuses every call from Claude until `on`, from the next call. A session that is already running finishes on its own. `rotate` makes a new owner key and drops every token. `restart` picks up a config change.

Every call is one line in `calls.jsonl`: the tool, what it was asked, whether it ran or which rule refused it, how long it took and the caller's address.

The config file is `~/.config/lcc-mcp/config.json` on Linux and WSL, `~/Library/Application Support/lcc-mcp/config.json` on macOS and `%APPDATA%\lcc-mcp\config.json` on Windows:

```json
{
  "publicBase": "https://bridge.example.com",
  "port": 47800,
  "roots": ["~/projects"],
  "shell": { "enabled": false, "program": "bash" },
  "rules": [{ "name": "no-publish", "match": "\\bnpm\\s+publish\\b", "action": "refuse" }],
  "dispatch": { "wallMinutes": 30, "maxSessions": 3 },
  "addons": []
}
```

To remove everything (the service, the config, the keys and the logs):

```sh
lcc-mcp uninstall --yes
```

## A client on the same computer

`lcc-mcp stdio` speaks MCP on stdin and stdout, with the same fence, rules, off switch and audit log. Claude Code, Claude Desktop or any local MCP client can use it with no tunnel:

```json
{
  "mcpServers": {
    "lcc-mcp": { "command": "lcc-mcp", "args": ["stdio"] }
  }
}
```

## Compared with the relay approach

The first public Duet bridge takes the other road: a Cloudflare Worker relays between Claude and your computer. I read its README on 14 December 2026. It does two things v1 of lcc-mcp does not.

| | lcc-mcp v1 | the relay bridge |
|---|---|---|
| Path from Claude to your computer | a tunnel you run, straight to `127.0.0.1` | a Cloudflare Worker relay |
| Systems | Linux, WSL, macOS, Windows | macOS, Windows |
| Tools | 5 | 13 |
| Shell tool | yes, off by default, behind rules | no |
| Live windows (the Claude Code sessions you already have open) | **no**. v1 starts its own sessions and reads only those | yes |
| Work mode (sessions that change files) | **no**. v1 sessions are read-only | yes |
| Checks in CI | 164 tests and a full install walk, on four systems | 78 |

If you want Claude to type into the session already open in your terminal, or to make changes for you, use that one today. Both are on the [roadmap](ROADMAP.md) here.

## What is proven, and what is not

- CI installs the packed package on Linux, macOS, Windows and WSL, registers the real service, signs in over OAuth with a test client, calls the tools, runs `canary` and uninstalls. That is 12 steps on each system, on every push.
- I walked the same steps through a real Tailscale Funnel address, a real Cloudflare quick tunnel and a real ngrok tunnel on the free plan, all three from Linux inside WSL. CI tests the tunnels against stand-ins for their programs.
- macOS is proven by CI only. Nobody has walked the sign in from claude.ai to a Mac yet.
- The session fence is tested against the real Claude Code on Linux, under WSL, with a settings file in the shared folder that tries to switch it off and CLAUDE.md files outside it. On Windows it is tested against a stand-in.
- Every command in this README runs in `npm run docs:test`.

## More

- [docs/extending.md](docs/extending.md): add your own tools and rules as an add-on, without a fork.
- [SECURITY.md](SECURITY.md): the threat model, and how to report a hole.
- [ROADMAP.md](ROADMAP.md): the four things cut from v1.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to run the gates.

MIT licensed.
