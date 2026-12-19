/**
 * Background note fetches behind `preparing` handles (ceiling plan §3A.3(a),
 * OD1(ii)/(iii), N10).
 *
 * One fetch per selector runs at a time (single-flight), at most
 * {@link MCP_PREPARING_MAX_CONCURRENT_FETCHES} run at once, and the rest queue.
 * A call that would wait answers at once with an opaque handle; the model polls
 * the same tool with that handle. Polls are MCP-local and never cancel the
 * fetch: the fetch is detached from every poll's lifetime, so one client's
 * abort cannot strand the others.
 *
 * Handles are 128-bit random tokens bound to the selector that started them.
 * Their lifetime is anchored at enqueue time, never extended by a poll, and a
 * ready handle serves only while its cache entry lives. An unknown, expired or
 * orphaned handle answers the closed `expired` status; it never throws.
 */

import { randomBytes } from "node:crypto";

import {
  MCP_PREPARING_HANDLE_TTL_MS,
  MCP_PREPARING_MAX_CONCURRENT_FETCHES,
  MCP_PREPARING_MAX_QUEUED_FETCHES,
  MCP_PREPARING_POLL_AFTER_MS,
} from "../core/size-limits.js";
import type { NookdSocketFailure } from "./socket-client.js";
import type { CachedNoteMetadata } from "./note-cache.js";

/** The terminal outcome of one background fetch. */
export type PreparingOutcome =
  | { readonly kind: "ready"; readonly noteId: string }
  | {
      readonly kind: "note";
      readonly note: CachedNoteMetadata;
      readonly contentStatus: "locked" | "oversize" | "unavailable";
      readonly contentReason?: string;
    }
  | { readonly kind: "error"; readonly code: NookdSocketFailure };

/** What one poll answers. */
export type PreparingPoll =
  | {
      readonly status: "preparing";
      readonly handle: string;
      readonly phase: "queued" | "running";
      readonly pollAfterMs: number;
    }
  | { readonly status: "ready"; readonly noteId: string }
  | {
      readonly status: "note";
      readonly note: CachedNoteMetadata;
      readonly contentStatus: "locked" | "oversize" | "unavailable";
      readonly contentReason?: string;
    }
  | { readonly status: "error"; readonly code: NookdSocketFailure }
  | { readonly status: "expired" }
  | { readonly status: "refused" };

export interface PreparingFetchesOptions<T> {
  /** Runs one fetch and fills the cache on success. */
  readonly load: (selectorKey: string, context: T) => Promise<PreparingOutcome>;
  /** Milliseconds source; tests inject a fake clock. */
  readonly clock?: () => number;
  /** Opaque handle source; tests inject a deterministic one. */
  readonly randomHandle?: () => string;
  readonly handleTtlMs?: number;
  readonly pollAfterMs?: number;
  readonly maxConcurrent?: number;
  readonly maxQueued?: number;
}

interface Flight<T> {
  readonly handle: string;
  readonly selectorKey: string;
  readonly context: T;
  readonly startedAt: number;
  phase: "queued" | "running" | "settled";
  outcome?: PreparingOutcome;
}

export class PreparingFetches<T> {
  readonly #load: (selectorKey: string, context: T) => Promise<PreparingOutcome>;
  readonly #clock: () => number;
  readonly #randomHandle: () => string;
  readonly #handleTtlMs: number;
  readonly #pollAfterMs: number;
  readonly #maxConcurrent: number;
  readonly #maxQueued: number;
  readonly #byHandle = new Map<string, Flight<T>>();
  readonly #bySelector = new Map<string, Flight<T>>();
  readonly #queue: Flight<T>[] = [];
  #running = 0;

  constructor(options: PreparingFetchesOptions<T>) {
    this.#load = options.load;
    this.#clock = options.clock ?? Date.now;
    this.#randomHandle = options.randomHandle ?? (() => randomBytes(16).toString("hex"));
    this.#handleTtlMs = options.handleTtlMs ?? MCP_PREPARING_HANDLE_TTL_MS;
    this.#pollAfterMs = options.pollAfterMs ?? MCP_PREPARING_POLL_AFTER_MS;
    this.#maxConcurrent = options.maxConcurrent ?? MCP_PREPARING_MAX_CONCURRENT_FETCHES;
    this.#maxQueued = options.maxQueued ?? MCP_PREPARING_MAX_QUEUED_FETCHES;
  }

