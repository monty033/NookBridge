import { TextEncoder } from "node:util";

import {
  NOTE_DOCUMENT_SERIALIZATION_STAGES,
  SERIALIZATION_REFUSAL_CODES as CORE_SERIALIZATION_REFUSAL_CODES,
} from "../core/note-document.js";
import { MAX_EDIT_CENSUS_SPAN_TOKENS, STAGE5_RPC_LIMITS } from "../service/rpc-protocol.js";
import { NOTES_GET_MARKDOWN_BYTES } from "../core/size-limits.js";
import { NOTES_QUERY_BYTES } from "../core/size-limits.js";

/**
 * NookBridge Stage 9 §13.11 — operator-only `nookctl notes <subcommand>`.
 *
 * This is the FIRST contract slice of §13.11.  It provides a pure,
 * bounded parser/contract boundary for the exact notes grammar:
 *
 *   nookctl notes help
 *   nookctl notes browse [--cursor <opaque-cursor>] [--limit <1..100>]
 *   nookctl notes search --stdin [--cursor <opaque-cursor>] [--limit <1..100>]
 *   nookctl notes get --handle <opaque-handle>
 *   nookctl notes edit-census [--handle <opaque-handle>]
 *   nookctl notes edit --handle <opaque-handle> --approve-edit --stdin
 *   nookctl notes undo --approve-edit --stdin
 *
 * Security contract (pinned in §13.11):
 *
 *   - read-only default (`help`, `browse`, `search`, `get`,
 *     `edit-census`) is ungated
 *     and never constructs a mutation/runtime handle;
 *   - `edit` and `undo` require the EXACT `--approve-edit` argv flag;
 *   - `edit` and `undo` also require the EXACT `--stdin` flag (note
 *     bodies, queries, and undo tokens arrive only via bounded stdin);
 *   - duplicate / extra / reordered / flag-shaped / oversized values
 *     are rejected before any runtime construction;
 *   - credentials, keys, bodies, queries, paths, revisions, and tokens
 *     are NEVER accepted through argv or environment variables; the
 *     parser rejects forbidden carriers before any state access;
 *   - opaque cursor and handle values follow the documented bounded
 *     shape (`<prefix>_<token>`) so an operator cannot smuggle a
 *     filesystem path, a credential, or a raw database id through
 *     argv;
 *   - the runtime factory is constructed ONLY after the parser AND
 *     the approval gate have both passed; on any earlier failure the
 *     factory is never called;
 *   - the runner returns ONLY closed categorical results — no
 *     content, query, title, body, path, identifier, revision, or
 *     native error string ever crosses the formatter boundary;
 *   - `notes.delete` is structurally absent: the parser never accepts
 *     a `delete` subcommand and the formatter never emits a `delete`
 *     kind; and
 *   - this module does NOT perform filesystem, database, network,
 *     RPC, MCP, sync, auth, editor, or undo-preimage I/O.  All such
 *     side effects are the responsibility of a separately wired
 *     runtime that satisfies the `NotesCommandRuntime` interface.
 *
 * The grammar deliberately omits a `--editor` flag; an external
 * editor handoff is a separate design gate and is out of scope for
 * this slice.
 */

// ---------------------------------------------------------------------------
// Public constants.
// ---------------------------------------------------------------------------

/**
 * The exact argv flag that gates `notes edit` and `notes undo`.
 *
 * Mutation is gated ONLY on this argv flag.  An env fallback would
 * widen the trust surface: env vars are inherited from shells and CI,
 * so the operator must type the exact phrase.
 */
export const APPROVE_EDIT_FLAG = "--approve-edit" as const;

/** Bounded maximum length for opaque cursor/handle values. */
const OPAQUE_VALUE_MAX_LENGTH = 128;

/**
 * Bounded maximum UTF-8 byte length the stdin reader will accept for a
 * search query.  Shares the same order of magnitude as the editor and undo
 * payload bounds so a search query cannot push more data through the operator
 * boundary than the bounded bodies it queries against; the values themselves
 * live in `src/core/size-limits.ts`.
 *
 * This is NOT the query contract: `parseNotesSearchQuery` refuses anything
 * over the daemon's `STAGE5_RPC_LIMITS.maxQueryBytes`, because a query the
 * daemon rejects takes the connection down with it.  This bound only decides
 * how much the reader consumes before refusing.
 */
export const MAX_NOTES_QUERY_BYTES = NOTES_QUERY_BYTES;
/** Maximum Markdown body emitted by `notes get`. */
export const MAX_NOTES_GET_MARKDOWN_BYTES = NOTES_GET_MARKDOWN_BYTES;

// There is deliberately no edit-envelope or undo-token parser here.  The
// frozen transport forbids a body or token crossing argv, env or stdin:
// `notes edit` sources its body from the operator's editor against a
// daemon-captured preimage, and `notes undo` selects a daemon-minted
// opaque operation handle interactively.  A parser for either shape
// would be an invitation to reintroduce the forbidden path.

// ---------------------------------------------------------------------------
// Forbidden carriers.
//
// Kept in lock-step with the auth/sync/write/conflict/recover parsers so
// the credential-carrier policy is uniform across the operator boundary.
// ---------------------------------------------------------------------------

/**
 * Argv flags that carry credentials, keys, bodies, queries, paths,
 * revisions, or tokens.  These are rejected by the parser before
 * any state or runtime access, in both flag form and `=value` form.
 *
 * `--stdin` is intentionally NOT in this list because it is the
 * exact marker that admits bounded stdin input — the parser rejects
 * `--stdin` only in the wrong position (e.g. on `browse`, `get`, or
 * `help`).
 */
const FORBIDDEN_ARG_FLAGS: readonly string[] = [
  "--email",
  "--username",
  "--password",
  "--passwd",
  "--mfa",
  "--totp",
  "--secret",
  "--token",
  "--access-token",
  "--refresh-token",
  "--db-key",
  "--database-key",
  "--content",
  "--body",
  "--markdown",
  "--fragment",
  "--note",
  "--query",
  "--title",
  "--expect-revision",
  "--revision",
  "--path",
  "--file",
  "--content-file",
];

const FORBIDDEN_ENV_VARS: readonly string[] = [
  "NOOKBRIDGE_EMAIL",
  "NOOKBRIDGE_USERNAME",
  "NOOKBRIDGE_PASSWORD",
  "NOOKBRIDGE_PASSWD",
  "NOOKBRIDGE_MFA",
  "NOOKBRIDGE_TOTP",
  "NOOKBRIDGE_SECRET",
  "NOOKBRIDGE_TOKEN",
  "NOOKBRIDGE_ACCESS_TOKEN",
  "NOOKBRIDGE_REFRESH_TOKEN",
  "NOOKCTL_EMAIL",
  "NOOKCTL_USERNAME",
  "NOOKCTL_PASSWORD",
  "NOOKCTL_MFA",
  "NOOKCTL_TOKEN",
  "NOOKBRIDGE_QUERY",
  "NOOKBRIDGE_BODY",
  "NOOKBRIDGE_CONTENT",
  "NOOKBRIDGE_TITLE",
  "NOOKBRIDGE_PATH",
  "NOOKBRIDGE_REVISION",
];

// ---------------------------------------------------------------------------
// Bounded opaque-value grammar.
//
// Opaque cursor and handle values follow `<prefix>_<token>`:
//   - prefix: 1-4 lowercase ASCII letters, then a single underscore
//     (matching the families the daemon actually mints: `h_` note
//     handles, `op_` operation handles, `cur_` cursors, `not_`/`crs_`
//     client handles);
//   - token: 4..124 ASCII letters/digits/underscores/hyphens;
//   - total length: 1..128 (enforced by `OPAQUE_VALUE_MAX_LENGTH`).
//
// This rejects filesystem paths (`/etc/passwd`, `../`, `~/.ssh/...`),
// bare credential-shaped tokens (`hunter2`, `supersecret`,
// `deadbeefcafe`), raw revision tokens (`rev_...`), and any value
// containing whitespace, control characters, or punctuation beyond
// `_` and `-`.
//
// The prefix width must cover the daemon's own short families.  An
// earlier revision required 3-4 letters, which silently rejected every
// real `h_` note handle and `op_` operation handle the daemon minted.
// ---------------------------------------------------------------------------

const OPAQUE_VALUE_PATTERN = /^[a-z][a-z0-9]{0,3}_[A-Za-z0-9_-]{4,124}$/;

/**
 * `true` iff the bounded opaque value uses a reserved upstream token
 * prefix (e.g. revision tokens are always `rev_<32-hex>`).  A cursor
 * or handle that looks like a revision must be rejected so a caller
 * cannot smuggle a raw upstream identifier through argv.
 */
function isReservedOpaquePrefix(value: string): boolean {
  // `rev_<hex>` is the upstream revision token shape; reject the
  // exact `rev_` prefix family here.
  return /^rev_/.test(value);
}

// ---------------------------------------------------------------------------
// Parsed command shapes.
//
// CLOSED union — exactly the categorical commands the runner can
// dispatch.  No extra fields ever leak.
// ---------------------------------------------------------------------------

