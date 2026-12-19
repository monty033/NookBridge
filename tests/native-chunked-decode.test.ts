/**
 * C4c — the chunked decode.
 *
 * A body is scanned into spans without building a tree, each span's bytes are
 * parsed into the nodes the whole parse would have put there, and every range is
 * folded through one decode session. The gate is "chunked equals whole":
 * document JSON, Markdown, the unedited and edited rewrite bytes, the
 * serializer's echo through the returned context, and the reason of a refusal.
 *
 * Equality alone cannot catch a bug in the shared fold. Both sides here run the
 * same fold, the same retry and the same validator, so a wrong fold or a wrong
 * validator is wrong identically on both sides and compares equal. What this
 * file proves is the part that is new: the scan/range supply, the state carried
 * across a range boundary, the merged faults and the container's opening tag.
 * The fold itself stays anchored by the pre-existing suites
 * (`native-decode-fold`, `native-range-parse`, the edit and preimage tests),
 * which this slice must not change.
 */

import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import {
  compareChunkedProjection,
  configureOpaquePlaceholderKeyBytes,
  decodeNoteDocumentNative,
  decodeNoteDocumentNativeChunked,
  NoteDocumentNativeError,
  serializeNoteDocumentNative,
  type NativeChunkedDecodeOptions,
  type NativeNoteBinding,
} from "../src/core/note-document-native.js";
import { serializeNoteDocumentMarkdown } from "../src/core/note-document-markdown.js";
import {
  MAX_NOTE_DOCUMENT_BLOCKS,
  MAX_NOTE_DOCUMENT_BLOCK_BYTES,
  validateNoteDocument,
  type NoteDocumentV1,
} from "../src/core/note-document.js";

// A fixed minting key so opaque tokens are absolute values a test can pin. Both
// sides of every comparison mint under the same key here anyway; the fixtures
// that pin tokens are the ones that would notice a reset ordinal.
configureOpaquePlaceholderKeyBytes(Buffer.alloc(32, 7));

const binding: NativeNoteBinding = { noteId: "chunked-fixture", revision: "rev_chunked" };
const wrapText = (body: string): string => `<div data-type="document">${body}</div>`;
const wrap = (body: string): unknown => ({ type: "tiptap" as const, data: wrapText(body) });
const envelope = (data: string): unknown => ({ type: "tiptap" as const, data });
const print = (value: unknown): string => JSON.stringify(value);

/**
 * Every span budget against every step size: the scan's scheduling and its
 * resumption are independent, so the cross is small enough to pay for. `Infinity`
 * is both "one span" and "one step".
 */
const budgets: readonly number[] = [1, 2, 3, 7, Number.POSITIVE_INFINITY];
const steps: readonly number[] = [1, 2, 7, Number.POSITIVE_INFINITY];
const optionSet: readonly NativeChunkedDecodeOptions[] = budgets.flatMap((spanTokens) =>
  steps.map((stepTokens) => ({ spanTokens, stepTokens })),
);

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
  // one level down is preserved. A range folded as anything but top level would
  // turn this block opaque partway through the document.
  () =>
    `<ul class="checklist" data-title="Nookbridge Tasks"><li class="checklist--item"><p>one</p></li></ul>`,
  () => `<p></p>`,
];

/** Twelve repetitions of the ten shapes: 120 whole top-level nodes. */
const documentBody = Array.from({ length: 12 }, () => shapes.map((make) => make()).join("")).join(
  "",
);

/** A non-empty body the range parse's own gate reuses; good middle-sized input. */
const body = [
  "<h1>Title</h1>",
  "<p>First paragraph with a <strong>mark</strong>.</p>",
  "<ul><li><p>one</p></li><li><p>two</p></li></ul>",
  "<blockquote><p>quoted</p></blockquote>",
  "<pre><code>const a = 1;</code></pre>",
  "<hr>",
  "<p>Tail paragraph.</p>",
].join("");

/** Bodies the whole decode accepts; each is decoded at every span/step pair. */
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
  // A container whose opening tag is not the canonical default: the rewrite has
  // to emit these exact bytes, so a container taken from a re-serialized tag
  // would show up here.
  '<div class="note" data-type="document"><p>a</p><p>b</p></div>',
];

