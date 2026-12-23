import { beforeEach, expect, it, vi } from "vitest";
import { LessonSemanticIndex, semanticQueryText } from "../src/functions/lesson-semantic.js";
import { resetLessonIndex } from "../src/functions/lessons.js";
import { registerSelectiveContextFunctions } from "../src/functions/selective-context.js";
import type { ContextJudge } from "../src/state/selective-context.js";
import { KV } from "../src/state/schema.js";
import type { EmbeddingProvider, Lesson } from "../src/types.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const lesson = (id: string, content: string, day: number): Lesson => ({
  id, content, context: "", confidence: 1, reinforcements: 0, source: "manual", sourceIds: [], tags: [],
  createdAt: `2026-09-${String(day).padStart(2, "0")}T00:00:00.000Z`,
  updatedAt: `2026-09-${String(day).padStart(2, "0")}T00:00:00.000Z`, decayRate: 0.05,
});
// The feeder note answers the question without sharing a word with it; the garden note only shares a word.
const FEEDER = lesson("lsn_feeder", "Feeder 每天早晚各加一次飼料。", 1);
const KEYWORD = lesson("lsn_keyword", "照顧花園時先檢查水管。", 2);

function kvWith(lessons: Lesson[]) {
  const store = new Map(lessons.map(l => [l.id, l]));
  return { store,
    get: async (scope: string, key: string) => scope === KV.lessons ? store.get(key) ?? null : null,
    set: async () => {}, delete: async () => {},
    list: async (scope: string) => scope === KV.lessons ? [...store.values()] : [] };
}
const vectorFor = (text: string) => new Float32Array(text.startsWith("Feeder") || text.includes("照顧貓") ? [3, 0] : [0, 2]);
function provider(overrides: Partial<EmbeddingProvider> = {}): EmbeddingProvider {
  return { name: "fake", dimensions: 2, embed: async text => vectorFor(text),
    embedBatch: async texts => texts.map(vectorFor), ...overrides };
}
const PROMPT = "出門時誰來照顧貓";
let seen: string[] = [];
let judged = "";
const judge: ContextJudge = async (_request, candidates) => {
  seen = candidates.map(c => c.id);
  judged = JSON.stringify(candidates);
  return candidates.map(c => ({ knowledgeId: c.id, revision: c.revision, spanId: c.spans[0]!.id,
    useful: c.id === "lesson:lsn_feeder" ? 0.9 : 0.1, compatibility: "compatible" as const, addition: "adds" as const }));
};
function recall(kv: ReturnType<typeof kvWith>, lessonSemantic?: LessonSemanticIndex) {
  let handler!: (input: unknown) => Promise<unknown>;
  registerSelectiveContextFunctions({ trigger: async () => ({}), registerFunction: (id: string, fn: typeof handler) => {
    if (id === "mem::selective-context") handler = fn;
  } } as never, kv as never, { namespace: "personal", judge, lessonSemantic, now: () => "2026-12-01T00:00:00.000Z" });
  return (input: object = {}) => handler({ prompt: PROMPT, ...input }) as Promise<{ status: string; lessonSearch: string; spans: Array<{ knowledgeId: string }> }>;
}

beforeEach(() => { resetLessonIndex(); seen = []; });

it("finds a lesson by meaning that keyword search misses", async () => {
  const kv = kvWith([FEEDER, KEYWORD]);
  expect(await recall(kv)()).toMatchObject({ status: "empty", lessonSearch: "keyword" });
  expect(await recall(kv, new LessonSemanticIndex(provider()))()).toMatchObject({
    status: "selected", lessonSearch: "semantic", spans: [{ knowledgeId: "lesson:lsn_feeder" }] });
});

it("shows the judge candidates by relevance, not by age", async () => {
  await recall(kvWith([KEYWORD, FEEDER]), new LessonSemanticIndex(provider()))();
  expect(seen).toEqual(["lesson:lsn_feeder", "lesson:lsn_keyword"]);
});

it.each([
  ["slow", { embedQuery: () => new Promise<Float32Array>(() => {}) }],
  ["failing", { embedQuery: async () => { throw new Error("quota"); } }],
  ["wrong width", { embedQuery: async () => new Float32Array([1, 0, 0]) }],
  ["empty vector", { embedQuery: async () => new Float32Array([0, 0]) }],
])("falls back to keyword search when the embedding is %s", async (_name, overrides) => {
  const result = await recall(kvWith([FEEDER, KEYWORD]), new LessonSemanticIndex(provider(overrides), 50))();
  expect(result).toMatchObject({ status: "empty", lessonSearch: "keyword" });
  expect(seen).toEqual(["lesson:lsn_keyword"]);
});

it("answers from keywords while a cold index warms up, then switches", async () => {
  const many = Array.from({ length: 30 }, (_, i) => lesson(`lsn_${i}`, `無關的筆記 ${i}`, 3));
  const index = new LessonSemanticIndex(provider());
  const run = recall(kvWith([FEEDER, ...many]), index);
  expect((await run()).lessonSearch).toBe("keyword");
  await index.sync(kvWith([]) as never);
  expect(await run()).toMatchObject({ lessonSearch: "semantic", status: "selected" });
});

