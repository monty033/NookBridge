/**
 * T01 — canonical native-preserving `NoteDocumentV1` AST and validation.
 *
 * Scope (per `.hermes/plans/2026-09-18-notes-features-complete-v3.md`
 * T00 + T01):
 *   - The versioned, internal document AST used by both the editor
 *     interchange grammar (T02) and the native decoder/serializer (T03).
 *   - Per-list intent (T00 D6): a single document may carry both
 *     `simple-checklist` and `task-list` blocks; legacy `listKind`
 *     remains the default at the boundary.
 *   - Block-capable list items with nested task children.
 *   - Closed inline-mark vocabulary (bold / italic / underline / strike /
 *     code / link).
 *   - Opaque-reference sentinel TYPES (T00 D7) — short, versioned,
 *     revision-bound; NO opaque payload bytes are admitted on the editor
 *     document (T02/T03 own payload handling).
 *   - Strict depth / item-count / byte budgets.
 *   - Hostile-object rejection.
 *   - Deterministic structural validation.
 *   - Closed categorical error vocabulary (no input bytes are echoed).
 *
 * Deliberately NOT in this file:
 *   - Markdown / native serialization (T02 / T03 own those slices).
 *   - Any Notesnook handle, token, or revision derivation — the AST is
 *     pure data.
 *   - The interactive editor surface (T08).
 *
 * Why this file is its own module:
 *   - T01 only needs the AST type system + the strict structural
 *     validator.  Keeping it isolated from the parser/serializer means
 *     every T02/T03 PR lands against a frozen validator contract, and
 *     the failing tests in `tests/stage-9-note-document-ast.test.ts`
 *     document exactly which behaviours must continue to hold across
 *     later integration work.
 */

import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { types as utilTypes } from "node:util";

import {
  DEFAULT_NOTESNOOK_LIST_KIND,
  NOTESNOOK_LIST_KINDS,
  normaliseNotesnookListKind,
  type NotesnookListKind,
} from "./notesnook-write-list-intent.js";
import {
  DOCUMENT_BLOCK_BYTES,
  DOCUMENT_INLINE_BYTES,
  DOCUMENT_TASK_TITLE_BYTES,
  DOCUMENT_OPAQUE_SENTINEL_BYTES,
  DOCUMENT_OPAQUE_TEXT_BYTES,
  DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES,
  DOCUMENT_REFERENCE_LABEL_BYTES,
  DOCUMENT_REFERENCE_URL_BYTES,
} from "./size-limits.js";

// ---------------------------------------------------------------------------
// Version + closed error vocabulary.
// ---------------------------------------------------------------------------

/** Frozen document-format version.  T01 owns `1` only. */
export const NOTE_DOCUMENT_VERSION = 1 as const;

/**
 * Closed categorical failure codes for the T01 validator.
 *
 * Every validator path throws a `NoteDocumentError` whose `code` is one
 * of these literals.  The vocabulary is published here so downstream
 * callers (the T02 parser, the T03 serializer, the T04 transport, and
 * the acceptance tests) map onto a single source of truth.
 */
export type NoteDocumentErrorCode =
  | "invalid_shape"
  | "oversize_document"
  | "oversize_block"
  | "oversize_inline"
  | "oversize_sentinel"
  | "depth_exceeded"
  | "unsupported_node"
  | "unsupported_list_kind"
  | "unsupported_mark"
  | "unsupported_callout_variant"
  | "opaque_payload_forbidden"
  | "malformed_link"
  | "table_column_mismatch"
  | "invalid_reference_url";

/**
 * Categorical, chain-free T01 validator error.
 *
 * Recognised by object identity only (see {@link isNoteDocumentError}),
 * matching the Stage 4 write-contract convention.  `cause` and
 * `__context__` are cleared so a caller-supplied options bag cannot
 * smuggle upstream payloads (paths, tokens, note bodies) across the
 * boundary.
 *
 * Messages are derived only from the categorical code; no caller
 * argument is interpolated, so an attacker cannot smuggle a canary
 * through a rejected field value.
 *
 * IMPORTANT: this is a custom `Error` subclass.  Per the
 * `references/custom-error-subclass-pitfalls.md` note in the
 * `typescript-vitest-tdd` skill, we must NOT call `Object.freeze` on the
 * instance — V8 installs internal properties (`stackStr` and friends)
 * on first capture of the stack trace and freezing the instance throws.
 * We pin `Object.setPrototypeOf(this, NoteDocumentError.prototype)` and
 * rely on the `code` field being declared `readonly` + `writable: false`
 * for immutability of the discriminator.
 */
export class NoteDocumentError extends Error {
  public readonly code!: NoteDocumentErrorCode;
  public readonly serializationStage?: NoteDocumentSerializationStage;

  constructor(code: NoteDocumentErrorCode, serializationStage?: NoteDocumentSerializationStage) {
    super(NOTE_DOCUMENT_ERROR_MESSAGES[code]);
    Object.setPrototypeOf(this, NoteDocumentError.prototype);
    Object.defineProperty(this, "code", {
      configurable: false,
      enumerable: true,
      writable: false,
      value: code,
    });
    if (serializationStage !== undefined) {
      Object.defineProperty(this, "serializationStage", {
        configurable: false,
        enumerable: true,
        writable: false,
        value: serializationStage,
      });
    }
    // Strip caller-controlled data: a `cause` is never read by callers,
    // and clearing it stops prototypes / option bags from smuggling
    // secrets through the rejection path.
    Object.defineProperty(this, "cause", { configurable: true, value: undefined });
    Object.defineProperty(this, "__context__", { configurable: true, value: undefined });
    Object.defineProperty(this, "name", {
      configurable: true,
      value: "NoteDocumentError",
    });
  }
}

/**
 * Fixed, categorical message table for {@link NoteDocumentError}.  Every
 * message is a literal; no caller argument is interpolated.
 */
