/**
 * Stage 4 — metadata-only synchronization coordinator.
 *
 * This module deliberately sits between a local mutation adapter and an
 * injected synchronization policy. It does not know how synchronization is
 * performed and it has no Notesnook, transport, credential, Vault, or raw
 * record dependency.
 *
 * A local receipt is recorded as a bounded queue marker. Only a separately
 * injected executor may confirm that marker remotely. The state store is
 * likewise metadata-only: note operation, bounded note id, a sequence
 * marker, and — since the pending-row budget (S1j) — the produced row's
 * P (`syncRowBytes`) are the complete durable shape.
 *
 * Pending-byte accounting (batch-jam guard layer 2): a note's charge is
 * the P of its latest marker carrying one, or the fixed legacy charge
 * (`LEGACY_SYNC_ROW_CHARGE_BYTES`, deliberately decoupled from the
 * rising admission bound) when none does — legacy markers loaded from
 * pre-budget state therefore charge conservatively, never zero, and are
 * replaced by their true P on the note's next content write or released
 * on sync confirmation. `checkSyncRowCapacity` reports a candidate row
 * that would push the deduped total over `SYNC_ROW_PENDING_BUDGET_BYTES`;
 * no production write path calls it today (it is retained for tests and
 * compatibility). A confirmed drain removes the executed batch's markers
 * and frees their charges (and their persisted P entries, rewritten from
 * the surviving markers on the same save).
 *
 * Rollback: P persists only in the sync-state store's sidecar record,
 * never in the main queue record, whose shape and exact-key validation
 * are unchanged from before the budget existed. A pre-budget build
 * therefore loads the queue intact on rollback (it never reads the
 * sidecar); re-upgrading re-derives charges from any surviving sidecar
 * entries and the legacy charge for the rest.
 */

import {
  NotesnookWriteContractError,
  isNotesnookWriteContractError,
  type NotesnookWriteErrorCode,
} from "./notesnook-write-contract.js";
import { LEGACY_SYNC_ROW_CHARGE_BYTES, SYNC_ROW_PENDING_BUDGET_BYTES } from "./size-limits.js";

export { NotesnookWriteContractError };

/**
 * Bound on pending change markers. Exported so tests assert against the real
 * bound rather than a copied literal.
 */
export const MAX_PENDING_MARKERS = 64;
const MAX_NOTE_ID_LENGTH = 128;
const MAX_DELAY_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 100;
const DEFAULT_RETRY_AFTER_CAP_MS = 30_000;
const DEFAULT_MIN_INTERVAL_MS = 2_000;
/** Reserved note-id prefix for write-ahead create placeholders. */
const PENDING_CREATE_PREFIX = "nb-pending-create-";
const ORIGIN_RANK: Readonly<Record<SyncOrigin, number>> = { mcp: 0, unknown: 1, operator: 2 };

/** The only local mutation categories the coordinator can queue. */
export type SyncOperation = "create" | "append" | "update" | "delete";

/**
 * The small result shared by the local mutation adapter and this coordinator.
 * Extra adapter fields (including bodies) are intentionally not consumed.
 */
export type SyncLocalCommit = Readonly<{
  readonly operation: SyncOperation;
  readonly id: string;
  readonly localCommitted: true;
  readonly remoteSynced: false;
  readonly pendingSync: true;
  /** Who produced the commit. Absent means `"unknown"`, never `"mcp"`. */
  readonly origin?: SyncOrigin;
  /**
   * P of the content row this commit produced (`syncRowBytes` of the
   * emitted row), for pending-byte accounting. Absent means the commit
   * produced no content row (or the seam predates the budget): the
   * coordinator then preserves a replaced marker's recorded P for the
   * same note, or charges the fixed legacy charge when there is none.
   * Bytes are metadata, never a body.
   */
  readonly syncRowBytes?: number;
}>;

/**
 * Who produced a pending marker. Ranked `operator > unknown > mcp`; a marker
 * for a note never takes a lower rank than any marker already queued for it.
 */
export type SyncOrigin = "mcp" | "operator" | "unknown";

/** Vault-wide policy supplied by the daemon for one explicit sync request. */
export type SyncUploadPolicy = "attributed" | "allow";

/** Durable queue marker. It contains no body, record, credential, or path. */
export type SyncPendingMarker = Readonly<{
  readonly operation: SyncOperation;
  readonly noteId: string;
  readonly sequence: number;
  readonly origin: SyncOrigin;
  /**
   * Operator approval for upload. Absent means not approved. Only
   * `approvePending` sets it, and only to `true`; a marker written afterwards
   * is a new marker and starts unapproved.
   */
  readonly approved?: boolean;
  /**
   * Recorded P of the pending content row for this marker (see
   * {@link SyncLocalCommit.syncRowBytes}). Absent on markers written
   * before the pending-row budget existed and on write-ahead intents or
   * placeholders whose row has not been produced yet; the coordinator
   * charges those at the fixed legacy charge, never silently zero.
   * A marker recorded without P against a note whose replaced marker
   * carried P inherits that P, so a metadata-only write never lowers a
   * pending content charge.
   */
  readonly syncRowBytes?: number;
}>;

/** Result of `approvePending`: counts and the sequence bound only. */
export type SyncApproveResult = Readonly<{
  /** Markers newly approved by this call. */
  readonly approved: number;
  readonly throughSequence: number;
}>;

/**
 * Metadata-only summary of the markers that currently block upload: those
 * whose origin is not `mcp` and which are not approved. No ids, no paths.
 */
