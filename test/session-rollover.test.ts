import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerContextFunction } from "../src/functions/context.js";
import { registerSelectiveContextFunctions } from "../src/functions/selective-context.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { expandSessionFamily } from "../src/functions/session-rollover.js";
import {
  FINALIZE_DUE_KEY,
  registerSessionFinalizeFunction,
  scheduleSessionFinalize,
} from "../src/functions/session-finalize.js";
import { DedupMap } from "../src/functions/dedup.js";
import { KV } from "../src/state/schema.js";
import { afterKeyedLock, isKeyedLockHeld } from "../src/state/keyed-mutex.js";
import { getSearchIndex } from "../src/functions/search.js";
import type { CompressedObservation, Session } from "../src/types.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const maps: DedupMap[] = [];
afterEach(() => {
  maps.splice(0).forEach((map) => map.stop());
  getSearchIndex().clear();
});

function setup(limit = 2, opts: { captureExplicit?: boolean } = {}) {
  const kv = mockKV();
  const sdk = mockSdk({ looseTrigger: true });
  const map = new DedupMap();
  maps.push(map);
  registerObserveFunction(sdk as never, kv as never, map, limit, opts.captureExplicit ?? false);
  registerCaptureFunctions(sdk as never, kv as never);
  registerContextFunction(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never);
  return { kv, sdk };
}

function makePayload(sessionId: string, n: number, overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    hookType: "post_tool_use",
    project: "demo",
    cwd: "/tmp/demo",
    timestamp: new Date(Date.UTC(2026, 10, 27, 0, 0, n)).toISOString(),
    data: { tool_name: "Bash", tool_input: { command: `echo step-${n}` }, tool_output: `step-${n}` },
    ...overrides,
  };
}