const NOTE_DOCUMENT_ERROR_MESSAGES: { readonly [K in NoteDocumentErrorCode]: string } =
  Object.freeze({
    invalid_shape: "NoteDocumentV1: invalid shape",
    oversize_document: "NoteDocumentV1: document exceeds block cap",
    oversize_block: "NoteDocumentV1: block exceeds byte cap",
    oversize_inline: "NoteDocumentV1: inline exceeds byte cap",
    oversize_sentinel: "NoteDocumentV1: opaque sentinel exceeds byte cap",
    depth_exceeded: "NoteDocumentV1: structural depth cap exceeded",
    unsupported_node: "NoteDocumentV1: unsupported node discriminator",
    unsupported_list_kind: "NoteDocumentV1: list kind outside the closed set",
    unsupported_mark: "NoteDocumentV1: inline mark outside the closed set",
    unsupported_callout_variant: "NoteDocumentV1: callout variant outside the closed set",
    opaque_payload_forbidden: "NoteDocumentV1: opaque payload forbidden on the editor document",
    malformed_link: "NoteDocumentV1: malformed link mark",
    table_column_mismatch: "NoteDocumentV1: table row column count mismatch",
    invalid_reference_url: "NoteDocumentV1: reference URL rejected by URL policy",
  });

/**
 * Every error code the validator can produce, in one list.
 *
 * The census prints a code by name, so the list it accepts has to be the
 * validator's own: a code that could be raised but not named would be counted
 * as unclassified, which is the blindness this list exists to remove.
 */
export const NOTE_DOCUMENT_ERROR_CODES = Object.freeze([
  "invalid_shape",
  "oversize_document",
  "oversize_block",
  "oversize_inline",
  "oversize_sentinel",
  "depth_exceeded",
  "unsupported_node",
  "unsupported_list_kind",
  "unsupported_mark",
  "unsupported_callout_variant",
  "opaque_payload_forbidden",
  "malformed_link",
  "table_column_mismatch",
  "invalid_reference_url",
] as const satisfies readonly NoteDocumentErrorCode[]);

/**
 * Compile-time exhaustiveness: a code added to {@link NoteDocumentErrorCode}
 * without being listed above fails the build, rather than becoming a code the
 * operator census could not name.
 */
type _NoteDocumentErrorCodesAreExhaustive =
  Exclude<NoteDocumentErrorCode, (typeof NOTE_DOCUMENT_ERROR_CODES)[number]> extends never
    ? true
    : never;
const _noteDocumentErrorCodesAreExhaustive: _NoteDocumentErrorCodesAreExhaustive = true;
void _noteDocumentErrorCodesAreExhaustive;

/**
 * The vocabulary a serializer refusal may be named by: the validator's own
 * error codes plus `unclassified` for a throw it did not name.
 *
 * It lives beside the codes so the daemon and the operator client cannot drift
 * apart: a code the daemon could raise but the client could not print would be
 * counted as unclassified, which is the blindness this vocabulary removes.
 */
export const SERIALIZATION_REFUSAL_CODES = Object.freeze([
  ...NOTE_DOCUMENT_ERROR_CODES,
  "unclassified",
] as const);

/** Closed, content-free stage vocabulary for strict Markdown serialization. */
export const NOTE_DOCUMENT_SERIALIZATION_STAGES = Object.freeze([
  "validation",
  "reference_check",
  "markdown_emission",
  "round_trip",
  "unclassified",
] as const);
export type NoteDocumentSerializationStage = (typeof NOTE_DOCUMENT_SERIALIZATION_STAGES)[number];

/** Identity predicate for {@link NoteDocumentError}. */
export function isNoteDocumentError(value: unknown): value is NoteDocumentError {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === NoteDocumentError.prototype
  );
}

function fail(code: NoteDocumentErrorCode): never {
  throw new NoteDocumentError(code);
}

// ---------------------------------------------------------------------------
// Per-list intent vocabulary (T00 D6 — re-uses the Stage 4 closed set).
// ---------------------------------------------------------------------------

/** Per-list intent.  Re-exports the Stage 4 closed vocabulary verbatim. */
export type NoteListKind = NotesnookListKind;

/** Closed per-list intent set, frozen in display order. */
export const NOTE_DOCUMENT_LIST_KINDS: ReadonlyArray<NoteListKind> = Object.freeze([
  ...NOTESNOOK_LIST_KINDS,
]);

/** Default per-list intent for legacy callers and omitted `kind` fields. */
export const DEFAULT_NOTE_DOCUMENT_LIST_KIND: NoteListKind = DEFAULT_NOTESNOOK_LIST_KIND;

/**
 * Normalise a per-list intent selector.  `undefined` resolves to the
 * legacy default; any non-`undefined` value outside the closed set is
 * a categorical refusal surfaced as a {@link NoteDocumentError} so the
 * T01 error vocabulary is uniform across the validator entry points.
 */
export function normaliseNoteDocumentListKind(value: unknown): NoteListKind {
  try {
    return normaliseNotesnookListKind(value);
  } catch {
    fail("unsupported_list_kind");
  }
}

// ---------------------------------------------------------------------------
// Bounded resource limits (frozen, published).
// ---------------------------------------------------------------------------

/**
 * Published T01 resource caps.  Every limit is named, integer-valued,
 * and frozen — downstream code may treat the constant as a contract.
 *
 * - `maxDocumentBytes` — UTF-8 byte cap for the full serialized
 *   document (conservative; tighter than the editor Markdown budget to
 *   keep the structural validator responsive on hostile input);
 * - `maxBlocks` — top-level block cap;
 * - `maxDepth` — structural nesting depth cap (lists inside lists,
 *   blockquote inside list, etc.);
 * - `maxBlockBytes` — UTF-8 byte cap for any single block's serialized
 *   representation;
 * - `maxInlinesPerBlock` — inline count cap per block;
 * - `maxInlineBytes` — UTF-8 byte cap for a single inline text;
 * - `maxListItemsPerList` — items-per-list cap;
 * - `maxTaskChildren` — task-item children cap (recursion guard);
 * - `maxOpaqueSentinelBytes` — UTF-8 byte cap for an opaque sentinel
 *   token (T00 D7: short, versioned, no body/title/id/token bytes);
 * - `maxOpaquePayloadBytes` — strictly zero on the editor document
 *   (T02/T03 own payload handling).
 */