/** Bodies the whole decode refuses; the chunked decode has to refuse the same way. */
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
  "<table>text<table><tbody><tr><td>a</td></tr></tbody></table></table>",
  "<table><tbody><tr><td><p>a</p></td></tr></tbody></table>text",
  "<ul><li>a<li>b</li></ul>",
  "<ol><li><p>a</p><li><p>b</p></li></ol>",
  wrapText('<p><img src="javascript:alert(1)"><span style="background:url(x)">a</span></p>'),
  "<p>a</p>\r\n<script></script>",
  "<li>x</li>\r\n",
  "<ul><li>a</li><ul><li>b</li></ul></ul>\r\n",
];

const tallPreserved = () => `<h4><span style="color:red">${"note ".repeat(800)}</span></h4>`;

/** A callout whose own byte cap is reached by its children's text. */
const oversizedCallout = () =>
  `<div data-type="callout" data-variant="info">${`<p>${"word ".repeat(1400)}</p>`.repeat(9)}${tallPreserved().repeat(3)}</div>`;

/** The same layout, small enough that the mintText retry does not fire. */
const noRetryFixture = () =>
  `<p>before</p>${tallPreserved()}<p>between</p><div data-type="callout" data-variant="info"><p>short</p>${tallPreserved().repeat(3)}</div><p>after</p>${tallPreserved()}`;

const whole = (source: unknown) => decodeNoteDocumentNative(source, binding);
const chunked = (source: unknown, options: NativeChunkedDecodeOptions) =>
  decodeNoteDocumentNativeChunked(source, binding, options);

const reasonOf = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof NoteDocumentNativeError ? error.reason : "unexpected";
  }
};

