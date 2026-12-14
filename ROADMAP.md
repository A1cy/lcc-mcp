# Roadmap

v1 is read-only on purpose. I cut four things to keep the install short and the defaults safe, and all four run today in the private bridge this repo came from. They land here once each has a default I'd let a stranger run.

## Work sessions

`dispatch_session` starts a session that can only read. A work session can change files and run commands, and you approve each one before it starts. This is the largest gap against the relay approach, and the riskiest to ship: it needs an approval step that an injected prompt cannot fake.

## Live sessions

Send a message to a Claude Code session you already have open on the computer, and read its answer. v1 only talks to sessions it started itself.

## Session hold

Keep a dispatched session open for follow-up questions, so the next question doesn't pay for the same reading twice. An idle session writes a short hand-off before it closes.

## A weekly usage cap

Dispatched sessions spend your Claude usage. A cap stops new sessions once the bridge has used a share of the week that you set, and `status` shows where it stands.

## Smaller things

- A real ngrok walk in CI.
- A sign in walked from claude.ai to a Mac.
- The session fence run against the real Claude Code on Windows.

Want one of these sooner? Open an issue and say what you'd use it for. Most of them can start life as an [add-on](docs/extending.md).
