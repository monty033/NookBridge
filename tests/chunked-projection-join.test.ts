import { describe, expect, it } from "vitest";
import type { NoteDocumentV1 } from "../src/core/note-document.js";
import {
  NOTE_DOCUMENT_MARKDOWN_HEADER as HEADER,
  parseNoteDocumentMarkdown,
  serializeNoteDocumentMarkdown as serialize,
} from "../src/core/note-document-markdown.js";

// Slice C0 of issue #337. These tests do not change any behaviour: they pin the
// rule that a note projected in ordered spans of whole top-level blocks, then
// joined, is byte-for-byte the note projected in one pass. Every other slice of
// the chunked design depends on that rule, and it has to fail loudly if the
// serializer's boundary output ever changes.

/** Serialize one span as if it were the whole note, and return its body. */
function projectSpan(document: NoteDocumentV1, blocks: NoteDocumentV1["blocks"]): string {
  const text = serialize({ ...document, blocks });
  expect(text.startsWith(HEADER)).toBe(true);
  return text.slice(HEADER.length);
}

/** The join rule: each span contributes its body with the serializer's own
 * trailing newline, and spans abut directly. No separator is invented. */
function joinSpans(pieces: string[]): string {
  return pieces.map((piece) => `${piece.replace(/\n+$/, "")}\n`).join("");
}

function spanSizes(document: NoteDocumentV1, size: number): string[] {
  const pieces: string[] = [];
  for (let index = 0; index < document.blocks.length; index += size) {
    pieces.push(projectSpan(document, document.blocks.slice(index, index + size)));
  }
  return pieces;
}

const mixed: NoteDocumentV1 = {
  version: 1,
  blocks: [
    {
      type: "paragraph",
      inlines: [{ text: "paragraph with " }, { text: "bold", marks: ["bold"] }],
    },
    { type: "heading", level: 2, inlines: [{ text: "heading" }] },
    {
      type: "bullet-list",
      items: [{ inlines: [{ text: "item a" }] }, { inlines: [{ text: "item b" }] }],
    },
    { type: "blockquote", blocks: [{ type: "paragraph", inlines: [{ text: "quote" }] }] },
    { type: "code-block", language: "ts", text: "const a = 1;\nconst b = 2;" },
    { type: "paragraph", inlines: [] },
    { type: "code-block", text: "trailing blank line inside the fence\n" },
    { type: "paragraph", inlines: [{ text: "last paragraph" }] },
  ],
};

describe("C0 chunked projection preserves the whole-note body", () => {
  it("joins spans back to the one-pass output for every span size", () => {
    const whole = serialize(mixed).slice(HEADER.length);
    for (const size of [1, 2, 3, 5, 8]) {
      expect(joinSpans(spanSizes(mixed, size))).toBe(whole);
    }
  });

  it("keeps the output parsed from the joined spans identical to the original document", () => {
    const joined = joinSpans(spanSizes(mixed, 3));
    expect(parseNoteDocumentMarkdown(HEADER + joined)).toEqual(mixed);
  });

  it("states the boundary rule: a naive blank-line join is wrong", () => {
    // If this assertion ever starts passing, the serializer stopped emitting its
    // own trailing newline and the join rule above is no longer the right one.
    const whole = serialize(mixed).slice(HEADER.length);
    const naive = spanSizes(mixed, 2).join("\n\n");
    expect(naive).not.toBe(whole);
  });

  it("treats a one-span projection as the whole note", () => {
    const whole = serialize(mixed).slice(HEADER.length);
    expect(joinSpans([projectSpan(mixed, mixed.blocks)])).toBe(whole);
  });

  it("keeps a trailing blank line inside a code fence when its span is trimmed", () => {
    const document: NoteDocumentV1 = {
      version: 1,
      blocks: [
        { type: "paragraph", inlines: [{ text: "before" }] },
        { type: "code-block", text: "line\n" },
      ],
    };
    const joined = joinSpans(spanSizes(document, 1));
    expect(joined).toBe(serialize(document).slice(HEADER.length));
    expect(parseNoteDocumentMarkdown(HEADER + joined)).toEqual(document);
  });
});
