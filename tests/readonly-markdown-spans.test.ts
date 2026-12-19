/**
 * C4d-2 — the read-only fallback renderer's own span scanner.
 *
 * The fallback tokenizer is more lenient than the strict document parser, so
 * this file's oracle is the whole fallback render (`noteHtmlReadonlyMarkdown`),
 * not the native document. The gate is the C0 property for this renderer:
 * rendering whole top-level entries separately and joining them reproduces the
 * one-pass output, at every budget and step size, and the cap refusals are the
 * same whole-note refusals.
 *
 * The two linearity stress inputs in `note-html-readonly-markdown.test.ts`
 * (8 MB of unterminated openers/comments) are deliberately absent: they exceed
 * the production byte cap to exercise the scanner's linear form, so they cannot
 * be rendered through the capped path.
 */

import { describe, expect, it } from "vitest";
import { scanNativeSpans } from "../src/core/note-document-native.js";
import {
  READONLY_HTML_LIMITS,
  noteHtmlReadonlyMarkdown,
  readonlySpanMarkdown,
  readonlySpansMarkdown,
  startReadonlyHtmlWalk,
} from "../src/core/note-html-readonly-markdown.js";
import { scanReadonlySpans, startReadonlySpanScan } from "../src/core/note-html-readonly-spans.js";
import { PROJECTION_HTML_BYTES } from "../src/core/size-limits.js";

const BUDGETS = [1, 2, 3, 7, Number.POSITIVE_INFINITY] as const;
const STEPS = [1, 2, 7, Number.POSITIVE_INFINITY] as const;

/**
 * Every functional fixture in `note-html-readonly-markdown.test.ts`, plus the
 * extras C4d-2 calls out: nested lists, tables, lenient markup the strict parser
 * rejects, CRLF, entities, whitespace between blocks and a body with no
 * elements. The name is only for the test report.
 */
