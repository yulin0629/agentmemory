import { describe, expect, it, vi } from "vitest";
import { registerApiTriggers } from "../src/triggers/api.js";
import { WORKER_INSTANCE_ID } from "../src/health/monitor.js";

function health(latest: unknown) {
  const handlers = new Map<string, (data: any) => Promise<any>>();
  const sdk = {
    registerFunction: (id: string, handler: (data: any) => Promise<any>) => { handlers.set(id, handler); },
    registerTrigger: vi.fn(),
    trigger: vi.fn(async () => ({})),
  };
  const kv = { list: vi.fn(async () => []), get: vi.fn(async () => latest), set: vi.fn(), update: vi.fn(), delete: vi.fn() };
  registerApiTriggers(sdk as never, kv as never);
  return handlers.get("api::health")!({ headers: {} });
}
const snapshot = (sampledAt: number | undefined, status = "healthy", workerInstanceId: string = WORKER_INSTANCE_ID) =>
  ({ status, alerts: [], sampledAt, workerInstanceId });

describe("GET /agentmemory/health snapshot freshness", () => {
  it("answers 200 for a snapshot this worker just took", async () => {
    const result = await health(snapshot(Date.now()));
    expect(result.status_code).toBe(200);
    expect(result.body.status).toBe("healthy");
  });

  it("answers 503 when no snapshot exists", async () => {
    const result = await health(null);
    expect(result.status_code).toBe(503);
    expect(result.body.status).toBe("unknown");
  });

  it("answers 503 when the snapshot is older than three sampling periods", async () => {
    const result = await health(snapshot(Date.now() - 10 * 60_000));
    expect(result.status_code).toBe(503);
    expect(result.body.status).toBe("unknown");
  });

  it("answers 503 for a recent snapshot that another worker process left behind", async () => {
    const result = await health(snapshot(Date.now(), "healthy", "another-worker"));
    expect(result.status_code).toBe(503);
    expect(result.body.status).toBe("unknown");
  });

  it("answers 503 for a snapshot dated in the future", async () => {
    const result = await health(snapshot(Date.now() + 5 * 60_000));
    expect(result.status_code).toBe(503);
  });

  it("still answers 503 for a fresh critical snapshot", async () => {
    const result = await health(snapshot(Date.now(), "critical"));
    expect(result.status_code).toBe(503);
    expect(result.body.status).toBe("critical");
  });
});
