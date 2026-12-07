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

import { opaquePlaceholderKeyBytes } from "../core/note-document-native.js";
import type {
  ProjectStoredContentInput,
  StoredContentProjection,
} from "./stored-content-projection.js";
import type { ProjectionWorkerReply } from "./projection-worker-entry.js";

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

export interface ProjectionWorkerHost {
  /**
   * Project one row. Resolves to `undefined` when the worker could not answer —
   * timed out, died, or the breaker is open. The caller decides what that means:
   * a read that offered a body answers `unavailable`, and a read that made no
   * offer projects inline instead. It never rejects, and it always settles: a
   * worker problem is not a request fault.
   */
  project(input: ProjectStoredContentInput): Promise<StoredContentProjection | undefined>;
  /** Drain the in-flight job, then stop the worker. */
  shutdown(): Promise<void>;
}

const DEFAULT_ENTRY_URL = projectionWorkerEntryUrl();
const DEFAULT_JOB_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_DEATHS = 3;
const DEFAULT_DEATH_WINDOW_MS = 60_000;
const DEFAULT_COOLDOWN_MS = 30_000;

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

interface ParkedJob {
  readonly id: number;
  readonly input: ProjectStoredContentInput;
  /** Set when the job is dispatched: waiting in the queue must not spend it. */
  deadline: number;
  settle(projection: StoredContentProjection | undefined): void;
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

  const settleCurrent = (projection: StoredContentProjection | undefined): void => {
    const job = inFlight;
    inFlight = undefined;
    clearTimer();
    const release = releaseJobDone;
    releaseJobDone = undefined;
    job?.settle(projection);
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
    settleCurrent(undefined);
    stopWorker();
    emit(reason);
    recordDeath();
    dispatch();
  };

  const onReply = (message: unknown): void => {
    if (typeof message !== "object" || message === null) return;
    const reply = message as Partial<ProjectionWorkerReply>;
    const job = inFlight;
    if (job === undefined || reply.id !== job.id) return;
    settleCurrent(reply.ok === true ? reply.projection : undefined);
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
    const job = queue.shift();
    if (job === undefined) return;
    if (now() < unavailableUntil) {
      job.settle(undefined);
      dispatch();
      return;
    }
    // The clock starts here. A job that waited behind another one did not spend
    // its budget waiting, and a queue must not turn into a death that punishes
    // the worker the queued jobs are about to use.
    job.deadline = now() + jobTimeoutMs;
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
      started.postMessage({ id: job.id, input: job.input });
    } catch {
      noteDeath("crash");
    }
  }

  const project = (
    input: ProjectStoredContentInput,
  ): Promise<StoredContentProjection | undefined> => {
    if (closed) return Promise.resolve(undefined);
    if (now() < unavailableUntil) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      queue.push({ id: nextId++, input, deadline: 0, settle: resolve });
      dispatch();
    });
  };

  const shutdown = async (): Promise<void> => {
    closed = true;
    for (const job of queue.splice(0)) job.settle(undefined);
    const pending = jobDone;
    if (pending !== undefined) await pending;
    stopWorker();
  };

  return Object.freeze({ project, shutdown });
}