const fixtures: ReadonlyArray<readonly [string, string]> = [
  [
    "headings and decoration",
    '<h4><span style="color:red"><strong>Hi</strong></span></h4><h6>x</h6>',
  ],
  ["hash tag and equals prose", "<p>#tag</p><p>= label</p>"],
  [
    "nested lists, ordered starts and checklists",
    '<ol start="3"><li>A<ul><li>B</li></ul></li></ol><ul class="checklist"><li class="checklist--item checked"><p>Done</p></li><li class="checklist--item"><p>Todo</p></li></ul>',
  ],
  ["list marker in a label", "<ul><li><p>- literal</p></li></ul>"],
  ["inline span with br", "<span>Notes:<br />- Settings</span>"],
  [
    "table, code, quote and links",
    '<table><colgroup><col></colgroup><tbody><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></tbody></table><pre><code class="language-ts">let x=1</code></pre><blockquote><p>q</p></blockquote><a href="javascript:alert(1)">bad</a><a href="https://example.com">ok</a>',
  ],
  [
    "active content and placeholders",
    '<script>secret</script><style>x</style><img src="https://private/x" alt="leak"><div data-type="attachment" data-name="report.pdf">x</div><x-foo>custom &amp; text</x-foo>',
  ],
  ["malformed unclosed markup", "<p>unfinished <b>mark"],
  ["raw unknown tag", "<p>before</p><x-foo>after</x-foo>"],
  ["entities remain text", "<p>&lt;script&gt;safe&lt;/script&gt;</p>"],
  ["link delimiters", '<a href="https://example.test/a)b]">x]y)</a>'],
  ["nested link text", '<a href="https://example.test/">[x](https://evil.test)</a>'],
  ["href parentheses", '<a href="https://example.test/a(b">t</a>'],
  ["invalid numeric entities", "<p>a&#xD800;b&#1114112;c&#55296;d</p>"],
  ["image syntax neutralized", '<p>!<a href="https://safe.test">x</a></p>'],
  ["backticks in text", "<p>`hello`</p>"],
  ["heading marker in text", "<p># not heading</p>"],
  ["list marker in text", "<p>- not list</p>"],
  ["ordered marker in text", "<p>1. not list</p>"],
  ["emphasis characters", "<p>a*b_c~d|e</p>"],
  ["br inside link", '<a href="https://safe.test">a<br>b</a>'],
  ["code span", "<p><code>a_b</code></p>"],
  ["br in heading", "<h2>x<br># forged</h2>"],
  ["br in list label", "<ul><li>x<br>- forged</li></ul>"],
  ["pipes in table cells", "<table><tr><td>x| forged | cell</td></tr></table>"],
  ["code fence cannot be broken", "<pre><code>x```# injected```</code></pre>"],
  ["attachment name escaped", '<div data-type="attachment" data-name="a`b*c_d!e.pdf">x</div>'],
  ["blockquote text", "<blockquote><p># h</p><p>- l</p></blockquote>"],
  ["br in blockquote", "<blockquote><p>a<br># b</p></blockquote>"],
  ["code block line breaks", "<pre><code>a\n  b\nc</code></pre><p>tail</p>"],
  ["br in code block", "<pre><code>a<br>b</code></pre>"],
  ["br in inline code", "<p><code>a<br>b</code></p>"],
  ["code block fence run", "<pre><code>x\n```\n# y\n```</code></pre>"],
  ["mailto", '<a href="mailto:a@example.test">email</a>'],
  ["unsafe link", '<a href="data:text/html,x">plain</a>'],
  ["task tokens exact", '<ul class="not-checklist"><li>one</li></ul>'],
  [
    "simple checklist",
    '<ul class="simple-checklist"><li class="simple-checklist--item checked">yes</li></ul>',
  ],
  [
    "thead and tbody table",
    "<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>D</td></tr></tbody></table>",
  ],
  [
    "attachment filename sanitized",
    '<div data-type="attachment" data-name="[bad]\nfile.pdf">x</div>',
  ],
  ["nested active content", "<p>a</p><script>x<script>nested</script>y</script><p>b</p>"],
  ["unmatched dangerous close", "</script><p>safe</p>"],
  ["controls and br", "<p>a\u0001<br>b\u007f</p>"],
  ["code language", '<pre><code class="language-ts onmouseover=bad">x</code></pre>'],
  ["unterminated comment swallows to >", "<!-- x >"],
  ["unterminated comment with only >", "<!-->"],
  ["empty comment", "<!---->"],
  ["declaration dropped", "<![CDATA[x]]>"],
  ["comment then text", "<!--a-->b"],
  ["empty close tag is literal", "</>"],
  ["close tag with a space is literal", "</ a>"],
  ["unterminated openers", "<a".repeat(1_000)],
  // Extras.
  [
    "deep nested list",
    "<ul><li>a<ul><li>b<ol><li>c</li><li>d</li></ol></li></ul></li><li>e</li></ul>",
  ],
  [
    "multi-row table",
    "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>",
  ],
  ["unclosed div", "<div><p>a"],
  ["lenient sibling paragraphs", "<p>a<p>b"],
  ["lenient inline nesting", "<b><i>x"],
  ["CRLF", "<p>a\r\nb</p><p>c\r\nd</p>"],
  ["entities", "<p>&amp; &lt; &#65; &nbsp; &rsquo;</p>"],
  ["whitespace between blocks", "<p>a</p>\n\n   <p>b</p>"],
  ["text with no elements", "plain text"],
  ["empty body", ""],
  ["whitespace-only body", "   "],
  ["root text around an element", "x<p>a</p>y"],
  ["literal openers", "<<a &&& <<"],
  [
    "mixed blocks",
    "<h2>T</h2><p>p</p><ul><li>x</li></ul><blockquote><p>q</p></blockquote><pre><code>c</code></pre><table><tr><td>d</td></tr></table>",
  ],
  ["comment between blocks", "<p>a</p><!-- c --><p>b</p>"],
  ["script between blocks", "<p>a</p><script>x</script><p>b</p>"],
  ["trailing unclosed script", "<p>a</p><script>x"],
  ["back-to-back blocks", "<p>a</p><p>b</p><p>c</p>"],
];

/**
 * Every offset at which the fallback tokenizer starts a whole top-level entry.
 *
 * This oracle is the scanner's own sink, so on its own it can only pin internal
 * consistency. The independent proof that a boundary is a whole top-level entry
 * is the join-equals-whole test: a cut inside an entry changes the render.
 */
function entryStarts(html: string): number[] {
  const starts: number[] = [];
  const walk = startReadonlyHtmlWalk(html, READONLY_HTML_LIMITS, {
    entry: (_token, start) => starts.push(start),
  });
  while (!walk.step(Number.POSITIVE_INFINITY)) {
    // One whole-body step.
  }
  return starts;
}

