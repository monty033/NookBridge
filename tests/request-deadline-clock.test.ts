import { performance as nodePerformance } from "node:perf_hooks";

import { describe, expect, it } from "vitest";

import { requestDeadline } from "../src/service/nookd-server.js";

describe("the request deadline the server stamps", () => {
  it("is on the clock the large row gate counts on", () => {
    // The gate waits with `performance.now()`. A deadline stamped with the wall
    // clock reads as roughly 1.7e12 ms of remaining time, Node clamps that to a
    // 1 ms timer, and every parked read answers unavailable at once.
    const before = nodePerformance.now();
    const deadline = requestDeadline(10_000);
    const after = nodePerformance.now();
    expect(deadline).toBeGreaterThanOrEqual(before + 8_000);
    expect(deadline).toBeLessThanOrEqual(after + 8_000);
  });

  it("never gives a request less than a second to wait", () => {
    const before = nodePerformance.now();
    const deadline = requestDeadline(0);
    expect(deadline - before).toBeGreaterThanOrEqual(999);
  });
});
