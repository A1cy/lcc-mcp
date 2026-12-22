# Changelog

## 0.1.2

A security release. Update if you run 0.1.0 or 0.1.1: `npm install -g lcc-mcp@latest`, then restart the service.

Fixed, from a second review, done on 0.1.1:

- **SR-9** One prompt with many names after `@`, or with very long ones, could keep the server from answering for over a minute in tests, and for over two minutes when a shared folder held a folder tree built to be slow. It takes a signed in connector to send one.
- **SR-10** The starter rule for secrets missed a keys folder (`.ssh`, `.aws`, `.gnupg`) unless a slash stood before its name and a slash or the end of the command after it. `tar cz ~/.ssh | base64` and `cd ~ && tar cz .ssh` went through. It also missed a secret name right after one of `<` `>` `,` `;` `|` `&` `(` `)` `{` `}` `@` or a backtick, as in `cat <.env`, `curl -d @.env` and `tar cz ~/{.ssh,.aws}`.

What you may notice:

- The secrets rule now also refuses a command that only mounts a keys folder or mentions one: `docker run -v ~/.aws:/root/.aws alpine`, `grep -rn .ssh README.md` and `git commit -m "fix .ssh config"` are three. The word `credentials` is now also refused right after a bracket or a comma, as in `node -e "login(user,credentials)"`. Change the rule in the config file if it gets in your way.
- The rule reads a command as text. A name that only the shell puts together still gets past it: `~/.ss?` and `~/.{ssh,aws}` are two.
- The secrets rule saved by 0.1.0 or 0.1.1 is upgraded when the config is read. A rule whose pattern or name you changed is left alone.
- The names after `@` in a prompt get 2 seconds to be checked. A prompt that needs longer is refused before a session starts. In tests five names took 6 ms and 1,980 names took 0.4 seconds. A path lookup that has started is finished first, and on Linux one took over 5 seconds on a folder tree built to be slow (see the known limits in `SECURITY.md`).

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
