import { setTimeout as delay } from "node:timers/promises";
import { setImmediate as yieldMacrotask } from "node:timers/promises";
import { performance as nodePerformance } from "node:perf_hooks";
import { runInNewContext } from "node:vm";
import { setFlagsFromString } from "node:v8";

import { describe, expect, it } from "vitest";

import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import { createLargeRowGate } from "../src/service/large-row-gate.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import type { LargeRowPermit } from "../src/service/large-row-gate.js";
import type { RpcRequest } from "../src/service/rpc-protocol.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";

const NOTE_ID = "note-1";
const REVISION = `rev_${"0".repeat(32)}`;
const METADATA = { id: NOTE_ID, title: "Title", revision: REVISION };
const ROW_BUDGET = 10;
const GET: RpcRequest = { id: "rpc-1", method: "notes.get", params: { id: NOTE_ID } };

function envelope(text: string): { type: string; data: string } {
  return { type: "tiptap", data: `<p>${text}</p>` };
}

/** A permit that records whether it was handed back. */
function permit() {
  const state = { released: 0 };
  const value: LargeRowPermit = {
    kind: "acquired",
    release() {
      state.released += 1;
    },
  };
  return { value, state };
}

function runtime(options: {
  readonly snapshots: ReadonlyArray<unknown>;
  readonly slot?: RpcHandlerRuntimeLike["largeRowSlot"];
  readonly worker?: RpcHandlerRuntimeLike["projectionWorker"];
  readonly requestDeadline?: number;
  readonly workerRoutingChars?: number;
}) {
  const reads: number[] = [];
  const runtime: RpcHandlerRuntimeLike = {
    search: async () => [],
    mainThreadRowChars: ROW_BUDGET,
    workerRoutingChars: options.workerRoutingChars ?? ROW_BUDGET,
    readOnly: {
      readNoteSnapshot: async () => {
        reads.push(reads.length);
        return options.snapshots[Math.min(reads.length - 1, options.snapshots.length - 1)];
      },
    },
    ...(options.slot === undefined ? {} : { largeRowSlot: options.slot }),
    ...(options.worker === undefined ? {} : { projectionWorker: options.worker }),
    ...(options.requestDeadline === undefined ? {} : { requestDeadline: options.requestDeadline }),
  };
  return { runtime, reads };
}

function snapshot(content: unknown, metadata: Record<string, unknown> = METADATA) {
  return { metadata, content };
}

