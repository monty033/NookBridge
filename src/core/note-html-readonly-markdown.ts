import { Buffer } from "node:buffer";
import { PROJECTION_HTML_BYTES } from "./size-limits.js";

// Token count is an accounting quantity, not a budget: the byte bound already
// bounds how many tokens a body can hold (a token is at least one byte), so the
// counter only has to not overflow.
const MAX_TOKENS = Number.MAX_SAFE_INTEGER;
// Both are physical bounds, not content rules: the stack is heap frames (one
// per open element, so depth costs no recursion) and the input is a V8 string.
// No note is refused for its size or nesting.
const MAX_DEPTH = Number.MAX_SAFE_INTEGER;
type Node = { tag: string; attrs: Record<string, string>; children: Array<Node | string> };
/**
 * The fallback's production caps. The span scanner takes the same object, so a
 * whole-body parse and a scan refuse the same note: the byte and token budgets
 * are per note, not per span, and both are charged across every step.
 */
export const READONLY_HTML_LIMITS: { maxBytes: number; maxTokens: number } = Object.freeze({
  maxBytes: Number.MAX_SAFE_INTEGER,
  maxTokens: MAX_TOKENS,
});

/** Default limits for the test-only tree entry; production applies none. */
const TEST_LIMITS = { maxBytes: PROJECTION_HTML_BYTES, maxTokens: 4_000_000 };
const voidTags = new Set(["br", "hr", "img", "col", "source", "input"]);
const cleanControls = (value: string, preserveNewline = false): string => {
  // Fast path: no control character means the string is returned as it is.
  // A text run can be the whole body, and building it one character at a
  // time cost a rope node per character.
  let first = -1;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 0x20 && !(preserveNewline && code === 0x0a)) || code === 0x7f) {
      first = index;
      break;
    }
  }
  if (first === -1) return value;
  let result = value.slice(0, first);
  for (let index = first; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 0x20 && !(preserveNewline && code === 0x0a)) || code === 0x7f) continue;
    result += value[index];
  }
  return result;
};
const namedEntities: Readonly<Record<string, string>> = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
});
const entityPattern =
  /&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|rsquo|lsquo|rdquo|ldquo|ndash|mdash|hellip|copy|reg|trade);/gi;
const decode = (text: string): string =>
  cleanControls(
    text.replace(entityPattern, (match, entity: string) => {
      if (entity[0] === "#") {
        const n =
          entity[1]?.toLowerCase() === "x"
            ? parseInt(entity.slice(2), 16)
            : Number(entity.slice(1));
        return Number.isInteger(n) && n >= 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)
          ? String.fromCodePoint(n)
          : "";
      }
      return namedEntities[entity.toLowerCase()] ?? match;
    }),
    true,
  );
/** One frame of the walker's tag stack. `node` is set only when building. */
interface Frame {
  readonly tag: string;
  readonly start: number;
  readonly node?: Node;
}
interface WalkState {
  index: number;
  count: number;
  stack: Frame[];
  dropping: { tag: string; depth: number } | undefined;
  /** Once no `>` remains, no later token can find one. */
  noMoreTagClose: boolean;
  /** The comment equivalent of `noMoreTagClose`. */
  noMoreCommentClose: boolean;
}
/**
 * What a scan wants to know. Only an entry's start is reported: a span ends
 * where the next entry starts (or at the end of the body), so a boundary can
 * never fall inside an entry and trailing inter-entry bytes stay in the span
 * that precedes them.
 */
export interface ReadonlyHtmlWalkSink {
  /** A whole top-level entry begins at `startOffset`, after `startToken` tokens. */
  entry?(startToken: number, startOffset: number): void;
  /** An element opens. `token` is its raw `<...>` text. */
  open?(tag: string, token: string, startOffset: number): void;
  /** An element closes, in the tokenizer's own matching order. */
  close?(tag: string): void;
  /** A text run, already entity-decoded and control-cleaned. */
  text?(value: string, startOffset: number): void;
}
export interface ReadonlyHtmlWalkLimits {
  readonly maxBytes: number;
  readonly maxTokens: number;
}
/** A walk in progress: step it to the next token boundary, then take its tree. */
export interface ReadonlyHtmlWalkHandle {
  /**
   * Run one step, consuming at most `maxTokens` tokens; returns true when the
   * body is finished. A step that is not a positive whole number raises a
   * `RangeError`: it is a caller error, not a request for the whole body.
   */
  step(maxTokens?: number): boolean;
  readonly done: boolean;
  /** Tokens consumed so far, carried across every step. */
  readonly tokens: number;
  /** The built tree, once the walk is done. In scan mode this is empty. */
  take(): Array<Node | string>;
}

