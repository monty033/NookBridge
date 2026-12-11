/**
 * The census's view of the read route: the same budget, the same slot, the same
 * worker, applied to a stored row the census has already fetched.
 *
 * The read path keeps its own copy of this decision because it owns something
 * this cannot: a snapshot it can drop and retake. A caller here holds the row it
 * already fetched for as long as it waits — up to the wait budget, not briefly —
 * alongside the holder's row, because it has nothing to re-take and so cannot let
 * the row go. That is why a caller with no snapshot to retake must treat
 * `undefined` as "could not project" rather than decoding the row inline, which
 * would put the row back on this thread with no permit at all.
 */

import { performance as nodePerformance } from "node:perf_hooks";

import { MAIN_THREAD_ROW_CHARS, WORKER_ROUTING_CHARS } from "../core/size-limits.js";
import type { LargeRowGate, LargeRowPermit } from "./large-row-gate.js";
import type {
  ProjectStoredContentInput,
  StoredContentProjection,
} from "./stored-content-projection.js";

export interface ProjectionWorkerPort {
  project(input: ProjectStoredContentInput): Promise<StoredContentProjection | undefined>;
}

export interface StoredProjectionRouteDeps {
  /** Absent: every row is projected inline, as it was before the worker. */
  readonly worker?: ProjectionWorkerPort;
  /** Absent: no gate, so nothing bounds concurrent large rows here. */
  readonly slot?: LargeRowGate;
  /** Size above which a row goes to the worker, in UTF-16 code units. */
  readonly routingChars?: number;
  /** Size above which a row must hold the slot, in UTF-16 code units. */
  readonly slotChars?: number;
  /** How long a projection may wait for the slot before it gives up. */
  readonly waitMs?: number;
  readonly now?: () => number;
}

/** Length of the envelope's own `data` field, or 0 when it has none. */
function storedChars(envelope: unknown): number {
  if (envelope === null || typeof envelope !== "object") return 0;
  const descriptor = Object.getOwnPropertyDescriptor(envelope, "data");
  if (descriptor === undefined || !("value" in descriptor)) return 0;
  const value = descriptor.value as unknown;
  return typeof value === "string" ? value.length : 0;
}

export type StoredProjectionRoute = (
  input: ProjectStoredContentInput,
) => Promise<StoredContentProjection | undefined>;

/**
 * Build the routed projector.
 *
 * Inline is the answer whenever the worker cannot be used: a caller that never
 * negotiated a body must not see a different answer because the daemon grew a
 * worker, and the census must not report a corpus as unreadable for the same
 * reason. `undefined` is returned only when the slot could not be taken in time,
 * and it means the caller must not project the row itself.
 */
export function createStoredProjectionRoute(
  deps: StoredProjectionRouteDeps,
  inline: (input: ProjectStoredContentInput) => StoredContentProjection,
): StoredProjectionRoute {
  const now = deps.now ?? (() => nodePerformance.now());
  const routingChars = deps.routingChars ?? WORKER_ROUTING_CHARS;
  const slotChars = deps.slotChars ?? MAIN_THREAD_ROW_CHARS;
  const waitMs = deps.waitMs ?? 8_000;

  return async (input: ProjectStoredContentInput): Promise<StoredContentProjection | undefined> => {
    const chars = storedChars(input.envelope);
    if (deps.worker === undefined || chars <= routingChars) return inline(input);
    let permit: LargeRowPermit | undefined;
    if (deps.slot !== undefined && chars > slotChars) {
      permit = deps.slot.tryAcquire() ?? (await deps.slot.wait(now() + waitMs, now()));
      if (permit === undefined) return undefined;
    }
    try {
      const projected = await deps.worker.project(input);
      if (projected !== undefined) return projected;
      // Above the routing bound a miss is "could not project", never an
      // inline decode: at the 1 MiB read bound that decode is seconds on
      // the main thread. The caller already treats `undefined` that way.
      // The registry routing bound is the gate, not an injected test
      // routing value, so the meaning is the same in every embedding.
      if (chars > WORKER_ROUTING_CHARS) return undefined;
      return inline(input);
    } catch {
      // A worker that throws is the same categorical miss as one that dies, and
      // the caller's inline path is still truthful — below the gate above.
      if (chars > WORKER_ROUTING_CHARS) return undefined;
      return inline(input);
    } finally {
      permit?.release();
    }
  };
}
