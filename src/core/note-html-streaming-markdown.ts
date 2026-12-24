/**
 * The streaming HTML to Markdown projection: linear, iterative and bounded in
 * memory by the nesting depth plus the output, never by a document tree.
 *
 * Why it exists. The tree-building fallback in `note-html-readonly-markdown.ts`
 * is the better renderer, but it holds one object per element and one array per
 * container, so a note near the transport bound can need many times its own
 * size in heap. The owner's ruling is that every note Notesnook accepts must
 * read, and the notes this bridge cannot decode structurally are exactly the
 * big or oddly shaped ones. This renderer walks the same tokenizer with the
 * tree build off and emits Markdown as tokens arrive: it keeps a stack of open
 * contexts (small records) and a chunked output buffer, nothing else.
 *
 * It is a fallback, not an oracle: where the tree renderer has a precise table
 * layout or a nested list layout, this one emits a flatter but complete form.
 * Every text run is emitted, in order, so nothing in the note is lost.
 *
 * The walk is resumable (`step`), so a caller on the daemon's main thread can
 * yield between slices and keep the event loop responsive.
 */

import { Buffer } from "node:buffer";
import { TextDecoder, TextEncoder } from "node:util";

import {
  READONLY_HTML_LIMITS,
  escapeLineStart,
  escapeText,
  startReadonlyHtmlWalk,
  type ReadonlyHtmlWalkSink,
} from "./note-html-readonly-markdown.js";

/** Output is accumulated in chunks of this many characters, then flattened. */
const OUTPUT_CHUNK_CHARS = 65_536;

/** Text is escaped in slices this long, so an escape-dense run stays bounded. */
const ESCAPE_SLICE_CHARS = 8_192;

/**
 * The incremental output bound was reached. The projection is over the bound
 * whether or not the final newline collapse would bring it under, so callers
 * answer `oversize` and send nothing.
 */
export class StreamingOutputBoundError extends Error {
  constructor() {
    super("the streaming projection is over its output bound");
    this.name = "StreamingOutputBoundError";
  }
}

type ContextKind =
  | "transparent"
  | "block"
  | "paragraph"
  | "heading"
  | "quote"
  | "list"
  | "item"
  | "table"
  | "row"
  | "cell"
  | "pre"
  | "code"
  | "link"
  | "strong"
  | "em"
  | "strike"
  | "image";

interface OpenContext {
  readonly tag: string;
  readonly kind: ContextKind;
  readonly marker?: string;
  readonly href?: string;
  readonly ordered?: boolean;
  index?: number;
  readonly level?: number;
  /** The fence a `<pre>` chose at its open, reused at its close. */
  readonly fence?: string;
}

/** A resumable streaming projection. */
export interface StreamingMarkdownHandle {
  /**
   * Consume at most `maxTokens` tokens; true when the body is finished.
   * Omitted means one whole-body step.
   */
  step(maxTokens?: number): boolean;
  readonly done: boolean;
  /** The Markdown, once the walk is done. Throws if the walk never finished. */
  take(): string;
}