export type ParsedNotesCommand =
  | Readonly<{ kind: "help"; subcommand: "help" }>
  | Readonly<{
      kind: "browse";
      subcommand: "browse";
      cursor?: string;
      limit?: number;
    }>
  | Readonly<{
      kind: "search";
      subcommand: "search";
      cursor?: string;
      limit?: number;
    }>
  | Readonly<{
      kind: "get";
      subcommand: "get";
      handle: string;
    }>
  | Readonly<{
      kind: "edit-census";
      subcommand: "edit-census";
      /** Absent for the corpus census; the opaque handle for a scoped one. */
      handle?: string;
      /** Absent means the daemon's default span budget. */
      spanTokens?: number;
    }>
  | Readonly<{
      kind: "create";
      subcommand: "create";
      /**
       * Optional bounded notebook selector.  The daemon owns the notebook
       * hierarchy and resolves it; no title or body is ever accepted from
       * argv, env or stdin.
       */
      notebookId?: string;
    }>
  | Readonly<{
      kind: "edit";
      subcommand: "edit";
      handle: string;
    }>
  | Readonly<{
      kind: "undo";
      subcommand: "undo";
      /** `status`/`list` print pending operations; absent means interactive. */
      selector?: "status" | "list";
    }>
  | Readonly<{
      kind: "approve-upload";
      subcommand: "approve-upload";
    }>;

export type ParseNotesCommandResult =
  | Readonly<{ kind: "parsed"; command: ParsedNotesCommand }>
  | Readonly<{ kind: "error"; message: string; exitCode: 2 }>;

// ---------------------------------------------------------------------------
// Closed categorical results.
//
// These are the ONLY shapes the formatter ever prints.  No cause,
// identifier, content, query, body, title, revision, path, key, or
// upstream error string is part of any of these shapes.
// ---------------------------------------------------------------------------

/** Bounded page metadata returned by `browse` and `search`. */
export type BoundedNoteMetadata = Readonly<{
  /** Opaque handle the operator can pass back to `notes get`. */
  readonly handle: string;
  /** Safe display label (never a path or raw id). */
  readonly label: string;
  /** Bounded size in bytes; never reveals body content. */
  readonly bytes: number;
}>;

/** Bounded content returned by `notes get`. */
export type BoundedNoteContent = Readonly<{
  /** Safe display label (never a path or raw id). */
  readonly label?: string;
  /** Bounded Markdown body for operator-only `notes get`. */
  readonly markdown?: string;
  /** Bounded size in bytes; never reveals raw body bytes. */
  readonly bytes: number;
}>;

/**
 * Counts-only edit census, as `notes.edit-census` carries it.
 *
 * `classes` are the four decode-refusal class counts; individual reason
 * names never reach the client.  `handle` is present exactly for the scoped
 * census and is the opaque handle the operator supplied, never anything
 * derived from the note.
 */
export type NotesEditCensusCounts = Readonly<{
  readonly scope: "corpus" | "note";
  readonly handle?: string;
  readonly total: number;
  readonly classes: Readonly<{
    readonly hostile: number;
    readonly uninterpretable: number;
    readonly limit: number;
    readonly unclassified: number;
  }>;
  readonly editRefusals: number;
  /**
   * Serializer refusals by the validator's closed code. Counts only: no
   * message, position or content ever reaches this shape, and an unknown key
   * makes the whole census invalid.
   */
  readonly serializationRefusals: Readonly<Record<SerializationRefusalCode, number>>;
  readonly serializationStages: Readonly<
    Record<(typeof NOTE_DOCUMENT_SERIALIZATION_STAGES)[number], number>
  >;
  readonly serializationFallbackWithPreserved: number;
  readonly projection: Readonly<{
    readonly strict: number;
    readonly strictWithPreservedBlocks: number;
    readonly opaqueHeadingFallback: number;
    readonly serializerFallback: number;
    readonly locked: number;
    readonly oversize: number;
    readonly unavailable: number;
  }>;
  readonly preservedBlocks: number;
  readonly preservedTaskLists: number;
  /**
   * The chunked comparison, counts only. See `RpcNotesEditCensusResult` for
   * the field definitions; this shape adds nothing and renames nothing.
   */
  readonly chunked: Readonly<{
    readonly spanTokens: number;
    readonly compared: number;
    readonly equal: number;
    readonly different: number;
    /** Subset of `different`: whole refused while the chunked side accepted. */
    readonly wholeRefused: number;
    readonly failedAfterScan: number;
    readonly refusedBoth: number;
    readonly retried: number;
    readonly scanRefused: number;
    readonly notCompared: number;
  }>;
  readonly cap: number;
  readonly skipped: number;
  readonly truncated: boolean;
}>;

export type NotesCategoricalResult =
  | Readonly<{ kind: "help"; text: string }>
  | Readonly<{
      kind: "page";
      notes: readonly BoundedNoteMetadata[];
      next: string | null;
    }>
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "note"; content: BoundedNoteContent }>
  | Readonly<{ kind: "edit-census"; census: NotesEditCensusCounts }>
  | Readonly<{ kind: "updated"; syncWarning?: "may_exceed_sync_limit" }>
  /**
   * The operator saved without changing anything.  Distinct from
   * `updated` on purpose: no write was applied and no undo record was
   * created, so reporting an update would be a small lie.
   */
  | Readonly<{ kind: "unchanged" }>
  /**
   * A note was created.  Categorical on purpose: the derived title and the
   * daemon's note id stay behind the boundary.
   */
  | Readonly<{ kind: "created"; syncWarning?: "may_exceed_sync_limit" }>
  /** Bounded list of pending undo operations, as opaque operation handles. */
  | Readonly<{
      kind: "operations";
      handles: readonly string[];
      unresolvedHandles: readonly string[];
    }>
  | Readonly<{ kind: "undone" }>
  | Readonly<{ kind: "approved"; approved: number; throughSequence: number }>
  | Readonly<{ kind: "nothing-to-approve" }>
  | Readonly<{ kind: "conflict" }>
  | Readonly<{ kind: "denied" }>
  | Readonly<{ kind: "invalid-input" }>
  // The daemon refused the content itself (the `unsupported_content` code), as
  // opposed to a malformed request.
  | Readonly<{ kind: "unsupported-content" }>
  // The daemon's pending-change queue is full and nothing was applied (the
  // `sync_required` code); the remedy is to sync, then retry.
  | Readonly<{ kind: "sync-required" }>
  | Readonly<{ kind: "locked" }>
  | Readonly<{ kind: "missing" }>
  | Readonly<{
      kind: "error";
      message: string;
      exitCode: 2 | 3;
      reason?: "service_unavailable" | "sync_failed" | "invalid_response";
    }>;

// ---------------------------------------------------------------------------
// Runtime seam.
//
// The runner accepts an injected factory so production callers wire
// the operator's actual runtime while tests wire a deterministic
// stub.  The factory is invoked ONLY after the parser AND the
// approval gate have both passed.
//
// The runtime interface is closed and minimal: it exposes ONLY the
// five operator-visible operations and is the boundary at which the
// implementation composes the existing closed method universe.  No
// raw transport, no native filesystem, no editor, no auth, no sync.
// ---------------------------------------------------------------------------

export interface NotesCommandRuntime {
  readonly browse: (command: {
    readonly cursor?: string;
    readonly limit?: number;
  }) => Promise<NotesCategoricalResult>;
  readonly search: (command: {
    /**
     * Bounded, validated, caller-supplied search query.  The query
     * arrives through the runner's stdin plumbing (NEVER argv /
     * env / process I/O inside these contract files); the runner
     * validates the query against the daemon's query bound through
     * `parseNotesSearchQuery` BEFORE invoking the runtime, so a
     * runtime implementation MUST treat `query` as already bounded
     * and never re-echo it through a result.
     */
    readonly query: string;
    readonly cursor?: string;
    readonly limit?: number;
  }) => Promise<NotesCategoricalResult>;
  readonly get: (command: { readonly handle: string }) => Promise<NotesCategoricalResult>;
  /**
   * Read-only, counts-only edit census: the corpus without a handle, one note
   * with one.  Optional because only the daemon can measure; a runtime without
   * it reports the command unavailable.
   */
  readonly editCensus?: (command: {
    readonly handle?: string;
    readonly spanTokens?: number;
  }) => Promise<NotesCategoricalResult>;
  /**
   * Bounded edit.  The body does NOT cross this interface: the runtime
   * captures the trusted preimage from the daemon, runs the operator's
   * editor locally, and applies the result.  No body, title, id or
   * token bytes are ever accepted from argv, env or stdin.
   */
  readonly edit: (command: { readonly handle: string }) => Promise<NotesCategoricalResult>;
  /**
   * Bounded create.  The body does NOT cross this interface: the runtime
   * runs the operator's editor over an empty document, derives the title
   * from its first level-1 heading (D11), and creates the note with the
   * heading retained in the body.  No body or title bytes are ever accepted
   * from argv, env or stdin — only the optional notebook selector.
   */
  readonly create: (command: { readonly notebookId?: string }) => Promise<NotesCategoricalResult>;
  /** Pending undo operations as opaque operation handles (no note reference). */
  readonly operations: () => Promise<NotesCategoricalResult>;
  /**
   * Undo a prior edit by its daemon-minted opaque operation handle.
   * The daemon resolves the note and the guarding revision from its own
   * committed record, so no note id or revision crosses the boundary.
   */
  readonly undo: (command: { readonly operationHandle: string }) => Promise<NotesCategoricalResult>;
  /** Metadata-only blocking summary; it carries no note identifiers or titles. */
  readonly blockingSummary?: () => Promise<UploadBlockingSummary | NotesCategoricalResult>;
  /** Apply the operator-confirmed sequence bound. */
  readonly approveUpload?: (command: {
    readonly throughSequence: number;
  }) => Promise<NotesCategoricalResult>;
}

