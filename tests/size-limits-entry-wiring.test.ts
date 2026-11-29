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
    // Chosen so every entry is distinct, and so the inbound/admission/read
    // orderings the registry asserts still hold: inbound >= admission, and the
    // read threshold at or above both.
    STORED_CONTENT_BYTES: 30_000,
    ADMISSION_ROW_BYTES: 20_000,
    STORED_CONTENT_READ_BYTES: 40_000,
    REQUEST_BODY_BYTES: 50_000,
    RESPONSE_BODY_BYTES: 80_000,
    LARGE_BODY_SLOT_BYTES: 90_000,
    COMPOSITION_RELAY_BYTES: 33_333,
    // Distinct, and ordered the way the registry asserts: the decoder is the
    // read side and is allowed to be wider than what the serializer emits.
    NATIVE_DECODE_BYTES: 70_000,
    NATIVE_EMIT_BYTES: 60_000,
  };
});

describe("modules take the registry entry they are supposed to take", () => {
  it("the composition relays against the relay bound, not a look-alike", async () => {
    const { MAX_RESULT_CONTENT_BYTES } = await import(
      "../src/core/notesnook-write-composition.js"
    );
    // 33_333 matches only COMPOSITION_RELAY_BYTES. Admission (20_000), the
    // inbound cap (30_000) and the read threshold (40_000) are all wrong here,
    // and so is any arithmetic over them.
    expect(MAX_RESULT_CONTENT_BYTES).toBe(33_333);
  });

  it("the body slot admits the slot bound, not one direction's bound", async () => {
    const { createLargeBodyBudget } = await import("../src/service/large-body-budget.js");
    const budget = createLargeBodyBudget();
    // The mocked request bound is 50_000 and the response bound 80_000, so this
    // only passes if the budget reads the shared slot entry.
    const lease = budget.tryAcquire(90_000);
    expect(lease).toMatchObject({ kind: "acquired", bytes: 90_000 });
    if (lease.kind !== "acquired") throw new Error("expected the lease");
    lease.release();

    // Above the slot bound is a caller error, not a refusable request: the
    // parser is supposed to stop that declaration before it reaches the budget.
    expect(() => budget.tryAcquire(90_001)).toThrow(RangeError);
  });

  it("the decoder charges the decode bound and the serializer the emit bound", async () => {
    const { MAX_NOTE_DOCUMENT_NATIVE_BYTES, MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES } =
      await import("../src/core/note-document-native.js");
    // Swapping the two aliases fails here.
    expect(MAX_NOTE_DOCUMENT_NATIVE_BYTES).toBe(60_000);
    expect(MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES).toBe(70_000);

    // The two entries are given distinct values here, so swapping the aliases in
    // note-document-native.ts fails the two assertions above. The behavioural
    // half — a document between the bounds decodes and does not serialize — needs
    // a fixture that the codec accepts at that size; it belongs with the codec's
    // own suite rather than in a registry-wiring test.
  });
});
