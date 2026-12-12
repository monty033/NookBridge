/**
 * Notesnook block-id assignment for bridge-written stored content (#366).
 *
 * `@notesnook/core`'s `Content.findByNoteId` runs `preProcess` on every
 * unlocked row it loads: when the stored `data` nowhere contains the
 * substring `data-block-id`, core's `insertBlockIds` (core 8.1.3
 * `dist/index.js:2686-2712`) adds ` data-block-id="<tag><n>"` — one global
 * counter, sequential from 1, in document (open-tag) order — to every
 * `p`/`h1`–`h6`/`blockquote`/`ul`/`ol`/`pre`/`img`/`iframe`/`div` open tag
 * through its HTMLRewriter, and the caller then **persists** that rewrite
 * (`collection.update([id], content, {modify:false})`). Bridge-written rows
 * carried no block ids, so any bridge read path reaching `findByNoteId`
 * performed a local database write and enlarged the row before admission
 * ever measured it.
 *
 * {@link withBlockIds} makes the bridge emit core's scheme itself, on every
 * forward write path that produces stored content, so `preProcess` is a
 * substring-scan no-op on bridge-written rows and admission measures the
 * pushed form. The assignment rule (ceiling-plan S0b / OD11):
 *
 *   1. Collect every existing `data-block-id` value into a set `S`. Foreign
 *      values (app-editor nanoids) are preserved verbatim, never renumbered.
 *   2. The counter starts at `max{n : "<tag><n>" in S}` over values matching
 *      the sequential pattern (0 when none) — numbering never restarts at 1
 *      against an existing sequential set.
 *   3. Each tagged element carrying no id yet gets `<tagname>++counter` in
 *      document order over the final HTML (nested elements count in open-tag
 *      order, matching HTMLRewriter parse order); elements already carrying
 *      any id keep it.
 *   4. Uniqueness is asserted fail-closed before the caller mutates: the
 *      newly assigned ids must be disjoint from `S` and pairwise distinct.
 *      Pre-existing duplicates in `S` from foreign rows are preserved as-is.
 *
 * The transform is surgical: attribute text is preserved byte-for-byte and
 * only the tag tail changes (the inserted attribute, plus the
 * self-closing/void normalisation core's HTMLRewriter re-render performs —
 * `<br />` and `<img …>` both become `…/>` with no space before the slash).
 * On the canonical double-quoted shapes the bridge emits, the result is
 * byte-for-byte what core's `insertBlockIds` produces from the id-less form.
 * Valueless attributes and single-quoted foreign attributes are left as
 * written rather than re-emitted.
 *
 * The contents of `script`, `style` and `title` elements are raw text in
 * core's parser (htmlparser2): tag-shaped text inside them is never scanned,
 * numbered, or rewritten here either. (`textarea` is not raw text in
 * htmlparser2 — tags inside it are parsed and numbered, as core numbers
 * them; differentially verified.) A self-closing raw-text element starts no
 * raw run, exactly as in core.
 *
 * The native serializer composes its output from freshly rendered runs and
 * preserved runs decoded from the stored row (aligned unchanged blocks keep
 * their bytes by contract). {@link joinSegmentsWithBlockIds} assigns ids
 * over the fresh runs only, continuing numbering from ids the preserved runs
 * already carry, so preservation contracts survive. **Precondition for the
 * composed row to be a `preProcess` no-op:** in production every serializer
 * context is decoded from a `Content.findByNoteId` snapshot, so by the time
 * preserved runs exist core has already either rewritten an id-less row
 * (preserved bytes then carry ids) or left a row whose `data-block-id`
 * substring was already present — either way the composed row contains the
 * substring and core stays a no-op. The claim does **not** hold for direct
 * serializer callers with hand-built contexts: id-less preserved segments
 * plus only non-tagged fresh content (a horizontal rule, or a table), a pure
 * reorder of preserved blocks, and the fingerprint-unchanged fast path in
 * `serializeNoteDocumentNative` (which returns the original bytes verbatim)
 * can all leave a composed row with no `data-block-id` substring anywhere,
 * so core rewrites such a row on first read. Those inputs are retained
 * bytes, not freshly produced rows; the residual class is unchanged.
 */