describe("the large row slot on notes.get", () => {
  it("takes no permit for a row under the budget", async () => {
    let acquired = 0;
    const taken = permit();
    const { runtime: r } = runtime({
      snapshots: [snapshot(envelope("x"))],
      slot: {
        tryAcquire: () => {
          acquired += 1;
          return taken.value;
        },
        wait: async () => undefined,
      },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(acquired).toBe(0);
    expect(response.result.contentStatus).toBe("ok");
  });

  it("takes the permit for a large row and gives it back", async () => {
    const taken = permit();
    let acquired = 0;
    const { runtime: r } = runtime({
      snapshots: [snapshot(envelope("large"))],
      slot: {
        tryAcquire: () => {
          acquired += 1;
          return taken.value;
        },
        wait: async () => undefined,
      },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(acquired).toBe(1);
    expect(response.result.contentStatus).toBe("ok");
    // Released exactly once, by the `finally` on the way out of the read.
    expect(taken.state.released).toBe(1);
  });

  it("decides the lock before the gate, so a locked note never waits for it", async () => {
    // A note can carry content while its metadata says locked, and the advisory
    // flag and the row can disagree. The lock is the answer, and it must not be
    // hidden behind a large read holding the slot.
    let acquired = 0;
    const taken = permit();
    const { runtime: r, reads } = runtime({
      snapshots: [snapshot(envelope("large"), { ...METADATA, locked: true })],
      slot: {
        tryAcquire: () => {
          acquired += 1;
          return taken.value;
        },
        wait: async () => {
          throw new Error("a locked note must not wait for the slot");
        },
      },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(acquired).toBe(0);
    expect(reads).toHaveLength(1);
    expect(response.result.contentStatus).toBe("locked");
  });

  it("decides a refused envelope before the gate", async () => {
    let acquired = 0;
    const taken = permit();
    const { runtime: r } = runtime({
      snapshots: [{ metadata: METADATA, content: envelope("large"), contentRefusal: "locked" }],
      slot: {
        tryAcquire: () => {
          acquired += 1;
          return taken.value;
        },
        wait: async () => undefined,
      },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(acquired).toBe(0);
    expect(response.result.contentStatus).toBe("locked");
  });

  it("drops the row, waits, and answers from a re-taken snapshot", async () => {
    // The point of the re-read: the answer must describe the second snapshot —
    // its body *and* its revision. The two snapshots carry different revisions so
    // that answering from the first one cannot pass.
    const taken = permit();
    let waited = 0;
    const { runtime: r, reads } = runtime({
      snapshots: [
        snapshot(envelope("before")),
        snapshot(envelope("after"), {
          ...METADATA,
          title: "Title after the wait",
          revision: `rev_${"1".repeat(32)}`,
        }),
      ],
      slot: {
        tryAcquire: () => undefined,
        wait: async () => {
          waited += 1;
          return taken.value;
        },
      },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(waited).toBe(1);
    expect(reads).toHaveLength(2);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("after");
    expect(response.result.note.title).toBe("Title after the wait");
    expect(response.result.note.revision).toBe(`rev_${"1".repeat(32)}`);
    expect(taken.state.released).toBe(1);
  });

  it("answers unavailable when the wait ends without the permit", async () => {
    const { runtime: r, reads } = runtime({
      snapshots: [snapshot(envelope("large"))],
      slot: { tryAcquire: () => undefined, wait: async () => undefined },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(reads).toHaveLength(1);
    expect(response.result.contentStatus).toBe("unavailable");
    expect(response.result.contentReason).toBe("read_failed");
  });

  it("does not re-read the note for a request whose deadline has passed", async () => {
    // A permit that arrives after the request was abandoned is a permit for an
    // answer nobody is waiting for: re-taking the snapshot would hold the mutex,
    // the slot and the worker for a response the server already dropped.
    const taken = permit();
    const { runtime: r, reads } = runtime({
      snapshots: [snapshot(envelope("large"))],
      requestDeadline: nodePerformance.now() - 1,
      slot: { tryAcquire: () => undefined, wait: async () => taken.value },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(reads).toHaveLength(1);
    expect(response.result.contentStatus).toBe("unavailable");
    expect(taken.state.released).toBe(1);
  });

  it("does not re-read when the permit was free, whatever the clock says", async () => {
    // Only a wait can outlive the request, and only a wait needs the second
    // snapshot: a read that never parked still has the row it fetched.
    const taken = permit();
    const { runtime: r, reads } = runtime({
      snapshots: [snapshot(envelope("large"))],
      requestDeadline: nodePerformance.now() - 1,
      slot: { tryAcquire: () => taken.value, wait: async () => undefined },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(reads).toHaveLength(1);
    expect(response.result.contentStatus).toBe("ok");
    expect(taken.state.released).toBe(1);
  });

  it("gives the permit back when the re-taken snapshot is gone", async () => {
    const taken = permit();
    const { runtime: r } = runtime({
      snapshots: [snapshot(envelope("large")), null],
      slot: { tryAcquire: () => undefined, wait: async () => taken.value },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    expect(response.ok).toBe(false);
    expect(taken.state.released).toBe(1);
  });

  it("gives the permit back before projecting a row that shrank while waiting", async () => {
    // The wait was for a row over the budget. By the time the permit arrives the
    // note is under it, so the slot is held for nothing: releasing it here keeps
    // the next large read from queueing behind a row that is no longer there.
    const taken = permit();
    const releasedAtProjection: number[] = [];
    const { runtime: r } = runtime({
      snapshots: [snapshot(envelope("large")), snapshot(envelope("x"))],
      slot: { tryAcquire: () => undefined, wait: async () => taken.value },
      // A routing threshold low enough that the shrunk row still travels to the
      // worker, so the projection is somewhere the release can be observed.
      workerRoutingChars: 1,
      worker: {
        project: async (input) => {
          releasedAtProjection.push(taken.state.released);
          return projectStoredContent(input);
        },
      },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(taken.state.released).toBe(1);
    // The shrunk row is still over the routing threshold set above (1 code unit),
    // so it goes to the worker — and the slot was already back when it did.
    expect(releasedAtProjection).toEqual([1]);
  });

  it("treats a slot that cannot be read as no slot", async () => {
    const r = {
      search: async () => [],
      mainThreadRowChars: ROW_BUDGET,
      workerRoutingChars: ROW_BUDGET,
      readOnly: { readNoteSnapshot: async () => snapshot(envelope("large")) },
      get largeRowSlot(): never {
        throw new Error("port is broken");
      },
    } as unknown as RpcHandlerRuntimeLike;
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("large");
  });

  it("projects the row it took the permit for, through the worker", async () => {
    const taken = permit();
    let projected = 0;
    const r: RpcHandlerRuntimeLike = {
      search: async () => [],
      mainThreadRowChars: ROW_BUDGET,
      workerRoutingChars: ROW_BUDGET,
      readOnly: { readNoteSnapshot: async () => snapshot(envelope("large")) },
      largeRowSlot: { tryAcquire: () => taken.value, wait: async () => undefined },
      projectionWorker: {
        project: async (input) => {
          projected += 1;
          return projectStoredContent(input);
        },
      },
    };
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(projected).toBe(1);
    expect(taken.state.released).toBe(1);
  });

  it("routes to the worker above the routing threshold without taking the permit", async () => {
    // Two thresholds, two questions: 40 code units is worth the handover but not
    // worth serialising the main thread for.
    let acquired = 0;
    let projected = 0;
    const taken = permit();
    const r: RpcHandlerRuntimeLike = {
      search: async () => [],
      mainThreadRowChars: 1_000,
      workerRoutingChars: 10,
      readOnly: { readNoteSnapshot: async () => snapshot(envelope("medium sized row")) },
      largeRowSlot: {
        tryAcquire: () => {
          acquired += 1;
          return taken.value;
        },
        wait: async () => undefined,
      },
      projectionWorker: {
        project: async (input) => {
          projected += 1;
          return projectStoredContent(input);
        },
      },
    };
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(projected).toBe(1);
    expect(acquired).toBe(0);
    expect(response.result.contentStatus).toBe("ok");
  });
});

describe("the slot on a real gate", () => {
  it("waits out a real hold instead of timing out at once", async () => {
    // The gate counts nodePerformance.now(); so must the deadline handed to it. Two
    // clocks make the remaining time about 1.7e12 ms, which Node clamps to a 1 ms
    // timer: every parked read would answer unavailable immediately.
    const gate = createLargeRowGate();
    const held = gate.tryAcquire();
    if (held === undefined) throw new Error("expected a free gate");

    const r: RpcHandlerRuntimeLike = {
      search: async () => [],
      mainThreadRowChars: ROW_BUDGET,
      workerRoutingChars: ROW_BUDGET,
      readOnly: { readNoteSnapshot: async () => snapshot(envelope("large")) },
      largeRowSlot: gate,
      requestDeadline: nodePerformance.now() + 5_000,
    };
    const pending = handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    await delay(25);
    held.release();
    const response = await pending;
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
  });

  it("answers unavailable when the real hold outlasts the deadline", async () => {
    const gate = createLargeRowGate();
    const held = gate.tryAcquire();
    if (held === undefined) throw new Error("expected a free gate");
    const r: RpcHandlerRuntimeLike = {
      search: async () => [],
      mainThreadRowChars: ROW_BUDGET,
      workerRoutingChars: ROW_BUDGET,
      readOnly: { readNoteSnapshot: async () => snapshot(envelope("large")) },
      largeRowSlot: gate,
      requestDeadline: nodePerformance.now() + 30,
    };
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    held.release();
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("unavailable");
  });
});

describe("the deadline option", () => {
  it("is preferred over the runtime's own deadline", async () => {
    const taken = permit();
    const { runtime: r, reads } = runtime({
      snapshots: [snapshot(envelope("large"))],
      requestDeadline: nodePerformance.now() + 60_000,
      slot: { tryAcquire: () => undefined, wait: async () => taken.value },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy(), {
      requestDeadline: nodePerformance.now() - 1,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(reads).toHaveLength(1);
    expect(response.result.contentStatus).toBe("unavailable");
  });
});

describe("a throw after the permit is taken", () => {
  it("gives the permit back instead of leaking it", async () => {
    // `worker.project` is guarded against rejection, not against a host that
    // resolves something that is not a projection: `null` reaches the projection
    // code and throws there, inside the `try` that holds the permit. This is the
    // throw the `finally` exists for.
    const taken = permit();
    const { runtime: r } = runtime({
      snapshots: [snapshot(envelope("large"))],
      slot: { tryAcquire: () => taken.value, wait: async () => undefined },
      worker: { project: async () => null as never },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    // The throw reaches the handler's outer catch, which answers `invalid_request`
    // — the wrong category for a failed port, and not this slice's problem. The
    // point here is that the permit came back on the way out.
    expect(response.ok).toBe(false);
    expect((response as { error?: { code?: string } }).error?.code).toBe("invalid_request");
    expect(taken.state.released).toBe(1);
  });
});

describe("a second snapshot that cannot be read", () => {
  it("refuses the read and still gives the permit back", async () => {
    // A second snapshot whose metadata cannot be inspected is answered as a
    // refusal from inside the `try`. This pins the release on an early `return`;
    // the throw case is the test above.
    const taken = permit();
    const hostile = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("unreadable metadata");
        },
        get() {
          throw new Error("unreadable metadata");
        },
      },
    );
    const { runtime: r, reads } = runtime({
      snapshots: [snapshot(envelope("large")), snapshot(envelope("large"), hostile as never)],
      slot: { tryAcquire: () => undefined, wait: async () => taken.value },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    // An unreadable snapshot is refused like a missing note, from inside the `try`.
    expect(response.ok).toBe(false);
    expect((response as { error?: { code?: string } }).error?.code).toBe("not_found");
    expect(reads).toHaveLength(2);
    expect(taken.state.released).toBe(1);
  });
});

describe("the row a parked read fetched", () => {
  it("is not reachable once the wait begins", async () => {
    // The re-read test pins that a parked read takes a second snapshot. This pins
    // the reason it has to: the row it fetched is gone before the wait starts. Key
    // the re-read on `waited` instead and this is the only test that notices the
    // drop being deleted — the row would be resident for the whole wait.
    //
    // The flag sticks for the rest of the run, because the suite shares one process.
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;

    const taken = permit();
    let firstRow: WeakRef<object> | undefined;
    let reachableInWait: boolean | undefined;
    const r = {
      search: async () => [],
      mainThreadRowChars: 10,
      workerRoutingChars: 10,
      readOnly: {
        readNoteSnapshot: async () => {
          // Built here, so no other reference outlives this call.
          const content = { type: "tiptap", data: `<p>${"x".repeat(400)}</p>` };
          firstRow ??= new WeakRef(content);
          return { metadata: METADATA, content };
        },
      },
      largeRowSlot: {
        tryAcquire: () => undefined,
        wait: async () => {
          // A WeakRef keeps its target alive for the rest of the job that created
          // it, so let that job end before asking the collector.
          await yieldMacrotask();
          collect();
          reachableInWait = firstRow?.deref() !== undefined;
          return taken.value;
        },
      },
    } as unknown as RpcHandlerRuntimeLike;

    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(reachableInWait).toBe(false);
    expect(response.result.contentStatus).toBe("ok");
  });
});
