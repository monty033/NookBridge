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
});
