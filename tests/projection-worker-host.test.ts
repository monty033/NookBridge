import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import {
  configureOpaquePlaceholderKeyBytes,
  opaquePlaceholderKeyBytes,
} from "../src/core/note-document-native.js";
import type { StoredContentProjection } from "../src/service/stored-content-projection.js";
import type {
  ProjectionWorkerAuditEvent,
  ProjectionWorkerLike,
} from "../src/service/projection-worker.js";
import { createProjectionWorkerHost } from "../src/service/projection-worker.js";

const BINDING = { noteId: "note-1", revision: "rev_1" } as const;
const INPUT = { envelope: { type: "tiptap", data: "<p>x</p>" }, binding: BINDING } as const;
const ANSWER: StoredContentProjection = {
  outcome: "strict",
  markdown: "x\n",
  preservedBlocks: 0,
  preservedTaskLists: 0,
  carriesBody: false,
};

/** A worker whose replies the test drives by hand. */
function fakeWorker() {
  const sent: { id: number; input: unknown }[] = [];
  let onMessage: ((message: unknown) => void) | undefined;
  let onError: ((error: unknown) => void) | undefined;
  let onExit: ((code: number) => void) | undefined;
  let terminated = 0;
  const worker: ProjectionWorkerLike = {
    postMessage: (message) => sent.push(message as { id: number; input: unknown }),
    onMessage: (listener) => {
      onMessage = listener;
    },
    onError: (listener) => {
      onError = listener;
    },
    onExit: (listener) => {
      onExit = listener;
    },
    terminate: () => {
      terminated += 1;
      // The real worker exits when terminated; model that so the host's own
      // exit bookkeeping is exercised rather than skipped.
      onExit?.(1);
    },
  };
  return {
    worker,
    sent,
    reply: (projection: StoredContentProjection) =>
      onMessage?.({ id: sent[sent.length - 1]?.id ?? -1, ok: true, projection }),
    fail: () => onMessage?.({ id: sent[sent.length - 1]?.id ?? -1, ok: false }),
    die: (error: unknown) => onError?.(error),
    exited: () => terminated,
  };
}

function hostWith(factory: () => ReturnType<typeof fakeWorker>) {
  const audits: ProjectionWorkerAuditEvent[] = [];
  const built: ReturnType<typeof fakeWorker>[] = [];
  const host = createProjectionWorkerHost({
    keyBytes: new Uint8Array(32),
    createWorker: () => {
      const made = factory();
      built.push(made);
      return made.worker;
    },
    audit: (event) => audits.push(event),
  });
  return { host, audits, built };
}

