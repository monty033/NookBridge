/** T03: bounded, inert native HTML codec. No DOM, transport, or database access.
 * Unknown safe structures become whole-subtree references, never partial edits.
 * Contexts are process-local daemon capabilities: do not put them on the wire.
 * T07 must supply the actual note/revision under its mutation lock.
 */
import { Buffer } from "node:buffer";
import { createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { types } from "node:util";
import { noteHtmlReadonlyMarkdown } from "./note-html-readonly-markdown.js";
import {
  NOTE_DOCUMENT_MARKDOWN_HEADER,
  serializeNoteDocumentMarkdown,
} from "./note-document-markdown.js";
import { URL } from "node:url";
import {
  MAX_NOTE_DOCUMENT_BLOCKS,
  MAX_NOTE_DOCUMENT_BLOCK_BYTES,
  MAX_NOTE_DOCUMENT_OPAQUE_TEXT_BYTES,
  MAX_NOTE_DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES,
  isNoteDocumentError,
  noteDocumentBlockBytes,
  validateNoteDocument,
  type NoteDocumentErrorCode,
  type NoteDocumentV1,
  type NoteBlock,
  type NoteInline,
  type NoteInlineMark,
  type NoteTaskItem,
} from "./note-document.js";
import {
  normaliseNotesnookListKind,
  type NotesnookListKind,
} from "./notesnook-write-list-intent.js";
import { joinSegmentsWithBlockIds, type BlockIdSegment } from "./block-ids.js";
import type { NotesnookStoredContent } from "./notesnook-write-adapter.js";
import { NATIVE_DECODE_BYTES, NATIVE_EMIT_BYTES } from "./size-limits.js";

export const NOTESNOOK_JSON_WRITER_ENABLED = false;
export const MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES = NATIVE_EMIT_BYTES;

/**
 * Largest envelope the decoder will walk.
 *
 * This is the bound the decode path charges: the stored envelope walk, the
 * binding walk beside it, and the whole-document check after decoding. The
 * serializer charges the emit bound instead, so a document that is complete but
 * bigger than what this module would emit is still one the reader can open.
 */
export const MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES = NATIVE_DECODE_BYTES;
export interface NativeNoteBinding {
  readonly noteId: string;
  readonly revision: string;
}
/** An unforgeable handle to private native bytes, not a serializable payload. */
export interface NativeNoteContext {
  readonly version: 1;
}
export interface NativeNoteSerializeOptions {
  readonly context?: NativeNoteContext;
  readonly binding?: NativeNoteBinding;
  readonly listKind?: NotesnookListKind;
  readonly writer?: "html" | "json";
}
/**
 * Internal class of a whole-document refusal. Owner's rule: anything that
 * fetches, executes, or that a browser would silently repair is hostile;
 * anything merely outside the grammar is preservable (`uninterpretable`).
 *
 *   - `hostile` — the markup is actively unsafe (or a parser differential).
 *   - `uninterpretable` — well-formed with a known extent, outside the grammar.
 *   - `limit` — a size or count bound.
 *   - `unclassified` — a throw no `fail` site named (for example a URL parser
 *     exception or a validator check outside the bounds). Nothing is known
 *     about it, so it is NOT preservable: it must be treated like `hostile`
 *     until a site is given a reason, and never counted as `uninterpretable`.
 *   - `edit_refusal` — not a decode class: an edit that drops or moves a
 *     preserved block. It is neither hostile nor preservable, is never counted
 *     as a decode failure, and no preservation step may relax it.
 *
 * When one decoded document has several faults, the worst one decides its
 * class: hostile, then unclassified, then limit, then uninterpretable (see
 * `FAULT_SEVERITY`). An uninterpretable fault is deferred and the scan goes on,
 * so a document classed `uninterpretable` was scanned to its end and holds no
 * hostile, unclassified or limit fault anywhere. The reason is the worst
 * fault's; between faults of one class it is the first reached. A limit stops
 * the scan, so nothing past it is examined; a limit is never preservable.
 * Serialization is outside this rule: its first fault wins.
 *
 * Internal only: the class never crosses an RPC error, an operator message or
 * the client boundary.
 */
export type NativeFailureClass =
  | "hostile"
  | "uninterpretable"
  | "limit"
  | "unclassified"
  | "edit_refusal";
/** Closed internal vocabulary: one reason per whole-document failure site. */
export type NativeFailureReason =
  | "internal_failure"
  | "document_bounds_exceeded"
  | "control_character"
  | "crlf_line_ending"
  | "envelope_too_complex"
  | "envelope_too_large"
  | "envelope_proxy"
  | "envelope_not_plain"
  | "envelope_bad_prototype"
  | "envelope_forbidden_key"
  | "envelope_accessor"
  | "envelope_non_index_key"
  | "envelope_sparse_array"
  | "envelope_not_record"
  | "envelope_unexpected_field"
  | "binding_invalid"
  | "document_too_large"
  | "url_not_permitted"
  | "url_inert"
  | "url_credentials"
  | "document_too_complex"
  | "stray_text_in_table"
  | "stray_text_in_container"
  | "mismatched_tag"
  | "malformed_markup"
  | "forbidden_tag"
  | "misnested_block"
  | "nested_anchor"
  | "nested_list"
  | "invalid_child"
  | "orphan_list_item"
  | "misplaced_element"
  | "malformed_attribute"
  | "duplicate_attribute"
  | "active_attribute"
  | "fetching_attribute"
  | "attr_unrecognised"
  | "unsafe_style"
  | "dir_unrecognised"
  | "entity_encoded_url"
  | "url_raw_ampersand"
  | "self_closing_element"
  | "unclosed_element"
  | "duplicate_mark"
  | "duplicate_opaque_token"
  | "envelope_shape"
  | "document_without_blocks"
  | "duplicate_mark_output"
  | "unknown_mark"
  | "code_language_invalid"
  | "table_without_columns"
  | "block_not_serializable"
  | "opaque_payload_missing"
  | "options_not_plain"
  | "options_unexpected_field"
  | "json_writer_disabled"
  | "writer_unsupported"
  | "context_unknown"
  | "context_binding_mismatch"
  | "context_references_mismatch";

const NATIVE_FAILURE_CLASSES: Readonly<Record<NativeFailureReason, NativeFailureClass>> =
  Object.freeze({
    internal_failure: "unclassified",
    document_bounds_exceeded: "limit",
    control_character: "hostile",
    crlf_line_ending: "uninterpretable",
    envelope_too_complex: "limit",
    envelope_too_large: "limit",
    envelope_proxy: "hostile",
    envelope_not_plain: "uninterpretable",
    envelope_bad_prototype: "uninterpretable",
    envelope_forbidden_key: "hostile",
    envelope_accessor: "hostile",
    envelope_non_index_key: "uninterpretable",
    envelope_sparse_array: "uninterpretable",
    // The binding is not a record, so the body is never scanned. Nothing here can
    // certify the document free of hostile content, so it is not preservable.
    envelope_not_record: "unclassified",
    envelope_unexpected_field: "uninterpretable",
    binding_invalid: "uninterpretable",
    document_too_large: "limit",
    url_not_permitted: "hostile",
    url_inert: "uninterpretable",
    url_credentials: "hostile",
    document_too_complex: "limit",
    stray_text_in_table: "hostile",
    stray_text_in_container: "uninterpretable",
    mismatched_tag: "hostile",
    malformed_markup: "hostile",
    forbidden_tag: "hostile",
    misnested_block: "hostile",
    nested_anchor: "hostile",
    nested_list: "uninterpretable",
    invalid_child: "hostile",
    orphan_list_item: "uninterpretable",
    misplaced_element: "hostile",
    malformed_attribute: "hostile",
    duplicate_attribute: "hostile",
    active_attribute: "hostile",
    fetching_attribute: "hostile",
    attr_unrecognised: "uninterpretable",
    unsafe_style: "hostile",
    dir_unrecognised: "uninterpretable",
    entity_encoded_url: "hostile",
    url_raw_ampersand: "uninterpretable",
    self_closing_element: "hostile",
    unclosed_element: "hostile",
    duplicate_mark: "uninterpretable",
    duplicate_opaque_token: "hostile",
    envelope_shape: "uninterpretable",
    document_without_blocks: "uninterpretable",
    duplicate_mark_output: "uninterpretable",
    unknown_mark: "uninterpretable",
    code_language_invalid: "uninterpretable",
    table_without_columns: "uninterpretable",
    block_not_serializable: "uninterpretable",
    opaque_payload_missing: "uninterpretable",
    options_not_plain: "uninterpretable",
    options_unexpected_field: "uninterpretable",
    json_writer_disabled: "uninterpretable",
    writer_unsupported: "uninterpretable",
    context_unknown: "uninterpretable",
    context_binding_mismatch: "hostile",
    context_references_mismatch: "edit_refusal",
  });

/**
 * The closed reason vocabulary as data, for exhaustiveness checks over the
 * class table. No reason crosses the census wire, which carries class counts.
 */
export const NATIVE_FAILURE_REASONS: ReadonlyArray<NativeFailureReason> = Object.freeze(
  Object.keys(NATIVE_FAILURE_CLASSES) as NativeFailureReason[],
);

export function nativeFailureClass(reason: NativeFailureReason): NativeFailureClass {
  return NATIVE_FAILURE_CLASSES[reason];
}

export class NoteDocumentNativeError extends Error {
  readonly code = "unsupported_content";
  /**
   * The internal reason.  Deliberately non-enumerable so `JSON.stringify` of a
   * refusal (or of an envelope that mistakenly embeds one) never carries it.
   */
  readonly reason: NativeFailureReason;
  constructor(reason: NativeFailureReason) {
    super("Native note content is not supported");
    this.name = "NoteDocumentNativeError";
    this.reason = reason;
    Object.defineProperty(this, "reason", {
      value: reason,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    Object.defineProperty(this, "cause", { value: undefined });
    Object.defineProperty(this, "__context__", { value: undefined });
  }
}
/** Worst first. Only an `uninterpretable` fault is ever deferred. */
const FAULT_SEVERITY: Readonly<Record<NativeFailureClass, number>> = Object.freeze({
  hostile: 4,
  unclassified: 3,
  limit: 2,
  uninterpretable: 1,
  edit_refusal: 0,
});
const severity = (reason: NativeFailureReason): number =>
  FAULT_SEVERITY[NATIVE_FAILURE_CLASSES[reason]];
/**
 * The state of one decode.
 *
 * It lives in an object rather than in module globals so that one decode's
 * deferred fault, text budget and payloads cannot leak into another's, and so a
 * nested decode is isolated instead of resetting the outer one. Today the record
 * is created and spent inside a single call, one fold step per span; it is an
 * object rather than globals because carrying it between calls is what the
 * chunked reader needs next. Decoding is synchronous, so a single "current
 * session" pointer is enough as long as entry and exit save and restore it.
 */
interface DecodeSession {
  /**
   * Always true while a decode is installed. Kept as a field, rather than as a
   * `session !== undefined` test at the call site, because a later cross-call
   * fold will leave the record installed while it is not scanning.
   */
  scanning: boolean;
  /**
   * The worst deferred fault so far. `fail` reads this whether or not a decode
   * is scanning, which is only safe while a session exists exactly during a
   * decode; if the cross-call fold leaves one installed, `fail` has to check
   * `scanning` first.
   */
  deferred: NativeFailureReason | undefined;
  readonly textBudget: { remaining: number };
  /**
   * The next opaque ordinal. It is the minting authority: `payloads.size` is
   * kept equal to it so the whole decode's map and the carried fold record
   * agree, but a span that starts mid-document seeds this number instead of
   * copying the prefix of the map.
   */
  ordinal: number;
  readonly payloads: Map<string, string>;
  readonly blocks: BlockRecord[];
}
let session: DecodeSession | undefined;
/** Throw the worse of this fault and any deferred one; a tie keeps the earlier. */
function fail(reason: NativeFailureReason): never {
  const deferred = session?.deferred;
  throw new NoteDocumentNativeError(
    deferred !== undefined && severity(deferred) >= severity(reason) ? deferred : reason,
  );
}
/**
 * A fault the scan can continue past. Inside a decode an uninterpretable one is
 * recorded and the caller carries on, so a worse fault later in the document
 * still decides the class; anywhere else, or for any worse class, it throws.
 */
function defer(reason: NativeFailureReason): void {
  const active = session;
  if (
    active === undefined ||
    !active.scanning ||
    NATIVE_FAILURE_CLASSES[reason] !== "uninterpretable"
  ) {
    fail(reason);
  }
  if (active.deferred === undefined || severity(reason) > severity(active.deferred)) {
    active.deferred = reason;
  }
}
/** Throw the worst deferred fault, if the document recorded one. */
function settle(): void {
  const active = session;
  if (active !== undefined && active.deferred !== undefined) fail(active.deferred);
}
/**
 * Record a fault a scan or a range already chose, through the same severity rule
 * as any other deferral.
 *
 * The reason arrives as data rather than as a literal, which is why this is a
 * named helper: the source-level exhaustiveness check over `fail("…")` and
 * `defer("…")` must still see every reason that is introduced at a literal
 * site, and only plumbing may re-raise a reason it was handed.
 */
function mergeDeferred(reason: NativeFailureReason | undefined): void {
  if (reason !== undefined) defer(reason);
}
/** Run a whole-document decode under the worst-fault rule. */
function scanned<T>(run: () => T): T {
  const previous = session;
  session = {
    scanning: true,
    deferred: undefined,
    textBudget: { remaining: 0 },
    ordinal: 0,
    payloads: new Map(),
    blocks: [],
  };
  try {
    const out = guard(run);
    settle();
    return out;
  } finally {
    session = previous;
  }
}
function guard<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    // A classified refusal keeps its reason; an unexpected throw (for example a
    // URL parser exception) becomes the unclassified internal failure.
    if (error instanceof NoteDocumentNativeError) throw error;
    // Everything else, including an engine RangeError from deep inside the walk
    // ("Maximum call stack size exceeded"), is the unclassified internal
    // failure: a caller of a decode must never have to catch a raw engine error.
    return fail("internal_failure");
  }
}
/** The document validator's size, count and depth bounds. */
const VALIDATOR_BOUND_CODES: ReadonlySet<NoteDocumentErrorCode> = new Set([
  "oversize_document",
  "oversize_block",
  "oversize_inline",
  "oversize_sentinel",
  "depth_exceeded",
]);
/**
 * `validateNoteDocument`, with its bound failures classed as `limit`. Any
 * other validator failure propagates to `guard` and stays unclassified.
 */
function validated(doc: unknown): asserts doc is NoteDocumentV1 {
  try {
    validateNoteDocument(doc);
  } catch (error) {
    if (isNoteDocumentError(error) && VALIDATOR_BOUND_CODES.has(error.code))
      fail("document_bounds_exceeded");
    throw error;
  }
}
function clean(s: string): string {
  let hostile = false;
  let crlf = false;
  let cr = false;
  for (const c of s) {
    const cp = c.codePointAt(0)!;
    // A carriage return is a line ending only as the first half of a CRLF.
    if (cr && cp !== 10) hostile = true;
    cr = cp === 13;
    if (cr) crlf = true;
    else if ((cp < 32 && cp !== 9 && cp !== 10) || cp === 127 || (cp >= 0xd800 && cp <= 0xdfff))
      hostile = true;
  }
  if (hostile || cr) fail("control_character");
  // After the whole string, so a hostile character anywhere in it wins.
  if (crlf) defer("crlf_line_ending");
  return s;
}
// Snapshot own data only; never invoke accessors, proxies, toJSON or cycles.
function snapshot(value: unknown, limit: number): unknown {
  const active = new Set<object>();
  let count = 0;
  let bytes = 0;
  function walk(v: unknown, depth: number): unknown {
    if (++count > 100_000 || depth > 80) fail("envelope_too_complex");
    if (typeof v === "string") {
      bytes += Buffer.byteLength(v);
      if (bytes > limit * 8) fail("envelope_too_large");
      return clean(v);
    }
    if (v === undefined || v === null || typeof v === "boolean" || typeof v === "number") return v;
    // A Proxy runs code whenever it is inspected: hostile, not merely non-plain.
    if (types.isProxy(v)) fail("envelope_proxy");
    // Each uninterpretable fault below is deferred and the walk goes on over
    // own data descriptors only, so a hostile value beside it still decides.
    if (typeof v !== "object" || active.has(v)) {
      defer("envelope_not_plain");
      return undefined;
    }
    const array = Array.isArray(v);
    const proto = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      defer("envelope_bad_prototype");
    active.add(v);
    const out: Record<string, unknown> = array
      ? ([] as unknown as Record<string, unknown>)
      : (Object.create(null) as Record<string, unknown>);
    const descriptors = Object.getOwnPropertyDescriptors(v);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== "string" || ["__proto__", "constructor", "prototype"].includes(key))
        fail("envelope_forbidden_key");
      const d = descriptors[key]!;
      if (!("value" in d)) fail("envelope_accessor");
      if (array && key === "length") continue;
      if (array && !/^(0|[1-9][0-9]*)$/.test(key)) {
        defer("envelope_non_index_key");
        walk(d.value, depth + 1);
        continue;
      }
      out[key] = walk(d.value, depth + 1);
    }
    if (array && Object.keys(out).length !== (v as unknown[]).length)
      defer("envelope_sparse_array");
    active.delete(v);
    return out;
  }
  return walk(value, 0);
}
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("envelope_not_record");
  if (Object.keys(value).some((k) => !keys.includes(k))) defer("envelope_unexpected_field");
  return value as Record<string, unknown>;
}
/**
 * Key for opaque placeholder tokens.  The token is keyed so a caller who sees
 * the note id, revision and Markdown cannot confirm a guess about the withheld
 * content offline (review finding 10).  The daemon configures it from the
 * database key at startup; until then a per-process random key is used, so a
 * token is never derivable from public inputs.
 */