/**
 * Structural count caps: array-allocation guards, shared with the read path.
 *
 * These are counts, not byte budgets, and they are sized from the transport
 * bound: the smallest tokenisable unit is eight bytes (`<p>x</p>` for a block,
 * `<b>x</b>` for an inline), so a body at the 256 MiB bound holds at most
 * 33,554,432 of them. A count below that would refuse a note on structure
 * alone. A pathologically tiny-block document can still reach one first; that
 * is a structural guard on an in-memory AST, not a limit on how large a note
 * may be.
 */
export const MAX_NOTE_DOCUMENT_BLOCKS = 33_554_432;
export const MAX_NOTE_DOCUMENT_BLOCK_BYTES = DOCUMENT_BLOCK_BYTES;
export const MAX_NOTE_DOCUMENT_INLINE_BYTES = DOCUMENT_INLINE_BYTES;
export const MAX_NOTE_DOCUMENT_INLINES_PER_BLOCK = 33_554_432;
export const MAX_NOTE_DOCUMENT_LIST_ITEMS_PER_LIST = 33_554_432;
export const MAX_NOTE_DOCUMENT_TASK_CHILDREN = 33_554_432;
/**
 * Nesting depth cap.
 *
 * A stack-safety bound, not a note-size rule: the validator and the parser
 * recurse once per level, and a note nested past it still reads through the
 * iterative streaming fallback in `note-html-streaming-markdown.ts`, which has
 * no depth cap of its own. 512 is far beyond any nesting a real note carries
 * while staying well inside Node's default stack.
 */
export const MAX_NOTE_DOCUMENT_DEPTH = 512;
/**
 * Largest node count one snapshot walk of a document may inspect.
 *
 * Derived from the document model's block cap with an allowance of sixteen
 * nodes per block (the block, its arrays, its inline runs and their marks).
 * Deliberately not derived from the byte transport: the walk counts object
 * nodes but sums only string bytes, so a graph of many small objects holding
 * empty strings is tiny in bytes and large in count - which is exactly the
 * hostile shape this guard exists for.
 */
export const MAX_NOTE_DOCUMENT_WALK_NODES = MAX_NOTE_DOCUMENT_BLOCKS * 16;
export const MAX_NOTE_DOCUMENT_OPAQUE_SENTINEL_BYTES = DOCUMENT_OPAQUE_SENTINEL_BYTES;
/** Derived readable Markdown is capped per preserved block; see the registry. */
export const MAX_NOTE_DOCUMENT_OPAQUE_TEXT_BYTES = DOCUMENT_OPAQUE_TEXT_BYTES;

/**
 * Total derived readable Markdown a single decoded document may carry.
 *
 * The Markdown escapes into the response frame, so an unbounded total would
 * push a note with several large preserved regions from
 * a strict projection into `oversize` — which is a note nobody can read or edit
 * — when the whole point of preserving is that the note stays usable. Past this
 * budget the remaining regions keep their reference and simply carry no text.
 *
 * Decoder-only: the validator does not enforce it, because a document read from
 * a client legitimately carries text the decoder minted under this budget, and
 * refusing it there would turn an upgrade into a refusal. The per-block cap
 * above is the one the schema checks.
 */
export const MAX_NOTE_DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES = DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES;
export const MAX_NOTE_DOCUMENT_OPAQUE_PAYLOAD_BYTES = 0;
export const MAX_NOTE_DOCUMENT_TEXT_BYTES = MAX_NOTE_DOCUMENT_INLINE_BYTES;

/**
 * Byte caps for the structured reference nodes (`image`, `attachment`,
 * `embed`).  These are deliberately small compared to
 * `MAX_NOTE_DOCUMENT_INLINE_BYTES`: a reference URL/label is metadata,
 * never a body, so a generous cap only invites abuse (URL-smuggled
 * payloads, oversized data: URLs disguised as long strings, etc.).
 */
export const MAX_NOTE_DOCUMENT_REFERENCE_URL_BYTES = DOCUMENT_REFERENCE_URL_BYTES;
export const MAX_NOTE_DOCUMENT_REFERENCE_LABEL_BYTES = DOCUMENT_REFERENCE_LABEL_BYTES;

// ---------------------------------------------------------------------------
// AST type definitions.
// ---------------------------------------------------------------------------

/**
 * Closed inline-mark vocabulary.  Only these literal strings appear on
 * the `marks` array; anything else is a categorical refusal.
 */
export const NOTE_DOCUMENT_INLINE_MARKS: ReadonlyArray<string> = Object.freeze([
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
]);

/** A link inline mark. */
export interface NoteLinkMark {
  readonly type: "link";
  readonly href: string;
}

/** Union of inline-mark shapes. */
export type NoteInlineMark = NoteLinkMark | (typeof NOTE_DOCUMENT_INLINE_MARKS)[number];

/** A single inline text run with optional marks. */
export interface NoteInline {
  readonly text: string;
  readonly marks?: readonly NoteInlineMark[];
}

/** A block-capable list item used by `bullet-list` and `ordered-list`. */
export interface NoteListItem {
  readonly inlines: readonly NoteInline[];
  readonly blocks?: readonly NoteBlock[];
}

