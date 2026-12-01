import { describe, expect, it, vi } from "vitest";

import { createLargeRowGate, type LargeRowPermit } from "../src/service/large-row-gate.js";

function fakeTimers() {
  const callbacks: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  return {
    callbacks,
    setTimeout(fn: () => void, ms: number): unknown {
      const entry = { fn, ms, cancelled: false };
      callbacks.push(entry);
      return entry;
    },
    clearTimeout(handle: unknown): void {
      (handle as { cancelled: boolean }).cancelled = true;
    },
    fire(ms: number): void {
      for (const entry of callbacks) {
        if (!entry.cancelled && entry.ms === ms) {
          entry.cancelled = true;
          entry.fn();
        }
      }
    },
  };
}

describe("large row gate", () => {
  it("hands the permit to one caller at a time", () => {
    const gate = createLargeRowGate();
    const first = gate.tryAcquire();
    expect(first?.kind).toBe("acquired");
    expect(gate.tryAcquire()).toBeUndefined();
    first?.release();
    expect(gate.tryAcquire()?.kind).toBe("acquired");
  });

  it("ignores a second release instead of freeing a later permit", () => {
    const gate = createLargeRowGate();
    const first = gate.tryAcquire();
    const second = (first?.release(), gate.tryAcquire());
    expect(second?.kind).toBe("acquired");
    first?.release();
    // The stale permit's second release must not free the one `second` holds.
    expect(gate.tryAcquire()).toBeUndefined();
    second?.release();
    expect(gate.tryAcquire()?.kind).toBe("acquired");
  });

  it("resolves a waiter with the permit when the holder releases it", async () => {
    const gate = createLargeRowGate();
    const held = gate.tryAcquire();
    const waiting = gate.wait(1_000, 0);
    held?.release();
    const permit = await waiting;
    expect(permit?.kind).toBe("acquired");
    permit?.release();
  });

  it("serves waiters in arrival order", async () => {
    const gate = createLargeRowGate();
    const held = gate.tryAcquire();
    const order: string[] = [];
    const first = gate.wait(1_000, 0).then((permit) => {
      order.push("first");
      return permit;
    });
    const second = gate.wait(1_000, 0).then((permit) => {
      order.push("second");
      return permit;
    });
    held?.release();
    const firstPermit = await first;
    // The permit went to the first waiter, so the second is still parked.
    expect(order).toEqual(["first"]);
    expect(gate.tryAcquire()).toBeUndefined();
    firstPermit?.release();
    const secondPermit = await second;
    expect(order).toEqual(["first", "second"]);
    secondPermit?.release();
  });

  it("answers nothing when the deadline passes while the permit is held", async () => {
    const timers = fakeTimers();
    const gate = createLargeRowGate({ timers });
    const held = gate.tryAcquire();
    const waiting = gate.wait(50, 0);
    timers.fire(50);
    await expect(waiting).resolves.toBeUndefined();
    // The failed waiter must not be left in the queue to receive the next permit.
    held?.release();
    expect(gate.tryAcquire()?.kind).toBe("acquired");
  });

  it("does not wait at all when the deadline has already passed", async () => {
    const gate = createLargeRowGate();
    const held = gate.tryAcquire();
    await expect(gate.wait(10, 10)).resolves.toBeUndefined();
    held?.release();
  });

  it("does not let a timed-out waiter receive a permit it no longer wants", async () => {
    const timers = fakeTimers();
    const gate = createLargeRowGate({ timers });
    const held = gate.tryAcquire();
    const results: Array<LargeRowPermit | undefined> = [];
    void gate.wait(30, 0).then((permit) => results.push(permit));
    timers.fire(30);
    await Promise.resolve();
    held?.release();
    // Releasing with an empty queue frees the gate; nothing is handed to the
    // waiter that already gave up.
    expect(results).toEqual([undefined]);
    expect(gate.tryAcquire()?.kind).toBe("acquired");
  });

  it("reports whether anything is held or waiting", async () => {
    const gate = createLargeRowGate();
    expect(gate.busy).toBe(false);
    const held = gate.tryAcquire();
    expect(gate.busy).toBe(true);
    const waiting = gate.wait(1_000, 0);
    held?.release();
    expect(gate.busy).toBe(true);
    (await waiting)?.release();
    expect(gate.busy).toBe(false);
  });

  it("clears the waiter's timer when the permit arrives first", async () => {
    const timers = fakeTimers();
    const gate = createLargeRowGate({ timers });
    const held = gate.tryAcquire();
    const waiting = gate.wait(1_000, 0);
    const timerCalls = timers.callbacks.length;
    held?.release();
    await waiting;
    expect(timerCalls).toBe(1);
    expect(timers.callbacks[0]?.cancelled).toBe(true);
    vi.restoreAllMocks();
  });
});