export type UploadBlockingSummary = Readonly<{
  readonly total: number;
  readonly byOperation: Readonly<{
    create: number;
    append: number;
    update: number;
    delete: number;
  }>;
  readonly byOrigin: Readonly<{ operator: number; unknown: number }>;
  readonly highestSequence: number | null;
}>;

/**
 * Closed verdict for the bounded stdin search query.  `query` carries
 * the validated string; `invalid` collapses every failure mode
 * (non-string, empty, oversized, wrong shape) without echoing the
 * rejected value.  This is the ONLY caller-supplied stdin shape this
 * contract accepts for `notes search`.
 */
export type ParseNotesSearchQueryResult =
  | Readonly<{ kind: "query"; query: string }>
  | Readonly<{ kind: "invalid" }>;

/**
 * Validate one bounded, single-line search query.
 *
 * The bounded stdin read hands over the pipe's bytes verbatim, so a normal
 * `printf '%s\n' <query> | nookctl notes search --stdin` arrives with a
 * trailing newline.  That terminator is removed here — exactly one, so an
 * embedded newline stays a refusal rather than being silently joined.
 *
 * Everything the daemon would treat as a protocol fault is refused here,
 * before a request is built, because the daemon answers such a fault by
 * closing the connection without a reply, and the client can only report a
 * silent close as an unavailable service.  The operator saw that as a generic
 * error for an ordinary piped search.  A query is refused when, after the
 * terminator is gone, it is empty, contains only whitespace, still contains a
 * control character, or exceeds the daemon's query bound.
 */
