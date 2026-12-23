/**
 * The streaming fallback's text fidelity: no merged words, no dropped or
 * reordered characters.
 *
 * For every fallback-routed shape and a deterministic fuzz corpus, the
 * fallback's Markdown rendered back to plain text must equal the source HTML's
 * text content, with whitespace runs normalised the same way on both sides.
 * Markup may differ (the fallback is the degraded renderer); the text a reader
 * sees may not.
 */

import { describe, expect, it } from "vitest";

import { noteHtmlStreamingMarkdown } from "../src/core/note-html-streaming-markdown.js";

const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Decode the entities the tokenizer decodes, for the source-text oracle. */
function decodeEntities(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code =
        entity[1]?.toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return "";
      if (code >= 0xd800 && code <= 0xdfff) return "";
      return String.fromCodePoint(code);
    }
    return NAMED[entity.toLowerCase()] ?? match;
  });
}

const normalise = (value: string): string => value.replace(/\s+/g, " ").trim();

/** Elements that separate words; every other tag is inline and separates nothing. */
const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "aside",
  "figure",
  "figcaption",
  "details",
  "summary",
  "blockquote",
  "pre",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "dl",
  "dt",
  "dd",
  "hr",
  "br",
]);

const VOID_TAGS = new Set(["br", "hr", "img", "input", "col", "source"]);

/**
 * The text a browser reader sees: block tags separate words, inline tags do
 * not, and a close tag that matches nothing is ignored (exactly as the
 * tokenizer's own stack ignores it). Script and style contents are not text.
 */
function sourceText(html: string): string {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<![CDATA[[\s\S]*?\]\]>/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  let text = "";
  const stack: string[] = [];
  const pattern = /<\s*(\/?)\s*([a-zA-Z][\w-]*)([^>]*)>/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    text += decodeEntities(body.slice(last, match.index));
    last = pattern.lastIndex;
    const closing = match[1] === "/";
    const tag = match[2]!.toLowerCase();
    const selfClosing = VOID_TAGS.has(tag) || /\/\s*$/.test(match[3] ?? "");
    const inPre = stack.includes("pre");
    if (closing) {
      const at = stack.lastIndexOf(tag);
      if (at === -1) continue;
      stack.length = at;
      if (BLOCK_TAGS.has(tag) && !inPre) text += " ";
    } else if (selfClosing) {
      if (BLOCK_TAGS.has(tag) && !inPre) text += " ";
    } else {
      stack.push(tag);
      if (BLOCK_TAGS.has(tag) && !inPre) text += " ";
    }
  }
  text += decodeEntities(body.slice(last));
  return normalise(text);
}

/**
 * The fallback's Markdown reduced to the text it renders.
 *
 * Fenced content and backslash-escaped characters are protected first, so the
 * inline cleanup cannot mistake literal text for syntax, then restored.
 */