let placeholderKey: Buffer = randomBytes(32);
function derivePlaceholderKey(keyMaterial: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(keyMaterial, "utf8"),
      Buffer.from("nookbridge/opaque-placeholder/salt/v1"),
      Buffer.from("nookbridge/opaque-placeholder/key/v1"),
      32,
    ),
  );
}

export function configureOpaquePlaceholderKey(keyMaterial: string | undefined): void {
  placeholderKey =
    keyMaterial === undefined || keyMaterial.length === 0
      ? randomBytes(32)
      : derivePlaceholderKey(keyMaterial);
}

/**
 * Set the placeholder key from its derived bytes.
 *
 * A projection that runs in a worker has to mint the same opaque tokens as the
 * thread that validates them later, and the worker must not be given the
 * database key material it was derived from. This hands over the 32 derived
 * bytes instead, so the derivation happens once on the thread that owns the
 * database and the worker never sees the input.
 */
export function configureOpaquePlaceholderKeyBytes(key: Uint8Array): void {
  // Refuses rather than falling back to a random key: a worker that failed to
  // receive the key must not mint tokens the thread that owns the database will
  // reject. A silent random key would look like a projection bug, not a
  // handover bug.
  if (!(key instanceof Uint8Array)) throw new TypeError("placeholder key must be bytes");
  if (key.length !== 32) throw new RangeError("placeholder key must be 32 bytes");
  placeholderKey = Buffer.from(key);
}

/**
 * The derived placeholder key, for handing to a worker that must mint the same
 * tokens. Copy so a caller cannot mutate the live key through the return value.
 */
export function opaquePlaceholderKeyBytes(): Buffer {
  return Buffer.from(placeholderKey);
}

function bindingKey(value: unknown, limit: number): string {
  const r = record(snapshot(value, limit), ["noteId", "revision"]);
  const noteId = r.noteId;
  const revision = r.revision;
  // Deferred in a decode, so a bad binding never ends the scan of the content.
  if (typeof noteId !== "string" || !noteId || typeof revision !== "string" || !revision)
    defer("binding_invalid");
  return JSON.stringify([noteId, revision]);
}
function bounded(stored: NotesnookStoredContent, limit: number): NotesnookStoredContent {
  if (Buffer.byteLength(JSON.stringify(stored)) > limit) fail("document_too_large");
  return Object.freeze(stored);
}
/**
 * A link target that neither runs nor fetches: a fragment, a path-relative
 * reference, `tel:`, or an `nn://` note link without credentials. A
 * network-path reference (`//host`) names a host, so it is not one.
 */
