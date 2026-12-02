import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../src/state/keyed-mutex.js", () => ({
  withKeyedLock: <T>(_key: string, fn: () => Promise<T>) => fn(),
}));

vi.mock("iii-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("iii-sdk")>();
  return {
    ...actual,
    TriggerAction: { ...actual.TriggerAction, Void: vi.fn(() => ({ type: "void" })) },
  };
});

import { registerMcpEndpoints } from "../src/mcp/server.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { registerSmartSearchFunction } from "../src/functions/smart-search.js";
import { getSearchIndex, setIndexPersistence } from "../src/functions/search.js";
import { KV } from "../src/state/schema.js";
import type { Memory } from "../src/types.js";

const TOKEN = "remote-secret";
const READ_ONLY = [
  "memory_recall",
  "memory_file_history",
  "memory_sessions",
  "memory_smart_search",
  "memory_timeline",
  "memory_commit_lookup",
  "memory_graph_query",
  "memory_lesson_recall",
];

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    store,
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    update: vi.fn(),
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, (data: any) => Promise<any>>();
  return {
    registerFunction: (id: string, handler: (data: any) => Promise<any>) => {
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: vi.fn(async (input: { function_id: string; payload: unknown }) => {
      const handler = functions.get(input.function_id);
      if (!handler) throw new Error(`No function: ${input.function_id}`);
      return handler(input.payload);
    }),
    getFunction: (id: string) => functions.get(id)!,
  };
}

function setup(lessonSave: boolean, memorySave: boolean) {
  const sdk = mockSdk();
  const kv = mockKV();
  registerRememberFunction(sdk as never, kv as never);
  registerMcpEndpoints(sdk as never, kv as never, undefined, TOKEN, lessonSave, memorySave);
  const remote = sdk.getFunction("mcp::remote");
  let id = 0;
  const rpc = (method: string, params?: unknown, headers: Record<string, string> = {}) =>
    remote({
      body: { jsonrpc: "2.0", id: ++id, method, params },
      headers: { authorization: `Bearer ${TOKEN}`, ...headers },
      query_params: {},
    });
  const save = (args: Record<string, unknown>, headers?: Record<string, string>) =>
    rpc("tools/call", { name: "memory_save", arguments: args }, headers);
  const memories = () => Array.from((kv.store.get(KV.memories)?.values() ?? []) as Iterable<Memory>);
  const rememberCalls = () =>
    sdk.trigger.mock.calls.filter(([input]) => input.function_id === "mem::remember").length;
  return { sdk, kv, rpc, save, memories, rememberCalls };
}

type ListedTool = {
  name: string;
  annotations: Record<string, unknown>;
  inputSchema: { properties: Record<string, { enum?: string[] }>; required?: string[] };
};

async function listTools(rpc: ReturnType<typeof setup>["rpc"]): Promise<ListedTool[]> {
  return (await rpc("tools/list")).body.result.tools;
}