const BLOCK_ID_TAG_NAMES: ReadonlySet<string> = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "ul",
  "ol",
  "pre",
  "img",
  "iframe",
  "div",
]);

/** Void elements core's HTMLRewriter always re-renders in self-closing form. */
const VOID_TAG_NAMES: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/** A value in core's sequential scheme: a tagged name plus its counter. */
const SEQUENTIAL_BLOCK_ID = /^(?:p|h[1-6]|blockquote|ul|ol|pre|img|iframe|div)(\d+)$/;

/**
 * Elements whose contents core's parser (htmlparser2, via HTMLRewriter)
 * treats as raw text: no tag inside them is a tag, so the scanner must
 * neither number them nor let them move the counter. Verified
 * differentially against core `insertBlockIds`: `script`, `style` and
 * `title` are raw (in any letter case); `textarea` is not — tags inside a
 * textarea are parsed and numbered by core, and are here too.
 */
const RAW_TEXT_TAG_NAMES: ReadonlySet<string> = new Set(["script", "style", "title"]);

/**
 * Index just past the close tag of a raw-text element whose content starts
 * at `from`, or the end of the string when no close tag exists (the rest is
 * raw text). A run ends only at a case-insensitive `</name` followed by `>`
 * or htmlparser2 whitespace — space, tab, LF, FF, CR — exactly
 * `stateInSpecialTag` in vendored htmlparser2 8.0.2 (`Tokenizer.js`):
 * `isWhitespace` is `[ \t\n\f\r]`, so a `/` after the name resets the match
 * and raw text continues, and `\v` / NBSP do not end the run either (JS
 * `\s` would wrongly include both). A close-shaped string inside the raw
 * content therefore ends it early, exactly as in core. At end-of-input the
 * sequence is incomplete and the rest of the string is raw text either way.
 */
function skipRawText(html: string, lowerName: string, from: number): number {
  const closePattern = new RegExp(`</${lowerName}(?=[ \\t\\n\\f\\r>]|$)`, "gi");
  closePattern.lastIndex = from;
  const match = closePattern.exec(html);
  if (match === null) return html.length;
  const closeEnd = html.indexOf(">", match.index);
  return closeEnd === -1 ? html.length : closeEnd + 1;
}

/**
 * Chain-free refusal for a failed uniqueness assertion. Callers normalise
 * any throw from this seam to their closed categorical error.
 */
export class BlockIdAssignmentError extends Error {
  constructor() {
    super("block id assignment refused");
    Object.defineProperty(this, "name", {
      configurable: true,
      value: "BlockIdAssignmentError",
    });
    Object.defineProperty(this, "cause", { configurable: true, value: undefined });
    Object.defineProperty(this, "__context__", { configurable: true, value: undefined });
  }
}

interface OpenTag {
  readonly start: number;
  /** Index just past `>`. */
  readonly end: number;
  readonly name: string;
  readonly selfClosing: boolean;
  /** Start of the tag tail with any whitespace before `>`/`/>` stripped. */
  readonly stemEnd: number;
  /** Every `data-block-id` value on this tag, in attribute order. */
  readonly blockIds: readonly string[];
}

function isWhitespace(character: string | undefined): boolean {
  return (
    character === " " ||
    character === "\t" ||
    character === "\n" ||
    character === "\r" ||
    character === "\f"
  );
}