export function parseNotesSearchQuery(value: unknown): ParseNotesSearchQueryResult {
  if (typeof value !== "string") return { kind: "invalid" };
  const withoutTerminator = value.endsWith("\r\n")
    ? value.slice(0, -2)
    : value.endsWith("\n")
      ? value.slice(0, -1)
      : value;
  if (withoutTerminator.length === 0) return { kind: "invalid" };
  if (withoutTerminator.trim().length === 0) return { kind: "invalid" };
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the intent here
  if (/[\u0000-\u001f\u007f]/.test(withoutTerminator)) return { kind: "invalid" };
  try {
    const bytes = new TextEncoder().encode(withoutTerminator).byteLength;
    // The stdin reader allows far more than the daemon will accept; a query
    // over the daemon's bound would otherwise build a request the protocol
    // rejects by destroying the connection, so the bound is enforced here.
    if (bytes > STAGE5_RPC_LIMITS.maxQueryBytes) return { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
  return { kind: "query", query: withoutTerminator };
}

export type NotesCommandRuntimeFactory = () => NotesCommandRuntime | Promise<NotesCommandRuntime>;

export type RunNotesCommandOptions = Readonly<{
  argv: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  /**
   * Caller-supplied stdin search query.  The runner validates this
   * value via `parseNotesSearchQuery` (the daemon's query bound)
   * BEFORE invoking the runtime; the contract files do NOT read
   * `process.stdin`.  A missing / wrong-shaped / empty / oversized
   * value collapses to the categorical `invalid-input` result
   * without the runtime ever being constructed.
   */
  readonly searchQuery?: unknown;
  /**
   * Interactive selection seam for a bare `notes undo`.
   *
   * Selection is by daemon-minted opaque operation handle, never by a
   * token: `tty` must be true only when BOTH stdin and stdout are
   * interactive terminals, and `select` receives the bounded handle list
   * and returns the chosen handle (or `undefined` on cancel).  With no
   * usable seam the bare form fails categorical `invalid-input` rather
   * than guessing which operation to reverse.
   */
  readonly interactive?: Readonly<{
    readonly tty: boolean;
    readonly select?: (handles: readonly string[]) => Promise<string | undefined>;
    /** Typed confirmation for upload approval; the runner checks exact equality. */
    readonly confirmUpload?: (summary: UploadBlockingSummary) => Promise<string | undefined>;
    /** Print the daemon-supplied summary before confirmation, if applicable. */
    readonly showUploadSummary?: (summary: UploadBlockingSummary) => void;
  }>;
  /**
   * Constructed ONLY after the parser, the credential-carrier policy,
   * and the explicit approval gate have all passed.
   */
  createRuntime: NotesCommandRuntimeFactory;
}>;

// ---------------------------------------------------------------------------
// Help.
// ---------------------------------------------------------------------------

/**
 * Fixed, categorical help text.  This is the ONLY way the CLI
 * surface prints command help; the formatter never interpolates
 * operator input.
 */
export function formatNotesHelp(): string {
  return [
    "nookctl notes — operator-only bounded notes browse/inspection/edit",
    "",
    "Usage:",
    "  nookctl notes help",
    "  nookctl notes browse [--cursor <opaque-cursor>] [--limit <1..100>]",
    "  nookctl notes search --stdin [--cursor <opaque-cursor>] [--limit <1..100>]",
    `  nookctl notes get --handle <opaque-handle>`,
    "  nookctl notes edit-census [--handle <opaque-handle>] [--span-tokens <1..30000>]",
    `  nookctl notes create ${APPROVE_EDIT_FLAG} [--notebook-id <id>]`,
    `  nookctl notes edit --handle <opaque-handle> ${APPROVE_EDIT_FLAG}`,
    `  nookctl notes undo ${APPROVE_EDIT_FLAG} [--status|--list]`,
    "  nookctl notes approve-upload",
    "  nookctl notes resolve-conflict --handle <opaque-handle>",
    "  nookctl notes abandon-conflict --handle <opaque-handle>",
    "",
    "Options:",
    "  --cursor <opaque-cursor>   pagination cursor from a prior `notes` page",
    "  --limit  <1..100>          bounded page size",
    "  --handle <opaque-handle>   opaque note handle from `notes browse`/`search`",
    "  --span-tokens <1..30000>   chunked-compare span budget in tokens (default 128)",
    `  --notebook-id <id>         optional notebook for \`notes create\``,
    `  ${APPROVE_EDIT_FLAG}        exact approval flag required for create, edit and undo`,
    "  --stdin                    read the bounded search query from stdin",
    "  --status | --list          print pending undo operations as opaque handles",
    "",
    "Subcommands:",
    "  help                       show this help (read-only, ungated)",
    "  browse                     paginate bounded note metadata (read-only)",
    "  search                     paginate search matches (read-only, stdin query)",
    "  get                        return a single bounded note view (read-only)",
    "  edit-census                count edit/projection outcomes, corpus or one note (read-only)",
    "  create                     new note in $EDITOR (approval-gated)",
    "  edit                       bounded edit in $EDITOR (approval-gated)",
    "  undo                       reverse a prior edit (approval-gated, by opaque handle)",
    "  approve-upload             approve pending uploads through a typed sequence (TTY only)",
    "  resolve-conflict           keep both sides of a conflicted note (TTY, typed confirmation; no sync)",
    "  abandon-conflict           close an unresolved keep-both attempt (TTY, typed ABANDON; writes nothing)",
    "",
    "Notes:",
    "  - queries arrive only via bounded stdin",
    "  - `notes create` takes its title from the first level-1 heading of the",
    "    editor document and keeps that heading in the body; a document with",
    "    no level-1 heading is refused as invalid-input rather than guessed",
    "  - create and edit bodies are edited in $EDITOR; they never cross argv, env or stdin",
    "  - undo selects a daemon-minted opaque handle; no token is accepted",
    "  - `notes edit-census` prints counts only; a scoped census echoes only its handle",
    "  - chunked counts are content-free: compared = equal + different +",
    "    failed-after-scan. equal: both decodes accepted and agree. different: the",
    "    chunked side accepted and the whole side refused or decoded differently;",
    "    whole-refused is its whole-side-refused subset. failed-after-scan: the",
    "    chunked side refused after the scan finished; refused-both is its",
    "    matching-reason subset, so the early-exit gate is failed-after-scan minus",
    "    refused-both. retried counts accepted notes that needed a mintText retry,",
    "    per block or whole document; scan-refused means the scan itself refused;",
    "    not-compared means there was no envelope or the large-row route had no slot",
    "  - credentials, keys, paths, and revisions are not accepted through argv or env",
    "  - `notes delete` is intentionally absent",
    "",
  ].join("\n");
}

/**
 * Format a runtime result without forwarding runtime-controlled text.
 *
 * Only categorical status, bounded counts, byte counts, and validated opaque
 * handles cross this boundary. Labels, bodies, IDs, revisions, paths, causes,
 * and upstream messages are intentionally discarded.
 */
export function formatNotesResult(
  result: NotesCategoricalResult,
  context: "legacy" | "browse" | "edit-census" = "legacy",
): string {
  try {
    switch (result.kind) {
      case "help":
        return formatNotesHelp();
      case "page": {
        // Read the accessor once: validation and output must see the same
        // value, or a getter could pass the bound check and then emit
        // something unbounded.
        const next = result.next;
        if (
          !Array.isArray(result.notes) ||
          result.notes.length > 100 ||
          !result.notes.every(
            (note) =>
              note !== null && typeof note === "object" && isBoundedOpaqueValue(note.handle),
          ) ||
          (next !== null && !isBoundedOpaqueValue(next))
        ) {
          return "nookctl notes: error\n";
        }
        return [
          "nookctl notes: page",
          `count: ${result.notes.length}`,
          ...result.notes.map((note) => `handle: ${note.handle}`),
          `next: ${next === null ? "none" : "available"}`,
          ...(next === null ? [] : [`cursor: ${next}`]),
          "",
        ].join("\n");
      }
      case "note": {
        if (!Number.isSafeInteger(result.content.bytes) || result.content.bytes < 0)
          return "nookctl notes: error\n";
        if (result.content.markdown !== undefined) {
          if (
            typeof result.content.markdown !== "string" ||
            new TextEncoder().encode(result.content.markdown).byteLength >
              MAX_NOTES_GET_MARKDOWN_BYTES ||
            // eslint-disable-next-line no-control-regex -- rejecting C0 control characters is the intent here
            /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(result.content.markdown) ||
            result.content.bytes !== new TextEncoder().encode(result.content.markdown).byteLength
          )
            return "nookctl notes: error\n";
          return result.content.markdown.endsWith("\n")
            ? result.content.markdown
            : `${result.content.markdown}\n`;
        }
        return `nookctl notes: note\nbytes: ${result.content.bytes}\n`;
      }
      case "edit-census": {
        // Print the validated copy, so a malformed census is an error rather
        // than a plausible-looking set of zeros.
        const census = normalizeNotesEditCensusCounts(result.census);
        if (census === undefined) return "nookctl notes: error\n";
        return [
          "nookctl notes: edit-census",
          `scope: ${census.scope}`,
          ...(census.handle === undefined ? [] : [`handle: ${census.handle}`]),
          `total: ${census.total}`,
          `projection-strict: ${census.projection.strict}`,
          `projection-strict-with-preserved-blocks: ${census.projection.strictWithPreservedBlocks}`,
          `projection-opaque-heading-fallback: ${census.projection.opaqueHeadingFallback}`,
          `projection-serializer-fallback: ${census.projection.serializerFallback}`,
          `projection-locked: ${census.projection.locked}`,
          `projection-oversize: ${census.projection.oversize}`,
          `projection-unavailable: ${census.projection.unavailable}`,
          `class-hostile: ${census.classes.hostile}`,
          `class-uninterpretable: ${census.classes.uninterpretable}`,
          `class-limit: ${census.classes.limit}`,
          `class-unclassified: ${census.classes.unclassified}`,
          `edit-refusals: ${census.editRefusals}`,
          `serializer-refusals: ${Object.values(census.serializationRefusals).reduce(
            (sum, count) => sum + count,
            0,
          )}`,
          // One line per code, in the same `key: count` shape as every other
          // census line, so a reader can see which class refused the note.
          ...Object.entries(census.serializationRefusals)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([code, count]) => `serializer-refusal-${code.replace(/_/g, "-")}: ${count}`),
          ...NOTE_DOCUMENT_SERIALIZATION_STAGES.map(
            (stage) =>
              `serializer-stage-${stage.replace(/_/g, "-")}: ${census.serializationStages[stage]}`,
          ),
          `serializer-fallback-with-preserved: ${census.serializationFallbackWithPreserved}`,
          `preserved-blocks: ${census.preservedBlocks}`,
          `preserved-task-lists: ${census.preservedTaskLists}`,
          `cap: ${census.cap}`,
          `skipped: ${census.skipped}`,
          `truncated: ${census.truncated ? "yes" : "no"}`,
          `chunked-span-tokens: ${census.chunked.spanTokens}`,
          `chunked-compared: ${census.chunked.compared}`,
          `chunked-equal: ${census.chunked.equal}`,
          `chunked-different: ${census.chunked.different}`,
          `chunked-whole-refused: ${census.chunked.wholeRefused}`,
          `chunked-failed-after-scan: ${census.chunked.failedAfterScan}`,
          `chunked-refused-both: ${census.chunked.refusedBoth}`,
          `chunked-retried: ${census.chunked.retried}`,
          `chunked-scan-refused: ${census.chunked.scanRefused}`,
          `chunked-not-compared: ${census.chunked.notCompared}`,
          "",
        ].join("\n");
      }
      case "updated": {
        if (result.syncWarning !== undefined && result.syncWarning !== "may_exceed_sync_limit")
          return "nookctl notes: error\n";
        return result.syncWarning === undefined
          ? "nookctl notes: updated\n"
          : `nookctl notes: updated\nwarning: may_exceed_sync_limit — saved locally but may not sync; split the note to avoid this (limit from the open-source sync server, unverified for the hosted service)\n`;
      }
      case "unchanged":
        return "nookctl notes: unchanged\n";
      case "created": {
        if (result.syncWarning !== undefined && result.syncWarning !== "may_exceed_sync_limit")
          return "nookctl notes: error\n";
        return result.syncWarning === undefined
          ? "nookctl notes: created\n"
          : `nookctl notes: created\nwarning: may_exceed_sync_limit — saved locally but may not sync; split the note to avoid this (limit from the open-source sync server, unverified for the hosted service)\n`;
      }
      case "operations": {
        if (
          !Array.isArray(result.handles) ||
          result.handles.length > 100 ||
          !result.handles.every((handle) => isBoundedOpaqueValue(handle)) ||
          !Array.isArray(result.unresolvedHandles) ||
          result.unresolvedHandles.length > 100 ||
          !result.unresolvedHandles.every((handle) => isBoundedOpaqueValue(handle))
        ) {
          return "nookctl notes: error\n";
        }
        return [
          "nookctl notes: operations",
          `count: ${result.handles.length}`,
          ...result.handles.map((handle) => `operation: ${handle}`),
          `unresolved-count: ${result.unresolvedHandles.length}`,
          ...result.unresolvedHandles.map((handle) => `unresolved-operation: ${handle}`),
          "",
        ].join("\n");
      }
      case "undone":
        return "nookctl notes: undone\n";
      case "approved":
        if (
          !Number.isSafeInteger(result.approved) ||
          result.approved < 0 ||
          !Number.isSafeInteger(result.throughSequence) ||
          result.throughSequence < 1
        )
          return "nookctl notes: error\n";
        return `nookctl notes: approved\ncount: ${result.approved}\nthrough-sequence: ${result.throughSequence}\n`;
      case "nothing-to-approve":
        return "nookctl notes: nothing to approve\n";
      case "conflict":
        return "nookctl notes: conflict\n";
      case "denied":
        return "nookctl notes: denied\n";
      case "invalid-input":
        return "nookctl notes: invalid-input\n";
      case "unsupported-content":
        return "nookctl notes: unsupported-content\n";
      case "sync-required":
        return "nookctl notes: sync-required\n";
      case "locked":
        return "nookctl notes: locked\n";
      case "missing":
        return "nookctl notes: missing\n";
      case "empty":
        return "nookctl notes: empty\n";
      case "error": {
        if (context === "legacy") return "nookctl notes: error\n";
        let reason: unknown;
        try {
          const descriptor = Object.getOwnPropertyDescriptor(result, "reason");
          reason = descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
        } catch {
          reason = undefined;
        }
        const allowedReasons = ["service_unavailable", "sync_failed", "invalid_response"] as const;
        return `nookctl notes: ${allowedReasons.find((candidate) => candidate === reason) ?? "service_unavailable"}\n`;
      }
      default: {
        // Exhaustiveness guard.  Every variant of NotesCategoricalResult must
        // return above; a new variant without a formatter case must fail to
        // compile rather than silently inherit the shared "error" return.
        // That fall-through is exactly how an ordinary empty result set was
        // reported to operators as a failure.
        const unhandled: never = result;
        void unhandled;
        return "nookctl notes: error\n";
      }
    }
  } catch {
    return "nookctl notes: error\n";
  }
}

// ---------------------------------------------------------------------------
// Parser.
// ---------------------------------------------------------------------------

/**
 * Parse the slice of argv AFTER the `notes` token, plus an env
 * snapshot.
 *
 * The parser is total: it returns either a validated command or a
 * categorical error.  It does NOT touch the filesystem, network, or
 * runtime surface; it does NOT read or echo carrier values.
 */
export function parseNotesCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): ParseNotesCommandResult {
  try {
    if (
      typeof argv !== "object" ||
      argv === null ||
      !Array.isArray(argv) ||
      typeof env !== "object" ||
      env === null ||
      Array.isArray(env)
    ) {
      return invalidParseInput();
    }
    const safeArgv = Array.from(argv as readonly unknown[]);
    if (!safeArgv.every((argument): argument is string => typeof argument === "string")) {
      return invalidParseInput();
    }
    const stringArgv = safeArgv as string[];

    for (const name of Object.keys(env)) {
      const value = (env as Record<string, unknown>)[name];
      if (value !== undefined && typeof value !== "string") return invalidParseInput();
    }

    // Credential / body / query / path / revision / token carriers in
    // env.  Presence alone (value never read) is a categorical error.
    for (const name of FORBIDDEN_ENV_VARS) {
      if (name in env) {
        return {
          kind: "error",
          exitCode: 2,
          message:
            "refusing to read credentials or secret carriers from the environment; use the bounded CLI flags",
        };
      }
    }

    // Credential / body / query / path / revision / token carriers in
    // argv, in either flag form or `--flag=value` form.
    for (const argument of stringArgv) {
      const forbidden = FORBIDDEN_ARG_FLAGS.find(
        (candidate) => argument === candidate || argument.startsWith(`${candidate}=`),
      );
      if (forbidden !== undefined) {
        return {
          kind: "error",
          exitCode: 2,
          message:
            "refusing to read credentials, bodies, queries, paths, or revisions from a CLI flag",
        };
      }
    }

    // The approval flag must NEVER appear in `--approve-edit=value`
    // form; the only accepted spelling is the bare token.
    for (const argument of stringArgv) {
      if (argument.startsWith(`${APPROVE_EDIT_FLAG}=`)) {
        return {
          kind: "error",
          exitCode: 2,
          message: `${APPROVE_EDIT_FLAG} is a bare approval flag; the =value form is rejected`,
        };
      }
    }

    const subcommandRaw = stringArgv[0];
    const subcommand = subcommandRaw === undefined ? "help" : subcommandRaw.toLowerCase();

    switch (subcommand) {
      case "help":
      case "--help":
      case "-h":
        if (stringArgv.length > 1) return invalidParseInput();
        return { kind: "parsed", command: { kind: "help", subcommand: "help" } };
      case "browse":
        return parseBrowseOrSearch("browse", stringArgv.slice(1), { requireStdin: false });
      case "search":
        return parseBrowseOrSearch("search", stringArgv.slice(1), { requireStdin: true });
      case "get":
        return parseGet(stringArgv.slice(1));
      case "edit-census":
        return parseEditCensus(stringArgv.slice(1));
      case "create":
        return parseCreate(stringArgv.slice(1));
      case "edit":
        return parseEdit(stringArgv.slice(1));
      case "undo":
        return parseUndo(stringArgv.slice(1));
      case "approve-upload":
        if (stringArgv.length !== 1) return invalidParseInput();
        return {
          kind: "parsed",
          command: { kind: "approve-upload", subcommand: "approve-upload" },
        };
      case "delete":
        // `notes.delete` is structurally absent.  We deliberately do
        // NOT mention the token in the error message.
        return {
          kind: "error",
          exitCode: 2,
          message: "nookctl notes: unknown subcommand; use `nookctl notes help`",
        };
      default:
        return {
          kind: "error",
          exitCode: 2,
          message: "nookctl notes: unknown subcommand; use `nookctl notes help`",
        };
    }
  } catch {
    return invalidParseInput();
  }
}

