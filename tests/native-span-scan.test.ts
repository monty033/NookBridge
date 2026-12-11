/**
 * C3 — the scan that cuts a body into spans without building a tree.
 *
 * The scan is the parser's own loop with `build` off, so the gate here is not
 * "two grammars agree" but "one loop, two modes". These tests pin what a span
 * is allowed to be and that every refusal the decoder makes is made at the same
 * token, in the same class, whether or not a tree is built, and whether the
 * scan runs in one step or a hundred.
 */

import { describe, expect, it } from "vitest";

import {
  NoteDocumentNativeError,
  decodeNoteDocumentNative,
  nativeFailureClass,
  scanNativeSpans,
  startNativeSpanScan,
  type NativeNoteBinding,
  type NativeSpanScanResult,
} from "../src/core/note-document-native.js";

const BINDING: NativeNoteBinding = { noteId: "synthetic", revision: "rev_synthetic" };
const OPEN = '<div data-type="document">';
const CLOSE = "</div>";
const wrap = (inner: string): string => `${OPEN}${inner}${CLOSE}`;
const envelope = (data: string): { type: string; data: string } => ({ type: "tiptap", data });

/** The spans of a whole-body scan; most tests only care about those. */
const spansOf = (html: string, budget: number, step?: number): NativeSpanScanResult["spans"] =>
  scanNativeSpans(html, budget, step).spans;

const reasonOf = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof NoteDocumentNativeError ? error.reason : "unexpected";
  }
};

const body = [
  "<h1>Title</h1>",
  "<p>First paragraph with a <strong>mark</strong>.</p>",
  "<ul><li><p>one</p></li><li><p>two</p></li></ul>",
  "<blockquote><p>quoted</p></blockquote>",
  "<pre><code>const a = 1;</code></pre>",
  "<hr>",
  "<p>Tail paragraph.</p>",
].join("");

/** Bodies the decoder refuses, and the scan therefore has to refuse too. */
const refusing = [
  wrap("<p>unclosed"),
  wrap("<p>a</p></p>"),
  '<div onclick="x">a</div>',
  wrap('<p><img src="javascript:alert(1)"></p>'),
  "<table><p>foster</p></table>",
  "<p>a</p>\u0007",
  wrap('<a href="x"><a href="y">nested</a></a>'),
  "<li>orphan</li>",
  // Unclosed at end of input: no closing tag ever arrives.
  "<p>a",
  '<div data-type="document"><p>a</p>',
  // Text that belongs to no block has nowhere to go.
  "x<p>a</p>",
  "<p>a</p>x",
  wrap("x<p>a</p>"),
  wrap("<p>a</p>x"),
  wrap("hello"),
  // Rules that a mode-gated implementation would skip in count mode.
  "<table>text<table><tbody><tr><td>a</td></tr></tbody></table></table>",
  "<table><tbody><tr><td><p>a</p></td></tr></tbody></table>text",
  "<ul><li>a<li>b</li></ul>",
  "<ol><li><p>a</p><li><p>b</p></li></ol>",
  wrap('<p><img src="javascript:alert(1)"><span style="background:url(x)">a</span></p>'),
  // A CRLF fault is raised before the parse starts, so it is the body's first
  // fault and outranks anything the parse finds later.
  "<p>a</p>\r\n<script></script>",
  "<li>x</li>\r\n",
  "<ul><li>a</li><ul><li>b</li></ul></ul>\r\n",
];

// Every `token` key, at any depth, blanked: opaque tokens carry a per-document
// ordinal, so a slice decoded in its own call mints a different one.
const blankTokens = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(blankTokens);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>))
      out[key] = key === "token" ? "" : blankTokens(entry);
    return out;
  }
  return value;
};

