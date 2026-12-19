/**
 * C4d-3a — the carried fold record and the step-by-span fold.
 *
 * No worker here. The driver scans the body, folds one span at a time through a
 * clone-safe record, and must answer exactly as the whole and chunked decodes
 * do: document, strict Markdown, refusal reason and `retried`. The one
 * deliberate difference is the legacy step-5 whole-document `mintText` retry;
 * the span path refuses from the aggregate, and the only case that could differ
 * is unreachable at today's constants.
 */

import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import {
  compareChunkedProjection,
  configureOpaquePlaceholderKeyBytes,
  createNativeFoldRecord,
  decodeNoteDocumentNative,
  decodeNoteDocumentNativeBySpan,
  decodeNoteDocumentNativeChunked,
  foldNativeSpan,
  mergeNativeSpanFaults,
  NoteDocumentNativeError,
  startNativeSpanScan,
  type NativeChunkedDecodeOptions,
  type NativeNoteBinding,
  type NativeSpanScanResult,
} from "../src/core/note-document-native.js";
import {
  MAX_NOTE_DOCUMENT_BLOCKS,
  MAX_NOTE_DOCUMENT_BLOCK_BYTES,
  noteDocumentDocumentBytes,
  validateNoteDocument,
  type NoteBlock,
  type NoteDocumentV1,
} from "../src/core/note-document.js";
import { NOTE_DOCUMENT_MARKDOWN_HEADER as HEADER } from "../src/core/note-document-markdown.js";
import { serializeNoteDocumentMarkdown } from "../src/core/note-document-markdown.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";

configureOpaquePlaceholderKeyBytes(Buffer.alloc(32, 9));

const binding: NativeNoteBinding = { noteId: "span-fold", revision: "rev_span_fold" };
const wrapText = (body: string): string => `<div data-type="document">${body}</div>`;
const wrap = (body: string): unknown => ({ type: "tiptap" as const, data: wrapText(body) });
const envelope = (data: string): unknown => ({ type: "tiptap" as const, data });
const print = (value: unknown): string => JSON.stringify(value);
const budgets: readonly number[] = [1, 2, 3, 7, Number.POSITIVE_INFINITY];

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
  () =>
    `<ul class="checklist" data-title="Nookbridge Tasks"><li class="checklist--item"><p>one</p></li></ul>`,
  () => `<p></p>`,
];

const documentBody = Array.from({ length: 12 }, () => shapes.map((make) => make()).join("")).join(
  "",
);

const body = [
  "<h1>Title</h1>",
  "<p>First paragraph with a <strong>mark</strong>.</p>",
  "<ul><li><p>one</p></li><li><p>two</p></li></ul>",
  "<blockquote><p>quoted</p></blockquote>",
  "<pre><code>const a = 1;</code></pre>",
  "<hr>",
  "<p>Tail paragraph.</p>",
].join("");

const parityBodies: readonly string[] = [
  documentBody,
  wrapText(body),
  body,
  wrapText(`\n ${body}`),
  body.replaceAll("</p>", "</p>\n"),
  "<p>a</p><p>b</p><p>c</p>",
  wrapText(
    "<p>lead</p><ul><li><p>one</p></li></ul><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>",
  ),
  wrapText("<blockquote><p>q</p></blockquote><pre><code>x = 1;</code></pre><hr><h2>t</h2>"),
  '<div class="note" data-type="document"><p>a</p><p>b</p></div>',
  wrapText("<hr><hr>"),
  // An opaque list region, so preservedTaskLists is not vacuously zero.
  wrapText('<ul class="checklist simple-checklist"><li><p>x</p></li></ul><p>after</p>'),
];

const refusing: readonly string[] = [
  wrapText("<p>unclosed"),
  wrapText("<p>a</p></p>"),
  '<div onclick="x">a</div>',
  wrapText('<p><img src="javascript:alert(1)"></p>'),
  "<table><p>foster</p></table>",
  "<p>a</p>\u0007",
  wrapText('<a href="x"><a href="y">nested</a></a>'),
  "<li>orphan</li>",
  "<p>a",
  '<div data-type="document"><p>a</p>',
  "x<p>a</p>",
  "<p>a</p>x",
  wrapText("x<p>a</p>"),
  wrapText("<p>a</p>x"),
  wrapText("hello"),
  "<p>a</p>\r\n<script></script>",
  "<li>x</li>\r\n",
  "<ul><li>a</li><ul><li>b</li></ul></ul>\r\n",
];