function invalidParseInput(): ParseNotesCommandResult {
  return { kind: "error", exitCode: 2, message: "nookctl notes: invalid command input" };
}

// ---------------------------------------------------------------------------
// browse / search.
//
// Browse and search share the same optional bounded cursor/limit
// grammar.  Search additionally requires the exact `--stdin` flag.
// ---------------------------------------------------------------------------

function parseBrowseOrSearch(
  kind: "browse" | "search",
  rest: readonly string[],
  opts: { requireStdin: boolean },
): ParseNotesCommandResult {
  let cursor: string | undefined;
  let limit: number | undefined;
  let stdinCount = 0;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === undefined) return invalidParseInput();

    if (token === "--cursor") {
      if (cursor !== undefined) return invalidParseInput();
      const value = rest[i + 1];
      if (typeof value !== "string") return invalidParseInput();
      if (value.startsWith("--")) return invalidParseInput();
      if (!isBoundedOpaqueValue(value)) return invalidParseInput();
      cursor = value;
      i += 1;
      continue;
    }
    if (token === "--limit") {
      if (limit !== undefined) return invalidParseInput();
      const value = rest[i + 1];
      if (typeof value !== "string") return invalidParseInput();
      if (value.startsWith("--")) return invalidParseInput();
      const parsed = parseBoundedLimit(value);
      if (parsed === undefined) return invalidParseInput();
      limit = parsed;
      i += 1;
      continue;
    }
    if (token === "--stdin") {
      stdinCount += 1;
      if (stdinCount > 1) return invalidParseInput();
      continue;
    }
    // Unknown flag or extra positional.
    return invalidParseInput();
  }

  if (opts.requireStdin && stdinCount !== 1) {
    return {
      kind: "error",
      exitCode: 2,
      message: "nookctl notes search: requires --stdin (queries arrive only via bounded stdin)",
    };
  }
  if (!opts.requireStdin && stdinCount !== 0) {
    return invalidParseInput();
  }

  if (kind === "browse") {
    return {
      kind: "parsed",
      command:
        cursor === undefined && limit === undefined
          ? { kind: "browse", subcommand: "browse" }
          : {
              kind: "browse",
              subcommand: "browse",
              ...(cursor === undefined ? {} : { cursor }),
              ...(limit === undefined ? {} : { limit }),
            },
    };
  }
  return {
    kind: "parsed",
    command:
      cursor === undefined && limit === undefined
        ? { kind: "search", subcommand: "search" }
        : {
            kind: "search",
            subcommand: "search",
            ...(cursor === undefined ? {} : { cursor }),
            ...(limit === undefined ? {} : { limit }),
          },
  };
}

// ---------------------------------------------------------------------------
// get.
// ---------------------------------------------------------------------------

function parseGet(rest: readonly string[]): ParseNotesCommandResult {
  let handle: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === undefined) return invalidParseInput();

    if (token === "--handle") {
      if (handle !== undefined) return invalidParseInput();
      const value = rest[i + 1];
      if (typeof value !== "string") return invalidParseInput();
      if (value.startsWith("--")) return invalidParseInput();
      if (!isBoundedOpaqueValue(value)) return invalidParseInput();
      handle = value;
      i += 1;
      continue;
    }
    return invalidParseInput();
  }

  if (handle === undefined) {
    return {
      kind: "error",
      exitCode: 2,
      message: "nookctl notes get: requires --handle <opaque-handle>",
    };
  }

  return {
    kind: "parsed",
    command: { kind: "get", subcommand: "get", handle },
  };
}

// ---------------------------------------------------------------------------
// edit-census.
//
// Exact shapes:
//   (nothing)                    corpus census
//   --handle <opaque-handle>     census of the one note behind the handle
//   --span-tokens <1..30000>     optional span budget for the chunked compare
//
// Read-only and ungated like `get`: `--approve-edit`, `--stdin`, unknown
// flags, duplicates and extra positionals are all refused.
// ---------------------------------------------------------------------------

/** The census span-budget syntax: decimal, no sign, bounded by the protocol. */
function parseCensusSpanTokens(value: string): number | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 0 || value.length > 7) return undefined;
  if (!/^[1-9][0-9]*$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_EDIT_CENSUS_SPAN_TOKENS) return undefined;
  return parsed;
}

function parseEditCensus(rest: readonly string[]): ParseNotesCommandResult {
  let handle: string | undefined;
  let spanTokens: number | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === undefined) return invalidParseInput();

    if (token === "--handle") {
      if (handle !== undefined) return invalidParseInput();
      const value = rest[i + 1];
      if (typeof value !== "string") return invalidParseInput();
      if (value.startsWith("--")) return invalidParseInput();
      if (!isBoundedOpaqueValue(value)) return invalidParseInput();
      handle = value;
      i += 1;
      continue;
    }
    if (token === "--span-tokens") {
      if (spanTokens !== undefined) return invalidParseInput();
      const value = rest[i + 1];
      if (typeof value !== "string") return invalidParseInput();
      if (value.startsWith("--")) return invalidParseInput();
      const parsed = parseCensusSpanTokens(value);
      if (parsed === undefined) return invalidParseInput();
      spanTokens = parsed;
      i += 1;
      continue;
    }
    return invalidParseInput();
  }

  return {
    kind: "parsed",
    command: {
      kind: "edit-census",
      subcommand: "edit-census",
      ...(handle === undefined ? {} : { handle }),
      ...(spanTokens === undefined ? {} : { spanTokens }),
    },
  };
}

// ---------------------------------------------------------------------------
// edit.
//
// Exact shape:
//   --handle <opaque-handle> --approve-edit
// in any flag order, with no extras, no duplicates, no =value form.
//
// There is deliberately NO content channel here.  The note body is
// captured from the daemon and edited in the operator's own editor
// (`$VISUAL` / `$EDITOR` / `vi`); no body, title, id, path or token
// bytes may cross argv, env or stdin.
// ---------------------------------------------------------------------------

