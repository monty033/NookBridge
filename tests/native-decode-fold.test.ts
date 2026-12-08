/**
 * C2 — the decoder as a fold.
 *
 * A decode is a fold over consecutive spans of whole top-level nodes. The
 * carried state (text budget, minted payloads, per-block records, the worst
 * deferred fault) lives in an explicit per-decode record rather than in module
 * globals, so a span boundary is a scheduling decision and nothing else.
 *
 * These tests pin the property the chunked reader will rely on: folding cannot
 * disagree with a single pass. Several exist because an earlier version of this
 * file passed folds that dropped carried state; the comment on each says what it
 * is there to catch.
 */

import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import {
  configureOpaquePlaceholderKeyBytes,
  decodeNoteDocumentNative,
  NoteDocumentNativeError,
  serializeNoteDocumentNative,
  type NativeNoteBinding,
} from "../src/core/note-document-native.js";
import { serializeNoteDocumentMarkdown } from "../src/core/note-document-markdown.js";
import {
  MAX_NOTE_DOCUMENT_BLOCK_BYTES,
  validateNoteDocument,
  type NoteDocumentV1,
} from "../src/core/note-document.js";

// A fixed minting key so the opaque tokens a fold produces are absolute
// values a test can pin; a reset between spans shifts them.
configureOpaquePlaceholderKeyBytes(Buffer.alloc(32, 7));

const binding: NativeNoteBinding = { noteId: "fold-fixture", revision: "rev_fold" };
const wrap = (body: string): unknown => ({
  type: "tiptap" as const,
  data: `<div data-type="document">${body}</div>`,
});

/** Shapes chosen so a span boundary can land next to every kind of block. */
const shapes: readonly (() => string)[] = [
  () => `<p>plain paragraph with "quotes" and an em dash — ünïcode</p>`,
  () => `<h2>heading</h2>`,
  () =>
    `<p><strong>bold</strong> and <em>italic</em> and <a href="https://example.test/x">link</a></p>`,
  () => `<ul><li><p>first</p></li><li><p>second</p></li></ul>`,
  () => `<ol><li data-checked="true"><p>done</p></li><li><p>todo</p></li></ol>`,
  () => `<blockquote><p>quoted</p></blockquote>`,
  () => `<pre><code>const x = 1;</code></pre>`,
  () => `<h4><span style="color:red">region text</span></h4>`,
  // A titled task list at top level decodes as a task list; the same element
  // one level down is preserved. A span that passed `topLevel: false` would
  // turn this block opaque partway through the document.
  () =>
    `<ul class="checklist" data-title="Nookbridge Tasks"><li class="checklist--item"><p>one</p></li></ul>`,
  () => `<p></p>`,
];

/** Twelve repetitions of the ten shapes: 120 whole top-level nodes. */
const html = Array.from({ length: 12 }, () => shapes.map((make) => make()).join("")).join("");

const tallPreserved = () => `<h4><span style="color:red">${"note ".repeat(800)}</span></h4>`;

/** A callout whose own byte cap is reached by its children's text. */
const oversizedCallout = () =>
  `<div data-type="callout" data-variant="info">${`<p>${"word ".repeat(1400)}</p>`.repeat(9)}${tallPreserved().repeat(3)}</div>`;

/** The same layout, small enough that the mintText retry does not fire. */
const noRetryFixture = () =>
  `<p>before</p>${tallPreserved()}<p>between</p><div data-type="callout" data-variant="info"><p>short</p>${tallPreserved().repeat(3)}</div><p>after</p>${tallPreserved()}`;

const whole = (source: string) => decodeNoteDocumentNative(wrap(source), binding);
const folded = (source: string, spanNodes: number) =>
  decodeNoteDocumentNative(wrap(source), binding, spanNodes);
const print = (value: unknown) => JSON.stringify(value);