/** A recursively-nested task item used by `task-list`. */
export interface NoteTaskItem {
  readonly checked: boolean;
  readonly inlines: readonly NoteInline[];
  readonly children: readonly NoteTaskItem[];
}

/** Paragraph block. */
export interface NoteParagraphBlock {
  readonly type: "paragraph";
  readonly inlines: readonly NoteInline[];
}

/** Heading block, levels 1..3 only. */
export interface NoteHeadingBlock {
  readonly type: "heading";
  readonly level: 1 | 2 | 3;
  readonly inlines: readonly NoteInline[];
}

/** Bullet list block. */
export interface NoteBulletListBlock {
  readonly type: "bullet-list";
  readonly items: readonly NoteListItem[];
}

/** Ordered list block. */
export interface NoteOrderedListBlock {
  readonly type: "ordered-list";
  readonly items: readonly NoteListItem[];
}

/**
 * Task-list block.  The optional `kind` field carries the per-list
 * intent (T00 D6); omitting it falls back to the legacy default
 * `simple-checklist` so callers that pre-date the per-list selector
 * see the same stored representation as before.
 */
export interface NoteTaskListBlock {
  readonly type: "task-list";
  readonly kind?: NoteListKind;
  /** Optional native title for a top-level rich task list. */
  readonly title?: string;
  readonly items: readonly NoteTaskItem[];
}

/** Blockquote block (recursive). */
export interface NoteBlockquoteBlock {
  readonly type: "blockquote";
  readonly blocks: readonly NoteBlock[];
}

/** Code block (optional language tag). */
export interface NoteCodeBlock {
  readonly type: "code-block";
  readonly language?: string;
  readonly text: string;
}

/** Table block (closed column / row shape). */
export interface NoteTableBlock {
  readonly type: "table";
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

/** Callout block (closed variant set). */
export interface NoteCalloutBlock {
  readonly type: "callout";
  readonly variant: "info" | "warning" | "success" | "danger";
  readonly blocks: readonly NoteBlock[];
}

/** Horizontal rule block.  No attributes — a plain structural divider. */
export interface NoteHorizontalRuleBlock {
  readonly type: "horizontal-rule";
}

/**
 * Structured image reference.  This is NOT a native render and NOT an
 * asset upload: it is a closed-shape pointer at a remote `https`/`http`
 * URL, exactly the "structured preservation" tier from plan §2.  `alt`
 * is optional bounded alt text; there is no `data`, `path`, or `bytes`
 * field, so the AST can never smuggle a local file or inline payload.
 */
export interface NoteImageBlock {
  readonly type: "image";
  readonly url: string;
  readonly alt?: string;
}

/**
 * Structured attachment reference.  Same safety envelope as
 * {@link NoteImageBlock}: a bounded remote URL plus optional bounded
 * `name` / `mime` labels.  Binary asset transport (plan Task 3.3) is
 * explicitly out of scope here — this node only carries a reference.
 */
export interface NoteAttachmentBlock {
  readonly type: "attachment";
  readonly url: string;
  readonly name?: string;
  readonly mime?: string;
}

/**
 * Structured embed reference. Bounded remote URL only, with no
 * provider claim until a runtime-backed provider policy is proven.
 * No arbitrary iframe/HTML is ever admitted.
 */
export interface NoteEmbedBlock {
  readonly type: "embed";
  readonly url: string;
}

/**
 * Closed set of opaque-reference sentinel sources.  The source tag is
 * the daemon's surface that produced the sentinel (e.g. native-html
 * fallback vs the tiptap JSON writer); T01 publishes the vocabulary
 * but T02/T03 own the runtime minting path.
 */
export type NoteOpaqueSentinelSource = "native-html" | "native-tiptap";

/**
 * Opaque-reference sentinel (T00 D7).  The token is short, versioned,
 * and opaque to body / title / id / token bytes.  The T01 validator
 * admits ONLY this shape on the editor document — opaque payloads are
 * forbidden (see {@link validateOpaqueBlock}).
 */
export interface NoteOpaqueSentinel {
  readonly version: 1;
  readonly token: string;
  readonly source: NoteOpaqueSentinelSource;
}

/**
 * Opaque block.  Carries the daemon-minted sentinel reference (T00 D7);
 * the editor document must NOT carry an opaque payload inline (T02/T03
 * own payload handling through the directive channel).
 */
export interface NoteOpaqueBlock {
  readonly type: "opaque";
  readonly nodeType: string;
  /** Derived read-only Markdown; never the preserved source bytes. */
  readonly text?: string;
  readonly sentinel: NoteOpaqueSentinel;
}

/** Closed union of every T01 block variant. */
export type NoteBlock =
  | NoteParagraphBlock
  | NoteHeadingBlock
  | NoteBulletListBlock
  | NoteOrderedListBlock
  | NoteTaskListBlock
  | NoteBlockquoteBlock
  | NoteCodeBlock
  | NoteTableBlock
  | NoteCalloutBlock
  | NoteHorizontalRuleBlock
  | NoteImageBlock
  | NoteAttachmentBlock
  | NoteEmbedBlock
  | NoteOpaqueBlock;

/** The versioned document. */
export interface NoteDocumentV1 {
  readonly version: typeof NOTE_DOCUMENT_VERSION;
  readonly blocks: readonly NoteBlock[];
}

// ---------------------------------------------------------------------------
// Validation entry points.
// ---------------------------------------------------------------------------

/**
 * Validate a `NoteDocumentV1`.  Throws a categorical
 * {@link NoteDocumentError} on the first refusal path; otherwise
 * returns the input untouched.  Pure / deterministic: identical input
 * yields identical behaviour.
 *
 * Refusal paths:
 *   - top-level shape is not a frozen-shaped object with `version: 1`
 *     and a `blocks` array;
 *   - any block exceeds the depth / item-count / byte cap;
 *   - any inline carries a mark outside the closed set;
 *   - any `opaque` block smuggles an inline payload;
 *   - any `callout` carries a variant outside the closed set;
 *   - any `task-list` carries a `kind` outside the closed set;
 *   - any table row's column count differs from `columns.length`;
 *   - any link mark carries a non-string `href`.
 *
 * The validator never echoes the offending value in the message.
 */
export function validateNoteDocument(value: unknown): asserts value is NoteDocumentV1 {
  // Byte lengths are cached per object for the duration of one validation, so a
  // node inside a nested block is measured once rather than once per ancestor.
  // A fresh map per call means a caller that mutates an object and validates it
  // again still gets the true length, never a stale one.
  canonicalByteLengths = new WeakMap<object, number>();
  if (!isPlainRecord(value)) fail("invalid_shape");
  rejectProtoPollutionKeys(value);
  if (value.version !== NOTE_DOCUMENT_VERSION) fail("invalid_shape");
  if (!Array.isArray(value.blocks)) fail("invalid_shape");
  if (value.blocks.length > MAX_NOTE_DOCUMENT_BLOCKS) fail("oversize_document");

  validateBlockArray(value.blocks, 1);

  // Block byte cap is enforced inside `validateBlockArray` via
  // `serialisedBlockBytes`; we re-check the document as a whole to
  // catch a hostile single-block payload that is itself small but
  // whose header overhead crosses the cap.
  const totalBytes = serialisedDocumentBytes(value.blocks);
  if (totalBytes > MAX_NOTE_DOCUMENT_BLOCKS * MAX_NOTE_DOCUMENT_BLOCK_BYTES) {
    fail("oversize_document");
  }
}

// ---------------------------------------------------------------------------
// Internal validators (block, inline, list, table, callout, opaque).
// ---------------------------------------------------------------------------

const CALLOUT_VARIANTS: ReadonlySet<string> = new Set(["info", "warning", "success", "danger"]);

const INLINE_MARK_STRINGS: ReadonlySet<string> = new Set(NOTE_DOCUMENT_INLINE_MARKS);

// ---------------------------------------------------------------------------
// Reference-node closed key sets (horizontal-rule / image / attachment /
// embed).  Each set is the EXACT admitted attribute vocabulary for its
// node; any other own key is a categorical refusal.
// ---------------------------------------------------------------------------

const HORIZONTAL_RULE_KEYS: ReadonlySet<string> = new Set(["type"]);
const IMAGE_KEYS: ReadonlySet<string> = new Set(["type", "url", "alt"]);
const ATTACHMENT_KEYS: ReadonlySet<string> = new Set(["type", "url", "name", "mime"]);
const EMBED_KEYS: ReadonlySet<string> = new Set(["type", "url"]);

/**
 * Only `https:`/`http:` are admitted.  This categorically rejects
 * `file:` (local filesystem paths), `javascript:` and `data:` (inline
 * executable/payload smuggling), `mailto:`, and any other scheme —
 * per plan §4 ("No remote URL fetching ... URLs are validated and
 * stored as references only") and §3.2 ("reject credentials, control
 * bytes, javascript/data URLs").  The URL is never dereferenced here;
 * `new URL()` only parses the string, it never performs I/O.
 */
const ALLOWED_REFERENCE_URL_SCHEMES: ReadonlySet<string> = new Set(["https:", "http:"]);

/** Reject any own key not in `allowed` — closed attribute-set enforcement. */
function rejectUnknownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) fail("invalid_shape");
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) fail("invalid_shape");
  }
  for (const key of allowed) {
    if (Object.hasOwn(value, key)) continue;
    if (key === "type" || key === "url") fail("invalid_shape");
  }
}

