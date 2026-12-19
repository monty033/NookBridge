import { Buffer } from "node:buffer";
import { types as utilTypes } from "node:util";

import { describe, expect, it } from "vitest";

import {
  MAX_NOTE_DOCUMENT_BLOCK_BYTES,
  NoteDocumentError,
  validateNoteDocument,
  type NoteDocumentV1,
} from "../src/core/note-document.js";

// The per-block cap is enforced with a length-only walk that caches each object's
// canonical length. These tests pin it to the arithmetic it replaced — the byte
// length of the deterministic serialisation — on the shapes where a wrong
// implementation would still look right: multibyte text, a number field, a
// boolean field, an aliased object, and a nested container whose length is decided
// from an already-measured child.
//
// Both directions are checked at every boundary, because the two failures differ:
// an overcount refuses a note that fits, an undercount admits one that does not.
// A test that only asserts acceptance would pass an implementation returning zero.

/** The production check, copied: a plain record is not a Proxy and has an
 * `Object.prototype` or `null` prototype. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || utilTypes.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The serialiser the cap is defined against, verbatim. */
function referenceStableStringify(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "0";
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ",";
      out += referenceStableStringify(value[i]);
    }
    return out + "]";
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort();
    let out = "{";
    let first = true;
    for (const key of keys) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry === undefined) continue;
      if (!first) out += ",";
      first = false;
      out += JSON.stringify(key) + ":" + referenceStableStringify(entry);
    }
    return out + "}";
  }
  return "null";
}

const referenceBlockBytes = (block: unknown) =>
  Buffer.byteLength(referenceStableStringify(block), "utf8");

const paragraph = (text: string) => ({ type: "paragraph" as const, inlines: [{ text }] });

function verdict(block: unknown): "accepted" | "oversize_block" {
  const document = { version: 1 as const, blocks: [block] } as NoteDocumentV1;
  try {
    validateNoteDocument(document);
    return "accepted";
  } catch (error) {
    expect(error).toBeInstanceOf(NoteDocumentError);
    // A boundary probe must fail on the block cap itself. Any other refusal means
    // the probe was badly built and would prove nothing about byte accounting.
    expect((error as NoteDocumentError).code).toBe("oversize_block");
    return "oversize_block";
  }
}

/** A container holding the probe blocks plus ASCII padding, sized so the whole
 * container's serialised length is exactly the cap plus `extra`.
 *
 * The padding is whole paragraphs (the inline cap forbids one giant one), and the
 * last one is the only variable: its length is solved so the container lands on
 * the requested byte, not near it. */
function containerOf(blocks: unknown[], extra: number): unknown {
  const target = MAX_NOTE_DOCUMENT_BLOCK_BYTES + extra;
  // Pad paragraphs are 100,000 chars: at the 8 MiB block cap (4 MiB second
  // step) the solver needs ~84 pads, so the loop guard sits well above that.
  const PAD = 100_000;
  const withPads = (fullPads: number, tailLength: number) => ({
    type: "blockquote",
    blocks: [
      ...blocks,
      ...Array.from({ length: fullPads }, () => paragraph("a".repeat(PAD))),
      paragraph("a".repeat(tailLength)),
    ],
  });

  let fullPads = 0;
  for (;;) {
    // With a zero-length tail the container is at some length; one ASCII byte per
    // tail character moves it up one byte at a time, so the tail solves the rest.
    const tailLength = target - referenceBlockBytes(withPads(fullPads, 0));
    if (tailLength > 0 && tailLength <= PAD) return withPads(fullPads, tailLength);
    fullPads += 1;
    expect(fullPads).toBeLessThan(120);
  }
}

const shared = paragraph("a node that appears three times");

const probes: Array<[string, unknown[]]> = [
  ["multibyte text", [paragraph("日本語のテキストです。".repeat(8))]],
  ["emoji", [paragraph("ship it 🚀🎉🚀 and again")]],
  ["a lone surrogate", [paragraph("\uD800")]],
  ["a number field", [{ type: "heading", level: 3, inlines: [{ text: "heading" }] }]],
  [
    "a boolean field",
    [
      {
        type: "task-list",
        items: [
          { checked: true, inlines: [{ text: "done" }], children: [] },
          { checked: true, inlines: [{ text: "also done" }], children: [] },
          { checked: false, inlines: [{ text: "todo" }], children: [] },
        ],
      },
    ],
  ],
  [
    "a nested container",
    [{ type: "blockquote", blocks: [{ type: "blockquote", blocks: [paragraph("deep")] }] }],
  ],
  ["an aliased node", [shared, shared, shared]],
  [
    // The in-tree decoders never produce these values, but the validator accepts
    // unknown keys on most blocks, so they can reach the accounting: a
    // null-prototype object, numeric edge cases, and escaped text.
    "unknown-key values",
    [
      {
        type: "paragraph",
        inlines: [{ text: 'quotes " backslash \\ tab \t' }],
        extra: [{ a: 1 }, null, 1e21, -0, 0.1, [], {}, "x"],
      },
    ],
  ],
];

describe("per-block byte accounting matches the deterministic serialiser", () => {
  it.each(probes)("flips at the exact byte for %s", (_label, blocks) => {
    const atCap = containerOf(blocks, 0);
    expect(referenceBlockBytes(atCap)).toBe(MAX_NOTE_DOCUMENT_BLOCK_BYTES);
    expect(verdict(atCap)).toBe("accepted");

    const oneByteOver = containerOf(blocks, 1);
    expect(referenceBlockBytes(oneByteOver)).toBe(MAX_NOTE_DOCUMENT_BLOCK_BYTES + 1);
    expect(verdict(oneByteOver)).toBe("oversize_block");
  });

  it("accepts blocks far below the cap", () => {
    for (const [, blocks] of probes) {
      for (const block of blocks) {
        expect(referenceBlockBytes(block)).toBeLessThan(MAX_NOTE_DOCUMENT_BLOCK_BYTES);
        expect(verdict(block)).toBe("accepted");
      }
    }
  });

  it("agrees with the reference on a list that crosses the cap", () => {
    const listOf = (count: number) => ({
      type: "bullet-list",
      items: Array.from({ length: count }, (_, i) => ({
        inlines: [{ text: `${i}:${"x".repeat(7000)}` }],
      })),
    });
    let count = 1;
    while (referenceBlockBytes(listOf(count)) <= MAX_NOTE_DOCUMENT_BLOCK_BYTES) count += 1;

    expect(verdict(listOf(count - 1))).toBe("accepted");
    expect(verdict(listOf(count))).toBe("oversize_block");
  });

  it("re-measures an object that a caller mutates between validations", () => {
    // The container sits exactly on the cap, so one more byte must tip it over —
    // and the only check that can catch it is the one whose answer was cached a
    // moment ago, during an earlier validation.
    const atCap = containerOf([paragraph("cache")], 0) as unknown as {
      blocks: Array<{ inlines?: Array<{ text: string }> }>;
    };
    const document = { version: 1 as const, blocks: [atCap] } as unknown as NoteDocumentV1;
    validateNoteDocument(document);

    const lastPad = atCap.blocks[atCap.blocks.length - 1];
    const inline = lastPad?.inlines?.[0];
    if (!inline) throw new Error("the padding paragraph is missing");
    inline.text += "a";

    expect(() => validateNoteDocument(document)).toThrow(
      expect.objectContaining({ code: "oversize_block" }),
    );
  });
});