it("recovers after a failed warm-up and drops deleted lessons", async () => {
  let fail = true;
  const kv = kvWith([FEEDER, KEYWORD]);
  const run = recall(kv, new LessonSemanticIndex(provider({ embedBatch: async texts => {
    if (fail) throw new Error("down");
    return texts.map(vectorFor);
  } }), 600, 0));
  expect((await run()).lessonSearch).toBe("keyword");
  fail = false;
  expect((await run()).lessonSearch).toBe("semantic");
  kv.store.delete(FEEDER.id);
  expect(await run()).toMatchObject({ status: "empty", lessonSearch: "semantic" });
  expect(seen).toEqual(["lesson:lsn_keyword"]);
});

it.each(["semantic", "keyword"])("does not offer an already delivered lesson again (%s)", async mode => {
  const run = recall(kvWith([FEEDER, KEYWORD]), mode === "semantic" ? new LessonSemanticIndex(provider()) : undefined);
  await run({ excludedIds: ["lesson:lsn_feeder", "lesson:lsn_keyword"] });
  expect(seen).toEqual([]);
});

it.each([
  ["history", { recallHistory: true, sessionId: "s1" }],
  ["Hermes", { hermes: { sessionId: "s1", ownerId: "owner", visibility: "private" } }],
])("keeps %s recall on keyword search", async (_name, input) => {
  const embedQuery = vi.fn(async (text: string) => vectorFor(text));
  const kv = kvWith([FEEDER, KEYWORD]);
  const session = { id: "s1", agentId: "owner", startedAt: "2026-11-01T00:00:00.000Z" };
  const get = async (scope: string, key: string) => scope === KV.sessions ? session : kv.get(scope, key);
  await recall({ ...kv, get } as never, new LessonSemanticIndex(provider({ embedQuery })))(input);
  expect(seen).toContain("lesson:lsn_keyword");
  expect(embedQuery).not.toHaveBeenCalled();
});

it("builds the query from the prompt and recent turns without secrets", () => {
  const text = semanticQueryText("繼續", JSON.stringify([{ role: "user", text: "舊話題" },
    { role: "user", text: "修飼料機" }, { role: "assistant", text: "好 sk-proj-abcdefghijklmnopqrstuvwxyz123456" }]));
  expect(text).toContain("繼續");
  expect(text).toContain("修飼料機");
  expect(text).not.toContain("舊話題");
  expect(text).not.toContain("abcdefghijklmnop");
  expect(semanticQueryText("p", "plain")).toBe("p\n");
  const cut = semanticQueryText("p", JSON.stringify([{ text: `sk-proj-${"k".repeat(320)}` }]));
  expect(cut).not.toContain("kkkk");
});

it.each([
  ["a short token", "token: hunterhunter2"],
  ["a very short password", "password=hunter2"],
  ["a JSON key", `{"password":"hunterhunter2"}`],
  ["a passphrase with spaces", `password="correct horse hunter2 staple"`],
  ["a long value with punctuation", "password=abcdefghijklmnopqrst!hunter2"],
  ["a bearer header value", "token: Bearer hunter2"],
  ["a private block after a key", "password=<private>one hunter2</private>"],
  ["a value with non-ASCII characters", "password=密碼hunter2"],
  ["an unclosed quote", `password="correct horse hunter2`],
  ["adjacent assignments", `token=abc,password="correct horse hunter2"`],
  ["a basic authorization header", "Authorization: Basic hunter2"],
  ["a private key after a key", "secret=-----BEGIN PRIVATE KEY-----\nhunter2\n-----END PRIVATE KEY-----"],
])("removes %s before anything reaches the embedding provider", async (_name, credential) => {
  const sent: string[] = [];
  const embeddings = provider({
    embedBatch: async texts => { sent.push(...texts); return texts.map(vectorFor); },
    embedQuery: async text => { sent.push(text); return vectorFor(text); },
  });
  const index = new LessonSemanticIndex(embeddings);
  const kv = kvWith([lesson("lsn_login", `Feeder ${credential}`, 1)]);
  await index.sync(kv as never);
  await index.search(kv as never, semanticQueryText(`ask ${credential}`, JSON.stringify([{ text: `turn ${credential}` }])), new Set());
  expect(sent).toHaveLength(2);
  expect(sent.join("\n")).not.toContain("hunter");
  expect(sent[1]).toMatch(/^ask .*\nturn /s);
});

it("redacts secrets stored in a lesson before the judge sees it", async () => {
  const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz";
  const kv = kvWith([lesson("lsn_feeder", `Feeder 使用 ${secret} 登入`, 1)]);
  const index = new LessonSemanticIndex(provider());
  await index.sync(kv as never);
  const result = await recall(kv, index)();
  expect(result.spans).toHaveLength(1);
  expect(judged).toContain("登入");
  expect(judged + JSON.stringify(result)).not.toContain(secret);
});