function isAsciiLetter(character: string | undefined): boolean {
  if (character === undefined) return false;
  const code = character.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

/**
 * Scan `html` for open tags in document order. Comments, closing tags,
 * declarations and processing instructions are skipped verbatim; the
 * contents of raw-text elements (`script`/`style`/`title`, any case) are
 * skipped to their close tag and never scanned; a `<` that opens none of
 * those is text. Unterminated tags are treated as text.
 */
function scanOpenTags(html: string): OpenTag[] {
  const tags: OpenTag[] = [];
  const length = html.length;
  let index = 0;
  while (index < length) {
    if (html[index] !== "<") {
      index += 1;
      continue;
    }
    if (html.startsWith("<!--", index)) {
      const close = html.indexOf("-->", index + 4);
      index = close === -1 ? length : close + 3;
      continue;
    }
    const next = html[index + 1];
    if (next === "/" || next === "!" || next === "?") {
      const close = html.indexOf(">", index + 2);
      index = close === -1 ? length : close + 1;
      continue;
    }
    if (!isAsciiLetter(next)) {
      index += 1;
      continue;
    }
    const start = index;
    let cursor = index + 1;
    while (
      cursor < length &&
      !isWhitespace(html[cursor]) &&
      html[cursor] !== "/" &&
      html[cursor] !== ">"
    ) {
      cursor += 1;
    }
    const name = html.slice(start + 1, cursor);
    const blockIds: string[] = [];
    let selfClosing = false;
    let end = -1;
    let stemEnd = -1;
    while (cursor < length) {
      while (cursor < length && isWhitespace(html[cursor])) cursor += 1;
      if (cursor >= length) break;
      if (html[cursor] === ">") {
        stemEnd = cursor;
        while (stemEnd > start && isWhitespace(html[stemEnd - 1])) stemEnd -= 1;
        end = cursor + 1;
        break;
      }
      if (html[cursor] === "/" && html[cursor + 1] === ">") {
        selfClosing = true;
        stemEnd = cursor;
        while (stemEnd > start && isWhitespace(html[stemEnd - 1])) stemEnd -= 1;
        end = cursor + 2;
        break;
      }
      if (html[cursor] === "/") {
        // htmlparser2's InSelfClosingTag state ignores whitespace between
        // the slash and `>`: `<script / >` is a self-closing tag there (and
        // starts no raw-text run), so mirror that instead of reading the
        // slash as an attribute name.
        let probe = cursor + 1;
        while (probe < length && isWhitespace(html[probe])) probe += 1;
        if (html[probe] === ">") {
          selfClosing = true;
          stemEnd = cursor;
          while (stemEnd > start && isWhitespace(html[stemEnd - 1])) stemEnd -= 1;
          end = probe + 1;
          break;
        }
      }
      // One attribute: a name, then an optional `=` and value. Quoted values
      // may contain `>` or `/` without ending the tag.
      const attrStart = cursor;
      while (
        cursor < length &&
        !isWhitespace(html[cursor]) &&
        html[cursor] !== "=" &&
        html[cursor] !== ">" &&
        !(html[cursor] === "/" && html[cursor + 1] === ">")
      ) {
        cursor += 1;
      }
      const attrName = html.slice(attrStart, cursor);
      while (cursor < length && isWhitespace(html[cursor])) cursor += 1;
      let attrValue: string | undefined;
      if (html[cursor] === "=") {
        cursor += 1;
        while (cursor < length && isWhitespace(html[cursor])) cursor += 1;
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          cursor += 1;
          const valueStart = cursor;
          while (cursor < length && html[cursor] !== quote) cursor += 1;
          attrValue = html.slice(valueStart, cursor);
          if (cursor < length) cursor += 1;
        } else {
          const valueStart = cursor;
          while (cursor < length && !isWhitespace(html[cursor]) && html[cursor] !== ">") {
            cursor += 1;
          }
          attrValue = html.slice(valueStart, cursor);
        }
      }
      if (attrName === "data-block-id" && attrValue !== undefined) {
        blockIds.push(attrValue);
      }
      if (cursor === attrStart) cursor += 1;
    }
    if (end === -1) {
      // Unterminated tag: the remainder is not a tag we may rewrite.
      break;
    }
    tags.push({ start, end, name, selfClosing, stemEnd, blockIds });
    index = end;
    if (!selfClosing && RAW_TEXT_TAG_NAMES.has(name.toLowerCase())) {
      index = skipRawText(html, name.toLowerCase(), end);
    }
  }
  return tags;
}

