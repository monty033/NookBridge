/**
 * The main-thread side of the projection worker: one long-lived worker, one job
 * at a time, and the supervision that keeps a bad job from taking the daemon
 * with it.
 *
 * Concurrency is one because this is the daemon's heaviest work and the point is
 * to keep the main thread free rather than to add throughput: the surface that
 * feeds it is already bounded by the service's request budget, so a pool would
 * compete for the same CPU and answer no more reads. The worker is created on
 * first use and lives until shutdown, unless it dies.
 *
 * Nothing here reads the note, the request or the settings: a job is the
 * projection input. Policy stays with the caller, which is also why nothing here
 * can move work in front of a lock check.
 */

import { clearTimeout as clearTimerHandle, setTimeout as setTimer } from "node:timers";
import { URL } from "node:url";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import {
  createNativeFoldRecord,
  mergeNativeSpanFaults,
  opaquePlaceholderKeyBytes,
  type NativeFailureReason,
  type NativeFoldRecord,
  type NativeSpanScanResult,
} from "../core/note-document-native.js";
import type {
  NoteDocumentErrorCode,
  NoteDocumentSerializationStage,
} from "../core/note-document.js";
import {
  CHUNKED_MAX_LIST_ITEMS,
  CHUNKED_SINGLE_DIV_SPAN_BYTES,
  CHUNKED_SINGLE_TABLE_SPAN_BYTES,
} from "../core/size-limits.js";
import { createDeadSpanStore, fingerprintSpanBytes } from "./dead-span-store.js";
import type {
  ProjectStoredContentInput,
  StoredContentProjection,
} from "./stored-content-projection.js";
import type {
  JobRefusalReply,
  ProjectionWorkerReply,
  ScanJobInput,
  ScanJobReply,
  SpanJobInput,
  SpanJobReply,
} from "./projection-worker-entry.js";

/** Why a worker ended. Closed vocabulary: no message, stack, or payload. */
export type ProjectionWorkerExitReason = "timeout" | "heap" | "crash";

/** The only record the host emits about a death. No job data crosses it. */
export interface ProjectionWorkerAuditEvent {
  readonly event: "projection.worker.exit";
  readonly reason: ProjectionWorkerExitReason;
}

/** The part of a worker the host uses. Tests supply their own. */
export interface ProjectionWorkerLike {
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  onError(listener: (error: unknown) => void): void;
  onExit(listener: (code: number) => void): void;
  terminate(): void;
}

/** The worker options a factory receives, so both paths build the same thread. */
export interface RealWorkerOptions {
  readonly resourceLimits?: {
    readonly maxOldGenerationSizeMb?: number;
    readonly maxYoungGenerationSizeMb?: number;
    readonly stackSizeMb?: number;
  };
}

export interface ProjectionWorkerHostOptions {
  /**
   * The derived 32-byte placeholder key. Defaults to the key the main thread
   * already configured, so the caller never handles the database key.
   */
  readonly keyBytes?: Uint8Array;
  /** Overrides the entry point. Defaults to the built sibling of this module. */
  readonly entryUrl?: URL;
  /** Injected by tests; the default starts a real `worker_threads` Worker. */
  readonly createWorker?: (
    entryUrl: URL,
    keyBytes: Uint8Array,
    options: RealWorkerOptions,
  ) => ProjectionWorkerLike;
  readonly audit?: (event: ProjectionWorkerAuditEvent) => void;
  readonly now?: () => number;
  /**
   * Injected by tests to observe the read-deadline timer. Defaults to
   * `node:timers`; the per-job timeout timer is unaffected.
   */
  readonly setDeadlineTimer?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimer>;
  readonly clearDeadlineTimer?: (handle: ReturnType<typeof setTimer>) => void;
  /**
   * How long one job may take, measured from its dispatch. The caller derives it
   * from the request deadline less a margin, so it keeps one projection from
   * consuming a request's whole budget; it bounds the projection, not the
   * request, and time spent waiting in the queue is not charged to it.
   */
  readonly jobTimeoutMs?: number;
  /**
   * V8 limits for the worker. Left unset until issue #337's measurement pass
   * sizes them; without them the only heap bound is V8's default and a `heap`
   * death is reported at that ceiling rather than at one this service chose.
   */
  readonly resourceLimits?: RealWorkerOptions["resourceLimits"];
  /** Deaths inside the window that open the breaker. */
  readonly maxDeaths?: number;
  readonly deathWindowMs?: number;
  /** How long the worker path stays unavailable once the breaker opens. */
  readonly cooldownMs?: number;
}