/**
 * The fallback tokenizer's one loop, with `build` chosen by whether a sink is
 * present. With no sink it builds the tree `scanHtmlForTest` returns; with a
 * sink it builds nothing and reports each whole top-level entry's start. Token
 * recognition, the terminator latches, dropping, close matching, the token
 * count and the depth check are the same code in both modes, so no body can
 * refuse differently because of the mode.
 *
 * The walk is sound only because the index never moves backwards: every branch
 * either advances it past a terminator it found or advances it by one. That is
 * what makes a latch (a terminator that `indexOf` reported absent) still true
 * for the rest of the document.
 */
class ReadonlyHtmlWalker implements ReadonlyHtmlWalkHandle {
  private readonly html: string;
  private readonly limits: ReadonlyHtmlWalkLimits;
  private readonly sink: ReadonlyHtmlWalkSink | undefined;
  private readonly build: boolean;
  private readonly root: Node;
  private readonly state: WalkState;
  private failure: Error | undefined;
  private closed = false;

  constructor(html: string, limits: ReadonlyHtmlWalkLimits, sink?: ReadonlyHtmlWalkSink) {
    if (typeof html !== "string") throw new Error("bounded HTML projection failed");
    if (Buffer.byteLength(html) > limits.maxBytes)
      throw new Error("bounded HTML projection failed");
    this.html = html;
    this.limits = limits;
    this.sink = sink;
    this.build = sink === undefined;
    this.root = { tag: "root", attrs: {}, children: [] };
    this.state = {
      index: 0,
      count: 0,
      stack: [{ tag: "root", start: 0, node: this.root }],
      dropping: undefined,
      noMoreTagClose: false,
      noMoreCommentClose: false,
    };
  }

  get done(): boolean {
    return this.closed;
  }

  get tokens(): number {
    return this.state.count;
  }

