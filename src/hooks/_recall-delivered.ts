import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const HEADER = "[Verified background relevant to this request]";
const MARKER = / \[memory: ([^\]\s]{1,200})\]$/gm;
const MAX_IDS = 100;
// debt: ceiling: only the newest 8 MiB of transcript is searched; an older note may be shown again.
// Upgrade to a harness-provided context listing before reading more on the prompt path.
const MAX_SCAN = 8 << 20;

type Row = Record<string, any>;

/**
 * The marker is what lets a later prompt see, in the transcript itself, that the note reached the model.
 * Only lessons get one: their id changes with their text, while a catalog rule can have more parts or a
 * later revision under the same id.
 */
export function renderKnowledge(spans: Array<{ text: string; knowledgeId?: unknown }>): string {
  return `${HEADER}\n${spans.map(({ text, knowledgeId }) =>
    `- ${text.replaceAll("[memory: ", "[memory ")}${typeof knowledgeId === "string" && /^lesson:[^\]\s]{1,190}$/.test(knowledgeId) ? ` [memory: ${knowledgeId}]` : ""}`).join("\n")}`;
}

function collect(content: unknown, ids: Set<string>): void {
  for (const part of Array.isArray(content) ? content : [content]) {
    const text = typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "";
    const start = text.indexOf(HEADER);
    if (start >= 0) for (const match of text.slice(start).matchAll(MARKER)) ids.add(match[1]!);
  }
}

function* rowsNewestFirst(fd: number, size: number): Generator<Row> {
  const buffer = Buffer.alloc(Math.min(size, MAX_SCAN));
  readSync(fd, buffer, 0, buffer.length, size - buffer.length);
  let end = buffer.length;
  while (end > 0) {
    const newline = buffer.lastIndexOf(10, end - 1);
    if (newline < 0 && buffer.length < size) return;
    const line = buffer.toString("utf8", newline + 1, end).trim();
    end = newline;
    if (line) yield JSON.parse(line) as Row;
  }
}

// Follows parentUuid from the newest row, so notes on a rewound branch or before a compaction do not count.
function fromClaude(rows: Iterable<Row>, sessionId: string, ids: Set<string>): void {
  let expected: string | undefined;
  for (const row of rows) {
    if (typeof row.uuid !== "string" || row.isSidechain === true) continue;
    if (expected !== undefined && row.uuid !== expected) continue;
    if (row.sessionId !== sessionId || row.subtype === "compact_boundary") return;
    if (row.attachment?.type === "hook_additional_context") collect(row.attachment.content, ids);
    if (typeof row.parentUuid !== "string") return;
    expected = row.parentUuid;
  }
}

function fromCodex(rows: Iterable<Row>, ids: Set<string>): void {
  for (const row of rows) {
    if (/compact|rolled_back/i.test(`${row.type} ${row.payload?.type}`)) return;
    if (row.type === "response_item" && row.payload?.type === "message" && row.payload.role === "developer") {
      collect(row.payload.content, ids);
    }
  }
}

/**
 * Knowledge the model can still see in this conversation. Only Claude Code and Codex transcripts are
 * understood; for any other harness, or anything unreadable, the answer is "nothing", so notes repeat.
 *
 * Claude Code writes a prompt after its hook runs, so the first prompt after a rewind is still judged
 * on the old branch and can miss a note once; the next prompt sees the new branch.
 */
export function visibleKnowledge(path: unknown, sessionId: string): string[] {
  if (typeof path !== "string" || !path.endsWith(".jsonl") || sessionId === "unknown") return [];
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size) return [];
    const head = Buffer.alloc(Math.min(stat.size, 1024));
    readSync(fd, head, 0, head.length, 0);
    const start = head.toString("utf8");
    const ids = new Set<string>();
    if (/^\{[^\n]*?"type":\s*"session_meta"/.test(start)) {
      // The first line can exceed this prefix, so the id is matched as text, not parsed.
      const id = /"payload":\s*\{[^{}]*?"id":\s*"([^"]+)"/.exec(start)?.[1];
      if (id !== sessionId) return [];
      fromCodex(rowsNewestFirst(fd, stat.size), ids);
    } else fromClaude(rowsNewestFirst(fd, stat.size), sessionId, ids);
    return [...ids].slice(0, MAX_IDS);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
