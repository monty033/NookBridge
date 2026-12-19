/**
 * S1m gate: the page cutter and the outline index.
 *
 * Every fixture asserts the parity property the brief makes load-bearing:
 * pages concatenate back to the exact Markdown, no page exceeds the bound,
 * fences are never split, and multibyte text survives the char/byte
 * bookkeeping (checked against `Buffer.byteLength` per page).
 */

import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import { buildIntegrityToken, cutPages, extractOutline, sha256Hex } from "../src/mcp/paging.js";
import { MCP_OUTLINE_MAX_ENTRIES, MCP_PAGE_BYTES } from "../src/core/size-limits.js";

function reassemble(markdown: string, pageBytes: number): string[] {
  const pages = cutPages(markdown, pageBytes);
  const pieces = pages.map((page) => markdown.slice(page.start, page.end));
  expect(pieces.join("")).toBe(markdown);
  for (const [index, page] of pages.entries()) {
    expect(page.bytes).toBe(Buffer.byteLength(pieces[index]!, "utf8"));
    expect(page.bytes).toBeLessThanOrEqual(pageBytes);
  }
  // Spans are contiguous and ordered.
  let cursor = 0;
  for (const page of pages) {
    expect(page.start).toBe(cursor);
    expect(page.end).toBeGreaterThanOrEqual(page.start);
    cursor = page.end;
  }
  expect(cursor).toBe(markdown.length);
  return pieces;
}

describe("cutPages", () => {
  it("cuts on block boundaries and keeps separator run lengths", () => {
    const markdown =
      "# Title\n\nfirst paragraph\n\n\n\nsecond paragraph\n\n> quote\n\n- list\n- items\n";
    const pages = cutPages(markdown, 24);
    expect(pages.length).toBeGreaterThan(1);
    reassemble(markdown, 24);
    // Block cuts land on line starts, so the byte before a boundary is a
    // newline (or the page begins the input).
    for (const page of pages.slice(0, -1)) {
      expect(page.end).toBeGreaterThan(0);
      expect(markdown[page.end - 1]).toBe("\n");
    }
  });

  it("never splits inside a fence that fits the page bound", () => {
    // The blank line inside the fence must not read as a block boundary: a
    // naive splitter would break here because the whole fence no longer fits
    // after the preceding block, while the fence itself is under the bound.
    const fenced = "```\n" + "a".repeat(25) + "\n\n" + "b".repeat(25) + "\n```\n";
    const markdown = `before\n\n${fenced}\nafter\n`;
    const pages = cutPages(markdown, 64);
    expect(pages.length).toBeGreaterThan(1);
    reassemble(markdown, 64);
    const fenceStart = markdown.indexOf(fenced);
    const fenceEnd = fenceStart + fenced.length;
    for (const page of pages.slice(0, -1)) {
      const splitsFence = page.end > fenceStart && page.end < fenceEnd;
      expect(splitsFence).toBe(false);
    }
  });

  it("splits one oversize block by lines and then by UTF-8-safe slices", () => {
    const markdown = `intro\n\n${"é🧑‍🚀".repeat(400)}\n\noutro`;
    const pages = reassemble(markdown, 100);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      // No lone surrogate and no broken code point at either edge.
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(page),
      ).toBe(false);
    }
  });

  it("handles a multibyte fixture with emoji, CJK and combining marks", () => {
    const block = "标题 🚀 e\u0301 ".repeat(60);
    const markdown = `# 見出し\n\n${block}\n\n${block}\n\n${block}`;
    const pages = reassemble(markdown, 200);
    expect(pages.length).toBeGreaterThan(1);
  });

  it("keeps CRLF separators byte-exact", () => {
    const markdown = "one\r\n\r\ntwo\r\n\r\nthree\r\n";
    reassemble(markdown, 9);
  });

  it("returns one page for an empty note and one for a whole small note", () => {
    expect(cutPages("", 32)).toEqual([{ start: 0, end: 0, bytes: 0 }]);
    const markdown = "hello\n\nworld\n";
    expect(cutPages(markdown, MCP_PAGE_BYTES)).toEqual([
      { start: 0, end: markdown.length, bytes: Buffer.byteLength(markdown) },
    ]);
  });

  it("holds the 32 KiB bound on a ceiling-shaped fixture", () => {
    const blocks: string[] = [];
    let size = 0;
    let index = 0;
    while (size < 1_048_576) {
      const block = `## heading ${index}\n\n${"paragraph text ".repeat(20)}\n\n`;
      blocks.push(block);
      size += Buffer.byteLength(block);
      index += 1;
    }
    const markdown = blocks.join("");
    const pages = cutPages(markdown, MCP_PAGE_BYTES);
    expect(pages.length).toBeGreaterThan(1);
    reassemble(markdown, MCP_PAGE_BYTES);
  });
});