  step(maxTokens: number = Number.POSITIVE_INFINITY): boolean {
    // Once a step has refused, the walk is over: the index may already be past
    // part of a token. The first refusal is kept and rethrown.
    if (this.failure !== undefined) throw this.failure;
    const whole = maxTokens === Number.POSITIVE_INFINITY;
    // Checked before any work, and before `closed`, so a bad step is always the
    // caller's error rather than a silent whole-body request.
    if (!whole && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0))
      throw new RangeError("a step must consume a positive whole number of tokens");
    if (this.closed) return true;
    const stopAfter = whole ? Number.POSITIVE_INFINITY : maxTokens;
    try {
      let consumed = 0;
      while (this.state.index < this.html.length) {
        if (consumed >= stopAfter) return false;
        this.token();
        consumed += 1;
      }
      this.closed = true;
      return true;
    } catch (error) {
      if (this.failure === undefined)
        this.failure = error instanceof Error ? error : new Error(String(error));
      throw error;
    }
  }

  take(): Array<Node | string> {
    if (this.failure !== undefined) throw this.failure;
    if (!this.closed) throw new Error("the walk has not finished");
    return this.root.children;
  }

  /** Consume exactly one token; every branch advances `index` at least one. */
  private token(): void {
    const { html } = this;
    const state = this.state;
    const length = html.length;
    if (++state.count > this.limits.maxTokens) throw new Error("bounded HTML projection failed");
    const index = state.index;
    if (html.charCodeAt(index) !== 0x3c /* < */) {
      const next = html.indexOf("<", index);
      const end = next === -1 ? length : next;
      this.pushText(html.slice(index, end), index);
      state.index = end;
      return;
    }
    if (!state.noMoreCommentClose && html.startsWith("<!--", index)) {
      const close = html.indexOf("-->", index + 4);
      if (close !== -1) {
        state.index = close + 3;
        return;
      }
      // An unterminated comment is not a comment to the old alternation: it
      // fell through to the declaration form, which swallows everything up to
      // the next `>`. Reproduce that exactly; only when no `>` remains does the
      // opener degrade to literal text. This is why `<!-->` is swallowed: it
      // has no `-->`, so it is consumed here as a declaration.
      state.noMoreCommentClose = true;
      const declaration = state.noMoreTagClose ? -1 : html.indexOf(">", index + 2);
      if (declaration !== -1) {
        state.index = declaration + 1;
        return;
      }
      state.noMoreTagClose = true;
      this.pushText("<", index);
      state.index += 1;
      return;
    }
    if (html.startsWith("<!", index)) {
      // Shares the tag latch: once no `>` remains, no declaration can close.
      const close = state.noMoreTagClose ? -1 : html.indexOf(">", index + 2);
      if (close === -1) {
        state.noMoreTagClose = true;
        this.pushText("<", index);
        state.index += 1;
        return;
      }
      state.index = close + 1;
      return;
    }
    let name = index + 1;
    if (html.charCodeAt(name) === 0x2f /* / */) name += 1;
    const code = html.charCodeAt(name);
    const startsName = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
    const close = startsName && !state.noMoreTagClose ? html.indexOf(">", name) : -1;
    if (close === -1) {
      if (startsName) state.noMoreTagClose = true;
      this.pushText("<", index);
      state.index += 1;
      return;
    }
    const token = html.slice(index, close + 1);
    state.index = close + 1;
    const closing = /^<\/\s*([\w-]+)/.exec(token);
    if (closing) {
      const tag = closing[1]!.toLowerCase();
      if (state.dropping) {
        if (tag === state.dropping.tag) {
          state.dropping.depth -= 1;
          if (state.dropping.depth === 0) state.dropping = undefined;
        }
        return;
      }
      if (state.stack.length > 1) {
        const idx = state.stack.map((n) => n.tag).lastIndexOf(tag);
        if (idx > 0) state.stack.length = idx;
      }
      this.sink?.close?.(tag);
      return;
    }
    const open = /^<([\w-]+)/.exec(token);
    if (!open) {
      this.pushText(token, index);
      return;
    }
    const tag = open[1]!.toLowerCase();
    if (state.dropping) {
      if (tag === state.dropping.tag && !token.endsWith("/>")) state.dropping.depth += 1;
      return;
    }
    if (["script", "style", "iframe", "object", "svg"].includes(tag)) {
      if (!token.endsWith("/>")) state.dropping = { tag, depth: 1 };
      return;
    }
    const topLevel = state.stack.length === 1;
    const selfContained = voidTags.has(tag) || token.endsWith("/>");
    if (this.build) {
      const attrs: Record<string, string> = Object.create(null);
      const attrText = token.slice(open[0].length).replace(/\/?\s*>$/, "");
      const ar = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let a: RegExpExecArray | null;
      while ((a = ar.exec(attrText)))
        attrs[a[1]!.toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? "");
      const node: Node = { tag, attrs, children: [] };
      state.stack.at(-1)!.node!.children.push(node);
      if (!selfContained) state.stack.push({ tag, start: index, node });
    } else {
      if (topLevel) this.sink!.entry?.(state.count - 1, index);
      this.sink!.open?.(tag, token, index);
      if (selfContained) this.sink!.close?.(tag);
      if (!selfContained) state.stack.push({ tag, start: index });
    }
    if (!selfContained && state.stack.length > MAX_DEPTH)
      throw new Error("bounded HTML projection failed");
  }

  private pushText(value: string, start: number): void {
    if (this.state.dropping) return;
    if (this.build) {
      this.state.stack.at(-1)!.node!.children.push(decode(value));
    } else if (this.sink!.text !== undefined) {
      this.sink!.text(decode(value), start);
    } else if (this.state.stack.length === 1) {
      // A text token is a whole entry by itself; the packer only needs its start
      // because the next entry's start (or the end of the body) closes it.
      this.sink!.entry?.(this.state.count - 1, start);
    }
  }
}

/**
 * Start a walk that can stop and resume. Without a sink it builds the tree;
 * with one it builds nothing and reports top-level entry starts.
 */
export function startReadonlyHtmlWalk(
  html: string,
  limits: ReadonlyHtmlWalkLimits,
  sink?: ReadonlyHtmlWalkSink,
): ReadonlyHtmlWalkHandle {
  return new ReadonlyHtmlWalker(html, limits, sink);
}

/**
 * Tokenise and build the element tree.
 *
 * Test-only entry point: it takes injectable limits so the linearity cases can
 * run at the sizes issue #327 is heading for, because under the production caps
 * the quadratic form is cheap enough to pass and a test written only at those
 * sizes would not discriminate. Production always calls `parse`, which applies
 * the module constants, and this symbol is deliberately not part of the package
 * surface — do not re-export it from an index.
 */
export function scanHtmlForTest(
  html: string,
  limits: { maxBytes: number; maxTokens: number } = TEST_LIMITS,
): Array<Node | string> {
  const walk = startReadonlyHtmlWalk(html, limits);
  while (!walk.step(Number.POSITIVE_INFINITY)) {
    // One whole-body step; the loop exists only so the handle's contract is the
    // same one the span scanner drives.
  }
  return walk.take();
}
const text = (nodes: Array<Node | string>): string =>
  nodes
    .map((n) => (typeof n === "string" ? n : text(n.children)))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