describe("remote MCP memory_save", () => {
  beforeEach(() => {
    getSearchIndex().clear();
    setIndexPersistence(null);
  });

  afterEach(() => {
    setIndexPersistence(null);
  });

  it.each([
    ["all writes off", false],
    ["only lesson_save on", true],
  ])("stays off the remote surface with %s", async (_label, lessonSave) => {
    const { rpc, save, memories, rememberCalls } = setup(lessonSave, false);

    const tools = await listTools(rpc);
    expect(tools.some((tool) => tool.name === "memory_save")).toBe(false);

    const result = await save({ content: "should not be stored" }, { "x-agentmemory-mcp-client": "claude-web" });
    expect(result.body.result.isError).toBe(true);
    expect(result.body.result.content[0].text).toContain("not exposed");
    expect(rememberCalls()).toBe(0);
    expect(memories()).toEqual([]);
  });

  it("lists memory_save as a write tool without files and with a closed type set", async () => {
    const { rpc } = setup(false, true);
    const tools = await listTools(rpc);

    expect(tools.map((tool) => tool.name).sort()).toEqual(["memory_save", ...READ_ONLY].sort());
    const writable = tools.filter((tool) => tool.annotations.readOnlyHint !== true).map((tool) => tool.name);
    expect(writable).toEqual(["memory_save"]);

    const memorySave = tools.find((tool) => tool.name === "memory_save")!;
    expect(memorySave.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false, destructiveHint: false });
    expect(Object.keys(memorySave.inputSchema.properties).sort()).toEqual(["agentId", "concepts", "content", "project", "type"]);
    expect(memorySave.inputSchema.properties.type.enum).toEqual([
      "pattern",
      "preference",
      "architecture",
      "bug",
      "workflow",
      "fact",
    ]);
    expect(memorySave.inputSchema.required).toEqual(["content"]);
  });

  it("does not change the local memory_save schema", async () => {
    const { sdk } = setup(false, true);
    const local = await sdk.getFunction("mcp::tools::list")({ headers: {}, query_params: {} });
    const memorySave = local.body.tools.find((tool: ListedTool) => tool.name === "memory_save");
    expect(Object.keys(memorySave.inputSchema.properties)).toContain("files");
    expect(memorySave.inputSchema.properties.type.enum).toBeUndefined();
  });

  it("exposes exactly memory_save and memory_lesson_save as writes when both switches are on", async () => {
    const { rpc } = setup(true, true);
    const tools = await listTools(rpc);

    expect(tools).toHaveLength(10);
    const writable = tools.filter((tool) => tool.annotations.readOnlyHint !== true).map((tool) => tool.name).sort();
    expect(writable).toEqual(["memory_lesson_save", "memory_save"]);
    expect(tools.filter((tool) => tool.annotations.readOnlyHint === true).map((tool) => tool.name)).toEqual(READ_ONLY);
  });

  it("rejects writes the remote surface does not offer even with memory_save on", async () => {
    const { rpc, rememberCalls } = setup(false, true);
    for (const name of ["memory_lesson_save", "memory_governance_delete", "memory_consolidate", "memory_export"]) {
      const result = await rpc("tools/call", { name, arguments: { content: "x" } });
      expect(result.body.result.isError).toBe(true);
      expect(result.body.result.content[0].text).toContain("not exposed");
    }
    expect(rememberCalls()).toBe(0);
  });

  it("always stamps remote provenance on the stored memory", async () => {
    const { save, memories } = setup(false, true);

    const first = await save(
      { content: "Remote fact about deploy windows", type: "preference", concepts: "deploy, schedule", project: "ops" },
      { "x-agentmemory-mcp-client": "claude-web" },
    );
    expect(first.body.result.isError).toBeUndefined();
    expect(JSON.parse(first.body.result.content[0].text)).toMatchObject({ success: true });

    await save({ content: "Second remote memory with a bad client tag" }, { "x-agentmemory-mcp-client": "Not A Tag!" });
    await save({ content: "Third remote memory with no client header at all" });

    const byContent = new Map(memories().map((memory) => [memory.content, memory]));
    const tagged = byContent.get("Remote fact about deploy windows")!;
    expect(tagged.origin).toMatchObject({ channel: "agent", detail: "remote-mcp:claude-web" });
    expect(tagged).toMatchObject({ type: "preference", project: "ops", files: [], strength: 7, isLatest: true });
    expect(tagged.concepts).toEqual(["deploy", "schedule"]);
    expect(byContent.get("Second remote memory with a bad client tag")!.origin?.detail).toBe("remote-mcp");
    expect(byContent.get("Third remote memory with no client header at all")!.origin?.detail).toBe("remote-mcp");
  });

  it("stores remote and local saves with the same strength and searchable fields", async () => {
    const { sdk, save, memories } = setup(false, true);
    await save({ content: "alpha beta gamma delta", agentId: "agent-remote" }, { "x-agentmemory-mcp-client": "chatgpt-web" });
    await sdk.getFunction("mcp::tools::call")({
      body: { name: "memory_save", arguments: { content: "alpha beta gamma delta", agentId: "agent-local" } },
      headers: {},
      query_params: {},
    });

    const [remote, local] = ["agent-remote", "agent-local"].map(
      (agentId) => memories().find((memory) => memory.agentId === agentId)!,
    );
    expect(local.origin?.detail).toBeUndefined();
    expect(remote.origin?.detail).toBe("remote-mcp:chatgpt-web");
    for (const field of ["type", "title", "content", "concepts", "files", "strength", "version", "isLatest"] as const) {
      expect(remote[field]).toEqual(local[field]);
    }

    const hits = getSearchIndex().search("alpha gamma", 10);
    const scores = new Map(hits.map((hit) => [hit.obsId, hit.score]));
    expect(scores.get(remote.id)).toBeGreaterThan(0);
    expect(scores.get(remote.id)).toBe(scores.get(local.id));
  });

  it("shows the provenance when a memory is expanded through smart search", async () => {
    const { sdk, kv, save, memories } = setup(false, true);
    registerSmartSearchFunction(sdk as never, kv as never, async () => []);
    await save({ content: "Expandable remote memory" }, { "x-agentmemory-mcp-client": "grok-web" });
    const [memory] = memories();

    const expanded = await sdk.trigger({ function_id: "mem::smart-search", payload: { expandIds: [memory.id] } });
    expect(expanded.results[0].observation.origin).toMatchObject({ channel: "agent", detail: "remote-mcp:grok-web" });
  });

  it.each([
    ["oversized content", { content: "x".repeat(10_001) }, "content exceeds 10000"],
    ["oversized concepts", { content: "ok", concepts: ["a".repeat(300), "b".repeat(300)] }, "concepts exceeds 500"],
    ["oversized project", { content: "ok", project: "p".repeat(201) }, "project exceeds 200"],
    ["oversized agentId", { content: "ok", agentId: "a".repeat(129) }, "agentId exceeds 128"],
    ["unknown type", { content: "ok", type: "secret" }, "type must be one of"],
    ["empty type", { content: "ok", type: "" }, "type must be one of"],
    ["non-string type", { content: "ok", type: 3 }, "type must be one of"],
    ["files", { content: "ok", files: "src/a.ts" }, "files is not accepted"],
    ["empty files", { content: "ok", files: "" }, "files is not accepted"],
    ["files array", { content: "ok", files: [] }, "files is not accepted"],
    ["missing content", { type: "fact" }, "content is required"],
    ["blank content", { content: "   " }, "content is required"],
    ["object project", { content: "ok", project: { name: "x" } }, "project must be a string"],
    ["object concepts", { content: "ok", concepts: { a: 1 } }, "concepts must be"],
    ["concepts array with a non-string", { content: "ok", concepts: ["deploy", 42] }, "concepts must be"],
  ])("rejects %s before storing anything", async (_label, args, message) => {
    const { save, memories, rememberCalls } = setup(true, true);
    const result = await save(args, { "x-agentmemory-mcp-client": "claude-web" });
    expect(result.body.result.isError).toBe(true);
    expect(result.body.result.content[0].text).toContain(message);
    expect(rememberCalls()).toBe(0);
    expect(memories()).toEqual([]);
  });

  it("accepts every allowed type and values exactly at the limits", async () => {
    const { save, memories } = setup(false, true);
    for (const type of ["pattern", "preference", "architecture", "bug", "workflow", "fact"]) {
      const result = await save({ content: `${type} ${"z".repeat(20)} ${type}-${Math.random()}`, type });
      expect(result.body.result.isError).toBeUndefined();
    }
    const atLimit = await save({
      content: `edge ${"q".repeat(9_995)}`,
      concepts: "c".repeat(500),
      project: "p".repeat(200),
      agentId: "a".repeat(128),
    });
    expect(atLimit.body.result.isError).toBeUndefined();
    expect(new Set(memories().map((memory) => memory.type))).toEqual(
      new Set(["pattern", "preference", "architecture", "bug", "workflow", "fact"]),
    );
  });

  it("does not let a remote caller set the provenance through arguments", async () => {
    const { save, memories } = setup(false, true);
    await save(
      { content: "Spoof attempt", originDetail: "local", origin: { channel: "user" } },
      { "x-agentmemory-mcp-client": "claude-web" },
    );
    expect(memories()[0].origin).toMatchObject({ channel: "agent", detail: "remote-mcp:claude-web" });
  });

  it("reports a failed save as a tool error", async () => {
    const { sdk, save } = setup(false, true);
    sdk.trigger.mockImplementationOnce(async () => ({ success: false, error: "content is required" }));
    const failed = await save({ content: "ok" });
    expect(failed.body.result.isError).toBe(true);

    sdk.trigger.mockImplementationOnce(async () => {
      throw new Error("kv down");
    });
    const thrown = await save({ content: "ok" });
    expect(thrown.body.result).toMatchObject({ isError: true, content: [{ type: "text", text: "Internal error" }] });
  });
});