const edgeBodies: readonly string[] = [
  "",
  "   ",
  "&nbsp;",
  '<div data-type="document"></div>',
  "<!-- c -->",
  '<div data-type="document" foo="1"></div>',
];

const tallPreserved = () => `<h4><span style="color:red">${"note ".repeat(800)}</span></h4>`;
const oversizedCallout = () =>
  `<div data-type="callout" data-variant="info">${`<p>${"word ".repeat(1400)}</p>`.repeat(9)}${tallPreserved().repeat(3)}</div>`;
const retrySource = () =>
  `<p>before</p>${tallPreserved()}<p>between</p>${oversizedCallout()}<p>after</p>${tallPreserved()}`;

const whole = (source: unknown) => decodeNoteDocumentNative(source, binding);
const chunked = (source: unknown, options: NativeChunkedDecodeOptions) =>
  decodeNoteDocumentNativeChunked(source, binding, options);
const bySpan = (source: unknown, options: NativeChunkedDecodeOptions) =>
  decodeNoteDocumentNativeBySpan(source, binding, options);

const reasonOf = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof NoteDocumentNativeError ? error.reason : "unexpected";
  }
};

/** The scan result with its deferred fault left in the result, not settled. */
function scanOf(html: string, budget: number): NativeSpanScanResult {
  const scan = startNativeSpanScan(html, budget);
  while (!scan.step(1));
  return scan.take();
}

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

function joinPieces(pieces: readonly (string | undefined)[]): string {
  return pieces.map((piece) => `${piece!.replace(/\n+$/, "")}\n`).join("");
}

