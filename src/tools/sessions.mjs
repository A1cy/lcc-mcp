// @ts-check
import { z } from 'zod';

/**
 * @param {import('../config.mjs').Config} config
 * @param {import('../sessions/dispatch.mjs').Sessions} sessions
 * @returns {import('./index.mjs').Tool[]}
 */
export function sessionTools(config, sessions) {
  return [
    {
      name: 'dispatch_session',
      title: 'Start a read-only Claude Code session',
      description:
        "Start a headless Claude Code session on the owner's computer to investigate something and report back. It is read-only: it can read and search files, " +
        'and it cannot edit, write or run commands. It works in one of the shared folders ' +
        `(${config.roots.join(', ') || 'none yet'}), ends on its own after ${config.dispatch.wallMinutes} minutes, and at most ${config.dispatch.maxSessions} run at once. ` +
        'Returns a session id for read_session.',
      inputSchema: { prompt: z.string(), folder: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      handler: (args) => sessions.dispatch(args),
    },
    {
      name: 'read_session',
      title: 'Read a dispatched session',
      description:
        'Read the answer of a session started with dispatch_session, by the session id that call returned. wait_seconds (up to 30) waits for a running session to finish. ' +
        'last sets how many of its latest messages to return. It cannot read any other Claude Code session on the computer.',
      inputSchema: { session: z.string(), last: z.number().int().positive().optional(), wait_seconds: z.number().min(0).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: (args) => sessions.read(args),
    },
  ];
}
