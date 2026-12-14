// A sample lcc-mcp add-on: one tool and one rule. See docs/extending.md.
import os from 'node:os';

export default function addon({ z }) {
  return {
    tools: [
      {
        name: 'memory_free',
        title: 'Free memory, as an example tool',
        description: 'Returns free and total memory in megabytes or gigabytes. A sample tool from the hello add-on.',
        inputSchema: { unit: z.enum(['mb', 'gb']).optional() },
        annotations: { readOnlyHint: true },
        handler(args) {
          const div = args.unit === 'gb' ? 1024 ** 3 : 1024 ** 2;
          return { ok: true, unit: args.unit || 'mb', free: Math.round(os.freemem() / div), total: Math.round(os.totalmem() / div) };
        },
      },
    ],
    rules: [
      // Refuse any shell command that publishes a package.
      { name: 'no-publish', match: '\\b(npm|pnpm|yarn)\\s+publish\\b', action: 'refuse' },
    ],
  };
}
