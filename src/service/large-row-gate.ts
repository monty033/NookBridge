/**
 * One-permit gate for materializing a large stored row on the main thread.
 *
 * A read whose large row reaches the projection holds the permit until its answer
 * is ready — from just before that projection if it got the permit straight away,
 * from just before its second snapshot if it had to park first, since that snapshot
 * is taken under the permit too. A read that finds the row shrank under its wait
 * gives the permit back before the projection runs.
 *
 * The gate bounds the rows held *under the permit*, which is one. It does not bound
 * the rows in flight: every read fetches and measures its row before it can take
 * the permit, reads fetch in parallel under the shared read lock, and nothing here
 * limits how many are being fetched. What keeps rows out of the wait is the read's
 * own drop before it parks; the census keeps its row instead, because it has no
 * snapshot to retake.
 *
 * A read whose first snapshot is at or below `MAIN_THREAD_ROW_CHARS` never takes it,
 * and neither does one whose first snapshot is locked or refused: the gate is there
 * to bound the rows whose size is what makes concurrency dangerous, not to serialize
 * work. A read that parked takes the permit before its second snapshot, and holds it
 * through a locked or refused answer unless the row shrank and it released early.
 *
 * Waiting gives up at a deadline rather than blocking: a read that cannot get
 * the permit before its request deadline answers `unavailable`, which is a
 * truthful answer, where holding the row and queueing would be the memory the
 * gate exists to avoid.
 *
 * There is deliberately no exported singleton. The daemon constructs one and
 * shares it across connections; tests construct their own, so no state can leak
 * between them.
 */

import { clearTimeout as clearTimerHandle, setTimeout as setTimerHandle } from "node:timers";
import { performance as nodePerformance } from "node:perf_hooks";

export interface LargeRowPermit {
  readonly kind: "acquired";
  /** Return the permit. Repeated calls are harmless and release no later one. */
  release(): void;
}

export interface LargeRowGate {
  /** Take the permit if it is free; never waits and never queues. */
  tryAcquire(): LargeRowPermit | undefined;
  /**
   * Wait for the permit until `deadline` (a `performance.now()`-comparable
   * timestamp). Resolves `undefined` if the deadline passes first.
   *
   * Waiters are served in arrival order, so a second waiter cannot overtake the
   * first when a permit is released.
   */
  wait(deadline: number, now?: number): Promise<LargeRowPermit | undefined>;
  /** True while a holder or a waiter exists. For tests and assertions. */
  readonly busy: boolean;
}

interface Waiter {
  settle(permit: LargeRowPermit | undefined): void;
}

type GateTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/**
 * Construct an independent one-permit gate.
 *
 * A permit owns its own released flag rather than clearing whichever state is
 * current, so a double release cannot release a permit acquired later.
 */
export function createLargeRowGate(options: { readonly timers?: GateTimers } = {}): LargeRowGate {
  const timers: GateTimers = options.timers ?? {
    setTimeout: (fn, ms) => setTimerHandle(fn, ms),
    clearTimeout: (handle) => clearTimerHandle(handle as ReturnType<typeof setTimerHandle>),
  };
  const queue: Waiter[] = [];
  let held = false;

  function mint(): LargeRowPermit {
    held = true;
    let released = false;
    return Object.freeze({
      kind: "acquired" as const,
      release(): void {
        if (released) return;
        released = true;
        // Hand the permit straight to the next waiter: the gate never goes free
        // in between, so a fresh caller cannot overtake someone already waiting.
        const next = queue.shift();
        if (next === undefined) held = false;
        else next.settle(mint());
      },
    });
  }

  return {
    get busy(): boolean {
      return held || queue.length > 0;
    },
    tryAcquire(): LargeRowPermit | undefined {
      if (held) return undefined;
      return mint();
    },
    wait(
      deadline: number,
      now: number = nodePerformance.now(),
    ): Promise<LargeRowPermit | undefined> {
      if (!held) return Promise.resolve(mint());
      const remaining = deadline - now;
      if (!(remaining > 0)) return Promise.resolve(undefined);
      return new Promise<LargeRowPermit | undefined>((resolve) => {
        let handle: unknown;
        let settled = false;
        const settle = (permit: LargeRowPermit | undefined): void => {
          if (settled) return;
          settled = true;
          if (handle !== undefined) timers.clearTimeout(handle);
          resolve(permit);
        };
        const waiter: Waiter = { settle };
        queue.push(waiter);
        handle = timers.setTimeout(() => {
          if (settled) return;
          const index = queue.indexOf(waiter);
          if (index >= 0) queue.splice(index, 1);
          settle(undefined);
        }, remaining);
      });
    },
  };
}