function readAttribute(token: string, name: string): string {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = pattern.exec(token);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

function isLinkableHref(href: string): boolean {
  if (/^(https?:\/\/|mailto:)/i.test(href)) return true;
  return /^nn:\/\//i.test(href) && !/^nn:\/\/[^/?#]*@/i.test(href);
}

/** The streaming renderer, driven by the tokenizer's events. */
class StreamingMarkdownRenderer implements ReadonlyHtmlWalkSink {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  /**
   * Completed output as UTF-8 bytes, one compact buffer. Flattening each chunk
   * to bytes as it completes is what keeps memory at the output: a retained
   * string chunk would keep its whole cons-string tree alive.
   */
  private bytes = new Uint8Array(OUTPUT_CHUNK_CHARS);
  private byteLength = 0;
  /** The pending UTF-16 piece, flushed to bytes at OUTPUT_CHUNK_CHARS. */
  private chunk = "";
  private outputBytes = 0;
  private trailingNewlines = 0;
  private lineStart = true;
  private wroteAnything = false;
  private pendingSpace = false;
  private quoteDepth = 0;
  private listStack: { ordered: boolean; index: number }[] = [];
  private pendingMarker: string | undefined;
  private preDepth = 0;
  /**
   * The decoded text of the open `<pre>`, one array entry per tokenizer text
   * event. An array, not `+=`: appending built a cons-string rope for the whole
   * block. Joined once at the close.
   */
  private prePieces: string[] | undefined = undefined;
  /** Backtick run at the end of the buffered text so far, and the longest run. */
  private preRun = 0;
  private preLongestRun = 0;
  private tableDepth = 0;
  private cellIndex = 0;
  private rowIndex = 0;
  private readonly stack: OpenContext[] = [];
  /** Last character appended, for whitespace de-duplication at boundaries. */
  private lastChar = "";
  private readonly outputLimit: number | undefined;
  /**
   * Nesting depth of the open inline `<code>` elements outside a `<pre>`.
   *
   * One buffer belongs to the outermost span: a `<code>` opened inside
   * another joins its text, and only the outermost close picks the fence.
   */
  private codeDepth = 0;
  /** The outermost open inline `<code>`'s literal content, then its fence. */
  private readonly codeBuffers: string[] = [];

  constructor(options: { readonly outputLimit?: number } = {}) {
    this.outputLimit = options.outputLimit;
  }

  // --- tokenizer events -----------------------------------------------------

  open(tag: string, token: string, _startOffset: number): void {
    if (this.preDepth > 0 && tag !== "pre") {
      // Inside a code block everything is literal; only the nesting is tracked
      // so the matching close pops the right context.
      this.stack.push({ tag, kind: "transparent" });
      return;
    }
    if (this.codeDepth > 0 && tag !== "code") {
      // The same rule inside an inline code span: its text is literal and
      // buffered until the span closes, so a nested element must not write
      // markers (or a block) ahead of text that came before it.
      this.stack.push({ tag, kind: "transparent" });
      return;
    }
    switch (tag) {
      case "p":
        this.stack.push({ tag, kind: "paragraph" });
        if (this.pendingMarker === undefined) this.blockBreak();
        return;
      case "div":
      case "section":
      case "article":
      case "header":
      case "footer":
      case "main":
      case "aside":
      case "figure":
      case "figcaption":
      case "details":
      case "summary": {
        this.stack.push({ tag, kind: "block" });
        this.blockBreak();
        return;
      }
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const level = Number(tag[1]);
        this.stack.push({ tag, kind: "heading", level });
        this.blockBreak();
        // Held like a list marker: an empty heading emits no marker at all.
        this.pendingMarker = `${"#".repeat(level)} `;
        return;
      }
      case "blockquote":
        this.stack.push({ tag, kind: "quote" });
        this.blockBreak();
        this.quoteDepth += 1;
        return;
      case "ul":
      case "ol": {
        const ordered = tag === "ol";
        this.stack.push({ tag, kind: "list", ordered });
        if (this.listStack.length === 0) this.blockBreak();
        else this.newline();
        this.listStack.push({ ordered, index: Number(readAttribute(token, "start")) || 1 });
        return;
      }
      case "li": {
        if (!this.lineStart) this.newline();
        const list = this.listStack[this.listStack.length - 1];
        const depth = Math.max(0, this.listStack.length - 1);
        const marker = list?.ordered === true ? `${list.index++}. ` : "- ";
        this.stack.push({ tag, kind: "item", marker: `${"  ".repeat(depth)}${marker}` });
        this.pendingMarker = `${"  ".repeat(depth)}${marker}`;
        return;
      }
      case "table":
        this.stack.push({ tag, kind: "table" });
        this.blockBreak();
        this.tableDepth += 1;
        return;
      case "tr":
        this.stack.push({ tag, kind: "row" });
        if (this.rowIndex > 0) this.newline();
        this.cellIndex = 0;
        return;
      case "td":
      case "th":
        this.stack.push({ tag, kind: "cell" });
        if (this.cellIndex > 0) this.writeRaw(" | ");
        this.cellIndex += 1;
        return;
      case "pre":
        this.stack.push({ tag, kind: "pre" });
        this.preDepth += 1;
        // One block, one buffer, one fence: a <pre> opened inside another is
        // part of the outer block, so it must not reset the text gathered so
        // far (the inner close would then leave the outer with no buffer).
        if (this.preDepth === 1) {
          this.blockBreak();
          this.prePieces = [];
          this.preRun = 0;
          this.preLongestRun = 0;
        }
        return;
      case "code": {
        this.stack.push({ tag, kind: "code" });
        if (this.preDepth === 0) {
          this.codeDepth += 1;
          // One span, one buffer, one fence: a nested <code> joins the outer
          // span instead of starting its own.
          if (this.codeDepth === 1) {
            // The space before the span belongs before it, not inside it.
            this.flushPendingSpace();
            this.codeBuffers.push("");
          }
        }
        return;
      }
      case "br":
        this.stack.push({ tag, kind: "transparent" });
        this.newline();
        return;
      case "hr":
        this.stack.push({ tag, kind: "transparent" });
        this.blockBreak();
        this.writeRaw("---");
        this.blockBreak();
        return;
      case "img":
        this.stack.push({ tag, kind: "image" });
        this.writeRaw("[image]");
        return;
      case "input": {
        this.stack.push({ tag, kind: "transparent" });
        if (/checkbox/i.test(readAttribute(token, "type"))) {
          this.writeRaw(/(?:^|\s)checked(?:\s|=|>|$)/i.test(token) ? "[x] " : "[ ] ");
        }
        return;
      }
      case "a": {
        const href = readAttribute(token, "href");
        const linkable = isLinkableHref(href);
        this.stack.push({ tag, kind: "link", ...(linkable ? { href } : {}) });
        if (linkable) this.writeOpenMarker("[");
        return;
      }
      case "strong":
      case "b":
        this.stack.push({ tag, kind: "strong" });
        this.writeOpenMarker("**");
        return;
      case "em":
      case "i":
        this.stack.push({ tag, kind: "em" });
        this.writeOpenMarker("*");
        return;
      case "s":
      case "strike":
      case "del":
        this.stack.push({ tag, kind: "strike" });
        this.writeOpenMarker("~~");
        return;
      default:
        this.stack.push({ tag, kind: "transparent" });
    }
  }

  close(tag: string): void {
    let index = -1;
    for (let at = this.stack.length - 1; at >= 0; at -= 1) {
      if (this.stack[at]!.tag === tag) {
        index = at;
        break;
      }
    }
    // A stray close tag closes nothing, exactly as the tokenizer's own stack
    // leaves an unmatched close alone.
    if (index === -1) return;
    while (this.stack.length > index) this.closeContext(this.stack.pop()!);
  }

  text(value: string, _startOffset: number): void {
    if (this.preDepth > 0) {
      // Literal code: kept for this block only, then fenced and emitted.
      this.prePieces!.push(value);
      // Track the longest backtick run across piece boundaries as it arrives,
      // so the fence never needs a second pass over the joined block.
      for (let at = 0; at < value.length; at += 1) {
        if (value.charCodeAt(at) === 0x60) {
          this.preRun += 1;
          if (this.preRun > this.preLongestRun) this.preLongestRun = this.preRun;
        } else {
          this.preRun = 0;
        }
      }
      return;
    }
    // Cells use the same inline path; a cell's close clears the held space so
    // it never doubles the pipe separator.
    this.writeInlineText(value);
  }

  // --- context closes -------------------------------------------------------

  private closeContext(context: OpenContext): void {
    switch (context.kind) {
      case "paragraph":
        if (this.listStack.length > 0) this.newline();
        else this.blockBreak();
        return;
      case "block":
        this.blockBreak();
        return;
      case "heading":
        // An empty heading is no text: drop its marker.
        this.pendingMarker = undefined;
        this.blockBreak();
        return;
      case "quote":
        this.blockBreak();
        this.quoteDepth = Math.max(0, this.quoteDepth - 1);
        return;
      case "list":
        this.listStack.pop();
        if (this.listStack.length === 0) this.blockBreak();
        return;
      case "item":
        // An item with no content emits no marker; the source has no text.
        this.pendingMarker = undefined;
        this.newline();
        return;
      case "table":
        this.tableDepth = Math.max(0, this.tableDepth - 1);
        this.rowIndex = 0;
        this.blockBreak();
        return;
      case "row":
        this.newline();
        if (this.rowIndex === 0 && this.cellIndex > 0) {
          const cells = Array.from({ length: this.cellIndex }, () => "---");
          this.writeRaw(`| ${cells.join(" | ")} |`);
          this.newline();
        }
        this.rowIndex += 1;
        return;
      case "pre": {
        // Only the outermost close ends the block: a nested close leaves the
        // buffered text and the fence decision to it. An unmatched </pre>
        // never reaches here (close() ignores a tag with no open context).
        this.preDepth = Math.max(0, this.preDepth - 1);
        if (this.preDepth > 0) return;
        const content = this.prePieces?.join("") ?? "";
        this.prePieces = undefined;
        // The fence is chosen from the decoded content itself, so it is longer
        // than any backtick run the rendered block can contain.
        const fence = "`".repeat(Math.max(3, this.preLongestRun + 1));
        this.writeRaw(fence);
        this.appendVerbatim(
          `\n${content}${content.length > 0 && !content.endsWith("\n") ? "\n" : ""}`,
        );
        this.writeRaw(fence);
        this.blockBreak();
        return;
      }
      case "code":
        if (this.preDepth === 0) {
          // Only the outermost close ends the span; a nested close leaves the
          // buffered text and the fence decision to it.
          this.codeDepth = Math.max(0, this.codeDepth - 1);
          if (this.codeDepth === 0) this.emitCodeSpan();
        }
        return;
      case "link":
        if (context.href !== undefined) {
          this.writeCloseMarker(`](${context.href.replace(/[[\]\\()]/g, "\\$&")})`);
        }
        return;
      case "strong":
        this.writeCloseMarker("**");
        return;
      case "em":
        this.writeCloseMarker("*");
        return;
      case "strike":
        this.writeCloseMarker("~~");
        return;
      case "cell":
        // A cell ends at the pipe separator: a pending space would double it.
        this.pendingSpace = false;
        return;
      default:
        return;
    }
  }

  /**
   * The fence for one pre block: longer than any backtick run its own content
   * can produce. Scoped to the block, so backticks elsewhere in the note never
   * lengthen it; the scan reads the body without copying it.
   */
  // --- text -----------------------------------------------------------------

  /**
   * Inline text: whitespace collapses to one space, Markdown characters
   * escape, prefixes apply.
   *
   * The run is escaped in fixed slices: an escape-dense run through one
   * global replace built a rope node per escaped character, which is what
   * made a 32 MiB body hold hundreds of MiB. A slice's rope is small and the
   * output chunk flattens it, so peak memory is the output plus one slice.
   *
   * A trailing space is held in `pendingSpace` rather than written: it belongs
   * before the next word, which may be after a closing inline marker
   * (`**bold** next`), and writing it now would put it inside the marker
   * (`**bold **`).
   */
  private writeInlineText(value: string): void {
    if (this.codeDepth > 0) {
      // Inline code is literal: kept until the outermost close can choose a
      // fence. The buffer exists for as long as the depth is positive.
      this.codeBuffers[this.codeBuffers.length - 1] += value;
      return;
    }
    // Only pay for the collapse when there is something to collapse.
    let collapsed = /[\n\r\t\f\v]|\s\s/.test(value) ? value.replace(/\s+/g, " ") : value;
    const trailingSpace = collapsed.endsWith(" ");
    if (trailingSpace) collapsed = collapsed.slice(0, -1);
    if (collapsed.length === 0) {
      if (value.length > 0) this.pendingSpace = true;
      return;
    }
    const leadingSpace = this.pendingSpace;
    this.pendingSpace = trailingSpace;
    if (leadingSpace && !this.lineStart && this.lastChar !== " ") collapsed = ` ${collapsed}`;
    if (this.lineStart) collapsed = escapeLineStart(collapsed);
    for (let at = 0; at < collapsed.length; at += ESCAPE_SLICE_CHARS) {
      this.appendRaw(escapeText(collapsed.slice(at, at + ESCAPE_SLICE_CHARS)));
    }
  }

  /**
   * The inline code span, emitted at its close so the fence can be chosen
   * from the content: a delimiter longer than any backtick run inside, and a
   * padding space when the content itself starts or ends with one (CommonMark
   * strips one space from each side of a code span).
   */
  private emitCodeSpan(): void {
    const content = this.codeBuffers.pop() ?? "";
    let run = 0;
    let longest = 0;
    for (let at = 0; at < content.length; at += 1) {
      if (content[at] === "`") {
        run += 1;
        if (run > longest) longest = run;
      } else {
        run = 0;
      }
    }
    const fence = "`".repeat(longest + 1);
    const padded = content.startsWith("`") || content.endsWith("`") ? ` ${content} ` : content;
    this.appendRaw(`${fence}${padded}${fence}`);
  }

  // --- emission -------------------------------------------------------------

  private get prefix(): string {
    return "> ".repeat(this.quoteDepth);
  }

  private flushPrefix(): void {
    const marker = this.pendingMarker ?? "";
    this.pendingMarker = undefined;
    const full = this.prefix + marker;
    if (full.length > 0) this.append(full);
    this.lineStart = false;
  }

  /** Emit a held whitespace run unless the output already ends in one. */
  private flushPendingSpace(): void {
    if (!this.pendingSpace) return;
    this.pendingSpace = false;
    if (this.lineStart || this.trailingNewlines > 0 || this.lastChar === " ") return;
    this.append(" ");
  }

  /** Append without the pending-space rule; used by markers and text runs. */
  private appendRaw(value: string): void {
    if (value.length === 0) return;
    if (this.lineStart) this.flushPrefix();
    this.append(value);
  }

  private writeRaw(value: string): void {
    this.flushPendingSpace();
    this.appendRaw(value);
  }

  /** An opening marker: any held space goes before it, not inside it. */
  private writeOpenMarker(marker: string): void {
    this.writeRaw(marker);
  }

  /**
   * A closing marker: the marker attaches to the text it closes, so a held
   * space stays held and lands after it.
   */
  private writeCloseMarker(marker: string): void {
    this.appendRaw(marker);
  }

  private append(value: string): void {
    this.appendVerbatim(this.collapseNewlines(value));
  }

  /**
   * Append exactly these characters. Sliced so the pending chunk never holds a
   * whole-body rope: each piece is encoded and dropped, and the bytes buffer is
   * the only retained form.
   */
  private appendVerbatim(value: string): void {
    if (value.length === 0) return;
    for (let at = 0; at < value.length; at += OUTPUT_CHUNK_CHARS) {
      const piece = value.slice(at, at + OUTPUT_CHUNK_CHARS);
      this.chunk += piece;
      this.outputBytes += Buffer.byteLength(piece);
      if (this.chunk.length >= OUTPUT_CHUNK_CHARS) this.flushChunk();
      if (this.outputLimit !== undefined && this.outputBytes > this.outputLimit) {
        throw new StreamingOutputBoundError();
      }
    }
    this.lastChar = value[value.length - 1]!;
    this.wroteAnything = this.wroteAnything || value !== "\n";
    this.noteAppended(value);
  }

  /**
   * Collapse runs of three or more newlines to two across append boundaries,
   * so `take` never needs a whole-document regex (which would allocate a
   * second copy of the output).
   */
  private collapseNewlines(value: string): string {
    if (this.trailingNewlines > 0 && value.startsWith("\n")) {
      // Keep only enough leading newlines to reach two, drop the rest.
      let allowed = Math.max(0, 2 - this.trailingNewlines);
      let kept = 0;
      while (kept < value.length && value[kept] === "\n" && allowed > 0) {
        kept += 1;
        allowed -= 1;
      }
      let drop = kept;
      while (drop < value.length && value[drop] === "\n") drop += 1;
      value = value.slice(0, kept) + value.slice(drop);
    }
    return value.includes("\n\n\n") ? value.replace(/\n{3,}/g, "\n\n") : value;
  }

  private noteAppended(value: string): void {
    if (value.endsWith("\n")) {
      let count = 0;
      for (let i = value.length - 1; i >= 0 && value[i] === "\n"; i -= 1) count += 1;
      this.trailingNewlines = count === value.length ? this.trailingNewlines + count : count;
      this.lineStart = true;
    } else {
      this.trailingNewlines = 0;
      this.lineStart = false;
    }
  }

  private flushChunk(): void {
    if (this.chunk.length === 0) return;
    // Never encode half a surrogate pair: a trailing high surrogate is carried
    // into the next chunk, so the pair is encoded together and no U+FFFD is
    // produced at the boundary.
    let carried = "";
    const last = this.chunk.charCodeAt(this.chunk.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      carried = this.chunk.slice(-1);
      this.chunk = this.chunk.slice(0, -1);
    }
    if (this.chunk.length > 0) {
      // Worst case UTF-8 is three bytes per UTF-16 code unit here (surrogate
      // pairs are two units for four bytes).
      this.ensureCapacity(this.byteLength + this.chunk.length * 3);
      const { written } = this.encoder.encodeInto(this.chunk, this.bytes.subarray(this.byteLength));
      this.byteLength += written;
    }
    this.chunk = carried;
  }

  /** Grow the byte buffer by 25% steps: bounded waste, amortised copying. */
  private ensureCapacity(needed: number): void {
    if (needed <= this.bytes.length) return;
    let next = this.bytes.length;
    while (next < needed) next = Math.ceil(next * 1.25) + 1;
    const grown = new Uint8Array(next);
    grown.set(this.bytes.subarray(0, this.byteLength));
    this.bytes = grown;
  }

  private newline(): void {
    this.pendingSpace = false;
    if (this.trailingNewlines === 0) this.append("\n");
    this.lineStart = true;
  }

  private ensureNewline(): void {
    if (this.trailingNewlines === 0) this.append("\n");
    this.lineStart = true;
  }

  private ensureBlankLine(): void {
    while (this.trailingNewlines < 2) this.append("\n");
    this.lineStart = true;
  }

  private blockBreak(): void {
    this.pendingSpace = false;
    if (!this.wroteAnything) return;
    if (this.lineStart) {
      this.ensureBlankLine();
      return;
    }
    if (this.pendingMarker !== undefined) return;
    this.newline();
    this.ensureBlankLine();
  }

  /**
   * The Markdown as one string. This is the single flat allocation: the bytes
   * are decoded once, and the newline collapse already happened on the way in.
   * The byte buffer is the compact form; a caller that can take bytes (the
   * response body writer) should be handed them rather than this string.
   */
  take(): string {
    // Unclosed contexts at the end of the body still get their closing
    // markers, so a malformed body never leaves a dangling `[` or `**`.
    while (this.stack.length > 0) this.closeContext(this.stack.pop()!);
    this.flushChunk();
    return this.decoder.decode(this.bytes.subarray(0, this.byteLength)).trim();
  }
}

