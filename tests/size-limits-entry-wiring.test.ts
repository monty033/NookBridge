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
      MAX_NOTE_DOCUMENT_NATIVE_BYTES,
      MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES,
      decodeNoteDocumentNative,
      serializeNoteDocumentNative,
    } = await import("../src/core/note-document-native.js");

    // Swapping the two aliases fails here.
    expect(MAX_NOTE_DOCUMENT_NATIVE_BYTES).toBe(60_000);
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
    expect(() => serializeNoteDocumentNative(decoded.document, { binding })).toThrowError(
      expect.objectContaining({ reason: "document_too_large" }),
    );
  });
});