describe("decoder fold", () => {
  it("produces the same document at every span size", () => {
    // Sizes include both sides of the one-span shortcut, which triggers at 120.
    const reference = whole(html);
    for (const span of [1, 2, 3, 5, 7, 16, 53, 54, 107, 108, 119, 120, 121]) {
      const run = folded(html, span);
      expect(print(run.document), `span ${span}`).toBe(print(reference.document));
      expect(serializeNoteDocumentMarkdown(run.document), `markdown at span ${span}`).toBe(
        serializeNoteDocumentMarkdown(reference.document),
      );
    }
  });

  it("uses the carried records and payloads when the document is edited", () => {
    // An unedited rewrite returns the original bytes without consulting the
    // payloads or the block records, so only an edit makes the carried state
    // observable. A fold that lost either one cannot place the edit.
    const reference = whole(html);
    const referenceEdit = rewriteEdit(reference);
    for (const span of [1, 3, 8, 53, 107]) {
      expect(rewriteEdit(folded(html, span)), `span ${span}`).toBe(referenceEdit);
    }
  });

  it("stops minting text at the same point when the budget runs out", () => {
    // The budget is document-wide and carried across spans. Each region is large
    // enough that the budget binds partway through, so a fold that reset it per
    // span would keep minting text to the end and differ here.
    const region = (n: number) =>
      `<h4><span style="color:red">region ${n} ${"word ".repeat(300)}</span></h4>`;
    const source = Array.from({ length: 12 }, (_, i) => region(i)).join("");
    const reference = whole(source);
    // The fixture is only worth anything if the budget runs out partway: the
    // first region carries its text, the last one does not.
    const charged = opaqueTexts(reference.document);
    expect(charged[0], "first region must carry text").toBeTypeOf("string");
    expect(charged[charged.length - 1], "last region must be reference-only").toBeUndefined();
    for (const span of [1, 2, 4, 7, 13]) {
      expect(print(folded(source, span).document), `span ${span}`).toBe(print(reference.document));
    }
  });

  it("refolds identically when the mintText retry fires", () => {
    // A callout whose own byte cap is reached by its children's text: the decode
    // succeeds only on a second attempt, and that attempt re-folds the offending
    // block alone with its text left out. Blocks on both sides make the spans
    // real, and the edit and the pinned tokens make the retry's ordinal handling
    // observable — comparing the fold with the whole decode alone would let a
    // retry that re-minted from a reset counter agree with itself.
    const callout = oversizedCallout();
    expect(Buffer.byteLength(callout, "utf8")).toBeGreaterThan(MAX_NOTE_DOCUMENT_BLOCK_BYTES);
    const source = `<p>before</p>${tallPreserved()}<p>between</p>${callout}<p>after</p>${tallPreserved()}`;
    const reference = whole(source);
    expect(() => validateNoteDocument(reference.document)).not.toThrow();
    // The fixture is only worth anything if the retry actually fires: the
    // preserved regions inside the callout must be reference-only, while the
    // same layout without the oversized callout keeps its text. The regions
    // outside the callout are not re-decoded, so they keep the text they minted
    // on the first fold.
    const calloutBlock = reference.document.blocks.find((block) => block.type === "callout");
    expect(calloutBlock, "callout present").toBeDefined();
    const insideCallout = opaqueTexts({
      version: 1,
      blocks: calloutBlock!.type === "callout" ? calloutBlock!.blocks : [],
    } as NoteDocumentV1);
    expect(insideCallout.length, "preserved regions inside the callout").toBeGreaterThan(0);
    expect(
      insideCallout.every((text) => text === undefined),
      "the offending block loses its text",
    ).toBe(true);
    const outsideCallout = reference.document.blocks
      .filter((block) => block !== calloutBlock)
      .flatMap((block) => opaqueTexts({ version: 1, blocks: [block] } as NoteDocumentV1));
    expect(outsideCallout.length, "preserved regions outside the retried block").toBeGreaterThan(0);
    expect(
      outsideCallout.every((text) => text !== undefined),
      "every block outside the retried one keeps its text",
    ).toBe(true);
    expect(opaqueTexts(whole(noRetryFixture()).document).some((text) => text !== undefined)).toBe(
      true,
    );
    // The re-decoded block starts at the ordinal it started at before, so the
    // same layout without the oversized callout produces the same tokens. If the
    // retry re-minted from a reset counter, these would be shifted.
    const referenceTokens = tokensOf(whole(noRetryFixture()).document);
    expect(tokensOf(reference.document), "retry must not shift the tokens").toEqual(
      referenceTokens,
    );
    const referenceEdit = rewriteEdit(reference);
    for (const span of [1, 2, 4]) {
      const run = folded(source, span);
      expect(print(run.document), `span ${span}`).toBe(print(reference.document));
      expect(tokensOf(run.document), `tokens at span ${span}`).toEqual(referenceTokens);
      expect(rewriteEdit(run), `edit at span ${span}`).toBe(referenceEdit);
    }
  });

  it("throws the same deferred fault at every span size", () => {
    // `stray text` inside a list is deferred while the markup is parsed, before
    // the fold starts, and the worst deferred fault decides the class at the end.
    // What this pins is that folding never clears or replaces a fault the parser
    // recorded.
    const faulty = `${shapes.map((make) => make()).join("")}<ul>stray text<li>x</li></ul><p>after</p>`;
    const reasons = new Set<string | undefined>();
    for (const span of [undefined, 1, 2, 5, 100]) {
      try {
        decodeNoteDocumentNative(wrap(faulty), binding, span);
        reasons.add("no-throw");
      } catch (error) {
        expect(error).toBeInstanceOf(NoteDocumentNativeError);
        reasons.add((error as NoteDocumentNativeError).reason);
      }
    }
    expect([...reasons]).toEqual(["stray_text_in_container"]);
  });

  it("keeps a fault raised in the middle of the walk", () => {
    // A duplicate mark is not a parse-time fault: the parser accepts it and the
    // walk raises it while decoding. It is placed first in one fixture and last
    // in the other, so both a reset before a span and one after it lose the
    // fault, rather than only one of the two placements being covered.
    const doubled = `<p><b><strong>doubled</strong></b></p>`;
    const shapesHtml = shapes.map((make) => make()).join("");
    for (const faulty of [`${doubled}${shapesHtml}`, `${shapesHtml}${doubled}`]) {
      const reasons = new Set<string | undefined>();
      for (const span of [undefined, 1, 2, 5, 100]) {
        try {
          decodeNoteDocumentNative(wrap(faulty), binding, span);
          reasons.add("no-throw");
        } catch (error) {
          expect(error).toBeInstanceOf(NoteDocumentNativeError);
          reasons.add((error as NoteDocumentNativeError).reason);
        }
      }
      expect([...reasons]).toEqual(["duplicate_mark"]);
    }
  });

  it("leaves no decode installed after one throws", () => {
    // The session is installed for the duration of a decode and restored in a
    // `finally`. A leaked session would still be scanning, so the serializer
    // would record the duplicate mark as a deferred fault and drop it instead of
    // throwing: the doubled mark serializes without complaint. The assertion is
    // that it throws at all, with the serializer's own reason.
    expect(() => decodeNoteDocumentNative(wrap(`<ul>stray text<li>x</li></ul>`), binding)).toThrow(
      NoteDocumentNativeError,
    );
    const clean = whole(`<p>x</p>`);
    const doubled = {
      version: 1,
      blocks: [
        {
          type: "paragraph",
          inlines: [{ text: "a", marks: ["bold", "bold"] }],
        },
      ],
    } as unknown as NoteDocumentV1;
    let reason: unknown;
    try {
      serializeNoteDocumentNative(doubled, { context: clean.context, binding });
    } catch (error) {
      reason = (error as NoteDocumentNativeError).reason;
    }
    expect(reason).toBe("duplicate_mark");
  });

  it("treats a nonsense span size as one span", () => {
    // NaN compares false against every bound, so an unguarded splitter would
    // slice the body away and decode an empty document that still validates.
    const reference = print(whole(html).document);
    for (const span of [Number.NaN, 0, -1, 2.5, Number.POSITIVE_INFINITY, 10 ** 12]) {
      expect(print(folded(html, span).document), `span ${span}`).toBe(reference);
    }
  });

  it("does not carry a fault from one decode into the next", () => {
    const faulty = `<ul>stray text<li>x</li></ul>`;
    expect(() => decodeNoteDocumentNative(wrap(faulty), binding)).toThrow(NoteDocumentNativeError);
    // A clean decode after a failed one must succeed, and the failure must still
    // be reproducible: state is per-decode, not per-module.
    expect(print(decodeNoteDocumentNative(wrap(html), binding).document)).toBe(
      print(whole(html).document),
    );
    expect(() => folded(faulty, 1)).toThrow(NoteDocumentNativeError);
  });
});

