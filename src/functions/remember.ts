import { TriggerAction, type IIIClient } from "iii-sdk";
import { markCaptureEventDeleted } from "../capture/event-record.js";
import type { CompressedObservation, Memory, Session } from "../types.js";
import { KV, generateId, jaccardSimilarity } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { removeSessionFromProjectIndex } from "../state/session-index.js";
import { unindexObservationSession } from "../state/obs-index.js";
import { memoryToObservation, observationEmbedText, supersededAt } from "../state/memory-utils.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { recordAudit } from "./audit.js";
import { getSearchIndex, getVectorIndex, indexRecords, isMemoryIndexReady, scheduleIndexSave, vectorIndexAddGuarded, vectorIndexRemove, flushIndexSave } from "./search.js";
import { dropObservationArchive, restoreArchivedSession } from "./observation-archive.js";
import { expandSessionFamily, reconcileActiveSegmentAfterChildDelete } from "./session-rollover.js";
import { requestSummaryRefresh } from "./summary-state.js";
import { getAgentId } from "../config.js";
import { logger } from "../logger.js";

// Slicing by UTF-16 code unit can cut an astral character (emoji, some CJK
// extensions) mid surrogate pair, leaving a lone high surrogate that renders
// as a replacement glyph. Drop a dangling trailing high surrogate so the
// title stays valid.
function safeSlice(text: string, length: number): string {
  const sliced = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
}

export function memoryTitleFromContent(content: string): string {
  return safeSlice(content, 80);
}