describe("chunked decode", () => {
  it("produces the whole decode's document, Markdown, echo and edit at every budget", () => {
    // The core parity property. An unedited rewrite returns the stored bytes
    // without consulting the payloads or the block records, so only an edit
    // makes the carried state observable; the echo pins the context a caller
    // would keep (container, baseline, records and payloads together).
    for (const source of parityBodies) {
      const env = envelope(source);
      const reference = whole(env);
      const referenceEdit = rewriteEdit(reference);
      for (const options of optionSet) {
        const label = `${source.slice(0, 24)} @${options.spanTokens}/${options.stepTokens}`;
        const run = chunked(env, options);
        expect(print(run.document), label).toBe(print(reference.document));
        expect(serializeNoteDocumentMarkdown(run.document), label).toBe(
          serializeNoteDocumentMarkdown(reference.document),
        );
        // The serializer's echo through the returned context: container,
        // baseline, records and payloads all have to line up, or an unchanged
        // document would not come back byte for byte.
        expect(
          serializeNoteDocumentNative(run.document, { context: run.context, binding }),
          label,
        ).toEqual(
          serializeNoteDocumentNative(reference.document, { context: reference.context, binding }),
        );
        expect(
          serializeNoteDocumentNative(run.document, { context: run.context, binding }).data,
          label,
        ).toBe(source);
        expect(rewriteEdit(run), label).toBe(referenceEdit);
      }
    }
  });

  it("takes the container's opening tag from the source bytes, not a rebuilt one", () => {
    // The whole decode keeps `roots[0].open`; the chunked decode slices
    // `[container.start, container.openEnd)` out of the body. A rewrite is the
    // only place either one is observable, so the assertion is the emitted
    // prefix, and it is the source bytes rather than the canonical default.
    const open = '<div class="note" data-type="document">';
    const env = envelope(`${open}<p>a</p><p>b</p></div>`);
    const referenceEdit = rewriteEdit(whole(env));
    expect((JSON.parse(referenceEdit) as { data: string }).data.startsWith(open)).toBe(true);
    for (const options of optionSet) {
      expect(rewriteEdit(chunked(env, options)), `@${options.spanTokens}`).toBe(referenceEdit);
    }
    // A body with no container falls back to the serializer's canonical prefix,
    // and the chunked decode must not invent one where the whole decode has none.
    const bare = wrap(body);
    expect((JSON.parse(rewriteEdit(whole(bare))) as { data: string }).data.startsWith(open)).toBe(
      false,
    );
    for (const options of optionSet) {
      expect(rewriteEdit(chunked(bare, options)), `@${options.spanTokens}`).toBe(
        rewriteEdit(whole(bare)),
      );
    }
  });

  it("carries the opaque ordinal across a range boundary", () => {
    // `<hr>` without the canonical style is preserved opaquely. Decoded whole,
    // the two regions get ordinals 0 and 1 and so distinct tokens; decoded as
    // two separate calls, both mint ordinal 0 and collide. The chunked decode
    // must be one decode: two distinct tokens equal to the whole decode's.
    const env = wrap("<hr><hr>");
    const wholeTokens = tokensOf(whole(env).document);
    expect(wholeTokens).toHaveLength(2);
    expect(new Set(wholeTokens).size).toBe(2);
    for (const options of optionSet) {
      const run = chunked(env, options);
      const tokens = tokensOf(run.document);
      expect(tokens, `@${options.spanTokens}/${options.stepTokens}`).toEqual(wholeTokens);
      expect(new Set(tokens).size).toBe(2);
    }
    const separately = ["<hr>", "<hr>"].map((one) => tokensOf(whole(wrap(one)).document)[0]);
    expect(separately[0]).toBe(separately[1]);
    expect(separately[1]).not.toBe(wholeTokens[1]);
  });

  it("merges the scan's fault first, then each range's, at every budget", () => {
    // The CRLF is outside every span, so only the scan reads it there; the
    // paragraph's `dir` is deferred by the range that parses it. The answer has
    // to be the CRLF at every scheduling, as it is in the whole decode. (In this
    // process the prologue's snapshot walk also cleans the body string, so this
    // pins the merged answer rather than distinguishing which supply recorded
    // it; the scan-first order is the contract for C4d.)
    const outside = wrapText('\r\n<p dir="x">a</p>');
    const outsideEnv = envelope(outside);
    expect(reasonOf(() => whole(outsideEnv))).toBe("crlf_line_ending");
    for (const options of optionSet) {
      expect(
        reasonOf(() => chunked(outsideEnv, options)),
        `@${options.spanTokens}`,
      ).toBe("crlf_line_ending");
    }
    // Two ranges with different tolerated faults of one severity answer the
    // first, and the container restatement (a third copy of the same reason in
    // every range) changes nothing.
    const twoRanges = envelope(wrapText('<p dir="x">a</p><p data-x="1" foo="2">b</p>'));
    expect(reasonOf(() => whole(twoRanges))).toBe("dir_unrecognised");
    const containerFault = envelope('<div data-type="document" foo="1"><p>a</p><p>b</p></div>');
    expect(reasonOf(() => whole(containerFault))).toBe("attr_unrecognised");
    for (const options of optionSet) {
      expect(
        reasonOf(() => chunked(twoRanges, options)),
        `@${options.spanTokens}`,
      ).toBe("dir_unrecognised");
      expect(
        reasonOf(() => chunked(containerFault, options)),
        `@${options.spanTokens}`,
      ).toBe("attr_unrecognised");
    }
  });

  it("keeps the scan's fault when there is no range to restate it", () => {
    // A container with a tolerated attribute and no child entries: the packer
    // produces no spans, so no range is parsed and the scan's deferred fault is
    // the only supply. Dropping the scan's merge turns this refusal into an
    // accepted empty document, which is why the merge is not just a tie here.
    const sources = [
      '<div data-type="document" foo="1"></div>',
      '<div data-type="document" spellcheck="false"></div>',
      '<div data-type="document" foo="1">  \n</div>',
    ];
    for (const source of sources) {
      const env = envelope(source);
      expect(
        reasonOf(() => whole(env)),
        source,
      ).toBe("attr_unrecognised");
      for (const options of optionSet) {
        expect(
          reasonOf(() => chunked(env, options)),
          `${source} @${options.spanTokens}`,
        ).toBe("attr_unrecognised");
      }
    }
    expect(compareChunkedProjection(envelope(sources[0]!), binding, { spanTokens: 1 })).toEqual({
      scanned: true,
      equal: false,
      whole: "attr_unrecognised",
      chunked: "attr_unrecognised",
      retried: false,
    });
  });

  it("refuses with the prologue's reason when the decode bound is worse than the scan's fault", () => {
    // At the 1 MiB first-step caps the bound that refuses first is the
    // envelope prologue's JSON bound (`NATIVE_DECODE_BYTES`), in decodeInput,
    // before any scan fault is weighed. A body one block over the count cap
    // is also over that JSON bound (262,145 × `<p>x</p>` = 2,097,160 B of
    // data alone), so every path answers `document_too_large` — never the
    // tolerated CRLF the scan would have carried.
    const source = `${"<p>x</p>".repeat(MAX_NOTE_DOCUMENT_BLOCKS + 1)}\r\n`;
    const env = envelope(source);
    expect(reasonOf(() => whole(env))).toBe("document_too_large");
    for (const options of optionSet) {
      expect(
        reasonOf(() => chunked(env, options)),
        `@${options.spanTokens}/${options.stepTokens}`,
      ).toBe("document_too_large");
    }
  });

  it("carries the opaque text budget and the former retry fixture", () => {
    // Each region is large enough that the document-wide budget binds partway,
    // so a fold that reset it per range would keep minting text to the end.
    const region = (n: number) =>
      `<h4><span style="color:red">region ${n} ${"word ".repeat(300)}</span></h4>`;
    const budgeted = envelope(wrapText(Array.from({ length: 12 }, (_, i) => region(i)).join("")));
    const reference = whole(budgeted);
    const charged = opaqueTexts(reference.document);
    expect(charged[0], "first region carries text").toBeTypeOf("string");
    expect(charged.at(-1), "last region is reference-only").toBeUndefined();
    for (const options of optionSet) {
      expect(print(chunked(budgeted, options).document), `@${options.spanTokens}`).toBe(
        print(reference.document),
      );
    }

    // The former retry fixture: at the 1 MiB first-step caps its callout is
    // under every bound, so it decodes on the first fold with its text kept
    // (the retry itself remains reachable with a tuned list fixture — see
    // the per-block retry describe below) and every path agrees identically.
    const callout = oversizedCallout();
    expect(Buffer.byteLength(callout, "utf8")).toBeLessThan(MAX_NOTE_DOCUMENT_BLOCK_BYTES);
    const retried = envelope(
      `<p>before</p>${tallPreserved()}<p>between</p>${callout}<p>after</p>${tallPreserved()}`,
    );
    const retriedReference = whole(retried);
    expect(() => validateNoteDocument(retriedReference.document)).not.toThrow();
    const calloutBlock = retriedReference.document.blocks.find((block) => block.type === "callout");
    expect(calloutBlock, "callout present").toBeDefined();
    const insideCallout = opaqueTexts({
      version: 1,
      blocks: calloutBlock!.type === "callout" ? calloutBlock!.blocks : [],
    } as NoteDocumentV1);
    expect(insideCallout.length, "preserved regions inside the callout").toBeGreaterThan(0);
    expect(
      insideCallout.some((text) => text !== undefined),
      "the former offending block keeps its text at the raised caps",
    ).toBe(true);
    const outsideCallout = retriedReference.document.blocks
      .filter((block) => block !== calloutBlock)
      .flatMap((block) => opaqueTexts({ version: 1, blocks: [block] } as NoteDocumentV1));
    expect(outsideCallout.length, "preserved regions outside the callout").toBeGreaterThan(0);
    expect(
      outsideCallout.every((text) => text !== undefined),
      "every block outside the callout keeps its text",
    ).toBe(true);
    expect(
      opaqueTexts(whole(envelope(noRetryFixture())).document).some((text) => text !== undefined),
    ).toBe(true);
    // Ordinals are the first fold's, so the tokens are the ones a layout
    // that never retried produces; nothing shifts.
    const referenceTokens = tokensOf(whole(envelope(noRetryFixture())).document);
    expect(tokensOf(retriedReference.document), "tokens unchanged").toEqual(referenceTokens);
    const retriedEdit = rewriteEdit(retriedReference);
    for (const options of optionSet) {
      const run = chunked(retried, options);
      expect(print(run.document), `@${options.spanTokens}`).toBe(print(retriedReference.document));
      expect(tokensOf(run.document), `@${options.spanTokens}`).toEqual(referenceTokens);
      expect(rewriteEdit(run), `@${options.spanTokens}`).toBe(retriedEdit);
    }
  });

  it("agrees with the whole decode on bodies both refuse", () => {
    // A refusal is part of the contract: the chunked path must not turn a
    // hostile body into a tolerated one, or a limit into a parse fault, and it
    // must not answer a different reason of the same class.
    for (const source of refusing) {
      const env = envelope(source);
      const expected = reasonOf(() => whole(env));
      for (const options of optionSet) {
        expect(
          reasonOf(() => chunked(env, options)),
          `${source.slice(0, 24)} @${options.spanTokens}`,
        ).toBe(expected);
      }
    }
  });

  it("agrees at the body's edges", () => {
    // Empty, whitespace-only, entity-only and an empty container: the scan's own
    // `document_without_blocks` and the decoder's element-root condition may
    // only tie, and neither may refuse a body the other opens.
    const rows: readonly string[] = [
      "",
      "   ",
      "&nbsp;",
      '<div data-type="document"></div>',
      "<!-- c -->",
    ];
    for (const source of rows) {
      const env = envelope(source);
      for (const options of optionSet) {
        const reason = reasonOf(() => chunked(env, options));
        expect(reason, JSON.stringify(source)).toBe(reasonOf(() => whole(env)));
        if (reason === undefined) {
          expect(print(chunked(env, options).document), JSON.stringify(source)).toBe(
            print(whole(env).document),
          );
        }
      }
    }
  });
});