/** Every opaque region's readable text, in document order (undefined when dropped). */
function opaqueTexts(document: NoteDocumentV1): Array<string | undefined> {
  const found: Array<string | undefined> = [];
  const walk = (blocks: readonly unknown[]): void => {
    for (const block of blocks as Array<Record<string, unknown>>) {
      if (block.type === "opaque") found.push(block.text as string | undefined);
      for (const key of ["blocks", "children", "items"] as const) {
        const children = block[key];
        if (Array.isArray(children)) walk(children);
      }
    }
  };
  walk(document.blocks);
  return found;
}

/** Every opaque token in the document, in document order. */
function tokensOf(document: NoteDocumentV1): string[] {
  const found: string[] = [];
  const walk = (blocks: readonly unknown[]): void => {
    for (const block of blocks as Array<Record<string, unknown>>) {
      const sentinel = block.sentinel as { token?: unknown } | undefined;
      if (typeof sentinel?.token === "string") found.push(sentinel.token);
      for (const key of ["blocks", "children", "items"] as const) {
        const children = block[key];
        if (Array.isArray(children)) walk(children);
      }
    }
  };
  walk(document.blocks);
  return found;
}

/** Change one paragraph and rewrite, so the records and payloads are consulted. */
function rewriteEdit(decoded: ReturnType<typeof whole>): string {
  // Round-trip through JSON: the document is plain data, and this copy is the
  // edit preimage the serializer aligns against.
  const document = JSON.parse(print(decoded.document)) as NoteDocumentV1;
  const blocks = (document as unknown as { blocks: Array<Record<string, unknown>> }).blocks;
  const index = blocks.findIndex(
    (block) =>
      block.type === "paragraph" && Array.isArray(block.inlines) && block.inlines.length > 0,
  );
  if (index < 0) throw new Error("fixture has no paragraph");
  const paragraph = blocks[index]!;
  const inlines = paragraph.inlines as Array<Record<string, unknown>>;
  inlines[0] = { ...inlines[0], text: `${String(inlines[0]?.text ?? "")} edited` };
  return print(serializeNoteDocumentNative(document, { context: decoded.context, binding }));
}