/** Options for one streaming projection. */
export interface StreamingMarkdownOptions {
  /**
   * Stop (throwing {@link StreamingOutputBoundError}) once this many UTF-8
   * bytes of Markdown have been emitted. Omitted means no bound.
   */
  readonly maxOutputBytes?: number;
}

/** Start a resumable streaming projection of one stored HTML body. */
export function startStreamingMarkdown(
  html: string,
  options: StreamingMarkdownOptions = {},
): StreamingMarkdownHandle {
  const renderer = new StreamingMarkdownRenderer({
    ...(options.maxOutputBytes === undefined ? {} : { outputLimit: options.maxOutputBytes }),
  });
  const walker = startReadonlyHtmlWalk(html, READONLY_HTML_LIMITS, renderer);
  return {
    step(maxTokens?: number): boolean {
      return maxTokens === undefined ? walker.step() : walker.step(maxTokens);
    },
    get done(): boolean {
      return walker.done;
    },
    take(): string {
      if (!walker.done) throw new Error("the streaming projection has not finished");
      return renderer.take();
    },
  };
}

/**
 * Project one stored HTML body to Markdown in one pass.
 *
 * Linear in the body, iterative, and bounded by the nesting depth plus the
 * output. Throws only for a body the tokenizer refuses (not a string, over the
 * transport bound, or nested past its depth bound); the read path treats that
 * as its final unavailability rather than as a partial note.
 */
export function noteHtmlStreamingMarkdown(
  html: string,
  options: StreamingMarkdownOptions = {},
): string {
  const handle = startStreamingMarkdown(html, options);
  while (!handle.step()) {
    // One whole-body step; the loop exists so the driver is the same one the
    // sliced caller uses.
  }
  return handle.take();
}
