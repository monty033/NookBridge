/**
 * C4b — the range parse.
 *
 * A range is one call over a contiguous run of the scan's spans, building the
 * nodes those bytes make in build mode. The scan and the range parse are the
 * same loop over the same body, so the gate is "one loop, two modes": a range
 * boundary is a scheduling decision, and slicing the document must not change
 * the nodes, the token count, or which fault comes back.
 *
 * The decoder is the external anchor. The range parse's nodes are re-emitted as
 * markup (attributes and text written back from the parsed values, not the raw
 * slices) and decoded in one call; that must give the document a whole-body
 * decode gives. Without that, a broken range parse would only be compared with
 * itself.
 */

import { describe, expect, it } from "vitest";

import {
  MAX_NATIVE_PARSE_TOKENS,
  NoteDocumentNativeError,
  decodeNoteDocumentNative,
  nativeFailureClass,
  parseNativeRanges,
  parseNativeRangesStepped,
  scanNativeSpans,
  startNativeSpanScan,
  type HtmlNode,
  type NativeNoteBinding,
  type NativeRangeRequest,
  type NativeSpanScanResult,
} from "../src/core/note-document-native.js";

const BINDING: NativeNoteBinding = { noteId: "synthetic", revision: "rev_synthetic" };
const OPEN = '<div data-type="document">';
const CLOSE = "</div>";
const wrap = (inner: string): string => `${OPEN}${inner}${CLOSE}`;
const envelope = (data: string): { type: string; data: string } => ({ type: "tiptap", data });

/**
 * The scan without the wrapper's settlement, so a tolerated fault (including a
 * CRLF outside the spans) is available as `deferred` instead of thrown.
 */
const scanOf = (html: string, budget: number): NativeSpanScanResult => {
  const scan = startNativeSpanScan(html, budget);
  while (!scan.step(1));
  return scan.take();
};

const reasonOf = (run: () => unknown): string | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof NoteDocumentNativeError ? error.reason : "unexpected";
  }
};

/**
 * What the bare scan answers: the refusal it raised, or the fault it carried to
 * the end. This is the scan's own answer before any wrapper settles it.
 */
