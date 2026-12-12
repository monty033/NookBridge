import { Buffer } from "node:buffer";

import { describe, expect, it, vi } from "vitest";

import type * as SizeLimits from "../src/core/size-limits.js";

// Every registry entry a module reads is given a *different* value here, so a
// module that takes the wrong entry is caught. With the real registry several
// entries share 262_144, and a test that only compares numbers cannot tell
// "uses the relay bound" from "uses admission" — the round-one bug in the
// composition would have passed it.
vi.mock("../src/core/size-limits.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SizeLimits>();
  return {
    ...actual,
    // Chosen so every entry is distinct, and so every ordering the registry
    // asserts still holds: admission <= inbound <= read, emit <= admission,
    // emit <= decode, and both wire directions below the shared slot.
    STORED_CONTENT_BYTES: 66_000,
    ADMISSION_ROW_BYTES: 65_000,
    STORED_CONTENT_READ_BYTES: 80_000,
    REQUEST_BODY_BYTES: 130_000,
    RESPONSE_BODY_BYTES: 160_000,
    LARGE_BODY_SLOT_BYTES: 170_000,
    COMPOSITION_RELAY_BYTES: 99_999,
    // Distinct, and ordered the way the registry asserts: the decoder is the
    // read side and is allowed to be wider than what the serializer emits.
    NATIVE_DECODE_BYTES: 70_000,
    NATIVE_EMIT_BYTES: 60_000,
  };
});