function inertLink(s: string): boolean {
  if (/^nn:\/\//i.test(s)) return !/^nn:\/\/[^/?#]*@/i.test(s);
  if (/^tel:/i.test(s) || s.startsWith("#")) return true;
  return !/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith("//");
}
/**
 * `fetched` marks an attribute the browser loads on render (`src`). An inert
 * link is outside the grammar there too, but a relative one would be fetched,
 * so only a link that is merely followed can be `url_inert`.
 */
function url(s: string, fetched = false): string {
  // A browser silently strips whitespace from a URL and reads `\` as `/`.
  const repaired = /[\s\\]/u.test(s);
  const permitted = /^(https?:\/\/|mailto:)/i.test(s);
  // A credential-free `nn://` note link is modelled like the permitted
  // schemes above; credentialed forms are not inert, so they fall through
  // to `url_not_permitted` below. A fetched `src` never models one.
  if (!repaired && !fetched && /^nn:\/\//i.test(s) && inertLink(clean(s))) {
    return s;
  }
  if (!repaired && !permitted && !fetched && inertLink(clean(s))) {
    defer("url_inert");
    return s;
  }
  if (repaired || !permitted) fail("url_not_permitted");
  const parsed = new URL(clean(s));
  if (parsed.username || parsed.password) fail("url_credentials");
  return s;
}
const escape = (s: string): string =>
  clean(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
/**
 * True when a browser leaves this `&` literal in an attribute value: nothing
 * that could start a character reference follows it, or an alphanumeric run
 * ends at `=` (the query-string case). A browser may decode anything else.
 */
const literalAmpersand = (name: string): boolean => /^(?:$|[^a-z0-9#]|[a-z0-9]+=)/i.test(name);
/** `raw`: every undecoded `&` is one a browser also leaves literal. */
function entities(s: string): { value: string; unsupported: boolean; raw: boolean } {
  let unsupported = false;
  let raw = true;
  const value = s.replace(/&([^;\s<&]*);?/g, (whole, name: string) => {
    if (!whole.endsWith(";")) {
      unsupported = true;
      raw &&= literalAmpersand(name);
      return whole;
    }
    const named: Record<string, string> = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
      nbsp: "\u00a0",
    };
    if (Object.hasOwn(named, name)) return named[name]!;
    if (/^#(?:[0-9]+|x[0-9a-f]+)$/i.test(name)) {
      const n =
        name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      if (n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)) return String.fromCodePoint(n);
    }
    // Keep an entity the model cannot decode attached to its original block.
    // Its source bytes are retained in the private opaque payload below.
    unsupported = true;
    raw &&= literalAmpersand(name);
    return whole;
  });
  return { value: clean(value), unsupported, raw };
}
/**
 * One built element. Both types are exported because `NativeRangeResult.nodes`
 * is a slice of the decoder's tree: a caller that folds ranges has to be able to
 * name what it is holding without reaching into the module.
 */
export interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
  raw: string;
  /** The opening tag's source bytes; `raw` grows to the whole element on close. */
  open: string;
  start: number;
  unsupported: boolean;
}
/** A decoded text run, or a built element. */
export type HtmlNode = Element | string;
const voids = new Set([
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
const tags = new Set(
  "div p h1 h2 h3 h4 h5 h6 ul ol li strong b em i u s strike del code a br pre blockquote table thead tbody tfoot tr th td span img hr figure figcaption sup sub mark".split(
    " ",
  ),
);
const forbiddenTags = new Set([
  "applet",
  "audio",
  "base",
  "embed",
  "form",
  "frame",
  "frameset",
  "iframe",
  "link",
  "math",
  "noembed",
  "noframes",
  "object",
  "portal",
  "plaintext",
  "script",
  "source",
  "style",
  "title",
  "svg",
  "textarea",
  "track",
  "video",
  "xmp",
]);
const forbiddenExternalReferenceAttributes = new Set([
  "action",
  "formaction",
  "ping",
  "poster",
  "srcset",
]);
/**
 * Attribute names a browser loads a resource from (or, for `http-equiv`, is
 * redirected by) on some element this parser does not refuse by tag:
 * `background` on table cells, `src` on `input` or `image`. Outside the
 * per-tag allow-list they are hostile, not merely unrecognised.
 */
const fetchingAttributes = new Set([
  "background",
  "dynsrc",
  "http-equiv",
  "lowsrc",
  "manifest",
  "src",
]);
/**
 * Open elements that stop a browser's search for an `<li>` to close when a new
 * `<li>` starts: special elements other than `div` and `p`. Phrasing and
 * unknown elements do not stop it.
 */
const listItemScopeStops = new Set(
  "h1 h2 h3 h4 h5 h6 ul ol pre blockquote table thead tbody tfoot tr th td figure figcaption".split(
    " ",
  ),
);
/** True when a browser would silently close an open `<li>` at a new `<li>`. */
function closesOpenListItem(stack: readonly Frame[]): boolean {
  for (let i = stack.length - 1; i > 0; i--) {
    const tag = stack[i]!.tag;
    if (tag === "li") return true;
    if (listItemScopeStops.has(tag)) return false;
  }
  return false;
}
const inertAttributeTags: Readonly<Record<string, ReadonlySet<string>>> = {
  alt: new Set(["img"]),
  colspan: new Set(["td", "th"]),
  height: new Set(["hr", "img"]),
  href: new Set(["a"]),
  rel: new Set(["a"]),
  reversed: new Set(["ol"]),
  rowspan: new Set(["td", "th"]),
  src: new Set(["img"]),
  start: new Set(["ol"]),
  target: new Set(["a"]),
  width: new Set(["hr", "img"]),
};
function hasUnsafeCssFunction(value: string): boolean {
  const decoded = value
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gs, " ")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(
      /\\([\da-f]{1,6})\s?|\\(.)/gi,
      (_match, hex: string | undefined, char: string | undefined) => {
        if (!hex) return char ?? "";
        const codePoint = parseInt(hex, 16);
        return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : "";
      },
    );
  return /(?:^|[^a-z0-9_-])(?:url|var|image-set|-webkit-image-set|image|symbols|cross-fade|element|paint|src|expression)\s*\(/i.test(
    decoded,
  );
}
const safeOpaqueStyleProperties = new Set([
  "text-align",
  "color",
  "background-color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "width",
  "height",
  "display",
  "vertical-align",
  "white-space",
  "list-style-type",
  "opacity",
]);
function isSafeOpaqueStyleProperty(property: string): boolean {
  return (
    safeOpaqueStyleProperties.has(property) ||
    /^margin(?:-(?:top|right|bottom|left|block(?:-start|-end)?|inline(?:-start|-end)?))?$/.test(
      property,
    ) ||
    /^padding(?:-(?:top|right|bottom|left|block(?:-start|-end)?|inline(?:-start|-end)?))?$/.test(
      property,
    ) ||
    /^border(?:-(?:top|right|bottom|left|block(?:-start|-end)?|inline(?:-start|-end)?))?(?:-(?:width|color|style))?$/.test(
      property,
    ) ||
    /^(?:min|max)-(?:width|height|inline-size|block-size)$/.test(property) ||
    /^text-decoration(?:-(?:line|color|style|thickness))?$/.test(property)
  );
}
function safeOpaqueStyle(style: string): boolean {
  let declaration = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let depth = 0;
  const allowed = (part: string): boolean => {
    const trimmed = part.trim();
    if (!trimmed) return true;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) return false;
    const property = trimmed.slice(0, colon).trim().toLowerCase();
    const value = trimmed.slice(colon + 1);
    return (
      /^[a-z][a-z0-9-]*$/.test(property) &&
      isSafeOpaqueStyleProperty(property) &&
      !hasUnsafeCssFunction(value)
    );
  };

  for (const character of style) {
    if (escaped) {
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (quote) {
      if (character === quote) quote = undefined;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "(") {
      depth++;
    } else if (character === ")") {
      if (depth === 0) return false;
      depth--;
    } else if (character === ";" && depth === 0) {
      if (!allowed(declaration)) return false;
      declaration = "";
      continue;
    }
    declaration += character;
  }
  return !escaped && !quote && depth === 0 && allowed(declaration);
}
/**
 * Elements that are allowed inside a paragraph or other phrasing parent, and
 * the parent/child tables a browser would repair around. These read only tag
 * names, so they are built once: rebuilding them per open tag allocated three
 * containers for every token in the document.
 */
const phrasingTags = new Set(
  "strong b em i u s strike del code a br span img sup sub mark".split(" "),
);
const requiredChildren: Readonly<Record<string, readonly string[]>> = {
  ul: ["li"],
  ol: ["li"],
  table: ["thead", "tbody", "tfoot", "tr"],
  thead: ["tr"],
  tbody: ["tr"],
  tfoot: ["tr"],
  tr: ["th", "td"],
};
const requiredParents: Readonly<Record<string, readonly string[]>> = {
  li: ["ul", "ol"],
  thead: ["table"],
  tbody: ["table"],
  tfoot: ["table"],
  tr: ["table", "thead", "tbody", "tfoot"],
  th: ["tr"],
  td: ["tr"],
};

/**
 * One frame of the parse stack while counting. `start` is where the element's
 * own `<` was, which a built element also records.
 */
interface ScanFrame {
  readonly tag: string;
  readonly start: number;
}
type Frame = Element | ScanFrame;
function isElement(frame: Frame): frame is Element {
  return (frame as Element).children !== undefined;
}
/**
 * Everything a parse carries between steps. With `build` off the stack holds
 * scan frames, no element is constructed, and nothing is appended to a tree:
 * the parse becomes a counter that can be stopped and resumed between tokens.
 */
interface ParseState {
  pos: number;
  count: number;
  stack: Frame[];
}
/** What the scan needs to know about one top-level entry, and when it closes. */
interface EntryInfo {
  readonly start: number;
  /** Offset just past this element's opening tag. */
  readonly openEnd: number;
  readonly depth: number;
  readonly token: number;
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  /** A void or explicitly closed element pushes no frame of its own. */
  readonly selfContained: boolean;
}
interface CloseInfo {
  readonly end: number;
  readonly depth: number;
  /** Token index of the token that closed the element. */
  readonly token: number;
}
interface TextInfo {
  readonly start: number;
  readonly depth: number;
  readonly value: string;
}
interface ParseOptions {
  readonly build: boolean;
  /** Tokens this step may consume before returning unfinished. */
  readonly stopAfter: number;
  /** Called at every open tag, before its frame is pushed. */
  readonly onOpen?: (info: EntryInfo) => void;
  /** Called at every close tag, after its frame is popped. */
  readonly onClose?: (info: CloseInfo) => void;
  /** Called for every text token, before it is written to a tree. */
  readonly onText?: (info: TextInfo) => void;
}
interface ParseStep {
  readonly done: boolean;
}
/**
 * Staging token cap for one native parse (the 4 MiB second step, #337).
 *
 * Every token consumes at least two bytes of a row, so a row at the P
 * threshold can hold at most ~2.1M tokens; 8,000,000 leaves ~4× headroom.
 * It is a sanity refusal for hostile structure, never a bound a legal row is
 * expected to hit. The ceiling step replaces it.
 */
export const MAX_NATIVE_PARSE_TOKENS = 8_000_000;
/**
 * Consume tokens until the document ends or this step's budget is spent. State
 * is carried in `state`, so a later step resumes exactly where this one left
 * off, with the same stack.
 */
function parseStep(html: string, state: ParseState, options: ParseOptions): ParseStep {
  const stopAfter = options.stopAfter;
  let consumed = 0;
  while (state.pos < html.length) {
    if (consumed >= stopAfter) return { done: false };
    consumed++;
    if (++state.count > MAX_NATIVE_PARSE_TOKENS || state.stack.length > 64) {
      fail("document_too_complex");
    }
    const parent = state.stack.at(-1)!;
    // A frame and the mode must agree. A `{ tag, start }` frame in build mode
    // (or the reverse) would silently drop or corrupt content, so it is a bug,
    // not a shape.
    if (options.build !== isElement(parent)) {
      // Neither a document nor a caller error: a frame that disagrees with the
      // mode means the stack and the tree would diverge silently.
      throw new TypeError("parse frame and build mode disagree");
    }
    if (html[state.pos] !== "<") {
      const end = html.indexOf("<", state.pos);
      const next = end < 0 ? html.length : end;
      const decoded = entities(html.slice(state.pos, next));
      if (decoded.unsupported && options.build) (parent as Element).unsupported = true;
      if (decoded.value.trim()) {
        // A browser moves text out of a table (foster parenting); it keeps
        // text in a list where it is.
        if (["table", "thead", "tbody", "tfoot", "tr"].includes(parent.tag))
          fail("stray_text_in_table");
        if (["ul", "ol"].includes(parent.tag)) defer("stray_text_in_container");
      }
      options.onText?.({
        start: state.pos,
        depth: state.stack.length,
        value: decoded.value,
      });
      if (options.build) (parent as Element).children.push(decoded.value);
      state.pos = next;
      continue;
    }
    const closing = /^<\/([a-z][a-z0-9:_-]*)\s*>/i.exec(html.slice(state.pos));
    if (closing) {
      if (state.stack.length === 1 || parent.tag !== closing[1]!.toLowerCase())
        fail("mismatched_tag");
      state.pos += closing[0].length;
      if (options.build) (parent as Element).raw = html.slice(parent.start, state.pos);
      options.onClose?.({
        end: state.pos,
        depth: state.stack.length - 1,
        // `count` was already advanced for this close tag at the top of the loop.
        token: state.count,
      });
      state.stack.pop();
      continue;
    }
    const open = /^<([a-z][a-z0-9:_-]*)/i.exec(html.slice(state.pos));
    if (!open) fail("malformed_markup");
    const tag = open[1]!.toLowerCase();
    if (forbiddenTags.has(tag)) fail("forbidden_tag");
    const knownTag = tags.has(tag);
    // Reject structures a browser would repair/reparent before rendering.
    if (
      knownTag &&
      (["p", "h1", "h2", "h3", "h4", "h5", "h6"].includes(parent.tag) ||
        phrasingTags.has(parent.tag)) &&
      !phrasingTags.has(tag)
    )
      fail("misnested_block");
    if (knownTag && tag === "a" && state.stack.some((n) => n.tag === "a")) fail("nested_anchor");
    if (knownTag && requiredChildren[parent.tag] && !requiredChildren[parent.tag]!.includes(tag)) {
      // A browser keeps a list directly inside a list where it is.
      if (["ul", "ol"].includes(parent.tag) && ["ul", "ol"].includes(tag)) defer("nested_list");
      else fail("invalid_child");
    }
    if (
      knownTag &&
      (parent.tag === "root" || tags.has(parent.tag)) &&
      requiredParents[tag] &&
      !requiredParents[tag]!.includes(parent.tag)
    ) {
      // A bare `<li>` stays where it is, unless it would close an open one.
      if (tag === "li" && !closesOpenListItem(state.stack)) defer("orphan_list_item");
      else fail("misplaced_element");
    }
    const start = state.pos;
    state.pos += open[0].length;
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let unsupported = false;
    while (!/^\s*\/?>/.test(html.slice(state.pos))) {
      const attr = /^\s+([a-z][a-z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(
        html.slice(state.pos),
      );
      if (!attr) fail("malformed_attribute");
      const key = attr[1]!.toLowerCase();
      const rawValue = attr[2] ?? attr[3] ?? attr[4] ?? "";
      const decoded = entities(rawValue);
      if (Object.hasOwn(attrs, key)) fail("duplicate_attribute");
      if (key.startsWith("on") || forbiddenExternalReferenceAttributes.has(key))
        fail("active_attribute");
      // These inert decorations are retained opaquely when the model cannot
      // represent them; style declarations pass a closed property allowlist.
      const paragraphDecoration = tag === "p" && key === "id";
      const allowed =
        /^(data-[a-z0-9-]+|aria-[a-z0-9-]+)$/.test(key) ||
        key === "class" ||
        key === "title" ||
        key === "style" ||
        key === "dir" ||
        inertAttributeTags[key]?.has(tag) === true ||
        paragraphDecoration;
      // Every attribute of the element is examined: an unrecognised one is
      // deferred, so a fetching or active attribute after it still decides.
      if (!allowed) {
        if (fetchingAttributes.has(key)) fail("fetching_attribute");
        defer("attr_unrecognised");
      }
      if (key === "style" && (decoded.unsupported || !safeOpaqueStyle(decoded.value)))
        fail("unsafe_style");
      if (key === "dir" && !/^(ltr|rtl|auto)$/i.test(decoded.value)) defer("dir_unrecognised");
      if (decoded.unsupported) unsupported = true;
      if (key === "href" || key === "src") {
        // Hostile first: an entity a browser may decode, then the URL itself
        // (which still holds any raw `&` literally), then the raw `&`.
        if (decoded.unsupported && !decoded.raw) fail("entity_encoded_url");
        url(decoded.value, key === "src");
        if (decoded.unsupported) defer("url_raw_ampersand");
      }
      attrs[key] = decoded.value;
      state.pos += attr[0].length;
    }
    const end = /^\s*(\/?)>/.exec(html.slice(state.pos))!;
    state.pos += end[0].length;
    if (end[1] && !voids.has(tag)) fail("self_closing_element");
    const frame: Frame = options.build
      ? {
          tag,
          attrs,
          children: [],
          raw: html.slice(start, state.pos),
          open: html.slice(start, state.pos),
          start,
          unsupported,
        }
      : { tag, start };
    if (options.build) (parent as Element).children.push(frame as Element);
    options.onOpen?.({
      start,
      openEnd: state.pos,
      depth: state.stack.length,
      token: state.count,
      tag,
      attrs,
      selfContained: end[1] === "/" || voids.has(tag),
    });
    if (!end[1] && !voids.has(tag)) state.stack.push(frame);
  }
  return { done: true };
}
/** A run of whole top-level blocks a reader can decode on its own. */
export interface NativeSpan {
  /** Offset of the span's first entry. */
  readonly start: number;
  /** Offset just past the span's last entry. */
  readonly end: number;
  /** Tokens the span costs, including the text between its entries. */
  readonly tokens: number;
  /**
   * Tokens consumed before the span's first token, as counted by the scan. A
   * reader that parses this span alone starts its own count here instead of
   * re-deriving it from the earlier spans: every span's tokens and every text
   * run between entries would have to be added back exactly, and one missed
   * token would put the range parse's cap and token numbering off by one.
   */
  readonly count: number;
}
/**
 * A single root `div[data-type="document"]` without `dir` is structural: the
 * decoder reads its children as the document's blocks. The scan has to make the
 * same distinction or a span boundary would fall inside the container.
 */
function isDocumentContainer(entry: EntryInfo): boolean {
  return (
    entry.tag === "div" && entry.attrs["data-type"] === "document" && entry.attrs.dir === undefined
  );
}
/**
 * Packs whole entries into spans as they are seen, so the scan holds only the
 * spans it has already decided on. An entry's weight runs from its own opening
 * token to the token before the next entry, so both ends count the entry's `<`.
 */
class SpanPacker {
  private readonly budget: number;
  private readonly spans: NativeSpan[] = [];
  private pending: { token: number; start: number } | undefined;
  private close: { token: number; end: number } | undefined;
  private start = 0;
  /** The 1-based index of the first entry's `<`; a span's count is this minus one. */
  private startToken = 0;
  private tokens = 0;

  constructor(budget: number) {
    this.budget = Number.isSafeInteger(budget) && budget > 0 ? budget : Number.POSITIVE_INFINITY;
  }

  get empty(): boolean {
    return this.pending === undefined;
  }

  /** Called when a whole entry opens. Completes the previous entry's weight. */
  add(token: number, start: number): void {
    const previous = this.pending;
    if (previous === undefined) {
      this.start = start;
      this.startToken = token;
      this.tokens = 0;
    } else {
      this.weigh(previous, token - previous.token);
    }
    this.pending = { token, start };
    this.close = undefined;
  }

  /** Called when the entry just added closes, so the last span knows its end. */
  settle(closeToken: number, end: number): void {
    if (this.pending === undefined) return;
    this.close = { token: closeToken, end };
  }

  finish(): readonly NativeSpan[] {
    const pending = this.pending;
    if (pending === undefined) return this.spans;
    const close = this.close ?? { token: pending.token, end: pending.start };
    this.weigh(pending, close.token - pending.token + 1);
    this.spans.push({
      start: this.start,
      end: close.end,
      tokens: this.tokens,
      count: this.startToken - 1,
    });
    return this.spans;
  }

  private weigh(entry: { token: number; start: number }, weight: number): void {
    if (this.tokens > 0 && this.tokens + weight > this.budget) {
      this.spans.push({
        start: this.start,
        end: entry.start,
        tokens: this.tokens,
        count: this.startToken - 1,
      });
      this.start = entry.start;
      this.startToken = entry.token;
      this.tokens = 0;
    }
    this.tokens += weight;
  }
}

/** What a finished scan found. */
export interface NativeSpanScanResult {
  /**
   * The element the spans are children of, when a document container wraps the
   * body. A span always starts with this on the stack, so a reader that decodes
   * one has to put it back.
   */
  readonly container: { readonly start: number; readonly openEnd: number } | undefined;
  readonly spans: readonly NativeSpan[];
  /**
   * The worst fault the scan tolerated and walked past, if any. The scan does
   * not raise it: the decoder settles a deferred fault only after it has built
   * and validated the blocks, and those steps can refuse more severely than the
   * parse could. A scan builds no blocks, so it hands the fault on and the
   * reader settles it with whatever its own block work found.
   */
  readonly deferred: NativeFailureReason | undefined;
}

/** A scan in progress: step it, then take its result. */
export interface NativeSpanScannerHandle {
  /**
   * Run one step, consuming at most `maxTokens` tokens; returns true when the
   * body is finished. A step size that is not a positive whole number raises a
   * `RangeError`: it is a caller error, not a request for the whole body.
   *
   * The first step is not bounded by `maxTokens` in cost. It cleans the whole
   * body first — a CRLF fault has to be raised before any parsing, so that it
   * outranks every fault the parse would find — and that pass is linear in the
   * body: 86 ms on 11.65 MB, against under a millisecond for a later one-token
   * step. One text token can also cost tens of milliseconds at that size, since
   * a token is whatever runs to the next `<`. A step budget bounds tokens, not
   * time, so a caller slicing by wall clock has to size it accordingly.
   */
  step(maxTokens?: number): boolean;
  readonly done: boolean;
  /** The result, once finished. Throws the scan's first refusal if it failed. */
  take(): NativeSpanScanResult;
}

class NativeSpanScanner {
  private readonly html: string;
  private readonly state: ParseState = { pos: 0, count: 0, stack: [{ tag: "root", start: 0 }] };
  private readonly roots: SpanPacker;
  private children: SpanPacker | undefined;
  private deferred: NativeFailureReason | undefined;
  private failure: NoteDocumentNativeError | undefined;
  private rootCount = 0;
  private candidate = false;
  private cleaned = false;
  private closed = false;
  private container: { start: number; openEnd: number } | undefined;
  private result: NativeSpanScanResult | undefined;
  private rootText = false;
  private rootTextRaw = false;
  private textUnderContainer = false;

  constructor(html: string, tokenBudget: number) {
    this.html = html;
    this.roots = new SpanPacker(tokenBudget);
    this.children = new SpanPacker(tokenBudget);
  }

  /** Run until the next token boundary at or before `maxTokens` tokens. */
  step(maxTokens: number = Number.POSITIVE_INFINITY): boolean {
    // Once a step has refused, the scan is over: the position may already be
    // past part of a token, so stepping on could read the rest of the body as
    // if nothing had happened. The first refusal is kept and rethrown.
    if (this.failure !== undefined) throw this.failure;
    const whole = maxTokens === Number.POSITIVE_INFINITY;
    // A time-slicing caller whose budget reaches zero would otherwise run the
    // whole body in one call, which is the opposite of what it asked for.
    if (!whole && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0))
      throw new RangeError("a step must consume a positive whole number of tokens");
    if (this.closed) return true;
    return this.run(() => {
      const result = parseStep(this.html, this.state, {
        build: false,
        stopAfter: whole ? Number.POSITIVE_INFINITY : maxTokens,
        onOpen: (info) => this.onOpen(info),
        onClose: (info) => this.onClose(info),
        onText: (info) => this.onText(info),
      });
      if (!result.done) return false;
      // Finish first: a scan that refuses at the end of the body never reached
      // the end of anything, and must not report itself finished.
      this.finish();
      this.closed = true;
      return true;
    });
  }

  get done(): boolean {
    return this.closed;
  }

  /** The result, once `done`; throws the scan's own refusal if it has one. */
  take(): NativeSpanScanResult {
    if (this.failure !== undefined) throw this.failure;
    if (this.result === undefined) throw new Error("the scan has not finished");
    return this.result;
  }

  /**
   * One step's work under a session that carries this scan's deferred fault in
   * and back out, so a fault tolerated in one step is still the worst one after
   * a hundred — and so the first refusal is kept, not replaced by whatever a
   * later step would have made of a half-read body.
   */
  private run<T>(work: () => T): T {
    const previous = session;
    session = {
      scanning: true,
      deferred: this.deferred,
      textBudget: { remaining: 0 },
      ordinal: 0,
      payloads: new Map(),
      blocks: [],
    };
    try {
      return guard(() => {
        // `clean` defers a CRLF fault like any other, and it has to do so inside
        // this session: outside one it either escapes to the caller or lands in
        // a session the steps never look at, and the scan then answers with the
        // parse's reason instead of the body's first one.
        if (!this.cleaned) {
          this.cleaned = true;
          clean(this.html);
        }
        const out = work();
        this.deferred = session?.deferred;
        return out;
      });
    } catch (error) {
      if (error instanceof NoteDocumentNativeError && this.failure === undefined)
        this.failure = error;
      throw error;
    } finally {
      session = previous;
    }
  }

  private onOpen(info: EntryInfo): void {
    if (info.depth === 1) {
      this.rootCount += 1;
      if (this.rootCount === 1) {
        this.candidate = isDocumentContainer(info);
        // Only a container's children can ever be the spans, so an ordinary
        // first root releases the child packer rather than packing its children
        // for the rest of the scan.
        if (this.candidate) this.container = { start: info.start, openEnd: info.openEnd };
        else this.children = undefined;
      } else if (this.candidate) {
        // A second root settles it: there is no container, and the children the
        // child packer was collecting are worthless.
        this.candidate = false;
        this.container = undefined;
        this.children = undefined;
      }
      this.roots.add(info.token, info.start);
      if (info.selfContained) this.roots.settle(info.token, info.openEnd);
    } else if (info.depth === 2 && this.children !== undefined) {
      this.children.add(info.token, info.start);
      if (info.selfContained) this.children.settle(info.token, info.openEnd);
    }
  }

  private onClose(info: CloseInfo): void {
    if (info.depth === 1) this.roots.settle(info.token, info.end);
    else if (info.depth === 2) this.children?.settle(info.token, info.end);
  }

  private onText(info: TextInfo): void {
    if (info.depth === 1 && !this.rootTextRaw) {
      const end = this.html.indexOf("<", info.start);
      if (/\S/.test(this.html.slice(info.start, end < 0 ? this.html.length : end)))
        this.rootTextRaw = true;
    }
    if (!info.value.trim()) return;
    if (info.depth === 1) this.rootText = true;
    else if (info.depth === 2 && this.children !== undefined) this.textUnderContainer = true;
  }

  private finish(): void {
    finishParse(this.state);
    // The decoder preserves a text run it cannot place and then fails on it, so
    // a scan that dropped one would disagree about what the note contains. Its
    // class is `internal_failure` because that is what the decoder produces for
    // it today.
    if (this.rootText) fail("internal_failure");
    if (this.candidate && this.textUnderContainer) fail("internal_failure");
    const packer = this.candidate ? (this.children ?? this.roots) : this.roots;
    const spans = packer.finish();
    // A body that carries text but no element at all is refused by the decoder;
    // an empty body, or a container with nothing in it, is not. Neither the
    // difference between `&nbsp;` and a space nor the container's exemption can
    // be read off the decoded text, so the raw run decides it.
    if (!spans.length && !this.candidate && this.rootTextRaw) defer("document_without_blocks");
    // Not settled here. The decoder settles only after it has decoded and
    // validated the blocks, and that work can refuse more severely than the
    // parse did; a scan that settled at the end of the body would answer with
    // the tolerated fault where the decoder answers with the worse one. The
    // fault travels with the result instead, and `scanNativeSpans` settles it
    // for the callers that have no block work of their own to lose to.
    // Read the fault from this step's session, not from the field: the field is
    // only updated when the step returns, so a whole-body call would otherwise
    // report the fault it had before it read anything.
    this.result = {
      container: this.container,
      spans,
      deferred: session?.deferred ?? this.deferred,
    };
  }
}

/** Start a scan that can stop and resume; the whole-body call is `scanNativeSpans`. */
export function startNativeSpanScan(html: string, tokenBudget: number): NativeSpanScannerHandle {
  return new NativeSpanScanner(html, tokenBudget);
}

/**
 * Cut a body into runs of whole top-level blocks no heavier than `tokenBudget`,
 * without building a tree, in as many steps as it takes.
 *
 * This is the same loop the parser runs, with `build` off, so a boundary can
 * only fall where the parser has finished a token, and every refusal the parser
 * makes is made at the same token in the same class.
 *
 * A boundary never falls inside an entry, so every span starts from the same
 * stack — `[root]`, or `[root, container]` when a document container wraps the
 * blocks, which the result names. An entry heavier than the budget becomes a
 * span of its own; splitting inside one is a separate decision (C7).
 *
 * The budget is a scheduling choice, not a refusal: a body with no entries
 * produces no spans, and any body Notesnook accepts produces spans. A budget
 * that is missing, zero, negative or not a number means no budget at all — the
 * body becomes one span — because a budget is a computed quantity and a caller
 * that computes zero has merely failed to cap anything. A step of zero is a
 * different matter: it is passed deliberately, and a caller that slices by time
 * and reaches zero would otherwise be handed the whole body in one call, so it
 * is refused with a `RangeError`.
 */
export function scanNativeSpans(
  html: string,
  tokenBudget: number,
  /**
   * Tokens one step may consume before the scan yields, or omitted for one
   * whole-body step. A smaller value proves the scan resumes where it stopped.
   */
  stepTokens: number = Number.POSITIVE_INFINITY,
): NativeSpanScanResult {
  // Checked here, not in `guard`: this is the caller's mistake, not the body's,
  // and the decode's own errors must keep arriving as native refusals.
  if (
    stepTokens !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(stepTokens) || stepTokens <= 0)
  )
    throw new RangeError("a step must consume a positive whole number of tokens");
  return scanned(() => {
    const scan = startNativeSpanScan(html, tokenBudget);
    while (!scan.step(stepTokens));
    const result = scan.take();
    // The scan reports the fault it tolerated; this call has no block work that
    // could have refused more severely, so it settles here and answers the way
    // the decoder would where nothing worse follows the parse.
    const reason = result.deferred;
    if (reason !== undefined) defer(reason);
    return result;
  });
}

/** A contiguous run of a scan's spans, named by span index. */
export interface NativeRangeRequest {
  /** First span index, inclusive. */
  readonly from: number;
  /** One past the last span index. */
  readonly to: number;
  /**
   * Tokens one internal step may consume before the parse yields, or omitted
   * for one step over the whole range. The nodes are the same however the range
   * is sliced; the budget only decides how much work happens at a time.
   */
  readonly stepTokens?: number;
}

/** What one range parse produced. */
export interface NativeRangeResult {
  /**
   * The nodes these bytes produce: the slice of the decoder's `content` they
   * would have contributed. A document container is not among them; its
   * children are the parser's root, so the range is already unwrapped.
   */
  readonly nodes: HtmlNode[];
  /**
   * The token count after this range's spans. The trailing whitespace outside
   * the last span and the container's close are not among the tokens the range
   * consumes, so this is not a body-wide count to check against anything. Seed
   * the next range with it.
   */
  readonly count: number;
  /**
   * The worst fault the range tolerated and parsed past, if any. With a
   * document container it also restates every fault the container's opening tag
   * deferred, which the scan has already reported: only `uninterpretable`
   * reasons defer, and the fold merges the scan's fault first, so this
   * restatement can only tie, never raise. Handed on, never settled: the caller
   * may still find a worse fault in its block work.
   */
  readonly deferred: NativeFailureReason | undefined;
}

interface NativeRangeOutcome extends NativeRangeResult {
  /**
   * Budgeted parses the range took, including the container rebuild, which is
   * one `parseStep` bounded to the container's opening token; see
   * `parseNativeRangesStepped`.
   */
  readonly steps: number;
}

/**
 * Parse one contiguous run of a scan's spans into the nodes those bytes make,
 * with `build` on. This is the scan's own loop reading the same body, so the
 * nodes are exactly the ones a whole-body parse would have put in the same
 * place; a range boundary is a scheduling decision and nothing else.
 *
 * `html` is the exact body the scan accepted. In particular the range parse
 * does not run `clean`: the scan already cleaned the whole body, and cleaning a
 * slice again would re-defer a CRLF fault the scan already carries — and could
 * misjudge a carriage return whose pair falls across a slice edge. The scan's
 * `deferred` is therefore a separate fault from this one: a caller that folds
 * ranges settles the scan's first, then each range's in order. A range inside a
 * container also restates the container's opening-tag faults, which the scan
 * reported already; that can tie the scan's fault but never raise it.
 *
 * The parse is bounded by tokens, not by position: it consumes exactly the
 * range's own tokens and then checks that the parser stopped where the scan
 * said the range ends and that its stack came back to the depth it started at.
 * A disagreement means the two modes read the body differently, which is an
 * internal failure rather than a property of the document. `finishParse` is not
 * called: a range inside a container legitimately ends with the container still
 * open.
 */
export function parseNativeRanges(
  html: string,
  scan: NativeSpanScanResult,
  request: NativeRangeRequest,
): NativeRangeResult {
  const { nodes, count, deferred } = parseRange(html, scan, request);
  return { nodes, count, deferred };
}

/**
 * `parseNativeRanges`, plus how many budgeted parses it took.
 *
 * @internal Exported so the step budget is observable; not part of the C4 API.
 * The nodes and the count come out identical however the range is sliced, so
 * `stepTokens` has no other observable effect. The counter's real home is the
 * resumable handle C4d may need.
 */
export function parseNativeRangesStepped(
  html: string,
  scan: NativeSpanScanResult,
  request: NativeRangeRequest,
): { readonly result: NativeRangeResult; readonly steps: number } {
  const { nodes, count, deferred, steps } = parseRange(html, scan, request);
  return { result: { nodes, count, deferred }, steps };
}

function parseRange(
  html: string,
  scan: NativeSpanScanResult,
  request: NativeRangeRequest,
): NativeRangeOutcome {
  const { from, to, stepTokens = Number.POSITIVE_INFINITY } = request;
  // A range that names no spans, or spills past the scan, is the caller's
  // mistake, not the body's: refusing here keeps it out of the failure taxonomy,
  // where it would look like something the document did.
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    from >= to ||
    to > scan.spans.length
  )
    throw new RangeError("a range must name at least one span inside the scan");
  // Checked before any session opens, for the same reason as the scan: a zero
  // step is a deliberate slicing request that could not consume a token.
  if (
    stepTokens !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(stepTokens) || stepTokens <= 0)
  )
    throw new RangeError("a step must consume a positive whole number of tokens");
  const first = scan.spans[from]!;
  const last = scan.spans[to - 1]!;
  let total = 0;
  for (let index = from; index < to; index++) total += scan.spans[index]!.tokens;
  const root: Element = {
    tag: "root",
    attrs: {},
    children: [],
    raw: "",
    open: "",
    start: 0,
    unsupported: false,
  };
  // The count is the scan's, not a fresh zero: the cap and the token numbering
  // have to continue the document, so the range is refused at the token the
  // whole parse would have refused at.
  const state: ParseState = { pos: first.start, count: first.count, stack: [root] };
  const containerInfo = scan.container;
  const depth = containerInfo === undefined ? 1 : 2;
  let deferred: NativeFailureReason | undefined;
  let steps = 0;
  /**
   * One step's work under a session that carries this range's deferred fault in
   * and back out, as `NativeSpanScanner.run` does, so a fault tolerated early is
   * still the worst one after a hundred steps and `guard` classes an unexpected
   * throw the way a decode does.
   */
  const run = <T>(work: () => T): T => {
    const previous = session;
    session = {
      // The defer gate, not a claim that this is a scan: `false` would turn
      // every tolerated fault into a refusal.
      scanning: true,
      deferred,
      textBudget: { remaining: 0 },
      ordinal: 0,
      payloads: new Map(),
      blocks: [],
    };
    try {
      return guard(() => {
        const out = work();
        deferred = session?.deferred;
        return out;
      });
    } finally {
      session = previous;
    }
  };
  if (containerInfo !== undefined) {
    run(() => {
      // The scan reported offsets, not an element, so the frame the range starts
      // under is rebuilt by the parser itself: one token of the body — the
      // container's opening tag — through a throwaway stack. A second attribute
      // reader would be a second grammar, and the attributes decide whether the
      // container is structural at all.
      const opened: ParseState = { pos: containerInfo.start, count: 0, stack: [root] };
      const result = parseStep(html, opened, { build: true, stopAfter: 1 });
      if (
        result.done ||
        opened.pos !== containerInfo.openEnd ||
        opened.stack.length !== 2 ||
        typeof root.children[0] === "string"
      )
        // The scan accepted a container the parser cannot open the same way:
        // the two modes disagree about the body, not the document.
        fail("internal_failure");
      // Parsed from the container's own offset in the full body, so the built
      // element's `start` and `open` are already absolute and exact.
      state.stack.push(root.children[0] as Element);
      // This is a budgeted parse of the body's first token, so it counts as one.
      steps++;
    });
  }
  let consumed = 0;
  while (consumed < total) {
    const budget = Math.min(stepTokens, total - consumed);
    const before = state.count;
    run(() => {
      const result = parseStep(html, state, { build: true, stopAfter: budget });
      // Running out of body before the budget is a disagreement: the scan
      // counted tokens the parser cannot reach. Without this the loop would
      // spin forever on a step that makes no progress.
      if (result.done && state.count - before < budget) fail("internal_failure");
    });
    consumed += state.count - before;
    steps++;
  }
  const nodes = containerInfo === undefined ? root.children : (state.stack[1] as Element).children;
  run(() => {
    // The scan's end and depth are the contract: consuming the range's tokens
    // has to land exactly where the next range begins, with no element of this
    // range left open. Anything else is the scan and the parse disagreeing.
    if (state.pos !== last.end || state.stack.length !== depth) fail("internal_failure");
  });
  return { nodes, count: state.count, deferred, steps };
}

/** A body may only end with every element it opened closed. */
function finishParse(state: ParseState): void {
  if (state.stack.length !== 1) fail("unclosed_element");
}
function parseHtml(html: string): HtmlNode[] {
  clean(html);
  const root: Element = {
    tag: "root",
    attrs: {},
    children: [],
    raw: "",
    open: "",
    start: 0,
    unsupported: false,
  };
  const state: ParseState = { pos: 0, count: 0, stack: [root] };
  parseStep(html, state, { build: true, stopAfter: Number.POSITIVE_INFINITY });
  finishParse(state);
  return root.children;
}
/** Fail-closed preflight for legacy writers that cannot retain rich-list titles. */
export function hasNonemptyNativeTaskListTitle(html: string): boolean {
  const visit = (nodes: HtmlNode[]): boolean =>
    nodes.some((node) => {
      if (typeof node === "string") return false;
      return (
        ((node.tag === "ul" || node.tag === "ol") &&
          (node.attrs.class ?? "")
            .split(/\s+/)
            .some((token) => ["checklist", "simple-checklist"].includes(token)) &&
          node.attrs["data-title"] !== undefined &&
          node.attrs["data-title"]!.length > 0) ||
        visit(node.children)
      );
    });
  return visit(parseHtml(html));
}
// Internal signal: syntactically safe but not representable without data loss.
class Preserve extends Error {}
function preserve(): never {
  throw new Preserve();
}
/**
 * Check the attribute values this tag's decoding actually interprets. The
 * parser has already refused active or unsupported attribute names; accepted
 * inert decoration that the model does not read is ignored.
 */
function attrs(n: Element, meaningful: Record<string, string | RegExp> = {}): void {
  for (const [key, value] of Object.entries(n.attrs)) {
    if ((n.tag === "p" && key === "id") || key === "style" || key === "dir") preserve();
    const rule = meaningful[key];
    if (rule === undefined) continue;
    if (typeof rule === "string" ? rule !== value : !rule.test(value)) preserve();
  }
}
/**
 * Reject ANY attribute on an element whose canonical form carries none.
 *
 * Used for inline marks and table cells. Dropping an attribute from either
 * would be a silent downgrade, so the containing block stays opaque.
 */
function attrsStrict(n: Element): void {
  if (Object.keys(n.attrs).length > 0) preserve();
}
function elements(nodes: HtmlNode[]): Element[] {
  return nodes.flatMap((n) => {
    if (typeof n !== "string") return [n];
    if (n.trim()) preserve();
    return [];
  });
}
function canonicalMarks(marks: readonly NoteInlineMark[]): NoteInlineMark[] {
  const order = ["bold", "italic", "underline", "strike", "link", "code"];
  return [...marks].sort(
    (a, b) =>
      order.indexOf(typeof a === "string" ? a : a.type) -
      order.indexOf(typeof b === "string" ? b : b.type),
  );
}
function canonicalRuns(inlines: readonly NoteInline[]): NoteInline[] {
  const runs: NoteInline[] = [];
  for (const run of inlines) {
    let marks = canonicalMarks(run.marks ?? []);
    const keys = marks.map((m) => (typeof m === "string" ? m : m.type));
    if (new Set(keys).size !== keys.length) {
      // Deferred in a decode: keep the first of each mark so the document
      // stays valid and the scan reaches the validator's bounds.
      defer("duplicate_mark");
      marks = marks.filter((_, i) => keys.indexOf(keys[i]!) === i);
    }
    if (!run.text) continue;
    const last = runs.at(-1);
    if (last && JSON.stringify(last.marks ?? []) === JSON.stringify(marks))
      runs[runs.length - 1] = { ...last, text: last.text + run.text };
    else runs.push(marks.length ? { text: run.text, marks } : { text: run.text });
  }
  return runs;
}
function inline(nodes: HtmlNode[], marks: NoteInlineMark[] = []): NoteInline[] {
  const out: NoteInline[] = [];
  const markTags: Record<string, string> = {
    strong: "bold",
    b: "bold",
    em: "italic",
    i: "italic",
    u: "underline",
    s: "strike",
    strike: "strike",
    del: "strike",
    code: "code",
  };
  for (const n of nodes) {
    if (typeof n === "string") {
      if (n) out.push(marks.length ? { text: n, marks } : { text: n });
      continue;
    }
    if (n.tag === "br") {
      // A line break carries no attributes in the canonical model, so any
      // attribute would be silently dropped: preserve the containing block.
      attrsStrict(n);
      out.push(marks.length ? { text: "\n", marks } : { text: "\n" });
      continue;
    }
    let mark: NoteInlineMark;
    if (n.tag === "a") {
      // A link's canonical form carries exactly one attribute.  Anything else
      // cannot be expressed, so preserve the containing block rather than drop
      // it silently.
      if (Object.keys(n.attrs).some((key) => key !== "href")) preserve();
      if (!n.attrs.href) preserve();
      mark = { type: "link", href: url(n.attrs.href) };
    } else {
      attrsStrict(n);
      mark = markTags[n.tag] ?? preserve();
    }
    out.push(...inline(n.children, [...marks, mark]));
  }
  return canonicalRuns(out);
}
function textOnly(n: Element): string {
  attrsStrict(n);
  if (n.children.length === 1 && typeof n.children[0] === "object" && n.children[0].tag === "p")
    return textOnly(n.children[0]);
  if (n.children.some((c) => typeof c !== "string")) preserve();
  return n.children.join("");
}
function listKind(n: Element): NotesnookListKind | undefined {
  if (n.tag !== "ul") return undefined;
  if (n.attrs.class === "simple-checklist") return "simple-checklist";
  if (n.attrs.class === "checklist") return "task-list";
  return undefined;
}
function taskItems(n: Element, kind: NotesnookListKind, allowTitle = false): NoteTaskItem[] {
  attrs(n, {
    class: kind === "task-list" ? "checklist" : "simple-checklist",
    ...(allowTitle ? { "data-title": /.*/ } : {}),
  });
  if (!allowTitle && n.attrs["data-title"] !== undefined) preserve();
  return elements(n.children).map((li) => {
    if (li.tag !== "li") preserve();
    const itemClass = kind === "task-list" ? "checklist--item" : "simple-checklist--item";
    attrs(li, { class: /^[a-z -]+$/ });
    const classes = (li.attrs.class ?? "").split(/\s+/).filter(Boolean);
    if (
      !classes.includes(itemClass) ||
      classes.some((c) => ![itemClass, "checked", "checked--item"].includes(c))
    )
      preserve();
    const kids = elements(li.children);
    const p = kids[0];
    if (!p || p.tag !== "p" || kids.length > 2) preserve();
    attrs(p);
    const nested = kids[1];
    if (nested && listKind(nested) !== kind) preserve();
    return {
      checked: classes.includes("checked") || classes.includes("checked--item"),
      inlines: inline(p.children),
      children: nested ? taskItems(nested, kind) : [],
    };
  });
}
// Property insertion order is not a semantic edit. Empty optional marks and
// adjacent identical runs are normalized by native decoding.
function fingerprint(value: unknown): string {
  function normalized(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(normalized);
    if (!v || typeof v !== "object") return v;
    const r = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(r)
        .sort()
        .filter((k) => r[k] !== undefined)
        .map((k) => [k, normalized(r[k])]),
    );
  }
  return JSON.stringify(normalized(value));
}
/**
 * Private decode record of one block: its source bytes and structural identity.
 * Held only in the decode context, never in the document or on the wire.
 */