export type SyncBlockingSummary = Readonly<{
  readonly total: number;
  readonly byOperation: Readonly<Record<SyncOperation, number>>;
  readonly byOrigin: Readonly<{ readonly operator: number; readonly unknown: number }>;
  /** Highest sequence among blocking markers, or `null` when none block. */
  readonly highestSequence: number | null;
}>;

/** The complete metadata-only state accepted by an injected store. */
export type SyncCoordinatorState = Readonly<{
  readonly pending: readonly SyncPendingMarker[];
}>;

/** Narrow restart-safe persistence seam. Implementations must be synchronous. */
export interface SyncMetadataStateStore {
  readonly load: () => unknown;
  readonly save: (state: SyncCoordinatorState) => unknown;
}

/** Request sent to the injected synchronization policy. */
export type SyncExecutorRequest = Readonly<{
  readonly pending: readonly SyncPendingMarker[];
  readonly upload?: SyncUploadPolicy;
}>;

/**
 * Executor result. `confirmed` is the only remote-success assertion. A
 * `failed` result is permanent for this attempt; `retry` is transient and may
 * carry a bounded Retry-After hint. `refused` means the executor declined to
 * run because the batch holds markers it will not upload; it is never retried
 * and never removes a marker.
 */
export type SyncExecutorResult =
  | Readonly<{ readonly status: "confirmed" }>
  | Readonly<{ readonly status: "retry"; readonly retryAfterMs?: number }>
  | Readonly<{ readonly status: "failed" }>
  | Readonly<{ readonly status: "refused"; readonly reason: "unapproved_pending" }>;

/** Injected executor seam; the coordinator never performs remote I/O itself. */
export type SyncExecutor = (
  request: SyncExecutorRequest,
) => SyncExecutorResult | PromiseLike<SyncExecutorResult>;

/** Deterministic delay seam used between bounded attempts. */
export type SyncSleep = (delayMs: number) => PromiseLike<void>;

/** Coordinator construction options. */
export type SyncCoordinatorOptions = Readonly<{
  readonly executor: SyncExecutor;
  readonly stateStore?: SyncMetadataStateStore;
  readonly sleep?: SyncSleep;
  /**
   * Optional jitter source.  Returns a number in `[0, 1)`.  Production
   * defaults to `Math.random`; tests inject a deterministic source so
   * the exponential backoff can be asserted exactly.
   */
  readonly jitter?: () => number;
  readonly now?: () => number;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly retryAfterCapMs?: number;
  /**
   * Minimum gap, in ms, between the end of one flight and the executor call
   * of the next. A final-attempt Retry-After extends the hold further, capped
   * by `retryAfterCapMs`. The hold is in memory only: a restarted coordinator
   * starts with no hold, so a restart does not extend the throttle.
   */
  readonly minIntervalMs?: number;
}>;

/** Result returned when a local receipt is accepted into the queue. */
export type SyncLocalCommitResult = Readonly<{
  readonly operation: SyncOperation;
  readonly id: string;
  readonly localCommitted: true;
  readonly remoteSynced: false;
  readonly pendingSync: true;
}>;

/**
 * Pre-flight capacity check used by the composition before invoking a
 * local mutation.  When the queue is below the bound, the composition
 * proceeds; when at the bound, the composition refuses the mutation
 * so the local commit cannot land without a durable marker.
 */
export type SyncCapacityResult =
  | Readonly<{ readonly kind: "accept" }>
  | Readonly<{ readonly kind: "full"; readonly capacity: number }>;

/**
 * One candidate content row for the pending-byte budget check: its P and,
 * for an existing note, the note whose pending charge it replaces. A
 * create carries no `noteId` (the id does not exist until the write).
 */
export type SyncRowBudgetCandidate = Readonly<{
  readonly syncRowBytes: number;
  readonly noteId?: string;
}>;

/**
 * Result of {@link SyncCoordinator.checkSyncRowCapacity}: `full` reports
 * the pending-row budget in `capacity`, mirroring {@link SyncCapacityResult}.
 */
export type SyncRowCapacityResult =
  | Readonly<{ readonly kind: "accept" }>
  | Readonly<{ readonly kind: "full"; readonly capacity: number }>;

/** Result of a single-flight drain request. */
export type SyncCoordinatorResult =
  | Readonly<{
      readonly status: "idle";
      readonly localCommitted: false;
      readonly remoteSynced: false;
      readonly pendingSync: false;
      readonly attempts: 0;
      readonly startedAt: number;
    }>
  | Readonly<{
      readonly status: "synced";
      readonly localCommitted: boolean;
      readonly remoteSynced: true;
      readonly pendingSync: boolean;
      readonly attempts: number;
      readonly startedAt: number;
    }>
  | Readonly<{
      readonly status: "failed";
      readonly errorCode: "sync_failed" | "unapproved_pending";
      readonly localCommitted: boolean;
      readonly remoteSynced: false;
      readonly pendingSync: boolean;
      readonly attempts: number;
      readonly startedAt: number;
    }>;

const DEFAULT_JITTER = (): number => Math.random();

const DEFAULT_SLEEP_IMPL: SyncSleep = (delayMs: number) =>
  new Promise<void>((resolve) => {
    globalThis.setTimeout(() => resolve(), Math.max(0, Math.floor(delayMs)));
  });

const DEFAULT_SLEEP: SyncSleep = DEFAULT_SLEEP_IMPL;

