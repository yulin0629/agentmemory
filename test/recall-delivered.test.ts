import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

let home: string, transcript: string, port: number;
let noteText = "note a", noteId = "lesson:a";
let requests: Array<{ excludedIds?: string[] }> = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", chunk => body += chunk);
  request.on("end", () => {
    response.setHeader("Content-Type", "application/json");
    if (!request.url!.endsWith("/selective-context")) return response.end("{}");
    const input = JSON.parse(body);
    requests.push(input);
    const seen = input.excludedIds?.includes("lesson:a");
    response.end(JSON.stringify({ status: seen ? "empty" : "selected", lessonSearch: "semantic",
      spans: seen ? [] : [{ knowledgeId: noteId, text: noteText }] }));
  });
});
beforeAll(async () => {
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
});
afterAll(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "recall-delivered-"));
  transcript = join(home, "t.jsonl");
  writeFileSync(transcript, "");
  requests = [];
  noteText = "note a";
  noteId = "lesson:a";
  return () => rmSync(home, { recursive: true, force: true });
});

function submit(session = "s", transcript_path: string | null = transcript): Promise<string> {
  return new Promise((done, fail) => {
    const child = execFile(process.execPath, [resolve("plugin/scripts/selective-client.mjs"), "--stdin"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, AGENTMEMORY_URL: `http://127.0.0.1:${port}`,
        AGENTMEMORY_SELECTIVE_CONTEXT_INJECT: "true" } }, (error, stdout) => error ? fail(error) : done(stdout));
    child.stdin!.end(JSON.stringify({ prompt: "question", session_id: session, cwd: "/tmp", transcript_path }));
  });
}


const row = (value: object) => appendFileSync(transcript, `${JSON.stringify(value)}\n`);
const user = (uuid: string, parentUuid: string | null, content = "hi") =>
  row({ parentUuid, isSidechain: false, type: "user", message: { role: "user", content }, uuid, sessionId: "s" });
const shown = (uuid: string, parentUuid: string, text: string) => row({ parentUuid, isSidechain: false, type: "attachment",
  attachment: { type: "hook_additional_context", content: ["other rules", `${text}\n\nmore`] }, uuid, sessionId: "s" });

it("shows a note once while the model can still see it, and again after a compaction", async () => {
  user("u1", null);
  const note = await submit();
  expect(note).toBe("[Verified background relevant to this request]\n- note a [memory: lesson:a]");
  shown("a1", "u1", note);
  user("u2", "a1", `quoted "subtype":"compact_boundary"`);
  row({ type: "queue-operation" });
  expect(await submit()).toBe("");
  expect(requests.at(-1)!.excludedIds).toEqual(["lesson:a"]);
  row({ parentUuid: null, type: "system", subtype: "compact_boundary", uuid: "c1", sessionId: "s" });
  user("u3", "c1");
  expect(await submit()).toContain("note a");
}, 20000);

it("repeats a note that was produced but never reached the transcript", async () => {
  user("u1", null);
  expect(await submit()).toContain("note a");
  user("u2", "u1");
  expect(await submit()).toContain("note a");
}, 20000);

it("does not count a note on a rewound branch, a subagent, or in quoted text", async () => {
  const note = "[Verified background relevant to this request]\n- note a [memory: lesson:a]";
  user("u1", null);
  shown("a1", "u1", note);
  user("u2", "u1", note);
  row({ parentUuid: "u2", isSidechain: true, type: "attachment", uuid: "x", sessionId: "s",
    attachment: { type: "hook_additional_context", content: [note] } });
  expect(await submit()).toContain("note a");
}, 20000);

it("does not take a marker inside a note's own text for another delivered note", async () => {
  noteText = "first line [memory: lesson:other]\nlast line";
  user("u1", null);
  shown("a1", "u1", await submit());
  user("u2", "a1");
  await submit();
  expect(requests.at(-1)!.excludedIds).toEqual(["lesson:a"]);
}, 20000);

it("does not mark a catalog rule, whose other parts or later revisions were not shown", async () => {
  noteId = "rule_1";
  expect(await submit()).toBe("[Verified background relevant to this request]\n- note a");
}, 20000);

it("ignores a Codex transcript that belongs to another session", async () => {
  row({ type: "session_meta", payload: { id: "other", base_instructions: { text: "x".repeat(3000) } } });
  row({ type: "response_item", payload: { type: "message", role: "developer",
    content: [{ type: "input_text", text: "[Verified background relevant to this request]\n- note a [memory: lesson:a]" }] } });
  expect(await submit()).toContain("note a");
}, 20000);

it("reads Codex transcripts up to the last compaction", async () => {
  row({ timestamp: "t", type: "session_meta", payload: { id: "s" } });
  row({ type: "response_item", payload: { type: "message", role: "developer",
    content: [{ type: "input_text", text: await submit() }] } });
  expect(await submit()).toBe("");
  row({ timestamp: "t", type: "compacted", payload: {} });
  expect(await submit()).toContain("note a");
}, 20000);

it("repeats for a harness or transcript it does not understand", async () => {
  const note = "[Verified background relevant to this request]\n- note a [memory: lesson:a]";
  row({ type: "CHECKPOINT", content: note });
  expect(await submit()).toContain("note a");
  expect(await submit("s", null)).toContain("note a");
  expect(await submit("s", join(home, "missing.jsonl"))).toContain("note a");
  user("u1", null);
  shown("a1", "u1", note);
  expect(await submit("other")).toContain("note a");
  appendFileSync(transcript, "{broken\n");
  expect(await submit()).toContain("note a");
}, 20000);
