/**
 * One-permit gate for materializing a large stored row on the main thread.
 *
 * A read that keeps a large row holds the permit from just before its projection
 * until its answer is ready — or until it finds the row shrank under a wait and
 * no longer needs the slot. The row is fetched and measured before the permit can
 * be taken, so a read holds a row of its own from that fetch until it either
 * becomes the holder or drops it to park, and reads fetch in parallel under the
 * shared read lock. What the gate bounds is how many large rows are *kept* across
 * the wait and through the projection: the holder's, plus any row a read is still
 * carrying towards its own drop. Reads below
 * `MAIN_THREAD_ROW_CHARS` never take it: the gate is there to bound the rows
 * whose size is what makes concurrency dangerous, not to serialize work.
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