const rawText = (nodes: Array<Node | string>): string =>
  nodes
    .map((n) => (typeof n === "string" ? n : n.tag === "br" ? "\n" : rawText(n.children)))
    .join("");
/**
 * Ordinary prose must survive a read unchanged.  Two characters are escaped
 * only where they are actually Markdown syntax:
 *
 *  - `\` is an escape only before ASCII punctuation; `C:\temp` is text.
 *  - `_` cannot open or close emphasis inside a word (CommonMark flanking),
 *    so `invalid_request` and `snake_case` are text.
 *
 * Everything else keeps the previous unconditional treatment.
 */
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
const WORD_CHARACTER = /[A-Za-z0-9]/;
export const escapeSyntax = (value: string): string =>
  value.replace(/[\\`*_<>!~|]/g, (match: string, offset: number, whole: string) => {
    if (match === "\\") {
      const next = whole[offset + 1];
      // At the end of a run the next character is unknown (a marker may
      // follow in another node), so it is always doubled there.
      return next === undefined || ASCII_PUNCTUATION.test(next) ? "\\\\" : "\\";
    }
    if (match === "_") {
      const previous = whole[offset - 1];
      const next = whole[offset + 1];
      if (
        previous !== undefined &&
        next !== undefined &&
        WORD_CHARACTER.test(previous) &&
        WORD_CHARACTER.test(next)
      ) {
        return "_";
      }
    }
    return `\\${match}`;
  });
export const escapeText = (value: string): string =>
  escapeSyntax(value).replace(/\[/g, "\\[").replace(/\]/g, "\\]");
export const escapeLineStart = (value: string): string =>
  value
    .replace(/^([ \t]*)(#{1,3})(?=[ \t])/gm, "$1\\$2")
    .replace(/^([ \t]*)([-+*])(?=[ \t])/gm, "$1\\$2")
    .replace(/^([ \t]*)(\d{1,9})([.)])(?=[ \t])/gm, "$1$2\\$3")
    .replace(
      /^([ \t]*)(-{3,})[ \t]*$/gm,
      (_match, whitespace: string, rule: string) => `${whitespace}\\${rule}`,
    );
const oneLine = (value: string): string => value.replace(/\s*\n\s*/g, " ");
const inline = (nodes: Array<Node | string>): string =>
  nodes
    .map((n) => {
      if (typeof n === "string") return escapeText(n.replace(/\s+/g, " "));
      const c = inline(n.children),
        t = n.tag;
      if (t === "br") return "\n";
      if (["strong", "b"].includes(t)) return `**${c}**`;
      if (["em", "i"].includes(t)) return `*${c}*`;
      if (["s", "strike", "del"].includes(t)) return `~~${c}~~`;
      if (t === "code")
        return `\`${rawText(n.children).replace(/\s+/g, " ").trim().replace(/`/g, "")}\``;
      if (t === "a") {
        const hrefValue = n.attrs.href ?? "";
        const credentialFreeNn =
          /^nn:\/\//i.test(hrefValue) && !/^nn:\/\/[^/?#]*@/i.test(hrefValue);
        return /^(https?:\/\/|mailto:)/i.test(hrefValue) || credentialFreeNn
          ? `[${c.replace(/\s*\n\s*/g, " ")}](${hrefValue.replace(/[[\]\\()]/g, "\\$&")})`
          : c;
      }
      if (t === "img") return "[image]";
      return c;
    })
    .join("");