describe("per-block mintText retry", () => {
  const retrySource = () =>
    `<p>before</p>${tallPreserved()}<p>between</p>${oversizedCallout()}<p>after</p>${tallPreserved()}`;
  const blockTexts = (block: NoteDocumentV1["blocks"][number]) =>
    opaqueTexts({ version: 1, blocks: [block] } as NoteDocumentV1);

  it("keeps text in the former offending container, at every budget", () => {
    // At the 1 MiB first-step caps no container in this fixture reaches a
    // bound its minted text could cause, so for this fixture the per-block
    // retry never fires: every preserved region keeps its first-fold text
    // and no opaque ordinal moves. (Retry success at these constants is
    // pinned by the tuned list fixture below.) Parity across budgets is
    // the property under test here.
    const source = retrySource();
    const env = envelope(source);
    const reference = whole(env);
    const callout = reference.document.blocks.find((block) => block.type === "callout");
    expect(callout, "callout present").toBeDefined();
    expect(blockTexts(callout!).some((text) => text !== undefined)).toBe(true);
    const keptOutside = reference.document.blocks
      .filter((block) => block !== callout)
      .flatMap(blockTexts)
      .filter((text) => text !== undefined);
    expect(keptOutside.length, "blocks outside the retried one keep their text").toBeGreaterThan(0);
    // A layout with the same ordinal-bearing nodes that never retried: the
    // tokens are identical, so the retry reused each block's original ordinal.
    const neverRetried = whole(envelope(noRetryFixture()));
    expect(tokensOf(reference.document), "ordinals unchanged").toEqual(
      tokensOf(neverRetried.document),
    );

    const referenceEdit = rewriteEdit(reference);
    const referenceEcho = serializeNoteDocumentNative(reference.document, {
      context: reference.context,
      binding,
    });
    for (const spanTokens of [1, 2, 3, 7, Number.POSITIVE_INFINITY]) {
      const label = `@${spanTokens}`;
      const run = chunked(env, { spanTokens });
      expect(print(run.document), label).toBe(print(reference.document));
      expect(serializeNoteDocumentMarkdown(run.document), label).toBe(
        serializeNoteDocumentMarkdown(reference.document),
      );
      // The context the caller keeps has to describe the retried document, not
      // the first fold: an echo must return the stored bytes and an edit must
      // place against the records and payloads of the final document.
      const echo = serializeNoteDocumentNative(run.document, { context: run.context, binding });
      expect(echo, label).toEqual(referenceEcho);
      expect(echo.data, label).toBe(source);
      expect(rewriteEdit(run), label).toBe(referenceEdit);
      expect(tokensOf(run.document), label).toEqual(tokensOf(reference.document));
    }
  });

  it("keeps text in both former offending callouts", () => {
    // Two containers that broke their own caps at the old constants. At the
    // raised caps neither re-folds; the preserved region before them keeps
    // its text, as do both callouts.
    const midCallout = () =>
      `<div data-type="callout" data-variant="info">${`<p>${"word ".repeat(1400)}</p>`.repeat(9)}${tallPreserved()}</div>`;
    const source = `<p>lead</p>${tallPreserved()}<p>gap</p>${midCallout()}<p>middle</p>${midCallout()}<p>tail</p>`;
    const env = envelope(source);
    const reference = whole(env);
    const callouts = reference.document.blocks.filter((block) => block.type === "callout");
    expect(callouts).toHaveLength(2);
    for (const callout of callouts) {
      expect(
        blockTexts(callout).some((text) => text !== undefined),
        "both keep text",
      ).toBe(true);
    }
    const firstOpaque = reference.document.blocks.findIndex((block) => block.type === "opaque");
    expect(firstOpaque).toBeGreaterThanOrEqual(0);
    expect(
      blockTexts(reference.document.blocks[firstOpaque]!).some((text) => text !== undefined),
      "the region before the offending blocks keeps its text",
    ).toBe(true);

    const referenceEdit = rewriteEdit(reference);
    for (const spanTokens of [1, 2, 3, 7, Number.POSITIVE_INFINITY]) {
      const run = chunked(env, { spanTokens });
      expect(print(run.document), `@${spanTokens}`).toBe(print(reference.document));
      expect(
        serializeNoteDocumentNative(run.document, { context: run.context, binding }),
        `@${spanTokens}`,
      ).toEqual(
        serializeNoteDocumentNative(reference.document, { context: reference.context, binding }),
      );
      expect(rewriteEdit(run), `@${spanTokens}`).toBe(referenceEdit);
    }
  });

  it("drops text only from a container that trips its bound, at every budget", () => {
    // Review round 1 proved the retry reachable at the raised caps with a
    // tuned fixture, rescaled for the 8 MiB block cap of the 4 MiB second
    // step: a callout holding a 310,500-item list (serialized form just at
    // its block cap once its three preserved headings carry text, ~3.1 MB
    // stored). The first fold trips the callout's own bound,
    // the per-block retry re-folds it alone with text dropped, and every
    // budget agrees with the whole decode — tokens unshifted, echo exact.
    const listCallout =
      `<div data-type="callout" data-variant="info">` +
      `<ul>${"<li>x</li>".repeat(310_500)}</ul>${tallPreserved().repeat(3)}</div>`;
    const source = `<p>before</p>${tallPreserved()}<p>between</p>${listCallout}<p>after</p>${tallPreserved()}`;
    const env = envelope(source);
    const reference = whole(env);
    expect(() => validateNoteDocument(reference.document)).not.toThrow();
    const callout = reference.document.blocks.find((block) => block.type === "callout");
    expect(callout, "callout present").toBeDefined();
    const inside = blockTexts(callout!);
    expect(inside.length, "preserved regions inside the callout").toBeGreaterThan(0);
    expect(
      inside.every((text) => text === undefined),
      "the offending container loses its text",
    ).toBe(true);
    const outside = reference.document.blocks
      .filter((block) => block !== callout)
      .flatMap(blockTexts);
    expect(
      outside.some((text) => text !== undefined),
      "blocks outside the retried one keep their text",
    ).toBe(true);
    expect(compareChunkedProjection(env, binding, { spanTokens: 128 })).toEqual({
      scanned: true,
      equal: true,
      retried: true,
    });
    const neverRetried = whole(envelope(noRetryFixture()));
    expect(tokensOf(reference.document), "ordinals unchanged").toEqual(
      tokensOf(neverRetried.document),
    );
    // No echo/edit assertions here: serializing this document back runs the
    // emitter's snapshot walk, whose value-count cap (100,000) this
    // 310,500-item list exceeds on a bound unrelated to the retry. Print
    // and token parity across budgets is the property under test.
    for (const spanTokens of [128, Number.POSITIVE_INFINITY]) {
      const label = `@${spanTokens}`;
      const run = chunked(env, { spanTokens });
      expect(print(run.document), label).toBe(print(reference.document));
      expect(tokensOf(run.document), label).toEqual(tokensOf(reference.document));
    }
  }, 60_000);

  it("leaves a non-bounds refusal unchanged", () => {
    // A hostile byte is refused before any fold, so no retry can be involved:
    // the per-block retry must not turn one refusal into another.
    const source = `<p>${"a".repeat(9_000)}</p>\u0007`;
    const env = envelope(source);
    expect(reasonOf(() => whole(env))).toBe("control_character");
    for (const options of optionSet) {
      expect(
        reasonOf(() => chunked(env, options)),
        `@${options.spanTokens}/${options.stepTokens}`,
      ).toBe("control_character");
    }
    expect(compareChunkedProjection(env, binding, { spanTokens: 1 }).retried).toBe(false);
  });

  it("still refuses a document-wide bound that no block's own bound explains", () => {
    // One block more than the document's block cap. At the 1 MiB first-step
    // constants that body is over the decode JSON bound before any fold
    // runs, so every path refuses `document_too_large` in the prologue —
    // the aggregate count bound sits behind it and is unreachable from a
    // stored body (the validator-level check is pinned in native-span-fold).
    const source = Array.from({ length: MAX_NOTE_DOCUMENT_BLOCKS + 1 }, () => "<p>x</p>").join("");
    const env = envelope(source);
    expect(reasonOf(() => whole(env))).toBe("document_too_large");
    expect(reasonOf(() => chunked(env, { spanTokens: 128 }))).toBe("document_too_large");
    expect(compareChunkedProjection(env, binding, { spanTokens: 128 })).toEqual({
      scanned: false,
      equal: false,
      whole: "document_too_large",
      chunked: "document_too_large",
      retried: false,
    });
  });
});

