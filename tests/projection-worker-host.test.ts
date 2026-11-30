import { setImmediate, setTimeout as setTimer } from "node:timers";
import { URL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  assertProjectionWorkerEntry,
  createProjectionWorkerHost,
  projectionWorkerEntryUrl,
  type ProjectionWorkerAuditEvent,
  type ProjectionWorkerLike,
} from "../src/service/projection-worker.js";
import type {
  ProjectStoredContentInput,
  StoredContentProjection,
} from "../src/service/stored-content-projection.js";

const INPUT: ProjectStoredContentInput = {
  envelope: { type: "tiptap", data: "<p>x</p>" },
  binding: { noteId: "note-1", revision: "rev_1" },
};

const ANSWER: StoredContentProjection = {
  outcome: "strict",
  markdown: "x\n",
  preservedBlocks: 0,
  preservedTaskLists: 0,
  carriesBody: false,
};

/**
 * A worker the test drives by hand. It does not exit when terminated: a real
 * worker's `exit` arrives as its own later event, and a fake that exits inside
 * `terminate()` hides the race this host has to survive.
 */
class FakeWorker implements ProjectionWorkerLike {
  readonly sent: { id: number; input: unknown }[] = [];
  terminations = 0;
  private message: ((message: unknown) => void) | undefined;
  private failure: ((error: unknown) => void) | undefined;
  private ended: ((code: number) => void) | undefined;

  private broken = false;

  breakPostMessage(): void {
    this.broken = true;
  }

  postMessage(message: unknown): void {
    if (this.broken) throw new Error("channel closed");
    this.sent.push(message as { id: number; input: unknown });
  }

  /** Delivers a raw message, for the cases a real worker should never send. */
  onMessageForTest(message: unknown): void {
    this.message?.(message);
  }

  onMessage(listener: (message: unknown) => void): void {
    this.message = listener;
  }

  onError(listener: (error: unknown) => void): void {
    this.failure = listener;
  }

  onExit(listener: (code: number) => void): void {
    this.ended = listener;
  }

  terminate(): void {
    this.terminations += 1;
  }

  reply(projection: StoredContentProjection): void {
    this.message?.({ id: this.lastId, ok: true, projection });
  }

  refuse(): void {
    this.message?.({ id: this.lastId, ok: false });
  }

  die(error: unknown): void {
    this.failure?.(error);
  }

  exit(code = 0): void {
    this.ended?.(code);
  }

  private get lastId(): number {
    return this.sent.at(-1)?.id ?? -1;
  }
}

function harness(
  options: {
    readonly now?: () => number;
    readonly jobTimeoutMs?: number;
    readonly maxDeaths?: number;
    readonly deathWindowMs?: number;
    readonly cooldownMs?: number;
    readonly audit?: (event: ProjectionWorkerAuditEvent) => void;
    readonly keyBytes?: Uint8Array;
  } = {},
) {
  const built: FakeWorker[] = [];
  const audits: ProjectionWorkerAuditEvent[] = [];
  const host = createProjectionWorkerHost({
    keyBytes: options.keyBytes ?? new Uint8Array(32),
    createWorker: () => {
      const worker = new FakeWorker();
      built.push(worker);
      return worker;
    },
    audit: (event) => {
      audits.push(event);
      options.audit?.(event);
    },
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.jobTimeoutMs === undefined ? {} : { jobTimeoutMs: options.jobTimeoutMs }),
    ...(options.maxDeaths === undefined ? {} : { maxDeaths: options.maxDeaths }),
    ...(options.deathWindowMs === undefined ? {} : { deathWindowMs: options.deathWindowMs }),
    ...(options.cooldownMs === undefined ? {} : { cooldownMs: options.cooldownMs }),
  });
  return { host, built, audits };
}

