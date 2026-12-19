/**
 * Markdown paging for `nook-mcp` (ceiling plan §3A.1, S1m).
 *
 * Three pure operations over one fetched Markdown string:
 *
 *   - {@link cutPages} splits it into pages no larger than a byte bound,
 *     cutting on Markdown block boundaries first, never inside a fenced code
 *     block, preserving every separator byte, so the pages concatenate back to
 *     the exact input.
 *   - {@link extractOutline} indexes ATX headings outside fenced code blocks,
 *     with their UTF-8 byte offsets, capped by a caller-supplied entry limit.
 *   - {@link buildIntegrityToken} binds one paged answer to the exact bytes it
 *     was cut from.
 *
 * Nothing here reads a file, the clock, or the daemon: the module is a pure
 * string function set so the parity it promises is testable in isolation.
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

/** One page: a half-open UTF-16 slice of the source Markdown. */
export interface PageSpan {
  /** UTF-16 index of the first character, inclusive. */
  readonly start: number;
  /** UTF-16 index one past the last character. */
  readonly end: number;
  /** UTF-8 byte length of the slice. */
  readonly bytes: number;
}

/** One returned outline entry. */
export interface OutlineEntry {
  /** Index among the returned entries (0-based); equals the heading ordinal. */
  readonly index: number;
  /** ATX heading level, 1–6. */
  readonly level: number;
  /** Heading text with the opening marker and any closing sequence removed. */
  readonly title: string;
  /** UTF-8 byte offset of the heading line's first character. */
  readonly byteOffset: number;
  /** Index of the page that contains the heading. */
  readonly page: number;
}

/** The bounded outline one paged answer carries. */
export interface OutlineIndex {
  readonly entries: readonly OutlineEntry[];
  readonly totalHeadings: number;
  readonly truncated: boolean;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

interface Line {
  readonly start: number;
  /** End of the line including its newline, or the end of the text. */
  readonly end: number;
  /** End of the visible text, excluding the newline. */
  readonly textEnd: number;
}

function scanLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline + 1;
    const textEnd = newline === -1 ? text.length : newline;
    lines.push({ start, end, textEnd });
    start = end;
  }
  return lines;
}

function isBlank(line: string): boolean {
  for (const character of line) {
    if (character !== " " && character !== "\t" && character !== "\r" && character !== "\n") {
      return false;
    }
  }
  return true;
}

interface FenceMarker {
  readonly character: "`" | "~";
  readonly length: number;
}

/**
 * The fence a line opens or closes, or `undefined`. CommonMark: up to three
 * leading spaces, then three or more backticks or tildes; a closing fence uses
 * the same character, is at least as long, and carries nothing else.
 */
function fenceMarker(line: string, open: FenceMarker | undefined): FenceMarker | undefined {
  let cursor = 0;
  while (cursor < 3 && line[cursor] === " ") cursor += 1;
  const character = line[cursor];
  if (character !== "`" && character !== "~") return undefined;
  let run = 0;
  while (line[cursor + run] === character) run += 1;
  if (run < 3) return undefined;
  if (open !== undefined) {
    if (open.character !== character || run < open.length) return undefined;
    // A closing fence carries only whitespace after the run.
    for (let index = cursor + run; index < line.length; index += 1) {
      const rest = line[index];
      if (rest !== " " && rest !== "\t" && rest !== "\r" && rest !== "\n") return undefined;
    }
    return { character, length: run };
  }
  // An opening backtick fence may not carry a backtick in its info string.
  if (character === "`") {
    for (let index = cursor + run; index < line.length; index += 1) {
      if (line[index] === "`") return undefined;
    }
  }
  return { character, length: run };
}

/**
 * Spans of maximal blank-line-separated blocks, each span ending where the next
 * block begins, so `spans.map(s => text.slice(s.start, s.end)).join("")` is the
 * exact input. Blank lines inside a fenced code block do not end a block. A
 * leading blank run belongs to the first block; a trailing one belongs to the
 * last.
 */
function blockSpans(text: string): Array<{ readonly start: number; readonly end: number }> {
  const lines = scanLines(text);
  if (lines.length === 0) return [];
  const starts: number[] = [0];
  let fence: FenceMarker | undefined;
  let sawContent = false;
  let previousBlank = false;
  for (const line of lines) {
    const lineText = text.slice(line.start, line.textEnd);
    if (fence !== undefined) {
      if (fenceMarker(lineText, fence) !== undefined) fence = undefined;
      previousBlank = false;
      continue;
    }
    const open = fenceMarker(lineText, undefined);
    const blank = isBlank(lineText);
    if (!blank && !sawContent) {
      // Leading blank run: the first block starts at the beginning.
      sawContent = true;
      previousBlank = false;
      if (open !== undefined) fence = open;
      continue;
    }
    // A content line directly after a blank run starts a new block. The blank
    // run itself belongs to the previous block.
    if (!blank && previousBlank) starts.push(line.start);
    if (!blank) sawContent = true;
    previousBlank = blank;
    if (open !== undefined) fence = open;
  }
  if (!sawContent) return [{ start: 0, end: text.length }];
  const spans: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < starts.length; index += 1) {
    spans.push({
      start: starts[index]!,
      end: index + 1 < starts.length ? starts[index + 1]! : text.length,
    });
  }
  return spans;
}

/**
 * Split an over-bound run into atomic units each at most `limit` bytes: whole
 * lines where a line fits, and UTF-8-safe character slices for a line that does
 * not. Iterating a string with `for … of` yields code points, never half a
 * surrogate pair, and each code point's UTF-8 length is exact.
 */