function parseEdit(rest: readonly string[]): ParseNotesCommandResult {
  let handle: string | undefined;
  let approveCount = 0;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === undefined) return invalidParseInput();

    if (token === "--handle") {
      if (handle !== undefined) return invalidParseInput();
      const value = rest[i + 1];
      if (typeof value !== "string") return invalidParseInput();
      if (value.startsWith("--")) return invalidParseInput();
      if (!isBoundedOpaqueValue(value)) return invalidParseInput();
      handle = value;
      i += 1;
      continue;
    }
    if (token === APPROVE_EDIT_FLAG) {
      approveCount += 1;
      if (approveCount > 1) return invalidParseInput();
      continue;
    }
    if (token === "--stdin") {
      return {
        kind: "error",
        exitCode: 2,
        message: "nookctl notes edit: bodies are edited in $EDITOR, not supplied on stdin",
      };
    }
    return invalidParseInput();
  }

  if (approveCount !== 1) {
    return {
      kind: "error",
      exitCode: 2,
      message: `nookctl notes edit: requires ${APPROVE_EDIT_FLAG}`,
    };
  }
  if (handle === undefined) {
    return {
      kind: "error",
      exitCode: 2,
      message: "nookctl notes edit: requires --handle <opaque-handle>",
    };
  }

  return {
    kind: "parsed",
    command: { kind: "edit", subcommand: "edit", handle },
  };
}

// ---------------------------------------------------------------------------
// create.
//
// Exact shapes:
//   --approve-edit
//   --approve-edit --notebook-id <id>
//
// in any flag order, with no extras and no duplicates.  There is NO body
// channel and NO title channel: the document is composed in $EDITOR, the
// title is derived from its first level-1 heading (D11), and the daemon
// mints the note.  A `--stdin` attempt is refused with a message naming
// the reason rather than silently ignoring the payload.
// ---------------------------------------------------------------------------

function parseCreate(rest: readonly string[]): ParseNotesCommandResult {
  let approveCount = 0;
  let notebookId: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === undefined) return invalidParseInput();

    if (token === APPROVE_EDIT_FLAG) {
      approveCount += 1;
      if (approveCount > 1) return invalidParseInput();
      continue;
    }
    if (token === "--notebook-id") {
      if (notebookId !== undefined) return invalidParseInput();
      const value = rest[i + 1];
      if (typeof value !== "string") return invalidParseInput();
      if (value.startsWith("--")) return invalidParseInput();
      if (!isBoundedNotebookId(value)) return invalidParseInput();
      notebookId = value;
      i += 1;
      continue;
    }
    if (token === "--stdin") {
      return {
        kind: "error",
        exitCode: 2,
        message: "nookctl notes create: bodies are edited in $EDITOR, not supplied on stdin",
      };
    }
    return invalidParseInput();
  }

  if (approveCount !== 1) {
    return {
      kind: "error",
      exitCode: 2,
      message: `nookctl notes create: requires ${APPROVE_EDIT_FLAG}`,
    };
  }

  return {
    kind: "parsed",
    command:
      notebookId === undefined
        ? { kind: "create", subcommand: "create" }
        : { kind: "create", subcommand: "create", notebookId },
  };
}

/**
 * D11 — the title of a created note is the text of the **first level-1
 * heading**, and that heading stays in the body.
 *
 * The scan is deliberately literal: only an ATX `#` followed by whitespace
 * starts a heading (CommonMark), so `#hashtag` is prose and `## Section` is
 * not a title.  A heading with no text is skipped, later H1s are ignored,
 * and a document with no usable H1 returns `undefined` so the caller fails
 * categorical with `invalid-input` rather than inventing a title from a
 * paragraph, a list item, or an H2.
 *
 * Three details keep the scan honest about what a heading is:
 *  - Any Markdown line ending ends a line (`\r\n`, `\r`, `\n`), so a document
 *    authored or pasted on Windows still yields its title instead of being
 *    refused as heading-less.
 *  - A trailing run of `#` is the ATX closing sequence, not part of the text;
 *    a heading left with no text at all is skipped rather than titled `###`.
 *  - A fenced code block is not prose: an indented `#` line inside a fence is
 *    code, so a fence suppresses heading recognition until it closes.  A fence
 *    marker is up to three spaces of indent and three or more backticks or
 *    tildes (four spaces is an indented code block, not a fence), and it closes
 *    only on a run of the same character at least as long as the opener.
 */
export function deriveCreateTitle(markdown: string): string | undefined {
  if (typeof markdown !== "string" || markdown.length === 0) return undefined;
  let fence: string | undefined;
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === undefined) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length) {
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined) continue;
    const match = /^#[ \t]+(\S.*?)[ \t]*$/.exec(line);
    if (match === null) continue;
    const text = match[1] ?? "";
    const title = text
      .replace(/[ \t]+#+$/, "")
      .replace(/^#+$/, "")
      .trim();
    if (title.length > 0) return title;
  }
  return undefined;
}

/** Bounded opaque notebook selector: an id the daemon minted, never a path. */
function isBoundedNotebookId(value: string): boolean {
  if (value.length === 0 || value.length > OPAQUE_VALUE_MAX_LENGTH) return false;
  return /^[A-Za-z0-9_-]+$/.test(value);
}

// ---------------------------------------------------------------------------
// undo.
//
// Exact shapes:
//   --approve-edit --status
//   --approve-edit --list
//   --approve-edit              (interactive selection of a pending operation)
//
// in any flag order, with no extras, no duplicates, no =value form,
// and no `--handle`.  There is no `--token` flag and no token env var:
// the only bytes that cross argv/env here are the flag names and the
// bare approval flag.  Selection is by daemon-minted opaque operation
// handle, chosen from `--status`/`--list` output over an interactive
// TTY; with no TTY the bare form fails categorical.
// ---------------------------------------------------------------------------

function parseUndo(rest: readonly string[]): ParseNotesCommandResult {
  let approveCount = 0;
  let selector: "status" | "list" | undefined;
  let selectorCount = 0;

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === undefined) return invalidParseInput();

    if (token === APPROVE_EDIT_FLAG) {
      approveCount += 1;
      if (approveCount > 1) return invalidParseInput();
      continue;
    }
    if (token === "--status" || token === "--list") {
      selectorCount += 1;
      if (selectorCount > 1) return invalidParseInput();
      selector = token === "--status" ? "status" : "list";
      continue;
    }
    if (token === "--stdin" || token === "--token" || token.startsWith("--token=")) {
      return {
        kind: "error",
        exitCode: 2,
        message:
          "nookctl notes undo: select a pending operation by opaque handle; no token is accepted",
      };
    }
    return invalidParseInput();
  }

  if (approveCount !== 1) {
    return {
      kind: "error",
      exitCode: 2,
      message: `nookctl notes undo: requires ${APPROVE_EDIT_FLAG}`,
    };
  }

  return {
    kind: "parsed",
    command:
      selector === undefined
        ? { kind: "undo", subcommand: "undo" }
        : { kind: "undo", subcommand: "undo", selector },
  };
}

// ---------------------------------------------------------------------------
// Bounded value validators.
// ---------------------------------------------------------------------------

/**
 * `true` iff `value` is a bounded opaque cursor or handle value:
 * the documented `<prefix>_<token>` shape with total length in
 * `1..128`.  This deliberately rejects filesystem paths, raw
 * credentials, and revision tokens; tests pin the rule.
 */
export function isBoundedOpaqueValue(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > OPAQUE_VALUE_MAX_LENGTH) return false;
  if (isReservedOpaquePrefix(value)) return false;
  return OPAQUE_VALUE_PATTERN.test(value);
}

const EDIT_CENSUS_CLASS_KEYS = ["hostile", "uninterpretable", "limit", "unclassified"] as const;
/**
 * The closed serializer-refusal vocabulary, taken from the core list so the
 * daemon and this client cannot drift apart. A census carrying any other key
 * is rejected rather than printed.
 */
const SERIALIZATION_REFUSAL_CODES = CORE_SERIALIZATION_REFUSAL_CODES;
type SerializationRefusalCode = (typeof SERIALIZATION_REFUSAL_CODES)[number];
const EDIT_CENSUS_PROJECTION_KEYS = [
  "strict",
  "strictWithPreservedBlocks",
  "opaqueHeadingFallback",
  "serializerFallback",
  "locked",
  "oversize",
  "unavailable",
] as const;
const EDIT_CENSUS_KEYS = [
  "scope",
  "total",
  "classes",
  "editRefusals",
  "serializationRefusals",
  "serializationStages",
  "serializationFallbackWithPreserved",
  "projection",
  "preservedBlocks",
  "preservedTaskLists",
  "chunked",
  "cap",
  "skipped",
  "truncated",
] as const;
const EDIT_CENSUS_CHUNKED_KEYS = [
  "spanTokens",
  "compared",
  "equal",
  "different",
  "wholeRefused",
  "failedAfterScan",
  "refusedBoth",
  "retried",
  "scanRefused",
  "notCompared",
] as const;

/**
 * A fresh copy of `value` if it is a well-formed counts-only census, else
 * `undefined`.
 *
 * Well-formed means closed keys held as plain data properties, every count a
 * non-negative safe integer, and the same invariants the daemon's serializer
 * enforces: the projection partitions `total`, the cap bounds it, refusals fit
 * inside the refused projections, task lists are preserved blocks, and a
 * bounded opaque handle is present exactly for the scoped census.  Callers
 * print the copy, so what is printed is exactly what was checked.
 */