const scanOutcome = (html: string, budget: number): string | undefined => {
  try {
    const scan = startNativeSpanScan(html, budget);
    while (!scan.step(1));
    return scan.take().deferred;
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

/** Bodies the decoder refuses, copied from the scan's own gate. */
const refusing = [
  wrap("<p>unclosed"),
  wrap("<p>a</p></p>"),
  '<div onclick="x">a</div>',
  wrap('<p><img src="javascript:alert(1)"></p>'),
  "<table><p>foster</p></table>",
  "<p>a</p>\u0007",
  wrap('<a href="x"><a href="y">nested</a></a>'),
  "<li>orphan</li>",
  "<p>a",
  '<div data-type="document"><p>a</p>',
  "x<p>a</p>",
  "<p>a</p>x",
  wrap("x<p>a</p>"),
  wrap("<p>a</p>x"),
  wrap("hello"),
  "<table>text<table><tbody><tr><td>a</td></tr></tbody></table></table>",
  "<table><tbody><tr><td><p>a</p></td></tr></tbody></table>text",
  "<ul><li>a<li>b</li></ul>",
  "<ol><li><p>a</p><li><p>b</p></li></ol>",
  wrap('<p><img src="javascript:alert(1)"><span style="background:url(x)">a</span></p>'),
  "<p>a</p>\r\n<script></script>",
  "<li>x</li>\r\n",
  "<ul><li>a</li><ul><li>b</li></ul></ul>\r\n",
];

/** Bodies a whole decode accepts; each one is scanned at every budget. */
const parityBodies = [
  wrap(body),
  body,
  wrap(`\n ${body}`),
  body.replaceAll("</p>", "</p>\n"),
  "<p>a</p><p>b</p><p>c</p>",
  wrap("<ul><li><p>one</p></li></ul><table><tbody><tr><td>a</td><td>b</td></tr></tbody></table>"),
  wrap("<blockquote><p>q</p></blockquote><pre><code>x = 1;</code></pre><hr><h2>t</h2>"),
];

/** Every way to cut `n` spans into consecutive non-empty runs. */
const partitions = (n: number): [number, number][][] => {
  const out: [number, number][][] = [];
  const build = (from: number, runs: [number, number][]): void => {
    if (from === n) {
      out.push(runs.map((run) => [...run] as [number, number]));
      return;
    }
    for (let to = from + 1; to <= n; to++) build(to, [...runs, [from, to]]);
  };
  build(0, []);
  return out;
};

/** The source bytes the nodes were read from. Fixtures carry no entities in text. */
const sourceOf = (nodes: readonly HtmlNode[]): string =>
  nodes.map((node) => (typeof node === "string" ? node : node.raw)).join("");

const escapeText = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttribute = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * Re-emit the built tree as markup. Attributes and text come from the parsed
 * values, so this walks the structure the range parse built rather than replaying
 * the source slice each element kept. A self-contained element is one the parser
 * never pushed (its `raw` is exactly its opening tag).
 */
const markupOf = (nodes: readonly HtmlNode[]): string =>
  nodes
    .map((node) => {
      if (typeof node === "string") return escapeText(node);
      const attrs = Object.entries(node.attrs)
        .map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`)
        .join("");
      const open = `<${node.tag}${attrs}>`;
      if (node.raw === node.open) return open;
      return `${open}${markupOf(node.children)}</${node.tag}>`;
    })
    .join("");

/** Decode the tree a range produced, wrapped back in its container. */
const decodeNodes = (
  html: string,
  scan: NativeSpanScanResult,
  nodes: readonly HtmlNode[],
): unknown => {
  const inner = markupOf(nodes);
  const source =
    scan.container === undefined
      ? inner
      : `${html.slice(scan.container.start, scan.container.openEnd)}${inner}${CLOSE}`;
  return decodeNoteDocumentNative(envelope(source), BINDING).document;
};

const fromSource = (
  html: string,
  scan: NativeSpanScanResult,
  nodes: readonly HtmlNode[],
): unknown => {
  const inner = sourceOf(nodes);
  const source =
    scan.container === undefined
      ? inner
      : `${html.slice(scan.container.start, scan.container.openEnd)}${inner}${CLOSE}`;
  return decodeNoteDocumentNative(envelope(source), BINDING).document;
};

// Every `token` key blanked: opaque tokens carry a per-document ordinal, so a
// rebuilt body may mint a different one for the same region.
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

describe("native range parse", () => {
  it("gives the whole parse's nodes for every partition and every budget", () => {
    for (const html of parityBodies) {
      for (const budget of [1, 2, 3, 7, 1_000, Number.POSITIVE_INFINITY]) {
        const scan = scanOf(html, budget);
        const whole = parseNativeRanges(html, scan, { from: 0, to: scan.spans.length });
        // The anchor: re-emitted from the built tree and decoded, the range's
        // nodes have to give the document the whole-body decode gives.
        const original = decodeNoteDocumentNative(envelope(html), BINDING).document;
        expect(blankTokens(decodeNodes(html, scan, whole.nodes)), `${html} @${budget}`).toEqual(
          blankTokens(original),
        );
        // The raw slices have to reconstruct the body's own bytes too, up to the
        // whitespace the decoder never sees.
        expect(blankTokens(fromSource(html, scan, whole.nodes)), `${html} @${budget} raw`).toEqual(
          blankTokens(original),
        );
        for (const runs of partitions(scan.spans.length)) {
          const nodes = runs.flatMap(
            ([from, to]) => parseNativeRanges(html, scan, { from, to }).nodes,
          );
          // Whitespace strings included: the concatenation is the whole parse.
          expect(nodes, `${html} @${budget} ${runs.map((r) => r.join("-")).join(",")}`).toEqual(
            whole.nodes,
          );
          // Each range's nodes are exactly the bytes the scan said it owns, so a
          // range cannot silently end early or absorb its neighbour's bytes.
          for (const [from, to] of runs) {
            const one = parseNativeRanges(html, scan, { from, to });
            const span = scan.spans[from]!;
            expect(sourceOf(one.nodes), `${html} @${budget} [${from},${to})`).toBe(
              html.slice(span.start, scan.spans[to - 1]!.end),
            );
          }
        }
      }
    }
  });

  it("keeps the scan's count and ends at the span's own end", () => {
    const rows: readonly (readonly [string, number])[] = [
      ["<p>a</p><p>b</p><p>c</p>", 0],
      [wrap("<p>a</p><p>b</p><p>c</p>"), 1],
      [body, 0],
      [wrap(body), 1],
      ["\n<p>a</p>", 1],
      [wrap("\n<p>a</p>"), 2],
    ];
    for (const [html, firstCount] of rows) {
      const scan = scanOf(html, 1);
      const spans = scan.spans;
      expect(spans[0]!.count, html).toBe(firstCount);
      for (let index = 0; index < spans.length; index++) {
        const span = spans[index]!;
        const one = parseNativeRanges(html, scan, { from: index, to: index + 1 });
        expect(one.count, `${html} #${index}`).toBe(span.count + span.tokens);
        expect(sourceOf(one.nodes), `${html} #${index}`).toBe(html.slice(span.start, span.end));
      }
      const whole = parseNativeRanges(html, scan, { from: 0, to: spans.length });
      const last = spans.at(-1)!;
      expect(whole.count, html).toBe(last.count + last.tokens);
      // Continuity is exact between spans: the returned count is the next
      // span's seed, so a range cannot lose or recount a token.
      for (let index = 1; index < spans.length; index++)
        expect(spans[index]!.count, html).toBe(spans[index - 1]!.count + spans[index - 1]!.tokens);
    }
  });

  it("counts a leading whitespace run as a token before the first entry", () => {
    // The brief's first version of the rule said a container body starts at one.
    // It does not when whitespace precedes the first entry: a whitespace text
    // run is a token like any other, and the container's own tag is another.
    const rows: readonly (readonly [string, number])[] = [
      ["<p>a</p>", 0],
      ["\n<p>a</p>", 1],
      ["\n\n  <p>a</p>", 1],
      [wrap("<p>a</p>"), 1],
      [wrap("\n<p>a</p>"), 2],
      [wrap("\n\n  <p>a</p>"), 2],
    ];
    for (const [html, expected] of rows) {
      const scan = scanOf(html, 1);
      expect(scan.spans[0]!.count, html).toBe(expected);
      const one = parseNativeRanges(html, scan, { from: 0, to: 1 });
      // The whitespace before the first entry is outside every span, so the
      // range starts at the entry and never emits it.
      expect(typeof one.nodes[0], html).toBe("object");
      expect((one.nodes[0] as { tag: string }).tag, html).toBe("p");
      expect(one.count, html).toBe(expected + scan.spans[0]!.tokens);
    }
  });

  it("refuses the token past the cap, even when it crosses a span boundary", () => {
    // A modest body pins the counter's ordinary behaviour. The exact-cap body
    // is not decoded whole here: at the 4 MiB second-step cap it is 32 MB of
    // `<br>` and a whole decode of it is minutes of validator work.
    const modest = "<br>".repeat(100_000);
    const scan = scanOf(modest, Number.POSITIVE_INFINITY);
    expect(scan.spans).toHaveLength(1);
    expect(scan.spans[0]!.tokens).toBe(100_000);
    expect(parseNativeRanges(modest, scan, { from: 0, to: 1 }).count).toBe(100_000);
    expect(reasonOf(() => decodeNoteDocumentNative(envelope(modest), BINDING))).toBeUndefined();

    // The scan itself is not off by one: the body at the cap scans, one more
    // token refuses. One span budget for both keeps 2M span jobs out of it;
    // the counter is independent of the span split.
    const atCap = "<br>".repeat(MAX_NATIVE_PARSE_TOKENS);
    const capScan = scanOf(atCap, Number.POSITIVE_INFINITY);
    expect(capScan.spans).toHaveLength(1);
    expect(capScan.spans[0]!.tokens).toBe(MAX_NATIVE_PARSE_TOKENS);
    expect(reasonOf(() => scanNativeSpans(`${atCap}<br>`, Number.POSITIVE_INFINITY))).toBe(
      "document_too_complex",
    );

    // The crossing case is a hand-built scan result: the scan would have
    // refused a body carrying more than the cap, so no real result can hold
    // spans whose counts sum past it. What it pins is that the range parse
    // seeds its counter from the scan instead of starting at zero, so the cap
    // holds across a boundary exactly as it does inside one parse.
    const crossing: NativeSpanScanResult = {
      container: undefined,
      spans: [
        { start: 0, end: 8, tokens: 3, count: MAX_NATIVE_PARSE_TOKENS - 4 },
        { start: 8, end: 15, tokens: 2, count: MAX_NATIVE_PARSE_TOKENS - 1 },
      ],
      deferred: undefined,
    };
    const html = "<p>a</p><p></p>";
    // The span before the boundary finishes four short of the cap.
    expect(parseNativeRanges(html, crossing, { from: 0, to: 1 }).count).toBe(
      MAX_NATIVE_PARSE_TOKENS - 1,
    );
    // The two-token span takes the count to the cap and then one past it.
    expect(reasonOf(() => parseNativeRanges(html, crossing, { from: 1, to: 2 }))).toBe(
      "document_too_complex",
    );
    // And the same body decoded whole (from a zero count) is fine.
    expect(reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING))).toBeUndefined();
  });

  it("pins the precondition that the scan refuses first, and refuses a bad token in its own bytes", () => {
    for (const html of refusing) {
      // This is a precondition of the range parse, not a property of it: the
      // scan refuses first and in the decoder's own class, so the chunked
      // reader has no scan result to hand a range. The gate is closed before a
      // range parse can run on a body the whole parse rejects.
      const decoded = reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING));
      expect(
        reasonOf(() => scanNativeSpans(html, 4)),
        html.slice(0, 30),
      ).toBe(decoded);
      // The bare scan either raises the refusal or hands the tolerated fault
      // back; either way it is the decoder's reason, and either way it is a
      // refusal rather than a result a range could be parsed from.
      expect(scanOutcome(html, 4), html.slice(0, 30)).toBe(decoded);
      expect(nativeFailureClass(reasonOf(() => scanNativeSpans(html, 4)) as never)).toBe(
        nativeFailureClass(decoded as never),
      );
    }
    // A refusing token that a hand-built split puts inside a range still refuses
    // there, with the reason the decoder gives for the same bytes. The scan
    // cannot produce this split (it refuses the whole body first), so the split
    // is hand-built; the point is the range's own bytes decide.
    const html = "<p>a</p></p>";
    const split: NativeSpanScanResult = {
      container: undefined,
      spans: [
        { start: 0, end: 8, tokens: 3, count: 0 },
        { start: 8, end: 12, tokens: 1, count: 3 },
      ],
      deferred: undefined,
    };
    expect(reasonOf(() => parseNativeRanges(html, split, { from: 0, to: 1 }))).toBeUndefined();
    expect(reasonOf(() => parseNativeRanges(html, split, { from: 1, to: 2 }))).toBe(
      "mismatched_tag",
    );
    expect(reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING))).toBe(
      "mismatched_tag",
    );
  });

  it("hands a tolerated fault back instead of settling it", () => {
    // Every one of these is tolerated by the parse, and the decoder then refuses
    // more severely on block work the range parse never does. A range that
    // settled its own fault would answer with a class the decoder never gives.
    // The decoder refuses more severely on the list block's serialized
    // size (over the block cap at the 1 MiB first-step constants), which
    // the scan never builds.
    const longList = `<ul>${"<li>x</li>".repeat(360_000)}</ul>`;
    const rows: readonly (readonly [string, string])[] = [
      [`<p>a</p>${longList}\r\n`, "crlf_line_ending"],
      [`<p data-x="1" foo="1">a</p>${longList}`, "attr_unrecognised"],
      [`<p><a href="#x">a</a></p>${longList}`, "url_inert"],
    ];
    for (const [html, tolerated] of rows) {
      const scan = scanOf(html, 4);
      expect(scan.deferred, html.slice(0, 20)).toBe(tolerated);
      const whole = parseNativeRanges(html, scan, { from: 0, to: scan.spans.length });
      // The parse's own fault comes back on the result. The CRLF row is the
      // exception: its fault is at the end of the body, outside the spans, and
      // the range parse never cleans, so the scan owns it (see the next test).
      expect(whole.deferred, html.slice(0, 20)).toBe(
        tolerated === "crlf_line_ending" ? undefined : tolerated,
      );
      // And it is never raised, however the range is split.
      for (const stepTokens of [1, 2, 7, Number.POSITIVE_INFINITY]) {
        expect(
          reasonOf(() =>
            parseNativeRanges(html, scan, {
              from: 0,
              to: scan.spans.length,
              stepTokens,
            }),
          ),
          `${html.slice(0, 20)} @${stepTokens}`,
        ).toBeUndefined();
      }
      // The decoder refuses more severely on its own block work; that divergence
      // is real, belongs to C4c, and is why the fault is not settled here.
      expect(reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING))).toBe(
        "document_bounds_exceeded",
      );
    }
  });

  it("keeps the first tolerated fault across steps", () => {
    // Two tolerated faults of equal severity in different spans. The first one
    // the parse meets wins, whatever the step size: a range that reset the fault
    // at each step would answer with the second, and one that settled it would
    // throw instead of returning.
    const html = wrap('<p dir="x">a</p><p data-x="1" foo="2">b</p>');
    const scan = scanOf(html, 1);
    expect(scan.spans).toHaveLength(2);
    // The two faults are different, so which one wins is observable.
    expect(parseNativeRanges(html, scan, { from: 0, to: 1 }).deferred).toBe("dir_unrecognised");
    expect(parseNativeRanges(html, scan, { from: 1, to: 2 }).deferred).toBe("attr_unrecognised");
    // Each range owns only its own fault: the scan's deferred is not used to
    // seed a range, so a later range does not inherit an earlier one.
    const outcomes = new Set<string | undefined>();
    for (const stepTokens of [1, 2, 3, 7, Number.POSITIVE_INFINITY]) {
      outcomes.add(parseNativeRanges(html, scan, { from: 0, to: 2, stepTokens }).deferred);
    }
    expect([...outcomes]).toEqual(["dir_unrecognised"]);
  });

  it("steps the parse without changing what it returns", () => {
    const html = wrap(body.repeat(2));
    const scan = scanOf(html, 4);
    const request = { from: 0, to: scan.spans.length };
    const reference = parseNativeRanges(html, scan, request);
    const total = scan.spans.reduce((sum, span) => sum + span.tokens, 0);
    expect(total).toBeGreaterThan(50);
    // Rebuilding the container's opening tag is one budgeted parse of the
    // body's first token, so it counts as a step of its own.
    const containerStep = scan.container === undefined ? 0 : 1;
    expect(containerStep).toBe(1);
    for (const stepTokens of [1, 2, 7, Number.POSITIVE_INFINITY]) {
      const stepped = parseNativeRangesStepped(html, scan, { ...request, stepTokens });
      expect(stepped.result, `@${stepTokens}`).toEqual(reference);
      // A step budget is obeyed exactly: each step takes the budget or what is
      // left, never the whole range. A parse that ignored `stepTokens` would
      // take one step here at every budget.
      expect(stepped.steps, `@${stepTokens}`).toBe(
        (stepTokens === Number.POSITIVE_INFINITY ? 1 : Math.ceil(total / stepTokens)) +
          containerStep,
      );
    }
    expect(parseNativeRangesStepped(html, scan, { ...request, stepTokens: 1 }).steps).toBe(
      total + containerStep,
    );
  });

  it("restates a container's tolerated fault in every range, as the scan does", () => {
    // Rebuilding the container's opening tag runs the same attribute rules, so a
    // fault tolerated there lands in the range's deferred too — even in a range
    // that contains no fault of its own. The scan already reported it, and only
    // uninterpretable faults defer, so C4c's scan-first merge can only tie it,
    // never raise it. This test exists so that merge author sees the duplicate.
    const html = '<div data-type="document" foo="1"><p>a</p><p>b</p></div>';
    const scan = scanOf(html, 1);
    expect(scan.deferred).toBe("attr_unrecognised");
    expect(scan.spans).toHaveLength(2);
    expect(parseNativeRanges(html, scan, { from: 0, to: 1 }).deferred).toBe("attr_unrecognised");
    expect(parseNativeRanges(html, scan, { from: 1, to: 2 }).deferred).toBe("attr_unrecognised");
    expect(parseNativeRanges(html, scan, { from: 0, to: 2 }).deferred).toBe("attr_unrecognised");
  });

  it("rejects a range or a step that is the caller's mistake, not the body's", () => {
    const html = wrap(body);
    const scan = scanOf(html, 4);
    const count = scan.spans.length;
    const badRanges: readonly NativeRangeRequest[] = [
      { from: -1, to: 1 },
      { from: 0, to: 0 },
      { from: 1, to: 0 },
      { from: 2, to: 1 },
      { from: 0, to: count + 1 },
      { from: 1.5, to: 2 },
      { from: 0, to: 1.5 },
      { from: Number.NaN, to: 1 },
      { from: 0, to: Number.NaN },
      { from: 0, to: Number.POSITIVE_INFINITY },
    ];
    for (const request of badRanges) {
      let thrown: unknown;
      try {
        parseNativeRanges(html, scan, request);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, JSON.stringify(request)).toBeInstanceOf(RangeError);
      // It is not a document refusal: no body can explain the caller's range.
      expect(thrown).not.toBeInstanceOf(NoteDocumentNativeError);
    }
    for (const stepTokens of [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => parseNativeRanges(html, scan, { from: 0, to: 1, stepTokens })).toThrow(
        RangeError,
      );
      expect(() => parseNativeRangesStepped(html, scan, { from: 0, to: 1, stepTokens })).toThrow(
        RangeError,
      );
    }
    // Infinity is not a step size but "one step", and is accepted.
    expect(() =>
      parseNativeRanges(html, scan, { from: 0, to: 1, stepTokens: Number.POSITIVE_INFINITY }),
    ).not.toThrow();
  });

  it("leaves a fault outside its spans to the scan", () => {
    // `clean` runs once, over the whole body, in the scan. The range parse does
    // not clean a slice: doing so would re-defer the scan's CRLF fault and could
    // misjudge a carriage return whose pair falls across a slice edge. A CRLF
    // inside a span is still seen, because text is decoded through the same
    // entity pass; one outside every span is the scan's alone.
    const outside = wrap("\r\n<p>a</p>");
    const scan = scanOf(outside, 1);
    expect(scan.deferred).toBe("crlf_line_ending");
    const whole = parseNativeRanges(outside, scan, { from: 0, to: scan.spans.length });
    expect(whole.deferred).toBeUndefined();
    const inside = wrap("<p>a</p>\r\n<p>b</p>");
    const innerScan = scanOf(inside, 1);
    expect(innerScan.deferred).toBe("crlf_line_ending");
    expect(parseNativeRanges(inside, innerScan, { from: 0, to: 2 }).deferred).toBe(
      "crlf_line_ending",
    );
    // The scan still refuses the body on its own; the range never settles it.
    expect(reasonOf(() => scanNativeSpans(outside, 1))).toBe("crlf_line_ending");
  });

  it("parses CRLF bodies range by range like the decoder parses them whole", () => {
    // The decoder refuses a CRLF body at the end of its scan, so document
    // equality is not the anchor here; the same refusal from the same rebuilt
    // bytes is. Node parity still has to hold at every budget and split.
    const html = wrap("<p>a</p>\r\n<p>b</p>\r\n<p>c</p>");
    for (const budget of [1, 3, 7, Number.POSITIVE_INFINITY]) {
      const scan = scanOf(html, budget);
      const whole = parseNativeRanges(html, scan, { from: 0, to: scan.spans.length });
      for (const runs of partitions(scan.spans.length)) {
        const nodes = runs.flatMap(
          ([from, to]) => parseNativeRanges(html, scan, { from, to }).nodes,
        );
        expect(nodes, `${budget} ${runs.length}`).toEqual(whole.nodes);
      }
      expect(reasonOf(() => decodeNodes(html, scan, whole.nodes))).toBe(
        reasonOf(() => decodeNoteDocumentNative(envelope(html), BINDING)),
      );
    }
  });
});