/**
 * Validate a structured reference URL (`image`/`attachment`/`embed`).
 * Refuses non-string, empty, oversized, control-byte-bearing,
 * unparsable, non-http(s)-scheme, or credential-bearing URLs.  Never
 * performs network I/O — `new URL()` is a pure parser.
 */
function validateReferenceUrl(value: unknown): void {
  if (typeof value !== "string") fail("invalid_reference_url");
  if (value.length === 0) fail("invalid_reference_url");
  if (Buffer.byteLength(value, "utf8") > MAX_NOTE_DOCUMENT_REFERENCE_URL_BYTES) {
    fail("invalid_reference_url");
  }
  // Reject C0 control bytes and DEL: these can be used to smuggle
  // scheme confusion or bypass naive string-based scheme checks in
  // downstream renderers.
  // eslint-disable-next-line no-control-regex -- deliberate control-byte scan
  if (/[\u0000-\u001f\u007f]/.test(value)) fail("invalid_reference_url");

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    fail("invalid_reference_url");
  }
  if (!ALLOWED_REFERENCE_URL_SCHEMES.has(parsed.protocol)) fail("invalid_reference_url");
  if (parsed.username.length > 0 || parsed.password.length > 0) fail("invalid_reference_url");
  if (parsed.hostname.length === 0) fail("invalid_reference_url");
}

/** Validate an optional string against a UTF-8 byte cap. */
function validateOptionalBoundedString(
  value: unknown,
  maxBytes = MAX_NOTE_DOCUMENT_REFERENCE_LABEL_BYTES,
): void {
  if (value === undefined) return;
  if (typeof value !== "string") fail("invalid_shape");
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    fail("oversize_inline");
  }
}

function validateBlockArray(blocks: readonly unknown[], depth: number): void {
  if (depth > MAX_NOTE_DOCUMENT_DEPTH) fail("depth_exceeded");
  for (const block of blocks) {
    validateBlock(block, depth);
  }
}