  #expired(flight: Flight<T>, now: number): boolean {
    return now - flight.startedAt >= this.#handleTtlMs;
  }

  #drop(flight: Flight<T>): void {
    this.#byHandle.delete(flight.handle);
    if (this.#bySelector.get(flight.selectorKey) === flight) {
      this.#bySelector.delete(flight.selectorKey);
    }
  }

  /** Forget handles past their TTL, so a long session holds only live ones. */
  #sweep(): void {
    const now = this.#clock();
    for (const flight of this.#byHandle.values()) {
      if (this.#expired(flight, now)) this.#drop(flight);
    }
  }

  /**
   * Start (or join) the fetch behind `selectorKey`. Returns the preparing
   * answer, or a settled answer when the fetch completed synchronously.
   */
  start(selectorKey: string, context: T): PreparingPoll {
    this.#sweep();
    const existing = this.#bySelector.get(selectorKey);
    if (existing !== undefined) return this.#answer(existing);
    // Bound the waiting set across distinct selectors; running fetches are
    // bounded separately and a settled handle is swept at its TTL.
    if (this.#queue.length >= this.#maxQueued) return { status: "refused" };
    const flight: Flight<T> = {
      handle: this.#randomHandle(),
      selectorKey,
      context,
      startedAt: this.#clock(),
      phase: "queued",
    };
    this.#byHandle.set(flight.handle, flight);
    this.#bySelector.set(flight.selectorKey, flight);
    this.#queue.push(flight);
    this.#pump();
    return this.#answer(flight);
  }

  /** Poll one handle. Unknown and expired handles answer `expired`. */
  poll(handle: string): PreparingPoll {
    const flight = this.#byHandle.get(handle);
    if (flight === undefined) return { status: "expired" };
    if (this.#expired(flight, this.#clock())) {
      this.#drop(flight);
      return { status: "expired" };
    }
    return this.#answer(flight);
  }

  #answer(flight: Flight<T>): PreparingPoll {
    if (flight.phase !== "settled") {
      return {
        status: "preparing",
        handle: flight.handle,
        phase: flight.phase === "running" ? "running" : "queued",
        pollAfterMs: this.#pollAfterMs,
      };
    }
    const outcome = flight.outcome;
    if (outcome === undefined) return { status: "expired" };
    if (outcome.kind === "ready") return { status: "ready", noteId: outcome.noteId };
    if (outcome.kind === "note") {
      return {
        status: "note",
        note: outcome.note,
        contentStatus: outcome.contentStatus,
        ...(outcome.contentReason === undefined ? {} : { contentReason: outcome.contentReason }),
      };
    }
    // A failed fetch is reported once and its handle consumed.
    this.#drop(flight);
    return { status: "error", code: outcome.code };
  }

  #pump(): void {
    while (this.#running < this.#maxConcurrent) {
      const next = this.#queue.shift();
      if (next === undefined) return;
      if (this.#byHandle.get(next.handle) !== next) continue;
      this.#running += 1;
      next.phase = "running";
      void this.#run(next);
    }
  }

  async #run(flight: Flight<T>): Promise<void> {
    let outcome: PreparingOutcome;
    try {
      outcome = await this.#load(flight.selectorKey, flight.context);
    } catch {
      outcome = { kind: "error", code: "service_unavailable" };
    }
    flight.outcome = outcome;
    flight.phase = "settled";
    // A settled flight is no longer "in flight": a later call for the same
    // selector starts a fresh fetch (the caller checks the cache first), while
    // the handle stays pollable until its TTL.
    if (this.#bySelector.get(flight.selectorKey) === flight) {
      this.#bySelector.delete(flight.selectorKey);
    }
    this.#running -= 1;
    this.#pump();
  }
}