describe("native span scan", () => {
  it("covers every top-level entry exactly once, in order", () => {
    const html = wrap(body);
    const { container, spans } = scanNativeSpans(html, 4);
    expect(spans.length).toBeGreaterThan(1);
    // The reader is told which stack a span starts from.
    expect(container).toEqual({ start: 0, openEnd: OPEN.length });
    // Each span begins where the previous one ended, so no byte between the
    // first entry and the last is left out and none is counted twice.
    expect(spans[0]!.start).toBe(OPEN.length);
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i]!.start).toBe(spans[i - 1]!.end);
    }
    for (const span of spans) {
      expect(span.end).toBeGreaterThan(span.start);
      expect(span.tokens).toBeGreaterThan(0);
    }
    // The last span stops at the last entry's own `</p>`, not at the
    // container's, and not past it.
    const lastEntryClose = html.lastIndexOf("</p>") + "</p>".length;
    expect(spans.at(-1)!.end).toBe(lastEntryClose);
    expect(lastEntryClose).toBe(html.length - CLOSE.length);
  });

  it("names the container, and leaves it out when there is none", () => {
    expect(scanNativeSpans(wrap(body), 4).container).toEqual({ start: 0, openEnd: OPEN.length });
    expect(scanNativeSpans("<p>only</p>", 4).container).toBeUndefined();
    // A container that turned out not to be one cannot be reported as one.
    expect(scanNativeSpans('<div data-type="document"><p>a</p></div><p>b</p>', 4).container).toBe(
      undefined,
    );
  });

  it("puts each entry in its own span when the budget is one token", () => {
    const html = wrap(body);
    const spans = spansOf(html, 1);
    // Seven top-level entries, each too heavy for a one-token budget.
    expect(spans.length).toBe(7);
    // Every span therefore begins at an element.
    for (const span of spans) expect(html.startsWith("<", span.start)).toBe(true);
  });

  it("keeps the whole body in one span when the budget is not a limit", () => {
    const html = wrap(body);
    const spans = spansOf(html, Number.MAX_SAFE_INTEGER);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.start).toBe(OPEN.length);
    expect(spans[0]!.tokens).toBeGreaterThan(7);
  });

  it("treats a missing, zero, or nonsensical budget as no budget", () => {
    const html = wrap(body);
    for (const budget of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(spansOf(html, budget)).toHaveLength(1);
    }
    // Same for an omitted one, which is the same decision by another route.
    expect(spansOf(html, undefined as unknown as number)).toHaveLength(1);
  });

  it("decodes the container's children, not the container, as entries", () => {
    const html = wrap(body);
    const spans = spansOf(html, 1);
    // The container is one entry; its children are seven. A scan that treated
    // the container as the entry would return a single span starting at the
    // container's own `<`.
    expect(spans).toHaveLength(7);
    for (const span of spans) {
      expect(span.start).toBeGreaterThanOrEqual(OPEN.length);
      expect(html.startsWith(OPEN, span.start)).toBe(false);
    }
  });

  it("only unwraps a container that is exactly the structural div", () => {
    // `dir` makes it an ordinary div, so it is a block, not a container.
    const withDir = '<div data-type="document" dir="ltr"><p>a</p><p>b</p></div>';
    expect(spansOf(withDir, 1)).toHaveLength(1);
    // Without `data-type` it is an ordinary div too.
    const noType = "<div><p>a</p><p>b</p></div>";
    expect(spansOf(noType, 1)).toHaveLength(1);
    // A container plus a second root means there is no container at all, and
    // neither root may be dropped.
    const twoRoots = '<div data-type="document"><p>a</p></div><p>b</p>';
    const spans = spansOf(twoRoots, 1);
    expect(spans).toHaveLength(2);
    expect(spans[0]!.start).toBe(0);
    expect(spans.at(-1)!.end).toBe(twoRoots.length);
  });

  it("treats a body with no document container as its own root entries", () => {
    const html = "<p>only</p><p>two</p>";
    const spans = spansOf(html, 1);
    expect(spans).toHaveLength(2);
    expect(spans[0]!.start).toBe(0);
    expect(spans.at(-1)!.end).toBe(html.length);
  });

  it("refuses a body with nothing to cut into blocks, like the decoder", () => {
    // The decoder has no blocks to report and refuses; an empty span list would
    // be a different answer to the same body.
    for (const html of ["", "   ", "&nbsp;", wrap(""), wrap("  "), wrap("&nbsp;")]) {
      const scanned = reasonOf(() => scanNativeSpans(html, 8));
      const decoded = reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING));
      expect(scanned, html).toBe(decoded);
    }
  });

  it("refuses exactly where the decoder refuses, with the same class", () => {
    for (const html of refusing) {
      const scanned = reasonOf(() => scanNativeSpans(html, 4));
      const decoded = reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING));
      expect(scanned, html.slice(0, 40)).toBe(decoded);
      expect(nativeFailureClass(scanned as never)).toBe(nativeFailureClass(decoded as never));
    }
  });

  it("refuses at the same point whether the scan runs in one step or many", () => {
    // A deferred fault has to survive a step boundary: a scan that reset it per
    // step would accept a body the decoder refuses.
    for (const html of refusing) {
      const oneShot = reasonOf(() => scanNativeSpans(html, 4));
      for (const step of [1, 2, 7]) {
        expect(
          reasonOf(() => scanNativeSpans(html, 4, step)),
          `${html.slice(0, 30)} @${step}`,
        ).toBe(oneShot);
        // The handle on its own, with no wrapper session around it. A refused
        // body raises; a body whose only fault was tolerated hands that fault
        // over instead, which is the same answer by the other route.
        const bare = startNativeSpanScan(html, 4);
        const raised = reasonOf(() => {
          while (!bare.step(step));
        });
        const outcome = raised ?? bare.take().deferred;
        expect(outcome, `${html.slice(0, 30)} @${step} bare`).toBe(oneShot);
      }
    }
  });

  it("consumes exactly the tokens it is asked for", () => {
    // `<p>a</p>` is three tokens: open, text, close. Stepping by one has to
    // take one of them each time — not two, not the whole body.
    const scan = startNativeSpanScan("<p>a</p>", 4);
    expect(scan.step(1)).toBe(false);
    expect(scan.step(1)).toBe(false);
    expect(scan.step(1)).toBe(true);
    expect(scan.done).toBe(true);
  });

  it("keeps its first refusal, and never answers a refused body", () => {
    // A throw leaves the position somewhere inside a token, so stepping on
    // would read the rest of the body as if nothing had happened: `<p/>` used
    // to come back a second time as an empty note.
    for (const html of [
      "<p/>",
      '<img onerror="x"><p>a</p>',
      wrap("<p>a</p></p>"),
      "<ul><li>a</ul>",
    ]) {
      const scan = startNativeSpanScan(html, 4);
      const first = reasonOf(() => {
        while (!scan.step(1));
      });
      expect(first).toBeDefined();
      expect(reasonOf(() => scan.step(1))).toBe(first);
      expect(reasonOf(() => scan.take())).toBe(first);
      expect(scan.done).toBe(false);
    }
  });

  it("raises a refusal, and hands over a tolerated fault", () => {
    // A tolerated fault is not a refusal yet — the decoder may still find a
    // worse one — so the handle reports it and carries on. A fault that ends
    // the document is raised at the token it happens on.
    const tolerated = ["<li>orphan</li>", "<li>x</li>\r\n"];
    for (const html of tolerated) {
      const scan = startNativeSpanScan(html, 4);
      expect(
        reasonOf(() => {
          while (!scan.step(1));
        }),
        html,
      ).toBeUndefined();
      expect(scan.take().deferred).toBeDefined();
    }
    const refused = ["<p/>", wrap("<p>a</p></p>"), "<p>a", '<div onclick="x">a</div>'];
    for (const html of refused) {
      const scan = startNativeSpanScan(html, 4);
      expect(
        reasonOf(() => {
          while (!scan.step(1));
        }),
        html,
      ).toBeDefined();
      expect(
        reasonOf(() => scan.take()),
        html,
      ).toBeDefined();
    }
  });

  it("rejects a step that cannot consume a token", () => {
    // A time-slicing caller whose budget reached zero would otherwise get the
    // whole body in one call, which is the opposite of what it asked for.
    const scan = startNativeSpanScan(wrap(body), 4);
    for (const step of [0, -1, 1.5, Number.NaN]) {
      expect(() => scan.step(step)).toThrow(RangeError);
    }
    // The whole-body wrapper must not turn the caller's mistake into a document
    // refusal: it is not one, and no body can explain it.
    for (const step of [0, -1, 1.5, Number.NaN]) {
      expect(() => scanNativeSpans(wrap(body), 4, step), String(step)).toThrow(RangeError);
    }
  });

  it("scans a body the decoder accepts without refusing it", () => {
    expect(reasonOf(() => scanNativeSpans(wrap(body), 4))).toBeUndefined();
    expect(reasonOf(() => decodeNoteDocumentNative(envelope(wrap(body)), BINDING))).toBeUndefined();
  });

  it("gives the same spans however the scan is stepped", () => {
    const html = wrap(body.repeat(4));
    const oneShot = scanNativeSpans(html, 4);
    for (const step of [1, 2, 7]) {
      expect(scanNativeSpans(html, 4, step)).toEqual(oneShot);
    }
    // A step wider than the document is still one step, not a refusal.
    expect(scanNativeSpans(html, 4, Number.MAX_SAFE_INTEGER)).toEqual(oneShot);
    // Stepping has to actually happen: one token per step means many steps, and
    // a scan that ignored `stopAfter` would finish in one.
    const counted = startNativeSpanScan(html, 4);
    let steps = 0;
    while (!counted.step(1)) steps++;
    expect(steps).toBeGreaterThan(50);
    expect(counted.take()).toEqual(oneShot);
  });

  it("decodes a single span slice to the blocks the whole document gives", () => {
    // Rows and cells, not just paragraphs: a span boundary can only fall
    // between top-level entries, and the table grammar is what makes a
    // mis-shaped body refuse. A body both sides refuse would compare equal as
    // two empty block lists, so the whole decode is asserted to produce blocks.
    const html = wrap(
      "<table><tbody><tr><td>a</td><td>b</td></tr></tbody></table><p>c</p>".repeat(2),
    );
    const whole = decodeNoteDocumentNative(envelope(html), BINDING).document.blocks;
    expect(whole.length).toBeGreaterThan(0);
    const spans = spansOf(html, 5);
    expect(spans.length).toBeGreaterThan(1);
    const folded = spans.flatMap(
      (span) =>
        decodeNoteDocumentNative(envelope(wrap(html.slice(span.start, span.end))), BINDING).document
          .blocks,
    );
    // This is a slice check, not fold parity: each span is decoded in its own
    // call, which is not the contract the fold uses. Opaque tokens carry a
    // per-document ordinal, so they are blanked here and pinned separately.
    expect(folded.length).toBeGreaterThan(0);
    expect(blankTokens(folded)).toEqual(blankTokens(whole));
  });

  it("keeps opaque tokens distinct within one document — a constraint on C4's fold", () => {
    const one = wrap("<hr><hr>");
    const tokens = decodeNoteDocumentNative(envelope(one), BINDING)
      .document.blocks.filter((block) => block.type === "opaque")
      .map((block) => (block.type === "opaque" ? block.sentinel.token : ""));
    expect(tokens).toHaveLength(2);
    expect(new Set(tokens).size).toBe(2);
    // Decoded as two separate calls, the same two regions mint the *same*
    // token, so reassembling them would collide. That is why the fold has to
    // stay one decode call that carries the minted payloads across spans. What
    // pins that contract is how the token is derived, so a change there should
    // have to change this test on purpose.
    const separately = ["<hr>", "<hr>"].map((h) => {
      const [block] = decodeNoteDocumentNative(envelope(wrap(h)), BINDING).document.blocks;
      return block?.type === "opaque" ? block.sentinel.token : "";
    });
    expect(separately[0]).toBe(separately[1]);
    // The whole decode gives them different tokens (ordinals 0 and 1), so the
    // second region's token cannot be reproduced by a separate call.
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(separately[1]).not.toBe(tokens[1]);
  });

  it("keeps the whitespace between entries in the span before it", () => {
    // Two entries and one space. The space has to belong to one of them, and
    // giving it to the entry it follows is what keeps spans back to back — no
    // byte between the first span's start and the last span's end is unowned —
    // so it weighs one token there rather than being dropped or double counted.
    const html = "<p>a</p> <p>b</p>";
    expect(spansOf(html, 1)).toEqual([
      { start: 0, end: 9, tokens: 4, count: 0 },
      { start: 9, end: 17, tokens: 3, count: 4 },
    ]);
  });

  it("weights each span by every token it costs, exactly", () => {
    // Nine tokens: three opens, three text runs, three closes.
    const html = "<p>a</p><p>b</p><p>c</p>";
    expect(spansOf(html, 1)).toEqual([
      { start: 0, end: 8, tokens: 3, count: 0 },
      { start: 8, end: 16, tokens: 3, count: 3 },
      { start: 16, end: 24, tokens: 3, count: 6 },
    ]);
    // Packing is greedy and exact: 3+3 fits six, 3+3+3 does not.
    expect(spansOf(html, 6)).toEqual([
      { start: 0, end: 16, tokens: 6, count: 0 },
      { start: 16, end: 24, tokens: 3, count: 6 },
    ]);
    expect(spansOf(html, 9)).toEqual([{ start: 0, end: 24, tokens: 9, count: 0 }]);
    // Every token of the body is counted once. A container's own open and close
    // tokens are not part of any span, so this holds for a body without one.
    const total = spansOf(html, 1).reduce((sum: number, span) => sum + span.tokens, 0);
    expect(total).toBe(9);
  });

  it("ends the last span at the last entry, even inside a container", () => {
    // Inside a container the tempting end is the container's `</div>`, which
    // would hand a reader the trailing whitespace the decoder drops. Weights
    // are exact too, so a span cannot silently absorb its neighbour's tokens.
    const html = wrap("<p>a</p><p>b</p>");
    expect(spansOf(html, 1)).toEqual([
      { start: OPEN.length, end: OPEN.length + 8, tokens: 3, count: 1 },
      { start: OPEN.length + 8, end: OPEN.length + 16, tokens: 3, count: 4 },
    ]);
    const trailing = wrap("<p>a</p>  \n");
    expect(spansOf(trailing, 4)).toEqual([
      { start: OPEN.length, end: OPEN.length + 8, tokens: 3, count: 1 },
    ]);
  });

  it("numbers a span's first token from the count the scan had reached", () => {
    // `count` is the state a reader needs before parsing the span: tokens
    // consumed before its first entry. Without a container the first entry is
    // token one, so the count is zero; the container's own opening tag moves it
    // to one, and a whitespace text run before the entry — which is a token like
    // any other — moves it again.
    expect(spansOf("<p>a</p><p>b</p>", 1).map((s) => s.count)).toEqual([0, 3]);
    expect(spansOf(wrap("<p>a</p><p>b</p>"), 1).map((s) => s.count)).toEqual([1, 4]);
    expect(spansOf(wrap("\n<p>a</p>"), 1).map((s) => s.count)).toEqual([2]);
    expect(spansOf("\n<p>a</p>", 1).map((s) => s.count)).toEqual([1]);
    // Continuity, exactly: a span starts where the previous one's tokens end,
    // so no token is lost or counted twice between spans.
    const continuity: readonly (readonly [string, number])[] = [
      [wrap(body), 1],
      [body, 0],
      [wrap(`\n${body}`), 2],
      [body.replaceAll("</p>", "</p>\n"), 0],
    ];
    for (const [html, firstCount] of continuity) {
      for (const budget of [1, 2, 3, 7, 1_000]) {
        const spans = spansOf(html, budget);
        expect(spans[0]!.count, `${html.slice(0, 20)} @${budget}`).toBe(firstCount);
        for (let i = 1; i < spans.length; i++) {
          expect(spans[i]!.count, `${html.slice(0, 20)} @${budget} #${i}`).toBe(
            spans[i - 1]!.count + spans[i - 1]!.tokens,
          );
        }
      }
    }
  });

  it("leaves only whitespace outside the spans at the body's edges", () => {
    // The precondition a range reader needs: between the container's opening tag
    // (or the body's start) and the first span, and after the last span, there is
    // only whitespace the decoder drops — apart from the container's own close.
    // Every byte between two spans belongs to the span before it.
    const rows = [
      wrap(body),
      body,
      wrap(`  \n${body}  \n`),
      `<p>a</p> <p>b</p>`,
      wrap("<p>a</p>  \n"),
      "\n\n<p>a</p>",
    ];
    for (const html of rows) {
      const { container, spans } = scanNativeSpans(html, 1);
      expect(spans.length, html).toBeGreaterThan(0);
      for (let index = 1; index < spans.length; index++)
        expect(spans[index]!.start, html).toBe(spans[index - 1]!.end);
      const lead = html.slice(container?.openEnd ?? 0, spans[0]!.start);
      expect(lead, `${html} lead`).toMatch(/^\s*$/);
      let trail = html.slice(spans.at(-1)!.end);
      if (container !== undefined) {
        // The container's closing tag is the one non-whitespace run after the
        // last entry; everything else there is whitespace the decoder drops.
        expect(trail.endsWith(CLOSE), `${html} close`).toBe(true);
        trail = trail.slice(0, -CLOSE.length);
      }
      expect(trail, `${html} trail`).toMatch(/^\s*$/);
    }
  });

  it("hands a tolerated fault on instead of raising it at the end of the body", () => {
    // Each of these parse faults is tolerated, and the decoder's block work goes
    // on to refuse more severely. A scan builds no blocks, so raising the
    // tolerated fault itself would answer with a class the decoder never gives
    // for the same body — the fault has to travel with the result.
    // The decoder refuses more severely on the list block's serialized
    // size (over the block cap at the 1 MiB first-step constants), which
    // the scan never builds.
    const longList = `<ul>${"<li>x</li>".repeat(100_000)}</ul>`;
    const rows: readonly (readonly [string, string])[] = [
      [`<p>a</p>${longList}\r\n`, "crlf_line_ending"],
      [`<p data-x="1" foo="1">a</p>${longList}`, "attr_unrecognised"],
      [`<p><a href="#x">a</a></p>${longList}`, "url_inert"],
    ];
    for (const [html, tolerated] of rows) {
      // The handle reports it and does not throw: nothing worse can have
      // happened by the end of the parse.
      const scan = startNativeSpanScan(html, 4);
      while (!scan.step(1));
      expect(scan.take().deferred, html.slice(0, 20)).toBe(tolerated);
      // One whole-body step reports the same fault as a hundred steps do.
      const whole = startNativeSpanScan(html, 4);
      while (!whole.step());
      expect(whole.take().deferred).toBe(tolerated);
      // The wrapper has no block work of its own, so it settles the fault here.
      expect(reasonOf(() => scanNativeSpans(html, 4))).toBe(tolerated);
      // The decoder refuses more severely, on the block work the scan does not
      // do. This is a real divergence and it belongs to the fold, not to the
      // scan: C4 must settle the deferred fault only after its own block work.
      expect(reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING))).toBe(
        "document_bounds_exceeded",
      );
    }
  });

  it("hands over the first tolerated fault, even when the second falls in a later step", () => {
    // Two tolerated faults in one body. The one the body met first wins, whatever
    // the step size: a scan that remembers only the current step's fault would
    // answer with the second.
    const html = wrap('<li>x</li><p dir="x">a</p>');
    // The two faults are different, so which one comes back is observable.
    const firstAlone = reasonOf(() => scanNativeSpans(wrap("<li>x</li>"), 1));
    const secondAlone = reasonOf(() => scanNativeSpans(wrap('<p dir="x">a</p>'), 1));
    expect(firstAlone).toBe("orphan_list_item");
    expect(secondAlone).toBe("dir_unrecognised");
    const outcomes = new Set<string | undefined>();
    for (const step of [1, 2, 3, 7, Number.POSITIVE_INFINITY]) {
      const scan = startNativeSpanScan(html, 1);
      while (!scan.step(step));
      outcomes.add(scan.take().deferred);
    }
    expect([...outcomes]).toEqual(["orphan_list_item"]);
    expect(reasonOf(() => scanNativeSpans(html, 1))).toBe(firstAlone);
  });

  it("agrees with the decoder on tag and attribute names that collide with object keys", () => {
    // `constructor` and `__proto__` can reach `Object.prototype` through the
    // grammar tables. The answers below are what the *decoder* already gives
    // for these bodies and what it gave before this slice; the scan is what has
    // to match. Changing any of them is a change to the decoder and belongs to
    // its own change, with its own review — this branch pins that it did not
    // change one mode and leave the other.
    const rows: readonly (readonly [string, string | undefined])[] = [
      [wrap("<constructor><p>a</p></constructor>"), "internal_failure"],
      [wrap('<p constructor="x">a</p>'), "internal_failure"],
      [wrap('<p __proto__="x">a</p>'), "malformed_attribute"],
      [wrap("<constructor>a</constructor>"), undefined],
    ];
    for (const [html, expected] of rows) {
      const decoder = reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING));
      expect(decoder, html).toBe(expected);
      expect(
        reasonOf(() => scanNativeSpans(html, 2)),
        html,
      ).toBe(expected);
    }
  });

  it("never hands on a fault worse than the parse made", () => {
    // A tolerated fault is only ever a parse fault; a refused body still
    // refuses rather than returning a deferred reason.
    for (const html of refusing) {
      const scan = startNativeSpanScan(html, 4);
      const threw = reasonOf(() => {
        while (!scan.step(1));
        scan.take();
      });
      if (threw !== undefined) continue;
      // Only an uninterpretable fault may be deferred; anything the decoder
      // would treat as a refusal must have been raised, not handed over.
      const deferred = scan.take().deferred;
      // A refusing body that neither throws nor defers would mean the scan
      // accepted a body the decoder refuses, so the fault has to be present —
      // and present as an uninterpretable one, since anything the decoder would
      // treat as a refusal must have been raised.
      expect(deferred, `${html}: a refused body must not be accepted`).toBeDefined();
      expect(nativeFailureClass(deferred as never), html).toBe("uninterpretable");
    }
  });

  it("cuts a body at the same places whatever the budget, and loses nothing", () => {
    // Random bodies over the pieces that decide boundaries: nesting, lists,
    // tables, the container, and the empty-text cases.
    const pieces = [
      "<p>a</p>",
      "<p><strong>b</strong></p>",
      "<ul><li>x</li></ul>",
      "<ol><li><p>y</p></li><li><p>z</p></li></ol>",
      "<blockquote><p>q</p></blockquote>",
      "<pre><code>c</code></pre>",
      "<hr>",
      "<h2>t</h2>",
      "<p> </p>",
    ];
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    let accepted = 0;
    for (let round = 0; round < 200; round++) {
      const count = 1 + (next() % 4);
      let inner = "";
      for (let i = 0; i < count; i++) inner += pieces[next() % pieces.length]!;
      const html = next() % 2 === 0 ? wrap(inner) : inner;
      let reference: NativeSpanScanResult;
      try {
        reference = scanNativeSpans(html, 1);
      } catch {
        continue;
      }
      accepted++;
      const floor = reference.container?.openEnd ?? 0;
      // Spans are back to back, start on an element, and stay inside the body.
      let cursor = floor;
      for (const span of reference.spans) {
        expect(html.startsWith("<", span.start), html).toBe(true);
        expect(span.start, html).toBe(cursor);
        expect(span.end).toBeGreaterThan(span.start);
        cursor = span.end;
      }
      expect(cursor, html).toBeLessThanOrEqual(html.length);
      // A bigger budget only ever merges neighbours; it never loses a byte.
      const merged = scanNativeSpans(html, 4);
      expect(merged.spans[0]?.start ?? floor, html).toBe(floor);
      expect(merged.spans.at(-1)?.end ?? floor, html).toBe(cursor);
      // Every span decodes to the blocks the whole body decodes to, in order.
      const sliced = reference.spans.flatMap(
        (span) =>
          decodeNoteDocumentNative(envelope(wrap(html.slice(span.start, span.end))), BINDING)
            .document.blocks,
      );
      const wholeBody = decodeNoteDocumentNative(envelope(html), BINDING).document.blocks;
      expect(wholeBody.length, html).toBeGreaterThan(0);
      expect(blankTokens(sliced), html).toEqual(blankTokens(wholeBody));
    }
    expect(accepted).toBeGreaterThan(20);
  });
});
