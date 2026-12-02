import { randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import { getHeapStatistics } from "node:v8";
import type { IIIClient } from "iii-sdk";
import type { HealthSnapshot } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { evaluateHealth } from "./thresholds.js";
import { getLiveEventsStats } from "../viewer/live-events.js";

export function cpuCoreCount(): number {
  const count = availableParallelism();
  return count > 0 ? count : 1;
}

export function normalizeCpuPercent(
  singleCorePercent: number,
  coreCount: number = cpuCoreCount(),
): number {
  const cores = coreCount > 0 ? coreCount : 1;
  return singleCorePercent / cores;
}

export function registerHealthMonitor(
  sdk: IIIClient,
  kv: StateKV,
): { stop: () => void } {
  let connectionState = "connected";
  let prevCpuUsage = process.cpuUsage();
  let prevCpuTime = Date.now();

  if (typeof sdk.on === "function") {
    sdk.on("connection_state", (state?: unknown) => {
      connectionState = state as string;
    });
  }

  async function collectHealth(): Promise<HealthSnapshot> {
    const mem = process.memoryUsage();
    const currentCpu = process.cpuUsage();
    const now = Date.now();
    const uptime = process.uptime();

    const elapsedMs = now - prevCpuTime;
    const userDelta = currentCpu.user - prevCpuUsage.user;
    const systemDelta = currentCpu.system - prevCpuUsage.system;
    const singleCoreCpuPercent =
      elapsedMs > 0 ? ((userDelta + systemDelta) / 1000 / elapsedMs) * 100 : 0;
    const coreCount = cpuCoreCount();
    const cpuPercent = normalizeCpuPercent(singleCoreCpuPercent, coreCount);
    prevCpuUsage = currentCpu;
    prevCpuTime = now;

    const startMark = performance.now();
    await new Promise((resolve) => setImmediate(resolve));
    const eventLoopLagMs = performance.now() - startMark;

    let workers: HealthSnapshot["workers"] = [];
    try {
      const result = await sdk.trigger<
        unknown,
        { workers?: HealthSnapshot["workers"] }
      >({ function_id: "engine::workers::list", payload: {} });
      if (result?.workers) workers = result.workers;
    } catch {}

    const KV_PROBE_TIMEOUT = 5000;
    let kvConnectivity: { status: string; latencyMs?: number; error?: string };
    const kvStart = performance.now();
    try {
      await Promise.race([
        (async () => {
          await kv.set(KV.health, "_probe", { ts: Date.now() });
          await kv.get(KV.health, "_probe");
        })(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), KV_PROBE_TIMEOUT),
        ),
      ]);
      kvConnectivity = { status: "ok", latencyMs: Math.round((performance.now() - kvStart) * 100) / 100 };
    } catch {
      kvConnectivity = { status: "error", error: "kv_probe_failed", latencyMs: Math.round((performance.now() - kvStart) * 100) / 100 };
    }

    const snapshot: HealthSnapshot = {
      sampledAt: now,
      workerInstanceId: WORKER_INSTANCE_ID,
      connectionState,
      liveEvents: getLiveEventsStats(),
      workers,
      memory: {
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
        heapLimit: getHeapStatistics().heap_size_limit,
        rss: mem.rss,
        external: mem.external,
      },
      cpu: {
        userMicros: currentCpu.user,
        systemMicros: currentCpu.system,
        percent: Math.round(cpuPercent * 100) / 100,
        cores: coreCount,
      },
      eventLoopLagMs,
      uptimeSeconds: uptime,
      kvConnectivity,
      status: "healthy",
      alerts: [],
    };

    const evaluated = evaluateHealth(snapshot);
    snapshot.status = evaluated.status;
    snapshot.alerts = evaluated.alerts;
    snapshot.notes = evaluated.notes;

    await kv.set(KV.health, "latest", snapshot).catch(() => {});
    return snapshot;
  }

  collectHealth().catch(() => {});
  const interval = setInterval(() => {
    collectHealth().catch(() => {});
  }, HEALTH_SAMPLE_INTERVAL_MS);
  interval.unref();

  return {
    stop: () => {
      clearInterval(interval);
    },
  };
}

const HEALTH_SAMPLE_INTERVAL_MS = 30_000;
/** A snapshot older than three sampling periods no longer describes this worker. */
export const HEALTH_MAX_AGE_MS = 3 * HEALTH_SAMPLE_INTERVAL_MS;

/** New on every process start, so a stored snapshot can be matched to the worker that took it. */
export const WORKER_INSTANCE_ID = randomUUID();

/**
 * True only for a snapshot that this worker process took recently. The stored snapshot
 * outlives the worker, so one left by an earlier process is not evidence either.
 */
export function isFreshHealth(
  health: HealthSnapshot | null | undefined,
  nowMs: number = Date.now(),
): health is HealthSnapshot {
  if (health?.workerInstanceId !== WORKER_INSTANCE_ID || typeof health.sampledAt !== "number") return false;
  const ageMs = nowMs - health.sampledAt;
  return ageMs >= 0 && ageMs <= HEALTH_MAX_AGE_MS;
}

export async function getLatestHealth(
  kv: StateKV,
): Promise<HealthSnapshot | null> {
  return kv.get<HealthSnapshot>(KV.health, "latest");
}