describe("modules take the registry entry they are supposed to take", () => {
  it("the composition relays against the relay bound, not a look-alike", async () => {
    const { MAX_RESULT_CONTENT_BYTES } = await import("../src/core/notesnook-write-composition.js");
    // 99_999 matches only COMPOSITION_RELAY_BYTES. Admission (65_000), the
    // inbound cap (66_000) and the read threshold (80_000) are all wrong here,
    // and so is any arithmetic over them.
    expect(MAX_RESULT_CONTENT_BYTES).toBe(99_999);
  });

  it("the body slot admits the slot bound, not one direction's bound", async () => {
    const { createLargeBodyBudget } = await import("../src/service/large-body-budget.js");
    const budget = createLargeBodyBudget();
    // The mocked request bound is 130_000 and the response bound 160_000, so
    // this only passes if the budget reads the shared slot entry.
    const lease = budget.tryAcquire(170_000);
    expect(lease).toMatchObject({ kind: "acquired", bytes: 170_000 });
    if (lease.kind !== "acquired") throw new Error("expected the lease");
    lease.release();

    // Above the slot bound is a caller error, not a refusable request: the
    // parser is supposed to stop that declaration before it reaches the budget.
    expect(() => budget.tryAcquire(170_001)).toThrow(RangeError);
  });

  it("the decoder charges the decode bound and the serializer the emit bound", async () => {
    const {
      MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES,
      MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES,
      decodeNoteDocumentNative,
      serializeNoteDocumentNative,
    } = await import("../src/core/note-document-native.js");

    // Swapping the two aliases fails here.
    expect(MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES).toBe(60_000);
    expect(MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES).toBe(70_000);

    // And the split actually binds. Nine paragraphs of 7,000 bytes put the whole
    // document between the two bounds, while every paragraph stays under the
    // inline cap that binds first. It decodes exactly when the decode path
    // charges the decode entry, and it cannot be written back out because that
    // path charges the smaller one.
    const paragraphs = Array.from({ length: 9 }, (_, i) => `<p>${"x".repeat(7_000)}${i}</p>`);
    const envelope = {
      type: "tiptap" as const,
      data: `<div data-type="document">${paragraphs.join("")}</div>`,
    };
    const size = Buffer.byteLength(JSON.stringify(envelope));
    expect(size).toBeGreaterThan(60_000);
    expect(size).toBeLessThan(70_000);

    const binding = { noteId: "note", revision: "rev" };
    const decoded = decodeNoteDocumentNative(envelope, binding);

    // A fresh write refuses at the emit bound, where the decode bound would have
    // allowed it. The quantity charged is the rendered envelope, not the document
    // it renders from, so the check above — over 60,000 and under 70,000 bytes —
    // is what puts this document's rendered size on the right side of the bound.
    // That equivalence is executed below rather than assumed.
    expect(() => serializeNoteDocumentNative(decoded.document, { binding })).toThrowError(
      expect.objectContaining({ reason: "document_too_large" }),
    );

    // And so does the unchanged-document return, which is a write even though it
    // hands back the bytes it was given. That branch only runs when the context
    // is the one the document was decoded with, so passing it is what puts the
    // second charge under test.
    expect(() =>
      serializeNoteDocumentNative(decoded.document, { context: decoded.context, binding }),
    ).toThrowError(expect.objectContaining({ reason: "document_too_large" }));

    // Rendering this shape hands back the input bytes plus core block ids —
    // the equivalence the probe above depends on. Executed here at the same
    // shape, one paragraph under the bound so the write succeeds: if
    // rendering ever started adding bytes beyond the ids, this fails before
    // the over-sized probe can quietly start measuring the wrong quantity.
    const fits = Array.from(
      { length: 8 },
      (_, i) => `<p data-block-id="p${i + 2}">${"x".repeat(7_000)}${i}</p>`,
    ).join("");
    const fitsEnvelope = {
      type: "tiptap" as const,
      data: `<div data-type="document" data-block-id="div1">${fits}</div>`,
    };
    expect(
      serializeNoteDocumentNative(decodeNoteDocumentNative(fitsEnvelope, binding).document, {
        binding,
      }),
    ).toEqual(fitsEnvelope);

    // The control for the branch itself: a document that fits, serialized with
    // its own context, comes back as the bytes it was decoded from rather than as
    // a re-render. `<p>small</p>` has no document wrapper, so a re-render would
    // come back wrapped and fail the equality.
    const small = decodeNoteDocumentNative({ type: "tiptap", data: "<p>small</p>" }, binding);
    const unchanged = serializeNoteDocumentNative(small.document, {
      context: small.context,
      binding,
    });
    expect(unchanged).toEqual({ type: "tiptap", data: "<p>small</p>" });
  });

  it("the input walks charge the bound of the path they are on", async () => {
    const { decodeNoteDocumentNative, serializeNoteDocumentNative } = await import(
      "../src/core/note-document-native.js"
    );
    const binding = { noteId: "note", revision: "rev" };

    // Each path allows eight times its own bound while walking input, so these
    // sizes sit between the two allowances: 500,000 bytes is inside the decoder's
    // (560,000) and outside the serializer's (480,000).
    const big = "x".repeat(500_000);

    // A stored envelope this size gets through the decoder's walk and is then
    // refused by the decode bound itself. Under the serializer's walk it would
    // have been envelope_too_large instead, so the reason discriminates.
    expect(() =>
      decodeNoteDocumentNative({ type: "tiptap", data: `<p>${big}</p>` }, binding),
    ).toThrowError(expect.objectContaining({ reason: "document_too_large" }));

    // The same size handed to the serializer is over its own walk, so it is
    // refused there rather than by any validator bound.
    const decoded = decodeNoteDocumentNative({ type: "tiptap", data: "<p>small</p>" }, binding);
    const huge = { ...decoded.document, marker: big } as typeof decoded.document;
    expect(() => serializeNoteDocumentNative(huge, { binding })).toThrowError(
      expect.objectContaining({ reason: "envelope_too_large" }),
    );

    // The binding is walked beside the content, under the same bound. A binding
    // this size is inside the decoder's walk, so it decodes; the serializer walks
    // the same binding against its own smaller allowance and refuses it.
    const longBinding = { noteId: `n${big}`, revision: "rev" };
    const withLongBinding = decodeNoteDocumentNative(
      { type: "tiptap", data: "<p>small</p>" },
      longBinding,
    );
    expect(() =>
      serializeNoteDocumentNative(withLongBinding.document, {
        context: withLongBinding.context,
        binding: longBinding,
      }),
    ).toThrowError(expect.objectContaining({ reason: "envelope_too_large" }));
  });
});