/** Per-call options for one whole-job projection. */
export interface ProjectOptions {
  /**
   * How long this one job may take from dispatch, replacing the host's
   * `jobTimeoutMs` for this job only. A non-positive or non-finite value
   * is ignored (the host default applies): the negotiated-read fallback
   * derives it from the time left before the request deadline, and a
   * caller with no time left must not mint an instant-death job.
   */
  readonly jobTimeoutMs?: number;
}

export interface ProjectionWorkerHost {
  /**
   * Project one row. Resolves to `undefined` when the worker could not answer —
   * timed out, died, or the breaker is open. The caller decides what that means:
   * a read that offered a body answers `unavailable`, and a read that made no
   * offer projects inline instead. It never rejects, and it always settles: a
   * worker problem is not a request fault.
   */
  project(
    input: ProjectStoredContentInput,
    options?: ProjectOptions,
  ): Promise<StoredContentProjection | undefined>;
  /**
   * Read one row as a scan job followed by one span job per span. Additive and
   * unwired: production still calls `project`.
   *
   * A native refusal is a job answer (`{ok:false, reason}`). A worker that
   * cannot answer any job — timed out, died, breaker open — rejects with
   * `ProjectionWorkerUnavailableError`, which carries no note data; the caller
   * treats it exactly as `undefined` from `project`. A refusal is never a
   * death, and a death here counts exactly one death in the same breaker a
   * project job uses, so it changes nothing about how `project` reads behave.
   */
  projectChunked(
    input: ProjectStoredContentInput,
    options?: ChunkedProjectionOptions,
  ): Promise<ChunkedProjectionOutcome>;
  /** Drain the in-flight job, then stop the worker. */
  shutdown(): Promise<void>;
}

/** The worker could not answer a chunked read. Fixed message, never note data. */
export class ProjectionWorkerUnavailableError extends Error {
  constructor() {
    super("projection worker unavailable");
    this.name = "ProjectionWorkerUnavailableError";
  }
}

/** How a chunked read schedules its jobs. None of these options refuses a body. */
export interface ChunkedProjectionOptions {
  /** Scan budget in tokens; omitted or zero means one span. */
  readonly spanTokens?: number;
  /**
   * Tokens one scan step may consume. Omitted or `Infinity` means one step,
   * exactly as the scan and the chunked decode read it; zero, negative,
   * fractional and `NaN` are caller errors.
   */
  readonly stepTokens?: number;
  /**
   * Wall-clock bound for the whole read, measured from this call. Omitted or
   * `Infinity` means no read deadline: `T_max` is still an owner decision, so
   * this slice chooses no production value. Any other value must be a positive
   * finite number of milliseconds; zero, negative and `NaN` are caller errors.
   *
   * Expiry is not a worker death. The read rejects `ProjectionWorkerUnavailableError`,
   * nothing more is posted for it, its still-queued jobs are removed, and a job
   * already in flight is left to finish under its own job timeout (its reply is
   * discarded). The worker stays up for the next job, no audit event is emitted
   * (the closed `timeout|heap|crash` vocabulary describes worker exits, and a
   * deadline is not one), and the breaker is untouched. A very long deadline is
   * armed in clamped slices and re-checked, so it never expires early.
   */
  readonly deadlineMs?: number;
}

/** One span's Markdown piece. A missing piece is a per-span signal, not a verdict. */
export interface ChunkedSpanMarkdown {
  /** The piece's bytes, owned by this thread. Undefined when the serializer refused it. */
  readonly markdown: Uint8Array | undefined;
  readonly serializationReason?: NoteDocumentErrorCode | "unclassified";
  readonly serializationStage?: NoteDocumentSerializationStage;
}

/**
 * What one chunked read produced. The document is not among it: the pieces are
 * the Markdown, and C4d-4 decides the strict/fallback verdict and joins them.
 */
export type ChunkedProjectionOutcome =
  | {
      readonly ok: true;
      /** Span order. */
      readonly pieces: readonly ChunkedSpanMarkdown[];
      /** The carried record after the last span; its fault already decided `ok`. */
      readonly record: NativeFoldRecord;
    }
  | { readonly ok: false; readonly reason: NativeFailureReason };

