# Contributing

Bug reports with the output of `lcc-mcp doctor` are the most useful thing you can send. For a security hole, use the private report in [SECURITY.md](SECURITY.md).

## Set up

```sh
git clone https://github.com/A1cy/lcc-mcp.git
cd lcc-mcp
npm ci
```

There is no build step. The code is plain Node ESM with JSDoc types, checked by `tsc`.

## The gates

A pull request is ready when all of these exit 0. CI runs them on Linux, macOS, Windows and WSL.

```sh
npm run typecheck
npm test
npm run walk
npm run canary
npm run docs:test
npm run scrub
```

- `npm run walk` packs the tarball, installs it into a clean home folder, runs `init`, signs in, calls the tools and uninstalls. It registers a real service under a throwaway name and removes it.
- `npm run docs:test` runs every command in the README. Add a command to an `sh` block there and this gate runs it.
- `npm run scrub` looks for private paths, hostnames and addresses in the files, the tarball and the history.
- `npm run walk:claude` runs the real Claude Code against a test bridge. It needs your own Claude Code sign in, so CI skips it. Run it when you touch `src/sessions/`.

## House rules

- One code path for four systems. A branch on `process.platform` needs a test for each side.
- A new tool starts as an add-on (see [docs/extending.md](docs/extending.md)). The five built in tools stay five until one has earned a place.
- A default that makes the install less safe needs a `canary` check that proves the old behaviour is still refused.
- Tests use `node --test` and the stand-ins in `tests/fixtures/`. No test may need a real tunnel account or a real Claude sign in.
- A refusal says why, in a sentence a person can act on.