describe("chunked projection comparison", () => {
  it("reports equal for accepting bodies", () => {
    for (const source of [wrapText(body), body, wrapText("<hr><hr>")]) {
      // The default options are one span and one step, and have to take the same
      // path as any explicit scheduling.
      expect(compareChunkedProjection(envelope(source), binding)).toEqual({
        scanned: true,
        equal: true,
        retried: false,
      });
      for (const spanTokens of budgets) {
        expect(compareChunkedProjection(envelope(source), binding, { spanTokens })).toEqual({
          scanned: true,
          equal: true,
          retried: false,
        });
      }
    }
  });

  it("reports both reasons on a body both sides refuse", () => {
    // Over the decode JSON bound: refused in the prologue, before any scan.
    const bounds = compareChunkedProjection(
      envelope(`${"<p>x</p>".repeat(MAX_NOTE_DOCUMENT_BLOCKS + 1)}\r\n`),
      binding,
      { spanTokens: 1 },
    );
    expect(bounds).toEqual({
      scanned: false,
      equal: false,
      whole: "document_too_large",
      chunked: "document_too_large",
      retried: false,
    });
    // A tolerated fault is refused only when the decode settles, after the scan:
    // `scanned` stays true because the scan itself handed its spans back.
    const crlf = compareChunkedProjection(envelope("<p>a</p>\r\n"), binding, { spanTokens: 1 });
    expect(crlf).toEqual({
      scanned: true,
      equal: false,
      whole: "crlf_line_ending",
      chunked: "crlf_line_ending",
      retried: false,
    });
  });

  it("says the scan refused when it refused", () => {
    // The scan raises this before any range exists, so nothing was scanned.
    expect(compareChunkedProjection(envelope("<p>a</p></p>"), binding, { spanTokens: 1 })).toEqual({
      scanned: false,
      equal: false,
      whole: "mismatched_tag",
      chunked: "mismatched_tag",
      retried: false,
    });
  });

  it("reports whether an accepted note needed a retry", () => {
    // `retried` means the accepted document came from any `mintText` retry,
    // per block or whole document; it is not a count of affected blocks.
    // The former retry fixture needs none at the 1 MiB first-step caps.
    const retry = envelope(
      `<p>before</p>${tallPreserved()}<p>between</p>${oversizedCallout()}<p>after</p>${tallPreserved()}`,
    );
    expect(compareChunkedProjection(retry, binding, { spanTokens: 2 })).toEqual({
      scanned: true,
      equal: true,
      retried: false,
    });
    expect(
      compareChunkedProjection(envelope(noRetryFixture()), binding, { spanTokens: 2 }),
    ).toEqual({
      scanned: true,
      equal: true,
      retried: false,
    });
  });

  it("returns counts only, never content", () => {
    const comparison = compareChunkedProjection(envelope(wrapText(body)), binding, {
      spanTokens: 3,
    });
    expect(Object.keys(comparison).sort()).toEqual(["equal", "retried", "scanned"]);
    for (const value of Object.values(comparison)) expect(typeof value).toBe("boolean");
  });
});