const DEFAULT_ENTRY_URL = projectionWorkerEntryUrl();
const DEFAULT_JOB_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_DEATHS = 3;
const DEFAULT_DEATH_WINDOW_MS = 60_000;
const DEFAULT_COOLDOWN_MS = 30_000;
/** Node clamps a `setTimeout` delay above 2^31−1 ms to 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function isOutOfMemory(error: unknown): boolean {
  try {
    return (error as { code?: unknown } | null)?.code === "ERR_WORKER_OUT_OF_MEMORY";
  } catch {
    return false;
  }
}

/**
 * A key that owns exactly its own bytes. Node allocates small Buffers out of a
 * shared pool, and structured cloning copies the whole underlying ArrayBuffer —
 * handing a pooled 32-byte view to the worker would ship whatever else shares
 * that 64 KiB block. Copying through `Uint8Array.from` gives the worker a buffer
 * that contains the key and nothing else.
 */
function ownKeyBytes(keyBytes: Uint8Array): Uint8Array {
  if (keyBytes.length !== 32) throw new RangeError("placeholder key must be 32 bytes");
  return Uint8Array.from(keyBytes);
}

const PROJECTION_WORKER_ENTRY_MISSING = "projection worker entry is missing from the build output";

/**
 * The entry the daemon will spawn, resolved beside this module: `.js` when this
 * file is the built output, `.ts` when the suite runs the sources.
 */
export function projectionWorkerEntryUrl(moduleUrl: string = import.meta.url): URL {
  return new URL(
    `./projection-worker-entry${moduleUrl.endsWith(".ts") ? ".ts" : ".js"}`,
    moduleUrl,
  );
}

/**
 * Proves the entry is where the host will look for it. A package that omits the
 * file would otherwise fail one read at a time — each death logged, each read
 * falling back inline — so the symptom is a slow read rather than a broken
 * install. Startup refuses instead.
 */
export function assertProjectionWorkerEntry(
  url: URL = projectionWorkerEntryUrl(),
  exists: (path: string) => boolean = existsSync,
): void {
  if (!exists(fileURLToPath(url))) throw new Error(PROJECTION_WORKER_ENTRY_MISSING);
}

function startRealWorker(
  entryUrl: URL,
  keyBytes: Uint8Array,
  resourceLimits: RealWorkerOptions["resourceLimits"],
): ProjectionWorkerLike {
  const worker = new Worker(entryUrl, {
    workerData: Object.freeze({ placeholderKeyBytes: ownKeyBytes(keyBytes) }),
    ...(resourceLimits === undefined ? {} : { resourceLimits }),
  });
  return {
    postMessage: (message) => worker.postMessage(message),
    onMessage: (listener) => void worker.on("message", listener),
    onError: (listener) => void worker.on("error", listener),
    onExit: (listener) => void worker.on("exit", listener),
    terminate: () => void worker.terminate(),
  };
}

/** One chunked read's cancellation state; a read deadline sets `cancelled`. */
interface ReadCancellation {
  cancelled: boolean;
}

interface ParkedJob {
  readonly id: number;
  readonly kind: ProjectionJobKind;
  readonly input: ProjectionJobInput;
  /** The chunked read this job belongs to; project jobs have none. */
  readonly read?: ReadCancellation;
  /** Set when the job is dispatched: waiting in the queue must not spend it. */
  deadline: number;
  /** Per-call job timeout for a project job; absent means the host default. */
  readonly jobTimeoutMs?: number;
  /**
   * Dead-span fingerprint of a span job's bytes.  Carried so dispatch can
   * refuse a span already known dead, or park it behind an identical one.
   */
  readonly fingerprint?: string;
  settle(reply: ProjectionJobReply | undefined): void;
}

type ProjectionJobKind = "project" | "scan" | "span";
type ProjectionJobInput = ProjectStoredContentInput | ScanJobInput | SpanJobInput;
type ProjectionJobReply = ProjectionWorkerReply | ScanJobReply | SpanJobReply | JobRefusalReply;

/** The old project answer: an unusable reply is no answer, exactly as before. */
function projectionOf(reply: ProjectionJobReply | undefined): StoredContentProjection | undefined {
  if (reply === undefined || !("projection" in reply) || reply.ok !== true) return undefined;
  return reply.projection;
}

/**
 * The row's own string body, for cutting span jobs out of it. The descriptor
 * walk never invokes an accessor: a getter must not run on this thread just
 * because a read is being split. The worker's scan still runs the envelope
 * prologue; if this string ever differed from the one it scanned, the scan
 * would have returned no spans or `parseRange` would refuse `internal_failure`,
 * so it can never make the fold decode different bytes.
 */