it("does not send a lesson that was deleted while an earlier batch was running", async () => {
  const lessons = Array.from({ length: 100 }, (_, i) => lesson(`lsn_${String(i).padStart(3, "0")}`, `garden ${i}`, 2));
  const kv = kvWith(lessons);
  const sent: string[] = [];
  const index = new LessonSemanticIndex(provider({ embedBatch: async texts => {
    sent.push(...texts);
    if (sent.length === texts.length) {
      for (const l of lessons) if (!sent.includes(l.content)) kv.store.delete(l.id);
      resetLessonIndex();
    }
    return texts.map(vectorFor);
  } }));
  await index.sync(kv as never);
  expect(sent).toHaveLength(96);
});

it("warms up within the smallest batch limit of the supported providers", async () => {
  const embedBatch = vi.fn(async (texts: string[]) => {
    if (texts.length > 96) throw new Error("Cohere accepts at most 96 texts");
    return texts.map(vectorFor);
  });
  const kv = kvWith([FEEDER, ...Array.from({ length: 120 }, (_, i) => lesson(`lsn_${i}`, `garden ${i}`, 2))]);
  const index = new LessonSemanticIndex(provider({ embedBatch }));
  await index.sync(kv as never);
  expect((await index.search(kv as never, PROMPT, new Set()))![0]!.id).toBe("lsn_feeder");
});

it("keeps the best semantic match in front of the judge when the catalog is full", async () => {
  const kv = kvWith([FEEDER, KEYWORD]);
  const records = Array.from({ length: 12 }, (_, i) => ({
    id: `rule_${i}`, revision: "1", status: "active", scope: { namespace: "personal" },
    evidence: { eventId: `evt_${i}`, text: `rule ${i}`, adoptedAt: "2026-10-01T00:00:00.000Z" },
    spans: [{ id: "rule", text: `rule ${i}` }] }));
  const get = async (scope: string, key: string) =>
    scope === KV.contextKnowledge ? { revision: 1, records, events: {} } : kv.get(scope, key);
  const index = new LessonSemanticIndex(provider());
  await index.sync(kv as never);
  await recall({ ...kv, get } as never, index)();
  expect(seen).toContain("lesson:lsn_feeder");
  expect(seen.filter(id => id.startsWith("rule_")).length).toBeGreaterThan(0);
});

it("stops calling a provider that keeps failing, but tolerates one slow answer", async () => {
  const embedQuery = vi.fn(() => new Promise<Float32Array>(() => {}));
  const run = recall(kvWith([FEEDER, KEYWORD]), new LessonSemanticIndex(provider({ embedQuery }), 50));
  for (let i = 0; i < 5; i++) await run();
  expect(embedQuery).toHaveBeenCalledTimes(3);
  let calls = 0;
  const flaky = recall(kvWith([FEEDER, KEYWORD]), new LessonSemanticIndex(provider({
    embedQuery: async text => ++calls % 2 ? new Promise<Float32Array>(() => {}) : vectorFor(text) }), 50));
  const modes = [];
  for (let i = 0; i < 8; i++) modes.push((await flaky()).lessonSearch);
  expect(modes.filter(mode => mode === "semantic")).toHaveLength(4);
});

it("embeds a lesson saved while the warm-up was running before it ranks", async () => {
  const kv = kvWith([KEYWORD]);
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const index = new LessonSemanticIndex(provider({ embedBatch: async texts => { await gate; return texts.map(vectorFor); } }));
  const warming = index.sync(kv as never);
  await vi.waitFor(() => expect(release).toBeDefined());
  await new Promise(done => setTimeout(done, 5));
  resetLessonIndex();
  kv.store.set(FEEDER.id, FEEDER);
  const pending = recall(kv, index)();
  await new Promise(done => setTimeout(done, 20));
  release();
  await warming;
  expect(await pending).toMatchObject({ lessonSearch: "semantic", spans: [{ knowledgeId: "lesson:lsn_feeder" }] });
});

it("fills the candidate list past delivered lessons", async () => {
  const many = Array.from({ length: 14 }, (_, i) => lesson(`lsn_${i}`, `Feeder 筆記 ${i}`, 3));
  const run = recall(kvWith(many), new LessonSemanticIndex(provider()));
  await run({ excludedIds: many.slice(0, 10).map(l => `lesson:${l.id}`) });
  expect(seen.sort()).toEqual(many.slice(10).map(l => `lesson:${l.id}`).sort());
});

it("re-embeds an edited lesson", async () => {
  const kv = kvWith([KEYWORD, lesson("lsn_edited", "無關的內容", 1)]);
  const run = recall(kv, new LessonSemanticIndex(provider()));
  await run();
  kv.store.set("lsn_edited", lesson("lsn_edited", "Feeder 的新內容", 1));
  resetLessonIndex();
  await run();
  expect(seen[0]).toBe("lesson:lsn_edited");
});
