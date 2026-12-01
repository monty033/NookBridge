import { describe, expect, it } from "vitest";

import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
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
}) {
  const reads: number[] = [];
  const runtime: RpcHandlerRuntimeLike = {
    search: async () => [],
    mainThreadRowBytes: ROW_BUDGET,
    readOnly: {
      readNoteSnapshot: async () => {
        reads.push(reads.length);
        return options.snapshots[Math.min(reads.length - 1, options.snapshots.length - 1)];
      },
    },
    ...(options.slot === undefined ? {} : { largeRowSlot: options.slot }),
  };
  return { runtime, reads };
}

function snapshot(content: unknown) {
  return { metadata: METADATA, content };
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
    // Exactly once: the permit is not also released on the way out of the wait.
    expect(taken.state.released).toBe(1);
  });

  it("drops the row, waits, and answers from a re-taken snapshot", async () => {
    // The point of the re-read: the answer must describe the revision the
    // snapshot was taken at, not a body from before the wait.
    const taken = permit();
    let waited = 0;
    const { runtime: r, reads } = runtime({
      snapshots: [snapshot(envelope("before")), snapshot(envelope("after"))],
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

  it("does not hold the permit when the row shrank while waiting", async () => {
    const taken = permit();
    const { runtime: r } = runtime({
      snapshots: [snapshot(envelope("large")), snapshot(envelope("x"))],
      slot: { tryAcquire: () => undefined, wait: async () => taken.value },
    });
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(taken.state.released).toBe(1);
  });

  it("treats a slot that cannot be read as no slot", async () => {
    const r = {
      search: async () => [],
      mainThreadRowBytes: ROW_BUDGET,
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

  it("projects the row it took the permit for", async () => {
    const taken = permit();
    const r: RpcHandlerRuntimeLike = {
      search: async () => [],
      mainThreadRowBytes: ROW_BUDGET,
      readOnly: { readNoteSnapshot: async () => snapshot(envelope("large")) },
      largeRowSlot: { tryAcquire: () => taken.value, wait: async () => undefined },
      projectionWorker: { project: async (input) => projectStoredContent(input) },
    };
    const response = await handleRpcRequest(GET, r, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(taken.state.released).toBe(1);
  });
});