function storedBody(envelope: unknown): string {
  if (envelope === null || typeof envelope !== "object") return "";
  const descriptor = Object.getOwnPropertyDescriptor(envelope, "data");
  if (descriptor === undefined || !("value" in descriptor)) return "";
  return typeof descriptor.value === "string" ? descriptor.value : "";
}

/**
 * First occurrence of `tag` (lowercase, e.g. `"<table"`) in
 * `html[start, end)`, compared case-insensitively. HTML tag names are
 * case-insensitive and a stored body may carry any case.
 */
function indexOfTagIgnoreCase(html: string, tag: string, start: number, end: number): number {
  let at = html.indexOf("<", start);
  while (at !== -1 && at < end) {
    const candidate = html.slice(at, Math.min(at + tag.length, end)).toLowerCase();
    if (candidate === tag) return at;
    at = html.indexOf("<", at + 1);
  }
  return -1;
}

/**
 * Count `<li` element opens in `html[start, end)`.  Matching mirrors what the
 * decoder accepts: HTML tag names are case-insensitive, and a tag name ends
 * at `>`, `/`, whitespace (space, tab, LF, CR) or a form feed.  `<link` is not
 * a list item.
 */
function countListItems(html: string, start: number, end: number): number {
  const asciiLower = (at: number): number => html.charCodeAt(at) | 0x20;
  let count = 0;
  let at = html.indexOf("<", start);
  while (at !== -1 && at < end) {
    if (at + 3 <= end && asciiLower(at + 1) === 0x6c && asciiLower(at + 2) === 0x69) {
      const next = html.charCodeAt(at + 3);
      if (
        Number.isNaN(next) ||
        next === 0x3e || // >
        next === 0x2f || // /
        next === 0x20 || // space
        next === 0x09 || // tab
        next === 0x0a || // LF
        next === 0x0d || // CR
        next === 0x0c // form feed
      ) {
        count += 1;
      }
    }
    at = html.indexOf("<", at + 1);
  }
  return count;
}

