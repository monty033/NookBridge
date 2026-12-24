import { Buffer } from "node:buffer";
/**
 * Read-side title bounds are framing, not a title limit.
 *
 * Notesnook has no title cap, so a title over the old 256-byte RPC bound must
 * still be read, listed and searched. The only bound left is the frame that
 * carries the string.
 */

import { describe, expect, it } from "vitest";

import { RPC_TITLE_BYTES } from "../src/core/size-limits.js";
import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";

const NOTE_ID = "note-long-title";
const REVISION = `rev_${"a".repeat(32)}`;
const LONG_TITLE = `Long title ${"word ".repeat(400)}`.trim();

function runtime(): RpcHandlerRuntimeLike {
  const metadata = { id: NOTE_ID, title: LONG_TITLE, revision: REVISION };
  return {
    search: async () => [{ id: NOTE_ID, title: LONG_TITLE }],
    noteMetadata: async () => metadata,
    readOnly: {
      readNoteSnapshot: async () => ({
        metadata,
        content: { type: "tiptap", data: "<p>hello long title</p>" },
      }),
    },
  } as unknown as RpcHandlerRuntimeLike;
}

describe("read-side title bounds", () => {
  it("is framing-sized, not a content cap", () => {
    // A selector has to fit one request frame; that is the only rule.
    expect(RPC_TITLE_BYTES).toBeGreaterThan(Buffer.byteLength(LONG_TITLE, "utf8"));
    expect(RPC_TITLE_BYTES).toBeGreaterThan(65_536 - 1);
  });

  it("reads a note whose title is well over the old 256-byte bound", async () => {
    expect(Buffer.byteLength(LONG_TITLE, "utf8")).toBeGreaterThan(256);
    const response = await handleRpcRequest(
      { id: "t1", method: "notes.get", params: { id: NOTE_ID } },
      runtime(),
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.note.title).toBe(LONG_TITLE);
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("hello long title");
  });

  it("searches a note whose title is well over the old bound", async () => {
    const response = await handleRpcRequest(
      { id: "t2", method: "notes.search", params: { query: "Long" } },
      runtime(),
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!response.ok || response.result.kind !== "search") throw new Error("expected search");
    // The handler answers the normalised hit list (a frozen, null-prototype
    // array, so index access rather than array methods).
    const notes = response.result.notes;
    expect(notes.length).toBe(1);
    expect(notes[0]?.title).toBe(LONG_TITLE);
  });
});