describe("read-only fallback span scan", () => {
  it.each(fixtures)(
    "%s: joined spans equal the whole render at every budget and step",
    (_name, html) => {
      const whole = noteHtmlReadonlyMarkdown(html);
      for (const budget of BUDGETS) {
        for (const step of STEPS) {
          const { spans } = scanReadonlySpans(html, budget, step);
          expect(readonlySpansMarkdown(html, spans), `budget ${budget}, step ${step}`).toBe(whole);
        }
      }
    },
  );

  it.each(fixtures)("%s: boundaries are whole top-level entries and spans abut", (_name, html) => {
    for (const budget of BUDGETS) {
      const { spans } = scanReadonlySpans(html, budget);
      if (spans.length === 0) {
        expect(noteHtmlReadonlyMarkdown(html)).toBe("");
        continue;
      }
      // The spans cover the body: nothing is outside them, so the only bytes
      // "outside" are the empty range before offset 0 and after the end.
      expect(spans[0]!.start).toBe(0);
      expect(spans.at(-1)!.end).toBe(html.length);
      const starts = entryStarts(html);
      for (let index = 1; index < spans.length; index++) {
        expect(spans[index]!.start).toBe(spans[index - 1]!.end);
        // Sink-oracle consistency; the join test is the independent boundary proof.
        expect(starts).toContain(spans[index]!.start);
      }
      for (const span of spans) {
        expect(span.end).toBeGreaterThan(span.start);
        expect(span.tokens).toBeGreaterThan(0);
      }
    }
  });

  it("pins each span's token count as the seed for the next span", () => {
    for (const [name, html] of fixtures) {
      for (const budget of BUDGETS) {
        const { spans } = scanReadonlySpans(html, budget);
        if (spans.length === 0) continue;
        expect(spans[0]!.count, `${name}: first span count`).toBe(0);
        for (let index = 1; index < spans.length; index++)
          expect(spans[index]!.count, `${name}: budget ${budget}, span ${index}`).toBe(
            spans[index - 1]!.count + spans[index - 1]!.tokens,
          );
        const walk = startReadonlyHtmlWalk(html, READONLY_HTML_LIMITS);
        while (!walk.step(Number.POSITIVE_INFINITY)) {
          // One whole-body step.
        }
        const last = spans.at(-1)!;
        expect(last.count + last.tokens, `${name}: budget ${budget}, last span`).toBe(walk.tokens);
      }
    }
  });

  it("renders one span without needing its neighbours", () => {
    const html = "<p>a</p><p>b</p><ul><li>c</li></ul>";
    const { spans } = scanReadonlySpans(html, 1);
    expect(spans.length).toBeGreaterThan(1);
    for (const span of spans) expect(() => readonlySpanMarkdown(html, span)).not.toThrow();
  });

  it("steps advance at most the requested tokens and resume where they stopped", () => {
    const html = "<p>a</p><p>b</p><ul><li>c</li></ul>";
    const walk = startReadonlyHtmlWalk(html, READONLY_HTML_LIMITS);
    expect(walk.step(1)).toBe(false);
    expect(walk.tokens).toBe(1);
    expect(walk.step(2)).toBe(false);
    expect(walk.tokens).toBe(3);
    while (!walk.step(1)) {
      // Resume one token at a time.
    }
    expect(walk.done).toBe(true);

    const scan = startReadonlySpanScan(html, 2);
    expect(scan.done).toBe(false);
    expect(scan.step(1)).toBe(false);
    expect(scan.done).toBe(false);
    while (!scan.step(1)) {
      // Resume one token at a time.
    }
    expect(scan.done).toBe(true);
    expect(scan.take().spans.length).toBeGreaterThan(0);
  });

  it("refuses invalid steps with a RangeError before any work", () => {
    for (const step of [0, -1, 1.5, Number.NaN]) {
      expect(() => scanReadonlySpans("<p>a</p>", 1, step)).toThrow(RangeError);
      expect(() => startReadonlySpanScan("<p>a</p>", 1).step(step)).toThrow(RangeError);
    }
  });

  it("never cuts inside a top-level element, however small the budget", () => {
    const html = "<ul><li>a</li><li>b</li></ul><p>c</p>";
    const p = html.indexOf("<p>");
    for (const budget of [1, 2, 3]) {
      const { spans } = scanReadonlySpans(html, budget);
      // The list is one entry and the paragraph is the next; the list's items
      // are not boundaries even when the budget is one token.
      expect(spans).toHaveLength(2);
      expect(spans[0]).toMatchObject({ start: 0, end: p });
      expect(spans[1]!.start).toBe(p);
    }
  });

  it("treats a missing, zero, negative, NaN or infinite budget as one span", () => {
    const html = "<p>a</p><p>b</p><p>c</p>";
    for (const budget of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      undefined as unknown as number,
    ]) {
      const { spans } = scanReadonlySpans(html, budget);
      expect(spans).toHaveLength(1);
      expect(spans[0]!.start).toBe(0);
      expect(spans[0]!.end).toBe(html.length);
      expect(readonlySpansMarkdown(html, spans)).toBe(noteHtmlReadonlyMarkdown(html));
    }
  });

  it("refuses the same whole notes as the whole render", () => {
    // The byte bound is the whole note's, not a span's: this body is made of
    // many small blocks, each under the cap on its own.
    const chunk = "<p>a</p>";
    const byteOver = chunk.repeat(Math.ceil(PROJECTION_HTML_BYTES / chunk.length) + 1);
    expect(() => noteHtmlReadonlyMarkdown(byteOver)).toThrow("bounded HTML projection failed");
    expect(() => scanReadonlySpans(byteOver, 1)).toThrow("bounded HTML projection failed");

    // The byte cap is carried across spans: every `<br>` is its own span
    // at budget 1. At the 4 MiB second-step caps the byte bound
    // (PROJECTION_HTML_BYTES = 4 bytes × `<br>`) binds before the
    // 4,000,000 token cap, so the refusal point is the byte boundary —
    // carried across spans the same way, which is what this asserts for
    // both renderers.
    const tokenAt = "<br>".repeat(Math.floor(PROJECTION_HTML_BYTES / 4));
    const tokenOver = "<br>".repeat(Math.floor(PROJECTION_HTML_BYTES / 4) + 1);
    expect(() => noteHtmlReadonlyMarkdown(tokenAt)).not.toThrow();
    expect(() => scanReadonlySpans(tokenAt, 1, 7)).not.toThrow();
    expect(() => noteHtmlReadonlyMarkdown(tokenOver)).toThrow("bounded HTML projection failed");
    expect(() => scanReadonlySpans(tokenOver, 1, 7)).toThrow("bounded HTML projection failed");

    // Depth is the one stack's, checked after the same push. The stack includes
    // the root, so 63 nested divs fit under the depth-64 cap and 64 do not.
    const deepEnough = "<div>".repeat(63) + "x" + "</div>".repeat(63);
    const tooDeep = "<div>".repeat(64) + "x" + "</div>".repeat(64);
    expect(() => noteHtmlReadonlyMarkdown(deepEnough)).not.toThrow();
    const spans = scanReadonlySpans(deepEnough, 1).spans;
    expect(readonlySpansMarkdown(deepEnough, spans)).toBe(noteHtmlReadonlyMarkdown(deepEnough));
    expect(() => noteHtmlReadonlyMarkdown(tooDeep)).toThrow("bounded HTML projection failed");
    expect(() => scanReadonlySpans(tooDeep, 1)).toThrow("bounded HTML projection failed");
  });

  it("does not borrow the strict scanner's boundaries where the strict parser rejects", () => {
    const html = "<p>unfinished <b>mark";
    // The fallback renders it; the strict parser and its scanner cannot make a
    // document of it at all, so there are no strict boundaries to borrow.
    expect(() => noteHtmlReadonlyMarkdown(html)).not.toThrow();
    expect(() => scanNativeSpans(html, 1)).toThrow();
    const { spans } = scanReadonlySpans(html, 1);
    expect(spans.length).toBeGreaterThan(0);
    expect(spans[0]!.start).toBe(0);
    expect(spans.at(-1)!.end).toBe(html.length);
    expect(readonlySpansMarkdown(html, spans)).toBe(noteHtmlReadonlyMarkdown(html));
  });

  it("has different top-level boundaries from the strict scanner even when both scan", () => {
    // The fallback's top-level entry is the container itself; the strict
    // scanner's entries are the container's children, i.e. inside it. A slice
    // made at the strict offsets is not a whole fallback entry.
    const html = '<div data-type="document"><p>a</p><p>b</p></div>';
    const strict = scanNativeSpans(html, 1).spans;
    const fallback = scanReadonlySpans(html, 1).spans;
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.start).toBe(0);
    expect(strict[0]!.start).toBeGreaterThan(fallback[0]!.start);
    expect(fallback[0]!.end).toBe(html.length);
  });
});
