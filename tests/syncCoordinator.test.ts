import { describe, expect, it } from "vitest";
import { SyncCoordinator } from "../src/sync/syncCoordinator";
import type { SyncRunResult } from "../src/types/sync";

function okResult(): SyncRunResult {
  const now = new Date().toISOString();
  return {
    status: "success",
    isInitialLink: false,
    startedAt: now,
    finishedAt: now,
    uploaded: 0,
    downloaded: 0,
    converged: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    conflicts: [],
    warnings: [],
    errors: [],
  };
}

describe("SyncCoordinator", () => {
  it("enforces one execution per graph and coalesces concurrent triggers", async () => {
    let activeCount = 0;
    let maxConcurrent = 0;
    let runs = 0;

    const coordinator = new SyncCoordinator(async () => {
      runs++;
      activeCount++;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      await new Promise((r) => setTimeout(r, 25));
      activeCount--;
      return okResult();
    });

    const p1 = coordinator.requestSync({ graphKey: "g1", trigger: "db-change" });
    const p2 = coordinator.requestSync({ graphKey: "g1", trigger: "focus" });
    const p3 = coordinator.requestSync({ graphKey: "g1", trigger: "periodic" });

    await Promise.all([p1, p2, p3]);
    // 1 initial run + at most 1 coalesced follow-up run
    expect(maxConcurrent).toBe(1);
    expect(runs).toBe(2);
  });

  it("suppresses DB change events caused by the plugin's own local writes", async () => {
    let now = 1000;
    const coordinator = new SyncCoordinator(
      async (_req, _signal, notifyLocalMutation) => {
        notifyLocalMutation();
        return okResult();
      },
      2500,
      () => now
    );

    await coordinator.requestSync({ graphKey: "g1", trigger: "manual" });

    expect(coordinator.shouldIgnoreLocalChangeEvent("g1")).toBe(true);
    now += 2499;
    expect(coordinator.shouldIgnoreLocalChangeEvent("g1")).toBe(true);
    now += 1;
    expect(coordinator.shouldIgnoreLocalChangeEvent("g1")).toBe(false);
  });

  it("cancels and drains previous graph sync safely before activating a new graph", async () => {
    let aborted = false;
    let settledOld = false;

    const coordinator = new SyncCoordinator(async (req, signal) => {
      if (req.graphKey === "old-graph") {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            setTimeout(() => {
              settledOld = true;
              resolve();
            }, 20);
          });
        });
      }
      return okResult();
    });

    const runningOld = coordinator.requestSync({ graphKey: "old-graph", trigger: "manual" });
    await coordinator.activateGraph("new-graph");

    expect(aborted).toBe(true);
    expect(settledOld).toBe(true);
    expect(coordinator.getActiveGraphKey()).toBe("new-graph");
    await runningOld;
  });
});
