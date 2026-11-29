import { describe, expect, it } from "vitest";

import {
  configureOpaquePlaceholderKey,
  opaquePlaceholderKeyBytes,
  configureOpaquePlaceholderKeyBytes,
} from "../src/core/note-document-native.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";

const BINDING = { noteId: "note-1", revision: "rev_1" } as const;

function stored(data: string, type: "tiptap" | "html" = "tiptap") {
  return { type, data };
}

describe("the stored-content projection", () => {
  it("returns a value that survives a structuredClone", () => {
    // The worker boundary is a structured clone in both directions: the input
    // has to be clone-safe and so does the result. Everything this returns is a
    // string, a number or a boolean, so the round trip is exact.
    const projection = projectStoredContent({
      envelope: stored('<div data-type="document"><p>hello</p></div>'),
      binding: BINDING,
    });
    const cloned = globalThis.structuredClone(projection);
    expect(cloned).toEqual(projection);
    expect(cloned.markdown).toContain("hello");
    expect(cloned.outcome).toBe("strict");
  });

  it("is deterministic for the same envelope and binding", () => {
    // A worker re-running the projection must produce what the main thread
    // would have produced; nothing here may depend on the clock, the request or
    // process state.
    const envelope = stored('<div data-type="document"><p>repeat</p></div>');
    expect(projectStoredContent({ envelope, binding: BINDING })).toEqual(
      projectStoredContent({ envelope, binding: BINDING }),
    );
  });

  it("mints the same opaque token from the derived key bytes", () => {
    // The byte form exists so a worker can mint tokens the main thread will
    // later validate. Derive once from key material, hand over the bytes, and
    // the projections have to agree.
    configureOpaquePlaceholderKey("key-material-for-the-test");
    const bytes = opaquePlaceholderKeyBytes();
    const envelope = stored(
      '<div data-type="document"><p>a</p><div data-type="math-block">x^2</div></div>',
    );
    const onMainThread = projectStoredContent({ envelope, binding: BINDING });

    configureOpaquePlaceholderKeyBytes(bytes);
    const inWorker = projectStoredContent({ envelope, binding: BINDING });

    expect(inWorker).toEqual(onMainThread);
    expect(opaquePlaceholderKeyBytes()).toEqual(bytes);

    // And a different key really is different, so the parity above is not
    // achieved by both sides ignoring the key.
    configureOpaquePlaceholderKey("a-different-key-material");
    expect(projectStoredContent({ envelope, binding: BINDING })).not.toEqual(onMainThread);

    configureOpaquePlaceholderKeyBytes(bytes);
  });

  it("refuses a key that is not the derived length", () => {
    expect(() => configureOpaquePlaceholderKeyBytes(new Uint8Array(16))).toThrow(RangeError);
    configureOpaquePlaceholderKeyBytes(opaquePlaceholderKeyBytes());
  });

  it("reports a fallback it cannot render as unavailable, without throwing", () => {
    // The caller maps this to `unavailable` and the census counts it; a throw
    // from here would have to be caught and re-derived at every call site.
    const projection = projectStoredContent({
      envelope: { type: "tiptap", data: 42 },
      binding: BINDING,
    });
    expect(projection.outcome).toBe("unavailable");
    expect(projection.markdown).toBeUndefined();
  });

  it("measures Markdown against the negotiated body bound only when it can carry one", () => {
    const markdown = "x".repeat(100);
    const envelope = stored(`<div data-type="document"><p>${markdown}</p></div>`);
    // A body bound below the Markdown puts it over budget...
    expect(
      projectStoredContent({ envelope, binding: BINDING, bodyMarkdownBytes: 50 }).outcome,
    ).toBe("oversize");
    // ...and one above it does not.
    expect(
      projectStoredContent({ envelope, binding: BINDING, bodyMarkdownBytes: 10_000 }).outcome,
    ).toBe("strict");
  });
});