export function createProjectionWorkerHost(
  options: ProjectionWorkerHostOptions = {},
): ProjectionWorkerHost {
  const entryUrl = options.entryUrl ?? DEFAULT_ENTRY_URL;
  // One construction path, and it uses the options the caller was handed, so a
  // host built with a factory of its own exercises the same code production
  // runs rather than a parallel one.
  const createWorker =
    options.createWorker ??
    ((url: URL, keyBytes: Uint8Array, workerOptions: RealWorkerOptions) =>
      startRealWorker(url, keyBytes, workerOptions.resourceLimits));
  const now = options.now ?? (() => Date.now());
  const setDeadlineTimer = options.setDeadlineTimer ?? setTimer;
  const clearDeadlineTimer = options.clearDeadlineTimer ?? clearTimerHandle;
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const maxDeaths = options.maxDeaths ?? DEFAULT_MAX_DEATHS;
  const deathWindowMs = options.deathWindowMs ?? DEFAULT_DEATH_WINDOW_MS;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;

  let worker: ProjectionWorkerLike | undefined;
  let nextId = 1;
  let inFlight: ParkedJob | undefined;
  let timer: ReturnType<typeof setTimer> | undefined;
  let jobDone: Promise<void> | undefined;
  let releaseJobDone: (() => void) | undefined;
  let deaths: number[] = [];
  let unavailableUntil = 0;
  let closed = false;
  const queue: ParkedJob[] = [];
  // Fingerprints of spans that killed the worker. Bounded, expiring, memory
  // only; see dead-span-store.ts for the design and the security note.
  const deadSpans = createDeadSpanStore();
  // Identical span fingerprints currently in flight, and the jobs waiting on
  // them: one worker decode, not one per concurrent duplicate.
  const inFlightSpans = new Map<string, ParkedJob[]>();

  const emit = (reason: ProjectionWorkerExitReason): void => {
    try {
      options.audit?.(Object.freeze({ event: "projection.worker.exit", reason }));
    } catch {
      // A sink that throws must not turn a supervised death into a fault of the
      // request that happened to hit it.
    }
  };

  const stopWorker = (): void => {
    const dying = worker;
    worker = undefined;
    if (dying === undefined) return;
    try {
      dying.terminate();
    } catch {
      // Already gone.
    }
  };

  const clearTimer = (): void => {
    if (timer === undefined) return;
    clearTimerHandle(timer);
    timer = undefined;
  };

  const settleCurrent = (reply: ProjectionJobReply | undefined): void => {
    const job = inFlight;
    inFlight = undefined;
    clearTimer();
    const release = releaseJobDone;
    releaseJobDone = undefined;
    if (job !== undefined && job.kind === "span" && job.fingerprint !== undefined) {
      const waiters = inFlightSpans.get(job.fingerprint);
      inFlightSpans.delete(job.fingerprint);
      for (const waiter of waiters ?? []) {
        if (reply === undefined || waiter.read?.cancelled === true) {
          // The shared span died (so the bytes are now dead and must not be
          // posted again), or this waiter was abandoned while it waited.
          waiter.settle(undefined);
        } else {
          // The shared span completed.  The waiter proceeds with its own job:
          // its carried fold record may differ, so the reply is not shared.
          queue.unshift(waiter);
        }
      }
    }
    job?.settle(reply);
    release?.();
  };

  const recordDeath = (): void => {
    const at = now();
    deaths = deaths.filter((when) => at - when < deathWindowMs);
    deaths.push(at);
    if (deaths.length >= maxDeaths) {
      unavailableUntil = at + cooldownMs;
      deaths = [];
    }
  };

  /**
   * End the current worker and the job it is holding. Every reason — a timeout,
   * a heap death, an unhandled crash — goes through here, so the breaker counts
   * all three and no path leaves a job unsettled.
   */
  const noteDeath = (reason: ProjectionWorkerExitReason): void => {
    // Remember a span that died here, synchronously, before any queued
    // duplicate can be dispatched: the read loop's own record would run a
    // microtask too late and let the next duplicate kill the worker again.
    const dying = inFlight;
    if (dying !== undefined && dying.kind === "span" && dying.fingerprint !== undefined) {
      deadSpans.record(dying.fingerprint);
    }
    settleCurrent(undefined);
    stopWorker();
    emit(reason);
    recordDeath();
    dispatch();
  };

  /**
   * Abandon one read without touching the worker. Its queued jobs are removed
   * and settled `undefined` so the loop can leave; a job already in flight is
   * deliberately left alone — it is not a death, its worker stays up, and its
   * reply is discarded when the cancelled loop resumes.
   */
  const cancelRead = (read: ReadCancellation): void => {
    read.cancelled = true;
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const queued = queue[index]!;
      if (queued.read !== read) continue;
      queue.splice(index, 1);
      queued.settle(undefined);
    }
  };

  const onReply = (message: unknown): void => {
    if (typeof message !== "object" || message === null) return;
    const reply = message as { readonly id?: unknown; readonly kind?: unknown };
    const job = inFlight;
    if (job === undefined || reply.id !== job.id) return;
    // A project reply has no kind, as it never has; the chunked kinds must name
    // their own, so a mismatched answer cannot settle a job it did not do.
    if (job.kind !== "project" && reply.kind !== job.kind) return;
    settleCurrent(reply as ProjectionJobReply);
    dispatch();
  };

  const startWorker = (): ProjectionWorkerLike => {
    const keyBytes = options.keyBytes ?? opaquePlaceholderKeyBytes();
    // The copy happens here, before the worker exists, so a key that does not
    // fit fails as a start failure rather than as a worker minting tokens the
    // main thread will reject.
    const started = createWorker(entryUrl, ownKeyBytes(keyBytes), {
      ...(options.resourceLimits === undefined ? {} : { resourceLimits: options.resourceLimits }),
    });
    // Every listener below checks that its worker is still the current one. A
    // dead worker's `exit` arrives after `error` and its replacement may already
    // be running; without the check that late event would end a healthy job and
    // count one death twice.
    started.onMessage((message: unknown) => {
      if (worker !== started) return;
      onReply(message);
    });
    started.onError((error: unknown) => {
      if (worker !== started) return;
      noteDeath(isOutOfMemory(error) ? "heap" : "crash");
    });
    started.onExit(() => {
      if (worker !== started) return;
      // An exit nobody asked for: the worker ended without an error event and
      // without a job of ours to blame. It is still a death, and the next job
      // must not be posted to a corpse.
      noteDeath("crash");
    });
    return started;
  };

  function dispatch(): void {
    if (closed || inFlight !== undefined) return;
    for (;;) {
      const job = queue.shift();
      if (job === undefined) return;
      if (now() < unavailableUntil) {
        job.settle(undefined);
        continue;
      }
      if (job.kind === "span" && job.fingerprint !== undefined) {
        // The one choke point before a span job is posted.  The same bytes may
        // already be dead (a concurrent read recorded the death while this job
        // waited) or still in flight; both are decided here, so a burst of
        // identical reads costs one worker decode, not one per read.
        if (deadSpans.has(job.fingerprint)) {
          job.settle(undefined);
          continue;
        }
        const waiters = inFlightSpans.get(job.fingerprint);
        if (waiters !== undefined) {
          waiters.push(job);
          continue;
        }
        inFlightSpans.set(job.fingerprint, []);
      }
      // The clock starts here. A job that waited behind another one did not spend
      // its budget waiting, and a queue must not turn into a death that punishes
      // the worker the queued jobs are about to use.
      job.deadline = now() + (job.jobTimeoutMs ?? jobTimeoutMs);
      // In flight before the worker starts: a start failure settles this job
      // through noteDeath instead of leaving a promise nobody can resolve, which
      // would hold the body slot until the daemon restarted.
      inFlight = job;
      jobDone = new Promise<void>((resolve) => {
        releaseJobDone = resolve;
      });
      if (worker === undefined) {
        try {
          worker = startWorker();
        } catch {
          noteDeath("crash");
          return;
        }
      }
      const started = worker;
      timer = setTimer(
        () => {
          if (inFlight !== job) return;
          noteDeath("timeout");
        },
        Math.max(1, job.deadline - now()),
      );
      try {
        // The project job keeps its original shape: no discriminant, so a host
        // and a worker from different commits still agree.
        started.postMessage(
          job.kind === "project"
            ? { id: job.id, input: job.input }
            : { kind: job.kind, id: job.id, input: job.input },
        );
      } catch {
        noteDeath("crash");
      }
      return;
    }
  }

  const project = (
    input: ProjectStoredContentInput,
    options?: ProjectOptions,
  ): Promise<StoredContentProjection | undefined> => {
    if (closed) return Promise.resolve(undefined);
    if (now() < unavailableUntil) return Promise.resolve(undefined);
    const requested = options?.jobTimeoutMs;
    const perCallTimeout =
      typeof requested === "number" && Number.isFinite(requested) && requested > 0
        ? requested
        : undefined;
    return new Promise((resolve) => {
      queue.push({
        id: nextId++,
        kind: "project",
        input,
        deadline: 0,
        ...(perCallTimeout === undefined ? {} : { jobTimeoutMs: perCallTimeout }),
        settle: (reply) => resolve(projectionOf(reply)),
      });
      dispatch();
    });
  };

  /** One job of a chunked read. `undefined` means the worker gave no answer. */
  const runJob = <R extends ProjectionJobReply>(
    kind: "scan" | "span",
    input: ScanJobInput | SpanJobInput,
    read: ReadCancellation,
    fingerprint?: string,
  ): Promise<R | undefined> => {
    if (closed || read.cancelled || now() < unavailableUntil) return Promise.resolve(undefined);
    if (kind === "span" && fingerprint !== undefined) {
      // Known dead: refuse without a job.
      if (deadSpans.has(fingerprint)) return Promise.resolve(undefined);
      // Already being decoded: wait for that job instead of posting a second
      // identical one.  A death refuses every waiter; a completion lets each
      // post its own job (their carried fold records may differ).
      const waiters = inFlightSpans.get(fingerprint);
      if (waiters !== undefined) {
        return new Promise((resolve) => {
          waiters.push({
            id: nextId++,
            kind,
            input,
            read,
            deadline: 0,
            fingerprint,
            settle: (reply) => resolve(reply as R | undefined),
          });
        });
      }
    }
    return new Promise((resolve) => {
      queue.push({
        id: nextId++,
        kind,
        input,
        read,
        deadline: 0,
        ...(fingerprint === undefined ? {} : { fingerprint }),
        settle: (reply) => resolve(reply as R | undefined),
      });
      dispatch();
    });
  };

  const projectChunked = async (
    input: ProjectStoredContentInput,
    options: ChunkedProjectionOptions = {},
  ): Promise<ChunkedProjectionOutcome> => {
    const { spanTokens = 0, stepTokens, deadlineMs } = options;
    // The same caller-error rule the scan applies, but before a job is posted:
    // `Infinity` is the scan's "one step" sentinel, and a zero step is a
    // deliberate slicing request that could consume no token.
    if (
      stepTokens !== undefined &&
      stepTokens !== Number.POSITIVE_INFINITY &&
      (!Number.isSafeInteger(stepTokens) || stepTokens <= 0)
    )
      throw new RangeError("a step must consume a positive whole number of tokens");
    if (
      deadlineMs !== undefined &&
      deadlineMs !== Number.POSITIVE_INFINITY &&
      (!Number.isFinite(deadlineMs) || deadlineMs <= 0)
    )
      throw new RangeError(
        "a read deadline must be a positive, finite number of milliseconds, or Infinity",
      );
    // `Infinity` is the "unbounded" sentinel, as it is for `stepTokens`: it means
    // the same as omitting the option, and no timer is created at all.
    const boundedDeadlineMs =
      deadlineMs === undefined || deadlineMs === Number.POSITIVE_INFINITY ? undefined : deadlineMs;

    // Mirror `project`: a closed host, or an open breaker, answers without a
    // job. `project` resolves `undefined`; a chunked read has no answer to
    // resolve to, so it rejects the same categorical error.
    if (closed || now() < unavailableUntil) throw new ProjectionWorkerUnavailableError();

    const read: ReadCancellation = { cancelled: false };
    const deadlineAt = boundedDeadlineMs === undefined ? undefined : now() + boundedDeadlineMs;
    const pastDeadline = (): boolean => deadlineAt !== undefined && now() >= deadlineAt;

    let deadlineTimer: ReturnType<typeof setTimer> | undefined;
    let rejectDeadline: ((reason: unknown) => void) | undefined;

    // Node clamps a `setTimeout` delay above 2^31−1 ms to 1 ms, so a long
    // deadline is armed in clamped slices and re-checked: only a clock that has
    // actually reached `deadlineAt` expires the read.
    const armDeadline = (): void => {
      if (read.cancelled) return;
      const remaining = deadlineAt! - now();
      if (remaining > 0) {
        deadlineTimer = setDeadlineTimer(
          armDeadline,
          Math.max(1, Math.min(remaining, MAX_TIMER_DELAY_MS)),
        );
        return;
      }
      // No audit event: a read deadline is not a worker exit, and the closed
      // `timeout|heap|crash` vocabulary describes only those.
      cancelRead(read);
      rejectDeadline?.(new ProjectionWorkerUnavailableError());
    };

    const deadlinePromise =
      deadlineAt === undefined
        ? undefined
        : new Promise<never>((_resolve, reject) => {
            rejectDeadline = reject;
            deadlineTimer = setDeadlineTimer(
              armDeadline,
              Math.max(1, Math.min(deadlineAt - now(), MAX_TIMER_DELAY_MS)),
            );
          });

    const loop = async (): Promise<ChunkedProjectionOutcome> => {
      // Checked between jobs: a deadline already passed at a boundary posts no
      // further job, even if its timer has not fired yet.
      if (read.cancelled || pastDeadline()) {
        cancelRead(read);
        throw new ProjectionWorkerUnavailableError();
      }
      const scanReply = await runJob<ScanJobReply | JobRefusalReply>(
        "scan",
        {
          envelope: input.envelope,
          binding: input.binding,
          spanTokens,
          ...(stepTokens === undefined ? {} : { stepTokens }),
        },
        read,
      );
      // A cancelled read's late reply is discarded: it neither answers nor posts
      // the next job.
      if (read.cancelled) throw new ProjectionWorkerUnavailableError();
      if (scanReply === undefined) throw new ProjectionWorkerUnavailableError();
      if (scanReply.ok !== true) {
        if (scanReply.reason !== undefined) return { ok: false, reason: scanReply.reason };
        // A refusal without a closed reason is outside the job's contract; it is
        // not an answer a read may turn into a verdict.
        throw new ProjectionWorkerUnavailableError();
      }

      const scan: NativeSpanScanResult = scanReply.scan;
      const body = storedBody(input.envelope);
      // A single giant container span folds a whole container into memory at
      // once.  The worker heap and the 8 s span budget are not sized for it at
      // this read bound (measured: containers over 256 KiB time out or die by
      // heap, tables over 2 MiB die by heap), and either death counts against
      // the breaker for every read, so refuse before posting any span job.
      // Container descent (S3) is what lifts this.
      const refusedSpan = scan.spans.find((span) => {
        const spanBytes = span.end - span.start;
        if (spanBytes > CHUNKED_SINGLE_TABLE_SPAN_BYTES) {
          // Stored text cannot contain a literal `<table` (it is escaped), so
          // the substring is a real table tag.
          if (indexOfTagIgnoreCase(body, "<table", span.start, span.end) !== -1) return true;
        }
        const head = body
          .slice(span.start, span.start + 128)
          .trimStart()
          .toLowerCase();
        const tagEnd = head.indexOf(">");
        const tag = tagEnd === -1 ? head : head.slice(0, tagEnd + 1);
        if (tag.startsWith("<ul") || tag.startsWith("<ol")) {
          // Allocation is per item, not per byte: a list of hundreds of
          // thousands of items dies even when its bytes are under the row
          // threshold. Refuse pre-posting above the measured completing count.
          return countListItems(body, span.start, span.end) > CHUNKED_MAX_LIST_ITEMS;
        }
        if (tag.startsWith("<div")) return spanBytes > CHUNKED_SINGLE_DIV_SPAN_BYTES;
        return false;
      });
      if (refusedSpan !== undefined) throw new ProjectionWorkerUnavailableError();
      const open =
        scan.container === undefined
          ? ""
          : body.slice(scan.container.start, scan.container.openEnd);
      // The scan's fault seeds the carried record, exactly as the by-span driver's
      // initial record does; each span then restates the container's fault, which
      // can only tie.
      let record: NativeFoldRecord = { ...createNativeFoldRecord(), deferred: scan.deferred };
      const pieces: ChunkedSpanMarkdown[] = [];
      const deferredBySpan = new Map<number, NativeFailureReason | undefined>();

      for (let index = 0; index < scan.spans.length; index += 1) {
        if (read.cancelled || pastDeadline()) {
          cancelRead(read);
          throw new ProjectionWorkerUnavailableError();
        }
        const span = scan.spans[index]!;
        const bytes = body.slice(span.start, span.end);
        const localBody = open + bytes;
        // The one-span scan is rebased onto the buffer; `tokens` and `count` are
        // the scan's, so the range parse starts at the same token as the whole one.
        const container =
          scan.container === undefined ? undefined : { start: 0, openEnd: open.length };
        const localScan: NativeSpanScanResult = {
          container,
          spans: [{ ...span, start: open.length, end: open.length + bytes.length }],
          deferred: undefined,
        };
        // `postMessage` clones the record (and the body slice); the worker gets
        // its own copy and this read never sees a mutation.
        //
        // A span whose bytes already killed the worker is refused here, before
        // the job: the first attempt behaved exactly as base would at this
        // load, and a repeat must not cost another death or a breaker count.
        const fingerprint = fingerprintSpanBytes(localBody);
        if (deadSpans.has(fingerprint)) throw new ProjectionWorkerUnavailableError();
        const reply = await runJob<SpanJobReply | JobRefusalReply>(
          "span",
          {
            body: localBody,
            binding: input.binding,
            container,
            span: localScan.spans[0]!,
            fold: record,
          },
          read,
          fingerprint,
        );
        if (read.cancelled) throw new ProjectionWorkerUnavailableError();
        if (reply === undefined) throw new ProjectionWorkerUnavailableError();
        if (reply.ok !== true) {
          if (reply.reason !== undefined) return { ok: false, reason: reply.reason };
          throw new ProjectionWorkerUnavailableError();
        }
        deferredBySpan.set(index, reply.deferred);
        pieces.push({
          markdown: reply.markdown,
          ...(reply.serializationReason === undefined
            ? {}
            : { serializationReason: reply.serializationReason }),
          ...(reply.serializationStage === undefined
            ? {}
            : { serializationStage: reply.serializationStage }),
        });
        record = reply.record;
      }

      // A deadline that passed while the last job ran is still an expiry.
      if (read.cancelled || pastDeadline()) {
        cancelRead(read);
        throw new ProjectionWorkerUnavailableError();
      }
      // Body order, not arrival: the scan's copy first, then spans by index.
      const merged = mergeNativeSpanFaults(scan.deferred, deferredBySpan);
      // The by-span driver settles the record's fault from that merge, not from
      // the last span's own accumulation. On an accepted read it is undefined; on
      // a refused one the read returns the reason instead of the record.
      const settled: NativeFoldRecord = { ...record, deferred: merged };
      if (merged !== undefined) return { ok: false, reason: merged };
      return { ok: true, pieces: Object.freeze(pieces), record: settled };
    };

    try {
      // The timer rejects the read while it waits; the loop's own boundary
      // checks stop it before posting again once the read is cancelled.
      return deadlinePromise === undefined
        ? await loop()
        : await Promise.race([loop(), deadlinePromise]);
    } finally {
      if (deadlineTimer !== undefined) clearDeadlineTimer(deadlineTimer);
    }
  };

  const shutdown = async (): Promise<void> => {
    closed = true;
    for (const job of queue.splice(0)) job.settle(undefined);
    const pending = jobDone;
    if (pending !== undefined) await pending;
    stopWorker();
  };

  return Object.freeze({ project, projectChunked, shutdown });
}