describe("the projection worker host", () => {
  it("returns the worker's answer for a job", async () => {
    const { host, built } = harness();
    const settling = host.project(INPUT);
    built[0]?.reply(ANSWER);
    await expect(settling).resolves.toEqual(ANSWER);
    expect(built[0]?.sent).toHaveLength(1);
    expect(built[0]?.sent[0]?.input).toEqual(INPUT);
  });

  it("answers undefined and starts a fresh worker after a timeout", async () => {
    const { host, audits, built } = harness({ jobTimeoutMs: 10 });
    await expect(host.project(INPUT)).resolves.toBeUndefined();
    expect(built[0]?.terminations).toBe(1);
    expect(audits).toEqual([{ event: "projection.worker.exit", reason: "timeout" }]);

    const next = host.project(INPUT);
    expect(built).toHaveLength(2);
    built[1]?.reply(ANSWER);
    await expect(next).resolves.toEqual(ANSWER);
  });

  it("calls an out-of-memory death a heap death", async () => {
    const { host, audits, built } = harness();
    const settling = host.project(INPUT);
    built[0]?.die(Object.assign(new Error("boom"), { code: "ERR_WORKER_OUT_OF_MEMORY" }));
    await expect(settling).resolves.toBeUndefined();
    expect(audits).toEqual([{ event: "projection.worker.exit", reason: "heap" }]);
  });

  it("calls any other death a crash", async () => {
    const { host, audits, built } = harness();
    const settling = host.project(INPUT);
    built[0]?.die(new Error("boom"));
    await expect(settling).resolves.toBeUndefined();
    expect(audits).toEqual([{ event: "projection.worker.exit", reason: "crash" }]);
  });

  it("ignores the late exit of a worker it already buried", async () => {
    // The regression: a dead worker's exit arrives after its replacement already
    // holds the next job. Counting it would end a healthy job and turn one death
    // into two.
    const { host, audits, built } = harness();
    const first = host.project(INPUT);
    const second = host.project(INPUT);
    const dying = built[0];
    dying?.die(new Error("boom"));
    await expect(first).resolves.toBeUndefined();
    expect(built).toHaveLength(2);
    const replacement = built[1];

    dying?.exit(1);
    expect(audits.map((event) => event.reason)).toEqual(["crash"]);
    replacement?.reply(ANSWER);
    await expect(second).resolves.toEqual(ANSWER);
  });

  it("settles the job when the worker cannot even be started", async () => {
    // A refused thread must not hold the body slot until a restart.
    let refused = 0;
    const audits: ProjectionWorkerAuditEvent[] = [];
    const host = createProjectionWorkerHost({
      keyBytes: new Uint8Array(32),
      createWorker: () => {
        refused += 1;
        throw Object.assign(new Error("init failed"), { code: "ERR_WORKER_INIT_FAILED" });
      },
      audit: (event) => audits.push(event),
    });
    const answer = await Promise.race([
      host.project(INPUT),
      new Promise((resolve) => setTimer(() => resolve("still pending"), 100)),
    ]);
    expect(answer).toBeUndefined();
    expect(refused).toBe(1);
    expect(audits.map((event) => event.reason)).toEqual(["crash"]);
  });

  it("counts a bare exit while a job is in flight as a crash", async () => {
    const { host, built, audits } = harness();
    const settling = host.project(INPUT);
    built[0]?.exit(0);
    await expect(settling).resolves.toBeUndefined();
    expect(audits.map((event) => event.reason)).toEqual(["crash"]);
    expect(built[0]?.terminations).toBe(1);
  });

  it("settles every queued job when the worker cannot be started", async () => {
    // The queue must drain even when starting never succeeds, or every read
    // queued behind it holds its slot until the daemon restarts.
    const audits: ProjectionWorkerAuditEvent[] = [];
    let refused = 0;
    const host = createProjectionWorkerHost({
      keyBytes: new Uint8Array(32),
      createWorker: () => {
        refused += 1;
        throw Object.assign(new Error("init failed"), { code: "ERR_WORKER_INIT_FAILED" });
      },
      audit: (event) => audits.push(event),
    });
    const answers = await Promise.all([
      host.project(INPUT),
      host.project(INPUT),
      host.project(INPUT),
      host.project(INPUT),
      host.project(INPUT),
    ]);
    expect(answers).toEqual([undefined, undefined, undefined, undefined, undefined]);
    // Three attempts open the breaker; the rest are answered without starting.
    expect(refused).toBe(3);
    expect(audits.map((event) => event.reason)).toEqual(["crash", "crash", "crash"]);
  });

  it("stops posting to a worker that exited while idle", async () => {
    const { host, built, audits } = harness();
    const first = host.project(INPUT);
    built[0]?.reply(ANSWER);
    await first;

    built[0]?.exit(0);
    expect(audits.map((event) => event.reason)).toEqual(["crash"]);
    const second = host.project(INPUT);
    expect(built).toHaveLength(2);
    built[1]?.reply(ANSWER);
    await expect(second).resolves.toEqual(ANSWER);
  });

  it("treats an unusable answer as unavailable without killing the worker", async () => {
    const { host, audits, built } = harness();
    const settling = host.project(INPUT);
    built[0]?.refuse();
    await expect(settling).resolves.toBeUndefined();
    expect(audits).toEqual([]);
    expect(built[0]?.terminations).toBe(0);
  });

  it("opens a breaker after repeated deaths and closes it after the cooldown", async () => {
    let clock = 0;
    const { host, audits, built } = harness({
      now: () => clock,
      maxDeaths: 2,
      deathWindowMs: 1_000,
      cooldownMs: 500,
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const settling = host.project(INPUT);
      built[attempt]?.die(new Error("boom"));
      await expect(settling).resolves.toBeUndefined();
    }
    expect(audits).toHaveLength(2);

    await expect(host.project(INPUT)).resolves.toBeUndefined();
    expect(built).toHaveLength(2);

    clock = 600;
    const recovered = host.project(INPUT);
    built[2]?.reply(ANSWER);
    await expect(recovered).resolves.toEqual(ANSWER);
    expect(built).toHaveLength(3);
  });

  it("forgets deaths that fall outside the window", async () => {
    // Two deaths far apart are not a crash loop; the breaker has to age out.
    let clock = 0;
    const { host, built, audits } = harness({
      now: () => clock,
      maxDeaths: 2,
      deathWindowMs: 1_000,
      cooldownMs: 500,
    });
    const first = host.project(INPUT);
    built[0]?.die(new Error("boom"));
    await first;

    clock = 5_000;
    const second = host.project(INPUT);
    built[1]?.die(new Error("boom"));
    await second;

    expect(audits).toHaveLength(2);
    const third = host.project(INPUT);
    expect(built).toHaveLength(3);
    built[2]?.reply(ANSWER);
    await expect(third).resolves.toEqual(ANSWER);
  });

  it("gives a queued job its whole budget when it is finally dispatched", async () => {
    // Waiting behind another job must not be charged to the job's deadline: a
    // busy queue would otherwise kill a healthy worker and count a death.
    let clock = 0;
    const { host, built, audits } = harness({ now: () => clock, jobTimeoutMs: 1_000 });
    const first = host.project(INPUT);
    const second = host.project(INPUT);
    clock = 60_000;
    built[0]?.reply(ANSWER);
    await expect(first).resolves.toEqual(ANSWER);
    // The second job is dispatched with a deadline of its own, not the one it
    // would have had at queue time.
    expect(built[0]?.sent).toHaveLength(2);

    // Real time now passes. Under the old formula the second job's deadline was
    // already 59 s in the past, so its timer was clamped to 1 ms and would fire
    // as a timeout death inside this wait.
    await new Promise((resolve) => setTimer(resolve, 40));
    expect(audits).toEqual([]);
    expect(built[0]?.terminations).toBe(0);

    built[0]?.reply(ANSWER);
    await expect(second).resolves.toEqual(ANSWER);
  });

  it("ignores a reply that arrives after its job was killed", async () => {
    // A killed worker's answer can still be in the pipe. Delivering it must not
    // answer the job that replaced it.
    const { host, built, audits } = harness({ jobTimeoutMs: 10 });
    const first = host.project(INPUT);
    await expect(first).resolves.toBeUndefined();
    const stale = built[0];
    const staleId = stale?.sent[0]?.id ?? -1;

    const second = host.project(INPUT);
    expect(built).toHaveLength(2);
    const replacement = built[1];
    // A different answer from the dead worker, so answering with it would show.
    stale?.reply({ ...ANSWER, markdown: "stale\n" });
    expect(audits.map((event) => event.reason)).toEqual(["timeout"]);

    replacement?.reply(ANSWER);
    await expect(second).resolves.toEqual(ANSWER);
    expect(staleId).toBeGreaterThan(0);
  });

  it("ignores a reply that is not an object", async () => {
    const { host, built } = harness();
    const settling = host.project(INPUT);
    built[0]?.onMessageForTest("not a reply");
    built[0]?.onMessageForTest(null);
    built[0]?.reply(ANSWER);
    await expect(settling).resolves.toEqual(ANSWER);
  });

  it("ignores a late error from a worker it already buried", async () => {
    const { host, built, audits } = harness();
    const first = host.project(INPUT);
    const dying = built[0];
    dying?.die(new Error("boom"));
    await expect(first).resolves.toBeUndefined();
    const second = host.project(INPUT);
    dying?.die(new Error("second bloom"));
    expect(audits.map((event) => event.reason)).toEqual(["crash"]);
    built[1]?.reply(ANSWER);
    await expect(second).resolves.toEqual(ANSWER);
  });

  it("resolves the entry beside itself and proves it exists", () => {
    // Run from source the entry is a .ts file; built, it is a .js file. A host
    // that looked for the wrong one would fall back inline for every large read.
    expect(projectionWorkerEntryUrl("file:///x/dist/service/projection-worker.js").pathname).toBe(
      "/x/dist/service/projection-worker-entry.js",
    );
    expect(projectionWorkerEntryUrl("file:///x/src/service/projection-worker.ts").pathname).toBe(
      "/x/src/service/projection-worker-entry.ts",
    );
    // The real one is in this tree, so this does not throw.
    expect(() => assertProjectionWorkerEntry()).not.toThrow();
  });

  it("refuses to start when the entry is not in the build", () => {
    expect(() =>
      assertProjectionWorkerEntry(new URL("file:///x/missing-entry.js"), () => false),
    ).toThrow("projection worker entry is missing from the build output");
  });

  it("hands the V8 limits it was given to the worker it starts", () => {
    // The measured caps must reach the thread, or a heap death happens at V8's
    // default and #337's memory envelope is a comment.
    const limits = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 };
    let seen: unknown;
    const host = createProjectionWorkerHost({
      keyBytes: new Uint8Array(32),
      resourceLimits: limits,
      createWorker: (_entry, keyBytes, options) => {
        seen = { keyBytes: keyBytes.length, options };
        return new FakeWorker();
      },
    });
    void host.project(INPUT);
    expect(seen).toEqual({ keyBytes: 32, options: { resourceLimits: limits } });
  });

  it("settles the job when posting to the worker throws", async () => {
    // The worker dies between creation and the post; the read must not hang.
    const audits: ProjectionWorkerAuditEvent[] = [];
    const host = createProjectionWorkerHost({
      keyBytes: new Uint8Array(32),
      createWorker: () => {
        const worker = new FakeWorker();
        worker.breakPostMessage();
        return worker;
      },
      audit: (event) => audits.push(event),
    });
    await expect(host.project(INPUT)).resolves.toBeUndefined();
    expect(audits.map((event) => event.reason)).toEqual(["crash"]);
  });

  it("settles queued jobs and waits for the running one on shutdown", async () => {
    const { host, built } = harness();
    const running = host.project(INPUT);
    const queued = host.project(INPUT);

    let closed = false;
    const closing = host.shutdown().then(() => {
      closed = true;
    });
    await expect(queued).resolves.toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);

    built[0]?.reply(ANSWER);
    await expect(running).resolves.toEqual(ANSWER);
    await closing;
    expect(closed).toBe(true);
    expect(built[0]?.terminations).toBe(1);
  });

  it("answers nothing after shutdown", async () => {
    const { host } = harness();
    await host.shutdown();
    await expect(host.project(INPUT)).resolves.toBeUndefined();
  });

  it("hands the worker a key that owns exactly its own bytes", async () => {
    // Node pools small Buffers, and structured cloning copies the whole
    // underlying ArrayBuffer. A 32-byte view over a 64 KiB block would ship
    // whatever else shares that block to the worker.
    const handed: Uint8Array[] = [];
    const host = createProjectionWorkerHost({
      keyBytes: new Uint8Array(64 * 1024).subarray(120, 152),
      createWorker: (_entry, keyBytes) => {
        handed.push(keyBytes);
        return new FakeWorker();
      },
    });
    host.project(INPUT);
    const key = handed[0];
    expect(key?.byteLength).toBe(32);
    expect(key?.buffer.byteLength).toBe(32);
    expect((key as { byteOffset?: number } | undefined)?.byteOffset).toBe(0);
  });

  it("refuses a key that is not 32 bytes instead of minting one", async () => {
    const audits: ProjectionWorkerAuditEvent[] = [];
    let started = 0;
    const host = createProjectionWorkerHost({
      keyBytes: new Uint8Array(31),
      createWorker: () => {
        started += 1;
        return new FakeWorker();
      },
      audit: (event) => audits.push(event),
    });
    const answer = await Promise.race([
      host.project(INPUT),
      new Promise((resolve) => setTimer(() => resolve("still pending"), 100)),
    ]);
    expect(answer).toBeUndefined();
    expect(started).toBe(0);
    expect(audits.map((event) => event.reason)).toEqual(["crash"]);
  });

  it("opens the breaker when timing out repeatedly", async () => {
    const { host, built, audits } = harness({ jobTimeoutMs: 5, maxDeaths: 2 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(host.project(INPUT)).resolves.toBeUndefined();
    }
    expect(audits.map((event) => event.reason)).toEqual(["timeout", "timeout"]);

    const refused = host.project(INPUT);
    await expect(refused).resolves.toBeUndefined();
    expect(built).toHaveLength(2);
  });

  it("survives an audit sink that throws", async () => {
    const { host, built } = harness({
      audit: () => {
        throw new Error("sink is broken");
      },
    });
    const settling = host.project(INPUT);
    built[0]?.die(new Error("boom"));
    await expect(settling).resolves.toBeUndefined();
  });
});