describe("the projection worker host", () => {
  it("returns the worker's answer for a job", async () => {
    const { host, built } = hostWith(fakeWorker);
    const settling = host.project(INPUT, 1_000);
    built[0]?.reply(ANSWER);
    await expect(settling).resolves.toEqual(ANSWER);
    expect(built[0]?.sent).toHaveLength(1);
    expect(built[0]?.sent[0]?.input).toEqual(INPUT);
  });

  it("answers undefined and starts a fresh worker after a timeout", async () => {
    const { host, audits, built } = hostWith(fakeWorker);
    await expect(host.project(INPUT, 10)).resolves.toBeUndefined();
    expect(built[0]?.exited()).toBe(1);
    expect(audits).toEqual([{ event: "projection.worker.exit", reason: "timeout" }]);

    // The next job must not be poisoned by the death: a new worker is created
    // and its answer is used.
    const next = host.project(INPUT, 1_000);
    built[1]?.reply(ANSWER);
    await expect(next).resolves.toEqual(ANSWER);
    expect(built).toHaveLength(2);
  });

  it("calls an out-of-memory death a heap death", async () => {
    const { host, audits, built } = hostWith(fakeWorker);
    const settling = host.project(INPUT, 1_000);
    built[0]?.die(Object.assign(new Error("boom"), { code: "ERR_WORKER_OUT_OF_MEMORY" }));
    await expect(settling).resolves.toBeUndefined();
    expect(audits).toEqual([{ event: "projection.worker.exit", reason: "heap" }]);
  });

  it("calls any other death a crash", async () => {
    const { host, audits, built } = hostWith(fakeWorker);
    const settling = host.project(INPUT, 1_000);
    built[0]?.die(new Error("boom"));
    await expect(settling).resolves.toBeUndefined();
    expect(audits).toEqual([{ event: "projection.worker.exit", reason: "crash" }]);
  });

  it("treats an unusable answer as unavailable without killing the worker", async () => {
    const { host, audits, built } = hostWith(fakeWorker);
    const settling = host.project(INPUT, 1_000);
    built[0]?.fail();
    await expect(settling).resolves.toBeUndefined();
    expect(audits).toEqual([]);
    expect(built[0]?.exited()).toBe(0);
  });

  it("opens a breaker after repeated deaths and closes it after the cooldown", async () => {
    let clock = 0;
    const audits: ProjectionWorkerAuditEvent[] = [];
    const built: ReturnType<typeof fakeWorker>[] = [];
    const host = createProjectionWorkerHost({
      keyBytes: new Uint8Array(32),
      now: () => clock,
      maxDeaths: 2,
      deathWindowMs: 1_000,
      cooldownMs: 500,
      createWorker: () => {
        const made = fakeWorker();
        built.push(made);
        return made.worker;
      },
      audit: (event) => audits.push(event),
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const settling = host.project(INPUT, 5_000);
      built[attempt]?.die(new Error("boom"));
      await expect(settling).resolves.toBeUndefined();
    }
    expect(audits).toHaveLength(2);

    // Open: no worker is started, and the caller learns nothing but "unavailable".
    await expect(host.project(INPUT, 5_000)).resolves.toBeUndefined();
    expect(built).toHaveLength(2);

    clock = 600;
    const recovered = host.project(INPUT, 5_000);
    built[2]?.reply(ANSWER);
    await expect(recovered).resolves.toEqual(ANSWER);
    expect(built).toHaveLength(3);
  });

  it("expires a job that waited past its deadline behind another job", async () => {
    let clock = 0;
    const { host, built } = (() => {
      const audits: ProjectionWorkerAuditEvent[] = [];
      const builtWorkers: ReturnType<typeof fakeWorker>[] = [];
      const instance = createProjectionWorkerHost({
        keyBytes: new Uint8Array(32),
        now: () => clock,
        createWorker: () => {
          const made = fakeWorker();
          builtWorkers.push(made);
          return made.worker;
        },
        audit: (event) => audits.push(event),
      });
      return { host: instance, built: builtWorkers };
    })();

    const first = host.project(INPUT, 1_000);
    const second = host.project(INPUT, 100);
    clock = 200;
    built[0]?.reply(ANSWER);
    await expect(first).resolves.toEqual(ANSWER);
    // The second job's deadline passed while the first was running.
    await expect(second).resolves.toBeUndefined();
    expect(built[0]?.sent).toHaveLength(1);
  });

  it("hands the derived key over as a copy of 32 bytes", async () => {
    configureOpaquePlaceholderKeyBytes(Buffer.alloc(32, 7));
    const seen: Uint8Array[] = [];
    const host = createProjectionWorkerHost({
      createWorker: (_entry, keyBytes) => {
        seen.push(keyBytes);
        return fakeWorker().worker;
      },
    });
    const settling = host.project(INPUT, 1_000);
    // Mutating what the factory was given must not reach the live key.
    const handed = seen[0];
    if (handed === undefined) throw new Error("expected a key handover");
    handed[0] = 9;
    expect(opaquePlaceholderKeyBytes()[0]).toBe(7);
    await host.shutdown();
    await settling;
    expect(seen[0]).toHaveLength(32);
  });
});