interface BlockRecord {
  readonly raw: string;
  /**
   * Opening-tag bytes. Emitted only for a container identified as this same
   * instance: one that holds preserved regions and whose anchor chain names
   * this record, or one whose whole block matched exactly and is echoed raw.
   */
  readonly open: string;
  readonly type: NoteBlock["type"];
  readonly variant: string | undefined;
  /** True when this block is, or contains, a preserved region. */
  readonly holdsRegion: boolean;
  readonly canon: string;
  readonly digest: string;
  readonly children: readonly BlockRecord[];
}
interface PrivateContext {
  binding: string;
  original: NotesnookStoredContent;
  /** The document container's original opening tag, when the note had one. */
  container: string | undefined;
  baseline: string;
  refs: string[];
  payloads: Map<string, string>;
  blocks: readonly BlockRecord[];
}
const contexts = new WeakMap<NativeNoteContext, PrivateContext>();
const digestOf = (canon: string): string => createHash("sha256").update(canon).digest("hex");
const variantOf = (b: NoteBlock): string | undefined =>
  b.type === "callout" ? b.variant : undefined;
const holdsRegion = (b: NoteBlock): boolean =>
  b.type === "opaque" ||
  ((b.type === "blockquote" || b.type === "callout") && b.blocks.some(holdsRegion));
