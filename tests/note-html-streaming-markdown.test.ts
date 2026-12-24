/**
 * The streaming fallback: complete, linear, iterative, resumable.
 *
 * These cases check content preservation (every text run appears, in order),
 * the Markdown shapes the fallback owes a reader, and that slicing the walk
 * cannot change the result. They deliberately do not pin an exact layout: the
 * streaming renderer is the degraded-but-complete path, and the tree renderer
 * keeps the exact-output tests.
 */

import { describe, expect, it } from "vitest";

import {
  noteHtmlStreamingMarkdown,
  startStreamingMarkdown,
} from "../src/core/note-html-streaming-markdown.js";

describe("streaming HTML to Markdown", () => {
  it("renders the ordinary block shapes", () => {
    const markdown = noteHtmlStreamingMarkdown(
      [
        "<h1>Title</h1>",
        "<p>First <strong>bold</strong> and <em>italic</em>.</p>",
        "<ul><li><p>one</p></li><li><p>two</p></li></ul>",
        "<blockquote><p>quoted</p></blockquote>",
        "<pre><code>const a = 1;</code></pre>",
        "<hr>",
        "<p>Tail.</p>",
      ].join(""),
    );
    expect(markdown).toContain("# Title");
    expect(markdown).toContain("**bold**");
    expect(markdown).toContain("*italic*");
    expect(markdown).toContain("- one");
    expect(markdown).toContain("- two");
    expect(markdown).toContain("> quoted");
    expect(markdown).toContain("const a = 1;");
    expect(markdown).toContain("---");
    expect(markdown).toContain("Tail.");
  });

  it("keeps every text run of a malformed body", () => {
    const html = "<p>alpha<div>beta<span>gamma</p>delta</span>epsilon";
    const markdown = noteHtmlStreamingMarkdown(html);
    for (const word of ["alpha", "beta", "gamma", "delta", "epsilon"]) {
      expect(markdown, word).toContain(word);
    }
  });

  it("renders links and images", () => {
    const markdown = noteHtmlStreamingMarkdown(
      '<p><a href="https://example.invalid/x">link</a> <img src="x"></p>',
    );
    expect(markdown).toContain("[link](https://example.invalid/x)");
    expect(markdown).toContain("[image]");
  });

  it("flattens a table instead of dropping it", () => {
    const markdown = noteHtmlStreamingMarkdown(
      "<table><tr><th>a</th><th>b</th></tr><tr><td>c</td><td>d</td></tr></table>",
    );
    expect(markdown).toContain("a | b");
    expect(markdown).toContain("--- | ---");
    expect(markdown).toContain("c | d");
  });

  it("drops script and style content", () => {
    const markdown = noteHtmlStreamingMarkdown(
      "<p>kept</p><script>hidden()</script><style>.x{}</style>",
    );
    expect(markdown).toContain("kept");
    expect(markdown).not.toContain("hidden");
    expect(markdown).not.toContain(".x{}");
  });

  it("is linear and complete at 4 MiB of many tiny blocks", () => {
    const unit = "<p>word</p>";
    const count = Math.floor(4_194_304 / unit.length);
    const html = `<div data-type="document">${unit.repeat(count)}</div>`;
    const markdown = noteHtmlStreamingMarkdown(html);
    expect(markdown.match(/word/g)?.length).toBe(count);
  }, 120_000);

  it("gives the same answer sliced as whole", () => {
    const html = `<div>${"<blockquote><p>a b</p><ul><li><p>c</p></li></ul></blockquote><pre>a<pre>b</pre>c</pre>".repeat(50)}</div>`;
    const whole = noteHtmlStreamingMarkdown(html);
    const handle = startStreamingMarkdown(html);
    while (!handle.step(7)) {
      // Walk in seven-token slices.
    }
    expect(handle.take()).toBe(whole);
  });

  it("never splits a surrogate pair at a flush boundary", () => {
    const emoji = "\u{1F600}";
    // Odd and even prefixes shift where the 65,536-code-unit flush lands.
    for (const prefix of ["a", "ab", "abc"]) {
      const markdown = noteHtmlStreamingMarkdown(`<p>${prefix}${emoji.repeat(40_000)}</p>`);
      expect(markdown, prefix).not.toContain("\uFFFD");
      expect(markdown, prefix).toBe(`${prefix}${emoji.repeat(40_000)}`);
    }
  });

  it.each([
    ["entity forms", "<pre>&#x000060;&#x000060;&#x000060;</pre>", 3],
    ["a close tag in an attribute", '<pre data-x="</pre>">````</pre>', 4],
    ["a close tag in a comment", "<pre><!-- </pre> -->````</pre>", 4],
  ])("fences %s from the decoded content", (_name, html, longest) => {
    const markdown = noteHtmlStreamingMarkdown(html);
    const fence = markdown.split("\n")[0]!;
    expect(fence).toMatch(/^`+$/);
    expect(fence.length).toBeGreaterThan(longest);
  });

  it("chooses each code fence from its own block, not the document", () => {
    // 200k backticks in prose must not lengthen the fence of a plain <pre>.
    const html = `<p>${"&#96;".repeat(200_000)}</p><pre>x</pre>`;
    const markdown = noteHtmlStreamingMarkdown(html);
    expect(markdown).toContain("```\nx");
    for (const run of markdown.match(/`+/g) ?? []) {
      expect(run.length, run).toBeLessThanOrEqual(4);
    }
  });

  /** The first fenced block: its fence line, and the content between fences. */
  function firstFencedBlock(markdown: string): { fence: string; content: string } {
    const lines = markdown.split("\n");
    const openAt = lines.findIndex((line) => /^`{3,}$/.test(line));
    expect(openAt, markdown).toBeGreaterThanOrEqual(0);
    const fence = lines[openAt]!;
    const closeAt = lines.indexOf(fence, openAt + 1);
    expect(closeAt, markdown).toBeGreaterThan(openAt);
    return { fence, content: lines.slice(openAt + 1, closeAt).join("\n") };
  }

  function longestBacktickRun(value: string): number {
    return Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  }

  // A <pre> opened inside another belongs to the outer block: nesting must
  // never lose the buffer or the text, only the outermost close decides the
  // fence, an unmatched close is harmless, and an unclosed pre still emits.
  it.each([
    ["a nested pre", "<pre>a<pre>b</pre>c</pre>", "abc"],
    ["a pre nested at the start", "<pre><pre>x</pre>y</pre>", "xy"],
    ["a nested pre inside code", "<pre><code>a<pre>b</pre>c</code></pre>", "abc"],
    ["triple nesting", "<pre>a<pre>b<pre>c</pre>d</pre>e</pre>", "abcde"],
    ["an unmatched close", "<pre>a</pre></pre>", "a"],
    ["an unclosed pre with backticks", "<pre>a ```` b", "a ```` b"],
  ])("fences %s as one block", (_name, html, text) => {
    const markdown = noteHtmlStreamingMarkdown(html);
    const { fence, content } = firstFencedBlock(markdown);
    expect(content).toBe(text);
    // The fence is longer than any backtick run inside the block.
    expect(fence.length).toBeGreaterThan(longestBacktickRun(content));
  });

  /** The whole answer as one inline code span: its fence and content. */
  function onlyCodeSpan(markdown: string): { fence: string; content: string } {
    const match = /^(`+)([\s\S]*)\1$/.exec(markdown);
    expect(match, markdown).not.toBeNull();
    return { fence: match![1]!, content: match![2]! };
  }

  // A <code> opened inside another belongs to the outer span: one buffer,
  // one fence at the outermost close, and inner text joins in document order.
  it.each([
    ["a nested code", "<code>a<code>b</code>c</code>", "abc"],
    ["triple nesting", "<code>a<code>b<code>c</code>d</code>e</code>", "abcde"],
    ["nested code with backticks", "<code>a<code>`b`</code>c</code>", "a`b`c"],
    ["code inside pre inside code", "<code>a<pre>b<code>c</code>d</pre>e</code>", "abcde"],
    ["an unmatched close", "<code>a</code></code>", "a"],
    ["an unclosed code", "<code>a `b", "a `b"],
  ])("keeps %s as one span", (_name, html, text) => {
    const markdown = noteHtmlStreamingMarkdown(html);
    const { fence, content } = onlyCodeSpan(markdown);
    expect(content).toBe(text);
    expect(fence.length).toBeGreaterThan(longestBacktickRun(content));
  });

  it("loses no text of a nested table", () => {
    const markdown = noteHtmlStreamingMarkdown(
      "<table><tr><td>a<table><tr><td>b</td></tr></table>c</td><td>d</td></tr></table>",
    );
    // Separator rows may be imperfect under nesting; the text may not be lost
    // or reordered.
    const positions = ["a", "b", "c", "d"].map((word) => markdown.indexOf(word));
    for (const [index, position] of positions.entries()) {
      expect(position, `word ${index}`).toBeGreaterThanOrEqual(0);
      if (index > 0) expect(position).toBeGreaterThan(positions[index - 1]!);
    }
  });

  it("reads a deeply nested body iteratively", () => {
    const depth = 2_000;
    const html = `${"<div>".repeat(depth)}<p>deep</p>${"</div>".repeat(depth)}`;
    const markdown = noteHtmlStreamingMarkdown(html);
    expect(markdown).toContain("deep");
  });
});