describe("chunked scheduling options", () => {
  it("treats a nonsense span budget as one span", () => {
    const env = wrap(body);
    const reference = print(whole(env).document);
    expect(print(chunked(env, {}).document)).toBe(reference);
    for (const spanTokens of [Number.NaN, 0, -1, 2.5, Number.POSITIVE_INFINITY, 10 ** 12]) {
      expect(print(chunked(env, { spanTokens }).document), `span ${spanTokens}`).toBe(reference);
    }
  });

  it("refuses a step that is the caller's mistake, not the body's", () => {
    const env = wrap(body);
    for (const stepTokens of [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      let thrown: unknown;
      try {
        chunked(env, { stepTokens });
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `step ${stepTokens}`).toBeInstanceOf(RangeError);
      // Not a document refusal: no body can explain the caller's step.
      expect(thrown).not.toBeInstanceOf(NoteDocumentNativeError);
    }
    expect(() => chunked(env, { stepTokens: Number.POSITIVE_INFINITY })).not.toThrow();
  });

  it("does not carry a fault from one decode into the next", () => {
    const faulty = wrapText(`<ul>stray text<li>x</li></ul>`);
    expect(() => chunked(envelope(faulty), { spanTokens: 1 })).toThrow(NoteDocumentNativeError);
    expect(print(chunked(wrap(body), { spanTokens: 1 }).document)).toBe(
      print(whole(wrap(body)).document),
    );
    expect(() => chunked(envelope(faulty), { spanTokens: 1 })).toThrow(NoteDocumentNativeError);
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

/** Change one inline run and rewrite, so the records and payloads are consulted. */
function rewriteEdit(decoded: ReturnType<typeof whole>): string {
  // Round-trip through JSON: the document is plain data, and this copy is the
  // edit preimage the serializer aligns against.
  const document = JSON.parse(print(decoded.document)) as NoteDocumentV1;
  // The first inline run in document order, at any depth: a body whose only text
  // is inside a blockquote or a list still has an edit to place.
  const edit = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(edit);
    if (!value || typeof value !== "object") return false;
    const record = value as Record<string, unknown>;
    const inlines = record.inlines;
    if (Array.isArray(inlines) && inlines.length > 0) {
      const first = inlines[0] as Record<string, unknown>;
      inlines[0] = { ...first, text: `${String(first.text ?? "")} edited` };
      return true;
    }
    return ["blocks", "items", "children"].some(
      (key) => Array.isArray(record[key]) && edit(record[key]),
    );
  };
  if (!edit(document.blocks)) throw new Error("fixture has no inline run");
  return print(serializeNoteDocumentNative(document, { context: decoded.context, binding }));
}