/** Containers that can hold blocks, keyed by type and variant. */
function containerKey(b: NoteBlock): string | undefined {
  return b.type === "blockquote" ||
    b.type === "callout" ||
    b.type === "bullet-list" ||
    b.type === "ordered-list"
    ? `${b.type}:${variantOf(b) ?? ""}`
    : undefined;
}
/**
 * Preserved regions are anchored by document order, not position: each token
 * once, in order, inside the same chain of containers. Each link of the chain
 * is the container's type, variant and its ordinal among the same-type,
 * same-variant siblings before it, so a region cannot hop between two
 * look-alike containers.
 *
 * First-release limitation (plan-owner ruling): the ordinal is positional, so
 * inserting or deleting a same-type, same-variant container BEFORE an anchored
 * container shifts that container's ordinal and refuses the edit. A container
 * of a different type, or of the same type with a different variant, does not
 * count toward the ordinal and stays accepted.
 */
function references(doc: NoteDocumentV1): string[] {
  const refs: string[] = [];
  const tokens = new Set<string>();
  function walk(blocks: readonly NoteBlock[], chain: string): void {
    const seen = new Map<string, number>();
    const link = (b: NoteBlock): string => {
      const key = containerKey(b)!;
      const ordinal = seen.get(key) ?? 0;
      seen.set(key, ordinal + 1);
      return `${chain}/${key}#${ordinal}`;
    };
    for (const b of blocks) {
      if (b.type === "opaque") {
        if (tokens.has(b.sentinel.token)) fail("duplicate_opaque_token");
        tokens.add(b.sentinel.token);
        refs.push(
          JSON.stringify([
            chain,
            b.nodeType,
            b.sentinel.version,
            b.sentinel.source,
            b.sentinel.token,
            b.text,
          ]),
        );
      }
      if (b.type === "callout" || b.type === "blockquote") walk(b.blocks, link(b));
      if (b.type === "bullet-list" || b.type === "ordered-list") {
        const next = link(b);
        for (const item of b.items) walk(item.blocks ?? [], next);
      }
    }
  }
  walk(doc.blocks, "");
  return refs;
}
/** Beyond this many cells the quadratic table is skipped and the middle is rebuilt. */
const MAX_ALIGN_CELLS = 4_000_000;
interface Aligned {
  readonly record: BlockRecord;
  /** True when the edited block equals the original, so its bytes are echoed. */
  readonly exact: boolean;
}
/**
 * Match an edited block list against the original in order: a longest common
 * subsequence over fingerprints, confirmed by structural equality, one original
 * per edited block at most. An edited container holding preserved regions is
 * additionally identified with its original by ordinal, so edits inside it keep
 * its opening tag and unchanged children.
 */
function align(
  blocks: readonly NoteBlock[],
  records: readonly BlockRecord[],
): (Aligned | undefined)[] {
  const canon = blocks.map(fingerprint);
  const digest = canon.map(digestOf);
  const same = (i: number, j: number): boolean =>
    digest[i] === records[j]!.digest && canon[i] === records[j]!.canon;
  const n = blocks.length;
  const m = records.length;
  const pairs: [number, number][] = [];
  let head = 0;
  while (head < n && head < m && same(head, head)) pairs.push([head, head++]);
  let tail = 0;
  while (tail < n - head && tail < m - head && same(n - 1 - tail, m - 1 - tail)) tail++;
  const rows = n - head - tail;
  const cols = m - head - tail;
  if (rows > 0 && cols > 0 && rows * cols <= MAX_ALIGN_CELLS) {
    // lcs[i][j]: length of the longest common subsequence of the suffixes.
    const width = cols + 1;
    const lcs = new Uint32Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i--)
      for (let j = cols - 1; j >= 0; j--)
        lcs[i * width + j] = same(head + i, head + j)
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    // Walking forward and taking every equal pair keeps the earliest copy.
    for (let i = 0, j = 0; i < rows && j < cols; ) {
      if (same(head + i, head + j)) pairs.push([head + i++, head + j++]);
      else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) i++;
      else j++;
    }
  }
  for (let k = 0; k < tail; k++) pairs.push([n - tail + k, m - tail + k]);
  const plan: (Aligned | undefined)[] = new Array<Aligned | undefined>(n).fill(undefined);
  for (const [i, j] of pairs) plan[i] = { record: records[j]!, exact: true };
  // Bytes are never borrowed by guessing. An edited container that is not an
  // exact match takes its original opening tag only if it holds preserved
  // regions and its ordinal among same-type, same-variant siblings names an
  // original that holds regions too; `references` has already proven that the
  // regions inside sit at the same anchor chain. Anything else, including a
  // delete-and-insert in a gap, is rebuilt with the canonical tag, so editing a
  // container without regions drops its tolerated attributes (accepted).
  const used = new Set(pairs.map(([, j]) => records[j]!));
  const ordinals = new Map<string, number>();
  blocks.forEach((b, i) => {
    if (b.type !== "blockquote" && b.type !== "callout") return;
    const key = containerKey(b)!;
    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    if (plan[i] || !holdsRegion(b)) return;
    const record = records.filter((r) => `${r.type}:${r.variant ?? ""}` === key)[ordinal];
    if (!record?.holdsRegion || used.has(record)) return;
    used.add(record);
    plan[i] = { record, exact: false };
  });
  return plan;
}
/** What a derived text costs on the wire: escaped into the directive, then JSON-encoded again. */
function opaqueTextCharge(text: string): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(text)), "utf8");
}

/**
 * Readable Markdown for a preserved region, bounded by the wire budget.
 *
 * The bytes are rendered by the read-only HTML renderer, which never executes
 * or fetches anything, and then clamped to whichever is smaller: the per-block
 * cap the editor document admits, or the budget the caller has left. Both are
 * measured as they cost on the wire — the text is escaped into the directive and
 * the whole body is JSON-encoded again in the response — so a budget of N is a
 * promise about the frame, not about raw bytes. Clamping keeps the decoder's
 * output a document its own validator accepts; an unbounded rendering of a large
 * region would otherwise fail validation, turning preserving into a refusal.
 *
 * The clamp is on a code-point boundary, so the text stays valid UTF-8, and it
 * ends with an ellipsis so a reader can tell the text is incomplete.
 */
export function readableOpaqueText(
  raw: string,
  wireBudget = opaqueTextCharge("x".repeat(MAX_NOTE_DOCUMENT_OPAQUE_TEXT_BYTES)),
): string | undefined {
  // Rendering costs time; below this floor no useful prefix can fit anyway.
  if (wireBudget < 68) return undefined;
  let rendered: string;
  try {
    rendered = noteHtmlReadonlyMarkdown(raw);
  } catch {
    // The read-only renderer has its own bounds and tokenizer, so it can refuse
    // bytes the native parser preserved. A refusal here means the region stays
    // reference-only: it must not turn preserving into a decode failure.
    return undefined;
  }
  // A region that renders to nothing carries no text at all: an empty
  // `text=""` would claim a readability it does not add.
  if (rendered.length === 0) return undefined;
  const fits = (value: string): boolean =>
    Buffer.byteLength(value, "utf8") <= MAX_NOTE_DOCUMENT_OPAQUE_TEXT_BYTES &&
    opaqueTextCharge(value) <= wireBudget;
  if (fits(rendered)) return rendered;
  // Leave room for a marker, so the reader can tell the text is incomplete.
  const marker = "\u2026";
  const characters = [...rendered];
  let low = 0;
  let high = characters.length;
  // The largest prefix whose charge, with the marker, still fits.
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(characters.slice(0, mid).join("") + marker)) low = mid;
    else high = mid - 1;
  }
  // Below this floor the clamp would mint a stub ("#…") that helps no reader,
  // so the region keeps its reference and carries no text.
  if (low < 64) return undefined;
  return characters.slice(0, low).join("") + marker;
}

const MARKDOWN_LIMIT_ERRORS: ReadonlySet<NoteDocumentErrorCode> = new Set([
  "oversize_document",
  "oversize_block",
  "oversize_inline",
  "oversize_sentinel",
  "depth_exceeded",
]);

/**
 * Text the Markdown grammar represents by construction.
 *
 * Deliberately tiny: only printable ASCII, starting and ending with something
 * that is not whitespace, and containing nothing Markdown can read as syntax.
 * Any other text - any JS whitespace (a paragraph line starting with it is
 * refused by the parser, and U+2028/U+2029 break a heading line), any
 * non-ASCII, any Markdown-significant character, any mark, any line break -
 * runs the full round-trip probe. Being wrong here loses data, so the answer
 * is "trivial" only when it is obvious.
 */