function validateBlock(value: unknown, depth: number): void {
  if (!isPlainRecord(value)) fail("invalid_shape");
  const typeDescriptor = Object.getOwnPropertyDescriptor(value, "type");
  if (!typeDescriptor || typeof typeDescriptor.value !== "string") fail("invalid_shape");
  const type = typeDescriptor.value as string;

  // Read the discriminator from an own data descriptor before touching
  // any caller-controlled property. New reference blocks additionally
  // validate every attribute descriptor before reading its value.
  switch (type) {
    case "paragraph":
      validateParagraph(value);
      return;
    case "heading":
      validateHeading(value);
      return;
    case "bullet-list":
      validateBulletList(value, depth);
      return;
    case "ordered-list":
      validateOrderedList(value, depth);
      return;
    case "task-list":
      validateTaskList(value, depth);
      return;
    case "blockquote":
      validateBlockquote(value, depth);
      return;
    case "code-block":
      validateCodeBlock(value);
      return;
    case "table":
      validateTable(value);
      return;
    case "callout":
      validateCallout(value, depth);
      return;
    case "horizontal-rule":
      validateHorizontalRule(value);
      return;
    case "image":
      validateImage(value);
      return;
    case "attachment":
      validateAttachment(value);
      return;
    case "embed":
      validateEmbed(value);
      return;
    case "opaque":
      validateOpaqueBlock(value);
      return;
    default:
      fail("unsupported_node");
  }
}

function validateParagraph(value: Record<string, unknown>): void {
  validateInlines(value.inlines);
  serialiseAndCapBlockBytes(value, "paragraph");
}

function validateHeading(value: Record<string, unknown>): void {
  const level = value.level;
  if (level !== 1 && level !== 2 && level !== 3) fail("invalid_shape");
  validateInlines(value.inlines);
  serialiseAndCapBlockBytes(value, "heading");
}

function validateBulletList(value: Record<string, unknown>, depth: number): void {
  validateListItems(value.items, "bullet-list", depth);
  serialiseAndCapBlockBytes(value, "bullet-list");
}

function validateOrderedList(value: Record<string, unknown>, depth: number): void {
  validateListItems(value.items, "ordered-list", depth);
  serialiseAndCapBlockBytes(value, "ordered-list");
}

function validateListItems(
  items: unknown,
  containerType: "bullet-list" | "ordered-list",
  depth: number,
): void {
  if (!Array.isArray(items)) fail("invalid_shape");
  if (items.length > MAX_NOTE_DOCUMENT_LIST_ITEMS_PER_LIST) fail("oversize_document");
  for (const item of items) {
    validateListItem(item, depth, containerType);
  }
}

function validateListItem(
  value: unknown,
  depth: number,
  containerType: "bullet-list" | "ordered-list",
): void {
  if (!isPlainRecord(value)) fail("invalid_shape");
  validateInlines(value.inlines);
  // Block-capable list items (T01 brief): optional `blocks` array
  // that may carry continuation paragraphs, sub-lists, callouts, etc.
  if (value.blocks !== undefined) {
    if (!Array.isArray(value.blocks)) fail("invalid_shape");
    validateBlockArray(value.blocks, depth + 1);
  }
  // The serialised item bytes include its inlines + nested blocks;
  // we check the parent list's overall block byte cap in
  // `serialiseAndCapBlockBytes`, so a per-item cap is unnecessary.
  // Intentionally no-op to avoid duplicate byte accounting.
  void containerType;
}

function validateTaskList(value: Record<string, unknown>, depth: number): void {
  if (value.title !== undefined) {
    if (value.kind !== "task-list") fail("invalid_shape");
    if (typeof value.title !== "string") fail("invalid_shape");
    if (value.title.length > 0 && depth !== 1) fail("invalid_shape");
    if (Buffer.byteLength(value.title, "utf8") > DOCUMENT_TASK_TITLE_BYTES) fail("oversize_inline");
    if (
      [...value.title].some((character) => {
        const code = character.codePointAt(0)!;
        return code <= 31 || (code >= 127 && code <= 159);
      }) ||
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value.title)
    )
      fail("invalid_shape");
  }
  if (value.kind !== undefined) {
    try {
      normaliseNoteDocumentListKind(value.kind);
    } catch {
      fail("unsupported_list_kind");
    }
  }
  if (!Array.isArray(value.items)) fail("invalid_shape");
  if (value.items.length > MAX_NOTE_DOCUMENT_LIST_ITEMS_PER_LIST) fail("oversize_document");
  for (const item of value.items) {
    validateTaskItem(item, depth);
  }
  serialiseAndCapBlockBytes(value, "task-list");
}

function validateTaskItem(value: unknown, depth: number): void {
  if (!isPlainRecord(value)) fail("invalid_shape");
  if (typeof value.checked !== "boolean") fail("invalid_shape");
  validateInlines(value.inlines);
  if (!Array.isArray(value.children)) fail("invalid_shape");
  if (value.children.length > MAX_NOTE_DOCUMENT_TASK_CHILDREN) fail("oversize_document");
  if (depth + 1 > MAX_NOTE_DOCUMENT_DEPTH) fail("depth_exceeded");
  for (const child of value.children) {
    validateTaskItem(child, depth + 1);
  }
}

function validateBlockquote(value: Record<string, unknown>, depth: number): void {
  if (!Array.isArray(value.blocks)) fail("invalid_shape");
  validateBlockArray(value.blocks, depth + 1);
  serialiseAndCapBlockBytes(value, "blockquote");
}

function validateCodeBlock(value: Record<string, unknown>): void {
  if (typeof value.text !== "string") fail("invalid_shape");
  if (value.text.length > MAX_NOTE_DOCUMENT_TEXT_BYTES) fail("oversize_inline");
  if (value.language !== undefined && typeof value.language !== "string") {
    fail("invalid_shape");
  }
  serialiseAndCapBlockBytes(value, "code-block");
}