describe("server-side session rollover", () => {
  it("rolls over into linked segments across multiple caps, seals old segments outside locks, and indexes new segments", async () => {
    const prevAutoCompress = process.env.AGENTMEMORY_AUTO_COMPRESS;
    process.env.AGENTMEMORY_AUTO_COMPRESS = "true";
    try {
      const { kv, sdk } = setup(2);
      const stoppedEvents: Array<{ sessionId: string; rootLockHeld: boolean; segLockHeld: boolean }> = [];
      const compressEvents: Array<{ sessionId: string; observationId: string; rootLockHeld: boolean }> = [];

      sdk.registerFunction("event::session::stopped", async (p: unknown) => {
        const sid = (p as { sessionId: string }).sessionId;
        stoppedEvents.push({
          sessionId: sid,
          rootLockHeld: isKeyedLockHeld("obs:sess-roll"),
          segLockHeld: isKeyedLockHeld(`obs:${sid}`),
        });
        return { ok: true };
      });
      sdk.registerFunction("mem::compress", async (p: unknown) => {
        const { sessionId, observationId } = p as { sessionId: string; observationId: string };
        compressEvents.push({
          sessionId,
          observationId,
          rootLockHeld: isKeyedLockHeld("obs:sess-roll"),
        });
        return { ok: true };
      });

      const results = [];
      for (let i = 1; i <= 5; i++) {
        results.push(await sdk.trigger("mem::observe", makePayload("sess-roll", i)) as Record<string, unknown>);
      }

      expect(results.every((r) => typeof r.observationId === "string")).toBe(true);
      expect(results.map((r) => r.sessionId)).toEqual([
        "sess-roll",
        "sess-roll",
        "sess-roll--seg-2",
        "sess-roll--seg-2",
        "sess-roll--seg-3",
      ]);

      expect(await kv.list(KV.observations("sess-roll"))).toHaveLength(2);
      expect(await kv.list(KV.observations("sess-roll--seg-2"))).toHaveLength(2);
      expect(await kv.list(KV.observations("sess-roll--seg-3"))).toHaveLength(1);

      const root = await kv.get<Session>(KV.sessions, "sess-roll");
      const seg2 = await kv.get<Session>(KV.sessions, "sess-roll--seg-2");
      const seg3 = await kv.get<Session>(KV.sessions, "sess-roll--seg-3");
      expect(root).toMatchObject({ status: "completed", activeSegmentId: "sess-roll--seg-3" });
      expect(seg2).toMatchObject({ status: "completed", parentSessionId: "sess-roll" });
      expect(seg3).toMatchObject({ status: "active", parentSessionId: "sess-roll", observationCount: 1 });

      // Deferred triggers ran AFTER locks were released
      expect(stoppedEvents).toEqual([
        { sessionId: "sess-roll", rootLockHeld: false, segLockHeld: false },
        { sessionId: "sess-roll--seg-2", rootLockHeld: false, segLockHeld: false },
      ]);
      expect(compressEvents).toHaveLength(5);
      expect(compressEvents).toEqual(
        results.map((r) => ({
          observationId: r.observationId as string,
          sessionId: r.sessionId as string,
          rootLockHeld: false,
        })),
      );

      // Project session index includes the rolled-over segments
      const indexEntries = (await kv.get<Array<{ id: string }>>(KV.projectSessionsIndex, "demo")) ?? [];
      expect(indexEntries.map((e) => e.id)).toEqual(
        expect.arrayContaining(["sess-roll", "sess-roll--seg-2", "sess-roll--seg-3"]),
      );
    } finally {
      if (prevAutoCompress === undefined) delete process.env.AGENTMEMORY_AUTO_COMPRESS;
      else process.env.AGENTMEMORY_AUTO_COMPRESS = prevAutoCompress;
    }
  });

  it("recovers parked dead letters via capture/retry into seg-2 and deduplicates subsequent client retries", async () => {
    const { kv, sdk } = setup(2);
    const stopped: string[] = [];
    sdk.registerFunction("event::session::stopped", async (p: unknown) => {
      stopped.push((p as { sessionId: string }).sessionId);
      return { ok: true };
    });

    // Seed an already-full completed root session (like production e4c82e3b)
    await sdk.trigger("mem::observe", makePayload("sess-dead", 1));
    await sdk.trigger("mem::observe", makePayload("sess-dead", 2));
    await kv.update(KV.sessions, "sess-dead", [{ path: "status", value: "completed" }]);

    // Park two dead letters manually in capture inbox
    const p3 = makePayload("sess-dead", 3);
    const p4 = makePayload("sess-dead", 4);
    await kv.set(KV.captureInbox, "cap_dead_3", {
      key: "cap_dead_3",
      eventId: "evh_deadletter000003",
      eventSource: "client",
      sessionId: "sess-dead",
      project: "demo",
      hookType: "post_tool_use",
      observationId: "obs_dead_3_aaaaaaaaaaaa",
      status: "dead",
      attempts: 1,
      acceptedAt: p3.timestamp,
      updatedAt: p3.timestamp,
      deadAt: p3.timestamp,
      lastError: "Session observation limit reached (2)",
      payload: p3,
    });
    await kv.set(KV.captureInbox, "cap_dead_4", {
      key: "cap_dead_4",
      eventId: "evh_deadletter000004",
      eventSource: "client",
      sessionId: "sess-dead",
      project: "demo",
      hookType: "post_tool_use",
      observationId: "obs_dead_4_bbbbbbbbbbbb",
      status: "dead",
      attempts: 1,
      acceptedAt: p4.timestamp,
      updatedAt: p4.timestamp,
      deadAt: p4.timestamp,
      lastError: "Session observation limit reached (2)",
      payload: p4,
    });

    const retry = await sdk.trigger("mem::capture-retry", { all: true }) as Record<string, number>;
    expect(retry).toEqual({ matched: 2, recovered: 2, dead: 0, waiting: 0 });
    expect(await kv.list(KV.observations("sess-dead--seg-2"))).toHaveLength(2);
    // Already-completed root must NOT re-fire event::session::stopped
    expect(stopped).toEqual([]);

    // Now test normal client capture + duplicate retry across rollover
    const p5 = makePayload("sess-dead", 5);
    const cap1 = await sdk.trigger("mem::capture", { payload: p5, eventId: "evh_clientretry00005" }) as Record<string, unknown>;
    expect(cap1).toMatchObject({ status: "accepted", state: "completed" });
    expect(await kv.list(KV.observations("sess-dead--seg-3"))).toHaveLength(1);

    const cap2 = await sdk.trigger("mem::capture", { payload: p5, eventId: "evh_clientretry00005" }) as Record<string, unknown>;
    expect(cap2).toMatchObject({ status: "duplicate", state: "completed", deduplicated: true });
    expect(await kv.list(KV.observations("sess-dead--seg-3"))).toHaveLength(1);
  });

  it("deduplicates cross-segment event_id retries and keeps prompt-ledger keyed on root", async () => {
    const { kv, sdk } = setup(2);
    const id1 = randomUUID();
    const first = await sdk.trigger("mem::observe", makePayload("sess-dedup", 1, { event_id: id1 })) as Record<string, unknown>;
    await sdk.trigger("mem::observe", makePayload("sess-dedup", 2));
    // Roll over to seg-2 with a live prompt
    await sdk.trigger("mem::observe", {
      sessionId: "sess-dedup",
      hookType: "prompt_submit",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-27T00:01:00.000Z",
      data: { prompt: "check live prompt dedup across rollover" },
    });

    // Retry event_id from seg-1 after seg-2 is active
    const dup = await sdk.trigger("mem::observe", makePayload("sess-dedup", 1, { event_id: id1 })) as Record<string, unknown>;
    expect(dup).toMatchObject({ observationId: first.observationId, sessionId: "sess-dedup", deduplicated: true });
    expect(await kv.list(KV.observations("sess-dedup--seg-2"))).toHaveLength(1);

    // Backfill prompt targeting raw root session deduplicates against seg-2 live prompt
    const backfill = await sdk.trigger("mem::observe", {
      sessionId: "sess-dedup",
      hookType: "prompt_submit",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-27T00:02:00.000Z",
      data: { prompt: "check live prompt dedup across rollover", backfill: true },
    }) as Record<string, unknown>;
    expect(backfill).toMatchObject({ deduplicated: true });
    expect(await kv.list(KV.observations("sess-dedup--seg-2"))).toHaveLength(1);
  });

  it("preserves explicit memory capture (記住：) on a rolled-over segment", async () => {
    const { kv, sdk } = setup(1, { captureExplicit: true });
    registerSelectiveContextFunctions(sdk as never, kv as never, {
      namespace: "default",
      judge: async () => [],
      captureJudge: async () => "project_rule",
    });

    await sdk.trigger("mem::observe", makePayload("sess-remember", 1, {
      data: { tool_name: "Bash", tool_input: { command: "ls" }, tool_output: "ok", contextProjectId: "proj-1" },
    }));

    const saved = await sdk.trigger("mem::observe", {
      sessionId: "sess-remember",
      hookType: "prompt_submit",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-27T00:01:00.000Z",
      data: {
        prompt: "記住：always keep rollover segments bounded",
        explicitMemoryRequest: true,
        contextProjectId: "proj-1",
      },
    }) as { sessionId?: string; knowledgeCapture?: { success: boolean; action?: string } };

    expect(saved.sessionId).toBe("sess-remember--seg-2");
    expect(saved.knowledgeCapture).toMatchObject({ success: true, action: "saved" });
  });

  it("preserves rolled-over root lifecycle on session/start resume and routes session/end to active segment", async () => {
    const { kv, sdk } = setup(1);
    const stopped: string[] = [];
    sdk.registerFunction("event::session::stopped", async (p: unknown) => {
      stopped.push((p as { sessionId: string }).sessionId);
      return { ok: true };
    });

    await sdk.trigger("mem::observe", makePayload("sess-life", 1));
    await sdk.trigger("mem::observe", makePayload("sess-life", 2));
    const rootBefore = await kv.get<Session>(KV.sessions, "sess-life");
    expect(rootBefore).toMatchObject({ status: "completed", activeSegmentId: "sess-life--seg-2" });

    // Resume calls POST /agentmemory/session/start with raw root sessionId
    const startRes = await sdk.trigger("api::session::start", {
      body: { sessionId: "sess-life", project: "demo", cwd: "/tmp/demo-updated" },
    }) as { status_code: number; body: { session: Session } };
    expect(startRes.status_code).toBe(200);
    const rootAfter = await kv.get<Session>(KV.sessions, "sess-life");
    expect(rootAfter).toMatchObject({
      status: "completed",
      startedAt: rootBefore!.startedAt,
      endedAt: rootBefore!.endedAt,
      activeSegmentId: "sess-life--seg-2",
      cwd: "/tmp/demo-updated",
    });

    // POST /agentmemory/session/end with raw root sessionId ends sess-life--seg-2
    stopped.length = 0;
    const endRes = await sdk.trigger("api::session::end", {
      body: { sessionId: "sess-life", final: true },
    }) as { status_code: number; body: { ended: boolean } };
    expect(endRes.status_code).toBe(200);
    expect(endRes.body.ended).toBe(true);
    expect((await kv.get<Session>(KV.sessions, "sess-life--seg-2"))?.status).toBe("completed");
    expect(stopped).toEqual(["sess-life--seg-2"]);
  });

  it("excludes rolled-over child segments from mem::context and selective-context self-recall", async () => {
    const { kv, sdk } = setup(1);
    await sdk.trigger("mem::observe", makePayload("sess-ctx", 1));
    await sdk.trigger("mem::observe", makePayload("sess-ctx", 2));
    await sdk.trigger("mem::observe", makePayload("sess-other", 3));

    const ctx = await sdk.trigger("mem::context", {
      sessionId: "sess-ctx",
      project: "demo",
      budget: 4000,
    }) as { context: string };
    expect(ctx.context).toContain("step-3");
    expect(ctx.context).not.toContain("step-2");

    // Verify selective-context expands family and uses listKeys (not kv.list) on observations
    const seg2Obs = await kv.list<CompressedObservation>(KV.observations("sess-ctx--seg-2"));
    const seg2ObsId = seg2Obs[0]!.id;
    const otherObs = await kv.list<CompressedObservation>(KV.observations("sess-other"));
    const otherObsId = otherObs[0]!.id;

    let seenCandidates: Array<{ id: string }> = [];
    const listKeysSpy = vi.spyOn(kv, "listKeys");
    const listObsSpy = vi.spyOn(kv, "list");

    const scSdk = mockSdk({ looseTrigger: true });
    scSdk.registerFunction("mem::smart-search", async () => ({
      results: [
        { obsId: seg2ObsId, sessionId: "sess-ctx--seg-2", title: "step-2", narrative: "step-2", score: 10 },
        { obsId: otherObsId, sessionId: "sess-other", title: "step-3", narrative: "step-3", score: 9 },
      ],
    }));
    registerSelectiveContextFunctions(scSdk as never, kv as never, {
      namespace: "default",
      judge: async (_req, candidates) => {
        seenCandidates = candidates.map((c) => ({ id: c.id }));
        return [];
      },
    });

    await scSdk.trigger("mem::selective-context", {
      prompt: "what happened?",
      project: "demo",
      sessionId: "sess-ctx",
      recallHistory: true,
    });

    expect(seenCandidates.map((c) => c.id)).not.toContain(`observation:${seg2ObsId}`);
    expect(seenCandidates.map((c) => c.id)).toContain(`observation:${otherObsId}`);
    expect(listKeysSpy).toHaveBeenCalledWith(KV.observations("sess-ctx"));
    expect(listKeysSpy).toHaveBeenCalledWith(KV.observations("sess-ctx--seg-2"));
    const obsListCalls = listObsSpy.mock.calls.filter(([scope]) => scope.startsWith("mem:obs:"));
    expect(obsListCalls).toHaveLength(0);
  });

  it("falls back to cap error when root sessionId is too long to append --seg-2 within 200 chars", async () => {
    const { sdk } = setup(1);
    const longId = "s".repeat(196);
    const first = await sdk.trigger("mem::observe", makePayload(longId, 1)) as Record<string, unknown>;
    expect(typeof first.observationId).toBe("string");
    const second = await sdk.trigger("mem::observe", makePayload(longId, 2)) as Record<string, unknown>;
    expect(second).toMatchObject({ success: false, error: "Session observation limit reached (1)" });
  });

  it("reuses preloaded sessions and degrades softly when KV fails during mem::context exclusion", async () => {
    const { kv, sdk } = setup(2);
    await sdk.trigger("mem::observe", makePayload("sess-ctx-cache", 1));
    await sdk.trigger("mem::observe", makePayload("sess-ctx-other", 2));

    let currentGets = 0;
    const origGet = kv.get;
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === KV.sessions && key === "sess-ctx-cache") currentGets++;
      return origGet<T>(scope, key);
    };
    const res = await sdk.trigger("mem::context", { sessionId: "sess-ctx-cache", project: "demo" }) as { context: string };
    expect(currentGets).toBe(1);
    expect(res.context).toContain("step-2");

    // Transient KV error on uncached session lookup must degrade softly instead of throwing
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === KV.sessions && key === "sess-missing-transient") {
        throw new Error("transient kv error");
      }
      return origGet<T>(scope, key);
    };
    const soft = await sdk.trigger("mem::context", {
      sessionId: "sess-missing-transient",
      project: "demo",
    }) as { context: string };
    expect(soft.context).toContain("step-2");
  });

  it("checks durable stored observations before claiming backfill prompt ledger entries", async () => {
    const { sdk } = setup(10);
    const first = await sdk.trigger("mem::observe", {
      sessionId: "sess-bf",
      hookType: "prompt_submit",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-27T00:00:01.000Z",
      eventId: "evh_backfill_11111111",
      observationId: "obs_backfill_11111111",
      data: { prompt: "shared prompt text", backfill: true },
    }) as Record<string, unknown>;
    expect(first.observationId).toBe("obs_backfill_11111111");

    await sdk.trigger("mem::observe", {
      sessionId: "sess-bf",
      hookType: "prompt_submit",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-27T00:00:02.000Z",
      eventId: "evh_live_22222222",
      observationId: "obs_live_22222222",
      data: { prompt: "shared prompt text" },
    });

    // Durable replay of already-stored backfill observation must return its observationId
    // without consuming the live prompt's ledger claim.
    const replay = await sdk.trigger("mem::observe", {
      sessionId: "sess-bf",
      hookType: "prompt_submit",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-27T00:00:01.000Z",
      eventId: "evh_backfill_11111111",
      observationId: "obs_backfill_11111111",
      data: { prompt: "shared prompt text", backfill: true },
    }) as Record<string, unknown>;
    expect(replay).toMatchObject({
      observationId: "obs_backfill_11111111",
      sessionId: "sess-bf",
      deduplicated: true,
      existing: true,
    });

    // A later distinct backfill duplicate of the live prompt must still be claimed/deduplicated.
    const genuineDup = await sdk.trigger("mem::observe", {
      sessionId: "sess-bf",
      hookType: "prompt_submit",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-27T00:00:03.000Z",
      eventId: "evh_backfill_33333333",
      observationId: "obs_backfill_33333333",
      data: { prompt: "shared prompt text", backfill: true },
    }) as Record<string, unknown>;
    expect(genuineDup).toEqual({ deduplicated: true, sessionId: "sess-bf" });
  });

  it("refuses rollover when root is missing and payload lacks project/cwd, and indexes created root when present", async () => {
    const { kv, sdk } = setup(1);
    await sdk.trigger("mem::observe", {
      sessionId: "sess-noproj",
      hookType: "post_tool_use",
      timestamp: "2026-11-27T00:00:01.000Z",
      data: { tool_name: "Bash", tool_input: { command: "echo 1" } },
    });
    const blocked = await sdk.trigger("mem::observe", {
      sessionId: "sess-noproj",
      hookType: "post_tool_use",
      timestamp: "2026-11-27T00:00:02.000Z",
      data: { tool_name: "Bash", tool_input: { command: "echo 2" } },
    }) as Record<string, unknown>;
    expect(blocked).toMatchObject({ success: false, error: "Session observation limit reached (1)" });
    expect(await kv.get(KV.sessions, "sess-noproj")).toBeNull();
    expect(await kv.get(KV.sessions, "sess-noproj--seg-2")).toBeNull();

    // When a later observation supplies project + cwd, rollover creates and indexes both root and seg-2.
    const rolled = await sdk.trigger("mem::observe", makePayload("sess-noproj", 3)) as Record<string, unknown>;
    expect(rolled.sessionId).toBe("sess-noproj--seg-2");
    const indexEntries = (await kv.get<Array<{ id: string }>>(KV.projectSessionsIndex, "demo")) ?? [];
    expect(indexEntries.map((e) => e.id)).toEqual(
      expect.arrayContaining(["sess-noproj", "sess-noproj--seg-2"]),
    );
  });

  it("preserves contextProjectId on session/start only when project matches, and reactivates rolled active segment on resume", async () => {
    const prevIdle = process.env.AGENTMEMORY_FINALIZE_IDLE_MS;
    process.env.AGENTMEMORY_FINALIZE_IDLE_MS = "0";
    try {
      const { kv, sdk } = setup(1);
      const stopped: string[] = [];
      sdk.registerFunction("event::session::stopped", async (p: unknown) => {
        stopped.push((p as { sessionId: string }).sessionId);
        return { ok: true };
      });

      // Non-rolled session: same project keeps contextProjectId, different project clears it
      await kv.set(KV.sessions, "sess-ctxproj", {
        id: "sess-ctxproj",
        project: "proj-old",
        cwd: "/old",
        contextProjectId: "ctx-old",
        startedAt: "2026-11-27T00:00:00.000Z",
        status: "active",
        observationCount: 1,
      });
      await sdk.trigger("api::session::start", {
        body: { sessionId: "sess-ctxproj", project: "proj-old", cwd: "/old-2" },
      });
      expect((await kv.get<Session>(KV.sessions, "sess-ctxproj"))?.contextProjectId).toBe("ctx-old");
      await sdk.trigger("api::session::start", {
        body: { sessionId: "sess-ctxproj", project: "proj-new", cwd: "/new" },
      });
      expect((await kv.get<Session>(KV.sessions, "sess-ctxproj"))?.contextProjectId).toBeUndefined();

      // Rolled-over session: end -> resume with new agentId/cwd -> end again
      await sdk.trigger("mem::observe", makePayload("sess-resume", 1));
      await sdk.trigger("mem::observe", makePayload("sess-resume", 2));
      const end1 = await sdk.trigger("api::session::end", {
        body: { sessionId: "sess-resume", final: true },
      }) as { body: { ended: boolean } };
      expect(end1.body.ended).toBe(true);

      await sdk.trigger("api::session::start", {
        body: { sessionId: "sess-resume", project: "demo", cwd: "/tmp/demo-2", agentId: "agent-resumed" },
      });
      const seg2Resumed = await kv.get<Session>(KV.sessions, "sess-resume--seg-2");
      expect(seg2Resumed).toMatchObject({
        status: "active",
        cwd: "/tmp/demo-2",
        agentId: "agent-resumed",
      });
      expect(seg2Resumed?.endedAt).toBeUndefined();

      stopped.length = 0;
      const end2 = await sdk.trigger("api::session::end", {
        body: { sessionId: "sess-resume", final: true },
      }) as { body: { ended: boolean } };
      expect(end2.body.ended).toBe(true);
      expect(stopped).toEqual(["sess-resume--seg-2"]);
    } finally {
      if (prevIdle === undefined) delete process.env.AGENTMEMORY_FINALIZE_IDLE_MS;
      else process.env.AGENTMEMORY_FINALIZE_IDLE_MS = prevIdle;
    }
  });

  it("retries api::session::end when an active rollover advances activeSegmentId mid-call", async () => {
    const { kv, sdk } = setup(1);
    const stopped: string[] = [];
    sdk.registerFunction("event::session::stopped", async (p: unknown) => {
      stopped.push((p as { sessionId: string }).sessionId);
      return { ok: true };
    });

    await sdk.trigger("mem::observe", makePayload("sess-race", 1));
    await sdk.trigger("mem::observe", makePayload("sess-race", 2));
    stopped.length = 0;

    // Simulate api::session::end initially seeing the stale pre-rollover root before the rollover pointer is read.
    let rootReads = 0;
    const origGet = kv.get;
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === KV.sessions && key === "sess-race" && rootReads++ === 0) {
        const real = await origGet<Session>(scope, key);
        return (real ? { ...real, activeSegmentId: undefined } : null) as T;
      }
      return origGet<T>(scope, key);
    };

    const endRes = await sdk.trigger("api::session::end", {
      body: { sessionId: "sess-race", final: true },
    }) as { body: { ended: boolean } };
    expect(endRes.body.ended).toBe(true);
    expect((await kv.get<Session>(KV.sessions, "sess-race--seg-2"))?.status).toBe("completed");
    expect(stopped).toEqual(["sess-race--seg-2"]);
  });

  it("expands Hermes verifiedSessionIds across rolled-over agent-less segments", async () => {
    const { kv, sdk } = setup(1);
    await sdk.trigger("mem::observe", makePayload("sess-h-past", 1));
    const obs2 = await sdk.trigger("mem::observe", {
      sessionId: "sess-h-past",
      hookType: "stop",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-26T00:00:02.000Z",
      data: { last_assistant_message: "We decided to keep server-side rollover segments linked." },
    }) as { observationId: string; sessionId: string };
    expect(obs2.sessionId).toBe("sess-h-past--seg-2");

    const row = await kv.get<CompressedObservation>(KV.observations("sess-h-past--seg-2"), obs2.observationId);
    await kv.set(KV.observations("sess-h-past--seg-2"), obs2.observationId, {
      ...row!,
      type: "decision",
      title: "Rollover segment linkage decision",
      confidence: 0.9,
      narrative: "We decided to keep server-side rollover segments linked.",
    });
    await kv.set(KV.sessions, "sess-h-cur", {
      id: "sess-h-cur",
      project: "demo",
      cwd: "/tmp/demo",
      startedAt: "2026-11-27T00:00:00.000Z",
      status: "active",
      observationCount: 0,
    });

    const scSdk = mockSdk({ looseTrigger: true });
    scSdk.registerFunction("mem::smart-search", async () => ({
      results: [{ obsId: obs2.observationId, sessionId: "sess-h-past--seg-2", score: 10 }],
    }));
    let seenCandidates: string[] = [];
    registerSelectiveContextFunctions(scSdk as never, kv as never, {
      namespace: "default",
      judge: async (_req, candidates) => {
        seenCandidates = candidates.map((c) => c.id);
        return [];
      },
    });

    await scSdk.trigger("mem::selective-context", {
      prompt: "what did we decide about rollover?",
      project: "demo",
      hermes: {
        sessionId: "sess-h-cur",
        ownerId: "owner-1",
        visibility: "private",
        verifiedSessionIds: ["sess-h-cur", "sess-h-past"],
      },
    });
    expect(seenCandidates).toContain(`observation:${obs2.observationId}`);
  });

  it("adopts existing segments without overwriting them when the root session row is deleted", async () => {
    const { kv, sdk } = setup(2);
    const stopped: string[] = [];
    sdk.registerFunction("event::session::stopped", async (p: unknown) => {
      stopped.push((p as { sessionId: string }).sessionId);
      return { ok: true };
    });

    for (let i = 1; i <= 5; i++) {
      await sdk.trigger("mem::observe", makePayload("sess-orphan", i));
    }
    const seg2Before = structuredClone(await kv.get<Session>(KV.sessions, "sess-orphan--seg-2"));
    expect(seg2Before).toMatchObject({
      parentSessionId: "sess-orphan",
      status: "completed",
      observationCount: 2,
    });
    expect(typeof seg2Before?.endedAt).toBe("string");

    // Remove the root row (e.g. eviction or snapshot/import overwrite)
    await kv.delete(KV.sessions, "sess-orphan");
    stopped.length = 0;

    const r6 = await sdk.trigger("mem::observe", makePayload("sess-orphan", 6)) as Record<string, unknown>;
    const r7 = await sdk.trigger("mem::observe", makePayload("sess-orphan", 7)) as Record<string, unknown>;
    const r8 = await sdk.trigger("mem::observe", makePayload("sess-orphan", 8)) as Record<string, unknown>;

    expect([r6.sessionId, r7.sessionId, r8.sessionId]).toEqual([
      "sess-orphan--seg-3",
      "sess-orphan--seg-4",
      "sess-orphan--seg-4",
    ]);

    // seg-2 must remain untouched and must NOT re-fire stopped
    const seg2After = await kv.get<Session>(KV.sessions, "sess-orphan--seg-2");
    expect(seg2After).toEqual(seg2Before);
    expect(await kv.list(KV.observations("sess-orphan--seg-2"))).toHaveLength(2);
    expect(await kv.list(KV.observations("sess-orphan--seg-3"))).toHaveLength(2);
    expect(await kv.list(KV.observations("sess-orphan--seg-4"))).toHaveLength(2);
    expect(stopped).toEqual(["sess-orphan--seg-3"]);

    const restoredRoot = await kv.get<Session>(KV.sessions, "sess-orphan");
    expect(restoredRoot).toMatchObject({
      status: "completed",
      activeSegmentId: "sess-orphan--seg-4",
      observationCount: 2,
    });
  });

  it("excludes preloaded child segments in mem::context even when root KV lookup fails", async () => {
    const { kv, sdk } = setup(1);
    await sdk.trigger("mem::observe", makePayload("sess-cf", 1));
    await sdk.trigger("mem::observe", makePayload("sess-cf", 2));
    await sdk.trigger("mem::observe", makePayload("sess-other-cf", 3));

    const origGet = kv.get;
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === KV.sessions && key === "sess-cf") {
        throw new Error("root read failed");
      }
      return origGet<T>(scope, key);
    };

    const ctx = await sdk.trigger("mem::context", {
      sessionId: "sess-cf",
      project: "demo",
      budget: 4000,
    }) as { context: string };
    expect(ctx.context).toContain("step-3");
    expect(ctx.context).not.toContain("step-2");
  });

  it("verifies parentSessionId in expandSessionFamily, skips unowned/rowless scopes, and preserves parentSessionId on direct segment start", async () => {
    const { kv, sdk } = setup(1);
    // Unrelated session occupying R--seg-2 and rowless orphan observations occupying R--seg-3
    await kv.set(KV.sessions, "sess-col--seg-2", {
      id: "sess-col--seg-2",
      project: "demo",
      cwd: "/tmp/demo",
      startedAt: "2026-11-26T00:00:00.000Z",
      status: "active",
      observationCount: 1,
    });
    await kv.set(KV.observations("sess-col--seg-3"), "obs_unowned_1", {
      id: "obs_unowned_1",
      sessionId: "sess-col--seg-3",
      timestamp: "2026-11-26T00:00:01.000Z",
      type: "change",
      title: "unowned",
      narrative: "unowned",
      facts: [],
      concepts: [],
      files: [],
      importance: 5,
      confidence: 0.3,
    });

    await sdk.trigger("mem::observe", makePayload("sess-col", 1));
    const rolled = await sdk.trigger("mem::observe", makePayload("sess-col", 2)) as Record<string, unknown>;
    expect(rolled.sessionId).toBe("sess-col--seg-4");
    expect(await kv.get(KV.sessions, "sess-col--seg-3")).toBeNull();
    expect(await kv.list(KV.observations("sess-col--seg-3"))).toHaveLength(1);

    // expandSessionFamily must NOT include unrelated seg-2 or unowned seg-3
    const family = await expandSessionFamily(kv as never, ["sess-col"]);
    expect([...family].sort()).toEqual(["sess-col", "sess-col--seg-4"]);

    // Direct session/start on seg-4 must preserve parentSessionId
    await sdk.trigger("api::session::start", {
      body: { sessionId: "sess-col--seg-4", project: "demo", cwd: "/tmp/demo-direct" },
    });
    expect((await kv.get<Session>(KV.sessions, "sess-col--seg-4"))?.parentSessionId).toBe("sess-col");
  });

  it("deduplicates replayed segment event_id when the root session row is missing", async () => {
    const { kv, sdk } = setup(1);
    await sdk.trigger("mem::observe", makePayload("sess-miss", 1));
    const seg2EventId = randomUUID();
    const obs2 = await sdk.trigger("mem::observe", makePayload("sess-miss", 2, { event_id: seg2EventId })) as Record<string, unknown>;
    expect(obs2.sessionId).toBe("sess-miss--seg-2");

    await kv.delete(KV.sessions, "sess-miss");
    const replay = await sdk.trigger("mem::observe", makePayload("sess-miss", 2, { event_id: seg2EventId })) as Record<string, unknown>;
    expect(replay).toMatchObject({
      observationId: obs2.observationId,
      sessionId: "sess-miss--seg-2",
      deduplicated: true,
    });
    expect(await kv.get(KV.sessions, "sess-miss--seg-3")).toBeNull();
  });

  it("deletes all verified rolled-over segments when mem::forget targets the root sessionId", async () => {
    const { kv, sdk } = setup(1);
    registerRememberFunction(sdk as never, kv as never);
    await sdk.trigger("mem::observe", makePayload("sess-fg", 1));
    await sdk.trigger("mem::observe", makePayload("sess-fg", 2));
    await sdk.trigger("mem::observe", makePayload("sess-keep", 3));
    await kv.set(KV.summaries, "sess-fg--seg-2", {
      sessionId: "sess-fg--seg-2",
      project: "demo",
      title: "seg2",
      narrative: "seg2 summary",
      keyDecisions: [],
      filesModified: [],
      observationCount: 1,
      createdAt: "2026-11-27T00:00:05.000Z",
    });

    const forgotten = await sdk.trigger("mem::forget", { sessionId: "sess-fg" }) as { success: boolean; deleted: number };
    expect(forgotten.success).toBe(true);
    expect(await kv.get(KV.sessions, "sess-fg")).toBeNull();
    expect(await kv.get(KV.sessions, "sess-fg--seg-2")).toBeNull();
    expect(await kv.list(KV.observations("sess-fg"))).toHaveLength(0);
    expect(await kv.list(KV.observations("sess-fg--seg-2"))).toHaveLength(0);
    expect(await kv.get(KV.summaries, "sess-fg--seg-2")).toBeNull();
    // Unrelated session stays untouched
    expect(await kv.get(KV.sessions, "sess-keep")).not.toBeNull();
    expect(await kv.list(KV.observations("sess-keep"))).toHaveLength(1);
  });

  it("returns knowledge_changed in selective-context if a concurrent rollover adds a segment mid-call", async () => {
    const { kv, sdk } = setup(1);
    await sdk.trigger("mem::observe", makePayload("sess-sc-race", 1));
    const other = await sdk.trigger("mem::observe", {
      sessionId: "sess-sc-other",
      hookType: "stop",
      project: "demo",
      cwd: "/tmp/demo",
      timestamp: "2026-11-26T00:00:02.000Z",
      data: { last_assistant_message: "Always verify rollover exclusion snapshots." },
    }) as { observationId: string };
    const row = await kv.get<CompressedObservation>(KV.observations("sess-sc-other"), other.observationId);
    await kv.set(KV.observations("sess-sc-other"), other.observationId, {
      ...row!,
      type: "decision",
      title: "Rollover exclusion rule",
      confidence: 0.9,
      narrative: "Always verify rollover exclusion snapshots.",
    });

    const scSdk = mockSdk({ looseTrigger: true });
    scSdk.registerFunction("mem::smart-search", async () => ({
      results: [{ obsId: other.observationId, sessionId: "sess-sc-other", score: 10 }],
    }));
    registerSelectiveContextFunctions(scSdk as never, kv as never, {
      namespace: "default",
      judge: async (_req, candidates) => {
        // Trigger a concurrent rollover on sess-sc-race while the judge is running
        await sdk.trigger("mem::observe", makePayload("sess-sc-race", 2));
        return candidates.flatMap((c) => c.spans.map((s) => ({
          knowledgeId: c.id,
          revision: c.revision,
          spanId: s.id,
          useful: 0.95,
          compatibility: "compatible" as const,
          addition: "adds" as const,
        })));
      },
    });

    const res = await scSdk.trigger("mem::selective-context", {
      prompt: "how should rollover exclusion work?",
      project: "demo",
      sessionId: "sess-sc-race",
      recallHistory: true,
    }) as { status: string; error?: string };
    expect(res).toMatchObject({ status: "unavailable", error: "knowledge_changed" });
  });

  it("keeps finalize:due scheduled when observe reopens a session concurrently with session-finalize or api::session::end", async () => {
    const prevIdle = process.env.AGENTMEMORY_FINALIZE_IDLE_MS;
    process.env.AGENTMEMORY_FINALIZE_IDLE_MS = "60000";
    try {
      const { kv, sdk } = setup(10);
      registerSessionFinalizeFunction(sdk as never, kv as never);

      const t0 = Date.UTC(2026, 10, 27, 0, 0, 0);
      for (const [sid, mode] of [
        ["sess-fin-reopen-race", "finalize"],
        ["sess-end-reopen-race", "end"],
      ] as const) {
        await kv.set(KV.sessions, sid, {
          id: sid,
          project: "demo",
          cwd: "/tmp/demo",
          startedAt: new Date(t0).toISOString(),
          updatedAt: new Date(t0).toISOString(),
          status: "active",
          observationCount: 1,
        });
        if (mode === "finalize") {
          await scheduleSessionFinalize(kv as never, sid, t0 + 60_000);
        }

        const origUpdate = kv.update.bind(kv);
        let injectedObserve = false;
        kv.update = (async (scope: string, key: string, ops: unknown) => {
          const res = await origUpdate(scope, key, ops as never);
          if (scope === KV.sessions && key === sid && !injectedObserve) {
            injectedObserve = true;
            afterKeyedLock(`obs:${sid}`, async () => {
              await sdk.trigger("mem::observe", makePayload(sid, 120));
            });
          }
          return res;
        }) as typeof kv.update;

        if (mode === "finalize") {
          await sdk.trigger("mem::session-finalize", { now: t0 + 120_000 });
        } else {
          await sdk.trigger("api::session::end", { body: { sessionId: sid } });
        }
        kv.update = origUpdate;

        expect(injectedObserve).toBe(true);
        const afterSession = await kv.get<Session>(KV.sessions, sid);
        const afterDue = await kv.get<Record<string, number>>(KV.config, FINALIZE_DUE_KEY);
        expect(afterSession?.status).toBe("active");
        expect(afterDue?.[sid]).toBeTypeOf("number");
      }
    } finally {
      if (prevIdle === undefined) delete process.env.AGENTMEMORY_FINALIZE_IDLE_MS;
      else process.env.AGENTMEMORY_FINALIZE_IDLE_MS = prevIdle;
    }
  });

  it("reconciles root.activeSegmentId when forgetting a child segment and preserves parentSessionId on dangling pointer recovery", async () => {
    const { kv, sdk } = setup(2);
    registerRememberFunction(sdk as never, kv as never);

    // Case 1: forgetting seg-3 falls back root.activeSegmentId to seg-2 so seg-2 stays in family
    const multiId = "sess-forget-seg3";
    for (let i = 1; i <= 5; i++) {
      await sdk.trigger("mem::observe", makePayload(multiId, i));
    }
    await sdk.trigger("mem::forget", { sessionId: `${multiId}--seg-3` });
    expect((await kv.get<Session>(KV.sessions, multiId))?.activeSegmentId).toBe(`${multiId}--seg-2`);
    expect((await expandSessionFamily(kv as never, [multiId])).has(`${multiId}--seg-2`)).toBe(true);

    const r6 = await sdk.trigger("mem::observe", makePayload(multiId, 6)) as { sessionId: string };
    expect(r6.sessionId).toBe(`${multiId}--seg-3`);
    expect((await kv.get<Session>(KV.sessions, `${multiId}--seg-3`))?.parentSessionId).toBe(multiId);

    // Case 2: forgetting the only child segment (seg-2) removes activeSegmentId and recreates cleanly with parentSessionId
    const singleId = "sess-forget-seg2";
    for (let i = 1; i <= 3; i++) {
      await sdk.trigger("mem::observe", makePayload(singleId, i));
    }
    await sdk.trigger("mem::forget", { sessionId: `${singleId}--seg-2` });
    expect((await kv.get<Session>(KV.sessions, singleId))?.activeSegmentId).toBeUndefined();

    const r4 = await sdk.trigger("mem::observe", makePayload(singleId, 4)) as { sessionId: string };
    expect(r4.sessionId).toBe(`${singleId}--seg-2`);
    expect((await kv.get<Session>(KV.sessions, `${singleId}--seg-2`))?.parentSessionId).toBe(singleId);
    expect((await expandSessionFamily(kv as never, [singleId])).has(`${singleId}--seg-2`)).toBe(true);

    // Case 3: external deletion leaving a dangling activeSegmentId still recreates seg-2 with parentSessionId
    await kv.delete(KV.sessions, `${singleId}--seg-2`);
    for (const obs of await kv.list<CompressedObservation>(KV.observations(`${singleId}--seg-2`))) {
      await kv.delete(KV.observations(`${singleId}--seg-2`), obs.id);
    }
    const r5 = await sdk.trigger("mem::observe", makePayload(singleId, 5)) as { sessionId: string };
    expect(r5.sessionId).toBe(`${singleId}--seg-2`);
    expect((await kv.get<Session>(KV.sessions, `${singleId}--seg-2`))?.parentSessionId).toBe(singleId);
    expect((await expandSessionFamily(kv as never, [singleId])).has(`${singleId}--seg-2`)).toBe(true);
  });

  it("deduplicates event_id across intermediate segments even when best-effort obsSessionIndex write failed", async () => {
    const { kv, sdk } = setup(2);
    const rootId = "sess-dedup-fallback";
    const eventId = randomUUID();

    await sdk.trigger("mem::observe", makePayload(rootId, 1));
    await sdk.trigger("mem::observe", makePayload(rootId, 2));

    const origSet = kv.set.bind(kv);
    const obsIndexPrefix = KV.obsSessionIndex(0).replace(/0$/, "");
    let failNextObsIndex = true;
    let faultInjected = false;
    kv.set = (async (scope: string, key: string, value: unknown) => {
      if (scope.startsWith(obsIndexPrefix) && failNextObsIndex) {
        failNextObsIndex = false;
        faultInjected = true;
        throw new Error("simulated transient obsSessionIndex write failure");
      }
      return origSet(scope, key, value);
    }) as typeof kv.set;

    const first = await sdk.trigger("mem::observe", makePayload(rootId, 3, { event_id: eventId })) as {
      sessionId: string;
    };
    expect(faultInjected).toBe(true);
    expect(first.sessionId).toBe(`${rootId}--seg-2`);

    await sdk.trigger("mem::observe", makePayload(rootId, 4));
    const fifth = await sdk.trigger("mem::observe", makePayload(rootId, 5)) as { sessionId: string };
    expect(fifth.sessionId).toBe(`${rootId}--seg-3`);

    const retry = await sdk.trigger("mem::observe", makePayload(rootId, 3, { event_id: eventId })) as {
      sessionId: string;
      deduplicated?: boolean;
    };
    expect(retry.deduplicated).toBe(true);
    expect(retry.sessionId).toBe(`${rootId}--seg-2`);
    expect(await kv.list(KV.observations(`${rootId}--seg-3`))).toHaveLength(1);
  });
});