const TRIVIAL_TEXT = /^[A-Za-z0-9](?:[A-Za-z0-9 .,;:'"()?!]*[A-Za-z0-9.,;:'"()?!])?$/;

function isTrivialText(text: string): boolean {
  if (!TRIVIAL_TEXT.test(text)) return false;
  // A digit run followed by an ordered-list marker begins a list block.
  if (/^\d{1,9}[.)] /.test(text)) return false;
  return true;
}

/**
 * Shapes the Markdown grammar represents by construction, so the per-block
 * round-trip probe can be skipped.
 *
 * Only a plain paragraph or heading is listed, with at least one inline, no
 * marks, and every run trivial ({@link isTrivialText}). Anything richer still
 * runs the probe.
 */
function isTriviallyRepresentable(block: NoteBlock): boolean {
  if (block.type !== "paragraph" && block.type !== "heading") return false;
  if (block.inlines.length === 0) return false;
  return block.inlines.every(
    (run) => (run.marks === undefined || run.marks.length === 0) && isTrivialText(run.text),
  );
}

/**
 * A native block is only modelled when the public Markdown interchange can
 * represent it losslessly. A safe native shape outside that grammar stays as
 * one opaque reference instead of making the whole note fall back.
 *
 * Only an emission or round-trip refusal is a representability verdict about
 * this block: those stages are the codec saying it cannot spell what it was
 * given. A validation or reference refusal is the codec disagreeing with the
 * document model itself, which a preserved block must not paper over — the
 * block stays typed and the note-level serializer refuses the note, so the
 * fallback is reported rather than silently converted. Size and depth codes are
 * never demoted either: a Markdown-side limit refusal leaves the block typed and
 * surfaces as a note-level serializer fallback, not a silent rewrite. The
 * decoder's own bounded opaque-text retry is a different mechanism, triggered
 * only by a native `document_bounds_exceeded`.
 */
function preserveIfMarkdownUnrepresentable(block: NoteBlock): void {
  if (isTriviallyRepresentable(block)) return;
  try {
    serializeNoteDocumentMarkdown({ version: 1, blocks: [block] });
  } catch (error) {
    if (!isNoteDocumentError(error)) throw error;
    if (MARKDOWN_LIMIT_ERRORS.has(error.code)) return;
    if (
      error.serializationStage === "markdown_emission" ||
      error.serializationStage === "round_trip"
    )
      preserve();
  }
}

/**
 * A payload map whose ordinal starts at a carried base.
 *
 * A span job starts mid-document, so its first mint must see the same
 * `payloads.size` the whole decode would have seen there. The map holds only
 * this span's entries; the base is the carried ordinal, so no prefix copy is
 * needed and `size` stays equal to the session ordinal at every mint.
 */
class OrdinalPayloads extends Map<string, string> {
  constructor(private readonly base: number) {
    super();
  }
  override get size(): number {
    return this.base + super.size;
  }
}

function decodeBlocks(
  nodes: HtmlNode[],
  payloads: Map<string, string>,
  binding: string,
  topLevel: boolean,
  records: BlockRecord[],
  textBudget: { remaining: number },
  mintText: boolean,
): NoteBlock[] {
  return elements(nodes).map((n) => {
    const children: BlockRecord[] = [];
    try {
      if (containsUnsupportedMarkup(n)) preserve();
      const block = decodeBlock(n, payloads, binding, topLevel, children, textBudget, mintText);
      preserveIfMarkdownUnrepresentable(block);
      const canon = fingerprint(block);
      records.push({
        raw: n.raw,
        open: n.open,
        type: block.type,
        variant: variantOf(block),
        holdsRegion: holdsRegion(block),
        canon,
        digest: digestOf(canon),
        children,
      });
      return block;
    } catch (error) {
      if (!(error instanceof Preserve)) throw error;
      // Deterministic, revision-bound, position-mixed token. The operator
      // preimage contract spans two independent decodes of the same stored
      // content: one mints the Markdown, a later one validates it. A random
      // token could never be re-derived by the second decode, while a token
      // that omitted the binding could be replayed from an older revision.
      // The session ordinal is the traversal index; a span that starts
      // mid-document seeds it instead of copying the whole map, and the map's
      // size is kept equal to it so the whole decode's two views cannot drift.
      const active = session;
      if (active === undefined) fail("internal_failure");
      const ordinal = active.ordinal;
      if (ordinal !== payloads.size) fail("internal_failure");
      const token = createHmac("sha256", placeholderKey)
        .update(JSON.stringify([binding, ordinal, n.raw]))
        .digest("hex")
        .slice(0, 36);
      payloads.set(token, n.raw);
      active.ordinal = ordinal + 1;
      // `readableOpaqueText` clamps against the budget it is given, measured as
      // the text costs on the wire, so a minted value already fits the budget.
      const text = mintText ? readableOpaqueText(n.raw, textBudget.remaining) : undefined;
      if (text !== undefined) textBudget.remaining -= opaqueTextCharge(text);
      const block: NoteBlock = {
        type: "opaque",
        nodeType: n.tag,
        ...(text === undefined ? {} : { text }),
        sentinel: { version: 1, source: "native-html", token },
      };
      const canon = fingerprint(block);
      records.push({
        raw: n.raw,
        open: n.open,
        type: "opaque",
        variant: undefined,
        holdsRegion: true,
        canon,
        digest: digestOf(canon),
        children: [],
      });
      return block;
    }
  });
}
function containsUnsupportedMarkup(n: Element): boolean {
  return (
    n.unsupported ||
    n.children.some((child) => typeof child !== "string" && containsUnsupportedMarkup(child))
  );
}
function decodeBlock(
  n: Element,
  payloads: Map<string, string>,
  binding: string,
  topLevel: boolean,
  children: BlockRecord[],
  textBudget: { remaining: number },
  mintText: boolean,
): NoteBlock {
  if (n.tag === "hr") {
    const canonicalStyle =
      "display:block;border:0;border-top:1px solid currentColor;height:0;margin:1em 0";
    if (
      Object.keys(n.attrs).some((key) => key !== "style") ||
      n.attrs.style !== canonicalStyle ||
      n.children.length !== 0
    )
      preserve();
    return { type: "horizontal-rule" };
  }
  if (n.tag === "p" || /^h[1-3]$/.test(n.tag)) {
    attrs(n);
    const inlines = inline(n.children);
    return n.tag === "p"
      ? { type: "paragraph", inlines }
      : { type: "heading", level: Number(n.tag[1]) as 1 | 2 | 3, inlines };
  }
  if (n.tag === "ul" || n.tag === "ol") {
    const kind = listKind(n);
    if (kind) {
      const title = n.attrs["data-title"];
      if (!topLevel && title !== undefined && title.length > 0) preserve();
      if (title !== undefined && kind !== "task-list") preserve();
      const items = taskItems(n, kind, true);
      return {
        type: "task-list",
        kind,
        items,
        ...(title === undefined || title.length === 0 ? {} : { title }),
      };
    }
    // A class naming a checklist kind but not exactly one cannot be represented
    // faithfully: preserving its item states as ordinary bullets would lose
    // meaning. Decorative classes that contain no checklist token are ignored.
    const classes = (n.attrs.class ?? "").split(/\s+/).filter(Boolean);
    if (classes.includes("checklist") || classes.includes("simple-checklist")) preserve();
    // Numbering data has no representation in the document model.
    if (n.attrs.start !== undefined || n.attrs.reversed !== undefined) preserve();
    if (n.attrs["data-title"] !== undefined) preserve();
    attrs(n);
    const items = elements(n.children).map((li) => {
      if (li.tag !== "li") preserve();
      attrs(li);
      const first = li.children[0];
      if (typeof first === "object" && first.tag === "p") {
        attrs(first);
        // The Markdown writer rejects every ordinary-list item continuation
        // (`item.blocks`), so preserve the containing list opaquely instead of
        // admitting a decoded child the interchange cannot serialize. This
        // covers HR and all other recursive continuation shapes without
        // widening ordinary-list Markdown support.
        if (li.children.slice(1).some((child) => typeof child !== "string" || child.trim() !== ""))
          preserve();
        return { inlines: inline(first.children) };
      }
      // Legacy writer emits bare inline list labels.
      return { inlines: inline(li.children) };
    });
    return { type: n.tag === "ul" ? "bullet-list" : "ordered-list", items };
  }
  if (n.tag === "blockquote") {
    attrs(n);
    return {
      type: "blockquote",
      blocks: decodeBlocks(n.children, payloads, binding, false, children, textBudget, mintText),
    };
  }
  if (n.tag === "pre") {
    attrs(n);
    const kids = elements(n.children);
    const code = kids[0];
    if (kids.length !== 1 || code?.tag !== "code") preserve();
    attrs(code, { class: /^language-[A-Za-z0-9_+-]+$/ });
    if (code.children.some((c) => typeof c !== "string")) preserve();
    const language = code.attrs.class?.slice(9);
    return { type: "code-block", text: code.children.join(""), ...(language ? { language } : {}) };
  }
  if (n.tag === "table") {
    attrs(n);
    const groups = elements(n.children);
    let rows: Element[] = [];
    for (const group of groups) {
      if (group.tag === "tr") rows.push(group);
      else if (["thead", "tbody"].includes(group.tag)) {
        attrs(group);
        rows.push(...elements(group.children));
      } else preserve();
    }
    if (!rows.length) preserve();
    const cells = rows.map((row, i) => {
      if (row.tag !== "tr") preserve();
      attrs(row);
      return elements(row.children).map((cell) => {
        if (cell.tag !== (i === 0 ? "th" : "td")) preserve();
        return textOnly(cell);
      });
    });
    const columns = cells[0]!;
    if (!columns.length || cells.some((row) => row.length !== columns.length)) preserve();
    return { type: "table", columns, rows: cells.slice(1) };
  }
  if (n.tag === "div" && n.attrs["data-type"] === "callout") {
    attrs(n, { "data-type": "callout", "data-variant": /^(info|warning|success|danger)$/ });
    const variant = n.attrs["data-variant"];
    if (!variant) preserve();
    return {
      type: "callout",
      variant: variant as "info" | "warning" | "success" | "danger",
      blocks: decodeBlocks(n.children, payloads, binding, false, children, textBudget, mintText),
    };
  }
  return preserve();
}
/**
 * Split the document body into consecutive spans of whole top-level nodes.
 *
 * Order is preserved and nothing is dropped, so the concatenation of the spans
 * is the original list. A span boundary is a scheduling decision only: decoding
 * span by span must produce exactly what a single pass produces.
 */
function spanTopLevel(content: HtmlNode[], spanNodes: number | undefined): HtmlNode[][] {
  // A size that is not a positive safe integer is not a boundary request: NaN
  // compares false against everything, so an unchecked `<= 0` test would fall
  // through to the loop and slice the body away entirely.
  const size = spanNodes === undefined ? 0 : spanNodes;
  if (!Number.isSafeInteger(size) || size <= 0 || content.length <= size) return [content];
  const spans: HtmlNode[][] = [];
  for (let start = 0; start < content.length; start += size) {
    spans.push(content.slice(start, start + size));
  }
  return spans;
}

/** What a decode knows before it reads any body. */
interface DecodeInput {
  readonly key: string;
  readonly data: string;
  readonly original: NotesnookStoredContent;
}

/**
 * The envelope prologue every decode runs before it reads a body: the binding
 * key, the snapshot walk, and the stored content an unedited echo hands back.
 *
 * Shared with the chunked entry point so that the two cannot classify an
 * envelope, or a binding, differently from one another.
 */
function decodeInput(
  envelope: unknown,
  binding: NativeNoteBinding,
  maxBytes: number = MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES,
): DecodeInput {
  const key = bindingKey(binding, maxBytes);
  const r = record(snapshot(envelope, maxBytes), ["type", "data"]);
  if ((r.type !== "html" && r.type !== "tiptap") || typeof r.data !== "string")
    defer("envelope_shape");
  // A string body under an unknown type is still scanned as markup, so its
  // class is certified like any other; with no string body there is none.
  const data = typeof r.data === "string" ? r.data : "";
  const original = bounded({ type: r.type as NotesnookStoredContent["type"], data }, maxBytes);
  return { key, data, original };
}

/** One fold's document and the carried state a context keeps. */
interface Folded {
  readonly document: NoteDocumentV1;
  readonly payloads: Map<string, string>;
  readonly blocks: readonly BlockRecord[];
  /**
   * The opaque ordinal each top-level block started at, in document order. A
   * per-block retry reuses its entry so the block's tokens do not move.
   */
  readonly blockOrdinals: readonly number[];
}

/**
 * Fold consecutive spans of whole top-level nodes through the installed decode
 * session.
 *
 * This is the only decode path for blocks. The carried state — the text budget,
 * the minted payloads (whose `Map.size` is the opaque ordinal) and the per-block
 * records — is reset once here and accumulated across spans, so a span boundary
 * is a scheduling decision and nothing else. The caller supplies the spans; how
 * they were produced is not this function's concern, which is what lets the
 * whole parse and the range parse share it.
 *
 * One top-level node is folded at a time rather than one span at a time: the
 * walk, its order and every piece of carried state are unchanged, but the fold
 * also records where each block's opaque ordinals begin, which is what a
 * per-block retry needs to mint the same tokens again.
 */
function foldSpans(key: string, spans: readonly HtmlNode[][], mintText: boolean): Folded {
  const active = session!;
  active.textBudget.remaining = MAX_NOTE_DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES;
  active.ordinal = 0;
  active.payloads.clear();
  active.blocks.length = 0;
  const blocks: NoteBlock[] = [];
  const blockOrdinals: number[] = [];
  for (const span of spans) {
    for (const node of elements(span)) {
      // Pushed one at a time, not spread: `push(...blocks)` throws RangeError
      // past ~120k arguments, and #337 raises the node caps past that.
      blockOrdinals.push(active.ordinal);
      const [block] = decodeBlocks(
        [node],
        active.payloads,
        key,
        true,
        active.blocks,
        active.textBudget,
        mintText,
      );
      blocks.push(block!);
    }
  }
  const document: NoteDocumentV1 = { version: 1, blocks };
  return { document, payloads: active.payloads, blocks: active.blocks, blockOrdinals };
}

/** True when this top-level block alone violates the document validator's bounds. */
function failsOwnBounds(block: NoteBlock): boolean {
  try {
    validateNoteDocument({ version: 1, blocks: [block] });
    return false;
  } catch (error) {
    return isNoteDocumentError(error) && VALIDATOR_BOUND_CODES.has(error.code);
  }
}

/**
 * Re-fold only the top-level blocks at `offending` with readable text left out,
 * keeping every other block exactly as the first fold produced it.
 *
 * A re-decoded block keeps its place in the document and starts at the opaque
 * ordinal it started at in the first fold, so it mints the tokens that map
 * already holds and no other block's ordinal moves. `mintText` is false for the
 * re-decoded block only, so the shared text budget is neither reset nor charged
 * again and the blocks after it are never walked a second time.
 *
 * C4d-3a reuses this at span granularity: a span job already holds the node, so
 * it retries the offending block in place rather than carrying node bytes or a
 * starting ordinal across jobs.
 */
function retryBlocks(
  key: string,
  spans: readonly HtmlNode[][],
  first: Folded,
  offending: ReadonlySet<number>,
): Folded {
  if (offending.size === 0) return first;
  const nodes = spans.flatMap((span) => elements(span));
  const blocks = first.document.blocks.slice();
  const records = first.blocks.slice();
  for (const index of offending) {
    const node = nodes[index];
    if (node === undefined) continue;
    const start = first.blockOrdinals[index]!;
    // The carried ordinal is the whole prefix; the map only needs this block's
    // own mints, so it starts empty at `start` instead of copying every entry.
    session!.ordinal = start;
    const localPayloads = new OrdinalPayloads(start);
    const localRecords: BlockRecord[] = [];
    const [block] = decodeBlocks(
      [node],
      localPayloads,
      key,
      true,
      localRecords,
      { remaining: 0 },
      false,
    );
    blocks[index] = block!;
    records[index] = localRecords[0]!;
  }
  return {
    document: { version: 1, blocks },
    payloads: first.payloads,
    blocks: records,
    blockOrdinals: first.blockOrdinals,
  };
}

/**
 * Fold, validate, retry without readable text on a bound failure, and record the
 * context the serializer reads.
 *
 * Readable `text` is minted first, on the assumption that the note fits. A
 * container whose own byte cap is now reached by its children's text would make
 * `validated` reject a document the decoder itself produced. The retry is
 * per block, so a note whose text alone breaks one container keeps the readable
 * text of every other block: only the top-level blocks that fail their own
 * bounds are re-folded without text. Whole-document bounds still exist until C6,
 * so if the per-block retry still fails them the decode falls back to the
 * whole-document retry, which is what today's build does; that branch is
 * expected to become unreachable when C6 removes the document-wide bounds and
 * must be revisited then. The retry depends only on the input (the held spans
 * are re-folded, never re-read), so the read decode and the write decode still
 * agree. `retried` reports that the accepted document came from a retry, whether
 * per block or whole document.
 */
function finishDecode(
  key: string,
  spans: readonly HtmlNode[][],
  container: string | undefined,
  original: NotesnookStoredContent,
): {
  readonly document: NoteDocumentV1;
  readonly context: NativeNoteContext;
  readonly retried: boolean;
} {
  let built = foldSpans(key, spans, true);
  let retried = false;
  try {
    validated(built.document);
  } catch (error) {
    // Only a bound failure can be caused by the text itself: a container's
    // byte cap counts its children, and readable text makes children big.
    const boundExceeded =
      error instanceof NoteDocumentNativeError && error.reason === "document_bounds_exceeded";
    if (!boundExceeded) throw error;
    retried = true;
    const offending = new Set<number>();
    built.document.blocks.forEach((block, index) => {
      if (failsOwnBounds(block)) offending.add(index);
    });
    built = retryBlocks(key, spans, built, offending);
    try {
      validated(built.document);
    } catch (retryError) {
      // A document-wide bound is not any block's own, so no per-block retry can
      // clear it. Today's whole-document retry still can; keep it until C6
      // removes the document-wide bounds (then this branch should be
      // unreachable and must be revisited).
      const stillBounds =
        retryError instanceof NoteDocumentNativeError &&
        retryError.reason === "document_bounds_exceeded";
      if (!stillBounds) throw retryError;
      built = foldSpans(key, spans, false);
      validated(built.document);
    }
  }
  const { document, payloads, blocks } = built;
  const context: NativeNoteContext = Object.freeze({ version: 1 });
  contexts.set(context, {
    binding: key,
    original,
    container,
    baseline: fingerprint(document),
    refs: references(document),
    payloads,
    blocks,
  });
  return { document, context, retried };
}

/**
 * C4d-3a: the clone-safe state a span fold carries between jobs.
 *
 * Plain data only. READ needs the ordinal, not the payload bytes: an opaque
 * token is derived from the ordinal and the raw node, and the read path
 * serializes the document without ever resolving a token back to a payload.
 * `blockCount` and `blockBytes` are the two document-wide validator totals, so
 * the fold can apply them without holding every block. `deferred` is the worst
 * tolerated fault so far, in body order.
 */
export interface NativeFoldRecord {
  readonly ordinal: number;
  readonly textRemaining: number;
  readonly deferred: NativeFailureReason | undefined;
  readonly retried: boolean;
  readonly blockCount: number;
  readonly blockBytes: number;
  readonly preservedBlocks: number;
  readonly preservedTaskLists: number;
}

/** The record a decode starts with. */
export function createNativeFoldRecord(): NativeFoldRecord {
  return Object.freeze({
    ordinal: 0,
    textRemaining: MAX_NOTE_DOCUMENT_OPAQUE_TEXT_TOTAL_BYTES,
    deferred: undefined,
    retried: false,
    blockCount: 0,
    blockBytes: 0,
    preservedBlocks: 0,
    preservedTaskLists: 0,
  });
}

function withFoldRecord(
  record: NativeFoldRecord,
  changes: Partial<NativeFoldRecord>,
): NativeFoldRecord {
  return Object.freeze({ ...record, ...changes });
}

/**
 * Merge tolerated faults in body order: the scan's copy first, then each span's
 * by index, never by arrival. `severity` decides, and a tie keeps the earlier
 * copy, exactly as `defer` does inside one decode. The map is keyed by span
 * index, so a caller that received replies out of order still gets the
 * by-index answer.
 */
export function mergeNativeSpanFaults(
  scanDeferred: NativeFailureReason | undefined,
  spanDeferreds: ReadonlyMap<number, NativeFailureReason | undefined>,
): NativeFailureReason | undefined {
  let worst = scanDeferred;
  for (const index of [...spanDeferreds.keys()].sort((a, b) => a - b)) {
    const reason = spanDeferreds.get(index);
    if (reason !== undefined && (worst === undefined || severity(reason) > severity(worst)))
      worst = reason;
  }
  return worst;
}

function countPreservedFold(
  blocks: readonly NoteBlock[],
  acc: { blocks: number; lists: number },
): void {
  for (const block of blocks) {
    if (block.type === "opaque") {
      acc.blocks += 1;
      if (block.nodeType === "ul" || block.nodeType === "ol") acc.lists += 1;
      continue;
    }
    if (block.type === "blockquote" || block.type === "callout") {
      countPreservedFold(block.blocks, acc);
      continue;
    }
    if (block.type === "bullet-list" || block.type === "ordered-list") {
      for (const item of block.items) countPreservedFold(item.blocks ?? [], acc);
    }
  }
}

/** True only for a validator bound failure; any other refusal propagates. */
function blockFailsOwnBounds(block: NoteBlock): boolean {
  try {
    validateNoteDocument({ version: 1, blocks: [block] });
    return false;
  } catch (error) {
    if (isNoteDocumentError(error) && VALIDATOR_BOUND_CODES.has(error.code)) return true;
    throw error;
  }
}

/** One span's fold result. `markdown` is absent when the strict serializer refuses it. */
export interface NativeSpanFold {
  readonly blocks: readonly NoteBlock[];
  readonly markdown: string | undefined;
  readonly record: NativeFoldRecord;
  /** The range's own tolerated fault (including the container restatement). */
  readonly deferred: NativeFailureReason | undefined;
}

/**
 * Fold one span inside the installed carried session.
 *
 * The span job holds the nodes for its own span only. That is what lets the
 * per-block `mintText` retry stay local: a top-level block that fails its own
 * bounds is re-decoded here, at the ordinal it already started at, without
 * carrying its bytes or ordinal to another job.
 */
function foldSpanInSession(
  body: string,
  scan: NativeSpanScanResult,
  spanIndex: number,
  incoming: NativeFoldRecord,
  key: string,
): NativeSpanFold {
  const parsed = parseNativeRanges(body, scan, { from: spanIndex, to: spanIndex + 1 });
  mergeDeferred(parsed.deferred);
  const active = session!;
  const blocks: NoteBlock[] = [];
  let retried = incoming.retried;
  let boundFailure = false;
  for (const node of elements(parsed.nodes)) {
    const startOrdinal = active.ordinal;
    const [first] = decodeBlocks(
      [node],
      active.payloads,
      key,
      true,
      active.blocks,
      active.textBudget,
      true,
    );
    let block = first!;
    const afterFirst = active.ordinal;
    if (blockFailsOwnBounds(block)) {
      retried = true;
      // A fresh map whose ordinal starts where the block did; the first pass's
      // map already holds the tokens the retry will mint, so it is not copied.
      active.ordinal = startOrdinal;
      const localRecords: BlockRecord[] = [];
      const [retriedBlock] = decodeBlocks(
        [node],
        new OrdinalPayloads(startOrdinal),
        key,
        true,
        localRecords,
        { remaining: 0 },
        false,
      );
      active.ordinal = afterFirst;
      block = retriedBlock!;
      if (blockFailsOwnBounds(block)) boundFailure = true;
    }
    blocks.push(block);
  }
  let blockBytes = incoming.blockBytes;
  let preservedBlocks = incoming.preservedBlocks;
  let preservedTaskLists = incoming.preservedTaskLists;
  for (const block of blocks) {
    blockBytes += noteDocumentBlockBytes(block);
    const acc = { blocks: preservedBlocks, lists: preservedTaskLists };
    countPreservedFold([block], acc);
    preservedBlocks = acc.blocks;
    preservedTaskLists = acc.lists;
  }
  const blockCount = incoming.blockCount + blocks.length;
  // The whole decode validates the document after the fold. Its per-block
  // checks are applied above (and retried locally); these are its two
  // document-wide totals. A document-wide failure cannot be cleared by removing
  // one block's text, so it refuses here rather than re-running every span.
  if (
    boundFailure ||
    blockCount > MAX_NOTE_DOCUMENT_BLOCKS ||
    blockBytes > MAX_NOTE_DOCUMENT_BLOCKS * MAX_NOTE_DOCUMENT_BLOCK_BYTES
  )
    fail("document_bounds_exceeded");
  let markdown: string | undefined;
  try {
    markdown = serializeNoteDocumentMarkdown({ version: 1, blocks }).slice(
      NOTE_DOCUMENT_MARKDOWN_HEADER.length,
    );
  } catch {
    // The strict serializer's refusal is C4d-4's fallback decision; the fold
    // itself still returns the decoded blocks and the carried record.
    markdown = undefined;
  }
  return {
    blocks,
    markdown,
    deferred: parsed.deferred,
    record: withFoldRecord(incoming, {
      ordinal: active.ordinal,
      textRemaining: active.textBudget.remaining,
      deferred: active.deferred,
      retried,
      blockCount,
      blockBytes,
      preservedBlocks,
      preservedTaskLists,
    }),
  };
}

/**
 * Install a carried session for one span, fold it, then restore the outer
 * session. A worker job gets exactly this: incoming record in, outgoing record
 * out, no state left behind for the next span.
 */
function foldSpanCarried(
  body: string,
  scan: NativeSpanScanResult,
  spanIndex: number,
  incoming: NativeFoldRecord,
  binding: NativeNoteBinding,
): NativeSpanFold {
  const previous = session;
  const active: DecodeSession = {
    scanning: true,
    deferred: incoming.deferred,
    textBudget: { remaining: incoming.textRemaining },
    ordinal: incoming.ordinal,
    payloads: new OrdinalPayloads(incoming.ordinal),
    blocks: [],
  };
  session = active;
  try {
    return guard(() => {
      const key = bindingKey(binding, MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES);
      return foldSpanInSession(body, scan, spanIndex, incoming, key);
    });
  } finally {
    session = previous;
  }
}

/** Fold one span given its body, the scan, its index and the incoming record. */
export function foldNativeSpan(
  body: string,
  scan: NativeSpanScanResult,
  spanIndex: number,
  incoming: NativeFoldRecord,
  binding: NativeNoteBinding,
): NativeSpanFold {
  return foldSpanCarried(body, scan, spanIndex, incoming, binding);
}

/** What the span-by-span driver produces. */
export interface NativeSpanBySpanDecodeResult {
  readonly document: NoteDocumentV1;
  readonly record: NativeFoldRecord;
  readonly retried: boolean;
  /** Each span's own Markdown body, or undefined when the strict serializer refused it. */
  readonly pieces: readonly (string | undefined)[];
}

interface SpanBySpanOutcome {
  readonly document?: NoteDocumentV1;
  readonly record?: NativeFoldRecord;
  readonly retried: boolean;
  readonly pieces?: readonly (string | undefined)[];
  readonly reason?: NativeFailureReason;
  readonly scanned: boolean;
}

function spanBySpanOutcome(
  envelope: unknown,
  binding: NativeNoteBinding,
  options: NativeChunkedDecodeOptions,
): SpanBySpanOutcome {
  const { spanTokens, stepTokens = Number.POSITIVE_INFINITY } = options;
  if (
    stepTokens !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(stepTokens) || stepTokens <= 0)
  )
    throw new RangeError("a step must consume a positive whole number of tokens");
  let scannedSpans = false;
  try {
    const result = scanned(() => {
      const { data } = decodeInput(envelope, binding);
      const scan = startNativeSpanScan(data, spanTokens ?? 0);
      while (!scan.step(stepTokens));
      const found = scan.take();
      scannedSpans = true;
      mergeDeferred(found.deferred);
      if (found.container === undefined && !found.spans.length && data.trim())
        defer("document_without_blocks");
      const initial = withFoldRecord(createNativeFoldRecord(), {
        deferred: session?.deferred,
      });
      const blocks: NoteBlock[] = [];
      const pieces: Array<string | undefined> = [];
      const deferredBySpan = new Map<number, NativeFailureReason | undefined>();
      let record = initial;
      for (let index = 0; index < found.spans.length; index += 1) {
        const folded = foldSpanCarried(data, found, index, record, binding);
        for (const block of folded.blocks) blocks.push(block);
        pieces.push(folded.markdown);
        deferredBySpan.set(index, folded.deferred);
        record = folded.record;
      }
      const merged = mergeNativeSpanFaults(session?.deferred, deferredBySpan);
      record = withFoldRecord(record, { deferred: merged });
      // Put the body-order fault back into this decode's session, so its own
      // settle applies the same worst-first rule to it.
      mergeDeferred(merged);
      const document: NoteDocumentV1 = { version: 1, blocks };
      // The whole decode builds its context here; a duplicate token or a
      // reference refusal must refuse this path the same way.
      references(document);
      return { document, record, retried: record.retried, pieces };
    });
    return {
      document: result.document,
      record: result.record,
      retried: result.retried,
      pieces: result.pieces,
      scanned: true,
    };
  } catch (error) {
    if (!(error instanceof NoteDocumentNativeError)) throw error;
    return { reason: error.reason, scanned: scannedSpans, retried: false };
  }
}