export function registerRememberFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::remember", 
    async (data: {
      content: string;
      type?: string;
      concepts?: string[];
      files?: string[];
      ttlDays?: number;
      sourceObservationIds?: string[];
      agentId?: string;
      project?: string;
      mirrorOwner?: string;
      originDetail?: string;
    }) => {
      if (
        !data.content ||
        typeof data.content !== "string" ||
        !data.content.trim()
      ) {
        return { success: false, error: "content is required" };
      }
      if (data.files && !Array.isArray(data.files)) {
        return { success: false, error: "files must be an array" };
      }
      if (data.concepts && !Array.isArray(data.concepts)) {
        return { success: false, error: "concepts must be an array" };
      }
      if (data.sourceObservationIds && !Array.isArray(data.sourceObservationIds)) {
        return { success: false, error: "sourceObservationIds must be an array" };
      }
      if (data.mirrorOwner !== undefined && (typeof data.mirrorOwner !== "string"
        || !/^hermes:[a-f0-9]{32}:(?:user|memory)$/.test(data.mirrorOwner))) {
        return { success: false, error: "invalid mirrorOwner" };
      }
      const validTypes = new Set([
        "pattern",
        "preference",
        "architecture",
        "bug",
        "workflow",
        "fact",
      ]);
      const memType = validTypes.has(data.type || "")
        ? (data.type as Memory["type"])
        : "fact";

      const now = new Date().toISOString();
      // Normalize project early so every subsequent comparison and storage
      // operation uses the same cleaned value. Raw data.project must not be
      // referenced below this point.
      const project =
        typeof data.project === "string" && data.project.trim().length > 0
          ? data.project.trim()
          : undefined;

      const callAgentId =
        typeof data.agentId === "string" && data.agentId.trim().length > 0
          ? data.agentId.trim().slice(0, 128)
          : getAgentId();

      const { memory, supersededId, nearMatch } = await withKeyedLock("mem:remember", async () => {
        // Candidate generation: query the BM25 index with the new content
        // and Jaccard-compare only the top hits, instead of walking the
        // full memory corpus on every save. The index receives every
        // memory at save time and is rebuilt at boot, so it covers the
        // corpus whenever it is non-empty; a cold, never-queried index
        // falls back to the full scan so supersession never silently
        // stops working.
        const idx = getSearchIndex();
        let candidateMemories: Memory[];
        try {
          if (isMemoryIndexReady() && idx.size > 0) {
            // 50 hits, not 20: the shared index also holds observations,
            // which occupy slots but never resolve to memories below. A
            // >0.7-Jaccard duplicate shares most tokens with the query so
            // it ranks near the top regardless. Only mem_-prefixed ids can
            // resolve in KV.memories, so skip the guaranteed-miss lookups.
            const hits = idx
              .search(data.content, 50)
              .filter((h) => h.obsId.startsWith("mem_"));
            const loaded = await Promise.all(
              hits.map((h) =>
                kv.get<Memory>(KV.memories, h.obsId).catch(() => null),
              ),
            );
            candidateMemories = loaded.filter((m): m is Memory => m !== null);
          } else {
            candidateMemories = await collectAll<Memory>(kv, KV.memories);
          }
        } catch (err) {
          // Candidate generation is an optimization; a failure here must
          // never block the save itself.
          logger.warn("supersession candidate lookup failed, using full scan", {
            error: err instanceof Error ? err.message : JSON.stringify(err),
          });
          candidateMemories = await collectAll<Memory>(kv, KV.memories);
        }
        let supersededId: string | undefined;
        let supersededVersion = 1;
        let supersededMemory: Memory | undefined;
        // Track the closest sub-threshold match: not similar enough to
        // supersede, but similar enough that the caller may want to
        // consolidate. Reported back as a hint; never acted on here.
        let nearMatch: { id: string; title: string; similarity: number } | undefined;
        const lowerContent = data.content.toLowerCase();
        for (const existing of candidateMemories) {
          if (existing.isLatest === false) continue;
          if (data.mirrorOwner || existing.mirrorOwner) continue;
          if ((existing.agentId || undefined) !== callAgentId) continue;
          // Never supersede a memory that belongs to a different project.
          // Both sides must have an explicit project for the guard to engage;
          // an unscoped memory (legacy, no project field) is treated as a
          // wildcard so pre-existing data is not stranded.
          if (project && existing.project && existing.project !== project) {
            continue;
          }
          const similarity = jaccardSimilarity(
            lowerContent,
            existing.content.toLowerCase(),
          );
          if (similarity > 0.7) {
            supersededId = existing.id;
            supersededVersion = existing.version ?? 1;
            supersededMemory = existing;
            break;
          }
          if (
            similarity > 0.4 &&
            (!nearMatch || similarity > nearMatch.similarity)
          ) {
            nearMatch = { id: existing.id, title: existing.title, similarity };
          }
        }

        const memory: Memory = {
          id: generateId("mem"),
          createdAt: now,
          updatedAt: now,
          type: memType,
          title: memoryTitleFromContent(data.content),
          content: data.content,
          concepts: data.concepts || [],
          files: data.files || [],
          sessionIds: [],
          strength: 7,
          version: supersededId ? supersededVersion + 1 : 1,
          ...(supersededMemory ? { recurrence: (supersededMemory.recurrence ?? 1) + 1 } : {}),
          parentId: supersededId,
          supersedes: supersededId ? [supersededId] : [],
          sourceObservationIds: (data.sourceObservationIds || []).filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
          isLatest: true,
          origin: {
            channel: "agent",
            ...(typeof data.originDetail === "string" && data.originDetail
              ? { detail: data.originDetail.slice(0, 64) }
              : {}),
            capturedAt: now,
          },
          ...(callAgentId ? { agentId: callAgentId } : {}),
          ...(project !== undefined && { project }),
          ...(data.mirrorOwner ? { mirrorOwner: data.mirrorOwner } : {}),
        };

        if (data.ttlDays && typeof data.ttlDays === "number" && data.ttlDays > 0) {
          memory.forgetAfter = new Date(Date.now() + data.ttlDays * 86400000).toISOString();
        }

        if (supersededMemory) {
          supersededMemory.isLatest = false;
          supersededMemory.updatedAt = supersededAt(supersededMemory.updatedAt, now);
          await kv.set(KV.memories, supersededMemory.id, supersededMemory);
          // The superseded version stays in KV (the viewer's version
          // chain reads it there) but leaves both search indexes:
          // recall returning an outdated fact as if current is worse
          // than returning nothing.
          try {
            getSearchIndex().remove(supersededMemory.id);
          } catch {}
          vectorIndexRemove(supersededMemory.id);
        }
        await kv.set(KV.memories, memory.id, memory);

        try {
          getSearchIndex().add(memoryToObservation(memory), "memory");
          scheduleIndexSave();
        } catch (err) {
          logger.warn("Failed to index saved memory into BM25", {
            memId: memory.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return { memory, supersededId, nearMatch };
      });

      await vectorIndexAddGuarded(
        memory.id,
        memory.sessionIds?.[0] ?? "memory",
        observationEmbedText({
          title: memory.title,
          narrative: memory.content,
          concepts: memory.concepts,
        }),
        { kind: "memory", logId: memory.id },
        (embedding, isCurrent) =>
          withKeyedLock("mem:remember", async () => {
            const current = await kv.get<Memory>(KV.memories, memory.id);
            if (!isCurrent() || !current || current.isLatest === false) return false;
            getVectorIndex()?.add(
              memory.id,
              memory.sessionIds?.[0] ?? "memory",
              embedding,
            );
            scheduleIndexSave();
            return true;
          }),
      );

      if (supersededId) {
        await sdk.trigger({
          function_id: "mem::cascade-update",
          payload: {
            supersededMemoryId: supersededId,
          },
          action: TriggerAction.Void(),
        });
      }

      logger.info("Memory saved", {
        memId: memory.id,
        type: memory.type,
        project: memory.project,
      });
      // similarTo is advisory only: a close-but-not-superseding match
      // the caller may want to consolidate via memory_update/forget.
      return {
        success: true,
        memory,
        ...(nearMatch && !supersededId
          ? {
              similarTo: {
                ...nearMatch,
                similarity: Math.round(nearMatch.similarity * 100) / 100,
              },
            }
          : {}),
      };
    },
  );

  sdk.registerFunction("mem::forget",
    async (data: {
      sessionId?: string;
      observationIds?: string[];
      memoryId?: string;
      mirrorOwner?: string;
    }) => {
      type ObservationRef = { id?: string; imageData?: string; imageRef?: string; captureKey?: string };
      let deleted = 0;
      const deletedMemoryIds: string[] = [];
      const deletedObservationIds: string[] = [];
      const notFound: string[] = [];
      const failures: Array<{ id: string; error: string }> = [];
      let deletedSession = false;
      let deletedSummary = false;
      let indexCleaned = false;
      const { decrementImageRef } = await import("./image-refs.js");

      const recordFailure = (id: string, err: unknown) => {
        logger.warn("Forget failed", {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
        failures.push({ id, error: "delete_failed" });
      };

      const cleanupFailures: Array<{ id: string; error: string }> = [];
      const cleanup = async (id: string, steps: () => Promise<void>) => {
        try {
          await steps();
        } catch (err) {
          logger.warn("Forget cleanup failed", {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          cleanupFailures.push({ id, error: "cleanup_failed" });
        }
      };

      const attempt = async (id: string, remove: () => Promise<boolean>) => {
        try {
          if (await remove()) deleted++;
          else notFound.push(id);
        } catch (err) {
          recordFailure(id, err);
        }
      };

      const forgetObservation = async (
        sessionId: string,
        obsId: string,
        known?: ObservationRef,
      ): Promise<boolean> => {
        const obs =
          known ??
          (await kv.get<ObservationRef>(KV.observations(sessionId), obsId));
        if (!obs) return false;
        await markCaptureEventDeleted(kv, { ...obs, id: obsId, sessionId });
        await kv.delete(KV.observations(sessionId), obsId);
        deletedObservationIds.push(obsId);
        getSearchIndex().remove(obsId);
        vectorIndexRemove(obsId);
        indexCleaned = true;
        await unindexObservationSession(kv, obsId).catch(() => {});
        await cleanup(obsId, async () => {
          if (obs.imageData) await decrementImageRef(kv, sdk, obs.imageData);
          if (obs.imageRef && obs.imageRef !== obs.imageData) {
            await decrementImageRef(kv, sdk, obs.imageRef);
          }
        });
        return true;
      };

      if (data.memoryId && data.mirrorOwner) {
        const owned = await kv.get<Memory>(KV.memories, data.memoryId);
        if (owned?.mirrorOwner !== data.mirrorOwner) {
          return { success: false, error: "owner_mismatch", deleted: 0 };
        }
      }

      if (data.memoryId) {
        const memoryId = data.memoryId;
        await attempt(memoryId, async () => {
          const mem = await withKeyedLock("mem:remember", async () => {
            const current = await kv.get<Memory>(KV.memories, memoryId);
            if (current) await kv.delete(KV.memories, memoryId);
            return current;
          });
          if (!mem) {
            await deleteFacetsForTargets(kv, [memoryId]);
            return false;
          }
          deletedMemoryIds.push(memoryId);
          getSearchIndex().remove(memoryId);
          vectorIndexRemove(memoryId);
          indexCleaned = true;
          await cleanup(memoryId, async () => {
            await deleteAccessLog(kv, memoryId);
            await deleteFacetsForTargets(kv, [memoryId]);
            if (mem.imageRef) await decrementImageRef(kv, sdk, mem.imageRef);
          });
          return true;
        });
      }

      // obs-write:<sid> excludes mem::compress persisting a result for an
      // observation deleted here; obs:<sid> also excludes mem::observe, which
      // would otherwise write the synthetic compression of an observation
      // deleted mid-observe, or re-upsert a partial session row mid-forget.
      if (
        data.sessionId &&
        data.observationIds &&
        data.observationIds.length > 0
      ) {
        const sessionId = data.sessionId;
        const observationIds = data.observationIds;
        let unarchived: CompressedObservation[] = [];
        const remaining = await withKeyedLock(`obs:${sessionId}`, () => withKeyedLock(`obs-write:${sessionId}`, async () => {
          // The ids may be in cold storage, and the summary rebuilt below needs
          // every observation of the session.
          const archive = await restoreArchivedSession(kv, sessionId, "mem::forget");
          if ("restored" in archive) unarchived = archive.restored;
          else if (archive.error !== "archive_not_found") recordFailure(`archive:${sessionId}`, new Error(archive.error));
          const before = deletedObservationIds.length;
          for (const obsId of observationIds) {
            await attempt(obsId, () => forgetObservation(sessionId, obsId));
          }
          // The session summary may quote what was just forgotten. Drop it
          // here (mem::summarize writes under obs-write:<sid> too) and
          // rebuild it below from what is left. A retry for ids already
          // gone leaves the summary alone.
          if (deletedObservationIds.length === before) return 0;
          await kv.delete(KV.summaries, sessionId);
          const left = (await kv.list(KV.observations(sessionId))).length;
          // Durable record first, so summary recovery retries the rebuild below
          // if it fails.
          if (left > 0) await requestSummaryRefresh(kv, sessionId);
          return left;
        }));
        const forgotten = new Set(deletedObservationIds);
        await indexRecords(unarchived.filter((row) => !forgotten.has(row.id)), []);
        // Outside the locks: summarize takes obs-write:<sid> to write, and
        // mocked SDKs run triggers inline.
        if (remaining > 0) {
          try {
            await sdk.trigger({
              function_id: "mem::summarize",
              payload: { sessionId },
              action: TriggerAction.Void(),
            });
          } catch (err) {
            logger.warn("Re-summarize after forget failed to trigger", {
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      if (
        data.sessionId &&
        (!data.observationIds || data.observationIds.length === 0) &&
        !data.memoryId
      ) {
        const sessionId = data.sessionId;
        const forgetSingleSession = (targetId: string) =>
          withKeyedLock(`obs-write:${targetId}`, async () => {
            const observations = await kv.list<ObservationRef & { id: string }>(
              KV.observations(targetId),
            );
            for (const obs of observations) {
              await attempt(obs.id, () => forgetObservation(targetId, obs.id, obs));
            }
            await dropObservationArchive(kv, targetId).catch((err) => recordFailure(`archive:${targetId}`, err));
            await attempt(targetId, () => withKeyedLock(`session:${targetId}`, async () => {
              const session = await kv.get<Session>(KV.sessions, targetId);
              if (!session) return false;
              await kv.delete(KV.sessions, targetId);
              await kv.delete(KV.summaryRepairs, targetId);
              await removeSessionFromProjectIndex(
                kv,
                session.project,
                targetId,
              ).catch(() => {});
              deletedSession = true;
              return true;
            }));
            try {
              const summary = await kv.get(KV.summaries, targetId);
              if (summary) {
                await kv.delete(KV.summaries, targetId);
                deletedSummary = true;
                deleted++;
              }
            } catch (err) {
              recordFailure(`summary:${targetId}`, err);
            }
          });

        const forgetWithFamily = async () => {
          const root = await kv.get<Session>(KV.sessions, sessionId);
          if (root?.activeSegmentId) {
            const family = await expandSessionFamily(
              kv,
              [sessionId],
              new Map<string, Session | null>([[sessionId, root]]),
            );
            for (const segId of family) {
              if (segId === sessionId) continue;
              await withKeyedLock(`obs:${segId}`, () => forgetSingleSession(segId));
            }
          }
          await forgetSingleSession(sessionId);
        };

        const initialSession = await kv.get<Session>(KV.sessions, sessionId);
        const parentSessionId =
          initialSession?.parentSessionId && initialSession.parentSessionId !== sessionId
            ? initialSession.parentSessionId
            : null;
        if (parentSessionId) {
          await withKeyedLock(`obs:${parentSessionId}`, async () => {
            await withKeyedLock(`obs:${sessionId}`, forgetWithFamily);
            if (!(await kv.get<Session>(KV.sessions, sessionId))) {
              await withKeyedLock(`session:${parentSessionId}`, () =>
                reconcileActiveSegmentAfterChildDelete(kv, parentSessionId, sessionId),
              ).catch((err) => recordFailure(`parent-active-segment:${parentSessionId}`, err));
            }
          });
        } else {
          await withKeyedLock(`obs:${sessionId}`, forgetWithFamily);
        }
      }

      if (deletedObservationIds.length > 0) {
        await deleteFacetsForTargets(kv, deletedObservationIds, {
          targetTypes: ["memory", "observation"],
        });
      }

      if (deleted > 0 || indexCleaned) await flushIndexSave();

      if (deleted > 0 || failures.length > 0) {
        await recordAudit(
          kv,
          "forget",
          "mem::forget",
          [...deletedMemoryIds, ...deletedObservationIds],
          {
            sessionId: data.sessionId,
            deleted,
            memoriesDeleted: deletedMemoryIds.length,
            observationsDeleted: deletedObservationIds.length,
            sessionDeleted: deletedSession,
            summaryDeleted: deletedSummary,
            notFound: notFound.length,
            failed: failures.length,
            failures: failures.length > 0 ? failures : undefined,
            cleanupFailed: cleanupFailures.length,
            cleanupFailures: cleanupFailures.length > 0 ? cleanupFailures : undefined,
            reason: "user-initiated forget",
          },
        );
      }

      logger.info("Memory forgotten", {
        deleted,
        notFound: notFound.length,
        failed: failures.length,
      });
      return {
        success: failures.length === 0,
        deleted,
        notFound,
        failed: failures.length,
        failures: failures.length > 0 ? failures : undefined,
        cleanupFailed: cleanupFailures.length,
        cleanupFailures: cleanupFailures.length > 0 ? cleanupFailures : undefined,
      };
    },
  );
}
