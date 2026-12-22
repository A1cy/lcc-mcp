# Changelog

## 0.1.1

A security release. Update if you run 0.1.0: `npm install -g lcc-mcp@latest`, then restart the service.

Fixed, from a review of sign in, the session fence and the rules:

- **SR-1** A malformed request address could stop the server, with no sign in.
- **SR-2** A file named with `@` in a prompt could be attached from outside the shared folders.
- **SR-3** A dispatched session could search and list files outside the shared folders.
- **SR-4** A dispatched session could load the owner's own Claude Code skills and commands.
- **SR-5** A copied refresh token could go on working after the owner signed in again.
- **SR-6** Some malformed sign in requests got a server error and not a refusal.
- **SR-7** Rules that guard `read_file` did not guard the files a dispatched session names.
- **SR-8** The starter shell rules missed common spellings of what they refuse.

What you may notice:

- A dispatched session is told "No such file or folder" by the fence, not by Claude Code, when a file is not there.
- Skills and commands do not work in a dispatched session.
- Signing in again on a connector ends its older tokens.
- Starter rules saved by 0.1.0 are upgraded when the config is read. A rule you changed is left alone.

## 0.1.0

First release.