export function normalizeNotesEditCensusCounts(value: unknown): NotesEditCensusCounts | undefined {
  try {
    const scope = isRecord(value) ? Object.getOwnPropertyDescriptor(value, "scope") : undefined;
    const scoped = scope !== undefined && "value" in scope && scope.value === "note";
    const record = closedRecord(value, [...EDIT_CENSUS_KEYS, ...(scoped ? ["handle"] : [])]);
    if (record === undefined) return undefined;
    const classes = closedRecord(record.classes, EDIT_CENSUS_CLASS_KEYS);
    const projection = closedRecord(record.projection, EDIT_CENSUS_PROJECTION_KEYS);
    const chunked = closedRecord(record.chunked, EDIT_CENSUS_CHUNKED_KEYS);
    const serializationRefusals = closedSubsetRecord(
      record.serializationRefusals,
      SERIALIZATION_REFUSAL_CODES,
    );
    const serializationStages = closedRecord(
      record.serializationStages,
      NOTE_DOCUMENT_SERIALIZATION_STAGES,
    );
    if (classes === undefined || projection === undefined) return undefined;
    if (chunked === undefined) return undefined;
    if (serializationRefusals === undefined || serializationStages === undefined) return undefined;
    if (record.scope !== "corpus" && record.scope !== "note") return undefined;
    if (
      record.scope === "note" &&
      (typeof record.handle !== "string" || !isBoundedOpaqueValue(record.handle))
    )
      return undefined;
    const counts = [
      record.total,
      record.editRefusals,
      record.serializationFallbackWithPreserved,
      record.preservedBlocks,
      record.preservedTaskLists,
      record.cap,
      record.skipped,
      ...Object.values(classes),
      ...Object.values(projection),
      ...Object.values(chunked),
      ...Object.values(serializationRefusals),
      ...Object.values(serializationStages),
    ];
    if (!counts.every(isCount)) return undefined;

    const census: NotesEditCensusCounts = Object.freeze({
      scope: record.scope,
      ...(record.scope === "note" ? { handle: record.handle as string } : {}),
      total: record.total as number,
      classes: Object.freeze({
        hostile: classes.hostile as number,
        uninterpretable: classes.uninterpretable as number,
        limit: classes.limit as number,
        unclassified: classes.unclassified as number,
      }),
      editRefusals: record.editRefusals as number,
      serializationRefusals: Object.freeze(serializationRefusals) as Readonly<
        Record<SerializationRefusalCode, number>
      >,
      serializationStages: Object.freeze(serializationStages) as Readonly<
        Record<(typeof NOTE_DOCUMENT_SERIALIZATION_STAGES)[number], number>
      >,
      serializationFallbackWithPreserved: record.serializationFallbackWithPreserved as number,
      projection: Object.freeze({
        strict: projection.strict as number,
        strictWithPreservedBlocks: projection.strictWithPreservedBlocks as number,
        opaqueHeadingFallback: projection.opaqueHeadingFallback as number,
        serializerFallback: projection.serializerFallback as number,
        locked: projection.locked as number,
        oversize: projection.oversize as number,
        unavailable: projection.unavailable as number,
      }),
      preservedBlocks: record.preservedBlocks as number,
      preservedTaskLists: record.preservedTaskLists as number,
      chunked: Object.freeze({
        spanTokens: chunked.spanTokens as number,
        compared: chunked.compared as number,
        equal: chunked.equal as number,
        different: chunked.different as number,
        wholeRefused: chunked.wholeRefused as number,
        failedAfterScan: chunked.failedAfterScan as number,
        refusedBoth: chunked.refusedBoth as number,
        retried: chunked.retried as number,
        scanRefused: chunked.scanRefused as number,
        notCompared: chunked.notCompared as number,
      }),
      cap: record.cap as number,
      skipped: record.skipped as number,
      truncated: record.truncated === true,
    });

    const p = census.projection;
    const c = census.classes;
    const serializationRefusalSum = Object.values(census.serializationRefusals).reduce(
      (sum, count) => sum + count,
      0,
    );
    const projectionSum =
      p.strict +
      p.strictWithPreservedBlocks +
      p.opaqueHeadingFallback +
      p.serializerFallback +
      p.locked +
      p.oversize +
      p.unavailable;
    const refusals = c.hostile + c.uninterpretable + c.limit + c.unclassified + census.editRefusals;
    const ch = census.chunked;
    if (
      typeof record.truncated !== "boolean" ||
      projectionSum !== census.total ||
      census.cap < 1 ||
      census.total > census.cap ||
      (census.skipped > 0 && census.total !== census.cap) ||
      census.truncated !== census.skipped > 0 ||
      refusals > p.serializerFallback + p.oversize + p.unavailable ||
      // Serializer refusals are a subset of the serializer fallbacks, and the
      // "with preserved" count is a subset of those.
      serializationRefusalSum > p.serializerFallback ||
      Object.values(census.serializationStages).reduce((sum, count) => sum + count, 0) !==
        serializationRefusalSum ||
      census.serializationFallbackWithPreserved > serializationRefusalSum ||
      // Every note counted as preserving has at least one preserved block.
      census.preservedBlocks <
        p.strictWithPreservedBlocks + census.serializationFallbackWithPreserved ||
      census.preservedTaskLists > census.preservedBlocks ||
      // The chunked section accounts for every counted note exactly once, and
      // its own partitions cannot exceed their parents.
      ch.spanTokens < 1 ||
      ch.spanTokens > MAX_EDIT_CENSUS_SPAN_TOKENS ||
      ch.compared + ch.scanRefused + ch.notCompared !== census.total ||
      ch.equal + ch.different + ch.failedAfterScan !== ch.compared ||
      ch.wholeRefused > ch.different ||
      ch.refusedBoth > ch.failedAfterScan ||
      ch.retried > ch.compared
    )
      return undefined;
    return census;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A record whose keys are a subset of a closed vocabulary and whose values are
 * all counts. Unlike {@link closedRecord} it tolerates absent keys, because the
 * census reports only the codes that actually occurred.
 */
function closedSubsetRecord(
  value: unknown,
  allowed: readonly string[],
): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const own = Reflect.ownKeys(value);
  const copy: Record<string, number> = {};
  for (const key of own) {
    if (typeof key !== "string" || !allowed.includes(key)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    if (!isCount(descriptor.value)) return undefined;
    copy[key] = descriptor.value;
  }
  return copy;
}

/**
 * A plain copy of `value` if it has exactly `keys` as own data properties,
 * else `undefined`.  Accessors are refused so nothing is evaluated twice.
 */
function closedRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key))) return undefined;
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    copy[key] = descriptor.value;
  }
  return copy;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * `true` iff `value` parses as a bounded integer in the closed
 * `1..100` range.  Empty strings, whitespace, decimals, signs, and
 * out-of-range integers are rejected; values are never echoed.
 */
export function parseBoundedLimit(value: string): number | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 0 || value.length > 4) return undefined;
  if (!/^[0-9]+$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return undefined;
  if (parsed < 1 || parsed > 100) return undefined;
  return parsed;
}

// ---------------------------------------------------------------------------
// Runner.
// ---------------------------------------------------------------------------

/**
 * Run a bounded notes command.
 *
 * The runner NEVER reads `process.env` / `process.argv`; the CLI
 * dispatcher is the only thing that snapshots the environment, and
 * it explicitly drops credential carriers before calling the parser.
 *
 * Ordering:
 *
 *   parse → credential-carrier rejection → approval gate → runtime
 *   construction → dispatch → closed categorical result
 *
 * On any earlier failure (parse error, carrier rejection, approval
 * gate failure, malformed input) the runtime factory is NEVER
 * called.
 */