describe("extractOutline", () => {
  it("reports UTF-8 byte offsets and the page containing each heading", () => {
    const markdown = "# one 🚀\n\ntext\n\n## two\n\nmore\n";
    const pages = cutPages(markdown, 12);
    const outline = extractOutline(markdown, pages, MCP_OUTLINE_MAX_ENTRIES);
    expect(outline.entries.map((entry) => entry.title)).toEqual(["one 🚀", "two"]);
    expect(outline.entries.map((entry) => entry.level)).toEqual([1, 2]);
    expect(outline.entries[0]!.byteOffset).toBe(0);
    expect(outline.entries[1]!.byteOffset).toBe(Buffer.byteLength("# one 🚀\n\ntext\n\n", "utf8"));
    const secondHeadingAt = markdown.indexOf("## two");
    for (const entry of outline.entries) {
      const at = entry.index === 0 ? 0 : secondHeadingAt;
      expect(pages[entry.page]!.start).toBeLessThanOrEqual(at);
      expect(pages[entry.page]!.end).toBeGreaterThan(at);
    }
    expect(outline.totalHeadings).toBe(2);
    expect(outline.truncated).toBe(false);
  });

  it("excludes headings inside fences and counts them nowhere", () => {
    const markdown = "# real\n\n```\n# not a heading\n```\n\n## also real\n";
    const pages = cutPages(markdown, MCP_PAGE_BYTES);
    const outline = extractOutline(markdown, pages, MCP_OUTLINE_MAX_ENTRIES);
    expect(outline.entries.map((entry) => entry.title)).toEqual(["real", "also real"]);
    expect(outline.totalHeadings).toBe(2);
  });

  it("stores at most the entry cap and reports the total", () => {
    const markdown = Array.from({ length: 300 }, (_, index) => `# h${index}\n`).join("\n");
    const pages = cutPages(markdown, MCP_PAGE_BYTES);
    const outline = extractOutline(markdown, pages, 256);
    expect(outline.entries).toHaveLength(256);
    expect(outline.entries[255]!.index).toBe(255);
    expect(outline.totalHeadings).toBe(300);
    expect(outline.truncated).toBe(true);
  });

  it("strips ATX closing sequences", () => {
    const markdown = "## title ##\n";
    const outline = extractOutline(markdown, cutPages(markdown, 32), 8);
    expect(outline.entries[0]!.title).toBe("title");
  });
});

describe("integrity token", () => {
  it("is 32 hex characters and binds revision, size and hash", () => {
    const markdown = "# note\n";
    const hash = sha256Hex(markdown);
    const token = buildIntegrityToken("note-1", "rev_a", Buffer.byteLength(markdown), hash);
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(buildIntegrityToken("note-1", "rev_a", Buffer.byteLength(markdown), hash)).toBe(token);
    expect(buildIntegrityToken("note-1", "rev_b", Buffer.byteLength(markdown), hash)).not.toBe(
      token,
    );
    expect(buildIntegrityToken("note-2", "rev_a", Buffer.byteLength(markdown), hash)).not.toBe(
      token,
    );
    expect(buildIntegrityToken("note-1", undefined, Buffer.byteLength(markdown), hash)).not.toBe(
      token,
    );
  });
});