/**
 * C4d-3a: fold a scanned body one span at a time through the carried record.
 *
 * No worker and no production caller. The result must equal
 * `decodeNoteDocumentNativeChunked` and `decodeNoteDocumentNative` for the
 * document, the strict Markdown, the refusal reason and `retried`. The one
 * deliberate difference is the legacy step-5 whole-document retry: this path
 * refuses from the aggregate instead of re-folding every span with text off.
 * It can only matter in the step-5-rescue case, which is unreachable at today's
 * constants; the 4,097-block case refuses identically.
 */
export function decodeNoteDocumentNativeBySpan(
  envelope: unknown,
  binding: NativeNoteBinding,
  options: NativeChunkedDecodeOptions = {},
): NativeSpanBySpanDecodeResult {
  const outcome = spanBySpanOutcome(envelope, binding, options);
  if (outcome.reason !== undefined) throw new NoteDocumentNativeError(outcome.reason);
  return Object.freeze({
    document: outcome.document!,
    record: outcome.record!,
    retried: outcome.retried,
    pieces: outcome.pieces!,
  });
}

/**
 * C4d-3b: the scan half of `decodeNoteDocumentNativeBySpan`, as one job.
 *
 * The envelope and binding prologue plus the scan run under a decode session so
 * a fault either tolerates is carried in the result instead of settling: the
 * span jobs that follow still have block work that can refuse more severely,
 * and the host merges this fault first. Unlike `scanned`, nothing settles here.
 *
 * The body is not returned. The caller that handed the envelope over already
 * holds the row it came from and cuts the span jobs out of it; echoing it back
 * would put the whole body on the wire a second time.
 */
export function scanNoteDocumentNativeBySpan(
  envelope: unknown,
  binding: NativeNoteBinding,
  options: NativeChunkedDecodeOptions = {},
): NativeSpanScanResult {
  const { spanTokens, stepTokens = Number.POSITIVE_INFINITY } = options;
  // Same caller-error rule as the scan and the range parse: a zero step is a
  // deliberate slicing request that could not consume a token.
  if (
    stepTokens !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(stepTokens) || stepTokens <= 0)
  )
    throw new RangeError("a step must consume a positive whole number of tokens");
  const previous = session;
  const active: DecodeSession = {
    scanning: true,
    deferred: undefined,
    textBudget: { remaining: 0 },
    ordinal: 0,
    payloads: new Map(),
    blocks: [],
  };
  session = active;
  try {
    return guard(() => {
      const { data } = decodeInput(envelope, binding);
      const scan = startNativeSpanScan(data, spanTokens ?? 0);
      while (!scan.step(stepTokens));
      const found = scan.take();
      // The scan hands its tolerated fault on rather than settling it; this
      // session carries the prologue's faults beside it, exactly as the
      // by-span driver's initial record does.
      mergeDeferred(found.deferred);
      if (found.container === undefined && !found.spans.length && data.trim())
        defer("document_without_blocks");
      return { ...found, deferred: active.deferred };
    });
  } finally {
    session = previous;
  }
}

export function decodeNoteDocumentNative(
  envelope: unknown,
  binding: NativeNoteBinding,
  /**
   * How many top-level nodes (including whitespace text nodes) go into one fold
   * step. Omitted, `undefined` or a value that is not a positive safe integer
   * means the whole document is a single span, which is what every production
   * caller gets today; this exists so tests can prove the fold, and C4 takes
   * explicit boundaries instead. A scheduling size is never a refusal: every
   * valid value decodes the same document.
   */
  spanNodes?: number,
  /**
   * Input bound for this decode. Omitted, the read path's
   * `MAX_NOTE_DOCUMENT_NATIVE_DECODE_BYTES`. A write path that must decode the
   * stored row it is replacing passes its transport-sized bound here; this is
   * a memory bound for a buffer that must exist whole, not a note-size rule.
   */
  maxDecodeBytes?: number,
): { readonly document: NoteDocumentV1; readonly context: NativeNoteContext } {
  return scanned(() => {
    const { key, data, original } = decodeInput(envelope, binding, maxDecodeBytes);
    const roots = elements(parseHtml(data));
    if (!roots.length && data.trim()) defer("document_without_blocks");
    let content: HtmlNode[] = roots;
    let container: string | undefined;
    // The document container is structural. Its accepted presentation and data
    // attributes do not alter its content, so decode its children as the root.
    // Its opening tag is kept so a rewrite can emit the same bytes.
    if (
      roots.length === 1 &&
      roots[0]!.tag === "div" &&
      roots[0]!.attrs["data-type"] === "document" &&
      roots[0]!.attrs.dir === undefined
    ) {
      content = roots[0]!.children;
      container = roots[0]!.open;
    }
    const { document, context } = finishDecode(
      key,
      spanTopLevel(content, spanNodes),
      container,
      original,
    );
    return Object.freeze({ document, context });
  });
}

/** How the chunked decode schedules its own work. Neither option is a refusal of a body. */
export interface NativeChunkedDecodeOptions {
  /**
   * Scan budget in tokens. Omitted, zero or non-positive means one span: a scan
   * budget is a scheduling quantity, and a caller that computes zero has merely
   * failed to cap anything.
   */
  readonly spanTokens?: number;
  /**
   * Tokens one scan step may consume before the scan yields; omitted means one
   * step. A value that is not a positive safe integer raises a `RangeError`
   * before any body is read.
   */
  readonly stepTokens?: number;
}

/**
 * A chunked decode's outcome, including the observations `compareChunkedProjection`
 * counts and the entry point itself discards.
 */
interface ChunkedOutcome {
  readonly document?: NoteDocumentV1;
  readonly context?: NativeNoteContext;
  readonly reason?: NativeFailureReason;
  /**
   * True when the scan finished and handed its spans back; false when the decode
   * refused before or during the scan.
   */
  readonly scanned: boolean;
  /** True when the accepted document came from any `mintText` retry, per block or whole. */
  readonly retried: boolean;
}

/**
 * Scan the body, parse every range into the nodes a whole-body parse gives, then
 * fold the held ranges in order through one decode session.
 *
 * The scan is driven by its handle inside this decode's session, never by
 * `scanNativeSpans`: that wrapper opens its own session and settles the scan's
 * fault before any block work, so a later `document_bounds_exceeded` would
 * answer with the scan's tolerant reason instead of the decoder's worse one.
 *
 * Faults merge in body order across the three supplies: the scan's deferred
 * fault first (it read every token), then each range's in order. `defer` records
 * the first of equal severity, so a fault a range restates — including the
 * container's opening tag, which every range rebuilds — can only tie, never
 * replace.
 */
