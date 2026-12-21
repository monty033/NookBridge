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

import {
  READONLY_HTML_LIMITS,
  escapeLineStart,
  escapeText,
  startReadonlyHtmlWalk,
  type ReadonlyHtmlWalkSink,
} from "./note-html-readonly-markdown.js";

/** Output is accumulated in chunks of this many characters, then flattened. */
const OUTPUT_CHUNK_CHARS = 65_536;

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

/** ASCII whitespace, the common case, without allocating a string per char. */
function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

/** The streaming renderer, driven by the tokenizer's events. */
class StreamingMarkdownRenderer implements ReadonlyHtmlWalkSink {
  private readonly chunks: string[] = [];
  private chunk = "";
  private trailingNewlines = 0;
  private lineStart = true;
  private wroteAnything = false;
  private pendingSpace = false;
  private quoteDepth = 0;
  private listStack: { ordered: boolean; index: number }[] = [];
  private pendingMarker: string | undefined;
  private preDepth = 0;
  private tableDepth = 0;
  private cellIndex = 0;
  private rowIndex = 0;
  private readonly stack: OpenContext[] = [];

  // --- tokenizer events -----------------------------------------------------

  open(tag: string, token: string, _startOffset: number): void {
    if (this.preDepth > 0 && tag !== "pre") {
      // Inside a code block everything is literal; only the nesting is tracked
      // so the matching close pops the right context.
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
        this.writeRaw(`${"#".repeat(level)} `);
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
        this.blockBreak();
        this.writeRaw("````\n");
        this.preDepth += 1;
        return;
      case "code": {
        this.stack.push({ tag, kind: "code" });
        if (this.preDepth === 0) this.writeRaw("`");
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
        if (linkable) this.writeRaw("[");
        return;
      }
      case "strong":
      case "b":
        this.stack.push({ tag, kind: "strong" });
        this.writeRaw("**");
        return;
      case "em":
      case "i":
        this.stack.push({ tag, kind: "em" });
        this.writeRaw("*");
        return;
      case "s":
      case "strike":
      case "del":
        this.stack.push({ tag, kind: "strike" });
        this.writeRaw("~~");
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
      // Literal code: no escaping, no prefix, no whitespace collapse.
      this.append(value);
      return;
    }
    if (this.tableDepth > 0) {
      this.writeCellText(value);
      return;
    }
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
      case "heading":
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
        if (this.pendingMarker !== undefined) this.flushPrefix();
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
      case "pre":
        this.ensureNewline();
        this.writeRaw("````");
        this.preDepth = Math.max(0, this.preDepth - 1);
        this.blockBreak();
        return;
      case "code":
        if (this.preDepth === 0) this.writeRaw("`");
        return;
      case "link":
        if (context.href !== undefined) {
          this.writeRaw(`](${context.href.replace(/[[\]\\()]/g, "\\$&")})`);
        }
        return;
      case "strong":
        this.writeRaw("**");
        return;
      case "em":
        this.writeRaw("*");
        return;
      case "strike":
        this.writeRaw("~~");
        return;
      default:
        return;
    }
  }

  // --- text -----------------------------------------------------------------

  /**
   * Inline text: whitespace collapses to one space, Markdown characters
   * escape, prefixes apply. Done on the whole run at once, not word by word:
   * a run can be the whole body, and per-word slicing allocated a string per
   * word, which is what made a giant paragraph cost gigabytes.
   */
  private writeInlineText(value: string): void {
    // Only pay for the collapse when there is something to collapse: a global
    // replace over a whole-body text run allocates one piece per whitespace
    // run, which is what made a giant paragraph need gigabytes.
    let collapsed = /[\n\r\t\f\v]|\s\s/.test(value) ? value.replace(/\s+/g, " ") : value;
    const trailingSpace = collapsed.endsWith(" ");
    if (trailingSpace) collapsed = collapsed.slice(0, -1);
    if (collapsed.length === 0) {
      if (value.length > 0) this.pendingSpace = true;
      return;
    }
    if (this.pendingSpace) collapsed = ` ${collapsed}`;
    this.pendingSpace = trailingSpace;
    if (this.lineStart) collapsed = escapeLineStart(collapsed);
    this.writeRaw(escapeText(collapsed));
  }

  /** Table cell text: one line, no block structure, cells separated by pipes. */
  private writeCellText(value: string): void {
    const collapsed = (/[\n\r\t\f\v]|\s\s/.test(value) ? value.replace(/\s+/g, " ") : value).trim();
    if (collapsed.length === 0) return;
    this.writeRaw(escapeText(collapsed));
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

  private writeRaw(value: string): void {
    if (value.length === 0) return;
    // A pending whitespace run is emitted before whatever comes next, so an
    // inline marker written between a word and a space stays attached to the
    // word it opens ("First **bold**"), exactly as the tree renderer joins it.
    if (this.pendingSpace && !isWhitespaceCode(value.charCodeAt(0))) {
      this.pendingSpace = false;
      if (this.lineStart) this.flushPrefix();
      this.append(" ");
    }
    if (this.lineStart) this.flushPrefix();
    this.append(value);
  }

  private append(value: string): void {
    this.chunk += value;
    this.wroteAnything = this.wroteAnything || value !== "\n";
    this.noteAppended(value);
    if (this.chunk.length >= OUTPUT_CHUNK_CHARS) this.flushChunk();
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
    this.chunks.push(this.chunk);
    this.chunk = "";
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

  take(): string {
    this.flushChunk();
    return this.chunks
      .join("")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
}

/** Start a resumable streaming projection of one stored HTML body. */
export function startStreamingMarkdown(html: string): StreamingMarkdownHandle {
  const renderer = new StreamingMarkdownRenderer();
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
export function noteHtmlStreamingMarkdown(html: string): string {
  const handle = startStreamingMarkdown(html);
  while (!handle.step()) {
    // One whole-body step; the loop exists so the driver is the same one the
    // sliced caller uses.
  }
  return handle.take();
}