interface AssignmentState {
  counter: number;
  readonly existing: ReadonlySet<string>;
  readonly assigned: string[];
}

function collectExisting(texts: readonly string[]): {
  readonly existing: Set<string>;
  readonly counter: number;
} {
  const existing = new Set<string>();
  let counter = 0;
  for (const text of texts) {
    for (const tag of scanOpenTags(text)) {
      for (const value of tag.blockIds) {
        existing.add(value);
        const match = SEQUENTIAL_BLOCK_ID.exec(value);
        if (match !== null) {
          const n = Number(match[1]);
          if (Number.isSafeInteger(n) && n > counter) counter = n;
        }
      }
    }
  }
  return { existing, counter };
}

function assertUniqueAssignments(state: AssignmentState): void {
  const seen = new Set<string>();
  for (const value of state.assigned) {
    if (state.existing.has(value) || seen.has(value)) throw new BlockIdAssignmentError();
    seen.add(value);
  }
}

/** Assign ids (and core void normalisation) inside one fresh text run. */
function assignInText(text: string, state: AssignmentState): string {
  const tags = scanOpenTags(text);
  let out = "";
  let cursor = 0;
  for (const tag of tags) {
    out += text.slice(cursor, tag.start);
    const isBlockTag = BLOCK_ID_TAG_NAMES.has(tag.name);
    const isVoid = VOID_TAG_NAMES.has(tag.name);
    if (isBlockTag && tag.blockIds.length === 0) {
      state.counter += 1;
      const value = `${tag.name}${state.counter}`;
      state.assigned.push(value);
      out += `${text.slice(tag.start, tag.stemEnd)} data-block-id="${value}"${
        tag.selfClosing || isVoid ? "/>" : ">"
      }`;
    } else if (tag.selfClosing || isVoid) {
      out += `${text.slice(tag.start, tag.stemEnd)}/>`;
    } else {
      out += text.slice(tag.start, tag.end);
    }
    cursor = tag.end;
  }
  out += text.slice(cursor);
  return out;
}

/**
 * Return `html` carrying core-scheme block ids per the rule in the module
 * header. Throws {@link BlockIdAssignmentError} when the uniqueness
 * assertion fails; callers must not write the row in that case.
 */
export function withBlockIds(html: string): string {
  const { existing, counter } = collectExisting([html]);
  const state: AssignmentState = { counter, existing, assigned: [] };
  const out = assignInText(html, state);
  assertUniqueAssignments(state);
  return out;
}

/**
 * One run of HTML in a composed document. `fresh` runs were just rendered by
 * the bridge and receive block ids; `!fresh` runs are preserved bytes decoded
 * from the stored row (aligned unchanged blocks, opaque payloads, the
 * original container open tag) and pass through verbatim.
 */
export interface BlockIdSegment {
  readonly text: string;
  readonly fresh: boolean;
}

/**
 * Join segments into a document whose fresh runs carry core-scheme block
 * ids. Existing ids anywhere in the composed document are collected first
 * (preserved runs keep theirs verbatim) and numbering continues from the
 * maximum sequential index, exactly as {@link withBlockIds}; the uniqueness
 * assertion covers the whole composition. Throws
 * {@link BlockIdAssignmentError} on a collision.
 *
 * The composed document is a core `preProcess` no-op only under the
 * module-header precondition (production preserved runs come from a
 * `findByNoteId` snapshot and so already carry ids or the substring). With
 * hand-built id-less preserved segments and no tagged fresh run, the result
 * can contain no `data-block-id` substring at all.
 */
export function joinSegmentsWithBlockIds(segments: readonly BlockIdSegment[]): string {
  const { existing, counter } = collectExisting(segments.map((segment) => segment.text));
  const state: AssignmentState = { counter, existing, assigned: [] };
  const out = segments
    .map((segment) => (segment.fresh ? assignInText(segment.text, state) : segment.text))
    .join("");
  assertUniqueAssignments(state);
  return out;
}
