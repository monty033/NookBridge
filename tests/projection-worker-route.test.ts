import { describe, expect, it } from "vitest";

import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import type { RpcRequest } from "../src/service/rpc-protocol.js";
import {
  projectStoredContent,
  type ProjectStoredContentInput,
  type StoredContentProjection,
} from "../src/service/stored-content-projection.js";

const NOTE_ID = "note-1";
const REVISION = `rev_${"0".repeat(32)}`;
const ENVELOPE = { type: "tiptap", data: '<div data-type="document"><p>offloaded</p></div>' };
/**
 * The routing budget these tests inject. The route is exercised with a low
 * threshold rather than a 256 KB fixture: a row over the production budget is
 * still `unavailable` for the read until the read bound moves in a later slice, so
 * building one here would test the refusal, not the route.
 */
const INJECTED_ROW_BUDGET = 10;
/** Comfortably above the injected budget. */
const LARGE_ENVELOPE = ENVELOPE;
/** At or under the injected budget: stays on this thread. */
const SMALL_ENVELOPE = { type: "tiptap", data: "<p>x</p>" };
/** A well-formed document whose stored `data` field is exactly `chars` long. */
function envelopeOfChars(chars: number): { type: string; data: string } {
  return { type: "tiptap", data: `<p>${"a".repeat(chars - 7)}</p>` };
}

type NoteMetadata = Readonly<{
  id: string;
  title: string;
  revision: string;
  locked?: boolean;
}>;

const GET: RpcRequest = { id: "rpc-1", method: "notes.get", params: { id: NOTE_ID } };

function runtimeWith(
  project: (input: ProjectStoredContentInput) => StoredContentProjection | undefined,
  metadata: NoteMetadata = { id: NOTE_ID, title: "Title", revision: REVISION },
  envelope: unknown = ENVELOPE,
) {
  const seen: ProjectStoredContentInput[] = [];
  const runtime: RpcHandlerRuntimeLike = {
    search: async () => [],
    mainThreadRowChars: INJECTED_ROW_BUDGET,
    workerRoutingChars: INJECTED_ROW_BUDGET,
    noteMetadata: async () => metadata,
    readOnly: {
      readNoteSnapshot: async () => ({ metadata, content: envelope }),
    },
    projectionWorker: {
      project: async (input: ProjectStoredContentInput) => {
        seen.push(input);
        return project(input);
      },
    },
  };
  return { runtime, seen };
}

describe("the read path's worker route", () => {
  it("treats a worker port that cannot even be read as no worker", async () => {
    // A host whose getter throws must not fail the request: the read takes the
    // inline path it had before the worker existed.
    const runtime = {
      search: async () => [],
      noteMetadata: async () => ({ id: NOTE_ID, title: "Title", revision: REVISION }),
      readOnly: {
        readNoteSnapshot: async () => ({
          metadata: { id: NOTE_ID, title: "Title", revision: REVISION },
          content: LARGE_ENVELOPE,
        }),
      },
      get projectionWorker(): never {
        throw new Error("port is broken");
      },
    } as unknown as RpcHandlerRuntimeLike;

    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("sends an accept-read's projection to the worker", async () => {
    // Reaching a size threshold is not reaching the path: this asserts the
    // worker was handed the job at all, and that what it returned is what the
    // read reports.
    const { runtime, seen } = runtimeWith((input) => projectStoredContent(input));
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.envelope).toEqual(ENVELOPE);
    expect(seen[0]?.binding).toEqual({ noteId: NOTE_ID, revision: REVISION });
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("keeps a small read without an offer on this thread", async () => {
    // The control: under the budget, no accept, so no worker call and the same
    // answer.
    const { runtime, seen } = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      SMALL_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(0);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("x");
  });

  it("sends a large read to the worker even without a body offer", async () => {
    // The first attempt of a large read must not be decoded on this thread just
    // to discover it does not fit one frame.
    const { runtime, seen } = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.envelope).toEqual(LARGE_ENVELOPE);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("routes above the budget and leaves the row at it inline", async () => {
    // Pins the boundary: a row exactly at the budget is projected here, as it
    // was before the worker existed, and one code unit more is routed. `>=`
    // would route the row the main thread is proven to handle.
    const atRow = envelopeOfChars(INJECTED_ROW_BUDGET);
    const at = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      atRow,
    );
    const atResponse = await handleRpcRequest(
      GET,
      at.runtime,
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!atResponse.ok || atResponse.result.kind !== "note") throw new Error("expected a note");
    expect(at.seen).toHaveLength(0);
    expect(atResponse.result.contentStatus).toBe("ok");

    const overRow = envelopeOfChars(INJECTED_ROW_BUDGET + 1);
    const over = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      overRow,
    );
    const overResponse = await handleRpcRequest(
      GET,
      over.runtime,
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!overResponse.ok || overResponse.result.kind !== "note") throw new Error("expected a note");
    expect(over.seen).toHaveLength(1);
    expect(overResponse.result.contentStatus).toBe("ok");
  });

  it("falls back to the inline path when a read that made no offer loses the worker", async () => {
    // A caller that did not negotiate must not see a different answer because
    // the daemon grew a worker.
    const { runtime, seen } = runtimeWith(
      () => undefined,
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(1);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("does not fall back for a read that offered a body", async () => {
    // The accept path is the retry of a read that already did not fit a frame;
    // it has no second inline path, so a lost worker is a categorical miss.
    const { runtime } = runtimeWith(
      () => undefined,
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("unavailable");
    expect(response.result.contentReason).toBe("read_failed");
  });

  it("falls back when the worker throws on a read that made no offer", async () => {
    const { runtime } = runtimeWith(
      () => {
        throw new Error("worker exploded");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
  });

  it("answers unavailable when the worker throws", async () => {
    const { runtime } = runtimeWith(
      () => {
        throw new Error("worker exploded");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION },
      LARGE_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("unavailable");
  });

  it("answers unavailable when the worker cannot answer", async () => {
    // A timed-out or dead worker is a categorical read failure, not an error
    // that escapes the handler.
    const { runtime } = runtimeWith(() => undefined);
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("unavailable");
    expect(response.result.contentReason).toBe("read_failed");
  });

  it("does not reach the worker for a locked note", async () => {
    // Policy is answered before the projection, so a locked note costs nothing
    // and cannot leak a job to a component that has no business seeing it.
    const { runtime, seen } = runtimeWith(
      () => {
        throw new Error("the worker must not be asked");
      },
      { id: NOTE_ID, title: "Title", revision: REVISION, locked: true },
    );
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy(), {
      markdownBodyBytes: 200_000,
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(0);
    expect(response.result.contentStatus).toBe("locked");
  });
});
