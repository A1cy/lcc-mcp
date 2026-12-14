// @ts-check
// Pure parsing of what a headless Claude Code session printed with --output-format stream-json.
// The bridge reads its own capture of that output, never Claude Code's transcript files, so it does
// not depend on where each system keeps them.

const MAX_ANSWER = 20_000;

/** @param {string} s */
const clip = (s) => (s.length > MAX_ANSWER ? `${s.slice(0, MAX_ANSWER)}\n[cut: ${s.length - MAX_ANSWER} more characters]` : s);

/**
 * @typedef {object} Parsed
 * @property {string[]} said                  every text message of the session, in order
 * @property {Record<string, number>} tools   how many times each tool was called
 * @property {number} ran                     how many tool calls came back with content, not an error
 * @property {string[]} results               the tool call id of each of those, '' when the row has none
 * @property {{ subtype: string, is_error: boolean, text: string, turns: number | null, duration_ms: number | null } | null} result
 */

/**
 * @param {string} text  the captured stream, one JSON object per line
 * @returns {Parsed}
 */
export function parseStream(text) {
  /** @type {string[]} */
  const said = [];
  /** @type {Record<string, number>} */
  const tools = {};
  /** @type {Parsed['result']} */
  let result = null;
  let ran = 0;
  /** @type {string[]} */
  const results = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    /** @type {any} */
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // A half written last line while the session is still running.
    }
    if (row?.type === 'assistant' && !row.parent_tool_use_id) {
      const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
      const t = blocks.filter((/** @type {any} */ b) => b?.type === 'text').map((/** @type {any} */ b) => String(b.text || '')).join('\n').trim();
      if (t) said.push(t);
      for (const b of blocks) if (b?.type === 'tool_use' && b.name) tools[b.name] = (tools[b.name] || 0) + 1;
    } else if (row?.type === 'user') {
      // Counted in every row, a subagent's too: any content a tool handed back counts.
      const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
      for (const b of blocks) {
        if (b?.type !== 'tool_result' || b.is_error === true) continue;
        ran += 1;
        results.push(typeof b.tool_use_id === 'string' ? b.tool_use_id : '');
      }
    } else if (row?.type === 'result') {
      result = {
        subtype: String(row.subtype || ''),
        is_error: Boolean(row.is_error),
        text: typeof row.result === 'string' ? row.result : '',
        turns: Number.isFinite(row.num_turns) ? row.num_turns : null,
        duration_ms: Number.isFinite(row.duration_ms) ? row.duration_ms : null,
      };
    }
  }
  return { said, tools, ran, results, result };
}

/**
 * How many reads came back that the fence did not let through. Each result is matched to the
 * fence's own log line by the id Claude Code gives the tool call, so a read the fence allowed that
 * then failed cannot stand in for a later read it never saw. A log line with no id (a Claude Code
 * that does not pass one) covers one result that has no line of its own.
 * @param {string[]} results   Parsed.results
 * @param {string} log         the text of the session's fence log
 */
export function uncheckedReads(results, log) {
  const ids = new Set();
  let spare = 0;
  for (const line of log.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row.allow !== true) continue;
      if (typeof row.id === 'string' && row.id) ids.add(row.id);
      else spare += 1;
    } catch {
      // A half written line is not a check.
    }
  }
  let unchecked = 0;
  for (const id of results) {
    if (id && ids.has(id)) continue;
    if (spare > 0) spare -= 1;
    else unchecked += 1;
  }
  return unchecked;
}

/**
 * The view read_session returns.
 * @param {Parsed} parsed
 * @param {number} last   how many of the latest messages to include
 */
export function summarize(parsed, last) {
  const n = Math.min(Math.max(Math.trunc(last) || 1, 1), 20);
  const answer = parsed.result?.text || parsed.said[parsed.said.length - 1] || '';
  return {
    answer: clip(answer),
    messages: parsed.said.slice(-n).map(clip),
    tools_used: parsed.tools,
    ...(parsed.result ? { turns: parsed.result.turns, reported_error: parsed.result.is_error || undefined } : {}),
  };
}
