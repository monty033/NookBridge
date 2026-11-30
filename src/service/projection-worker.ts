/**
 * The main-thread side of the projection worker: one long-lived worker, one job
 * at a time, and the supervision that keeps a bad job from taking the daemon
 * with it.
 *
 * Concurrency is one because the thing being projected holds the same single
 * resource every large read holds — the body slot — so a pool could never run
 * more than one job. The worker is created on first use and lives until
 * shutdown, unless it dies.
 *
 * Nothing here reads the note, the request or the settings: a job is the
 * projection input and a deadline. Policy stays with the caller, which is also
 * why nothing here can move work in front of a lock check.
 */

import { Buffer } from "node:buffer";
import { clearTimeout as clearTimerHandle, setImmediate, setTimeout as setTimer } from "node:timers";
import { URL } from "node:url";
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

export interface ProjectionWorkerHostOptions {
  /**
   * The derived 32-byte placeholder key. Defaults to the key the main thread
   * already configured, so the caller never handles the database key.
   */
  readonly keyBytes?: Uint8Array;
  /** Overrides the entry point. Defaults to the built sibling of this module. */
  readonly entryUrl?: URL;
  /** Injected by tests; the default starts a real `worker_threads` Worker. */
  readonly createWorker?: (entryUrl: URL, keyBytes: Uint8Array) => ProjectionWorkerLike;
  readonly audit?: (event: ProjectionWorkerAuditEvent) => void;
  readonly now?: () => number;
  /** Deaths inside the window that open the breaker. */
  readonly maxDeaths?: number;
  readonly deathWindowMs?: number;
  /** How long the worker path stays unavailable once the breaker opens. */
  readonly cooldownMs?: number;
}

export interface ProjectionWorkerHost {
  /**
   * Project one row. Resolves to `undefined` when the worker could not answer —
   * timed out, died, or the breaker is open — which the caller reports as
   * `unavailable`. It never rejects: a worker problem is not a request fault.
   */
  project(
    input: ProjectStoredContentInput,
    timeoutMs: number,
  ): Promise<StoredContentProjection | undefined>;
  /** Drain the in-flight job, then stop the worker. */
  shutdown(): Promise<void>;
}

const DEFAULT_ENTRY_URL = new URL("./projection-worker-entry.js", import.meta.url);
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

function startRealWorker(entryUrl: URL, keyBytes: Uint8Array): ProjectionWorkerLike {
  const worker = new Worker(entryUrl, {
    workerData: Object.freeze({ placeholderKeyBytes: Buffer.from(keyBytes) }),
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
  readonly deadline: number;
  settle(projection: StoredContentProjection | undefined): void;
}

export function createProjectionWorkerHost(
  options: ProjectionWorkerHostOptions = {},
): ProjectionWorkerHost {
  const createWorker = options.createWorker ?? startRealWorker;
  const now = options.now ?? (() => Date.now());
  const entryUrl = options.entryUrl ?? DEFAULT_ENTRY_URL;
  const maxDeaths = options.maxDeaths ?? DEFAULT_MAX_DEATHS;
  const deathWindowMs = options.deathWindowMs ?? DEFAULT_DEATH_WINDOW_MS;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;

  let worker: ProjectionWorkerLike | undefined;
  let nextId = 1;
  let inFlight: ParkedJob | undefined;
  let timer: ReturnType<typeof setTimer> | undefined;
  /** Set when this side killed the worker, so its exit is not called a crash. */
  let killedForTimeout = false;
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
    job?.settle(projection);
  };

  const noteDeath = (reason: ProjectionWorkerExitReason): void => {
    // Settle before stopping: terminating a worker raises its exit, and an exit
    // that still sees a job in flight would count the same death twice.
    settleCurrent(undefined);
    stopWorker();
    emit(reason);
    const at = now();
    deaths = deaths.filter((when) => at - when < deathWindowMs);
    deaths.push(at);
    if (deaths.length >= maxDeaths) {
      unavailableUntil = at + cooldownMs;
      deaths = [];
    }
    dispatch();
  };

  const onReply = (message: unknown): void => {
    const reply = message as ProjectionWorkerReply;
    const job = inFlight;
    if (job === undefined || reply.id !== job.id) return;
    settleCurrent(reply.ok ? reply.projection : undefined);
    dispatch();
  };

  const startWorker = (): ProjectionWorkerLike => {
    const started = createWorker(entryUrl, options.keyBytes ?? opaquePlaceholderKeyBytes());
    started.onMessage(onReply);
    started.onError((error: unknown) => {
      noteDeath(isOutOfMemory(error) ? "heap" : "crash");
    });
    started.onExit(() => {
      if (killedForTimeout) {
        killedForTimeout = false;
        return;
      }
      if (inFlight !== undefined) noteDeath("crash");
    });
    return started;
  };

  function dispatch(): void {
    if (closed || inFlight !== undefined) return;
    const job = queue.shift();
    if (job === undefined) return;
    if (now() >= job.deadline) {
      // Waited too long behind another job; its request deadline has passed.
      job.settle(undefined);
      dispatch();
      return;
    }
    if (now() < unavailableUntil) {
      job.settle(undefined);
      dispatch();
      return;
    }
    if (worker === undefined) {
      try {
        worker = startWorker();
      } catch {
        noteDeath("crash");
        return;
      }
    }
    const started = worker;
    inFlight = job;
    timer = setTimer(() => {
      if (inFlight !== job) return;
      killedForTimeout = true;
      stopWorker();
      settleCurrent(undefined);
      emit("timeout");
      dispatch();
    }, Math.max(1, job.deadline - now()));
    try {
      started.postMessage({ id: job.id, input: job.input });
    } catch {
      noteDeath("crash");
    }
  }

  const project = (
    input: ProjectStoredContentInput,
    timeoutMs: number,
  ): Promise<StoredContentProjection | undefined> => {
    if (closed) return Promise.resolve(undefined);
    if (now() < unavailableUntil) return Promise.resolve(undefined);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      queue.push({ id: nextId++, input, deadline: now() + timeoutMs, settle: resolve });
      dispatch();
    });
  };

  const shutdown = async (): Promise<void> => {
    closed = true;
    for (const job of queue.splice(0)) job.settle(undefined);
    while (inFlight !== undefined) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    stopWorker();
  };

  return Object.freeze({ project, shutdown });
}