function renderedText(markdown: string): string {
  const protectedSegments: string[] = [];
  const protect = (value: string): string => `\u0000${protectedSegments.push(value) - 1}\u0000`;
  const lines = markdown.split("\n");
  const kept: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const fenceMatch = /^(`{3,})\s*$/.exec(line.trim());
    if (fence === undefined) {
      if (fenceMatch !== null) {
        fence = fenceMatch[1]!;
        continue;
      }
    } else {
      // Only a run at least as long as the opener closes it; shorter runs
      // are literal content.
      if (fenceMatch !== null && line.trim().length >= fence.length) {
        fence = undefined;
        continue;
      }
      kept.push(protect(line));
      continue;
    }
    // A table separator row carries no text.
    if (/^\s*\|?[\s:-]*-[\s:|-]*\|?\s*$/.test(line)) continue;
    kept.push(line);
  }
  let text = kept.join("\n");
  // Escaped punctuation is literal text, not syntax.
  text = text.replace(/\\([!-/:-@[-`{-~])/g, (_match, ch: string) => protect(ch));
  // Images are markers, not source text.
  text = text.replace(/\[image\]/g, "");
  // Links keep their label; this runs before task boxes, whose "[x]" a link
  // label can look like.
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[(x| )\]\s*/g, "");
  // Inline code: drop the delimiters, keep the content.
  text = text.replace(/(`+)([\s\S]*?)\1/g, "$2");
  // Emphasis and strike markers.
  text = text.replace(/\*\*|~~|\*/g, "");
  // Block structure: headings, quotes, list markers.
  text = text.replace(/^\s{0,3}#{1,6}(?:\s+|$)/gm, "");
  text = text.replace(/^(?:\s{0,3}>\s?)+/gm, "");
  text = text.replace(/^\s*(?:[-+]|\d{1,9}\.)(?:\s+|$)/gm, "");
  text = text.replace(/^\s*---(?=\s|$)/gm, "");
  // Table pipes are layout.
  text = text.replace(/\|/g, " ");
  text = text.replace(
    // eslint-disable-next-line no-control-regex -- the placeholder is a NUL pair
    /\u0000(\d+)\u0000/g,
    (_match, index: string) => protectedSegments[Number(index)]!,
  );
  return normalise(text);
}

/** A deterministic PRNG so the corpus is the same on every run. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const WORDS = ["alpha", "beta", "gamma", "délta", "日本", "😀", "x", "word", "a b"];
const EXTRAS = [
  "<br>",
  "<hr>",
  '<img src="x">',
  " ",
  "  ",
  "\n",
  "&amp;",
  "&lt;tag&gt;",
  "&nbsp;",
  "&#96;",
  "<!-- comment -->",
  "<script>ignored()</script>",
  "<style>.x{}</style>",
  "`tick`",
  "````",
  "|",
  "*",
  "_",
  "\\",
  "<![CDATA[hidden]]>",
];

function fuzzCase(random: () => number): string {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
  const wrap = (inner: string): string => {
    const pairs = [
      ["<p>", "</p>"],
      ["<div>", "</div>"],
      ["<b>", "</b>"],
      ["<strong>", "</strong>"],
      ["<em>", "</em>"],
      ["<i>", "</i>"],
      ["<s>", "</s>"],
      ["<code>", "</code>"],
      ["<blockquote>", "</blockquote>"],
      ["<h3>", "</h3>"],
      ['<a href="https://example.invalid/x">', "</a>"],
      ["<ul><li>", "</li></ul>"],
      ["<ol><li>", "</li></ol>"],
      ["<table><tr><td>", "</td></tr></table>"],
      ["<span>", "</span>"],
    ] as const;
    const [open, close] = pick(pairs);
    return `${open}${inner}${close}`;
  };
  const parts: string[] = [];
  const length = 2 + Math.floor(random() * 12);
  for (let index = 0; index < length; index += 1) {
    const roll = random();
    if (roll < 0.35) parts.push(pick(WORDS));
    else if (roll < 0.55) parts.push(" ");
    else if (roll < 0.8) parts.push(wrap(pick(WORDS)));
    else parts.push(pick(EXTRAS));
  }
  return `<div data-type="document">${parts.join("")}</div>`;
}

describe("streaming fallback text fidelity", () => {
  const shapes: ReadonlyArray<readonly [string, string]> = [
    ["inline marks at word boundaries", "<p>Hello <b>bold</b> world <em>two</em> three</p>"],
    ["nested marks", "<p>one <strong>two <em>three</em> four</strong> five</p>"],
    ["link between words", '<p>x <a href="https://e.invalid">link</a> y</p>'],
    ["table with inline marks", "<table><tr><td>a <em>b</em> c</td><td>d</td></tr></table>"],
    ["entities", "<p>a &amp; b &lt;c&gt; &#96;d&#96;</p>"],
    ["inline code with backticks", "<p>use <code>a `b` c</code> here</p>"],
    ["pre with a backtick run", "<pre><code>````\n&lt;img src=x&gt;\n````</code></pre>"],
    ["nested pre", "<pre>a<pre>b</pre>c</pre>"],
    ["nested pre at the start", "<pre><pre>x</pre>y</pre>"],
    ["nested pre inside code", "<pre><code>a<pre>b</pre>c</code></pre>"],
    ["triple-nested pre", "<pre>a<pre>b<pre>c</pre>d</pre>e</pre>"],
    ["unmatched pre close", "<pre>a</pre></pre>"],
    ["unclosed pre with backticks", "<pre>a ```` b"],
    ["nested code", "<code>a<code>b</code>c</code>"],
    ["triple-nested code", "<code>a<code>b<code>c</code>d</code>e</code>"],
    ["nested code with backticks", "<code>a<code>`b`</code>c</code>"],
    // No flanking text outside the nested pre: a block boundary inside a code
    // span makes the source-text oracle insert a word separator, while a code
    // span keeps the text literal. The ordering case (text on both sides) is
    // asserted exactly in note-html-streaming-markdown.test.ts.
    ["code inside pre inside code", "<code><pre>abc</pre></code>"],
    ["unmatched code close", "<code>a</code></code>"],
    ["unclosed code", "<code>a `b"],
    ["script and style", "<p>kept</p><script>hidden()</script><style>.x{}</style>"],
    ["malformed nesting", "<p>alpha<div>beta<span>gamma</p>delta</span>epsilon"],
    ["unicode", "<p>déjà 日本語 😀 <b>gras</b> fin</p>"],
    ["list with marks", "<ul><li>a <b>b</b> c</li><li>d</li></ul>"],
    ["blockquote", "<blockquote><p>quoted <i>words</i> here</p></blockquote>"],
  ];

  for (const [name, html] of shapes) {
    it(`keeps the text of ${name}`, () => {
      expect(renderedText(noteHtmlStreamingMarkdown(html))).toBe(sourceText(html));
    });
  }

  it("keeps the text of 500 fuzzed documents", () => {
    const random = prng(0x5eed);
    const failures: string[] = [];
    for (let index = 0; index < 500; index += 1) {
      const html = fuzzCase(random);
      const expected = sourceText(html);
      const actual = renderedText(noteHtmlStreamingMarkdown(html));
      if (actual !== expected)
        failures.push(`#${index}\n  html: ${html}\n  want: ${expected}\n  got:  ${actual}`);
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });
});