function validateTable(value: Record<string, unknown>): void {
  if (!Array.isArray(value.columns)) fail("invalid_shape");
  if (!Array.isArray(value.rows)) fail("invalid_shape");
  for (const column of value.columns) {
    if (typeof column !== "string") fail("invalid_shape");
  }
  const columnCount = value.columns.length;
  for (const row of value.rows) {
    if (!Array.isArray(row)) fail("invalid_shape");
    if (row.length !== columnCount) fail("table_column_mismatch");
    for (const cell of row) {
      if (typeof cell !== "string") fail("invalid_shape");
    }
  }
  serialiseAndCapBlockBytes(value, "table");
}

function validateCallout(value: Record<string, unknown>, depth: number): void {
  if (typeof value.variant !== "string") fail("invalid_shape");
  if (!CALLOUT_VARIANTS.has(value.variant)) fail("unsupported_callout_variant");
  if (!Array.isArray(value.blocks)) fail("invalid_shape");
  validateBlockArray(value.blocks, depth + 1);
  serialiseAndCapBlockBytes(value, "callout");
}

function validateHorizontalRule(value: Record<string, unknown>): void {
  // No payload fields at all — reject anything beyond `type` so a
  // caller cannot smuggle unrelated data through an otherwise-inert
  // divider node.
  rejectUnknownKeys(value, HORIZONTAL_RULE_KEYS);
  serialiseAndCapBlockBytes(value, "horizontal-rule");
}

function validateImage(value: Record<string, unknown>): void {
  rejectUnknownKeys(value, IMAGE_KEYS);
  validateReferenceUrl(value.url);
  validateOptionalBoundedString(value.alt);
  serialiseAndCapBlockBytes(value, "image");
}

function validateAttachment(value: Record<string, unknown>): void {
  rejectUnknownKeys(value, ATTACHMENT_KEYS);
  validateReferenceUrl(value.url);
  validateOptionalBoundedString(value.name);
  validateOptionalBoundedString(value.mime);
  serialiseAndCapBlockBytes(value, "attachment");
}

function validateEmbed(value: Record<string, unknown>): void {
  rejectUnknownKeys(value, EMBED_KEYS);
  validateReferenceUrl(value.url);
  serialiseAndCapBlockBytes(value, "embed");
}

function validateOpaqueBlock(value: Record<string, unknown>): void {
  if (typeof value.nodeType !== "string") fail("invalid_shape");
  if (value.nodeType.length === 0) fail("invalid_shape");
  if (value.nodeType.length > MAX_NOTE_DOCUMENT_OPAQUE_SENTINEL_BYTES) {
    fail("oversize_sentinel");
  }
  const sentinel = value.sentinel;
  if (!isPlainRecord(sentinel)) fail("invalid_shape");
  if (sentinel.version !== 1) fail("invalid_shape");
  if (typeof sentinel.token !== "string") fail("invalid_shape");
  if (sentinel.token.length === 0) fail("invalid_shape");
  if (sentinel.token.length > MAX_NOTE_DOCUMENT_OPAQUE_SENTINEL_BYTES) {
    fail("oversize_sentinel");
  }
  if (typeof sentinel.source !== "string") fail("invalid_shape");
  if (sentinel.source !== "native-html" && sentinel.source !== "native-tiptap") {
    fail("invalid_shape");
  }
  // T01 invariant (T00 D7): the editor document must NOT carry an
  // opaque payload field.  Any payload-bearing key is a categorical
  // refusal.
  if ("payload" in sentinel) fail("opaque_payload_forbidden");
  if ("data" in sentinel) fail("opaque_payload_forbidden");
  if ("html" in sentinel) fail("opaque_payload_forbidden");
  if ("attrs" in sentinel) fail("opaque_payload_forbidden");
  rejectUnknownKeys(value, new Set(["type", "nodeType", "sentinel", "text"]));
  rejectUnknownKeys(sentinel, new Set(["version", "source", "token"]));
  validateOptionalBoundedString(value.text, MAX_NOTE_DOCUMENT_OPAQUE_TEXT_BYTES);
  serialiseAndCapBlockBytes(value, "opaque");
}

// ---------------------------------------------------------------------------
// Inline validation (shared by paragraph / heading / list-item / task-item).
// ---------------------------------------------------------------------------

function validateInlines(value: unknown): readonly NoteInline[] {
  if (!Array.isArray(value)) fail("invalid_shape");
  if (value.length > MAX_NOTE_DOCUMENT_INLINES_PER_BLOCK) fail("oversize_inline");
  for (const inline of value) {
    validateInline(inline);
  }
  return value as readonly NoteInline[];
}

function validateInline(value: unknown): void {
  if (!isPlainRecord(value)) fail("invalid_shape");
  if (typeof value.text !== "string") fail("invalid_shape");
  if (Buffer.byteLength(value.text, "utf8") > MAX_NOTE_DOCUMENT_INLINE_BYTES) {
    fail("oversize_inline");
  }
  if (value.marks === undefined) return;
  if (!Array.isArray(value.marks)) fail("invalid_shape");
  for (const mark of value.marks) {
    validateInlineMark(mark);
  }
}

function validateInlineMark(mark: unknown): void {
  if (typeof mark === "string") {
    if (!INLINE_MARK_STRINGS.has(mark)) fail("unsupported_mark");
    return;
  }
  if (isPlainRecord(mark) && (mark as Record<string, unknown>).type === "link") {
    if (typeof mark.href !== "string") fail("malformed_link");
    if (mark.href.length === 0) fail("malformed_link");
    if (Buffer.byteLength(mark.href, "utf8") > MAX_NOTE_DOCUMENT_INLINE_BYTES) {
      fail("malformed_link");
    }
    return;
  }
  fail("unsupported_mark");
}

// ---------------------------------------------------------------------------
// Serialised byte accounting (for the per-block byte cap).
// ---------------------------------------------------------------------------

/**
 * Byte length of the canonical serialisation of a block.
 *
 * This is the exact length of the string `stableStringify` used to build and
 * then measure; the string itself is never needed.  Because a container's
 * length is its children's lengths plus fixed punctuation, the walk composes
 * bottom-up and is cached per object identity — see {@link canonicalByteLength}.
 */