const DEFAULT_NOW = (): number => Date.now();

/**
 * Closed, single-flight synchronization coordinator.
 *
 * `recordLocalCommit` is synchronous and only records a local pending marker.
 * `requestSync` returns one shared promise for concurrent callers. A remote
 * confirmation removes only the exact marker batch that was executed, so a
 * new local mutation arriving during an in-flight request remains pending.
 */
export class SyncCoordinator {
  readonly #executor: SyncExecutor;
  readonly #store: SyncMetadataStateStore;
  readonly #sleep: SyncSleep;
  readonly #jitter: () => number;
  readonly #now: () => number;
  readonly #maxAttempts: number;
  readonly #baseDelayMs: number;
  readonly #retryAfterCapMs: number;
  readonly #minIntervalMs: number;
  /**
   * Earliest `now()` at which the next flight may call the executor. In
   * memory only and never persisted, so it is lost on restart (R3).
   */
  #notBefore = 0;
  #pending: SyncPendingMarker[];
  #nextSequence: number;
  #inFlight: Promise<SyncCoordinatorResult> | undefined;

  constructor(options: SyncCoordinatorOptions) {
    const record = requireRecord(options, "coordinator options");
    const executor = readProperty(record, "executor");
    if (typeof executor !== "function") {
      fail("invalid_input");
    }

    const stateStoreRaw = readProperty(record, "stateStore");
    const store = stateStoreRaw === undefined ? createMemoryStore() : validateStore(stateStoreRaw);
    const sleepRaw = readProperty(record, "sleep");
    const nowRaw = readProperty(record, "now");
    const sleep = sleepRaw === undefined ? DEFAULT_SLEEP : requireFunction<SyncSleep>(sleepRaw);
    const now = nowRaw === undefined ? DEFAULT_NOW : requireFunction<() => number>(nowRaw);
    const jitterRaw = readProperty(record, "jitter");
    const jitter =
      jitterRaw === undefined ? DEFAULT_JITTER : requireFunction<() => number>(jitterRaw);

    const maxAttempts = boundedOption(
      readProperty(record, "maxAttempts"),
      DEFAULT_MAX_ATTEMPTS,
      1,
      8,
    );
    const baseDelayMs = boundedOption(
      readProperty(record, "baseDelayMs"),
      DEFAULT_BASE_DELAY_MS,
      0,
      MAX_DELAY_MS,
    );
    const retryAfterCapMs = boundedOption(
      readProperty(record, "retryAfterCapMs"),
      DEFAULT_RETRY_AFTER_CAP_MS,
      0,
      MAX_DELAY_MS,
    );
    const minIntervalMs = boundedOption(
      readProperty(record, "minIntervalMs"),
      DEFAULT_MIN_INTERVAL_MS,
      0,
      MAX_DELAY_MS,
    );

    const loaded = callStoreLoad(store);
    const state = loaded === undefined ? emptyState() : validateState(loaded);

    this.#executor = executor as SyncExecutor;
    this.#store = store;
    this.#sleep = sleep;
    this.#jitter = jitter;
    this.#now = now;
    this.#maxAttempts = maxAttempts;
    this.#baseDelayMs = baseDelayMs;
    this.#retryAfterCapMs = retryAfterCapMs;
    this.#minIntervalMs = minIntervalMs;
    this.#pending = state.pending.map(copyMarker);
    this.#nextSequence = nextSequence(this.#pending);
    Object.freeze(this);
  }

  /**
   * Record a successful local mutation as pending. This method never claims
   * remote synchronization and never reads or stores fields outside the
   * bounded receipt metadata.
   */
  recordLocalCommit(receipt: SyncLocalCommit): SyncLocalCommitResult {
    const record = requireRecord(receipt, "local commit");
    const operation = readProperty(record, "operation");
    const id = readProperty(record, "id");
    const localCommitted = readProperty(record, "localCommitted");
    const remoteSynced = readProperty(record, "remoteSynced");
    const pendingSync = readProperty(record, "pendingSync");

    if (!isOperation(operation) || typeof id !== "string" || !validNoteId(id)) {
      fail("invalid_input");
    }
    if (localCommitted !== true || remoteSynced !== false || pendingSync !== true) {
      fail("invalid_input");
    }

    if (isReservedNoteId(id)) fail("invalid_input");
    const origin = stickyOrigin(this.#pending, id, parseOrigin(record));
    const syncRowBytes = parseSyncRowBytes(record);

    // Dedupe is per (operation, noteId) as before. When this commit
    // carries no P of its own (a metadata-only write, a delete, a legacy
    // seam) it inherits the latest recorded P among the markers it
    // replaces, so it cannot silently lower the note's pending charge.
    const replaced = this.#pending.filter(
      (existing) => existing.operation === operation && existing.noteId === id,
    );
    const carried = syncRowBytes ?? latestExplicitSyncRowBytes(replaced);

    const marker = freezeMarker({
      operation,
      noteId: id,
      sequence: this.#nextSequence,
      origin,
      ...(carried === undefined ? {} : { syncRowBytes: carried }),
    });
    const nextPending = [
      ...this.#pending.filter(
        (existing) => existing.operation !== operation || existing.noteId !== id,
      ),
      marker,
    ];
    if (nextPending.length > MAX_PENDING_MARKERS) {
      fail("invalid_input");
    }

    const nextState = freezeState(nextPending);
    persist(this.#store, nextState);
    this.#pending = [...nextPending];
    this.#nextSequence++;

    return Object.freeze({
      operation,
      id,
      localCommitted: true as const,
      remoteSynced: false as const,
      pendingSync: true as const,
    });
  }