function splitOverBound(text: string, limit: number): string[] {
  const units: string[] = [];
  let buffer = "";
  let bufferBytes = 0;
  const flush = (): void => {
    if (buffer.length > 0) {
      units.push(buffer);
      buffer = "";
      bufferBytes = 0;
    }
  };
  for (const line of scanLines(text)) {
    const lineText = text.slice(line.start, line.end);
    const lineBytes = utf8Bytes(lineText);
    if (lineBytes <= limit) {
      if (bufferBytes + lineBytes > limit) flush();
      buffer += lineText;
      bufferBytes += lineBytes;
      continue;
    }
    flush();
    let piece = "";
    let pieceBytes = 0;
    for (const codePoint of lineText) {
      const codePointBytes = utf8Bytes(codePoint);
      if (pieceBytes + codePointBytes > limit && piece.length > 0) {
        units.push(piece);
        piece = "";
        pieceBytes = 0;
      }
      piece += codePoint;
      pieceBytes += codePointBytes;
    }
    if (piece.length > 0) units.push(piece);
  }
  flush();
  return units;
}

/**
 * Cut `markdown` into pages of at most `pageBytes` UTF-8 bytes.
 *
 * Greedy over block spans (an over-bound block is first split into atomic
 * units), so a page is filled until the next unit would cross the bound. The
 * spans are half-open UTF-16 slices and cover the input exactly: concatenating
 * them reproduces `markdown` byte for byte.
 */
export function cutPages(markdown: string, pageBytes: number): PageSpan[] {
  if (!Number.isInteger(pageBytes) || pageBytes < 4) {
    throw new TypeError("nook-mcp: page bound must be an integer of at least 4 bytes");
  }
  if (markdown.length === 0) return [{ start: 0, end: 0, bytes: 0 }];
  const pages: PageSpan[] = [];
  let pageStart = 0;
  let pageEnd = 0;
  let pageSize = 0;
  const flush = (): void => {
    if (pageEnd > pageStart) {
      pages.push({ start: pageStart, end: pageEnd, bytes: pageSize });
      pageStart = pageEnd;
      pageSize = 0;
    }
  };
  const pack = (unit: string): void => {
    const unitBytes = utf8Bytes(unit);
    if (pageSize + unitBytes > pageBytes && pageSize > 0) flush();
    pageEnd += unit.length;
    pageSize += unitBytes;
  };
  for (const span of blockSpans(markdown)) {
    const block = markdown.slice(span.start, span.end);
    if (utf8Bytes(block) <= pageBytes) {
      pack(block);
      continue;
    }
    for (const unit of splitOverBound(block, pageBytes)) pack(unit);
  }
  flush();
  // The spans are constructed to tile the input; assert it rather than trust it.
  if (pages.length === 0 || pages[pages.length - 1]!.end !== markdown.length) {
    throw new Error("nook-mcp: page spans do not cover the Markdown");
  }
  return pages;
}

const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const ATX_CLOSING = /(?:^|[ \t]+)#+[ \t]*$/;

/** The heading a line carries, or `undefined` when it is not one. */
function headingOf(line: string): { readonly level: number; readonly title: string } | undefined {
  const match = ATX_HEADING.exec(line);
  if (match === null) return undefined;
  let title = match[2] ?? "";
  title = title.replace(ATX_CLOSING, "").trim();
  return { level: match[1]!.length, title };
}

/**
 * Index ATX headings outside fenced code blocks, in document order.
 *
 * At most `maxEntries` entries are stored (the first ones, which are exactly
 * the sections `section: <index>` can address); `totalHeadings` still counts
 * every heading and `truncated` says whether any were dropped. Byte offsets are
 * UTF-8 offsets, accumulated per line so the scan stays linear.
 */
export function extractOutline(
  markdown: string,
  pages: readonly PageSpan[],
  maxEntries: number,
): OutlineIndex {
  if (!Number.isInteger(maxEntries) || maxEntries < 0) {
    throw new TypeError("nook-mcp: outline entry bound must be a non-negative integer");
  }
  const entries: OutlineEntry[] = [];
  let totalHeadings = 0;
  let byteOffset = 0;
  let fence: FenceMarker | undefined;
  let pageCursor = 0;
  for (const line of scanLines(markdown)) {
    const lineText = markdown.slice(line.start, line.textEnd);
    if (fence !== undefined) {
      fence = fenceMarker(lineText, fence) !== undefined ? undefined : fence;
    } else {
      const open = fenceMarker(lineText, undefined);
      if (open !== undefined) {
        fence = open;
      } else {
        const heading = headingOf(lineText);
        if (heading !== undefined) {
          while (pageCursor + 1 < pages.length && pages[pageCursor]!.end <= line.start) {
            pageCursor += 1;
          }
          if (entries.length < maxEntries) {
            entries.push({
              index: entries.length,
              level: heading.level,
              title: heading.title,
              byteOffset,
              page: pageCursor,
            });
          }
          totalHeadings += 1;
        }
      }
    }
    byteOffset += utf8Bytes(markdown.slice(line.start, line.end));
  }
  return {
    entries,
    totalHeadings,
    truncated: totalHeadings > entries.length,
  };
}

/** SHA-256 of one string, lowercase hex. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * The 32-hex-character integrity token a paged answer carries:
 * `sha256(noteId | revision | markdownBytes | sha256(markdown))` truncated.
 *
 * `revision` is the daemon-returned token when present and the empty string
 * when it is not; the Markdown hash still binds the exact bytes either way.
 */
export function buildIntegrityToken(
  noteId: string,
  revision: string | undefined,
  markdownBytes: number,
  markdownSha256: string,
): string {
  const material = `${noteId}\u0000${revision ?? ""}\u0000${markdownBytes}\u0000${markdownSha256}`;
  return sha256Hex(material).slice(0, 32);
}