export async function runNotesCommand(
  options: RunNotesCommandOptions,
): Promise<NotesCategoricalResult> {
  let normalized: RunNotesCommandOptions;
  try {
    normalized = normalizeRunOptions(options);
  } catch {
    return {
      kind: "error",
      exitCode: 2,
      message: "nookctl notes: invalid command input",
    };
  }

  const parsed = parseNotesCommand(normalized.argv, normalized.env);
  if (parsed.kind === "error") {
    return { kind: "error", exitCode: parsed.exitCode, message: parsed.message };
  }
  const command = parsed.command;

  if (command.kind === "help") {
    return { kind: "help", text: formatNotesHelp() };
  }

  // Validate the caller-supplied stdin search query BEFORE constructing
  // the runtime.  Invalid input must not open state or reach a source.
  let validatedQuery: string | undefined;
  if (command.kind === "search") {
    const queryVerdict = parseNotesSearchQuery(normalized.searchQuery);
    if (queryVerdict.kind !== "query") return { kind: "invalid-input" };
    validatedQuery = queryVerdict.query;
  }

  // A bare `notes undo` needs an interactive selector.  Fail before
  // constructing any runtime or touching the daemon when there is none,
  // rather than reversing an operation the operator did not choose.
  if (
    command.kind === "undo" &&
    command.selector === undefined &&
    (normalized.interactive === undefined ||
      normalized.interactive.tty !== true ||
      typeof normalized.interactive.select !== "function")
  ) {
    return { kind: "invalid-input" };
  }

  // Approval is a human terminal capability.  Refuse before runtime
  // construction when either terminal side is absent or no confirmation seam
  // exists; in particular, never invent a sequence bound for an empty queue.
  if (
    command.kind === "approve-upload" &&
    (normalized.interactive === undefined ||
      normalized.interactive.tty !== true ||
      typeof normalized.interactive.confirmUpload !== "function" ||
      typeof normalized.interactive.showUploadSummary !== "function")
  ) {
    return { kind: "invalid-input" };
  }

  // The runtime factory is constructed ONLY after parse + approval
  // gate have both passed.  Read-only commands (`browse`, `search`,
  // `get`, `edit-census`) and `undo --status`/`--list` are ungated but they still go
  // through this single seam.
  let runtime: NotesCommandRuntime;
  try {
    runtime = await normalized.createRuntime();
  } catch {
    // Runtime construction failures collapse to a closed categorical
    // `error`.  No cause / message / path leaks across the boundary.
    return {
      kind: "error",
      exitCode: 3,
      message: "nookctl notes: runtime construction refused",
    };
  }

  try {
    switch (command.kind) {
      case "browse":
        return await runtime.browse({
          ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
          ...(command.limit === undefined ? {} : { limit: command.limit }),
        });
      case "search":
        return await runtime.search({
          query: validatedQuery as string,
          ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
          ...(command.limit === undefined ? {} : { limit: command.limit }),
        });
      case "get":
        return await runtime.get({ handle: command.handle });
      case "edit-census":
        return await runEditCensus(runtime, command);
      case "edit":
        // The body never crosses this boundary: the runtime captures the
        // trusted preimage, runs the operator's editor, and applies the
        // result.  Only the opaque handle is passed down.
        return await runtime.edit({ handle: command.handle });
      case "create":
        // The body never crosses this boundary either: the runtime runs the
        // operator's editor over an empty document, derives the title from
        // the first level-1 heading (D11), and creates the note.
        return await runtime.create(
          command.notebookId === undefined ? {} : { notebookId: command.notebookId },
        );
      case "undo":
        return await runUndo(runtime, command, normalized.interactive);
      case "approve-upload":
        return await runApproveUpload(runtime, normalized.interactive);
    }
  } catch {
    // Any runtime throw collapses to the closed categorical `error`.
    // The cause / message / path is NEVER forwarded.
    return {
      kind: "error",
      exitCode: 3,
      message: "nookctl notes: runtime error",
    };
  }
}

/**
 * `notes edit-census` — read-only, counts only.
 *
 * A census must answer the scope that was asked: the corpus when no handle
 * was given, and otherwise the given handle exactly.  Anything else, or a
 * success shape belonging to another command, is an invalid response rather
 * than something to print.
 */
async function runEditCensus(
  runtime: NotesCommandRuntime,
  command: Extract<ParsedNotesCommand, { kind: "edit-census" }>,
): Promise<NotesCategoricalResult> {
  if (typeof runtime.editCensus !== "function") {
    return {
      kind: "error",
      exitCode: 3,
      message: "nookctl notes: runtime unavailable",
      reason: "service_unavailable",
    };
  }
  const result = await runtime.editCensus({
    ...(command.handle === undefined ? {} : { handle: command.handle }),
    ...(command.spanTokens === undefined ? {} : { spanTokens: command.spanTokens }),
  });
  switch (result.kind) {
    case "edit-census": {
      const census = normalizeNotesEditCensusCounts(result.census);
      if (
        census !== undefined &&
        census.scope === (command.handle === undefined ? "corpus" : "note") &&
        census.handle === command.handle &&
        // The daemon echoes the budget it used; a result that silently ignored
        // the requested one is not the measurement that was asked for.
        (command.spanTokens === undefined || census.chunked.spanTokens === command.spanTokens)
      )
        return { kind: "edit-census", census };
      break;
    }
    case "missing":
    case "denied":
    case "invalid-input":
    case "locked":
    case "conflict":
    case "unsupported-content":
    case "sync-required":
    case "error":
      return result;
  }
  return {
    kind: "error",
    exitCode: 3,
    message: "nookctl notes: runtime unavailable",
    reason: "invalid_response",
  };
}

async function runApproveUpload(
  runtime: NotesCommandRuntime,
  interactive: RunNotesCommandOptions["interactive"],
): Promise<NotesCategoricalResult> {
  const showUploadSummary = interactive?.showUploadSummary;
  if (
    interactive === undefined ||
    interactive.tty !== true ||
    typeof interactive.confirmUpload !== "function" ||
    typeof showUploadSummary !== "function" ||
    typeof runtime.blockingSummary !== "function" ||
    typeof runtime.approveUpload !== "function"
  ) {
    return { kind: "invalid-input" };
  }

  let preview: UploadBlockingSummary | NotesCategoricalResult;
  try {
    preview = await runtime.blockingSummary();
  } catch {
    return { kind: "error", exitCode: 3, message: "nookctl notes: runtime error" };
  }
  if (!isUploadBlockingSummary(preview)) {
    return isUploadApprovalError(preview) ? preview : { kind: "invalid-input" };
  }
  const summary = preview;
  try {
    showUploadSummary(summary);
  } catch {
    return { kind: "invalid-input" };
  }
  if (summary.total === 0 || summary.highestSequence === null) {
    return { kind: "nothing-to-approve" };
  }

  let typed: string | undefined;
  try {
    typed = await interactive.confirmUpload(summary);
  } catch {
    typed = undefined;
  }
  if (typed !== String(summary.highestSequence)) return { kind: "invalid-input" };

  try {
    return await runtime.approveUpload({ throughSequence: summary.highestSequence });
  } catch {
    return { kind: "error", exitCode: 3, message: "nookctl notes: runtime error" };
  }
}

function isUploadApprovalError(value: unknown): value is NotesCategoricalResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  switch (candidate.kind) {
    case "missing":
    case "denied":
    case "invalid-input":
    case "locked":
    case "conflict":
      return true;
    case "error":
      return (
        candidate.exitCode === 3 &&
        (candidate.message === "sync failed" ||
          candidate.message === "nookctl notes: runtime unavailable") &&
        (candidate.reason === undefined ||
          candidate.reason === "sync_failed" ||
          candidate.reason === "service_unavailable")
      );
    default:
      return false;
  }
}

function isUploadBlockingSummary(value: unknown): value is UploadBlockingSummary {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const total = candidate.total;
  const highestSequence = candidate.highestSequence;
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    (highestSequence !== null &&
      (typeof highestSequence !== "number" ||
        !Number.isSafeInteger(highestSequence) ||
        highestSequence < 1))
  ) {
    return false;
  }
  const operation = candidate.byOperation;
  const origin = candidate.byOrigin;
  if (
    operation === null ||
    typeof operation !== "object" ||
    Array.isArray(operation) ||
    origin === null ||
    typeof origin !== "object" ||
    Array.isArray(origin)
  ) {
    return false;
  }
  const operationRecord = operation as Record<string, unknown>;
  const originRecord = origin as Record<string, unknown>;
  return (
    ["create", "append", "update", "delete"].every((key) => {
      const count = operationRecord[key];
      return typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
    }) &&
    ["operator", "unknown"].every((key) => {
      const count = originRecord[key];
      return typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
    })
  );
}

/**
 * `notes undo` — list pending operations, or select one interactively.
 *
 * The selector forms are read-only and ungated.  The bare form needs a
 * usable TTY seam: without one the command fails categorical rather than
 * reversing an operation the operator did not choose.  A returned handle
 * is re-validated against the bounded list, so a hostile `select`
 * implementation cannot smuggle a value the daemon never minted.
 */
async function runUndo(
  runtime: NotesCommandRuntime,
  command: Extract<ParsedNotesCommand, { kind: "undo" }>,
  interactive: RunNotesCommandOptions["interactive"],
): Promise<NotesCategoricalResult> {
  if (command.selector !== undefined) return await runtime.operations();

  if (
    interactive === undefined ||
    interactive.tty !== true ||
    typeof interactive.select !== "function"
  ) {
    return { kind: "invalid-input" };
  }

  const listed = await runtime.operations();
  if (listed.kind !== "operations") return listed;
  if (listed.handles.length === 0) return listed;

  let chosen: string | undefined;
  try {
    chosen = await interactive.select(listed.handles);
  } catch {
    chosen = undefined;
  }
  if (
    typeof chosen !== "string" ||
    !isBoundedOpaqueValue(chosen) ||
    !listed.handles.includes(chosen)
  ) {
    return { kind: "invalid-input" };
  }
  return await runtime.undo({ operationHandle: chosen });
}

function normalizeRunOptions(options: RunNotesCommandOptions): RunNotesCommandOptions {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.argv !== "object" ||
    options.argv === null ||
    !Array.isArray(options.argv) ||
    typeof options.env !== "object" ||
    options.env === null ||
    Array.isArray(options.env) ||
    typeof options.createRuntime !== "function"
  ) {
    throw new Error("invalid options");
  }
  for (const argument of options.argv) {
    if (typeof argument !== "string") throw new Error("invalid options");
  }
  for (const name of Object.keys(options.env)) {
    const value = (options.env as Record<string, unknown>)[name];
    if (value !== undefined && typeof value !== "string") throw new Error("invalid options");
  }
  return options;
}