function blocks(nodes: Array<Node | string>, depth = 0): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (typeof n === "string") {
      if (n.trim()) out.push(escapeLineStart(escapeText(n.replace(/\s+/g, " ").trim())));
      continue;
    }
    const t = n.tag;
    if (/^h[1-6]$/.test(t))
      out.push(
        `${"#".repeat(Number(t[1]))} ${escapeLineStart(oneLine(inline(n.children).trim()))}`,
      );
    else if (t === "p") {
      const v = escapeLineStart(inline(n.children).trim());
      if (v) out.push(v);
    } else if (t === "hr") out.push("---");
    else if (t === "blockquote")
      out.push(
        blocks(n.children)
          .join("\n\n")
          .split("\n")
          .map((x) => `> ${x}`)
          .join("\n"),
      );
    else if (t === "pre") {
      const code = n.children.find((x): x is Node => typeof x !== "string" && x.tag === "code");
      const lang = code?.attrs.class?.match(/(?:^|\s)language-([A-Za-z0-9_+-]+)/)?.[1] ?? "";
      {
        const body = rawText(code ? code.children : n.children)
          .replace(/\r\n?/g, "\n")
          .replace(/^\n/, "")
          .replace(/\n+$/, "");
        const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
        const fence = "`".repeat(Math.max(3, longest + 1));
        out.push(`${fence}${lang}\n${body}\n${fence}`);
      }
    } else if (t === "ul" || t === "ol") out.push(renderList(n, depth));
    else if (t === "table") {
      const rows: string[][] = [];
      const visit = (x: Node) => {
        if (x.tag === "tr")
          rows.push(
            x.children
              .filter((c): c is Node => typeof c !== "string" && ["td", "th"].includes(c.tag))
              .map((c) => escapeText(oneLine(text(c.children)))),
          );
        else
          x.children.forEach((c) => {
            if (typeof c !== "string") visit(c);
          });
      };
      n.children.forEach((c) => {
        if (typeof c !== "string") visit(c);
      });
      if (rows.length) {
        const width = Math.max(...rows.map((r) => r.length));
        const row = (r: string[]) =>
          `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
        out.push(
          [row(rows[0]!), row(Array(width).fill("---")), ...rows.slice(1).map(row)].join("\n"),
        );
      }
    } else if (t === "img") out.push("[image]");
    else if (
      ["a", "strong", "b", "em", "i", "s", "strike", "del", "code", "span", "mark", "u"].includes(t)
    )
      out.push(escapeLineStart(inline([n])));
    else if (t === "div" && /attachment|embed|file/i.test(n.attrs["data-type"] ?? "")) {
      const name = n.attrs["data-name"] ?? n.attrs["data-filename"];
      out.push(
        name ? `[attachment: ${escapeText(cleanControls(name).slice(0, 100))}]` : "[attachment]",
      );
    } else {
      const v = blocks(n.children, depth);
      out.push(...v);
    }
  }
  return out;
}
function renderList(n: Node, depth: number): string {
  let index = Number(n.attrs.start) || 1;
  return n.children
    .filter((x): x is Node => typeof x !== "string" && x.tag === "li")
    .map((li) => {
      const classes = (li.attrs.class ?? "").split(/\s+/);
      const taskTokens = new Set([
        "checklist",
        "simple-checklist",
        "checklist--item",
        "simple-checklist--item",
      ]);
      const task = `${n.attrs.class ?? ""} ${li.attrs.class ?? ""}`
        .split(/\s+/)
        .some((token) => taskTokens.has(token));
      const labelNode = li.children.find((x): x is Node => typeof x !== "string" && x.tag === "p");
      const label = escapeLineStart(
        oneLine(
          inline(
            labelNode
              ? labelNode.children
              : li.children.filter(
                  (x) =>
                    typeof x === "string" || ((x as Node).tag !== "ul" && (x as Node).tag !== "ol"),
                ),
          ).trim(),
        ),
      );
      const prefix = task
        ? `- [${classes.some((c) => c === "checked" || c === "checked--item") ? "x" : " "}] `
        : n.tag === "ol"
          ? `${index++}. `
          : "- ";
      const nested = li.children
        .filter((x): x is Node => typeof x !== "string" && (x.tag === "ul" || x.tag === "ol"))
        .map((x) => renderList(x, depth + 1));
      return `${"  ".repeat(depth)}${prefix}${label}${nested.length ? `\n${nested.join("\n")}` : ""}`;
    })
    .join("\n");
}
const parse = (html: string): Array<Node | string> => scanHtmlForTest(html);
/** The whole renderer's final join: one blank line between top-level blocks. */
const finishReadonlyMarkdown = (pieces: string[]): string =>
  pieces
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
export function noteHtmlReadonlyMarkdown(html: string): string {
  if (typeof html !== "string") throw new Error("bounded HTML projection failed");
  return finishReadonlyMarkdown(blocks(parse(html)));
}
/**
 * Render one span on its own. The span comes from the fallback span scanner,
 * so its bytes start and end at whole top-level entries; parsing the slice
 * therefore produces the same entries the whole parse put there.
 */
export function readonlySpanMarkdown(
  html: string,
  span: { readonly start: number; readonly end: number },
): string {
  return blocks(parse(html.slice(span.start, span.end))).join("\n\n");
}
/**
 * Join rendered spans the way the whole renderer joins blocks: each span's
 * blocks abut with one blank line, then the renderer's own collapse and trim
 * run over the lot. A span that renders nothing disappears under that collapse.
 *
 * C4d-4: a streaming join must carry the trailing newline run between pieces,
 * because the `\n{3,}` collapse can span a piece boundary.
 */
export function readonlySpansMarkdown(
  html: string,
  spans: readonly { readonly start: number; readonly end: number }[],
): string {
  return finishReadonlyMarkdown(spans.map((span) => readonlySpanMarkdown(html, span)));
}