  /**
   * Persist a write-ahead marker for an existing-note mutation BEFORE the
   * mutator runs. A full queue or a failed save refuses the mutation. The
   * marker is always fresh (never de-duplicated) so an unsynced marker for
   * the same note is preserved; the returned token releases only this one.
   */
  recordIntent(intent: {
    readonly operation: "append" | "update" | "delete";
    readonly noteId: string;
    readonly origin?: SyncOrigin;
    readonly syncRowBytes?: number;
  }): SyncPendingMarker {
    const record = requireRecord(intent, "sync intent");
    const operation = readProperty(record, "operation");
    const noteId = readProperty(record, "noteId");
    if (
      (operation !== "append" && operation !== "update" && operation !== "delete") ||
      typeof noteId !== "string" ||
      !validNoteId(noteId) ||
      isReservedNoteId(noteId)
    ) {
      fail("invalid_input");
    }
    const requested = parseOrigin(record);
    const syncRowBytes = parseSyncRowBytes(record);
    // Nothing is persisted at the bound; an explicit sync drains the queue, so
    // this is the same `sync_required` refusal `checkCapacity` lets a caller
    // predict.
    if (this.#pending.length >= MAX_PENDING_MARKERS) {
      fail("sync_required");
    }

    const marker = freezeMarker({
      operation,
      noteId,
      sequence: this.#nextSequence,
      origin: stickyOrigin(this.#pending, noteId, requested),
      ...(syncRowBytes === undefined ? {} : { syncRowBytes }),
    });
    const nextPending = [...this.#pending, marker];
    persist(this.#store, freezeState(nextPending));
    this.#pending = nextPending;
    this.#nextSequence++;
    return marker;
  }

  /**
   * Persist a write-ahead placeholder for a create BEFORE the create runs, so
   * committed-but-unmarked content cannot exist. The placeholder's reserved
   * note id cannot be a real note; if a crash leaves it behind, it stays
   * pending and its origin keeps blocking. Counts toward the marker cap.
   */
  recordCreateIntent(intent: {
    readonly origin?: SyncOrigin;
    readonly syncRowBytes?: number;
  }): SyncPendingMarker {
    const record = requireRecord(intent, "create intent");
    const origin = parseOrigin(record);
    const syncRowBytes = parseSyncRowBytes(record);
    if (this.#pending.length >= MAX_PENDING_MARKERS) {
      fail("sync_required");
    }

    const marker = freezeMarker({
      operation: "create",
      noteId: `${PENDING_CREATE_PREFIX}${this.#nextSequence}`,
      sequence: this.#nextSequence,
      origin,
      ...(syncRowBytes === undefined ? {} : { syncRowBytes }),
    });
    const nextPending = [...this.#pending, marker];
    persist(this.#store, freezeState(nextPending));
    this.#pending = nextPending;
    this.#nextSequence++;
    return marker;
  }

  /**
   * Replace the placeholder from `recordCreateIntent` with the marker for the
   * real note id, in one persisted step. The origin is the stored
   * placeholder's (not the token's), raised to any existing marker's rank for
   * the note. A token that matches no stored placeholder is a no-op.
   */
  resolveCreateIntent(token: SyncPendingMarker, noteId: string, syncRowBytes?: number): void {
    const record = requireRecord(token, "create intent token");
    const tokenOperation = readProperty(record, "operation");
    const tokenNoteId = readProperty(record, "noteId");
    const tokenSequence = readProperty(record, "sequence");
    if (typeof noteId !== "string" || !validNoteId(noteId) || isReservedNoteId(noteId)) {
      fail("invalid_input");
    }
    if (
      syncRowBytes !== undefined &&
      (typeof syncRowBytes !== "number" || !Number.isSafeInteger(syncRowBytes) || syncRowBytes < 1)
    ) {
      fail("invalid_input");
    }
    const placeholder = this.#pending.find(
      (marker) =>
        marker.sequence === tokenSequence &&
        marker.operation === "create" &&
        tokenOperation === "create" &&
        marker.noteId === tokenNoteId &&
        isReservedNoteId(marker.noteId),
    );
    if (placeholder === undefined) return;

    const carried = syncRowBytes ?? placeholder.syncRowBytes;
    const resolved = freezeMarker({
      operation: "create",
      noteId,
      sequence: this.#nextSequence,
      origin: stickyOrigin(this.#pending, noteId, placeholder.origin),
      ...(carried === undefined ? {} : { syncRowBytes: carried }),
    });
    const nextPending = [
      ...this.#pending.filter(
        (marker) =>
          marker !== placeholder && (marker.operation !== "create" || marker.noteId !== noteId),
      ),
      resolved,
    ];
    persist(this.#store, freezeState(nextPending));
    this.#pending = nextPending;
    this.#nextSequence++;
  }

  /**
   * Release a marker created by `recordIntent` when the mutation is known
   * not to have happened. Only the marker matching sequence, operation and
   * note id is removed; an unmatched token is a no-op.
   */
  releaseIntent(token: SyncPendingMarker): void {
    const record = requireRecord(token, "sync intent token");
    const operation = readProperty(record, "operation");
    const noteId = readProperty(record, "noteId");
    const sequence = readProperty(record, "sequence");
    const nextPending = this.#pending.filter(
      (marker) =>
        marker.sequence !== sequence || marker.operation !== operation || marker.noteId !== noteId,
    );
    if (nextPending.length === this.#pending.length) return;
    persist(this.#store, freezeState(nextPending));
    this.#pending = nextPending;
  }

  /**
   * Reject `requestSync` while the queue is at the published maximum.
   *
   * The composition refuses to start a new local mutation if the
   * pending queue is full, so a mutation that would commit without a
   * durable marker is impossible (P1-3).  When the queue is below the
   * bound, this method returns `accept`; the caller proceeds.
   *
   * The capacity check is purely metadata and does not consult the
   * remote service.
   */
  checkCapacity(): SyncCapacityResult {
    if (this.#pending.length >= MAX_PENDING_MARKERS) {
      return Object.freeze({ kind: "full" as const, capacity: MAX_PENDING_MARKERS });
    }
    return Object.freeze({ kind: "accept" as const });
  }

  /**
   * Deduped pending P total: the sum over notes of each note's latest
   * recorded `syncRowBytes`, charging the fixed legacy charge for a note
   * whose markers carry none (legacy markers, intents, placeholders). A
   * confirmed drain removes the executed batch and frees its charges; a
   * marker recorded during a flight stays charged.
   */
  pendingSyncRowBytes(): number {
    let total = 0;
    for (const charge of this.#pendingCharges().values()) total += charge;
    return total;
  }

  /**
   * Pending-byte budget check for one candidate content row (layer 2):
   * accept when replacing the candidate note's current charge (or adding
   * a new note's) keeps the deduped total within
   * `SYNC_ROW_PENDING_BUDGET_BYTES`. Pure metadata; consults no remote
   * service. No production write path calls this today; tests retain it
   * as a compatibility seam. Known residual: an outstanding write-ahead create
   * placeholder is charged while the create candidate (no noteId yet)
   * does not subtract it, transiently double-counting one fixed legacy
   * charge — bounded and safe-direction (draining the queue always
   * leaves room for placeholder + candidate); revisited with the
   * ceiling-scale steps.
   */
  checkSyncRowCapacity(candidate: SyncRowBudgetCandidate): SyncRowCapacityResult {
    const record = requireRecord(candidate, "sync row budget candidate");
    const syncRowBytes = readProperty(record, "syncRowBytes");
    if (
      typeof syncRowBytes !== "number" ||
      !Number.isSafeInteger(syncRowBytes) ||
      syncRowBytes < 1
    ) {
      fail("invalid_input");
    }
    const noteId = readProperty(record, "noteId");
    if (noteId !== undefined) {
      if (typeof noteId !== "string" || !validNoteId(noteId) || isReservedNoteId(noteId)) {
        fail("invalid_input");
      }
    }
    const charges = this.#pendingCharges();
    let total = 0;
    for (const charge of charges.values()) total += charge;
    if (typeof noteId === "string") total -= charges.get(noteId) ?? 0;
    if (total + syncRowBytes > SYNC_ROW_PENDING_BUDGET_BYTES) {
      return Object.freeze({
        kind: "full" as const,
        capacity: SYNC_ROW_PENDING_BUDGET_BYTES,
      });
    }
    return Object.freeze({ kind: "accept" as const });
  }

  /** Per-note charges behind {@link pendingSyncRowBytes}. */
  #pendingCharges(): ReadonlyMap<string, number> {
    const seen = new Set<string>();
    const latest = new Map<string, { readonly sequence: number; readonly value: number }>();
    for (const marker of this.#pending) {
      seen.add(marker.noteId);
      if (marker.syncRowBytes === undefined) continue;
      const current = latest.get(marker.noteId);
      if (current === undefined || marker.sequence > current.sequence) {
        latest.set(marker.noteId, { sequence: marker.sequence, value: marker.syncRowBytes });
      }
    }
    const charges = new Map<string, number>();
    for (const noteId of seen) {
      charges.set(noteId, latest.get(noteId)?.value ?? LEGACY_SYNC_ROW_CHARGE_BYTES);
    }
    return charges;
  }

  /** Return a defensive, frozen copy of the bounded queue markers. */
  snapshot(): SyncCoordinatorState {
    return freezeState(this.#pending);
  }

  /**
   * Approve for upload every operator- and unknown-origin marker whose
   * sequence is at or below `throughSequence`. Markers above it, and any
   * marker written later, stay unapproved. Nothing is removed and no executor
   * runs. `mcp` markers never need approval and are left untouched. A failed
   * save leaves the queue as it was.
   */
  approvePending(request: { readonly throughSequence: number }): SyncApproveResult {
    const record = requireRecord(request, "approval request");
    const throughSequence = readProperty(record, "throughSequence");
    if (
      typeof throughSequence !== "number" ||
      !Number.isSafeInteger(throughSequence) ||
      throughSequence < 1
    ) {
      fail("invalid_input");
    }
    const highestSequence = this.#pending.reduce(
      (highest, marker) => Math.max(highest, marker.sequence),
      0,
    );
    if (throughSequence > highestSequence) fail("invalid_input");

    let approved = 0;
    const nextPending = this.#pending.map((marker) => {
      const settled = marker.origin === "mcp" || marker.approved === true;
      if (settled || marker.sequence > throughSequence) return marker;
      approved++;
      return freezeMarker({
        operation: marker.operation,
        noteId: marker.noteId,
        sequence: marker.sequence,
        origin: marker.origin,
        approved: true,
        ...(marker.syncRowBytes === undefined ? {} : { syncRowBytes: marker.syncRowBytes }),
      });
    });
    if (approved > 0) {
      persist(this.#store, freezeState(nextPending));
      this.#pending = nextPending;
    }
    return Object.freeze({ approved, throughSequence });
  }

  /** Counts of the markers that currently block upload, by operation and origin. */
  blockingSummary(): SyncBlockingSummary {
    const byOperation = { create: 0, append: 0, update: 0, delete: 0 };
    const byOrigin = { operator: 0, unknown: 0 };
    let total = 0;
    let highestSequence: number | null = null;
    for (const marker of this.#pending) {
      if (marker.origin === "mcp" || marker.approved === true) continue;
      total++;
      byOperation[marker.operation]++;
      byOrigin[marker.origin]++;
      if (highestSequence === null || marker.sequence > highestSequence) {
        highestSequence = marker.sequence;
      }
    }
    return Object.freeze({
      total,
      byOperation: Object.freeze(byOperation),
      byOrigin: Object.freeze(byOrigin),
      highestSequence,
    });
  }

  /**
   * Start one drain, or return the exact existing promise for a concurrent
   * request. No request amplification occurs while a drain is in flight.
   * A drain that starts before the throttle hold has passed waits for the
   * remainder first (R3), so repeated requests cannot drive upstream faster
   * than `minIntervalMs` and any server Retry-After.
   */
  requestSync(upload?: SyncUploadPolicy): Promise<SyncCoordinatorResult> {
    const inFlight = this.#inFlight;
    if (inFlight !== undefined) return inFlight;

    const flight = this.#drain(upload);
    this.#inFlight = flight;
    void flight.then(
      () => this.#clearFlight(flight),
      () => this.#clearFlight(flight),
    );
    return flight;
  }

  async #drain(upload?: SyncUploadPolicy): Promise<SyncCoordinatorResult> {
    const startedAt = safeNow(this.#now);
    const batch = Object.freeze(this.#pending.map(copyMarker));
    const localCommitted = batch.length > 0;
    try {
      const gap = this.#notBefore - safeNow(this.#now);
      if (gap > 0) {
        const slept = await this.#wait(gap);
        if (!slept) return failedResult(1, startedAt, localCommitted, this.#pending.length > 0);
      }
      return await this.#runAttempts(startedAt, batch, localCommitted, upload);
    } finally {
      this.#extendHold(this.#minIntervalMs);
    }
  }

  async #runAttempts(
    startedAt: number,
    batch: readonly SyncPendingMarker[],
    localCommitted: boolean,
    upload?: SyncUploadPolicy,
  ): Promise<SyncCoordinatorResult> {
    for (let attempt = 1; attempt <= this.#maxAttempts; attempt++) {
      let response: SyncExecutorResult;
      try {
        const raw = Reflect.apply(this.#executor, undefined, [
          Object.freeze({
            pending: batch,
            ...(upload === "allow" || upload === "attributed" ? { upload } : {}),
          }),
        ]) as unknown;
        response = (await raw) as SyncExecutorResult;
      } catch {
        if (attempt === this.#maxAttempts) {
          return failedResult(attempt, startedAt, localCommitted, this.#pending.length > 0);
        }
        const slept = await this.#wait(backoffDelay(this.#baseDelayMs, attempt, this.#jitter));
        if (!slept)
          return failedResult(attempt, startedAt, localCommitted, this.#pending.length > 0);
        continue;
      }

      const parsed = parseExecutorResult(response);
      if (parsed.status === "failed") {
        return failedResult(attempt, startedAt, localCommitted, this.#pending.length > 0);
      }
      if (parsed.status === "refused") {
        // Deliberate refusal, not a transient fault: no retry, no backoff, and
        // the batch stays queued untouched. `#drain` still extends the hold.
        return failedResult(
          attempt,
          startedAt,
          localCommitted,
          this.#pending.length > 0,
          "unapproved_pending",
        );
      }
      if (parsed.status === "retry") {
        if (attempt === this.#maxAttempts) {
          if (parsed.retryAfterMs !== undefined) {
            this.#extendHold(Math.min(parsed.retryAfterMs, this.#retryAfterCapMs));
          }
          return failedResult(attempt, startedAt, localCommitted, this.#pending.length > 0);
        }
        const delay =
          parsed.retryAfterMs === undefined
            ? backoffDelay(this.#baseDelayMs, attempt, this.#jitter)
            : Math.min(parsed.retryAfterMs, this.#retryAfterCapMs);
        const slept = await this.#wait(delay);
        if (!slept)
          return failedResult(attempt, startedAt, localCommitted, this.#pending.length > 0);
        continue;
      }

      try {
        this.#removeBatch(batch);
      } catch {
        return failedResult(attempt, startedAt, localCommitted, this.#pending.length > 0);
      }
      return Object.freeze({
        status: "synced" as const,
        localCommitted,
        remoteSynced: true as const,
        pendingSync: this.#pending.length > 0,
        attempts: attempt,
        startedAt,
      });
    }

    // The loop is bounded by #maxAttempts; this is only a type-level guard.
    return failedResult(this.#maxAttempts, startedAt, localCommitted, this.#pending.length > 0);
  }

  async #wait(delayMs: number): Promise<boolean> {
    try {
      const result = Reflect.apply(this.#sleep, undefined, [delayMs]);
      await result;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Push `#notBefore` out to `now() + holdMs`, never backwards. The clock is
   * read here, at the end of the flight. An unreadable clock cannot anchor a
   * hold, so the flight outcome is kept as it is.
   */
  #extendHold(holdMs: number): void {
    let now: number;
    try {
      now = safeNow(this.#now);
    } catch {
      return;
    }
    this.#notBefore = Math.max(this.#notBefore, now + holdMs);
  }

  #removeBatch(batch: readonly SyncPendingMarker[]): void {
    const sequences = new Set(batch.map((marker) => marker.sequence));
    const nextPending = this.#pending.filter((marker) => !sequences.has(marker.sequence));
    persist(this.#store, freezeState(nextPending));
    this.#pending = [...nextPending];
  }

  #clearFlight(flight: Promise<SyncCoordinatorResult>): void {
    if (this.#inFlight === flight) this.#inFlight = undefined;
  }
}

function createMemoryStore(): SyncMetadataStateStore {
  let state: SyncCoordinatorState | undefined;
  return {
    load: () => state,
    save: (nextState) => {
      state = nextState;
    },
  };
}

function requireRecord(value: unknown, _label: string): Record<string, unknown> {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      fail("invalid_input");
    }
  } catch (error) {
    if (isNotesnookWriteContractError(error)) throw error;
    fail("invalid_input");
  }
  return value as Record<string, unknown>;
}

function readProperty(record: Record<string, unknown>, key: string): unknown {
  try {
    return Reflect.get(record, key);
  } catch {
    fail("invalid_input");
  }
}

function requireFunction<T>(value: unknown): T {
  if (typeof value !== "function") fail("invalid_input");
  return value as T;
}

function isOperation(value: unknown): value is SyncOperation {
  return value === "create" || value === "append" || value === "update" || value === "delete";
}

function validNoteId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_NOTE_ID_LENGTH && !value.includes("\u0000");
}

function boundedOption(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    fail("invalid_input");
  }
  return value;
}

function validateStore(value: unknown): SyncMetadataStateStore {
  const record = requireRecord(value, "state store");
  const load = readProperty(record, "load");
  const save = readProperty(record, "save");
  if (typeof load !== "function" || typeof save !== "function") fail("invalid_input");
  return Object.freeze({
    load: () => Reflect.apply(load, value, []),
    save: (state: SyncCoordinatorState) => Reflect.apply(save, value, [state]),
  });
}

function callStoreLoad(store: SyncMetadataStateStore): unknown {
  try {
    const value = store.load();
    if (isThenable(value)) fail("invalid_input");
    return value;
  } catch (error) {
    if (isNotesnookWriteContractError(error))
      throw new NotesnookWriteContractError("invalid_input");
    fail("invalid_input");
  }
}

function persist(store: SyncMetadataStateStore, state: SyncCoordinatorState): void {
  try {
    const result = store.save(state);
    if (isThenable(result)) fail("sync_failed");
  } catch (error) {
    if (isNotesnookWriteContractError(error)) {
      throw new NotesnookWriteContractError("sync_failed");
    }
    fail("sync_failed");
  }
}

function validateState(value: unknown): SyncCoordinatorState {
  const record = requireRecord(value, "stored state");
  const rawPending = readProperty(record, "pending");
  let pendingLength: number;
  try {
    if (!Array.isArray(rawPending)) fail("invalid_input");
    pendingLength = rawPending.length;
  } catch (error) {
    if (isNotesnookWriteContractError(error)) throw error;
    fail("invalid_input");
  }
  if (!Number.isSafeInteger(pendingLength) || pendingLength > MAX_PENDING_MARKERS) {
    fail("invalid_input");
  }
  const pending: SyncPendingMarker[] = [];
  for (let index = 0; index < pendingLength; index++) {
    const rawMarker = readArrayIndex(rawPending as readonly unknown[], index);
    const markerRecord = requireRecord(rawMarker, "pending marker");
    const operation = readProperty(markerRecord, "operation");
    const noteId = readProperty(markerRecord, "noteId");
    const sequence = readProperty(markerRecord, "sequence");
    // Markers persisted before origins existed load as "unknown" (fail closed).
    const origin = parseOrigin(markerRecord);
    // Absent means not approved; anything but a boolean is rejected.
    const approved = readProperty(markerRecord, "approved");
    if (approved !== undefined && typeof approved !== "boolean") fail("invalid_input");
    // Markers persisted before the pending-row budget have no
    // `syncRowBytes`; they stay absent here and are charged at the
    // fixed legacy charge by the accounting above, never zero.
    const syncRowBytes = parseSyncRowBytes(markerRecord);
    if (
      !isOperation(operation) ||
      typeof noteId !== "string" ||
      !validNoteId(noteId) ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1
    ) {
      fail("invalid_input");
    }
    pending.push(
      freezeMarker({
        operation,
        noteId,
        sequence,
        origin,
        ...(approved === true ? { approved } : {}),
        ...(syncRowBytes === undefined ? {} : { syncRowBytes }),
      }),
    );
  }
  return freezeState(pending);
}

function emptyState(): SyncCoordinatorState {
  return freezeState([]);
}

function copyMarker(marker: SyncPendingMarker): SyncPendingMarker {
  return freezeMarker({
    operation: marker.operation,
    noteId: marker.noteId,
    sequence: marker.sequence,
    origin: marker.origin,
    ...(marker.approved === true ? { approved: true } : {}),
    ...(marker.syncRowBytes === undefined ? {} : { syncRowBytes: marker.syncRowBytes }),
  });
}

/**
 * Read and validate an optional `syncRowBytes` field: absent stays
 * absent; anything present must be a positive safe integer P.
 */
function parseSyncRowBytes(record: Record<string, unknown>): number | undefined {
  const value = readProperty(record, "syncRowBytes");
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    fail("invalid_input");
  }
  return value;
}

/**
 * Latest recorded `syncRowBytes` among `markers` (greatest sequence), or
 * `undefined` when none carries one.
 */
function latestExplicitSyncRowBytes(markers: readonly SyncPendingMarker[]): number | undefined {
  let best: { readonly sequence: number; readonly value: number } | undefined;
  for (const marker of markers) {
    if (marker.syncRowBytes === undefined) continue;
    if (best === undefined || marker.sequence > best.sequence) {
      best = { sequence: marker.sequence, value: marker.syncRowBytes };
    }
  }
  return best?.value;
}

function parseOrigin(record: Record<string, unknown>): SyncOrigin {
  const origin = readProperty(record, "origin");
  if (origin === undefined) return "unknown";
  if (origin !== "mcp" && origin !== "operator" && origin !== "unknown") fail("invalid_input");
  return origin;
}

function isReservedNoteId(noteId: string): boolean {
  return noteId.startsWith(PENDING_CREATE_PREFIX);
}

/** Highest-ranked of `requested` and every queued marker's origin for `noteId`. */
function stickyOrigin(
  pending: readonly SyncPendingMarker[],
  noteId: string,
  requested: SyncOrigin,
): SyncOrigin {
  let best = requested;
  for (const marker of pending) {
    if (marker.noteId === noteId && ORIGIN_RANK[marker.origin] > ORIGIN_RANK[best]) {
      best = marker.origin;
    }
  }
  return best;
}

function freezeMarker(marker: SyncPendingMarker): SyncPendingMarker {
  return Object.freeze(marker);
}

function freezeState(pending: readonly SyncPendingMarker[]): SyncCoordinatorState {
  return Object.freeze({
    pending: Object.freeze(pending.map(copyMarker)),
  });
}

function nextSequence(pending: readonly SyncPendingMarker[]): number {
  const greatest = pending.reduce((current, marker) => Math.max(current, marker.sequence), 0);
  if (greatest >= Number.MAX_SAFE_INTEGER) fail("invalid_input");
  return greatest + 1;
}

function parseExecutorResult(value: unknown): SyncExecutorResult {
  try {
    const record = requireRecord(value, "executor result");
    const status = readProperty(record, "status");
    if (status === "confirmed" || status === "failed") {
      return Object.freeze({ status });
    }
    if (status === "refused") {
      // Exactly one reason is defined; any other shape is an invalid result.
      if (readProperty(record, "reason") !== "unapproved_pending") fail("sync_failed");
      return Object.freeze({ status: "refused" as const, reason: "unapproved_pending" as const });
    }
    if (status === "retry") {
      const retryAfterMs = readProperty(record, "retryAfterMs");
      if (retryAfterMs !== undefined) {
        if (
          typeof retryAfterMs !== "number" ||
          !Number.isInteger(retryAfterMs) ||
          retryAfterMs < 0 ||
          retryAfterMs > Number.MAX_SAFE_INTEGER
        ) {
          fail("sync_failed");
        }
        return Object.freeze({ status: "retry" as const, retryAfterMs });
      }
      return Object.freeze({ status: "retry" as const });
    }
    fail("sync_failed");
  } catch {
    fail("sync_failed");
  }
}

function backoffDelay(baseDelayMs: number, attempt: number, jitter: () => number): number {
  // Exponential growth: base * 2^(attempt-1).  The minimum is the
  // base delay itself (PR-65 P1-4) so a retry is never a zero-second
  // wait.  The maximum is the published cap.
  const exponent = Math.max(0, attempt - 1);
  const raw = Math.min(MAX_DELAY_MS, baseDelayMs * 2 ** exponent);
  // Multiplicative jitter: 0.75× to 1.25× of the raw delay.  The
  // jitter source is injected so tests can run deterministically;
  // production supplies the helper that draws from `[0, 1)`.
  const jitterFactor = 0.75 + jitter() * 0.5;
  const withJitter = Math.floor(raw * jitterFactor);
  return Math.max(baseDelayMs, Math.min(MAX_DELAY_MS, withJitter));
}

function failedResult(
  attempts: number,
  startedAt: number,
  localCommitted: boolean,
  pendingSync: boolean,
  errorCode: "sync_failed" | "unapproved_pending" = "sync_failed",
): SyncCoordinatorResult {
  return Object.freeze({
    status: "failed" as const,
    errorCode,
    localCommitted,
    remoteSynced: false as const,
    pendingSync,
    attempts,
    startedAt,
  });
}

function safeNow(now: () => number): number {
  try {
    const value = Reflect.apply(now, undefined, []);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      fail("sync_failed");
    }
    return value;
  } catch (error) {
    if (isNotesnookWriteContractError(error)) throw error;
    fail("sync_failed");
  }
}

function isThenable(value: unknown): boolean {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") {
    return false;
  }
  try {
    return typeof Reflect.get(value, "then") === "function";
  } catch {
    fail("invalid_input");
  }
}

function readArrayIndex(value: readonly unknown[], index: number): unknown {
  try {
    return Reflect.get(value, String(index));
  } catch {
    fail("invalid_input");
  }
}

function fail(code: NotesnookWriteErrorCode): never {
  throw new NotesnookWriteContractError(code);
}