function chunkedOutcome(
  envelope: unknown,
  binding: NativeNoteBinding,
  options: NativeChunkedDecodeOptions,
): ChunkedOutcome {
  const { spanTokens, stepTokens = Number.POSITIVE_INFINITY } = options;
  // A zero or fractional step is the caller's mistake, not the body's, exactly
  // as in `scanNativeSpans`. Checked before a session opens because `guard`
  // would otherwise class it as the body's unclassified internal failure.
  if (
    stepTokens !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(stepTokens) || stepTokens <= 0)
  )
    throw new RangeError("a step must consume a positive whole number of tokens");
  let scannedSpans = false;
  try {
    const decoded = scanned(() => {
      const { key, data, original } = decodeInput(envelope, binding);
      const scan = startNativeSpanScan(data, spanTokens ?? 0);
      while (!scan.step(stepTokens));
      const found = scan.take();
      scannedSpans = true;
      // Body order across the three supplies: the scan's own tolerated fault
      // first (it read every token), then each range's in order, with `defer`
      // keeping the first of equal severity. A range restates the container's
      // opening-tag fault, so where ranges exist the scan's copy usually ties;
      // with no spans at all — a container with a tolerated attribute and no
      // entries — the scan's copy is the only one, and dropping it would accept
      // a body the whole decode refuses. The order matters most for C4d, where
      // the scan and the ranges are separate work and arrival order must not
      // decide.
      mergeDeferred(found.deferred);
      // The decoder's own `document_without_blocks` condition, kept beside the
      // scan's: a body with text and no entry is refused by both, and the two
      // reasons are the same class, so this can only tie the scan's copy. It
      // still has to run because the scan's condition is about a raw text run
      // while the decoder's is about an element root, and they must not drift.
      if (found.container === undefined && !found.spans.length && data.trim())
        defer("document_without_blocks");
      // The scan reported offsets, not an element. Its container test is the
      // decoder's (`isDocumentContainer`), so these are exactly the bytes the
      // whole decode keeps as `roots[0].open`.
      const container =
        found.container === undefined
          ? undefined
          : data.slice(found.container.start, found.container.openEnd);
      const spans: HtmlNode[][] = [];
      for (let index = 0; index < found.spans.length; index++) {
        // One range per span: the shape C4d hands a span job. Parsing happens
        // here and folding after the loop, both inside the one session, which is
        // what carries the text budget, the payload ordinals and the block
        // records across the boundary.
        const range = parseNativeRanges(data, found, { from: index, to: index + 1 });
        spans.push(range.nodes);
        mergeDeferred(range.deferred);
      }
      const { document, context, retried } = finishDecode(key, spans, container, original);
      return Object.freeze({ document, context, retried });
    });
    return {
      document: decoded.document,
      context: decoded.context,
      scanned: scannedSpans,
      retried: decoded.retried,
    };
  } catch (error) {
    if (!(error instanceof NoteDocumentNativeError)) throw error;
    return { reason: error.reason, scanned: scannedSpans, retried: false };
  }
}

/**
 * Same result shape and same refusals as `decodeNoteDocumentNative`, produced by
 * scanning the body, parsing every range first, then folding them in order
 * through one decode session.
 *
 * The ranges are held as nodes and folded after the last one is parsed, not
 * streamed: the `mintText` retry re-folds only the offending top-level blocks,
 * and re-scanning or re-parsing for it would decode different bytes. C4d's
 * span-per-job reader must keep that shape: it carries each block's original
 * opaque ordinal into the retry rather than re-minting from a reset counter.
 * (owner decision 6).
 *
 * This is not called by production until C4d: every write and preimage decode
 * still takes the whole body as one span, so this path is proven equal before it
 * is used rather than changed under the edit contract.
 */
export function decodeNoteDocumentNativeChunked(
  envelope: unknown,
  binding: NativeNoteBinding,
  options: NativeChunkedDecodeOptions = {},
): { readonly document: NoteDocumentV1; readonly context: NativeNoteContext } {
  const outcome = chunkedOutcome(envelope, binding, options);
  if (outcome.reason !== undefined) throw new NoteDocumentNativeError(outcome.reason);
  return Object.freeze({ document: outcome.document!, context: outcome.context! });
}

/** Counts only; never content. Everything a census needs, nothing a note holds. */
export interface ChunkedProjectionComparison {
  /** True when the chunked decode got past the scan; false when the scan refused. */
  readonly scanned: boolean;
  /** True only when both decodes accepted the body and their canonical document JSON is identical. */
  readonly equal: boolean;
  /** The whole decode's refusal reason, present only when it refused. */
  readonly whole?: NativeFailureReason;
  /** The chunked decode's refusal reason, present only when it refused. */
  readonly chunked?: NativeFailureReason;
  /**
   * True when the chunked decode was accepted only after a `mintText` retry,
   * whether that retry was per block or whole document. For an accepted note it
   * is exact — a successful retry always changed at least one block — and the
   * census's count of it is the number of accepted notes that needed a retry,
   * not a count of re-decoded blocks.
   */
  readonly retried: boolean;
}

/**
 * Compare the whole decode with the scanned, range-folded one, as counts only.
 *
 * Measured on the same envelope and binding, so both sides mint the same opaque
 * tokens. `equal` is true only when both accept and their canonical document
 * JSON is identical (the same normalisation the context baseline uses); it is
 * not a digest, and it covers the document only, never the context, payloads or
 * container, so every call serialises both documents in full on top of the two
 * decodes. A body that neither can decode is a refusal, not a difference, and is
 * reported as its reasons. A `stepTokens` that is not a positive whole number
 * raises `RangeError` from the chunked side before any body is read, exactly as
 * the decode options say, so a census caller must not pass a computed zero.
 *
 * This is the primitive the operator census will call once C4d makes it
 * actionable; it has no production caller yet, because a measurement nobody can
 * act on is not worth a contract change.
 */
export function compareChunkedProjection(
  envelope: unknown,
  binding: NativeNoteBinding,
  options: NativeChunkedDecodeOptions = {},
): ChunkedProjectionComparison {
  let whole: NativeFailureReason | undefined;
  let wholeDocument: NoteDocumentV1 | undefined;
  try {
    wholeDocument = decodeNoteDocumentNative(envelope, binding).document;
  } catch (error) {
    if (!(error instanceof NoteDocumentNativeError)) throw error;
    whole = error.reason;
  }
  const chunked = chunkedOutcome(envelope, binding, options);
  const equal =
    whole === undefined &&
    chunked.reason === undefined &&
    fingerprint(wholeDocument!) === fingerprint(chunked.document!);
  return {
    scanned: chunked.scanned,
    equal,
    ...(whole === undefined ? {} : { whole }),
    ...(chunked.reason === undefined ? {} : { chunked: chunked.reason }),
    retried: chunked.retried,
  };
}

function renderInline(inlines: readonly NoteInline[]): string {
  return canonicalRuns(inlines)
    .map((run) => {
      let out = escape(run.text).replace(/\n/g, "<br>");
      const seen = new Set<string>();
      const sorted = canonicalMarks(run.marks ?? []);
      for (const mark of sorted.reverse()) {
        const key = typeof mark === "string" ? mark : mark.type;
        if (seen.has(key)) fail("duplicate_mark_output");
        seen.add(key);
        if (typeof mark === "object") out = `<a href="${escape(url(mark.href))}">${out}</a>`;
        else {
          const tag =
            (
              { bold: "strong", italic: "em", underline: "u", strike: "s", code: "code" } as Record<
                string,
                string
              >
            )[mark] ?? fail("unknown_mark");
          out = `<${tag}>${out}</${tag}>`;
        }
      }
      return out;
    })
    .join("");
}
function renderTasks(items: readonly NoteTaskItem[], kind: NotesnookListKind): BlockIdSegment[] {
  const cls = kind === "task-list" ? "checklist" : "simple-checklist";
  const fresh = (text: string): BlockIdSegment => ({ text, fresh: true });
  const out: BlockIdSegment[] = [fresh(`<ul class="${cls}">`)];
  for (const item of items) {
    out.push(
      fresh(
        `<li class="${item.checked ? "checked " : ""}${cls}--item"><p>${renderInline(item.inlines)}</p>`,
      ),
    );
    if (item.children.length) out.push(...renderTasks(item.children, kind));
    out.push(fresh("</li>"));
  }
  out.push(fresh("</ul>"));
  return out;
}
function renderBlocks(
  blocks: readonly NoteBlock[],
  kind: NotesnookListKind,
  payloads?: Map<string, string>,
  records?: readonly BlockRecord[],
): BlockIdSegment[] {
  const render = (bs: readonly NoteBlock[], rs?: readonly BlockRecord[]) =>
    renderBlocks(bs, kind, payloads, rs);
  const plan = records && align(blocks, records);
  const fresh = (text: string): BlockIdSegment => ({ text, fresh: true });
  const preserved = (text: string): BlockIdSegment => ({ text, fresh: false });
  const out: BlockIdSegment[] = [];
  blocks.forEach((b, i) => {
    const aligned = plan?.[i];
    // An unchanged block keeps the bytes it was decoded from.
    if (aligned?.exact) {
      out.push(preserved(aligned.record.raw));
      return;
    }
    switch (b.type) {
      case "paragraph":
        out.push(fresh(`<p>${renderInline(b.inlines)}</p>`));
        return;
      case "heading":
        out.push(fresh(`<h${b.level}>${renderInline(b.inlines)}</h${b.level}>`));
        return;
      case "bullet-list":
      case "ordered-list": {
        const tag = b.type === "bullet-list" ? "ul" : "ol";
        out.push(fresh(`<${tag}>`));
        for (const item of b.items) {
          out.push(fresh(`<li><p>${renderInline(item.inlines)}</p>`));
          out.push(...render(item.blocks ?? []));
          out.push(fresh(`</li>`));
        }
        out.push(fresh(`</${tag}>`));
        return;
      }
      case "task-list": {
        const taskKind = b.kind ?? kind;
        const title =
          b.title === undefined || b.title.length === 0 ? "" : ` data-title="${escape(b.title)}"`;
        const cls = taskKind === "task-list" ? "checklist" : "simple-checklist";
        out.push(fresh(`<ul class="${cls}"${title}>`));
        for (const item of b.items) {
          out.push(
            fresh(
              `<li class="${item.checked ? "checked " : ""}${cls}--item"><p>${renderInline(item.inlines)}</p>`,
            ),
          );
          if (item.children.length) out.push(...renderTasks(item.children, taskKind));
          out.push(fresh("</li>"));
        }
        out.push(fresh("</ul>"));
        return;
      }
      case "blockquote":
        out.push(
          aligned?.record.open !== undefined
            ? preserved(aligned.record.open)
            : fresh("<blockquote>"),
        );
        out.push(...render(b.blocks, aligned?.record.children));
        out.push(fresh("</blockquote>"));
        return;
      case "code-block":
        if (b.language !== undefined && !/^[A-Za-z0-9_+-]+$/.test(b.language))
          fail("code_language_invalid");
        out.push(
          fresh(
            `<pre><code${b.language ? ` class="language-${escape(b.language)}"` : ""}>${escape(b.text)}</code></pre>`,
          ),
        );
        return;
      case "table":
        if (!b.columns.length) fail("table_without_columns");
        out.push(
          fresh(
            `<table><thead><tr>${b.columns.map((c) => `<th>${escape(c)}</th>`).join("")}</tr></thead><tbody>${b.rows.map((row) => `<tr>${row.map((c) => `<td>${escape(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`,
          ),
        );
        return;
      case "callout":
        out.push(
          aligned?.record.open !== undefined
            ? preserved(aligned.record.open)
            : fresh(`<div data-type="callout" data-variant="${b.variant}">`),
        );
        out.push(...render(b.blocks, aligned?.record.children));
        out.push(fresh("</div>"));
        return;
      case "horizontal-rule":
        out.push(
          fresh(
            '<hr style="display:block;border:0;border-top:1px solid currentColor;height:0;margin:1em 0" />',
          ),
        );
        return;
      case "image":
      case "attachment":
      case "embed":
        // These node types still have no native HTML encoding.
        fail("block_not_serializable");
        return;
      case "opaque": {
        const payload = payloads?.get(b.sentinel.token);
        if (payload === undefined) fail("opaque_payload_missing");
        out.push(preserved(payload as string));
        return;
      }
    }
  });
  return out;
}
// T01 validates values; this boundary additionally refuses fields it cannot emit.
function closedDocument(doc: NoteDocumentV1): void {
  record(doc, ["version", "blocks"]);
  function runs(inlines: readonly NoteInline[]): void {
    for (const run of inlines) {
      record(run, ["text", "marks"]);
      for (const mark of run.marks ?? [])
        if (typeof mark === "object") record(mark, ["type", "href"]);
    }
  }
  function tasks(items: readonly NoteTaskItem[]): void {
    for (const item of items) {
      record(item, ["checked", "inlines", "children"]);
      runs(item.inlines);
      tasks(item.children);
    }
  }
  function blocks(bs: readonly NoteBlock[]): void {
    for (const b of bs) {
      const fields: Record<NoteBlock["type"], string[]> = {
        paragraph: ["type", "inlines"],
        heading: ["type", "level", "inlines"],
        "bullet-list": ["type", "items"],
        "ordered-list": ["type", "items"],
        "task-list": ["type", "kind", "title", "items"],
        blockquote: ["type", "blocks"],
        "code-block": ["type", "text", "language"],
        table: ["type", "columns", "rows"],
        callout: ["type", "variant", "blocks"],
        "horizontal-rule": ["type"],
        image: ["type", "url", "alt"],
        attachment: ["type", "url", "name", "mime"],
        embed: ["type", "url"],
        opaque: ["type", "nodeType", "sentinel", "text"],
      };
      record(b, fields[b.type]);
      if (b.type === "paragraph" || b.type === "heading") runs(b.inlines);
      if (b.type === "bullet-list" || b.type === "ordered-list")
        for (const item of b.items) {
          record(item, ["inlines", "blocks"]);
          runs(item.inlines);
          blocks(item.blocks ?? []);
        }
      if (b.type === "task-list") tasks(b.items);
      if (b.type === "blockquote" || b.type === "callout") blocks(b.blocks);
      if (b.type === "opaque") record(b.sentinel, ["version", "source", "token"]);
    }
  }
  blocks(doc.blocks);
}
export function serializeNoteDocumentNative(
  document: NoteDocumentV1,
  options: NativeNoteSerializeOptions = {},
): NotesnookStoredContent {
  return guard(() => {
    // Inspect option descriptors without copying the context capability identity.
    if (types.isProxy(options) || !options || Object.getPrototypeOf(options) !== Object.prototype)
      fail("options_not_plain");
    const descriptors = Object.getOwnPropertyDescriptors(options);
    for (const [key, d] of Object.entries(descriptors))
      if (!["context", "binding", "listKind", "writer"].includes(key) || !("value" in d))
        fail("options_unexpected_field");
    const writer = options.writer ?? "html";
    if (writer === "json" && !NOTESNOOK_JSON_WRITER_ENABLED) fail("json_writer_disabled");
    if (writer !== "html") fail("writer_unsupported");
    const kind = normaliseNotesnookListKind(options.listKind);
    const doc = snapshot(document, MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES);
    validated(doc);
    closedDocument(doc);
    const context = options.context === undefined ? undefined : contexts.get(options.context);
    if (options.context !== undefined && !context) fail("context_unknown");
    if (
      context &&
      context.binding !== bindingKey(options.binding, MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES)
    )
      fail("context_binding_mismatch");
    if (JSON.stringify(references(doc)) !== JSON.stringify(context?.refs ?? []))
      fail("context_references_mismatch");
    if (context && fingerprint(doc) === context.baseline) {
      // Unchanged, so the document is handed back as it came in. It was measured
      // against the decode bound on the way in; this path is a write, so it is
      // measured again against what the serializer is willing to emit. This
      // retention path adds no block ids: with a hand-built id-less context
      // the returned bytes can still trigger core's first-read rewrite. In
      // production the context was decoded from a findByNoteId snapshot, so
      // the original already carries ids or the substring (see block-ids.ts).
      return bounded(context.original, MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES);
    }
    // Freshly rendered runs carry core block ids (issue #366); preserved runs
    // decoded from the stored row keep their bytes. The emit bound below
    // therefore measures the id-carrying form that will be pushed. The
    // composed row is a core preProcess no-op under the production
    // precondition in block-ids.ts (context decoded from a findByNoteId
    // snapshot); direct-API inputs with id-less preserved segments and only
    // non-tagged fresh content (e.g. a horizontal rule or a table) can still
    // compose a row core rewrites once on first read.
    const segments: BlockIdSegment[] = [
      {
        text: context?.container ?? '<div data-type="document">',
        fresh: context?.container === undefined,
      },
      ...renderBlocks(doc.blocks, kind, context?.payloads, context?.blocks),
      { text: "</div>", fresh: false },
    ];
    return bounded(
      {
        type: context?.original.type ?? "tiptap",
        data: joinSegmentsWithBlockIds(segments),
      },
      MAX_NOTE_DOCUMENT_NATIVE_EMIT_BYTES,
    );
  });
}
