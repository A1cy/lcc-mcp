# Extending lcc-mcp

lcc-mcp ships five tools. An add-on gives it more tools, more rules, or both, without a fork.

An add-on is a folder with an `index.mjs` in it. You name the folder in the config file and restart.
Add-ons run inside the bridge with your user's rights, so only load code you have read.

## Write one

Make a folder, for example `~/lcc-addons/hello`, and put this in `index.mjs`:

```js
import os from 'node:os';

export default function addon({ z }) {
  return {
    tools: [
      {
        name: 'memory_free',
        title: 'Free memory, as an example tool',
        description: 'Returns free and total memory in megabytes or gigabytes.',
        inputSchema: { unit: z.enum(['mb', 'gb']).optional() },
        annotations: { readOnlyHint: true },
        handler(args) {
          const div = args.unit === 'gb' ? 1024 ** 3 : 1024 ** 2;
          return { ok: true, free: Math.round(os.freemem() / div), total: Math.round(os.totalmem() / div) };
        },
      },
    ],
    rules: [{ name: 'no-publish', match: '\\b(npm|pnpm|yarn)\\s+publish\\b', action: 'refuse' }],
  };
}
```

The same file is in this repo at `examples/addon-hello/index.mjs`.

The default export is a function. It receives `{ z }`, which is [zod](https://zod.dev), so the add-on
needs no `node_modules` of its own. It returns an object with `tools`, `rules`, or both.

## Load it

Add the folder to `addons` in the config file:

```json
{
  "addons": ["~/lcc-addons/hello"]
}
```

Restart the service. `lcc-mcp serve` prints one line per add-on with the tools and rules it loaded, and
the `status` tool lists add-on tools under `addon_tools`. Remove the line and restart to unload it.

## Tools

| Field | Meaning |
|---|---|
| `name` | Lower case letters, digits and `_`. It cannot reuse a built in name. |
| `title`, `description` | What Claude reads when it decides whether to call the tool. Say plainly what it does. |
| `inputSchema` | An object of zod types, one per argument. Leave it out for a tool with no arguments. |
| `annotations` | Optional MCP hints such as `readOnlyHint` and `destructiveHint`. |
| `handler(args, ctx)` | Returns a plain object, or a promise of one. `ctx.ip` is the caller's address. |

A handler that returns `{ ok: false, error: '...' }` is reported to Claude as a failed call. Add
`refused: 'a-short-reason'` when the tool said no on purpose. Every call, add-on tools included, gets
one line in the audit log.

## Rules

A rule refuses a call before it runs.

| Field | Meaning |
|---|---|
| `name` | Shown to Claude and written to the audit log when the rule refuses something. |
| `match` | A JavaScript regular expression, checked without regard to case. |
| `action` | Always `refuse`. |
| `tools` | Which tools it guards. Default `["shell"]`. Use `["shell", "read_file"]` to guard both. |

For `shell` the pattern is tested against the command line. For `read_file` it is tested against the
resolved path. Rules are a tripwire for obvious mistakes. A command can be rewritten to dodge a
pattern, so rules do not replace keeping the shell off when you do not need it.

## When an add-on fails to load

The server does not start, and it prints which add-on and why. Starting without a rule you were
counting on would be worse.