describe("span-by-span decode", () => {
  it("equals the whole and chunked decodes at every budget", () => {
    for (const source of [...parityBodies, ...edgeBodies, ...refusing]) {
      const env = envelope(source);
      const expected = reasonOf(() => whole(env));
      // The census's own counting, on the same note and whole document. This is
      // a separate implementation from the span fold's accumulator.
      const census =
        expected === undefined ? projectStoredContent({ envelope: env, binding }) : undefined;
      if (source.includes("simple-checklist")) {
        expect(census!.preservedTaskLists, `${source}: opaque list fixture`).toBeGreaterThan(0);
      }
      for (const spanTokens of budgets) {
        const label = `${source.slice(0, 24)} @${spanTokens}`;
        expect(
          reasonOf(() => chunked(env, { spanTokens })),
          `chunked ${label}`,
        ).toBe(expected);
        expect(
          reasonOf(() => bySpan(env, { spanTokens })),
          `bySpan ${label}`,
        ).toBe(expected);
        if (expected !== undefined) continue;
        const reference = whole(env).document;
        const run = bySpan(env, { spanTokens });
        expect(print(run.document), label).toBe(print(reference));
        expect(serializeNoteDocumentMarkdown(run.document), label).toBe(
          serializeNoteDocumentMarkdown(reference),
        );
        expect(run.retried, label).toBe(
          compareChunkedProjection(env, binding, { spanTokens }).retried,
        );
        expect(run.record.ordinal, `${label}: ordinal is the payload count`).toBe(
          tokensOf(run.document).length,
        );
        expect(run.record.preservedBlocks, `${label}: census preserved blocks`).toBe(
          census!.preservedBlocks,
        );
        expect(run.record.preservedTaskLists, `${label}: census preserved task lists`).toBe(
          census!.preservedTaskLists,
        );
        expect(run.record.blockCount, `${label}: block count`).toBe(run.document.blocks.length);
        expect(run.record.blockBytes, `${label}: validator document bytes`).toBe(
          noteDocumentDocumentBytes(run.document.blocks),
        );
        expect(joinPieces(run.pieces), `${label}: C0 join`).toBe(
          serializeNoteDocumentMarkdown(run.document).slice(HEADER.length),
        );
      }
    }
  });

  it("carries a plain record that round-trips through structuredClone", () => {
    const source = wrapText(body);
    const scan = scanOf(source, 2);
    let record = createNativeFoldRecord();
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(globalThis.structuredClone(record)).toEqual(record);
    const blocks: NoteBlock[] = [];
    const pieces: Array<string | undefined> = [];
    for (let index = 0; index < scan.spans.length; index += 1) {
      // Every span receives a clone, as a worker job would; the result must not
      // depend on holding the same object across steps.
      const incoming = globalThis.structuredClone(record);
      expect(incoming).toEqual(record);
      const folded = foldNativeSpan(source, scan, index, incoming, binding);
      expect(Object.getPrototypeOf(folded.record)).toBe(Object.prototype);
      blocks.push(...folded.blocks);
      pieces.push(folded.markdown);
      record = globalThis.structuredClone(folded.record);
    }
    const assembled: NoteDocumentV1 = { version: 1, blocks };
    const reference = bySpan(envelope(source), { spanTokens: 2 });
    expect(print(assembled)).toBe(print(reference.document));
    expect(record).toEqual(reference.record);
    expect(joinPieces(pieces)).toBe(
      serializeNoteDocumentMarkdown(reference.document).slice(HEADER.length),
    );
  });

  it("keeps the opaque ordinal continuous across spans", () => {
    const env = wrap("<hr><hr>");
    const wholeTokens = tokensOf(whole(env).document);
    expect(wholeTokens).toHaveLength(2);
    expect(new Set(wholeTokens).size).toBe(2);
    for (const spanTokens of budgets) {
      const run = bySpan(env, { spanTokens });
      expect(tokensOf(run.document), `@${spanTokens}`).toEqual(wholeTokens);
      expect(run.record.ordinal, `@${spanTokens}`).toBe(2);
    }
  });

  it("folds a span from the container tag plus its own bytes exactly", () => {
    // C4d-3b's transport decision: a span job receives the container's opening
    // tag, the span's bytes, and a rebased one-span scan. The fold must be the
    // same as the full-body fold for every span of every source.
    const sources: readonly string[] = [
      wrapText(body),
      wrapText(`\n ${body}`),
      body,
      "<p>a</p><p>b</p><p>c</p>",
      wrapText("<hr><hr>"),
      '<div class="note" data-type="document"><p>a</p><p>b</p></div>',
    ];
    for (const source of sources) {
      for (const spanTokens of budgets) {
        const scan = scanOf(source, spanTokens);
        let record = createNativeFoldRecord();
        for (let index = 0; index < scan.spans.length; index += 1) {
          const span = scan.spans[index]!;
          const open =
            scan.container === undefined
              ? ""
              : source.slice(scan.container.start, scan.container.openEnd);
          const bytes = source.slice(span.start, span.end);
          const localBody = open + bytes;
          const localScan: NativeSpanScanResult = {
            container:
              scan.container === undefined ? undefined : { start: 0, openEnd: open.length },
            spans: [{ ...span, start: open.length, end: open.length + bytes.length }],
            deferred: undefined,
          };
          const label = `${source.slice(0, 18)} @${spanTokens} span ${index}`;
          const full = foldNativeSpan(source, scan, index, record, binding);
          const local = foldNativeSpan(localBody, localScan, 0, record, binding);
          expect(local.blocks, label).toEqual(full.blocks);
          expect(local.markdown, label).toBe(full.markdown);
          expect(local.record, label).toEqual(full.record);
          expect(local.deferred, label).toBe(full.deferred);
          record = full.record;
        }
      }
    }
  });

  it("merges faults by span index, not arrival, with the scan first", () => {
    const outOfOrder = new Map<number, "attr_unrecognised" | "dir_unrecognised">();
    outOfOrder.set(2, "attr_unrecognised");
    outOfOrder.set(0, "dir_unrecognised");
    outOfOrder.set(1, "attr_unrecognised");
    // Same severity: the lowest index wins even though it was inserted last.
    expect(mergeNativeSpanFaults(undefined, outOfOrder)).toBe("dir_unrecognised");
    // The scan's copy is always first.
    expect(mergeNativeSpanFaults("crlf_line_ending", outOfOrder)).toBe("crlf_line_ending");

    // The driver agrees on the real bodies: the CRLF is outside every span; the
    // two range faults are the same severity and the first wins.
    expect(
      reasonOf(() => bySpan(envelope(wrapText('\r\n<p dir="x">a</p>')), { spanTokens: 1 })),
    ).toBe("crlf_line_ending");
    expect(
      reasonOf(() =>
        bySpan(envelope(wrapText('<p dir="x">a</p><p data-x="1" foo="2">b</p>')), {
          spanTokens: 1,
        }),
      ),
    ).toBe("dir_unrecognised");
  });

  it("decodes the former retry fixture inside its span without a retry", () => {
    // At the 1 MiB first-step caps nothing in this fixture trips a bound,
    // so for this fixture no span re-folds: every budget agrees with the
    // whole decode and reports `retried: false`. (Retry success with a
    // tuned fixture is the next test.)
    const source = retrySource();
    const env = envelope(source);
    const reference = whole(env).document;
    const referenceTokens = tokensOf(reference);
    const callout = reference.blocks.find((block) => block.type === "callout");
    expect(callout).toBeDefined();
    expect(
      opaqueTexts({ version: 1, blocks: callout!.type === "callout" ? callout!.blocks : [] }).some(
        (text) => text !== undefined,
      ),
    ).toBe(true);
    const outside = reference.blocks
      .filter((block) => block !== callout)
      .flatMap((block) => opaqueTexts({ version: 1, blocks: [block] }));
    expect(outside.length).toBeGreaterThan(0);
    expect(outside.every((text) => text !== undefined)).toBe(true);
    for (const spanTokens of budgets) {
      const run = bySpan(env, { spanTokens });
      expect(print(run.document), `@${spanTokens}`).toBe(print(reference));
      expect(tokensOf(run.document), `@${spanTokens}`).toEqual(referenceTokens);
      expect(run.retried, `@${spanTokens}`).toBe(false);
      expect(compareChunkedProjection(env, binding, { spanTokens }).retried).toBe(false);
    }
  });

  it("retries a container that trips its own bound inside its span", () => {
    // The tuned list fixture from native-chunked-decode: at the raised caps
    // the retry is reachable when a container's serialized form crosses its
    // block cap only with its minted text included.
    const listCallout =
      `<div data-type="callout" data-variant="info">` +
      `<ul>${"<li>x</li>".repeat(310_500)}</ul>${tallPreserved().repeat(3)}</div>`;
    const source = `<p>before</p>${tallPreserved()}<p>between</p>${listCallout}<p>after</p>${tallPreserved()}`;
    const env = envelope(source);
    const reference = whole(env).document;
    for (const spanTokens of [128, Number.POSITIVE_INFINITY]) {
      const run = bySpan(env, { spanTokens });
      expect(print(run.document), `@${spanTokens}`).toBe(print(reference));
      expect(run.retried, `@${spanTokens}`).toBe(true);
      expect(compareChunkedProjection(env, binding, { spanTokens }).retried).toBe(true);
    }
  }, 60_000);

  it("refuses a document-wide bound from the decode bound, identically", () => {
    // One block over the count cap is over the decode JSON bound first
    // (262,145 × `<p>x</p>` = 2,097,160 B of data), so the refusal every
    // path agrees on is the prologue's `document_too_large`; the aggregate
    // count check behind it is unreachable from a stored body at these
    // constants (the validator-level check is the next test).
    const source = Array.from({ length: MAX_NOTE_DOCUMENT_BLOCKS + 1 }, () => "<p>x</p>").join("");
    const env = envelope(source);
    expect(reasonOf(() => whole(env))).toBe("document_too_large");
    expect(reasonOf(() => chunked(env, { spanTokens: 128 }))).toBe("document_too_large");
    expect(reasonOf(() => bySpan(env, { spanTokens: 128 }))).toBe("document_too_large");
    expect(compareChunkedProjection(env, binding, { spanTokens: 128 }).retried).toBe(false);
  });

  it("states why the step-5 rescue case is unreachable at today's constants", () => {
    // The whole decode's document-wide retry could only rescue a total byte
    // bound. The total bound is this many bytes, far beyond the body bound the
    // decoder can accept, so no stored body can reach it.
    expect(MAX_NOTE_DOCUMENT_BLOCKS * MAX_NOTE_DOCUMENT_BLOCK_BYTES).toBeGreaterThan(262_144 * 8);
    expect(() =>
      validateNoteDocument({
        version: 1,
        blocks: Array.from({ length: MAX_NOTE_DOCUMENT_BLOCKS + 1 }, () => ({
          type: "paragraph",
          inlines: [],
        })),
      } as NoteDocumentV1),
    ).toThrow();
  });
});
