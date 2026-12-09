import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import {
  configureOpaquePlaceholderKey,
  opaquePlaceholderKeyBytes,
  configureOpaquePlaceholderKeyBytes,
} from "../src/core/note-document-native.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";
import {
  canCarryMarkdownAsBody,
  classifyNoteContentProjection,
} from "../src/service/note-content-projection.js";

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

    // The setter has to be doing the work. Without this the two equalities
    // above also pass when the live key already happened to be the right one and
    // the setter is empty.
    configureOpaquePlaceholderKey("a-key-that-is-not-the-bytes");
    expect(projectStoredContent({ envelope, binding: BINDING })).not.toEqual(onMainThread);
    configureOpaquePlaceholderKeyBytes(bytes);
    expect(projectStoredContent({ envelope, binding: BINDING })).toEqual(onMainThread);

    // And the copies are copies: mutating what the getter returned must not
    // change the live key, and mutating the array that was handed in must not
    // either.
    const handedOut = opaquePlaceholderKeyBytes();
    handedOut.fill(0);
    expect(opaquePlaceholderKeyBytes()).toEqual(bytes);
    const handedIn = Buffer.from(bytes);
    configureOpaquePlaceholderKeyBytes(handedIn);
    handedIn.fill(0);
    expect(opaquePlaceholderKeyBytes()).toEqual(bytes);

    // And a different key really is different, so the parity above is not
    // achieved by both sides ignoring the key.
    configureOpaquePlaceholderKey("a-different-key-material");
    expect(projectStoredContent({ envelope, binding: BINDING })).not.toEqual(onMainThread);

    configureOpaquePlaceholderKeyBytes(bytes);
  });

  it("refuses a key that is not the derived shape", () => {
    // A handover that failed must fail loudly: a random fallback would mint
    // tokens the main thread rejects and look like a projection bug.
    expect(() => configureOpaquePlaceholderKeyBytes(new Uint8Array(16))).toThrow(RangeError);
    expect(() =>
      configureOpaquePlaceholderKeyBytes("x".repeat(32) as unknown as Uint8Array),
    ).toThrow(TypeError);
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

  it("measures Markdown against the bound that applies, and says which one it used", () => {
    const markdown = "x".repeat(100);
    const envelope = stored(`<div data-type="document"><p>${markdown}</p></div>`);
    // A body bound below the Markdown puts it over budget...
    expect(
      projectStoredContent({ envelope, binding: BINDING, bodyMarkdownBytes: 50 }).outcome,
    ).toBe("oversize");
    // ...and one above it does not, with the projection recording that it used
    // the negotiated bound rather than the single-frame one.
    const fits = projectStoredContent({ envelope, binding: BINDING, bodyMarkdownBytes: 10_000 });
    expect(fits.outcome).toBe("strict");
    expect(fits.carriesBody).toBe(true);

    // Markdown a body cannot carry goes back to the single-frame bound even when
    // an offer was made, so the answer matches the read without `accept`. A lone
    // surrogate reaches this through the read-only fallback, which keeps it: the
    // HTML parser strips control characters but has no way to repair half of a
    // surrogate pair.
    // A one-byte offer is the discriminating case: had the projection measured
    // this Markdown against the offer it would be `oversize`, so the outcome
    // proves the bound switched rather than merely that the flag is false.
    const unpaired = projectStoredContent({
      envelope: { type: "html", data: "<p>a\ud800b</p>" },
      binding: BINDING,
      bodyMarkdownBytes: 1,
    });
    expect(unpaired.markdown).toContain("\ud800");
    expect(unpaired.carriesBody).toBe(false);
    expect(unpaired.outcome).toBe("serializer_fallback");
    // And the predicate agrees with what the projection decided.
    expect(canCarryMarkdownAsBody(unpaired.markdown as string)).toBe(false);
    expect(canCarryMarkdownAsBody("plain\ntext\twith tabs")).toBe(true);
  });

  it("projects a stored nn:// note link as a Markdown link, not a fallback", () => {
    const projection = projectStoredContent({
      envelope: stored(
        '<div data-type="document"><p>see <a href="nn://note/abc123">My Note</a></p></div>',
      ),
      binding: BINDING,
    });
    expect(projection.outcome).toBe("strict");
    expect(projection.markdown).toContain("[My Note](nn://note/abc123)");
  });

  it("keeps the decoder's reason on an unavailable envelope", () => {
    const projection = projectStoredContent({
      envelope: { type: "tiptap", data: { not: "a string" } },
      binding: BINDING,
    });
    expect(projection.outcome).toBe("unavailable");
    // The reason is what the census counts; losing it would turn a note the
    // decoder refused into an anonymous failure. `??` would hide exactly that
    // loss, so both sides are asserted: the decode's own reason, and the absence
    // of a serializer code, which can only belong to a document that decoded.
    expect(projection.reason).toBe("envelope_shape");
    expect(projection.serializationReason).toBeUndefined();
  });
});

describe("the decision order around the projection", () => {
  it("survives metadata whose getters throw", () => {
    // The census can hand over the runtime's own metadata object, and reading a
    // header field runs its getter. This step used to sit inside the guard that
    // turned such a throw into `unavailable`; a throw that escapes here fails
    // the whole census run instead of classifying one note.
    const hostile = {
      get title(): string {
        throw new Error("getter");
      },
      id: "note-1",
      revision: "rev_1",
    };
    const classification = classifyNoteContentProjection({
      requestId: "req-1",
      noteId: "note-1",
      contentRefusal: undefined,
      note: hostile,
      envelope: { type: "tiptap", data: '<div data-type="document"><p>hello</p></div>' },
    });
    expect(classification.outcome).toBe("unavailable");
    expect(classification.markdown).toBeUndefined();
    expect(classification.reason).toBeUndefined();
    expect(classification.serializationReason).toBeUndefined();

    // The case where the reason matters: a note that fell back still has a
    // decode reason, and it has to survive the preflight throwing.
    const fallback = classifyNoteContentProjection({
      requestId: "req-1",
      noteId: "note-1",
      contentRefusal: undefined,
      note: hostile,
      envelope: { type: "html", data: "<p>a\u0001b</p>" },
    });
    expect(fallback.outcome).toBe("unavailable");
    expect(fallback.reason).toBe("control_character");
    // The stage assertion alone could not fail: this catch never carries one.
    // What a wrong answer would show up as is an invented serializer code.
    expect(fallback.serializationReason).toBeUndefined();

    // The control for this fixture too: the same envelope with a plain title is a
    // fallback, so the test above fails on the getter and not on the document.
    expect(
      classifyNoteContentProjection({
        requestId: "req-1",
        noteId: "note-1",
        contentRefusal: undefined,
        note: { id: "note-1", title: "plain", revision: "rev_1" },
        envelope: { type: "html", data: "<p>a\u0001b</p>" },
      }).outcome,
    ).toBe("serializer_fallback");

    // The control: the same note with a plain title is classified normally, so
    // the test above fails on the getter and not on the fixture.
    expect(
      classifyNoteContentProjection({
        requestId: "req-1",
        noteId: "note-1",
        contentRefusal: undefined,
        note: { id: "note-1", title: "plain", revision: "rev_1" },
        envelope: { type: "tiptap", data: '<div data-type="document"><p>hello</p></div>' },
      }).outcome,
    ).toBe("strict");
  });
});