function serialisedBlockBytes(value: unknown): number {
  return canonicalByteLength(value);
}

/**
 * The validator's own serialised byte measure for one block.
 *
 * The span fold carries a running total of this measure so it can apply the
 * document-wide `oversize_document` check without holding every block. It is
 * the same function {@link validateNoteDocument} uses, so the two cannot drift.
 */
export function noteDocumentBlockBytes(value: unknown): number {
  return serialisedBlockBytes(value);
}

/**
 * The validator's own whole-document serialised byte measure.
 *
 * This is exactly the total {@link validateNoteDocument} compares with its
 * document-wide cap. It is exported so the span fold's carried `blockBytes`
 * total can be checked against the validator itself rather than only against
 * the same accumulator that produced it.
 */
export function noteDocumentDocumentBytes(blocks: readonly unknown[]): number {
  return serialisedDocumentBytes(blocks);
}

function serialisedDocumentBytes(blocks: readonly unknown[]): number {
  let total = 0;
  for (const block of blocks) {
    total += serialisedBlockBytes(block);
  }
  return total;
}

function serialiseAndCapBlockBytes(value: Record<string, unknown>, blockType: string): void {
  if (serialisedBlockBytes(value) > MAX_NOTE_DOCUMENT_BLOCK_BYTES) {
    // The `blockType` parameter is purely diagnostic for future
    // logging; it is intentionally NOT interpolated into the error
    // message because it would echo attacker-controlled data.
    void blockType;
    fail("oversize_block");
  }
}

// ---------------------------------------------------------------------------
// Hostile-object rejection + deterministic serialisation.
// ---------------------------------------------------------------------------

/**
 * A "plain record" is an own-data object whose prototype is
 * `Object.prototype` or `null`.  This rejects prototype-polluted
 * inputs (`__proto__` payloads) and instances of host classes that
 * carry extra behaviour, so the validator cannot be tricked by a
 * hostile caller-supplied object.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || utilTypes.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Refuse own keys that an attacker can use to subvert prototype-based
 * property lookups downstream.  `JSON.parse` of `{"__proto__":{…}}`
 * creates an own property whose key is `__proto__`; even though the
 * parsed object's prototype is still `Object.prototype`, leaving the
 * own key in place lets a later merge or `Object.assign` mutate the
 * real prototype chain.  T01 refuses these keys categorically.
 */
function rejectProtoPollutionKeys(value: Record<string, unknown>): void {
  if (Object.prototype.hasOwnProperty.call(value, "__proto__")) fail("invalid_shape");
  if (Object.prototype.hasOwnProperty.call(value, "constructor")) fail("invalid_shape");
  if (Object.prototype.hasOwnProperty.call(value, "prototype")) fail("invalid_shape");
}

/**
 * Byte length of the canonical serialisation of `value`.
 *
 * This form exists for byte accounting only. It is not what the document hash is
 * computed from — the hash has its own serialiser in `note-document-native.ts`,
 * which treats non-finite numbers differently — and it is not what Markdown
 * normalises with. Its only contract is that it stays byte-identical to the
 * string this replaced:
 *
 * - object keys are sorted alphabetically, so equivalent ASTs produce
 *   identical bytes (T00 §13.18: "Deterministic output: equivalent
 *   ASTs produce byte-stable stored output.");
 * - an `undefined` object value is dropped entirely, while an `undefined`
 *   array entry, a function or a symbol renders as `null` — exactly as the
 *   previous string serialiser did;
 * - arrays preserve order (the validator enforces a closed shape, so order
 *   is part of the contract);
 * - non-finite numbers render as `0`.
 *
 * Only the length is needed, never the string, and a container's length is
 * simply its children's lengths plus fixed punctuation.  So the walk composes
 * bottom-up and caches each object's length by identity: a node nested inside
 * a hundred containers is measured once, not once per ancestor.  Without the
 * cache a block at depth *d* is re-serialised *d* times, which is what made
 * deeply-nested notes cost O(depth × nodes).
 *
 * The cache is keyed on the caller's objects, so it lives and dies with them.
 */
let canonicalByteLengths = new WeakMap<object, number>();

/** Width of the `"null"` literal — what a dropped or unrepresentable value
 * contributes to the canonical serialisation. Named for its width rather than
 * its bytes because it is punctuation, not a cap: it does not come from the
 * size-limit registry and must not look like it does. */
const CANONICAL_NULL_WIDTH = 4;

function canonicalByteLength(value: unknown): number {
  if (value === null) return CANONICAL_NULL_WIDTH;
  switch (typeof value) {
    case "string":
      return Buffer.byteLength(JSON.stringify(value), "utf8");
    case "number":
      if (!Number.isFinite(value)) return 1; // "0"
      return Buffer.byteLength(JSON.stringify(value), "utf8");
    case "boolean":
      return value ? 4 : 5; // "true" / "false"
    case "object":
      break;
    default:
      return CANONICAL_NULL_WIDTH; // undefined, function, symbol
  }

  const container = value as object;
  const cached = canonicalByteLengths.get(container);
  if (cached !== undefined) return cached;

  let total: number;
  if (Array.isArray(value)) {
    total = 2; // "[" "]"
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) total += 1; // ","
      total += canonicalByteLength(value[index]);
    }
  } else if (isPlainRecord(value)) {
    total = 2; // "{" "}"
    let first = true;
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry === undefined) continue;
      if (!first) total += 1; // ","
      first = false;
      total += Buffer.byteLength(JSON.stringify(key), "utf8") + 1; // "key":
      total += canonicalByteLength(entry);
    }
  } else {
    total = CANONICAL_NULL_WIDTH;
  }

  canonicalByteLengths.set(container, total);
  return total;
}
