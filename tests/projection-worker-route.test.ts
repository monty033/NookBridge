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
/** Just under the routing threshold: stays on the main thread. */
const BELOW_THRESHOLD_ENVELOPE = {
  type: "tiptap",
  data: `<div data-type="document"><p>${"b".repeat(32_700)}</p></div>`,
};
/** Just at the routing threshold: crosses it without needing a body offer. */
const AT_THRESHOLD_ENVELOPE = {
  type: "tiptap",
  // Exactly the routing threshold: the boundary is `>=`, not `>`.
  data: `<div data-type="document"><p>${"z".repeat(32_768 - 39)}</p></div>`,
};
/** Comfortably above it. */
const LARGE_ENVELOPE = {
  type: "tiptap",
  data: `<div data-type="document"><p>${"z".repeat(40_000)}</p></div>`,
};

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
    expect(response.result.markdown).toContain("zzz");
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
    // The control: same note, no accept, so no worker call and the same answer.
    const { runtime, seen } = runtimeWith((input) => projectStoredContent(input));
    const response = await handleRpcRequest(GET, runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(seen).toHaveLength(0);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("offloaded");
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
    expect(response.result.markdown).toContain("zzz");
  });

  it("routes at the threshold, not just above it", async () => {
    // Pins the boundary: `>` instead of `>=` would leave the AT case inline.
    const below = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      BELOW_THRESHOLD_ENVELOPE,
    );
    await handleRpcRequest(GET, below.runtime, createReadWriteNoDeleteServicePolicy());
    expect(below.seen).toHaveLength(0);

    const at = runtimeWith(
      (input) => projectStoredContent(input),
      { id: NOTE_ID, title: "Title", revision: REVISION },
      AT_THRESHOLD_ENVELOPE,
    );
    const response = await handleRpcRequest(GET, at.runtime, createReadWriteNoDeleteServicePolicy());
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(at.seen).toHaveLength(1);
    expect(response.result.contentStatus).toBe("ok");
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
    expect(response.result.markdown).toContain("zzz");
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
    expect(response.result.markdown).toContain("zzz");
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
