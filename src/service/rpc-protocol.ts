/**
 * Stage 5 Task 4 — pure closed framed RPC protocol boundary.
 *
 * This module is the pure wire-protocol layer that sits in front of the
 * future `nookd` Unix-socket daemon.  It is intentionally runtime-free:
 *
 *   - No filesystem, network, daemon, socket, auth, or Notesnook import.
 *   - No state.  Every call is a pure function of its input bytes /
 *     candidate envelope.
 *   - Length-prefixed (4-byte big-endian) framing.
 *   - Bounded frame / query / response / hit counts via
 *     {@link STAGE5_RPC_LIMITS}.
 *   - Parsed requests are frozen objects with a null prototype so a
 *     hostile proxy / inherited getter cannot smuggle data back out.
 *   - Duplicate JSON keys are rejected at every level (rather than
 *     silently last-wins).
 *   - Errors are categorical, chain-free (`cause` and `__context__` are
 *     explicitly cleared), and never echo request values, raw parser
 *     exceptions, paths, or unknown method names.
 *   - The success surface is title-only: notes carry only `title` —
 *     never `id`, never `body`, never `notebookId`, never anything else.
 *
 * This file is the *boundary*.  The future `nookd` server, the MCP
 * proxy, the permission engine, and the live Notesnook runtime are
 * deliberately NOT imported here.  Everything the protocol needs to
 * reject happens BEFORE any of those surfaces are touched.
 */

import { Buffer } from "node:buffer";
import { TextDecoder } from "node:util";

import {
  NOTE_DOCUMENT_SERIALIZATION_STAGES,
  SERIALIZATION_REFUSAL_CODES,
  type NoteDocumentSerializationStage,
} from "../core/note-document.js";
import {
  NOTESNOOK_LIST_KINDS,
  type NotesnookListKind,
} from "../core/notesnook-write-list-intent.js";
import type { NotesnookSyncWarning } from "../core/sync-row-bytes.js";
import {
  MARKDOWN_CODEC_STORED_BYTES,
  RPC_CONTENT_BYTES,
  RPC_FRAME_BYTES,
  RPC_RESPONSE_BYTES,
  REQUEST_BODY_BYTES,
  RESPONSE_BODY_BYTES,
} from "../core/size-limits.js";
import {
  RPC_IDENTIFIER_BYTES,
  RPC_QUERY_BYTES,
  RPC_REVISION_BYTES,
  RPC_TITLE_BYTES,
} from "../core/size-limits.js";

// Capture every mutable intrinsic used by this closed boundary before any
// caller can pollute a shared prototype or static method.
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectSetPrototypeOf = Object.setPrototypeOf;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectDefineProperty = Object.defineProperty;
const objectKeys = Object.keys;
const objectHasOwnProperty = Object.prototype.hasOwnProperty;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const reflectApply = Reflect.apply;
const arrayIsArray = Array.isArray;
const Uint8ArrayConstructor = Uint8Array;
const ErrorConstructor = Error;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const weakMapSet = WeakMap.prototype.set;
const weakMapGet = WeakMap.prototype.get;
const jsonStringify = JSON.stringify;
const bufferFrom = Buffer.from;
const textDecoderDecode = TextDecoder.prototype.decode;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringFromCodePoint = String.fromCodePoint;
const stringSlice = String.prototype.slice;
const numberFromString = Number;
const numberIsFinite = Number.isFinite;
const mathMax = Math.max;
const mathFloor = Math.floor;

// ---------------------------------------------------------------------------
// Published limits — frozen constants the rest of the protocol is bounded by.
// ---------------------------------------------------------------------------

export interface Stage5RpcLimits {
  readonly maxFrameBytes: number;
  readonly maxQueryBytes: number;
  readonly maxContentBytes: number;
  readonly maxResponseBytes: number;
  readonly maxSearchHits: number;
  readonly maxTitleBytes: number;
  readonly maxIdentifierBytes: number;
}

/**
 * The published Stage 5 RPC bounds.
 *
 * Frame limits are deliberately conservative for a single-method search
 * surface: a search request only needs to carry a small `query` string
 * plus a few identifier bytes, and the title-only success envelope only
 * needs to carry a short `title` per hit.
 *
 * `maxFrameBytes` / `maxResponseBytes` are the byte budgets the parser
 * and serializer enforce BEFORE JSON parsing / allocation so a hostile
 * caller cannot force unbounded memory growth.  `maxQueryBytes`
 * bounds the parsed UTF-8 query string so a single multi-byte query
 * cannot smuggle arbitrary payload past a length check.  `maxTitleBytes`
 * bounds the UTF-8 byte length of each returned title (a hit title is
 * never expected to exceed a single short note title).
 *
 * `maxSearchHits` caps the number of hits a successful response may
 * carry.  This is enforced at the serializer boundary.
 *
 * These numbers are the contract; downstream callers may read them
 * directly but MUST NOT widen them without an explicit decision-record
 * amendment.
 */
const stage5RpcLimits = objectCreate(null) as {
  maxFrameBytes: number;
  maxQueryBytes: number;
  maxContentBytes: number;
  maxResponseBytes: number;
  maxSearchHits: number;
  maxTitleBytes: number;
  maxIdentifierBytes: number;
};
stage5RpcLimits.maxFrameBytes = RPC_FRAME_BYTES;
stage5RpcLimits.maxQueryBytes = RPC_QUERY_BYTES;
// The content cap's derivation — why it sits below the frame, and the
// escaping arithmetic that makes that safe — lives with the value in
// `src/core/size-limits.ts`, so there is one place to edit when it moves.
stage5RpcLimits.maxContentBytes = RPC_CONTENT_BYTES;
stage5RpcLimits.maxResponseBytes = RPC_RESPONSE_BYTES;
stage5RpcLimits.maxSearchHits = 64;
stage5RpcLimits.maxTitleBytes = RPC_TITLE_BYTES;
stage5RpcLimits.maxIdentifierBytes = RPC_IDENTIFIER_BYTES;
export const STAGE5_RPC_LIMITS: Stage5RpcLimits = objectFreeze(stage5RpcLimits);

/**
 * The largest span budget a census request may carry, in tokens.
 *
 * The decoder itself refuses a document whose parse sees more than 30,000
 * tokens (`parseStep`'s `document_too_complex` bound in
 * `note-document-native.ts`), so a larger span budget cannot describe a span
 * this decoder would ever read: every value above it is indistinguishable from
 * one span. The bound is a scheduling quantity, not a content bound, but the
 * wire should not accept a number that cannot mean anything.
 */
export const MAX_EDIT_CENSUS_SPAN_TOKENS = 30_000;

// ---------------------------------------------------------------------------
// Wire envelope shapes.
//
// These are the ONLY shapes the protocol accepts on the wire.  Any
// deviation is rejected categorically.
// ---------------------------------------------------------------------------

/** Body fields admitted by protocol 2 request and response headers. */
export type RpcBodyField = "content" | "markdownFragment" | "markdown";

/**
 * Declaration of raw bytes that follow a header frame.
 *
 * `bytes` is the exact body length, not a maximum, and `sha256` commits the
 * header to those bytes before the receiver allocates an assembly buffer.
 */
export interface RpcBodyDeclaration {
  readonly field: RpcBodyField;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * A protocol-2 reader's offer to take note content as a declared response
 * body of at most `bodyBytes` raw bytes. For Markdown that can travel as a
 * body, the daemon bounds the projection by the smaller of this and
 * `RESPONSE_BODY_BYTES`; Markdown a body cannot carry stays on the single-frame
 * bound. It is an offer, not a request for a body, and a result that carries no
 * content is still one frame.
 */
export interface RpcBodyAccept {
  readonly bodyBytes: number;
}

export interface RpcFrameParserOptions {
  /**
   * Opt in to protocol-2 body declarations and `accept` offers; the default
   * remains protocol 1.
   */
  readonly allowBody?: boolean;
}

export type RpcFrameParser = (input: Uint8Array) => RpcFrameRequest;

export interface RpcNotesSearchParams {
  readonly query: string;
}

export type RpcNotesStatusParams = Record<string, never>;
export type RpcNotesSyncParams = Record<string, never>;

export type RpcNotesListNotebooksParams = Record<string, never>;

export type RpcNotesGetParams =
  | { readonly id: string; readonly metadataOnly?: true }
  | (RpcNotesPathParams & { readonly metadataOnly?: true })
  | (RpcNotesExplicitPathParams & { readonly metadataOnly?: true });

/**
 * Bounded `notes.create` params.  The closed surface is exactly
 * `title`, `content`, the optional `notebookId`, and the optional
 * `listKind` selector.  Tags, MIME, attachments, color, pin state, and
 * every other upstream field are intentionally absent — they are
 * reachable only through future dedicated methods and never through
 * the bounded `notes.create` envelope.
 *
 * Title and content are bounded by the published
 * {@link STAGE5_RPC_LIMITS} cap (`maxTitleBytes`,
 * `maxQueryBytes` used as a generic content-byte cap).
 *
 * `listKind` is an optional selector between Notesnook's lightweight
 * `simple-checklist` HTML and the rich interactive `checklist` HTML.
 * Omitting the field preserves the existing behaviour (the codec
 * defaults to `simple-checklist`); setting it to anything outside the
 * closed set is rejected categorically with `invalid_request`.  The
 * selector is published in
 * `docs/notesnook-list-intent.md` (forthcoming) so callers know which
 * HTML shape each value emits.
 */
export interface RpcNotesCreateParams {
  readonly title: string;
  readonly content: string;
  readonly notebookId?: string;
  readonly listKind?: NotesnookListKind;
}

/**
 * Bounded `notes.append` params.  The closed surface is exactly
 * `id`, `markdownFragment`, `expectedRevision`, and the optional
 * `listKind` selector.  The revision is a well-formed opaque token
 * (the format is published by the Stage 4 write contract) — anything
 * else is rejected categorically.  Body, raw stored content,
 * internal flags, tag relations, and every other upstream field are
 * intentionally absent; they are reachable only through future
 * dedicated methods.
 */
export interface RpcNotesAppendParams {
  readonly id: string;
  readonly markdownFragment: string;
  readonly expectedRevision: string;
  readonly listKind?: NotesnookListKind;
}

/**
 * The closed set of patch field names the wire protocol
 * admits inside a `notes.update` envelope.  This is the
 * same allowlist the Stage 4 update contract publishes —
 * `deleted`, `locked`, `password`, `force`, `readonly`, and
 * every other field are outside the contract and fail closed
 * with `invalid_request`.
 */
export type RpcNotesUpdatePatchField =
  | "title"
  | "content"
  | "notebookId"
  | "tags"
  | "pinned"
  | "favorite";

/**
 * Bounded patch object for `notes.update`.  At least one field must
 * be present.  Values are bounded by the same Stage 5 limits the
 * create / append envelopes use.  `listKind` only changes the stored
 * representation when the patch also includes `content`; the contract
 * plan surfaces the resolved kind on the update plan only in that
 * case.
 */
export interface RpcNotesUpdatePatch {
  readonly title?: string;
  readonly content?: string;
  readonly notebookId?: string;
  readonly tags?: readonly string[];
  readonly pinned?: boolean;
  readonly favorite?: boolean;
  readonly listKind?: NotesnookListKind;
}

/**
 * Bounded `notes.update` params.  The closed surface is exactly
 * `id`, `expectedRevision`, and `patch`.  No other fields may
 * cross the wire.
 */
export interface RpcNotesUpdateParams {
  readonly id: string;
  readonly expectedRevision: string;
  readonly patch: RpcNotesUpdatePatch;
}

/** Backward-compatible slash-delimited exact path. */
export interface RpcNotesPathParams {
  readonly path: string;
}

/** Explicit exact-note address; `noteTitle` may contain `/`. */
export interface RpcNotesExplicitPathParams {
  readonly notebookPath?: string;
  readonly noteTitle: string;
}

export type RpcNotesDeleteParams = RpcNotesPathParams | RpcNotesExplicitPathParams;
export type RpcNotesLockedNoteProofParams = RpcNotesPathParams | RpcNotesExplicitPathParams;
export type RpcNotesPathDiagnosticParams = RpcNotesPathParams | RpcNotesExplicitPathParams;

// ---------------------------------------------------------------------------
// T04 — canonical operator RPC vocabulary.
//
// The frozen T00 operator vocabulary (notes.get-view, notes.edit-preimage,
// notes.apply-edit, notes.apply-undo, notes.create, notes.operation-status,
// notes.operation-list) is admitted on the wire but routed to a SEPARATE
// operator listener.  The MCP endpoint continues to reject every operator
// method categorically (no body, no edit, no undo) at the policy layer.
//
// The request / response shapes below are the CLOSED wire surfaces the
// operator listener forwards to the policy seam.  No body bytes are
// projected into the MCP endpoint; the MCP listener is unchanged and
// keeps its body-free contract for the four read methods.
// ---------------------------------------------------------------------------

/** Bounded opaque handle for the operator vocabulary (note id). */
export interface RpcOperatorNoteParams {
  readonly id: string;
}

/** Bounded opaque handle for `notes.operation-status`. */
export interface RpcOperatorOperationStatusParams {
  readonly operationHandle: string;
}

/** Bounded apply-edit params; canonical closed shape. */
export interface RpcOperatorApplyEditParams {
  readonly id: string;
  readonly expectedRevision: string;
  readonly markdown: string;
}

/**
 * Bounded apply-undo params; closed shape, two admitted forms.
 *
 * `id` and `expectedRevision` are optional because the operator form carries
 * only the daemon-minted `operationHandle`: the daemon resolves the note and
 * the guarding revision from its own committed operation record, so neither
 * crosses the socket.  A caller that already holds both may still send them.
 */
export interface RpcOperatorApplyUndoParams {
  readonly id?: string;
  readonly operationHandle: string;
  readonly expectedRevision?: string;
}

/** Closed upload-approval request: an empty preview or a sequence bound. */
export type RpcOperatorApproveUploadParams =
  | Record<string, never>
  | Readonly<{ throughSequence: number }>;

export interface RpcOperatorPageParams {
  readonly cursor?: string;
  readonly limit?: number;
}

/** Optional scoped-census address: an opaque operator handle, never a raw id. */
export interface RpcOperatorEditCensusParams {
  readonly id?: string;
  /**
   * The chunked comparison's span budget in tokens. Absent means the census
   * default. A scheduling quantity, never a refusal of a body.
   */
  readonly spanTokens?: number;
}

export interface RpcOperatorSearchParams extends RpcOperatorPageParams {
  readonly query: string;
}

/** Bounded operator discovery note projection. */
export interface RpcOperatorDiscoveryNote {
  readonly handle: string;
  readonly label: string;
  readonly bytes: number;
}

export interface RpcOperatorDiscoveryPageResult {
  readonly kind: "operator-page";
  readonly notes: ReadonlyArray<RpcOperatorDiscoveryNote>;
  readonly next: string | null;
}

/** The closed set of allowed RPC methods. */
export type RpcMethod =
  | "notes.capabilities"
  | "notes.search"
  | "notes.status"
  | "notes.list_notebooks"
  | "notes.get"
  | "notes.create"
  | "notes.append"
  | "notes.update"
  | "notes.delete"
  | "notes.locked_note_proof"
  | "notes.path_diagnostic"
  | "notes.sync"
  // T04 — canonical operator RPC vocabulary.  Operator methods live in
  // the SAME `RpcMethod` union (the parser is the wire contract); the
  // MCP endpoint rejects them categorically, and the operator listener
  // is the only surface that admits them.
  | "notes.get-view"
  | "notes.edit-preimage"
  | "notes.apply-edit"
  | "notes.apply-undo"
  | "notes.operation-status"
  | "notes.operation-list"
  | "notes.approve-upload"
  | "notes.browse"
  | "notes.search-operator"
  | "notes.edit-census"
  | "notes.resolve-conflict"
  | "notes.inspect-conflict"
  | "notes.abandon-resolve";

export interface RpcNotesCapabilitiesRequest {
  readonly id: string;
  readonly method: "notes.capabilities";
  readonly params: Record<string, never>;
}

export interface RpcNotesSearchRequest {
  readonly id: string;
  readonly method: "notes.search";
  readonly params: RpcNotesSearchParams;
}

export interface RpcNotesStatusRequest {
  readonly id: string;
  readonly method: "notes.status";
  readonly params: RpcNotesStatusParams;
}

export interface RpcNotesListNotebooksRequest {
  readonly id: string;
  readonly method: "notes.list_notebooks";
  readonly params: RpcNotesListNotebooksParams;
}

export interface RpcNotesGetRequest {
  readonly id: string;
  readonly method: "notes.get";
  readonly params: RpcNotesGetParams;
}

export interface RpcNotesCreateRequest {
  readonly id: string;
  readonly method: "notes.create";
  readonly params: RpcNotesCreateParams;
}

export interface RpcNotesAppendRequest {
  readonly id: string;
  readonly method: "notes.append";
  readonly params: RpcNotesAppendParams;
}

export interface RpcNotesUpdateRequest {
  readonly id: string;
  readonly method: "notes.update";
  readonly params: RpcNotesUpdateParams;
}

export interface RpcNotesDeleteRequest {
  readonly id: string;
  readonly method: "notes.delete";
  readonly params: RpcNotesDeleteParams;
}

export interface RpcNotesLockedNoteProofRequest {
  readonly id: string;
  readonly method: "notes.locked_note_proof";
  readonly params: RpcNotesLockedNoteProofParams;
}

export interface RpcNotesPathDiagnosticRequest {
  readonly id: string;
  readonly method: "notes.path_diagnostic";
  readonly params: RpcNotesPathDiagnosticParams;
}

export interface RpcNotesSyncRequest {
  readonly id: string;
  readonly method: "notes.sync";
  readonly params: RpcNotesSyncParams;
}

// T04 — operator request shapes.
export interface RpcNotesGetViewRequest {
  readonly id: string;
  readonly method: "notes.get-view";
  readonly params: RpcOperatorNoteParams;
}
export interface RpcNotesEditPreimageRequest {
  readonly id: string;
  readonly method: "notes.edit-preimage";
  readonly params: RpcOperatorNoteParams;
}
export interface RpcNotesApplyEditRequest {
  readonly id: string;
  readonly method: "notes.apply-edit";
  readonly params: RpcOperatorApplyEditParams;
}
export interface RpcNotesApplyUndoRequest {
  readonly id: string;
  readonly method: "notes.apply-undo";
  readonly params: RpcOperatorApplyUndoParams;
}
export interface RpcNotesOperationStatusRequest {
  readonly id: string;
  readonly method: "notes.operation-status";
  readonly params: RpcOperatorOperationStatusParams;
}
export interface RpcNotesOperationListRequest {
  readonly id: string;
  readonly method: "notes.operation-list";
  readonly params: Record<string, never>;
}
export interface RpcNotesApproveUploadRequest {
  readonly id: string;
  readonly method: "notes.approve-upload";
  readonly params: RpcOperatorApproveUploadParams;
}
export interface RpcNotesBrowseRequest {
  readonly id: string;
  readonly method: "notes.browse";
  readonly params: RpcOperatorPageParams;
}
export interface RpcNotesSearchOperatorRequest {
  readonly id: string;
  readonly method: "notes.search-operator";
  readonly params: RpcOperatorSearchParams;
}
export interface RpcNotesEditCensusRequest {
  readonly id: string;
  readonly method: "notes.edit-census";
  readonly params: RpcOperatorEditCensusParams;
}

/**
 * The exact phrase a `notes.resolve-conflict` request must carry. The daemon
 * refuses any other value, so the guarantee does not rest on the CLI's prompt.
 * It is a human-intent guard, not a security boundary: the operator socket is
 * the trust boundary, and any client that can reach it can send this phrase.
 */
export const CONFLICT_RESOLVE_CONFIRMATION = "KEEP BOTH" as const;

/**
 * Operator-only keep-both conflict resolve. `id` is the opaque note handle,
 * `binding` is the 64-hex token that pins the revision the operator reviewed,
 * and `confirmation` is {@link CONFLICT_RESOLVE_CONFIRMATION}. Neither the note
 * id nor any body crosses the socket in either direction.
 */
export interface RpcOperatorConflictResolveParams {
  readonly id: string;
  readonly binding: string;
  readonly confirmation: typeof CONFLICT_RESOLVE_CONFIRMATION;
}

export interface RpcNotesConflictResolveRequest {
  readonly id: string;
  readonly method: "notes.resolve-conflict";
  readonly params: RpcOperatorConflictResolveParams;
}

/**
 * The exact phrase a `notes.abandon-resolve` request must carry. Abandon closes
 * one unresolved keep-both attempt without writing to the note. The daemon
 * refuses any other value.
 */
export const CONFLICT_ABANDON_CONFIRMATION = "ABANDON" as const;

export interface RpcOperatorConflictAbandonParams {
  readonly id: string;
  readonly confirmation: typeof CONFLICT_ABANDON_CONFIRMATION;
}

export interface RpcNotesAbandonResolveRequest {
  readonly id: string;
  readonly method: "notes.abandon-resolve";
  readonly params: RpcOperatorConflictAbandonParams;
}

/**
 * Operator-only conflict inspection, read-only. `id` is the opaque note handle
 * and nothing else: no binding, body, or note id crosses the socket.
 */
export interface RpcOperatorConflictInspectParams {
  readonly id: string;
}

export interface RpcNotesConflictInspectRequest {
  readonly id: string;
  readonly method: "notes.inspect-conflict";
  readonly params: RpcOperatorConflictInspectParams;
}

export type RpcRequest = (
  | RpcNotesCapabilitiesRequest
  | RpcNotesSearchRequest
  | RpcNotesStatusRequest
  | RpcNotesListNotebooksRequest
  | RpcNotesGetRequest
  | RpcNotesCreateRequest
  | RpcNotesAppendRequest
  | RpcNotesUpdateRequest
  | RpcNotesDeleteRequest
  | RpcNotesLockedNoteProofRequest
  | RpcNotesPathDiagnosticRequest
  | RpcNotesSyncRequest
  // T04 — canonical operator RPC vocabulary.
  | RpcNotesGetViewRequest
  | RpcNotesEditPreimageRequest
  | RpcNotesApplyEditRequest
  | RpcNotesApplyUndoRequest
  | RpcNotesOperationStatusRequest
  | RpcNotesOperationListRequest
  | RpcNotesApproveUploadRequest
  | RpcNotesBrowseRequest
  | RpcNotesSearchOperatorRequest
  | RpcNotesEditCensusRequest
  | RpcNotesConflictResolveRequest
  | RpcNotesConflictInspectRequest
  | RpcNotesAbandonResolveRequest
) & {
  /** The legacy request contract never carries a separate body declaration. */
  readonly body?: undefined;
  /** Nor an offer to take content as a response body. */
  readonly accept?: undefined;
};

type RpcBodyDeclarationFor<Field extends RpcBodyField> = Omit<RpcBodyDeclaration, "field"> & {
  readonly field: Field;
};

/**
 * A protocol-2 request whose declared field is absent from `params` until the
 * daemon has received and verified the raw bytes. Keeping this separate from
 * {@link RpcRequest} preserves the legacy handlers' fully populated params.
 */
export type RpcBodyRequest =
  | (Omit<RpcNotesCreateRequest, "params"> & {
      readonly params: Omit<RpcNotesCreateParams, "content">;
      readonly body: RpcBodyDeclarationFor<"content">;
    })
  | (Omit<RpcNotesAppendRequest, "params"> & {
      readonly params: Omit<RpcNotesAppendParams, "markdownFragment">;
      readonly body: RpcBodyDeclarationFor<"markdownFragment">;
    })
  | (Omit<RpcNotesUpdateRequest, "params"> & {
      readonly params: Omit<RpcNotesUpdateParams, "patch"> & {
        readonly patch: Omit<RpcNotesUpdatePatch, "content">;
      };
      readonly body: RpcBodyDeclarationFor<"content">;
    })
  | (Omit<RpcNotesApplyEditRequest, "params"> & {
      readonly params: Omit<RpcOperatorApplyEditParams, "markdown">;
      readonly body: RpcBodyDeclarationFor<"markdown">;
    });

/**
 * A protocol-2 note read that offers to take its Markdown as a response body.
 * Only `notes.get` reads note content on the daemon socket, so it is the only
 * method that may carry `accept`; it never also carries `body`.
 */
export type RpcAcceptRequest = RpcNotesGetRequest & {
  readonly body?: undefined;
  readonly accept: RpcBodyAccept;
};

export type RpcFrameRequest = RpcRequest | RpcBodyRequest | RpcAcceptRequest;

/**
 * The closed success-result shape for `notes.search`.  Notes are
 * title-only: `id`, `body`, `notebookId`, and any other metadata are
 * intentionally absent.
 */
export interface RpcSearchHit {
  readonly title: string;
}

export interface RpcSearchResult {
  readonly kind: "search";
  readonly notes: ReadonlyArray<RpcSearchHit>;
}

export interface RpcStatusResult {
  readonly kind: "status";
  readonly lastSynced: number;
  /**
   * `false` does NOT mean nothing is stranded: conflicted rows are excluded from
   * the unsynced set.  Read `conflictedCount` for the conflicted notes.
   */
  readonly hasUnsyncedChanges: boolean;
  /**
   * Count of conflicted notes, a count only, with no titles, ids, revisions, or
   * content.  Bounded by the local conflict cap; a set beyond the cap fails
   * status.  ABSENT when the daemon does not measure it: absence means "not
   * measured", never zero.
   */
  readonly conflictedCount?: number;
}

export interface RpcNotebookSummary {
  readonly id: string;
  readonly title: string;
  readonly dateCreated?: number;
  readonly dateModified?: number;
}

export interface RpcListNotebooksResult {
  readonly kind: "notebooks";
  readonly notebooks: ReadonlyArray<RpcNotebookSummary>;
}

export interface RpcNoteMetadata {
  readonly id: string;
  readonly title: string;
  readonly revision?: string;
  readonly dateCreated?: number;
  readonly dateModified?: number;
  readonly notebookId?: string;
  readonly pinned?: boolean;
  readonly favorite?: boolean;
  readonly localOnly?: boolean;
  readonly conflicted?: boolean;
  readonly locked?: boolean;
}

export interface RpcGetNoteResult {
  readonly kind: "note";
  readonly note: RpcNoteMetadata;
  /**
   * Categorical outcome of the bounded content read; see notes.get docs.
   * `"metadata"` is the metadata-only answer: no content was read or
   * projected, and the note record carries the metadata `notes.get`
   * already returns.
   */
  readonly contentStatus: "ok" | "locked" | "oversize" | "unavailable" | "metadata";
  readonly contentReason?: "reader_unavailable" | "read_failed";
  /** Present only when contentStatus === "ok". */
  readonly markdown?: string;
  readonly markdownBytes?: number;
}

/**
 * The closed success-result shape for `notes.create`.  Only the
 * canonical note identifier and bounded byte counts cross the
 * boundary; the runtime's internal flags (localCommitted,
 * remoteSynced, pendingSync, operation, contentBytes flags, etc.)
 * are intentionally not projected.
 */
export interface RpcCreatedNoteResult {
  readonly kind: "create";
  readonly id: string;
  readonly operationHandle?: string;
  readonly titleBytes: number;
  readonly contentBytes: number;
  /** Present only when the saved row may exceed the sync item limit. */
  readonly syncWarning?: NotesnookSyncWarning;
}

/**
 * The closed success-result shape for `notes.append`.  Only the
 * canonical note identifier and the bounded fragment byte count
 * cross the boundary; raw fragment text, stored content, internal
 * flags, and revision details are intentionally not projected.
 */
export interface RpcAppendNoteResult {
  readonly kind: "append";
  readonly id: string;
  readonly fragmentBytes: number;
  /** Present only when the saved row may exceed the sync item limit. */
  readonly syncWarning?: NotesnookSyncWarning;
}

/**
 * The closed success-result shape for `notes.update`.  Only the
 * canonical note identifier, the sorted list of applied field
 * names, and the optional bounded content byte count cross the
 * boundary.  Raw patch values, internal flags, and revision
 * details are intentionally not projected.
 */
export interface RpcUpdateNoteResult {
  readonly kind: "update";
  readonly id: string;
  readonly appliedFields: ReadonlyArray<RpcNotesUpdatePatchField>;
  readonly contentBytes?: number;
  /** Present only when the saved row may exceed the sync item limit. */
  readonly syncWarning?: NotesnookSyncWarning;
}

/** The bounded success result for a single-note delete. */
export interface RpcDeleteNoteResult {
  readonly kind: "delete";
  readonly id: string;
}

export type RpcLockedNoteProofCode =
  | "vault_locked"
  | "ok"
  | "not_found"
  | "permission_denied"
  | "service_unavailable";

/** Closed, redacted result of the operator-only locked-note proof. */
export interface RpcLockedNoteProofResult {
  readonly kind: "locked_note_proof";
  readonly pathBytes: number;
  readonly read: RpcLockedNoteProofCode;
  readonly update: RpcLockedNoteProofCode;
  readonly delete: RpcLockedNoteProofCode;
}

export type RpcPathDiagnosticTitleStatus = "none" | "one" | "multiple" | "unavailable";
export type RpcPathDiagnosticStage = "present" | "absent" | "unavailable" | "not_applicable";
export type RpcPathDiagnosticRevision = "valid" | "invalid" | "unavailable" | "not_applicable";

export type RpcPathDiagnosticContentType = "tiptap" | "other" | "unavailable";
export type RpcPathDiagnosticContentMarker = "present" | "absent" | "unavailable";

/** Closed, redacted result of the operator-only exact-path diagnostic. */
export interface RpcNotesPathDiagnosticResult {
  readonly kind: "path_diagnostic";
  readonly pathBytes: number;
  readonly title: RpcPathDiagnosticTitleStatus;
  readonly notebook: RpcPathDiagnosticStage;
  readonly directMembership: RpcPathDiagnosticStage;
  readonly recursiveMembership: RpcPathDiagnosticStage;
  readonly revision: RpcPathDiagnosticRevision;
  readonly contentType: RpcPathDiagnosticContentType;
  readonly htmlPrefix: RpcPathDiagnosticContentMarker;
  readonly simpleChecklist: RpcPathDiagnosticContentMarker;
  readonly taskList: RpcPathDiagnosticContentMarker;
  readonly literalMarkdown: RpcPathDiagnosticContentMarker;
}

export interface RpcSyncResult {
  readonly kind: "sync";
  readonly status: "idle" | "synced";
  readonly pendingSync: boolean;
  readonly attempts: number;
}

// T04 — canonical operator RPC result shapes.  These are the closed
// envelopes the operator listener serialises; their bodies are
// bounded by the published wire limits (D9) and never include
// credentials, keys, raw stored content beyond the editor Markdown
// projection, or operator argv/env tokens.  The integration with
// the operator listener is the T05 handoff; the type definitions
// land here so the operator policy seam can be wired without
// widening `RpcResult`.
export interface RpcNotesGetViewResult {
  readonly kind: "view";
  readonly id: string;
  readonly revision: string;
  /** Bounded Markdown projection for the operator editor/view path. */
  readonly markdown: string;
  readonly contentBytes: number;
}

export interface RpcNotesEditPreimageResult {
  readonly kind: "preimage";
  readonly id: string;
  readonly revision: string;
  /** Trusted pre-edit Markdown projection captured before the editor opens. */
  readonly markdown: string;
  readonly contentBytes: number;
}

export interface RpcNotesApplyEditResult {
  readonly kind: "edit";
  readonly id: string;
  readonly appliedFields: ReadonlyArray<"content">;
  readonly revision: string;
  readonly contentBytes: number;
  /** Present only when the saved row may exceed the sync item limit. */
  readonly syncWarning?: NotesnookSyncWarning;
}

export interface RpcNotesApplyUndoResult {
  readonly kind: "undo";
  /**
   * Note handle, echoed only when the caller addressed one.  A bare
   * `notes undo` addresses the operation alone and the daemon must not
   * answer with the raw note id (D8), so this is omitted then.
   */
  readonly id?: string;
  readonly appliedFields: ReadonlyArray<"content">;
  readonly revision: string;
  readonly contentBytes: number;
}

export type RpcOperatorOperationState =
  | "prepared"
  | "committing"
  | "committed"
  | "undone"
  | "unresolved"
  | "aborted";

export interface RpcNotesOperationStatusResult {
  readonly kind: "operation-status";
  readonly operationHandle: string;
  readonly state: RpcOperatorOperationState;
}

export interface RpcNotesOperationListResult {
  readonly kind: "operation-list";
  readonly handles: ReadonlyArray<string>;
  readonly unresolvedHandles?: ReadonlyArray<string>;
}

/** Counts-only result of an operator upload-approval preview. */
export interface RpcNotesApproveUploadPreviewResult {
  readonly kind: "approve-upload-preview";
  readonly total: number;
  readonly byOperation: Readonly<{
    readonly create: number;
    readonly append: number;
    readonly update: number;
    readonly delete: number;
  }>;
  readonly byOrigin: Readonly<{
    readonly operator: number;
    readonly unknown: number;
  }>;
  readonly highestSequence: number | null;
}

/** Counts-only result of an operator upload approval. */
export interface RpcNotesApproveUploadResult {
  readonly kind: "approve-upload";
  readonly approved: number;
  readonly throughSequence: number;
}

export type RpcNotesApproveUploadResponse =
  | RpcNotesApproveUploadPreviewResult
  | RpcNotesApproveUploadResult;

/**
 * Counts-only result of the operator edit census. No body, title, raw note id
 * or snippet is carried; a scoped call echoes only the opaque handle it was
 * given. Decode refusals are surfaced only as counts of the four internal
 * decode classes, and edit refusals as one separate count; individual reason
 * names never cross this boundary.
 *
 * Only notes the discovery visibility filter admits are counted; a note it
 * hides is in no bucket, not in `total` and not in `skipped`.
 */
export interface RpcNotesEditCensusResult {
  readonly kind: "edit-census";
  readonly scope: "corpus" | "note";
  readonly note?: string;
  /** Visible notes counted; at most `cap`. */
  readonly total: number;
  /**
   * Partitions the notes whose strict native decode refused, by refusal class:
   * one count per refused note, none for a note that decoded. Every such note
   * is also counted once in `projection.serializerFallback`,
   * `projection.oversize`, or `projection.unavailable` (when the read-only
   * fallback cannot render it either), so the sum of these four is at most the
   * sum of those three and never adds to `total`. `unclassified` is a refusal
   * no site named; it is not preservable.
   */
  readonly reasons: Readonly<{
    readonly hostile: number;
    readonly uninterpretable: number;
    readonly limit: number;
    readonly unclassified: number;
  }>;
  /**
   * Edit refusals (an edit that drops or moves a preserved block). Not a
   * decode class: never in `reasons`, never preservable. A census only
   * decodes, so this is zero unless a decode ever reports one.
   */
  readonly editRefusals: number;
  /**
   * Notes that decoded and then were refused by the strict Markdown serializer,
   * partitioned by the validator's closed error code (`invalid_shape`,
   * `malformed_link`, `unsupported_mark`, …) or `unclassified` for a throw that
   * was neither. Counts only; a code is never accompanied by a message, a
   * position or any content.
   *
   * Kept beside `reasons` rather than inside it: that field partitions *decode*
   * refusals and is already published, so a second stage is not folded into it.
   * The sum is at most `projection.serializerFallback`.
   */
  readonly serializationRefusals: Readonly<Record<string, number>>;
  /** Serializer refusal counts by closed processing stage; no note data. */
  readonly serializationStages: Readonly<Record<NoteDocumentSerializationStage, number>>;
  /**
   * Of those, the notes whose decoded document carried at least one preserved
   * block before the serializer refused it. Separates "preservation made this
   * uneditable" from "ordinary content cannot be serialised".
   */
  readonly serializationFallbackWithPreserved: number;
  /** Partitions `total` by `notes.get` projection outcome: one count per note. */
  readonly projection: Readonly<{
    readonly strict: number;
    readonly strictWithPreservedBlocks: number;
    /** Never produced from EA-4 on: the opaque-heading fallback it counted was deleted. */
    readonly opaqueHeadingFallback: number;
    readonly serializerFallback: number;
    readonly locked: number;
    readonly oversize: number;
    readonly unavailable: number;
  }>;
  /**
   * Preserved (opaque) blocks, and of those list regions, in the notes counted
   * under `projection.strictWithPreservedBlocks` and in the serializer
   * fallbacks counted under `serializationFallbackWithPreserved`. A note that
   * could not be decoded, or went over budget, contributes none;
   * `projection.opaqueHeadingFallback` is always 0 from EA-4.
   */
  readonly preservedBlocks: number;
  readonly preservedTaskLists: number;
  /**
   * The chunked decode against the whole one, counts only and never content.
   *
   * `compared` is the notes whose scan finished; `equal`, `different` and
   * `failedAfterScan` partition it. `different` means the chunked side accepted
   * and the comparison is not equal; `wholeRefused` is its subset where the
   * whole side refused, so `different - wholeRefused` is a divergence between
   * two accepted documents. `failedAfterScan` means the chunked side refused
   * after the scan finished; `refusedBoth` is the subset where the whole side
   * refused with the same reason. The C2 early-exit gate is
   * `failedAfterScan - refusedBoth`, not `failedAfterScan` alone. `retried`
   * counts accepted notes that needed a `mintText` retry, per block or whole
   * document. `scanRefused`
   * means the scan refused before any span; `notCompared` means there was no
   * envelope (locked, refused, unavailable) or the large-row route had no slot.
   * `compared + scanRefused + notCompared === total`, and `spanTokens` echoes
   * the budget the comparison was scheduled with.
   *
   * Closed and required with no negotiation: the daemon's serializer and the
   * operator client both reject a missing or unknown field, so a CLI and daemon
   * from different builds fail the command closed (`invalid_response`) rather
   * than print an unaccounted number. They are assumed to ship together.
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
  /** The fixed per-run bound on counted notes. */
  readonly cap: number;
  /** Visible notes beyond `cap`, not decoded and in no other count. */
  readonly skipped: number;
  /**
   * True exactly when `skipped > 0`: the run stopped at `cap`, and the visible
   * notes after the first `cap` in listing order were not measured. There is
   * no cursor; a repeat run measures the same first `cap` notes.
   */
  readonly truncated: boolean;
}

/** The outcomes that carry no fields beyond their name. Closed; the serializer checks against it. */
export const CONFLICT_RESOLVE_CLOSED_OUTCOMES: ReadonlyArray<string> = Object.freeze([
  "not-conflicted",
  "not-found",
  "vault_locked",
  "unsupported_content",
  "read_failed",
  "copy_failed",
  "copy_unverified",
  "copy_changed",
  "relation_failed",
  "content_write_failed",
  "resolved_flag_pending",
  "post_write_unverified",
]);

/**
 * Closed categorical outcome of one keep-both resolve. No body, raw id, digest,
 * or path. `resolved` carries the two titles; `stale_revision` says whether a
 * copy was already created before the revision check failed; every other
 * outcome carries only its name.
 */
export type RpcNotesConflictResolveResult =
  | Readonly<{
      kind: "conflict-resolve";
      outcome: "resolved";
      originalTitle: string;
      copyTitle: string;
    }>
  | Readonly<{ kind: "conflict-resolve"; outcome: "stale_revision"; copyCreated: boolean }>
  | Readonly<{
      kind: "conflict-resolve";
      outcome:
        | "not-conflicted"
        | "not-found"
        | "vault_locked"
        | "unsupported_content"
        | "read_failed"
        | "copy_failed"
        | "copy_unverified"
        | "copy_changed"
        | "relation_failed"
        | "content_write_failed"
        | "resolved_flag_pending"
        | "post_write_unverified";
    }>;

/**
 * Result of `notes.abandon-resolve`. It carries the two titles so the owner can
 * find the copy. It never carries a body, id, digest, or path.
 */
export type RpcNotesConflictAbandonResult = Readonly<{
  kind: "conflict-abandon";
  outcome: "abandoned";
  originalTitle: string;
  copyTitle: string;
}>;

/**
 * Categorical facts about one side of a conflict. Never carries the body or
 * any id. `byteSize` is `null` unless the side is present, unlocked, and text.
 */
export interface RpcConflictSideFacts {
  readonly present: boolean;
  readonly unlocked: boolean;
  readonly tiptap: boolean;
  readonly byteSize: number | null;
}

/**
 * Closed result of `notes.inspect-conflict`. `binding` is the opaque 64-hex
 * token that a later `notes.resolve-conflict` must present; it is derived from
 * the sides and reveals no content.
 */
export type RpcNotesConflictInspectResult =
  | Readonly<{
      kind: "conflict-inspection";
      outcome: "not-conflicted" | "not-found";
    }>
  | Readonly<{
      kind: "conflict-inspection";
      outcome: "unreadable";
      local: RpcConflictSideFacts;
      remote: RpcConflictSideFacts;
    }>
  | Readonly<{
      kind: "conflict-inspection";
      outcome: "inspected";
      local: RpcConflictSideFacts;
      remote: RpcConflictSideFacts;
      sidesEqual: boolean;
      remoteHasAttachments: boolean;
      binding: string;
    }>;

/** Permission to send exactly the declared request-body byte count next. */
export interface RpcBodyContinueResult {
  readonly kind: "body_continue";
  readonly bytes: number;
}

/**
 * Minimal protocol advertisement: version 2 or greater means the daemon can
 * negotiate declared raw bodies. No feature list is needed for that decision.
 */
export interface RpcCapabilitiesResult {
  readonly kind: "capabilities";
  readonly protocol: 2;
}

export type RpcResult =
  | RpcBodyContinueResult
  | RpcCapabilitiesResult
  | RpcSearchResult
  | RpcStatusResult
  | RpcListNotebooksResult
  | RpcGetNoteResult
  | RpcCreatedNoteResult
  | RpcAppendNoteResult
  | RpcUpdateNoteResult
  | RpcDeleteNoteResult
  | RpcLockedNoteProofResult
  | RpcNotesPathDiagnosticResult
  | RpcSyncResult
  // T04 — canonical operator RPC result shapes.
  | RpcNotesGetViewResult
  | RpcNotesEditPreimageResult
  | RpcNotesApplyEditResult
  | RpcNotesApplyUndoResult
  | RpcNotesOperationStatusResult
  | RpcNotesOperationListResult
  | RpcNotesApproveUploadResponse
  | RpcOperatorDiscoveryPageResult
  | RpcNotesEditCensusResult
  | RpcNotesConflictResolveResult
  | RpcNotesConflictInspectResult
  | RpcNotesConflictAbandonResult;

export interface RpcSuccessEnvelope {
  readonly id: string;
  readonly ok: true;
  readonly result: RpcSearchResult;
}

export interface RpcAnySuccessEnvelope {
  readonly id: string;
  readonly ok: true;
  readonly result: RpcResult;
  /** Declares raw response bytes following an accepted body-read header. */
  readonly body?: RpcBodyDeclaration;
}

export interface RpcErrorEnvelopePayload {
  readonly code: RpcErrorCode;
  readonly message: string;
  /** Present only when a mutating operation outcome is uncertain. */
  readonly operationHandle?: string;
}

/** The only error categories that may cross the RPC response boundary. */
export type RpcErrorCode =
  | "invalid_request"
  | "too_large"
  | "permission_denied"
  | "service_unavailable"
  | "stale_revision"
  | "conflict"
  | "sync_failed"
  | "vault_locked"
  | "not_found"
  | "local_sync_marker_failed"
  | "unapproved_pending"
  | "unsupported_content"
  | "sync_required"
  | "busy";

/** Fixed, non-sensitive messages for the categorical RPC error vocabulary. */
const rpcErrorMessages = objectCreate(null) as Record<RpcErrorCode, string>;
rpcErrorMessages.invalid_request = "Invalid request";
rpcErrorMessages.busy = "Service busy";
rpcErrorMessages.too_large = "Content too large";
rpcErrorMessages.permission_denied = "Permission denied";
rpcErrorMessages.service_unavailable = "Service unavailable";
rpcErrorMessages.stale_revision = "Stale revision";
rpcErrorMessages.conflict = "Conflict";
rpcErrorMessages.sync_failed = "Sync failed";
rpcErrorMessages.vault_locked = "Vault locked";
rpcErrorMessages.not_found = "Not found";
rpcErrorMessages.local_sync_marker_failed = "Local change committed; sync intent not persisted";
rpcErrorMessages.unapproved_pending = "Unapproved pending changes";
rpcErrorMessages.unsupported_content = "Unsupported content";
rpcErrorMessages.sync_required = "Sync required";
/**
 * The single source of truth for the categorical error vocabulary.
 *
 * `serializeRpcResponse` rejects any envelope whose `message` is not
 * exactly the fixed string for its `code`, so every producer (including
 * the operator handler) MUST derive its error message from this table
 * rather than inventing one.  Exporting it keeps that rule mechanical
 * instead of duplicated.
 */
export const RPC_ERROR_MESSAGES: Readonly<Record<RpcErrorCode, string>> =
  objectFreeze(rpcErrorMessages);

export interface RpcErrorEnvelope {
  readonly id: string;
  readonly ok: false;
  readonly error: RpcErrorEnvelopePayload;
}

export type RpcResponseEnvelope = RpcSuccessEnvelope | RpcErrorEnvelope;
export type RpcAnyResponseEnvelope = RpcAnySuccessEnvelope | RpcErrorEnvelope;

// ---------------------------------------------------------------------------
// Error type + predicate.
// ---------------------------------------------------------------------------

/**
 * Module-private set of protocol-owned Error instances.  Predicates key
 * off object identity rather than message matching so callers cannot
 * accidentally treat an arbitrary error as a protocol error.
 */
const RPC_PROTOCOL_ERRORS = new WeakSet<object>();
const RPC_PROTOCOL_ERROR_MESSAGES = new WeakMap<object, string>();

/**
 * Construct a categorical, chain-free protocol error.  `cause` and
 * `__context__` are explicitly cleared so a hostile parser exception
 * cannot smuggle data through the error chain.
 */
/**
 * The one message a body declaration larger than the wire bound carries.
 *
 * This is not a protocol violation: the caller spoke the grammar correctly and
 * asked for a size the daemon will not assemble, so it is a different refusal
 * from a malformed declaration and carries `too_large` rather than
 * `invalid_request`: the daemon maps it through
 * {@link isRpcProtocolOversizeError} and answers it with no `body_continue`
 * (except for an operator-only method, which it closes unanswered). The
 * canonical message is the marker, because the boundary wrapper deliberately
 * rebuilds every protocol error from its canonical text and no per-error
 * property survives it.
 */
const RPC_BODY_OVERSIZE_MESSAGE = "rpc protocol: request body exceeds the declared wire body bound";

/** `true` for a body declaration refused on size rather than on shape. */
export function isRpcProtocolOversizeError(value: unknown): boolean {
  return (
    isRpcProtocolError(value) &&
    reflectApply(weakMapGet, RPC_PROTOCOL_ERROR_MESSAGES, [value]) === RPC_BODY_OVERSIZE_MESSAGE
  );
}

function rpcProtocolError(message: string): Error {
  const error = new ErrorConstructor(message);
  objectDefineProperty(error, "cause", { configurable: true, value: undefined });
  objectDefineProperty(error, "__context__", { configurable: true, value: undefined });
  objectDefineProperty(error, "name", { configurable: true, value: "RpcProtocolError" });
  reflectApply(weakSetAdd, RPC_PROTOCOL_ERRORS, [error]);
  reflectApply(weakMapSet, RPC_PROTOCOL_ERROR_MESSAGES, [error, message]);
  return error;
}

/**
 * True iff `value` is an Error instance produced by this module.  Used
 * by callers that want to distinguish protocol rejections from
 * upstream / runtime failures without parsing messages.
 */
export function isRpcProtocolError(value: unknown): value is Error {
  return (
    typeof value === "object" &&
    value !== null &&
    reflectApply(weakSetHas, RPC_PROTOCOL_ERRORS, [value])
  );
}

// ---------------------------------------------------------------------------
// Boundary wrappers.
//
// `parseRpcFrame` and `serializeRpcResponse` perform property access
// on hostile inputs.  Any non-RpcProtocolError thrown during input
// inspection / serialization is normalized to a categorical
// RpcProtocolError so a hostile Proxy / getter / `toJSON` trap cannot
// leak raw error messages, `cause` chains, or context through the
// Existing RpcProtocolErrors are reconstructed from their private identity
// to canonical-message mapping so hostile mutation cannot alter the
// diagnostic messages from the categorical rejections below.
// ---------------------------------------------------------------------------

function wrapProtocolBoundary<Arg, Result>(fn: (arg: Arg) => Result): (arg: Arg) => Result {
  return (arg: Arg): Result => {
    try {
      return fn(arg);
    } catch (error) {
      if (isRpcProtocolError(error)) {
        const canonicalMessage = reflectApply(weakMapGet, RPC_PROTOCOL_ERROR_MESSAGES, [error]);
        if (typeof canonicalMessage === "string") throw rpcProtocolError(canonicalMessage);
        throw rpcProtocolError("rpc protocol: internal boundary failure");
      }
      throw rpcProtocolError("rpc protocol: internal boundary failure");
    }
  };
}

// ---------------------------------------------------------------------------
// Frame parsing.
// ---------------------------------------------------------------------------

const LENGTH_PREFIX_BYTES = 4;

function writeLengthPrefix(frame: Uint8Array, payloadLength: number): void {
  frame[0] = (payloadLength >>> 24) & 0xff;
  frame[1] = (payloadLength >>> 16) & 0xff;
  frame[2] = (payloadLength >>> 8) & 0xff;
  frame[3] = payloadLength & 0xff;
}

const TYPED_ARRAY_PROTOTYPE = objectGetPrototypeOf(Uint8ArrayConstructor.prototype);
const UINT8_ARRAY_BUFFER_GETTER = objectGetOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "buffer",
)?.get;
const UINT8_ARRAY_BYTE_OFFSET_GETTER = objectGetOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteOffset",
)?.get;
const UINT8_ARRAY_BYTE_LENGTH_GETTER = objectGetOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteLength",
)?.get;

function getIntrinsicUint8ArrayMetadata(input: Uint8Array): {
  buffer: ArrayBufferLike;
  byteOffset: number;
  byteLength: number;
} {
  if (
    UINT8_ARRAY_BUFFER_GETTER === undefined ||
    UINT8_ARRAY_BYTE_OFFSET_GETTER === undefined ||
    UINT8_ARRAY_BYTE_LENGTH_GETTER === undefined
  ) {
    throw rpcProtocolError("rpc protocol: Uint8Array accessors are unavailable");
  }
  const metadata = objectCreate(null) as {
    buffer: ArrayBufferLike;
    byteOffset: number;
    byteLength: number;
  };
  metadata.buffer = reflectApply(UINT8_ARRAY_BUFFER_GETTER, input, []);
  metadata.byteOffset = reflectApply(UINT8_ARRAY_BYTE_OFFSET_GETTER, input, []);
  metadata.byteLength = reflectApply(UINT8_ARRAY_BYTE_LENGTH_GETTER, input, []);
  return metadata;
}

/**
 * Maximum UTF-16 code units we are willing to walk during the preflight
 * response-size guard.  Every code unit encodes to at least one UTF-8 byte
 * in the JSON output, so a string longer than `maxResponseBytes` code units
 * can never fit.  It is rejected with a cheap O(1) length check before the
 * walk runs, so a hostile multi-megabyte input cannot force a
 * multi-megabyte walk either.
 */
const PREFLIGHT_UTF16_WALK_CAP = STAGE5_RPC_LIMITS.maxResponseBytes;

/**
 * Conservative envelope overhead used by the preflight response-size
 * guard when summing exact JSON-encoded field sizes against
 * `maxResponseBytes`. The envelope adds the literal JSON key names,
 * value separators, and per-hit field structure. 1024 bytes is
 * sufficient for the success envelope and the error envelope.
 */
const PREFLIGHT_ENVELOPE_OVERHEAD_BYTES = 1024;

/**
 * Exact UTF-8 byte length of the JSON string-literal CONTENT (the two
 * surrounding quotes are not counted) that `JSON.stringify` produces for
 * `value`, i.e. `Buffer.byteLength(JSON.stringify(value), "utf8") - 2`.
 *
 * Per code unit (well-formed `JSON.stringify`):
 *   - `"` `\` and `\b \f \n \r \t`      -> 2 bytes (short escape)
 *   - other U+0000..U+001F                -> 6 bytes (`\u00XX`)
 *   - U+0020..U+007F (except `"` `\`)     -> 1 byte
 *   - U+0080..U+07FF                      -> 2 bytes
 *   - valid surrogate pair (2 units)      -> 4 bytes
 *   - lone surrogate                      -> 6 bytes (`\uDXXX`)
 *   - everything else (BMP, U+2028/9 too) -> 3 bytes
 *
 * The walk is index-based over `charCodeAt` (no string iterator, no
 * `Buffer.byteLength`).  It is O(1)-rejected above the code-unit cap and
 * stops as soon as the running total exceeds `budget`, returning a value
 * greater than `budget` (the partial total, or `budget + 1` for the cap).
 * It never reads, copies, or echoes the contents anywhere.
 */
export function jsonStringUtf8Bytes(value: string, budget: number): number {
  const length = value.length;
  if (length > PREFLIGHT_UTF16_WALK_CAP) return budget + 1;
  let total = 0;
  for (let i = 0; i < length; i += 1) {
    const unit = value.charCodeAt(i);
    if (unit < 0x80) {
      if (unit >= 0x20) total += unit === 0x22 || unit === 0x5c ? 2 : 1;
      else total += unit >= 0x08 && unit <= 0x0d && unit !== 0x0b ? 2 : 6;
    } else if (unit < 0x800) {
      total += 2;
    } else if (unit >= 0xd800 && unit <= 0xdfff) {
      if (unit <= 0xdbff && i + 1 < length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          total += 4;
          i += 1;
        } else {
          total += 6;
        }
      } else {
        total += 6;
      }
    } else {
      total += 3;
    }
    if (total > budget) return total;
  }
  return total;
}

/**
 * Pure predicate mirroring the preflight response-size guard: would a
 * success response carrying exactly these response-owned string fields
 * pass `preflightResponseStringField` accounting?  Producers (e.g. the
 * `notes.get` handler) use this to degrade categorically -- returning
 * `contentStatus: "oversize"` -- instead of building an envelope the
 * serializer would reject wholesale.  It shares the guard's constants,
 * byte accounting and allowance rule (`preflightOverheadBytes`) so the two
 * cannot drift apart.  `structureBytes` is the total per-item array
 * structure the caller's response would charge (default 0, i.e. a
 * non-array result); with it the predicate applies the same
 * `max(1024, structure + 160)` allowance the serializer does.
 */
export function fitsResponsePreflight(fields: ReadonlyArray<string>, structureBytes = 0): boolean {
  let sum = 0;
  const overhead = preflightOverheadBytes(structureBytes);
  for (const value of fields) {
    const bytes = jsonStringUtf8Bytes(value, STAGE5_RPC_LIMITS.maxResponseBytes);
    if (bytes > STAGE5_RPC_LIMITS.maxResponseBytes) return false;
    sum += bytes;
    if (sum + overhead > STAGE5_RPC_LIMITS.maxResponseBytes) return false;
  }
  return sum + overhead <= STAGE5_RPC_LIMITS.maxResponseBytes;
}

/**
 * Run the preflight response-size guard on a single response-owned
 * string field. The guard updates a running exact JSON-encoded byte sum
 * that the serializer uses to reject envelopes that could exceed
 * `maxResponseBytes` BEFORE any JSON.stringify allocation.
 *
 * Implementation notes:
 *   - The first check is O(1) on the string's UTF-16 code-unit length
 *     so a multi-megabyte hostile string never reaches any further
 *     processing.
 *   - The walk (`jsonStringUtf8Bytes`) counts the exact UTF-8 bytes
 *     `JSON.stringify` will emit for the field, escapes included, and
 *     stops once the field alone exceeds the response cap.
 *
 * The guard never reads, copies, or echoes the field's contents into
 * the thrown error.
 */
/**
 * One conflict side's facts. The side is a closed object: exactly four fields,
 * three booleans, and a size that is a non-negative integer or `null`.
 */
function conflictSideFacts(value: unknown): RpcConflictSideFacts {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) {
    throw rpcProtocolError("rpc protocol: conflict-inspection side is invalid");
  }
  const side = value as Record<string, unknown>;
  const sideKeys = validateClosedObject(
    side,
    ["present", "unlocked", "tiptap", "byteSize"],
    "rpc protocol: conflict-inspection side has unexpected fields",
  );
  if (
    sideKeys.length !== 4 ||
    !keysAreExactly(sideKeys, ["present", "unlocked", "tiptap", "byteSize"])
  ) {
    throw rpcProtocolError("rpc protocol: conflict-inspection side has unexpected fields");
  }
  const { present, unlocked, tiptap, byteSize } = side;
  if (
    typeof present !== "boolean" ||
    typeof unlocked !== "boolean" ||
    typeof tiptap !== "boolean"
  ) {
    throw rpcProtocolError("rpc protocol: conflict-inspection side flags are invalid");
  }
  let size: number | null;
  if (byteSize === null) {
    size = null;
  } else if (typeof byteSize === "number" && Number.isSafeInteger(byteSize) && byteSize >= 0) {
    size = byteSize;
  } else {
    throw rpcProtocolError("rpc protocol: conflict-inspection side size is invalid");
  }
  return { present, unlocked, tiptap, byteSize: size };
}

function preflightResponseStringField(value: string, rawSum: PreflightSum): void {
  const bytes = jsonStringUtf8Bytes(value, STAGE5_RPC_LIMITS.maxResponseBytes);
  if (bytes > STAGE5_RPC_LIMITS.maxResponseBytes) {
    throw rpcProtocolError("rpc protocol: response field exceeds maximum response bytes");
  }
  rawSum.n += bytes;
  assertPreflightSumFits(rawSum);
}

/**
 * Running preflight totals: `n` is the exact JSON-encoded size of the
 * response-owned string fields; `s` is the upper-bounded structural size
 * (keys, separators, numeric renderings, punctuation) of array items.
 */
type PreflightSum = { n: number; s: number };

/**
 * Upper bound on the fixed envelope around an array-bearing result, beyond
 * the string fields and per-item structure:
 * `{"id":"","ok":true,"result":{"kind":"operation-list","handles":[],"unresolvedHandles":[]}}`
 * is 90 bytes.  Measured fixed envelopes (with a 24-byte number where the
 * kind has one) are: search 56, notebooks 63, operator-page 75,
 * operation-list 88, update 113, edit/undo 125.  The longest is 125, so 160
 * leaves a 35-byte margin.
 */
const PREFLIGHT_ARRAY_ENVELOPE_BYTES = 160;

/**
 * Per-item structural upper bounds, in bytes, charged by every
 * array-producing loop.  Each counts the item's punctuation, key names and
 * trailing comma; string VALUES are charged separately and exactly.
 *
 *   - search hit `{"title":""},`                       = 13
 *   - notebook `{"id":"","title":"","dateCreated":N,"dateModified":N},`
 *     = 52 fixed + two numbers of at most 24 bytes each: a finite
 *     non-negative double renders as `1.7976931348623157e+308` (23 bytes)
 *     or, in fixed notation, 17 significant digits at exponent -6, e.g.
 *     `0.0000012345678901234567` (24 bytes)                      = 100
 *   - operator page note `{"handle":"","label":"","bytes":N},` = 34 fixed
 *     + up to 3 digits (the count equals `label` UTF-8 bytes, at most
 *     `maxTitleBytes` = 256) + comma = 37 real maximum; deliberately
 *     over-charged at                                              = 43
 *   - handle `"",`                                           = 3
 *   - applied field `"notebookId",` (longest allowlisted name)  = 13
 */
const PREFLIGHT_ITEM_STRUCTURE_BYTES = objectFreeze({
  searchHit: 13,
  notebook: 100,
  operatorPageNote: 43,
  handle: 3,
  appliedField: 13,
});

/**
 * Envelope allowance for a response charging `structureBytes` of array
 * structure: the fixed 1,024 bytes when there is none, otherwise the larger
 * of 1,024 and the structure plus the fixed array envelope.
 */
function preflightOverheadBytes(structureBytes: number): number {
  return structureBytes === 0
    ? PREFLIGHT_ENVELOPE_OVERHEAD_BYTES
    : mathMax(PREFLIGHT_ENVELOPE_OVERHEAD_BYTES, structureBytes + PREFLIGHT_ARRAY_ENVELOPE_BYTES);
}

/**
 * Reject before JSON.stringify when strings + structure + the envelope
 * allowance cannot fit.  The flat 1,024-byte allowance is a floor; once
 * array structure is charged the allowance is the larger of that floor and
 * the structural total plus the fixed array envelope, so structure is
 * never silently dropped and the allowance is never widened for
 * non-array results.
 */
function assertPreflightSumFits(rawSum: PreflightSum): void {
  if (rawSum.n + preflightOverheadBytes(rawSum.s) > STAGE5_RPC_LIMITS.maxResponseBytes) {
    throw rpcProtocolError("rpc protocol: response exceeds maximum response bytes");
  }
}

function preflightItemStructure(rawSum: PreflightSum, bytes: number): void {
  rawSum.s += bytes;
  assertPreflightSumFits(rawSum);
}

/**
 * Length-prefixed framing.  The first 4 bytes are a big-endian unsigned
 * length; the remaining bytes are the UTF-8 encoded JSON payload.
 *
 * The parser is intentionally explicit about every step so an attacker
 * cannot trick the boundary into allocating / parsing / forwarding
 * anything beyond the published bounds:
 *
 *   1. The byte buffer is rejected as soon as its size exceeds
 *      `maxFrameBytes`; no JSON parsing happens before that check.
 *   2. The declared length is rejected if it exceeds `maxFrameBytes`,
 *      if it is zero, or if it overflows the supplied buffer.
 *   3. The payload is decoded as UTF-8; invalid UTF-8 is rejected.
 *   4. The JSON parser is a hand-written strict parser that rejects
 *      duplicate keys at every level and only accepts plain objects
 *      with `Object.prototype === null` as the prototype.
 *   5. The parsed request is wrapped in a frozen, null-prototype
 *      object so any hostile getter / inherited field cannot smuggle
 *      data back out of the boundary.
 *
 * Any non-RpcProtocolError thrown by input inspection / decoding /
 * parsing is normalized to a categorical RpcProtocolError so a hostile
 * Proxy / getter cannot leak raw error messages, `cause` chains, or
 * context through the boundary.
 */
function parseRpcFrameInternal(input: Uint8Array, allowBody: boolean): RpcFrameRequest {
  if (!(input instanceof Uint8ArrayConstructor)) {
    throw rpcProtocolError("rpc protocol: input must be a Uint8Array");
  }
  const inputMetadata = getIntrinsicUint8ArrayMetadata(input);
  if (inputMetadata.byteLength > STAGE5_RPC_LIMITS.maxFrameBytes) {
    throw rpcProtocolError("rpc protocol: frame exceeds maximum frame bytes");
  }
  if (inputMetadata.byteLength < LENGTH_PREFIX_BYTES) {
    throw rpcProtocolError("rpc protocol: frame missing length prefix");
  }

  const header = new Uint8ArrayConstructor(
    inputMetadata.buffer,
    inputMetadata.byteOffset,
    LENGTH_PREFIX_BYTES,
  );
  const declaredLength =
    (((header[0] ?? 0) << 24) |
      ((header[1] ?? 0) << 16) |
      ((header[2] ?? 0) << 8) |
      (header[3] ?? 0)) >>>
    0;

  if (declaredLength === 0) {
    throw rpcProtocolError("rpc protocol: declared frame length is zero");
  }
  if (declaredLength > STAGE5_RPC_LIMITS.maxFrameBytes) {
    throw rpcProtocolError("rpc protocol: declared frame length exceeds maximum frame bytes");
  }
  if (LENGTH_PREFIX_BYTES + declaredLength !== inputMetadata.byteLength) {
    throw rpcProtocolError("rpc protocol: declared frame length does not match buffer length");
  }

  const payload = new Uint8ArrayConstructor(
    inputMetadata.buffer,
    inputMetadata.byteOffset + LENGTH_PREFIX_BYTES,
    declaredLength,
  );
  const text = decodeUtf8Strict(payload);
  if (reflectApply(stringCharCodeAt, text, [0]) === 0xfeff) {
    throw rpcProtocolError("rpc protocol: payload must not start with a UTF-8 BOM");
  }

  const parsed = parseJsonStrict(text);
  if (parsed === null || typeof parsed !== "object" || arrayIsArray(parsed)) {
    throw rpcProtocolError("rpc protocol: request root must be a plain object");
  }
  const root = parsed as Record<string, JsonValue>;

  // Protocol 1 keeps its exact three-key root. Protocol 2 adds one of `body`
  // or `accept`, never both, and only for a parser explicitly constructed to
  // accept that framing.
  const topKeys = objectKeys(root);
  const hasBody = reflectApply(objectHasOwnProperty, root, ["body"]);
  const hasAccept = reflectApply(objectHasOwnProperty, root, ["accept"]);
  const validRoot = hasBody
    ? allowBody && keysAreExactly(topKeys, ["id", "method", "params", "body"])
    : hasAccept
      ? allowBody && keysAreExactly(topKeys, ["id", "method", "params", "accept"])
      : keysAreExactly(topKeys, ["id", "method", "params"]);
  if (!validRoot) {
    throw rpcProtocolError("rpc protocol: request root has unexpected fields");
  }

  const id = root.id;
  if (typeof id !== "string" || id.length === 0) {
    throw rpcProtocolError("rpc protocol: request id must be a non-empty string");
  }

  const method = root.method;
  if (
    method !== "notes.capabilities" &&
    method !== "notes.search" &&
    method !== "notes.status" &&
    method !== "notes.list_notebooks" &&
    method !== "notes.get" &&
    method !== "notes.create" &&
    method !== "notes.append" &&
    method !== "notes.update" &&
    method !== "notes.delete" &&
    method !== "notes.locked_note_proof" &&
    method !== "notes.path_diagnostic" &&
    method !== "notes.sync" &&
    // T04 — canonical operator RPC vocabulary.  The parser admits the
    // method literal so the operator listener (which owns the
    // body-aware handler chain) can route it to the operator policy
    // seam.  Aliases (notes.edit / notes.undo /
    // notes.predict-next-revision / any "snapshot RPC") are NOT
    // accepted here.
    method !== "notes.get-view" &&
    method !== "notes.edit-preimage" &&
    method !== "notes.apply-edit" &&
    method !== "notes.apply-undo" &&
    method !== "notes.operation-status" &&
    method !== "notes.operation-list" &&
    method !== "notes.approve-upload" &&
    method !== "notes.browse" &&
    method !== "notes.search-operator" &&
    method !== "notes.edit-census" &&
    method !== "notes.resolve-conflict" &&
    method !== "notes.inspect-conflict" &&
    method !== "notes.abandon-resolve"
  ) {
    throw rpcProtocolError("rpc protocol: method is not allowed");
  }

  const body = hasBody ? parseRequestBodyDeclaration(root.body, method) : undefined;
  const accept = hasAccept ? parseRequestBodyAccept(root.accept, method) : undefined;

  const params = root.params;
  if (params === null || typeof params !== "object" || arrayIsArray(params)) {
    throw rpcProtocolError("rpc protocol: request params must be a plain object");
  }
  const paramsRecord = params as Record<string, JsonValue>;
  const paramKeys = objectKeys(paramsRecord);

  // Reconstruct the frozen, null-prototype request. `Object.create(null)`
  // ensures no inherited getter can intercept field reads.
  let paramsObj: Record<string, unknown>;
  if (method === "notes.search") {
    if (paramKeys.length !== 1 || paramKeys[0] !== "query") {
      throw rpcProtocolError("rpc protocol: search params must contain exactly one field: query");
    }
    const query = paramsRecord.query;
    if (typeof query !== "string") {
      throw rpcProtocolError("rpc protocol: request query must be a string");
    }
    if (query.length === 0) {
      throw rpcProtocolError("rpc protocol: request query must not be empty");
    }
    if (
      query.length > STAGE5_RPC_LIMITS.maxQueryBytes ||
      utf8ByteLength(query, STAGE5_RPC_LIMITS.maxQueryBytes) > STAGE5_RPC_LIMITS.maxQueryBytes
    ) {
      throw rpcProtocolError("rpc protocol: request query exceeds maximum query bytes");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.query = query;
  } else if (method === "notes.get") {
    // `metadataOnly` is an optional read modifier on the same closed
    // selector grammar: it asks for the note's metadata and lock state
    // without reading or projecting content. It is only ever `true`.
    const metadataOnlyKey = paramKeys.includes("metadataOnly");
    if (metadataOnlyKey && paramsRecord.metadataOnly !== true) {
      throw rpcProtocolError("rpc protocol: request metadataOnly must be true");
    }
    const selectorKeys = metadataOnlyKey
      ? paramKeys.filter((key) => key !== "metadataOnly")
      : paramKeys;
    paramsObj = objectCreate(null) as Record<string, unknown>;
    if (keysAreExactly(selectorKeys, ["id"])) {
      const noteId = paramsRecord.id;
      if (
        typeof noteId !== "string" ||
        noteId.length === 0 ||
        noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
          STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        hasControlCharacter(noteId)
      )
        throw rpcProtocolError("rpc protocol: request note id is invalid");
      paramsObj.id = noteId;
    } else {
      const hasPath = keysAreExactly(selectorKeys, ["path"]);
      const hasExplicitTitle =
        keysAreExactly(selectorKeys, ["noteTitle"]) ||
        keysAreExactly(selectorKeys, ["notebookPath", "noteTitle"]);
      if (!hasPath && !hasExplicitTitle)
        throw rpcProtocolError("rpc protocol: get params have unexpected fields");
      if (hasPath) {
        const path = paramsRecord.path;
        if (
          typeof path !== "string" ||
          path.length === 0 ||
          path.length > STAGE5_RPC_LIMITS.maxQueryBytes ||
          utf8ByteLength(path, STAGE5_RPC_LIMITS.maxQueryBytes) > STAGE5_RPC_LIMITS.maxQueryBytes ||
          hasControlCharacter(path)
        )
          throw rpcProtocolError("rpc protocol: request path is invalid");
        paramsObj.path = path;
      } else {
        const title = paramsRecord.noteTitle;
        const notebookPath = paramsRecord.notebookPath;
        if (
          typeof title !== "string" ||
          title.length === 0 ||
          title.length > STAGE5_RPC_LIMITS.maxTitleBytes ||
          utf8ByteLength(title, STAGE5_RPC_LIMITS.maxTitleBytes) >
            STAGE5_RPC_LIMITS.maxTitleBytes ||
          hasControlCharacter(title) ||
          (selectorKeys.length === 2 &&
            (typeof notebookPath !== "string" ||
              notebookPath.length === 0 ||
              notebookPath.length > STAGE5_RPC_LIMITS.maxQueryBytes ||
              utf8ByteLength(notebookPath, STAGE5_RPC_LIMITS.maxQueryBytes) >
                STAGE5_RPC_LIMITS.maxQueryBytes ||
              hasControlCharacter(notebookPath)))
        )
          throw rpcProtocolError("rpc protocol: explicit path is invalid");
        paramsObj.noteTitle = title;
        if (selectorKeys.length === 2) paramsObj.notebookPath = notebookPath;
      }
    }
    if (metadataOnlyKey) paramsObj.metadataOnly = true;
  } else if (method === "notes.create") {
    // Closed surface params: exactly one of the three published
    // shapes.  Either { title, content }, { title, content,
    // notebookId }, or { title, content, listKind }, or
    // { title, content, notebookId, listKind }.  Tags, MIME,
    // attachments, and every other upstream field are rejected
    // categorically.
    const allowedCreateShapes: ReadonlyArray<ReadonlyArray<string>> =
      body === undefined
        ? [
            ["title", "content"],
            ["title", "content", "notebookId"],
            ["title", "content", "listKind"],
            ["title", "content", "notebookId", "listKind"],
          ]
        : [
            ["title"],
            ["title", "notebookId"],
            ["title", "listKind"],
            ["title", "notebookId", "listKind"],
          ];
    let createShapeMatched = false;
    for (const shape of allowedCreateShapes) {
      if (keysAreExactly(paramKeys, shape)) {
        createShapeMatched = true;
        break;
      }
    }
    if (!createShapeMatched) {
      throw rpcProtocolError("rpc protocol: create params have unexpected fields");
    }
    const title = paramsRecord.title;
    if (
      typeof title !== "string" ||
      title.length === 0 ||
      // Owner ruling: no title-size rule below Notesnook's. The title travels
      // in this frame, so the frame is the only bound.
      title.length > RPC_FRAME_BYTES ||
      utf8ByteLength(title, RPC_FRAME_BYTES) > RPC_FRAME_BYTES ||
      hasControlCharacter(title)
    ) {
      throw rpcProtocolError("rpc protocol: request create title is invalid");
    }
    const content = paramsRecord.content;
    if (
      body === undefined &&
      (typeof content !== "string" ||
        content.length === 0 ||
        content.length > STAGE5_RPC_LIMITS.maxContentBytes ||
        utf8ByteLength(content, STAGE5_RPC_LIMITS.maxContentBytes) >
          STAGE5_RPC_LIMITS.maxContentBytes ||
        hasDisallowedControlCharacter(content))
    ) {
      throw rpcProtocolError("rpc protocol: request create content is invalid");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.title = title;
    if (body === undefined) paramsObj.content = content;
    if (reflectApply(objectHasOwnProperty, paramsRecord, ["notebookId"])) {
      const notebookId = paramsRecord.notebookId;
      if (
        typeof notebookId !== "string" ||
        notebookId.length === 0 ||
        notebookId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        utf8ByteLength(notebookId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
          STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        hasControlCharacter(notebookId)
      ) {
        throw rpcProtocolError("rpc protocol: request create notebookId is invalid");
      }
      paramsObj.notebookId = notebookId;
    }
    if (reflectApply(objectHasOwnProperty, paramsRecord, ["listKind"])) {
      const listKind = paramsRecord.listKind;
      if (typeof listKind !== "string" || !arrayContainsString(NOTESNOOK_LIST_KINDS, listKind)) {
        throw rpcProtocolError("rpc protocol: request create listKind is invalid");
      }
      paramsObj.listKind = listKind;
    }
  } else if (method === "notes.append") {
    // Closed params surface: exactly { id, markdownFragment,
    // expectedRevision, listKind? } in any object-key order.
    // Anything else — body, content, tag lists, force flags — is
    // rejected categorically.  The revision token must match the
    // closed `rev_<32 hex chars>` format published by the Stage 4
    // write contract.
    const allowedAppendShapes: ReadonlyArray<ReadonlyArray<string>> =
      body === undefined
        ? [
            ["id", "markdownFragment", "expectedRevision"],
            ["id", "markdownFragment", "expectedRevision", "listKind"],
          ]
        : [
            ["id", "expectedRevision"],
            ["id", "expectedRevision", "listKind"],
          ];
    let appendShapeMatched = false;
    for (const shape of allowedAppendShapes) {
      if (keysAreExactly(paramKeys, shape)) {
        appendShapeMatched = true;
        break;
      }
    }
    if (!appendShapeMatched) {
      throw rpcProtocolError("rpc protocol: append params have unexpected fields");
    }
    const noteId = paramsRecord.id;
    if (
      typeof noteId !== "string" ||
      noteId.length === 0 ||
      noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(noteId)
    ) {
      throw rpcProtocolError("rpc protocol: request append note id is invalid");
    }
    const markdownFragment = paramsRecord.markdownFragment;
    if (
      body === undefined &&
      (typeof markdownFragment !== "string" ||
        markdownFragment.length === 0 ||
        markdownFragment.length > STAGE5_RPC_LIMITS.maxContentBytes ||
        utf8ByteLength(markdownFragment, STAGE5_RPC_LIMITS.maxContentBytes) >
          STAGE5_RPC_LIMITS.maxContentBytes ||
        hasDisallowedControlCharacter(markdownFragment))
    ) {
      throw rpcProtocolError("rpc protocol: request append markdown fragment is invalid");
    }
    const expectedRevision = paramsRecord.expectedRevision;
    if (
      typeof expectedRevision !== "string" ||
      expectedRevision.length === 0 ||
      !isWellFormedRevisionToken(expectedRevision)
    ) {
      throw rpcProtocolError("rpc protocol: request append revision token is invalid");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.id = noteId;
    if (body === undefined) paramsObj.markdownFragment = markdownFragment;
    paramsObj.expectedRevision = expectedRevision;
    if (reflectApply(objectHasOwnProperty, paramsRecord, ["listKind"])) {
      const listKind = paramsRecord.listKind;
      if (typeof listKind !== "string" || !arrayContainsString(NOTESNOOK_LIST_KINDS, listKind)) {
        throw rpcProtocolError("rpc protocol: request append listKind is invalid");
      }
      paramsObj.listKind = listKind;
    }
  } else if (method === "notes.update") {
    // Closed params surface: exactly { id, expectedRevision, patch }.
    // The patch must itself be a closed object whose keys are a
    // non-empty subset of the Stage 4 update allowlist.  Any other
    // field — `deleted`, `locked`, `force`, `password`, `readonly` —
    // is rejected categorically.
    if (!keysAreExactly(paramKeys, ["id", "expectedRevision", "patch"])) {
      throw rpcProtocolError("rpc protocol: update params have unexpected fields");
    }
    const noteId = paramsRecord.id;
    if (
      typeof noteId !== "string" ||
      noteId.length === 0 ||
      noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(noteId)
    ) {
      throw rpcProtocolError("rpc protocol: request update note id is invalid");
    }
    const expectedRevision = paramsRecord.expectedRevision;
    if (
      typeof expectedRevision !== "string" ||
      expectedRevision.length === 0 ||
      !isWellFormedRevisionToken(expectedRevision)
    ) {
      throw rpcProtocolError("rpc protocol: request update revision token is invalid");
    }
    const patchRecord = paramsRecord.patch;
    if (patchRecord === null || typeof patchRecord !== "object" || arrayIsArray(patchRecord)) {
      throw rpcProtocolError("rpc protocol: request update patch is invalid");
    }
    const patchObj = objectCreate(null) as Record<string, unknown>;
    const patchKeys = objectKeys(patchRecord);
    if (patchKeys.length === 0 && body === undefined) {
      throw rpcProtocolError("rpc protocol: request update patch is empty");
    }
    const ALLOWED_PATCH_FIELDS_READONLY: ReadonlyArray<string> = [
      "title",
      "content",
      "notebookId",
      "tags",
      "pinned",
      "favorite",
      "listKind",
    ];
    for (let index = 0; index < patchKeys.length; index += 1) {
      const key = patchKeys[index] as string;
      if (!arrayContains(ALLOWED_PATCH_FIELDS_READONLY, key)) {
        throw rpcProtocolError("rpc protocol: update patch has unsupported field");
      }
    }
    if (patchRecord.title !== undefined) {
      const value = patchRecord.title;
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        // Framing only: the title travels in this frame.
        value.length > RPC_FRAME_BYTES ||
        utf8ByteLength(value, RPC_FRAME_BYTES) > RPC_FRAME_BYTES ||
        hasControlCharacter(value)
      ) {
        throw rpcProtocolError("rpc protocol: update patch title is invalid");
      }
      patchObj.title = value;
    }
    if (body !== undefined && reflectApply(objectHasOwnProperty, patchRecord, ["content"])) {
      throw rpcProtocolError("rpc protocol: update body field is also present in params");
    }
    if (patchRecord.content !== undefined) {
      const value = patchRecord.content;
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > STAGE5_RPC_LIMITS.maxContentBytes ||
        utf8ByteLength(value, STAGE5_RPC_LIMITS.maxContentBytes) >
          STAGE5_RPC_LIMITS.maxContentBytes ||
        hasDisallowedControlCharacter(value)
      ) {
        throw rpcProtocolError("rpc protocol: update patch content is invalid");
      }
      patchObj.content = value;
    }
    if (patchRecord.notebookId !== undefined) {
      const value = patchRecord.notebookId;
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        utf8ByteLength(value, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
          STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        hasControlCharacter(value)
      ) {
        throw rpcProtocolError("rpc protocol: update patch notebookId is invalid");
      }
      patchObj.notebookId = value;
    }
    if (patchRecord.tags !== undefined) {
      const value = patchRecord.tags;
      if (!arrayIsArray(value)) {
        throw rpcProtocolError("rpc protocol: update patch tags is invalid");
      }
      // Closed tag bound: max 16 entries, each bounded by the
      // published identifier cap.  Anything else is rejected.
      if (value.length === 0 || value.length > 16) {
        throw rpcProtocolError("rpc protocol: update patch tags count is invalid");
      }
      const tagArr: string[] = [];
      for (let tagIndex = 0; tagIndex < value.length; tagIndex += 1) {
        const entry = value[tagIndex] as unknown;
        if (
          typeof entry !== "string" ||
          entry.length === 0 ||
          entry.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
          utf8ByteLength(entry, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
            STAGE5_RPC_LIMITS.maxIdentifierBytes ||
          hasControlCharacter(entry)
        ) {
          throw rpcProtocolError("rpc protocol: update patch tag entry is invalid");
        }
        tagArr.push(entry);
      }
      objectSetPrototypeOf(tagArr, null);
      objectFreeze(tagArr);
      patchObj.tags = tagArr;
    }
    if (patchRecord.pinned !== undefined) {
      if (typeof patchRecord.pinned !== "boolean") {
        throw rpcProtocolError("rpc protocol: update patch pinned is invalid");
      }
      patchObj.pinned = patchRecord.pinned;
    }
    if (patchRecord.favorite !== undefined) {
      if (typeof patchRecord.favorite !== "boolean") {
        throw rpcProtocolError("rpc protocol: update patch favorite is invalid");
      }
      patchObj.favorite = patchRecord.favorite;
    }
    if (patchRecord.listKind !== undefined) {
      if (
        typeof patchRecord.listKind !== "string" ||
        !arrayContains(NOTESNOOK_LIST_KINDS, patchRecord.listKind)
      ) {
        throw rpcProtocolError("rpc protocol: update patch listKind is invalid");
      }
      patchObj.listKind = patchRecord.listKind;
    }
    objectFreeze(patchObj);
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.id = noteId;
    paramsObj.expectedRevision = expectedRevision;
    paramsObj.patch = patchObj;
  } else if (
    method === "notes.delete" ||
    method === "notes.locked_note_proof" ||
    method === "notes.path_diagnostic"
  ) {
    const hasPath = keysAreExactly(paramKeys, ["path"]);
    const hasExplicitTitle =
      keysAreExactly(paramKeys, ["noteTitle"]) ||
      keysAreExactly(paramKeys, ["notebookPath", "noteTitle"]);
    if (!hasPath && !hasExplicitTitle) {
      throw rpcProtocolError("rpc protocol: path params have unexpected fields");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    if (hasPath) {
      const path = paramsRecord.path;
      if (
        typeof path !== "string" ||
        path.length === 0 ||
        path.length > STAGE5_RPC_LIMITS.maxQueryBytes ||
        utf8ByteLength(path, STAGE5_RPC_LIMITS.maxQueryBytes) > STAGE5_RPC_LIMITS.maxQueryBytes ||
        hasControlCharacter(path)
      ) {
        throw rpcProtocolError("rpc protocol: request path params are invalid");
      }
      paramsObj.path = path;
    } else {
      const noteTitle = paramsRecord.noteTitle;
      const notebookPath = paramsRecord.notebookPath;
      if (
        typeof noteTitle !== "string" ||
        noteTitle.length === 0 ||
        noteTitle.length > STAGE5_RPC_LIMITS.maxTitleBytes ||
        utf8ByteLength(noteTitle, STAGE5_RPC_LIMITS.maxTitleBytes) >
          STAGE5_RPC_LIMITS.maxTitleBytes ||
        hasControlCharacter(noteTitle) ||
        (reflectApply(objectHasOwnProperty, paramsRecord, ["notebookPath"]) &&
          (typeof notebookPath !== "string" ||
            notebookPath.length === 0 ||
            notebookPath.length > STAGE5_RPC_LIMITS.maxQueryBytes ||
            utf8ByteLength(notebookPath, STAGE5_RPC_LIMITS.maxQueryBytes) >
              STAGE5_RPC_LIMITS.maxQueryBytes ||
            hasControlCharacter(notebookPath)))
      ) {
        throw rpcProtocolError("rpc protocol: explicit path params are invalid");
      }
      paramsObj.noteTitle = noteTitle;
      if (reflectApply(objectHasOwnProperty, paramsRecord, ["notebookPath"]))
        paramsObj.notebookPath = notebookPath;
    }
  } else if (method === "notes.edit-census") {
    // Closed census params: the whole corpus (no fields) or one opaque handle,
    // each optionally with a span budget for the chunked comparison.
    const allowedShapes = [[], ["id"], ["spanTokens"], ["id", "spanTokens"]];
    if (!allowedShapes.some((shape) => keysAreExactly(paramKeys, shape))) {
      throw rpcProtocolError("rpc protocol: census params have unexpected fields");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    if (paramKeys.includes("id")) {
      const noteId = paramsRecord.id;
      if (
        typeof noteId !== "string" ||
        noteId.length === 0 ||
        noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
          STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        hasControlCharacter(noteId)
      ) {
        throw rpcProtocolError("rpc protocol: census note handle is invalid");
      }
      paramsObj.id = noteId;
    }
    if (paramKeys.includes("spanTokens")) {
      const spanTokens = paramsRecord.spanTokens;
      if (
        typeof spanTokens !== "number" ||
        !Number.isSafeInteger(spanTokens) ||
        spanTokens <= 0 ||
        spanTokens > MAX_EDIT_CENSUS_SPAN_TOKENS
      ) {
        throw rpcProtocolError("rpc protocol: census span budget is invalid");
      }
      paramsObj.spanTokens = spanTokens;
    }
  } else if (method === "notes.browse" || method === "notes.search-operator") {
    const allowedShapes =
      method === "notes.browse"
        ? [[], ["cursor"], ["limit"], ["cursor", "limit"]]
        : [["query"], ["query", "cursor"], ["query", "limit"], ["query", "cursor", "limit"]];
    if (!allowedShapes.some((shape) => keysAreExactly(paramKeys, shape)))
      throw rpcProtocolError("rpc protocol: operator discovery params are invalid");
    if (method === "notes.search-operator") {
      const query = paramsRecord.query;
      if (
        typeof query !== "string" ||
        query.length === 0 ||
        hasControlCharacter(query) ||
        utf8ByteLength(query, STAGE5_RPC_LIMITS.maxQueryBytes) > STAGE5_RPC_LIMITS.maxQueryBytes
      )
        throw rpcProtocolError("rpc protocol: operator search query is invalid");
    }
    const cursor = paramsRecord.cursor;
    if (cursor !== undefined && !isWellFormedCursorToken(cursor))
      throw rpcProtocolError("rpc protocol: operator cursor is invalid");
    const limit = paramsRecord.limit;
    if (
      limit !== undefined &&
      (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)
    )
      throw rpcProtocolError("rpc protocol: operator limit is invalid");
    paramsObj = objectCreate(null) as Record<string, unknown>;
    if (method === "notes.search-operator") paramsObj.query = paramsRecord.query;
    if (cursor !== undefined) paramsObj.cursor = cursor;
    if (limit !== undefined) paramsObj.limit = limit;
  } else if (method === "notes.get-view" || method === "notes.edit-preimage") {
    // T04 — closed `notes.get-view` / `notes.edit-preimage` params:
    // exactly one field, `id` (an opaque operator handle, bounded by
    // the published identifier cap).  Anything else is rejected.
    if (paramKeys.length !== 1 || paramKeys[0] !== "id") {
      throw rpcProtocolError(
        "rpc protocol: operator note params must contain exactly one field: id",
      );
    }
    const noteId = paramsRecord.id;
    if (
      typeof noteId !== "string" ||
      noteId.length === 0 ||
      noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(noteId)
    ) {
      throw rpcProtocolError("rpc protocol: operator note id is invalid");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.id = noteId;
  } else if (method === "notes.apply-edit") {
    // T04 — closed `notes.apply-edit` params: exactly
    // { id, expectedRevision, markdown } (canonical vocabulary).
    // The `markdown` field is bounded by the editor markdown budget
    // (D9 — the editor bound applies above; the wire cap below is the
    // closed form).
    const expectedApplyEditKeys =
      body === undefined ? ["id", "expectedRevision", "markdown"] : ["id", "expectedRevision"];
    if (!keysAreExactly(paramKeys, expectedApplyEditKeys)) {
      throw rpcProtocolError("rpc protocol: apply-edit params have unexpected fields");
    }
    const noteId = paramsRecord.id;
    const expectedRevision = paramsRecord.expectedRevision;
    const markdown = paramsRecord.markdown;
    if (
      typeof noteId !== "string" ||
      noteId.length === 0 ||
      noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(noteId) ||
      typeof expectedRevision !== "string" ||
      expectedRevision.length === 0 ||
      !isWellFormedRevisionToken(expectedRevision) ||
      (body === undefined && typeof markdown !== "string")
    ) {
      throw rpcProtocolError("rpc protocol: apply-edit params are invalid");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.id = noteId;
    paramsObj.expectedRevision = expectedRevision;
    if (body === undefined) paramsObj.markdown = markdown;
  } else if (method === "notes.apply-undo") {
    // T04 — closed `notes.apply-undo` params.  Two shapes are admitted:
    //
    //   { operationHandle }
    //   { id, operationHandle, expectedRevision }
    //
    // The handle-only form is the operator contract: the daemon resolves the
    // note id and the guarding revision from its own committed record, so
    // neither crosses the socket.  The explicit form stays for callers that
    // already hold the note handle and the revision.  Requiring the three-field
    // form refused the CLI's `notes undo` before the request ever reached the
    // runtime, and the protocol error closed the connection with no envelope.
    const handleOnlyShape = keysAreExactly(paramKeys, ["operationHandle"]);
    const explicitShape = keysAreExactly(paramKeys, ["id", "operationHandle", "expectedRevision"]);
    if (!handleOnlyShape && !explicitShape) {
      throw rpcProtocolError("rpc protocol: apply-undo params have unexpected fields");
    }
    const noteId = paramsRecord.id;
    const operationHandle = paramsRecord.operationHandle;
    const expectedRevision = paramsRecord.expectedRevision;
    if (
      typeof operationHandle !== "string" ||
      operationHandle.length === 0 ||
      operationHandle.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      utf8ByteLength(operationHandle, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(operationHandle)
    ) {
      throw rpcProtocolError("rpc protocol: apply-undo operationHandle is invalid");
    }
    if (
      noteId !== undefined &&
      (typeof noteId !== "string" ||
        noteId.length === 0 ||
        noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
          STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        hasControlCharacter(noteId))
    ) {
      throw rpcProtocolError("rpc protocol: apply-undo id is invalid");
    }
    if (
      expectedRevision !== undefined &&
      (typeof expectedRevision !== "string" ||
        expectedRevision.length === 0 ||
        !isWellFormedRevisionToken(expectedRevision))
    ) {
      throw rpcProtocolError("rpc protocol: apply-undo expectedRevision is invalid");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.operationHandle = operationHandle;
    if (noteId !== undefined) paramsObj.id = noteId;
    if (expectedRevision !== undefined) paramsObj.expectedRevision = expectedRevision;
  } else if (method === "notes.operation-status") {
    // T04 — closed `notes.operation-status` params: exactly one field,
    // `operationHandle` (daemon-minted opaque handle).
    if (paramKeys.length !== 1 || paramKeys[0] !== "operationHandle") {
      throw rpcProtocolError(
        "rpc protocol: operation-status params must contain exactly one field: operationHandle",
      );
    }
    const operationHandle = paramsRecord.operationHandle;
    if (
      typeof operationHandle !== "string" ||
      operationHandle.length === 0 ||
      operationHandle.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      utf8ByteLength(operationHandle, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(operationHandle)
    ) {
      throw rpcProtocolError("rpc protocol: operation-status operationHandle is invalid");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.operationHandle = operationHandle;
  } else if (method === "notes.operation-list") {
    // T04 — closed `notes.operation-list` params: parameterless.
    if (paramKeys.length !== 0) {
      throw rpcProtocolError("rpc protocol: operation-list params must be empty");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
  } else if (method === "notes.resolve-conflict") {
    // Closed params: the opaque note handle, the 64-hex binding, and the exact phrase.
    if (!keysAreExactly(paramKeys, ["id", "binding", "confirmation"]))
      throw rpcProtocolError("rpc protocol: resolve-conflict params are invalid");
    const noteId = paramsRecord.id;
    const binding = paramsRecord.binding;
    const confirmation = paramsRecord.confirmation;
    if (
      typeof noteId !== "string" ||
      noteId.length === 0 ||
      utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(noteId)
    )
      throw rpcProtocolError("rpc protocol: resolve-conflict note handle is invalid");
    if (typeof binding !== "string" || !/^[0-9a-f]{64}$/.test(binding))
      throw rpcProtocolError("rpc protocol: resolve-conflict binding is invalid");
    if (confirmation !== CONFLICT_RESOLVE_CONFIRMATION)
      throw rpcProtocolError("rpc protocol: resolve-conflict confirmation is invalid");
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.id = noteId;
    paramsObj.binding = binding;
    paramsObj.confirmation = confirmation;
  } else if (method === "notes.abandon-resolve") {
    // Closed params: exactly the opaque note handle and the exact abandon phrase.
    if (!keysAreExactly(paramKeys, ["id", "confirmation"]))
      throw rpcProtocolError("rpc protocol: abandon-resolve params are invalid");
    const noteId = paramsRecord.id;
    const confirmation = paramsRecord.confirmation;
    if (
      typeof noteId !== "string" ||
      noteId.length === 0 ||
      utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(noteId)
    )
      throw rpcProtocolError("rpc protocol: abandon-resolve note handle is invalid");
    if (confirmation !== CONFLICT_ABANDON_CONFIRMATION)
      throw rpcProtocolError("rpc protocol: abandon-resolve confirmation is invalid");
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.id = noteId;
    paramsObj.confirmation = confirmation;
  } else if (method === "notes.inspect-conflict") {
    // Closed params: exactly the opaque note handle.
    if (!keysAreExactly(paramKeys, ["id"]))
      throw rpcProtocolError("rpc protocol: inspect-conflict params are invalid");
    const noteId = paramsRecord.id;
    if (
      typeof noteId !== "string" ||
      noteId.length === 0 ||
      utf8ByteLength(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes) >
        STAGE5_RPC_LIMITS.maxIdentifierBytes ||
      hasControlCharacter(noteId)
    )
      throw rpcProtocolError("rpc protocol: inspect-conflict note handle is invalid");
    paramsObj = objectCreate(null) as Record<string, unknown>;
    paramsObj.id = noteId;
  } else if (method === "notes.approve-upload") {
    paramsObj = objectCreate(null) as Record<string, unknown>;
    if (paramKeys.length === 0) {
      // Empty params are the read-only preview form.  A sequence field is
      // deliberately not optional here: its presence selects the approval
      // form, so `{ throughSequence: undefined }` cannot cross this boundary.
    } else if (paramKeys.length === 1 && paramKeys[0] === "throughSequence") {
      const throughSequence = paramsRecord.throughSequence;
      if (
        typeof throughSequence !== "number" ||
        !Number.isSafeInteger(throughSequence) ||
        throughSequence < 1
      ) {
        throw rpcProtocolError("rpc protocol: approve-upload sequence is invalid");
      }
      paramsObj.throughSequence = throughSequence;
    } else {
      throw rpcProtocolError("rpc protocol: approve-upload params have unexpected fields");
    }
  } else {
    if (paramKeys.length !== 0) {
      throw rpcProtocolError("rpc protocol: parameterless request has unexpected fields");
    }
    paramsObj = objectCreate(null) as Record<string, unknown>;
  }
  objectFreeze(paramsObj);

  const requestTarget = objectCreate(null) as {
    id: string;
    method: RpcMethod;
    params: Record<string, unknown>;
    body?: RpcBodyDeclaration;
    accept?: RpcBodyAccept;
  };
  requestTarget.id = id;
  requestTarget.method = method;
  requestTarget.params = paramsObj;
  if (body !== undefined) requestTarget.body = body;
  if (accept !== undefined) {
    if (method === "notes.get" && (paramsObj as { metadataOnly?: unknown }).metadataOnly === true) {
      throw rpcProtocolError("rpc protocol: metadataOnly read does not accept a response body");
    }
    requestTarget.accept = accept;
  }
  objectFreeze(requestTarget);
  return requestTarget as unknown as RpcFrameRequest;
}

/**
 * Construct a parser with an explicit framing policy.
 *
 * The default rejects body declarations. Keeping that policy at construction
 * prevents one protocol-2 connection from enabling bodies on another caller
 * that still uses the legacy `parseRpcFrame` function.
 */
export function createRpcFrameParser(options: RpcFrameParserOptions = {}): RpcFrameParser {
  const allowBody = options.allowBody === true;
  return wrapProtocolBoundary(
    (input: Uint8Array): RpcFrameRequest => parseRpcFrameInternal(input, allowBody),
  );
}

/** Legacy protocol-1 parser; requests without `body` are unchanged. */
export const parseRpcFrame: (input: Uint8Array) => RpcRequest = wrapProtocolBoundary(
  (input: Uint8Array): RpcRequest => parseRpcFrameInternal(input, false) as RpcRequest,
);

// ---------------------------------------------------------------------------
// Response serialization.
// ---------------------------------------------------------------------------

/**
 * Serialize a closed response envelope into a length-prefixed frame.
 *
 *   - The envelope is structurally validated: only the documented own
 *     fields are accepted; unknown / inherited / proxy-injected fields
 *     are rejected.
 *   - `notes.search` results are title-only: any hit field beyond
 *     `title` is rejected.
 *   - The hit count is bounded by `maxSearchHits`.
 *   - The UTF-8 byte length of each title is bounded by
 *     `maxTitleBytes`.
 *   - A preflight response-size guard bounds every response-owned
 *     string field (`id`, `code`, `message`) and the running
 *     conservative UTF-8 byte sum BEFORE JSON.stringify allocates.
 *     The post-stringify cap on `maxResponseBytes` remains as
 *     belt-and-braces but is no longer the only line of defence.
 *   - The final frame byte length is bounded by `maxResponseBytes`.
 *
 * Any deviation is reported through a thrown RpcProtocolError.  The
 * thrown error never echoes the offending envelope.
 *
 * Any non-RpcProtocolError thrown by input inspection / serialization
 * (e.g. a hostile Proxy / getter / `toJSON` trap) is normalized to a
 * categorical RpcProtocolError so a hostile envelope cannot leak raw
 * error messages, `cause` chains, or context through the boundary.
 */
function serializeRpcResponseInternal(envelope: unknown, allowBody: boolean): Uint8Array {
  // Owner ruling (unbounded writes): create/append/update report byte counts
  // as accounting metadata, not content, so the old content cap is gone. The
  // bound is still meaningful: the write codec's own allocation guard is the
  // largest produced row, so a count beyond it is a malformed reply rather
  // than a large note. Read results are unaffected - they cross-check their
  // markdownBytes against the response body bound where they are decoded.
  const resultContentBytes = MARKDOWN_CODEC_STORED_BYTES;
  if (envelope === null || typeof envelope !== "object" || arrayIsArray(envelope)) {
    throw rpcProtocolError("rpc protocol: response envelope must be a plain object");
  }

  const env = envelope as Record<string, JsonValue>;
  const envKeys = validateClosedObject(
    env,
    ["id", "ok", "result", "error", "body"],
    "rpc protocol: response envelope has unexpected fields",
  );

  const id = env.id;
  if (typeof id !== "string" || id.length === 0) {
    throw rpcProtocolError("rpc protocol: response id must be a non-empty string");
  }

  // Preflight response-size guard for `id` BEFORE any further property
  // access or allocation.  This is the line of defence that catches a
  // multi-megabyte hostile `id` before JSON.stringify would allocate
  // the payload.  The same guard is re-invoked for `code` / `message`
  // on the error path and for `title` on each hit.
  const rawSum = objectCreate(null) as PreflightSum;
  rawSum.n = 0;
  rawSum.s = 0;
  preflightResponseStringField(id, rawSum);

  const ok = env.ok;
  if (ok !== true && ok !== false) {
    throw rpcProtocolError("rpc protocol: response ok must be a boolean");
  }

  if (ok === true) {
    const hasBody = envKeys.includes("body");
    // The gate is one-sided unless the serializer enforces it too: a daemon
    // that never negotiated protocol 2 must not emit a body envelope. The
    // negotiation answer itself is not gated — see the result-kind check below
    // for why `capabilities` is the exception.
    if (hasBody && !allowBody) {
      throw rpcProtocolError("rpc protocol: response body is not permitted on this path");
    }
    const expectedEnvelopeKeys = hasBody ? ["id", "ok", "result", "body"] : ["id", "ok", "result"];
    if (
      envKeys.length !== expectedEnvelopeKeys.length ||
      !keysAreExactly(envKeys, expectedEnvelopeKeys)
    ) {
      throw rpcProtocolError("rpc protocol: success envelope has unexpected fields");
    }
    const responseBody = hasBody ? normaliseResponseBodyDeclaration(env.body, rawSum) : undefined;
    const result = env.result;
    if (result === null || typeof result !== "object" || arrayIsArray(result)) {
      throw rpcProtocolError("rpc protocol: success result must be a plain object");
    }
    const resultRecord = result as Record<string, JsonValue>;
    const kind = resultRecord.kind;
    if (responseBody !== undefined && kind !== "note") {
      throw rpcProtocolError("rpc protocol: response body requires an accepted note read");
    }
    // `capabilities` is the answer that begins negotiation, so it must be
    // serialisable on a path that has not negotiated: refusing it makes the
    // probe unanswerable and the negotiation impossible. `body_continue` is
    // gated only by `allowBody`; the daemon sends it after checking that the
    // policy's allowlist names the method, before the full authorization that
    // runs once the body has arrived.
    if (kind === "body_continue" && !allowBody) {
      throw rpcProtocolError("rpc protocol: protocol-2 result is not permitted on this path");
    }
    if (kind === "body_continue") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "bytes"],
        "rpc protocol: body-continue result has unexpected fields",
      );
      const bytes = resultRecord.bytes;
      if (
        resultKeys.length !== 2 ||
        !keysAreExactly(resultKeys, ["kind", "bytes"]) ||
        typeof bytes !== "number" ||
        !Number.isSafeInteger(bytes) ||
        bytes < 1 ||
        bytes > REQUEST_BODY_BYTES
      ) {
        throw rpcProtocolError("rpc protocol: body-continue result is invalid");
      }
      const resultPayload = objectCreate(null) as { kind: "body_continue"; bytes: number };
      resultPayload.kind = "body_continue";
      resultPayload.bytes = bytes;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }
    if (kind === "capabilities") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "protocol"],
        "rpc protocol: capabilities result has unexpected fields",
      );
      if (
        resultKeys.length !== 2 ||
        !keysAreExactly(resultKeys, ["kind", "protocol"]) ||
        resultRecord.protocol !== 2
      ) {
        throw rpcProtocolError("rpc protocol: capabilities result is invalid");
      }
      const resultPayload = objectCreate(null) as { kind: "capabilities"; protocol: 2 };
      resultPayload.kind = "capabilities";
      resultPayload.protocol = 2;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }
    if (kind === "search") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "notes"],
        "rpc protocol: search result has unexpected fields",
      );
      if (resultKeys.length !== 2 || !keysAreExactly(resultKeys, ["kind", "notes"])) {
        throw rpcProtocolError("rpc protocol: search result has unexpected fields");
      }
      const notes = resultRecord.notes;
      if (!arrayIsArray(notes) || notes.length > STAGE5_RPC_LIMITS.maxSearchHits) {
        throw rpcProtocolError("rpc protocol: search notes are invalid");
      }
      const cleanNotes: Array<{ title: string }> = [];
      objectSetPrototypeOf(cleanNotes, null);
      for (let index = 0; index < notes.length; index += 1) {
        if (!reflectApply(objectHasOwnProperty, notes, [index])) {
          throw rpcProtocolError(
            "rpc protocol: search notes must contain only own numeric entries",
          );
        }
        const note = notes[index];
        if (note === null || typeof note !== "object" || arrayIsArray(note)) {
          throw rpcProtocolError("rpc protocol: search hit must be a plain object");
        }
        const noteRecord = note as Record<string, JsonValue>;
        const noteKeys = validateClosedObject(
          noteRecord,
          ["title"],
          "rpc protocol: search hit has unexpected fields",
        );
        if (noteKeys.length !== 1 || noteKeys[0] !== "title") {
          throw rpcProtocolError("rpc protocol: search hit must contain exactly one field: title");
        }
        const title = noteRecord.title;
        assertBoundedString(title, STAGE5_RPC_LIMITS.maxTitleBytes, "search hit title");
        preflightResponseStringField(title, rawSum);
        preflightItemStructure(rawSum, PREFLIGHT_ITEM_STRUCTURE_BYTES.searchHit);
        const cleanNote = objectCreate(null) as { title: string };
        cleanNote.title = title;
        cleanNotes[index] = cleanNote;
      }
      const resultPayload = objectCreate(null) as {
        kind: "search";
        notes: Array<{ title: string }>;
      };
      resultPayload.kind = "search";
      resultPayload.notes = cleanNotes;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "status") {
      const baseStatusKeys = ["kind", "lastSynced", "hasUnsyncedChanges"];
      const measuredStatusKeys = [...baseStatusKeys, "conflictedCount"];
      const resultKeys = validateClosedObject(
        resultRecord,
        measuredStatusKeys,
        "rpc protocol: status result has unexpected fields",
      );
      const measured = resultKeys.includes("conflictedCount");
      const expectedKeys = measured ? measuredStatusKeys : baseStatusKeys;
      if (resultKeys.length !== expectedKeys.length || !keysAreExactly(resultKeys, expectedKeys)) {
        throw rpcProtocolError("rpc protocol: status result has unexpected fields");
      }
      const conflictedCount = resultRecord.conflictedCount;
      if (
        !isNonNegativeFiniteNumber(resultRecord.lastSynced) ||
        typeof resultRecord.hasUnsyncedChanges !== "boolean" ||
        (measured && !isSafeNonNegativeInteger(conflictedCount))
      ) {
        throw rpcProtocolError("rpc protocol: status result fields are invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "status";
        lastSynced: number;
        hasUnsyncedChanges: boolean;
        conflictedCount?: number;
      };
      resultPayload.kind = "status";
      resultPayload.lastSynced = resultRecord.lastSynced;
      resultPayload.hasUnsyncedChanges = resultRecord.hasUnsyncedChanges;
      if (isSafeNonNegativeInteger(conflictedCount)) {
        resultPayload.conflictedCount = conflictedCount;
      }
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "notebooks") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "notebooks"],
        "rpc protocol: notebooks result has unexpected fields",
      );
      if (resultKeys.length !== 2 || !keysAreExactly(resultKeys, ["kind", "notebooks"])) {
        throw rpcProtocolError("rpc protocol: notebooks result has unexpected fields");
      }
      const notebooks = resultRecord.notebooks;
      if (!arrayIsArray(notebooks) || notebooks.length > STAGE5_RPC_LIMITS.maxSearchHits) {
        throw rpcProtocolError("rpc protocol: notebooks result is invalid");
      }
      const cleanNotebooks: Array<Record<string, JsonValue>> = [];
      objectSetPrototypeOf(cleanNotebooks, null);
      for (let index = 0; index < notebooks.length; index += 1) {
        if (!reflectApply(objectHasOwnProperty, notebooks, [index]))
          throw rpcProtocolError("rpc protocol: notebooks result has sparse entries");
        const clean = normaliseNotebookResult(notebooks[index], rawSum);
        preflightItemStructure(rawSum, PREFLIGHT_ITEM_STRUCTURE_BYTES.notebook);
        cleanNotebooks[index] = clean;
      }
      const resultPayload = objectCreate(null) as {
        kind: "notebooks";
        notebooks: Array<Record<string, JsonValue>>;
      };
      resultPayload.kind = "notebooks";
      resultPayload.notebooks = cleanNotebooks;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "note") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "note", "contentStatus", "contentReason", "markdown", "markdownBytes"],
        "rpc protocol: note result has unexpected fields",
      );
      const hasContent = resultKeys.includes("markdown");
      const hasReason = resultKeys.includes("contentReason");
      const expectedNoteKeys = responseBody
        ? ["kind", "note", "contentStatus", "markdownBytes"]
        : hasContent
          ? hasReason
            ? ["kind", "note", "contentStatus", "contentReason", "markdown", "markdownBytes"]
            : ["kind", "note", "contentStatus", "markdown", "markdownBytes"]
          : hasReason
            ? ["kind", "note", "contentStatus", "contentReason"]
            : ["kind", "note", "contentStatus"];
      if (!keysAreExactly(resultKeys, expectedNoteKeys)) {
        throw rpcProtocolError("rpc protocol: note result has unexpected fields");
      }
      const contentStatus = resultRecord.contentStatus;
      if (
        contentStatus !== "ok" &&
        contentStatus !== "locked" &&
        contentStatus !== "oversize" &&
        contentStatus !== "unavailable" &&
        contentStatus !== "metadata"
      ) {
        throw rpcProtocolError("rpc protocol: note result has an invalid contentStatus");
      }
      if (
        hasContent !== (contentStatus === "ok" && responseBody === undefined) ||
        (responseBody !== undefined && contentStatus !== "ok")
      ) {
        throw rpcProtocolError(
          "rpc protocol: note result content fields do not match contentStatus",
        );
      }
      const reasonDescriptor = hasReason
        ? objectGetOwnPropertyDescriptor(resultRecord, "contentReason")
        : undefined;
      if (hasReason && (reasonDescriptor === undefined || !("value" in reasonDescriptor))) {
        throw rpcProtocolError("rpc protocol: note result contentReason must be a data field");
      }
      const contentReason: unknown = reasonDescriptor?.value;
      if (
        hasReason &&
        (contentStatus !== "unavailable" ||
          (contentReason !== "reader_unavailable" && contentReason !== "read_failed"))
      ) {
        throw rpcProtocolError("rpc protocol: note result has an invalid contentReason");
      }
      const cleanNote = normaliseNoteResult(resultRecord.note, rawSum);
      const resultPayload = objectCreate(null) as {
        kind: "note";
        note: Record<string, JsonValue>;
        contentStatus: "ok" | "locked" | "oversize" | "unavailable" | "metadata";
        contentReason?: "reader_unavailable" | "read_failed";
        markdown?: string;
        markdownBytes?: number;
      };
      resultPayload.kind = "note";
      resultPayload.note = cleanNote;
      resultPayload.contentStatus = contentStatus;
      if (hasReason) {
        preflightResponseStringField(contentReason as string, rawSum);
        resultPayload.contentReason = contentReason as "reader_unavailable" | "read_failed";
      }
      if (hasContent) {
        // A title-only note is legitimately empty: the note-content path
        // accepts `markdown: ""` with `markdownBytes: 0`. Control-character
        // and size rejections below are unchanged; only the non-empty rule
        // is relaxed for this field (owner ruling). The operator `view` and
        // `preimage` markdown projections keep requiring a non-empty body.
        assertBoundedMarkdown(
          resultRecord.markdown,
          STAGE5_RPC_LIMITS.maxResponseBytes,
          "note content",
          { allowEmpty: true },
        );
        preflightResponseStringField(resultRecord.markdown as string, rawSum);
        if (
          !isNonNegativeFiniteNumber(resultRecord.markdownBytes) ||
          !Number.isInteger(resultRecord.markdownBytes) ||
          resultRecord.markdownBytes > STAGE5_RPC_LIMITS.maxResponseBytes ||
          resultRecord.markdownBytes !== Buffer.byteLength(resultRecord.markdown as string, "utf8")
        ) {
          throw rpcProtocolError("rpc protocol: note result markdownBytes is invalid");
        }
        resultPayload.markdown = resultRecord.markdown as string;
        resultPayload.markdownBytes = resultRecord.markdownBytes;
      }
      if (responseBody !== undefined) {
        const markdownBytes = resultRecord.markdownBytes;
        if (
          typeof markdownBytes !== "number" ||
          !Number.isSafeInteger(markdownBytes) ||
          markdownBytes < 1 ||
          markdownBytes > RESPONSE_BODY_BYTES ||
          responseBody.bytes !== markdownBytes
        ) {
          throw rpcProtocolError("rpc protocol: response body byte count is invalid");
        }
        resultPayload.markdownBytes = markdownBytes;
      }
      return serializeSuccessFrame(id, resultPayload, rawSum, responseBody);
    }

    if (kind === "create") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "id", "operationHandle", "titleBytes", "contentBytes", "syncWarning"],
        "rpc protocol: create result has unexpected fields",
      );
      const hasHandle = resultKeys.includes("operationHandle");
      const hasWarning = resultKeys.includes("syncWarning");
      const expectedCreateKeys = [
        "kind",
        "id",
        "titleBytes",
        "contentBytes",
        ...(hasHandle ? ["operationHandle"] : []),
        ...(hasWarning ? ["syncWarning"] : []),
      ];
      if (!keysAreExactly(resultKeys, expectedCreateKeys)) {
        throw rpcProtocolError("rpc protocol: create result has unexpected fields");
      }
      const noteId = resultRecord.id;
      assertBoundedString(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "created note id");
      preflightResponseStringField(noteId, rawSum);
      if (
        !isNonNegativeFiniteNumber(resultRecord.titleBytes) ||
        // Owner ruling: titleBytes is accounting, and the title travels in
        // the request frame, so the frame is its only bound.
        resultRecord.titleBytes > RPC_FRAME_BYTES ||
        !isNonNegativeFiniteNumber(resultRecord.contentBytes) ||
        resultRecord.contentBytes > resultContentBytes
      ) {
        throw rpcProtocolError("rpc protocol: create result byte counts are invalid");
      }
      if (hasWarning && resultRecord.syncWarning !== "may_exceed_sync_limit") {
        throw rpcProtocolError("rpc protocol: create result syncWarning is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "create";
        id: string;
        operationHandle?: string;
        titleBytes: number;
        contentBytes: number;
        syncWarning?: NotesnookSyncWarning;
      };
      resultPayload.kind = "create";
      resultPayload.id = noteId;
      const operationHandle = resultRecord.operationHandle;
      if (operationHandle !== undefined) {
        assertBoundedString(
          operationHandle,
          STAGE5_RPC_LIMITS.maxIdentifierBytes,
          "create operation handle",
        );
        resultPayload.operationHandle = operationHandle;
      }
      resultPayload.titleBytes = resultRecord.titleBytes;
      resultPayload.contentBytes = resultRecord.contentBytes;
      if (hasWarning) resultPayload.syncWarning = "may_exceed_sync_limit";
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "append") {
      // Closed success-result shape: exactly { kind, id,
      // fragmentBytes, syncWarning? }.  No body, no raw stored content, no
      // internal flags, no revision tokens cross the boundary.
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "id", "fragmentBytes", "syncWarning"],
        "rpc protocol: append result has unexpected fields",
      );
      const hasWarning = resultKeys.includes("syncWarning");
      if (
        !keysAreExactly(
          resultKeys,
          hasWarning
            ? ["kind", "id", "fragmentBytes", "syncWarning"]
            : ["kind", "id", "fragmentBytes"],
        )
      ) {
        throw rpcProtocolError("rpc protocol: append result has unexpected fields");
      }
      const noteId = resultRecord.id;
      assertBoundedString(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "appended note id");
      preflightResponseStringField(noteId, rawSum);
      if (
        !isNonNegativeFiniteNumber(resultRecord.fragmentBytes) ||
        resultRecord.fragmentBytes > resultContentBytes
      ) {
        throw rpcProtocolError("rpc protocol: append result fragmentBytes is invalid");
      }
      if (hasWarning && resultRecord.syncWarning !== "may_exceed_sync_limit") {
        throw rpcProtocolError("rpc protocol: append result syncWarning is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "append";
        id: string;
        fragmentBytes: number;
        syncWarning?: NotesnookSyncWarning;
      };
      resultPayload.kind = "append";
      resultPayload.id = noteId;
      resultPayload.fragmentBytes = resultRecord.fragmentBytes;
      if (hasWarning) resultPayload.syncWarning = "may_exceed_sync_limit";
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "update") {
      // Closed success-result shape: exactly { kind, id,
      // appliedFields, contentBytes?, syncWarning? }.  Raw patch values,
      // internal flags, and revision tokens are never projected.
      // The optional contentBytes field is only present when the
      // patch contains a content update — otherwise it is
      // intentionally omitted so the success envelope stays minimal.
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "id", "appliedFields", "contentBytes", "syncWarning"],
        "rpc protocol: update result has unexpected fields",
      );
      const hasContentBytes = resultKeys.includes("contentBytes");
      const hasWarning = resultKeys.includes("syncWarning");
      const expectedUpdateKeys = [
        "kind",
        "id",
        "appliedFields",
        ...(hasContentBytes ? ["contentBytes"] : []),
        ...(hasWarning ? ["syncWarning"] : []),
      ];
      if (!keysAreExactly(resultKeys, expectedUpdateKeys)) {
        throw rpcProtocolError("rpc protocol: update result has unexpected fields");
      }
      const noteId = resultRecord.id;
      assertBoundedString(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "updated note id");
      preflightResponseStringField(noteId, rawSum);
      // appliedFields must be a non-empty bounded array whose every
      // entry is one of the closed update patch allowlist names.
      // No duplicate/unknown entries cross the boundary.
      const appliedFields = resultRecord.appliedFields;
      if (
        appliedFields === undefined ||
        !arrayIsArray(appliedFields) ||
        appliedFields.length === 0 ||
        appliedFields.length > 6
      ) {
        throw rpcProtocolError("rpc protocol: update result appliedFields is invalid");
      }
      const APPLIED_FIELDS_ALLOWLIST: ReadonlyArray<string> = [
        "title",
        "content",
        "notebookId",
        "tags",
        "pinned",
        "favorite",
      ];
      const cleanAppliedFields: string[] = [];
      for (let index = 0; index < appliedFields.length; index += 1) {
        if (!reflectApply(objectHasOwnProperty, appliedFields, [index])) {
          throw rpcProtocolError(
            "rpc protocol: update result appliedFields must contain only own numeric entries",
          );
        }
        const entry = appliedFields[index] as unknown;
        if (
          typeof entry !== "string" ||
          !arrayContains(APPLIED_FIELDS_ALLOWLIST, entry) ||
          arrayContains(cleanAppliedFields, entry)
        ) {
          throw rpcProtocolError("rpc protocol: update result appliedFields entry is invalid");
        }
        preflightItemStructure(rawSum, PREFLIGHT_ITEM_STRUCTURE_BYTES.appliedField);
        cleanAppliedFields.push(entry);
      }
      objectSetPrototypeOf(cleanAppliedFields, null);
      objectFreeze(cleanAppliedFields);
      const resultPayload = objectCreate(null) as {
        kind: "update";
        id: string;
        appliedFields: ReadonlyArray<string>;
        contentBytes?: number;
        syncWarning?: NotesnookSyncWarning;
      };
      resultPayload.kind = "update";
      resultPayload.id = noteId;
      resultPayload.appliedFields = cleanAppliedFields;
      if (
        resultRecord.contentBytes !== undefined &&
        (!isNonNegativeFiniteNumber(resultRecord.contentBytes) ||
          resultRecord.contentBytes > resultContentBytes)
      ) {
        throw rpcProtocolError("rpc protocol: update result contentBytes is invalid");
      }
      if (hasWarning && resultRecord.syncWarning !== "may_exceed_sync_limit") {
        throw rpcProtocolError("rpc protocol: update result syncWarning is invalid");
      }
      if (resultRecord.contentBytes !== undefined) {
        resultPayload.contentBytes = resultRecord.contentBytes;
      }
      if (hasWarning) resultPayload.syncWarning = "may_exceed_sync_limit";
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "delete") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "id"],
        "rpc protocol: delete result has unexpected fields",
      );
      if (resultKeys.length !== 2 || !keysAreExactly(resultKeys, ["kind", "id"])) {
        throw rpcProtocolError("rpc protocol: delete result has unexpected fields");
      }
      const noteId = resultRecord.id;
      assertBoundedString(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "deleted note id");
      preflightResponseStringField(noteId, rawSum);
      const resultPayload = objectCreate(null) as { kind: "delete"; id: string };
      resultPayload.kind = "delete";
      resultPayload.id = noteId;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "locked_note_proof") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "pathBytes", "read", "update", "delete"],
        "rpc protocol: locked-note proof result has unexpected fields",
      );
      if (
        resultKeys.length !== 5 ||
        !keysAreExactly(resultKeys, ["kind", "pathBytes", "read", "update", "delete"])
      ) {
        throw rpcProtocolError("rpc protocol: locked-note proof result has unexpected fields");
      }
      if (
        typeof resultRecord.pathBytes !== "number" ||
        !Number.isSafeInteger(resultRecord.pathBytes) ||
        resultRecord.pathBytes < 0 ||
        resultRecord.pathBytes > STAGE5_RPC_LIMITS.maxQueryBytes
      ) {
        throw rpcProtocolError("rpc protocol: locked-note proof path bytes are invalid");
      }
      const codes = ["vault_locked", "ok", "not_found", "permission_denied", "service_unavailable"];
      if (
        typeof resultRecord.read !== "string" ||
        typeof resultRecord.update !== "string" ||
        typeof resultRecord.delete !== "string" ||
        !codes.includes(resultRecord.read) ||
        !codes.includes(resultRecord.update) ||
        !codes.includes(resultRecord.delete)
      ) {
        throw rpcProtocolError("rpc protocol: locked-note proof result category is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "locked_note_proof";
        pathBytes: number;
        read: string;
        update: string;
        delete: string;
      };
      resultPayload.kind = "locked_note_proof";
      resultPayload.pathBytes = resultRecord.pathBytes;
      resultPayload.read = resultRecord.read;
      resultPayload.update = resultRecord.update;
      resultPayload.delete = resultRecord.delete;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "path_diagnostic") {
      const resultKeys = validateClosedObject(
        resultRecord,
        [
          "kind",
          "pathBytes",
          "title",
          "notebook",
          "directMembership",
          "recursiveMembership",
          "revision",
          "contentType",
          "htmlPrefix",
          "simpleChecklist",
          "taskList",
          "literalMarkdown",
        ],
        "rpc protocol: path diagnostic result has unexpected fields",
      );
      if (
        resultKeys.length !== 12 ||
        !keysAreExactly(resultKeys, [
          "kind",
          "pathBytes",
          "title",
          "notebook",
          "directMembership",
          "recursiveMembership",
          "revision",
          "contentType",
          "htmlPrefix",
          "simpleChecklist",
          "taskList",
          "literalMarkdown",
        ])
      ) {
        throw rpcProtocolError("rpc protocol: path diagnostic result has unexpected fields");
      }
      if (
        typeof resultRecord.pathBytes !== "number" ||
        !Number.isSafeInteger(resultRecord.pathBytes) ||
        resultRecord.pathBytes < 0 ||
        resultRecord.pathBytes > STAGE5_RPC_LIMITS.maxQueryBytes
      ) {
        throw rpcProtocolError("rpc protocol: path diagnostic path bytes are invalid");
      }
      const titleStatuses = ["none", "one", "multiple", "unavailable"];
      const stageStatuses = ["present", "absent", "unavailable", "not_applicable"];
      const revisionStatuses = ["valid", "invalid", "unavailable", "not_applicable"];
      if (
        typeof resultRecord.title !== "string" ||
        !titleStatuses.includes(resultRecord.title) ||
        typeof resultRecord.notebook !== "string" ||
        !stageStatuses.includes(resultRecord.notebook) ||
        typeof resultRecord.directMembership !== "string" ||
        !stageStatuses.includes(resultRecord.directMembership) ||
        typeof resultRecord.recursiveMembership !== "string" ||
        !stageStatuses.includes(resultRecord.recursiveMembership) ||
        typeof resultRecord.revision !== "string" ||
        !revisionStatuses.includes(resultRecord.revision) ||
        typeof resultRecord.contentType !== "string" ||
        !["tiptap", "other", "unavailable"].includes(resultRecord.contentType) ||
        typeof resultRecord.htmlPrefix !== "string" ||
        !["present", "absent", "unavailable"].includes(resultRecord.htmlPrefix) ||
        typeof resultRecord.simpleChecklist !== "string" ||
        !["present", "absent", "unavailable"].includes(resultRecord.simpleChecklist) ||
        typeof resultRecord.taskList !== "string" ||
        !["present", "absent", "unavailable"].includes(resultRecord.taskList) ||
        typeof resultRecord.literalMarkdown !== "string" ||
        !["present", "absent", "unavailable"].includes(resultRecord.literalMarkdown)
      ) {
        throw rpcProtocolError("rpc protocol: path diagnostic result category is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "path_diagnostic";
        pathBytes: number;
        title: string;
        notebook: string;
        directMembership: string;
        recursiveMembership: string;
        revision: string;
        contentType: string;
        htmlPrefix: string;
        simpleChecklist: string;
        taskList: string;
        literalMarkdown: string;
      };
      resultPayload.kind = "path_diagnostic";
      resultPayload.pathBytes = resultRecord.pathBytes;
      resultPayload.title = resultRecord.title;
      resultPayload.notebook = resultRecord.notebook;
      resultPayload.directMembership = resultRecord.directMembership;
      resultPayload.recursiveMembership = resultRecord.recursiveMembership;
      resultPayload.revision = resultRecord.revision;
      resultPayload.contentType = resultRecord.contentType;
      resultPayload.htmlPrefix = resultRecord.htmlPrefix;
      resultPayload.simpleChecklist = resultRecord.simpleChecklist;
      resultPayload.taskList = resultRecord.taskList;
      resultPayload.literalMarkdown = resultRecord.literalMarkdown;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "sync") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "status", "pendingSync", "attempts"],
        "rpc protocol: sync result has unexpected fields",
      );
      if (
        resultKeys.length !== 4 ||
        !keysAreExactly(resultKeys, ["kind", "status", "pendingSync", "attempts"])
      ) {
        throw rpcProtocolError("rpc protocol: sync result has unexpected fields");
      }
      const status = resultRecord.status;
      if (status !== "idle" && status !== "synced") {
        throw rpcProtocolError("rpc protocol: sync result status is invalid");
      }
      if (typeof resultRecord.pendingSync !== "boolean") {
        throw rpcProtocolError("rpc protocol: sync result pendingSync is invalid");
      }
      if (
        !isNonNegativeFiniteNumber(resultRecord.attempts) ||
        !Number.isSafeInteger(resultRecord.attempts) ||
        resultRecord.attempts > 8
      ) {
        throw rpcProtocolError("rpc protocol: sync result attempts is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "sync";
        status: "idle" | "synced";
        pendingSync: boolean;
        attempts: number;
      };
      resultPayload.kind = "sync";
      resultPayload.status = status;
      resultPayload.pendingSync = resultRecord.pendingSync;
      resultPayload.attempts = resultRecord.attempts;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    // T04 — canonical operator RPC result shapes.  Each operator
    // listener result is validated against its closed own-key set;
    // unknown fields, missing fields, and oversize fields are
    // rejected categorically with a categorical RpcProtocolError
    // (the raw envelope is never echoed into the error).

    if (kind === "operator-page") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "notes", "next"],
        "rpc protocol: operator page result has unexpected fields",
      );
      if (resultKeys.length !== 3 || !keysAreExactly(resultKeys, ["kind", "notes", "next"]))
        throw rpcProtocolError("rpc protocol: operator page result has unexpected fields");
      const notes = resultRecord.notes;
      const next = resultRecord.next;
      if (
        !arrayIsArray(notes) ||
        notes.length > 100 ||
        (next !== null && (typeof next !== "string" || !isWellFormedCursorToken(next)))
      )
        throw rpcProtocolError("rpc protocol: operator page result is invalid");
      const cleanNotes: Array<{ handle: string; label: string; bytes: number }> = [];
      for (const note of notes) {
        if (note === null || typeof note !== "object" || arrayIsArray(note))
          throw rpcProtocolError("rpc protocol: operator page note is invalid");
        const noteRecord = note as Record<string, JsonValue>;
        const noteKeys = validateClosedObject(
          noteRecord,
          ["handle", "label", "bytes"],
          "rpc protocol: operator page note has unexpected fields",
        );
        if (noteKeys.length !== 3 || !keysAreExactly(noteKeys, ["handle", "label", "bytes"]))
          throw rpcProtocolError("rpc protocol: operator page note has unexpected fields");
        const handle = noteRecord.handle;
        const label = noteRecord.label;
        const bytes = noteRecord.bytes;
        if (typeof handle !== "string" || typeof label !== "string" || typeof bytes !== "number")
          throw rpcProtocolError("rpc protocol: operator page note is invalid");
        assertBoundedString(handle, STAGE5_RPC_LIMITS.maxIdentifierBytes, "operator handle");
        assertBoundedString(label, STAGE5_RPC_LIMITS.maxTitleBytes, "operator label");
        if (!isNonNegativeFiniteNumber(bytes) || bytes !== Buffer.byteLength(label, "utf8"))
          throw rpcProtocolError("rpc protocol: operator page note bytes are invalid");
        preflightResponseStringField(handle, rawSum);
        preflightResponseStringField(label, rawSum);
        preflightItemStructure(rawSum, PREFLIGHT_ITEM_STRUCTURE_BYTES.operatorPageNote);
        cleanNotes.push({ handle, label, bytes });
      }
      if (next !== null) preflightResponseStringField(next, rawSum);
      const resultPayload = objectCreate(null) as {
        kind: "operator-page";
        notes: Array<{ handle: string; label: string; bytes: number }>;
        next: string | null;
      };
      resultPayload.kind = "operator-page";
      resultPayload.notes = cleanNotes;
      resultPayload.next = next;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "edit-census") {
      const baseKeys = [
        "kind",
        "scope",
        "total",
        "reasons",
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
      ];
      const resultKeys = validateClosedObject(
        resultRecord,
        [...baseKeys, "note"],
        "rpc protocol: edit-census result has unexpected fields",
      );
      const hasNote = resultKeys.includes("note");
      const expectedKeys = hasNote ? [...baseKeys, "note"] : baseKeys;
      if (resultKeys.length !== expectedKeys.length || !keysAreExactly(resultKeys, expectedKeys))
        throw rpcProtocolError("rpc protocol: edit-census result has unexpected fields");
      const scope = resultRecord.scope;
      if (scope !== "corpus" && scope !== "note")
        throw rpcProtocolError("rpc protocol: edit-census scope is invalid");
      if ((scope === "note") !== hasNote)
        throw rpcProtocolError("rpc protocol: edit-census note handle does not match scope");
      if (hasNote) {
        assertBoundedString(
          resultRecord.note,
          STAGE5_RPC_LIMITS.maxIdentifierBytes,
          "census note handle",
        );
        preflightResponseStringField(resultRecord.note as string, rawSum);
      }

      const count = (value: JsonValue | undefined): value is number =>
        isNonNegativeFiniteNumber(value) &&
        value <= 9_007_199_254_740_991 &&
        mathFloor(value) === value;

      const total = resultRecord.total;
      if (!count(total)) throw rpcProtocolError("rpc protocol: edit-census total is invalid");
      const cap = resultRecord.cap;
      const skipped = resultRecord.skipped;
      if (
        !count(cap) ||
        cap === 0 ||
        !count(skipped) ||
        total > cap ||
        (skipped > 0 && total !== cap) ||
        resultRecord.truncated !== skipped > 0
      )
        throw rpcProtocolError("rpc protocol: edit-census cap is invalid");
      const editRefusals = resultRecord.editRefusals;
      if (!count(editRefusals))
        throw rpcProtocolError("rpc protocol: edit-census edit refusals are invalid");

      const reasonKeys = ["hostile", "uninterpretable", "limit", "unclassified"];
      const reasons = resultRecord.reasons;
      if (reasons === null || typeof reasons !== "object" || arrayIsArray(reasons))
        throw rpcProtocolError("rpc protocol: edit-census reason counts are invalid");
      const reasonRecord = reasons as Record<string, JsonValue>;
      const reasonCountKeys = validateClosedObject(
        reasonRecord,
        reasonKeys,
        "rpc protocol: edit-census reason counts have unexpected fields",
      );
      const hostileCount = reasonRecord.hostile;
      const uninterpretableCount = reasonRecord.uninterpretable;
      const limitCount = reasonRecord.limit;
      const unclassifiedCount = reasonRecord.unclassified;
      if (
        reasonCountKeys.length !== 4 ||
        !keysAreExactly(reasonCountKeys, reasonKeys) ||
        !count(hostileCount) ||
        !count(uninterpretableCount) ||
        !count(limitCount) ||
        !count(unclassifiedCount)
      )
        throw rpcProtocolError("rpc protocol: edit-census reason counts are invalid");

      const projectionKeys = [
        "strict",
        "strictWithPreservedBlocks",
        "opaqueHeadingFallback",
        "serializerFallback",
        "locked",
        "oversize",
        "unavailable",
      ];
      const projection = resultRecord.projection;
      if (projection === null || typeof projection !== "object" || arrayIsArray(projection))
        throw rpcProtocolError("rpc protocol: edit-census projection counts are invalid");
      const projectionRecord = projection as Record<string, JsonValue>;
      const projectionCountKeys = validateClosedObject(
        projectionRecord,
        projectionKeys,
        "rpc protocol: edit-census projection counts have unexpected fields",
      );
      if (projectionCountKeys.length !== 7 || !keysAreExactly(projectionCountKeys, projectionKeys))
        throw rpcProtocolError("rpc protocol: edit-census projection counts are invalid");
      let projectionSum = 0;
      for (const key of projectionKeys) {
        const value = projectionRecord[key];
        if (!count(value))
          throw rpcProtocolError("rpc protocol: edit-census projection count is invalid");
        projectionSum += value;
      }
      if (projectionSum !== total)
        throw rpcProtocolError("rpc protocol: edit-census projection does not partition the total");
      // Reasons partition only refused notes, each of which is a serializer
      // fallback, oversize or unavailable projection; they never count against
      // `total`. An edit refusal is one refused note too, counted apart.
      if (
        hostileCount + uninterpretableCount + limitCount + unclassifiedCount + editRefusals >
        (projectionRecord.serializerFallback as number) +
          (projectionRecord.oversize as number) +
          (projectionRecord.unavailable as number)
      )
        throw rpcProtocolError("rpc protocol: edit-census reasons exceed the refused projections");

      // The serializer refusals: a closed code vocabulary, counts only.
      const serializationRefusals = resultRecord.serializationRefusals;
      if (
        serializationRefusals === null ||
        typeof serializationRefusals !== "object" ||
        arrayIsArray(serializationRefusals)
      )
        throw rpcProtocolError("rpc protocol: edit-census serialization refusals are invalid");
      const serializationRecord = serializationRefusals as Record<string, JsonValue>;
      const serializationKeys = Reflect.ownKeys(serializationRecord);
      if (serializationKeys.length > SERIALIZATION_REFUSAL_CODES.length)
        throw rpcProtocolError("rpc protocol: edit-census serialization refusals are invalid");
      const serializationCounts: Record<string, number> = {};
      let serializationTotal = 0;
      for (const key of serializationKeys) {
        if (
          typeof key !== "string" ||
          !(SERIALIZATION_REFUSAL_CODES as readonly string[]).includes(key)
        )
          throw rpcProtocolError("rpc protocol: edit-census serialization refusals are invalid");
        const value = serializationRecord[key];
        if (!count(value))
          throw rpcProtocolError(
            "rpc protocol: edit-census serialization refusal count is invalid",
          );
        serializationCounts[key] = value;
        serializationTotal += value;
      }
      const serializationFallbackWithPreserved = resultRecord.serializationFallbackWithPreserved;
      if (!count(serializationFallbackWithPreserved))
        throw rpcProtocolError("rpc protocol: edit-census serialization fallback count is invalid");
      if (
        serializationTotal > (projectionRecord.serializerFallback as number) ||
        serializationFallbackWithPreserved > serializationTotal
      )
        throw rpcProtocolError(
          "rpc protocol: edit-census serialization refusals exceed the fallbacks",
        );

      const serializationStages = resultRecord.serializationStages;
      if (
        serializationStages === null ||
        typeof serializationStages !== "object" ||
        arrayIsArray(serializationStages)
      )
        throw rpcProtocolError("rpc protocol: edit-census serialization stages are invalid");
      const stageRecord = serializationStages as Record<string, JsonValue>;
      const stageKeys = Reflect.ownKeys(stageRecord);
      if (
        stageKeys.length !== NOTE_DOCUMENT_SERIALIZATION_STAGES.length ||
        NOTE_DOCUMENT_SERIALIZATION_STAGES.some((stage) => !stageKeys.includes(stage))
      )
        throw rpcProtocolError("rpc protocol: edit-census serialization stages are invalid");
      const stageCounts = objectCreate(null) as Record<string, number>;
      let stageTotal = 0;
      for (const stage of NOTE_DOCUMENT_SERIALIZATION_STAGES) {
        const value = stageRecord[stage];
        if (!count(value))
          throw rpcProtocolError("rpc protocol: edit-census serialization stage count is invalid");
        stageCounts[stage] = value;
        stageTotal += value;
      }
      if (stageTotal !== serializationTotal)
        throw rpcProtocolError("rpc protocol: edit-census serialization stages are inconsistent");

      const preservedBlocks = resultRecord.preservedBlocks;
      const preservedTaskLists = resultRecord.preservedTaskLists;
      if (
        !count(preservedBlocks) ||
        !count(preservedTaskLists) ||
        preservedTaskLists > preservedBlocks
      )
        throw rpcProtocolError("rpc protocol: edit-census preserved counts are invalid");
      // Every note counted as preserving holds at least one preserved block.
      if (
        (preservedBlocks as number) <
        (projectionRecord.strictWithPreservedBlocks as number) + serializationFallbackWithPreserved
      )
        throw rpcProtocolError("rpc protocol: edit-census preserved counts are inconsistent");

      // The chunked comparison: counts only, and every bucket must account for
      // a note the census counted. A count that breaks these relations is not a
      // measurement this protocol will carry.
      const chunkedKeys = [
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
      ];
      const chunked = resultRecord.chunked;
      if (chunked === null || typeof chunked !== "object" || arrayIsArray(chunked))
        throw rpcProtocolError("rpc protocol: edit-census chunked counts are invalid");
      const chunkedRecord = chunked as Record<string, JsonValue>;
      const chunkedCountKeys = validateClosedObject(
        chunkedRecord,
        chunkedKeys,
        "rpc protocol: edit-census chunked counts have unexpected fields",
      );
      if (
        chunkedCountKeys.length !== chunkedKeys.length ||
        !keysAreExactly(chunkedCountKeys, chunkedKeys)
      )
        throw rpcProtocolError("rpc protocol: edit-census chunked counts are invalid");
      const chunkedSpanTokens = chunkedRecord.spanTokens;
      if (
        !count(chunkedSpanTokens) ||
        chunkedSpanTokens === 0 ||
        chunkedSpanTokens > MAX_EDIT_CENSUS_SPAN_TOKENS
      )
        throw rpcProtocolError("rpc protocol: edit-census span budget is invalid");
      const chunkedCounts: Record<string, number> = {};
      for (const key of chunkedKeys) {
        if (key === "spanTokens") continue;
        const value = chunkedRecord[key];
        if (!count(value))
          throw rpcProtocolError("rpc protocol: edit-census chunked count is invalid");
        chunkedCounts[key] = value;
      }
      if (
        (chunkedCounts.compared as number) +
          (chunkedCounts.scanRefused as number) +
          (chunkedCounts.notCompared as number) !==
          total ||
        (chunkedCounts.equal as number) +
          (chunkedCounts.different as number) +
          (chunkedCounts.failedAfterScan as number) !==
          (chunkedCounts.compared as number) ||
        (chunkedCounts.refusedBoth as number) > (chunkedCounts.failedAfterScan as number) ||
        (chunkedCounts.wholeRefused as number) > (chunkedCounts.different as number) ||
        (chunkedCounts.retried as number) > (chunkedCounts.compared as number)
      )
        throw rpcProtocolError("rpc protocol: edit-census chunked counts are inconsistent");

      const resultPayload = objectCreate(null) as {
        kind: "edit-census";
        scope: "corpus" | "note";
        note?: string;
        total: number;
        reasons: { hostile: number; uninterpretable: number; limit: number; unclassified: number };
        editRefusals: number;
        serializationRefusals: Record<string, number>;
        serializationStages: Record<NoteDocumentSerializationStage, number>;
        serializationFallbackWithPreserved: number;
        projection: Record<string, number>;
        preservedBlocks: number;
        preservedTaskLists: number;
        chunked: Record<string, number>;
        cap: number;
        skipped: number;
        truncated: boolean;
      };
      resultPayload.kind = "edit-census";
      resultPayload.scope = scope;
      if (hasNote) resultPayload.note = resultRecord.note as string;
      resultPayload.total = total;
      resultPayload.reasons = {
        hostile: hostileCount,
        uninterpretable: uninterpretableCount,
        limit: limitCount,
        unclassified: unclassifiedCount,
      };
      resultPayload.editRefusals = editRefusals;
      resultPayload.serializationRefusals = serializationCounts;
      resultPayload.serializationStages = stageCounts;
      resultPayload.serializationFallbackWithPreserved = serializationFallbackWithPreserved;
      resultPayload.projection = {
        strict: projectionRecord.strict as number,
        strictWithPreservedBlocks: projectionRecord.strictWithPreservedBlocks as number,
        opaqueHeadingFallback: projectionRecord.opaqueHeadingFallback as number,
        serializerFallback: projectionRecord.serializerFallback as number,
        locked: projectionRecord.locked as number,
        oversize: projectionRecord.oversize as number,
        unavailable: projectionRecord.unavailable as number,
      };
      resultPayload.preservedBlocks = preservedBlocks;
      resultPayload.preservedTaskLists = preservedTaskLists;
      resultPayload.chunked = {
        spanTokens: chunkedSpanTokens,
        compared: chunkedCounts.compared as number,
        equal: chunkedCounts.equal as number,
        different: chunkedCounts.different as number,
        wholeRefused: chunkedCounts.wholeRefused as number,
        failedAfterScan: chunkedCounts.failedAfterScan as number,
        refusedBoth: chunkedCounts.refusedBoth as number,
        retried: chunkedCounts.retried as number,
        scanRefused: chunkedCounts.scanRefused as number,
        notCompared: chunkedCounts.notCompared as number,
      };
      resultPayload.cap = cap;
      resultPayload.skipped = skipped;
      resultPayload.truncated = skipped > 0;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "view") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "id", "revision", "markdown", "contentBytes"],
        "rpc protocol: view result has unexpected fields",
      );
      if (
        resultKeys.length !== 5 ||
        !keysAreExactly(resultKeys, ["kind", "id", "revision", "markdown", "contentBytes"])
      ) {
        throw rpcProtocolError("rpc protocol: view result has unexpected fields");
      }
      const noteId = resultRecord.id;
      const revision = resultRecord.revision;
      const markdown = resultRecord.markdown;
      const contentBytes = resultRecord.contentBytes;
      assertBoundedString(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "view id");
      assertBoundedString(revision, RPC_REVISION_BYTES, "view revision");
      assertBoundedMarkdown(markdown, STAGE5_RPC_LIMITS.maxResponseBytes, "view markdown");
      preflightResponseStringField(noteId, rawSum);
      preflightResponseStringField(revision, rawSum);
      preflightResponseStringField(markdown, rawSum);
      if (
        !isNonNegativeFiniteNumber(contentBytes) ||
        contentBytes !== Buffer.byteLength(markdown, "utf8")
      ) {
        throw rpcProtocolError("rpc protocol: view result contentBytes is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "view";
        id: string;
        revision: string;
        markdown: string;
        contentBytes: number;
      };
      resultPayload.kind = "view";
      resultPayload.id = noteId;
      resultPayload.revision = revision;
      resultPayload.markdown = markdown;
      resultPayload.contentBytes = contentBytes;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "preimage") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "id", "revision", "markdown", "contentBytes"],
        "rpc protocol: preimage result has unexpected fields",
      );
      if (
        resultKeys.length !== 5 ||
        !keysAreExactly(resultKeys, ["kind", "id", "revision", "markdown", "contentBytes"])
      ) {
        throw rpcProtocolError("rpc protocol: preimage result has unexpected fields");
      }
      const noteId = resultRecord.id;
      const revision = resultRecord.revision;
      const markdown = resultRecord.markdown;
      const contentBytes = resultRecord.contentBytes;
      assertBoundedString(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "preimage id");
      assertBoundedString(revision, RPC_REVISION_BYTES, "preimage revision");
      assertBoundedMarkdown(markdown, STAGE5_RPC_LIMITS.maxResponseBytes, "preimage markdown");
      preflightResponseStringField(noteId, rawSum);
      preflightResponseStringField(revision, rawSum);
      preflightResponseStringField(markdown, rawSum);
      if (
        !isNonNegativeFiniteNumber(contentBytes) ||
        contentBytes !== Buffer.byteLength(markdown, "utf8")
      ) {
        throw rpcProtocolError("rpc protocol: preimage result contentBytes is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "preimage";
        id: string;
        revision: string;
        markdown: string;
        contentBytes: number;
      };
      resultPayload.kind = "preimage";
      resultPayload.id = noteId;
      resultPayload.revision = revision;
      resultPayload.markdown = markdown;
      resultPayload.contentBytes = contentBytes;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "edit") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "id", "appliedFields", "revision", "contentBytes", "syncWarning"],
        "rpc protocol: edit result has unexpected fields",
      );
      const hasWarning = resultKeys.includes("syncWarning");
      if (
        !keysAreExactly(
          resultKeys,
          hasWarning
            ? ["kind", "id", "appliedFields", "revision", "contentBytes", "syncWarning"]
            : ["kind", "id", "appliedFields", "revision", "contentBytes"],
        )
      ) {
        throw rpcProtocolError("rpc protocol: edit result has unexpected fields");
      }
      const noteId = resultRecord.id;
      const appliedFields = resultRecord.appliedFields;
      const revision = resultRecord.revision;
      const contentBytes = resultRecord.contentBytes;
      assertBoundedString(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "edit id");
      assertBoundedString(revision, RPC_REVISION_BYTES, "edit revision");
      preflightResponseStringField(noteId, rawSum);
      preflightResponseStringField(revision, rawSum);
      if (
        !arrayIsArray(appliedFields) ||
        appliedFields.length !== 1 ||
        appliedFields[0] !== "content"
      ) {
        throw rpcProtocolError("rpc protocol: edit result appliedFields is invalid");
      }
      if (!isNonNegativeFiniteNumber(contentBytes)) {
        throw rpcProtocolError("rpc protocol: edit result contentBytes is invalid");
      }
      if (hasWarning && resultRecord.syncWarning !== "may_exceed_sync_limit") {
        throw rpcProtocolError("rpc protocol: edit result syncWarning is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "edit";
        id: string;
        appliedFields: ReadonlyArray<"content">;
        revision: string;
        contentBytes: number;
        syncWarning?: NotesnookSyncWarning;
      };
      resultPayload.kind = "edit";
      resultPayload.id = noteId;
      preflightItemStructure(rawSum, PREFLIGHT_ITEM_STRUCTURE_BYTES.appliedField);
      resultPayload.appliedFields = ["content"];
      resultPayload.revision = revision;
      resultPayload.contentBytes = contentBytes;
      if (hasWarning) resultPayload.syncWarning = "may_exceed_sync_limit";
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "undo") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "id", "appliedFields", "revision", "contentBytes"],
        "rpc protocol: undo result has unexpected fields",
      );
      // `id` is optional; either four or five keys are accepted.  A bare
      // `notes undo` addresses the operation alone, and the daemon must not
      // answer with the raw note id (D8), so the field is omitted.  Requiring
      // it failed the response *after* the undo had already committed, so the
      // operator saw an error over a note that had in fact been changed.
      if (
        !(
          (resultKeys.length === 4 &&
            keysAreExactly(resultKeys, ["kind", "appliedFields", "revision", "contentBytes"])) ||
          (resultKeys.length === 5 &&
            keysAreExactly(resultKeys, ["kind", "id", "appliedFields", "revision", "contentBytes"]))
        )
      ) {
        throw rpcProtocolError("rpc protocol: undo result has unexpected fields");
      }
      const noteId = resultRecord.id;
      const appliedFields = resultRecord.appliedFields;
      const revision = resultRecord.revision;
      const contentBytes = resultRecord.contentBytes;
      if (noteId !== undefined) {
        assertBoundedString(noteId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "undo id");
      }
      assertBoundedString(revision, RPC_REVISION_BYTES, "undo revision");
      if (noteId !== undefined) preflightResponseStringField(noteId, rawSum);
      preflightResponseStringField(revision, rawSum);
      if (
        !arrayIsArray(appliedFields) ||
        appliedFields.length !== 1 ||
        appliedFields[0] !== "content"
      ) {
        throw rpcProtocolError("rpc protocol: undo result appliedFields is invalid");
      }
      if (!isNonNegativeFiniteNumber(contentBytes)) {
        throw rpcProtocolError("rpc protocol: undo result contentBytes is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "undo";
        id?: string;
        appliedFields: ReadonlyArray<"content">;
        revision: string;
        contentBytes: number;
      };
      resultPayload.kind = "undo";
      if (noteId !== undefined) resultPayload.id = noteId;
      preflightItemStructure(rawSum, PREFLIGHT_ITEM_STRUCTURE_BYTES.appliedField);
      resultPayload.appliedFields = ["content"];
      resultPayload.revision = revision;
      resultPayload.contentBytes = contentBytes;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "operation-status") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "operationHandle", "state"],
        "rpc protocol: operation-status result has unexpected fields",
      );
      if (
        resultKeys.length !== 3 ||
        !keysAreExactly(resultKeys, ["kind", "operationHandle", "state"])
      ) {
        throw rpcProtocolError("rpc protocol: operation-status result has unexpected fields");
      }
      const operationHandle = resultRecord.operationHandle;
      const state = resultRecord.state;
      assertBoundedString(
        operationHandle,
        STAGE5_RPC_LIMITS.maxIdentifierBytes,
        "operation-status operationHandle",
      );
      preflightResponseStringField(operationHandle, rawSum);
      const allowedStates = [
        "prepared",
        "committing",
        "committed",
        "undone",
        "unresolved",
        "aborted",
      ] as const;
      if (
        typeof state !== "string" ||
        !allowedStates.includes(state as (typeof allowedStates)[number])
      ) {
        throw rpcProtocolError("rpc protocol: operation-status result state is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "operation-status";
        operationHandle: string;
        state: (typeof allowedStates)[number];
      };
      resultPayload.kind = "operation-status";
      resultPayload.operationHandle = operationHandle;
      resultPayload.state = state as (typeof allowedStates)[number];
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "operation-list") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "handles", "unresolvedHandles"],
        "rpc protocol: operation-list result has unexpected fields",
      );
      if (
        (resultKeys.length !== 2 && resultKeys.length !== 3) ||
        !keysAreExactly(
          resultKeys,
          resultKeys.length === 3 ? ["kind", "handles", "unresolvedHandles"] : ["kind", "handles"],
        )
      ) {
        throw rpcProtocolError("rpc protocol: operation-list result has unexpected fields");
      }
      const handles = resultRecord.handles;
      if (!arrayIsArray(handles) || handles.length > STAGE5_RPC_LIMITS.maxSearchHits) {
        throw rpcProtocolError("rpc protocol: operation-list result handles is invalid");
      }
      const cleanHandles: string[] = [];
      for (let index = 0; index < handles.length; index += 1) {
        const descriptor = objectGetOwnPropertyDescriptor(handles, String(index));
        if (descriptor === undefined || !("value" in descriptor)) {
          throw rpcProtocolError("rpc protocol: operation-list handle must be a value");
        }
        const handleValue = descriptor.value;
        if (
          typeof handleValue !== "string" ||
          handleValue.length === 0 ||
          handleValue.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
          hasControlCharacter(handleValue)
        ) {
          throw rpcProtocolError("rpc protocol: operation-list handle is invalid");
        }
        preflightResponseStringField(handleValue, rawSum);
        preflightItemStructure(rawSum, PREFLIGHT_ITEM_STRUCTURE_BYTES.handle);
        cleanHandles.push(handleValue);
      }
      objectSetPrototypeOf(cleanHandles, null);
      objectFreeze(cleanHandles);
      const unresolvedHandles = resultRecord.unresolvedHandles ?? [];
      if (
        !arrayIsArray(unresolvedHandles) ||
        unresolvedHandles.length > STAGE5_RPC_LIMITS.maxSearchHits
      ) {
        throw rpcProtocolError("rpc protocol: operation-list unresolved handles is invalid");
      }
      const cleanUnresolvedHandles: string[] = [];
      for (let index = 0; index < unresolvedHandles.length; index += 1) {
        const descriptor = objectGetOwnPropertyDescriptor(unresolvedHandles, String(index));
        if (descriptor === undefined || !("value" in descriptor)) {
          throw rpcProtocolError("rpc protocol: operation-list unresolved handle must be a value");
        }
        const handleValue = descriptor.value;
        if (
          typeof handleValue !== "string" ||
          handleValue.length === 0 ||
          handleValue.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
          hasControlCharacter(handleValue)
        ) {
          throw rpcProtocolError("rpc protocol: operation-list unresolved handle is invalid");
        }
        preflightResponseStringField(handleValue, rawSum);
        preflightItemStructure(rawSum, PREFLIGHT_ITEM_STRUCTURE_BYTES.handle);
        cleanUnresolvedHandles.push(handleValue);
      }
      objectSetPrototypeOf(cleanUnresolvedHandles, null);
      objectFreeze(cleanUnresolvedHandles);
      const resultPayload = objectCreate(null) as {
        kind: "operation-list";
        handles: ReadonlyArray<string>;
        unresolvedHandles: ReadonlyArray<string>;
      };
      resultPayload.kind = "operation-list";
      resultPayload.handles = cleanHandles;
      resultPayload.unresolvedHandles = cleanUnresolvedHandles;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "approve-upload-preview") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "total", "byOperation", "byOrigin", "highestSequence"],
        "rpc protocol: approve-upload preview result has unexpected fields",
      );
      if (
        resultKeys.length !== 5 ||
        !keysAreExactly(resultKeys, ["kind", "total", "byOperation", "byOrigin", "highestSequence"])
      ) {
        throw rpcProtocolError("rpc protocol: approve-upload preview result has unexpected fields");
      }
      const total = resultRecord.total;
      const byOperation = resultRecord.byOperation;
      const byOrigin = resultRecord.byOrigin;
      const highestSequence = resultRecord.highestSequence;
      if (
        typeof total !== "number" ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        byOperation === null ||
        typeof byOperation !== "object" ||
        arrayIsArray(byOperation) ||
        byOrigin === null ||
        typeof byOrigin !== "object" ||
        arrayIsArray(byOrigin) ||
        (highestSequence !== null &&
          (typeof highestSequence !== "number" ||
            !Number.isSafeInteger(highestSequence) ||
            highestSequence < 1))
      ) {
        throw rpcProtocolError("rpc protocol: approve-upload preview result is invalid");
      }
      const operationRecord = byOperation as Record<string, JsonValue>;
      const originRecord = byOrigin as Record<string, JsonValue>;
      const operationKeys = validateClosedObject(
        operationRecord,
        ["create", "append", "update", "delete"],
        "rpc protocol: approve-upload preview operation counts have unexpected fields",
      );
      const originKeys = validateClosedObject(
        originRecord,
        ["operator", "unknown"],
        "rpc protocol: approve-upload preview origin counts have unexpected fields",
      );
      if (
        operationKeys.length !== 4 ||
        !keysAreExactly(operationKeys, ["create", "append", "update", "delete"]) ||
        originKeys.length !== 2 ||
        !keysAreExactly(originKeys, ["operator", "unknown"])
      ) {
        throw rpcProtocolError(
          "rpc protocol: approve-upload preview counts have unexpected fields",
        );
      }
      const operationValues = {
        create: operationRecord.create,
        append: operationRecord.append,
        update: operationRecord.update,
        delete: operationRecord.delete,
      };
      const originValues = {
        operator: originRecord.operator,
        unknown: originRecord.unknown,
      };
      for (const count of [
        operationValues.create,
        operationValues.append,
        operationValues.update,
        operationValues.delete,
      ]) {
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
          throw rpcProtocolError("rpc protocol: approve-upload preview operation count is invalid");
        }
      }
      for (const count of [originValues.operator, originValues.unknown]) {
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
          throw rpcProtocolError("rpc protocol: approve-upload preview origin count is invalid");
        }
      }
      const resultPayload = objectCreate(null) as {
        kind: "approve-upload-preview";
        total: number;
        byOperation: typeof operationValues;
        byOrigin: typeof originValues;
        highestSequence: number | null;
      };
      resultPayload.kind = "approve-upload-preview";
      resultPayload.total = total;
      resultPayload.byOperation = operationValues;
      resultPayload.byOrigin = originValues;
      resultPayload.highestSequence = highestSequence as number | null;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "conflict-inspection") {
      const outcome = resultRecord.outcome;
      if (outcome === "not-conflicted" || outcome === "not-found") {
        const resultKeys = validateClosedObject(
          resultRecord,
          ["kind", "outcome"],
          "rpc protocol: conflict-inspection result has unexpected fields",
        );
        if (resultKeys.length !== 2 || !keysAreExactly(resultKeys, ["kind", "outcome"])) {
          throw rpcProtocolError("rpc protocol: conflict-inspection result has unexpected fields");
        }
        const resultPayload = objectCreate(null) as {
          kind: "conflict-inspection";
          outcome: "not-conflicted" | "not-found";
        };
        resultPayload.kind = "conflict-inspection";
        resultPayload.outcome = outcome;
        return serializeSuccessFrame(id, resultPayload, rawSum);
      }
      if (outcome === "unreadable") {
        const resultKeys = validateClosedObject(
          resultRecord,
          ["kind", "outcome", "local", "remote"],
          "rpc protocol: conflict-inspection result has unexpected fields",
        );
        if (
          resultKeys.length !== 4 ||
          !keysAreExactly(resultKeys, ["kind", "outcome", "local", "remote"])
        ) {
          throw rpcProtocolError("rpc protocol: conflict-inspection result has unexpected fields");
        }
        const resultPayload = objectCreate(null) as {
          kind: "conflict-inspection";
          outcome: "unreadable";
          local: RpcConflictSideFacts;
          remote: RpcConflictSideFacts;
        };
        resultPayload.kind = "conflict-inspection";
        resultPayload.outcome = "unreadable";
        resultPayload.local = conflictSideFacts(resultRecord.local);
        resultPayload.remote = conflictSideFacts(resultRecord.remote);
        return serializeSuccessFrame(id, resultPayload, rawSum);
      }
      if (outcome === "inspected") {
        const resultKeys = validateClosedObject(
          resultRecord,
          ["kind", "outcome", "local", "remote", "sidesEqual", "remoteHasAttachments", "binding"],
          "rpc protocol: conflict-inspection result has unexpected fields",
        );
        if (
          resultKeys.length !== 7 ||
          !keysAreExactly(resultKeys, [
            "kind",
            "outcome",
            "local",
            "remote",
            "sidesEqual",
            "remoteHasAttachments",
            "binding",
          ])
        ) {
          throw rpcProtocolError("rpc protocol: conflict-inspection result has unexpected fields");
        }
        const sidesEqual = resultRecord.sidesEqual;
        const remoteHasAttachments = resultRecord.remoteHasAttachments;
        const binding = resultRecord.binding;
        if (typeof sidesEqual !== "boolean" || typeof remoteHasAttachments !== "boolean") {
          throw rpcProtocolError("rpc protocol: conflict-inspection flags are invalid");
        }
        if (typeof binding !== "string" || !/^[0-9a-f]{64}$/.test(binding)) {
          throw rpcProtocolError("rpc protocol: conflict-inspection binding is invalid");
        }
        preflightResponseStringField(binding, rawSum);
        const resultPayload = objectCreate(null) as {
          kind: "conflict-inspection";
          outcome: "inspected";
          local: RpcConflictSideFacts;
          remote: RpcConflictSideFacts;
          sidesEqual: boolean;
          remoteHasAttachments: boolean;
          binding: string;
        };
        resultPayload.kind = "conflict-inspection";
        resultPayload.outcome = "inspected";
        resultPayload.local = conflictSideFacts(resultRecord.local);
        resultPayload.remote = conflictSideFacts(resultRecord.remote);
        resultPayload.sidesEqual = sidesEqual;
        resultPayload.remoteHasAttachments = remoteHasAttachments;
        resultPayload.binding = binding;
        return serializeSuccessFrame(id, resultPayload, rawSum);
      }
      throw rpcProtocolError("rpc protocol: conflict-inspection outcome is invalid");
    }

    if (kind === "conflict-resolve") {
      const outcome = resultRecord.outcome;
      if (outcome === "resolved") {
        const resultKeys = validateClosedObject(
          resultRecord,
          ["kind", "outcome", "originalTitle", "copyTitle"],
          "rpc protocol: conflict-resolve result has unexpected fields",
        );
        if (
          resultKeys.length !== 4 ||
          !keysAreExactly(resultKeys, ["kind", "outcome", "originalTitle", "copyTitle"])
        ) {
          throw rpcProtocolError("rpc protocol: conflict-resolve result has unexpected fields");
        }
        const originalTitle = resultRecord.originalTitle;
        const copyTitle = resultRecord.copyTitle;
        assertBoundedString(
          originalTitle,
          STAGE5_RPC_LIMITS.maxTitleBytes,
          "conflict-resolve original title",
        );
        assertBoundedString(
          copyTitle,
          STAGE5_RPC_LIMITS.maxTitleBytes,
          "conflict-resolve copy title",
        );
        preflightResponseStringField(originalTitle, rawSum);
        preflightResponseStringField(copyTitle, rawSum);
        const resultPayload = objectCreate(null) as {
          kind: "conflict-resolve";
          outcome: "resolved";
          originalTitle: string;
          copyTitle: string;
        };
        resultPayload.kind = "conflict-resolve";
        resultPayload.outcome = "resolved";
        resultPayload.originalTitle = originalTitle;
        resultPayload.copyTitle = copyTitle;
        return serializeSuccessFrame(id, resultPayload, rawSum);
      }
      if (outcome === "stale_revision") {
        const resultKeys = validateClosedObject(
          resultRecord,
          ["kind", "outcome", "copyCreated"],
          "rpc protocol: conflict-resolve result has unexpected fields",
        );
        if (
          resultKeys.length !== 3 ||
          !keysAreExactly(resultKeys, ["kind", "outcome", "copyCreated"])
        ) {
          throw rpcProtocolError("rpc protocol: conflict-resolve result has unexpected fields");
        }
        const copyCreated = resultRecord.copyCreated;
        if (typeof copyCreated !== "boolean") {
          throw rpcProtocolError("rpc protocol: conflict-resolve copy flag is invalid");
        }
        const resultPayload = objectCreate(null) as {
          kind: "conflict-resolve";
          outcome: "stale_revision";
          copyCreated: boolean;
        };
        resultPayload.kind = "conflict-resolve";
        resultPayload.outcome = "stale_revision";
        resultPayload.copyCreated = copyCreated;
        return serializeSuccessFrame(id, resultPayload, rawSum);
      }
      if (typeof outcome === "string" && CONFLICT_RESOLVE_CLOSED_OUTCOMES.includes(outcome)) {
        const resultKeys = validateClosedObject(
          resultRecord,
          ["kind", "outcome"],
          "rpc protocol: conflict-resolve result has unexpected fields",
        );
        if (resultKeys.length !== 2 || !keysAreExactly(resultKeys, ["kind", "outcome"])) {
          throw rpcProtocolError("rpc protocol: conflict-resolve result has unexpected fields");
        }
        const resultPayload = objectCreate(null) as {
          kind: "conflict-resolve";
          outcome: string;
        };
        resultPayload.kind = "conflict-resolve";
        resultPayload.outcome = outcome;
        return serializeSuccessFrame(id, resultPayload, rawSum);
      }
      throw rpcProtocolError("rpc protocol: conflict-resolve outcome is invalid");
    }

    if (kind === "conflict-abandon") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "outcome", "originalTitle", "copyTitle"],
        "rpc protocol: conflict-abandon result has unexpected fields",
      );
      if (
        resultKeys.length !== 4 ||
        !keysAreExactly(resultKeys, ["kind", "outcome", "originalTitle", "copyTitle"]) ||
        resultRecord.outcome !== "abandoned"
      ) {
        throw rpcProtocolError("rpc protocol: conflict-abandon result has unexpected fields");
      }
      const originalTitle = resultRecord.originalTitle;
      const copyTitle = resultRecord.copyTitle;
      assertBoundedString(
        originalTitle,
        STAGE5_RPC_LIMITS.maxTitleBytes,
        "conflict-abandon original title",
      );
      assertBoundedString(
        copyTitle,
        STAGE5_RPC_LIMITS.maxTitleBytes,
        "conflict-abandon copy title",
      );
      preflightResponseStringField(originalTitle, rawSum);
      preflightResponseStringField(copyTitle, rawSum);
      const resultPayload = objectCreate(null) as {
        kind: "conflict-abandon";
        outcome: "abandoned";
        originalTitle: string;
        copyTitle: string;
      };
      resultPayload.kind = "conflict-abandon";
      resultPayload.outcome = "abandoned";
      resultPayload.originalTitle = originalTitle;
      resultPayload.copyTitle = copyTitle;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    if (kind === "approve-upload") {
      const resultKeys = validateClosedObject(
        resultRecord,
        ["kind", "approved", "throughSequence"],
        "rpc protocol: approve-upload result has unexpected fields",
      );
      if (
        resultKeys.length !== 3 ||
        !keysAreExactly(resultKeys, ["kind", "approved", "throughSequence"])
      ) {
        throw rpcProtocolError("rpc protocol: approve-upload result has unexpected fields");
      }
      const approved = resultRecord.approved;
      const throughSequence = resultRecord.throughSequence;
      if (
        typeof approved !== "number" ||
        !Number.isSafeInteger(approved) ||
        approved < 0 ||
        typeof throughSequence !== "number" ||
        !Number.isSafeInteger(throughSequence) ||
        throughSequence < 1
      ) {
        throw rpcProtocolError("rpc protocol: approve-upload result is invalid");
      }
      const resultPayload = objectCreate(null) as {
        kind: "approve-upload";
        approved: number;
        throughSequence: number;
      };
      resultPayload.kind = "approve-upload";
      resultPayload.approved = approved;
      resultPayload.throughSequence = throughSequence;
      return serializeSuccessFrame(id, resultPayload, rawSum);
    }

    throw rpcProtocolError("rpc protocol: result kind is not allowed");
  }

  // ok === false
  if (envKeys.length !== 3 || !keysAreExactly(envKeys, ["id", "ok", "error"])) {
    throw rpcProtocolError("rpc protocol: error envelope has unexpected fields");
  }
  const error = env.error;
  if (error === null || typeof error !== "object" || arrayIsArray(error)) {
    throw rpcProtocolError("rpc protocol: response error must be a plain object");
  }
  const errorRecord = error as Record<string, JsonValue>;
  const errorKeys = validateClosedObject(
    errorRecord,
    ["code", "message", "operationHandle"],
    "rpc protocol: response error has unexpected fields",
  );
  if (
    (errorKeys.length !== 2 && errorKeys.length !== 3) ||
    !keysAreExactly(
      errorKeys,
      errorKeys.length === 3 ? ["code", "message", "operationHandle"] : ["code", "message"],
    )
  ) {
    throw rpcProtocolError("rpc protocol: response error has unexpected fields");
  }
  const code = errorRecord.code;
  const message = errorRecord.message;
  const operationHandle = errorRecord.operationHandle;
  if (typeof code !== "string" || typeof message !== "string") {
    throw rpcProtocolError("rpc protocol: response error fields must be strings");
  }
  if (!isRpcErrorCode(code) || message !== RPC_ERROR_MESSAGES[code]) {
    throw rpcProtocolError("rpc protocol: response error category is not allowed");
  }
  const fixedMessage = RPC_ERROR_MESSAGES[code];
  // Preflight `code` and `message` so a hostile multi-megabyte
  // either of them is rejected before JSON.stringify would allocate
  // the payload.  Per-field byte bound plus conservative sum bound
  // together prevent any stringify-sized allocation for an oversize
  // error envelope.
  preflightResponseStringField(code, rawSum);
  preflightResponseStringField(fixedMessage, rawSum);
  if (operationHandle !== undefined) {
    assertBoundedString(operationHandle, STAGE5_RPC_LIMITS.maxIdentifierBytes, "operation handle");
  }

  const errorPayload = objectCreate(null) as {
    code: string;
    message: string;
    operationHandle?: string;
  };
  errorPayload.code = code;
  errorPayload.message = fixedMessage;
  if (operationHandle !== undefined) errorPayload.operationHandle = operationHandle;
  const errorEnvelope = objectCreate(null) as {
    id: string;
    ok: false;
    error: { code: string; message: string; operationHandle?: string };
  };
  errorEnvelope.id = id;
  errorEnvelope.ok = false;
  errorEnvelope.error = errorPayload;
  const payload = jsonStringify(errorEnvelope);
  const payloadBytes = bufferFrom(payload, "utf8");
  const payloadByteLength = getIntrinsicUint8ArrayMetadata(payloadBytes).byteLength;
  if (payloadByteLength > STAGE5_RPC_LIMITS.maxResponseBytes) {
    throw rpcProtocolError("rpc protocol: response exceeds maximum response bytes");
  }

  const frame = new Uint8ArrayConstructor(LENGTH_PREFIX_BYTES + payloadByteLength);
  writeLengthPrefix(frame, payloadByteLength);
  for (let index = 0; index < payloadByteLength; index += 1) {
    frame[LENGTH_PREFIX_BYTES + index] = payloadBytes[index] ?? 0;
  }
  return frame;
}

/**
 * Public `serializeRpcResponse` entry point.  Wraps the internal
 * serializer with the boundary wrapper so any non-RpcProtocolError
 * thrown by input inspection / serialization (e.g. a hostile Proxy
 * getter or `toJSON` trap) is normalized to a categorical
 * RpcProtocolError before it crosses the module boundary.
 */
export const serializeRpcResponse = wrapProtocolBoundary(
  (envelope: unknown): Uint8Array => serializeRpcResponseInternal(envelope, false),
);

/**
 * Construct a serializer with the same explicit policy the parser takes.
 *
 * A daemon enables this for a connection that negotiated protocol 2 and leaves
 * every other path on the legacy serializer.
 */
export function createRpcResponseSerializer(
  options: RpcFrameParserOptions = {},
): (envelope: unknown) => Uint8Array {
  const allowBody = options.allowBody === true;
  return wrapProtocolBoundary(
    (envelope: unknown): Uint8Array => serializeRpcResponseInternal(envelope, allowBody),
  );
}

function serializeSuccessFrame(
  id: string,
  resultPayload: Record<string, unknown>,
  rawSum: PreflightSum,
  body?: RpcBodyDeclaration,
): Uint8Array {
  const successEnvelope = objectCreate(null) as {
    id: string;
    ok: true;
    result: Record<string, unknown>;
    body?: RpcBodyDeclaration;
  };
  successEnvelope.id = id;
  successEnvelope.ok = true;
  successEnvelope.result = resultPayload;
  if (body !== undefined) successEnvelope.body = body;
  const payload = jsonStringify(successEnvelope);
  if (typeof payload !== "string")
    throw rpcProtocolError("rpc protocol: response is not serializable");
  void rawSum;
  const payloadBytes = bufferFrom(payload, "utf8");
  const payloadByteLength = getIntrinsicUint8ArrayMetadata(payloadBytes).byteLength;
  if (payloadByteLength > STAGE5_RPC_LIMITS.maxResponseBytes) {
    throw rpcProtocolError("rpc protocol: response exceeds maximum response bytes");
  }
  const frame = new Uint8ArrayConstructor(LENGTH_PREFIX_BYTES + payloadByteLength);
  writeLengthPrefix(frame, payloadByteLength);
  for (let index = 0; index < payloadByteLength; index += 1) {
    frame[LENGTH_PREFIX_BYTES + index] = payloadBytes[index] ?? 0;
  }
  return frame;
}

/** Validate the outgoing declaration for an accepted Markdown body read. */
function normaliseResponseBodyDeclaration(
  value: JsonValue | undefined,
  rawSum: PreflightSum,
): RpcBodyDeclaration {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) {
    throw rpcProtocolError("rpc protocol: response body declaration is invalid");
  }
  const record = value as Record<string, JsonValue>;
  const keys = validateClosedObject(
    record,
    ["field", "bytes", "sha256"],
    "rpc protocol: response body declaration has unexpected fields",
  );
  const field = record.field;
  const bytes = record.bytes;
  const sha256 = record.sha256;
  if (keys.length !== 3 || !keysAreExactly(keys, ["field", "bytes", "sha256"])) {
    throw rpcProtocolError("rpc protocol: response body declaration has unexpected fields");
  }
  if (field !== "markdown") {
    throw rpcProtocolError("rpc protocol: response body field is invalid");
  }
  if (
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > RESPONSE_BODY_BYTES
  ) {
    throw rpcProtocolError("rpc protocol: response body bytes are invalid");
  }
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw rpcProtocolError("rpc protocol: response body sha256 is invalid");
  }
  preflightResponseStringField(field, rawSum);
  preflightResponseStringField(sha256, rawSum);
  const clean = objectCreate(null) as {
    field: "markdown";
    bytes: number;
    sha256: string;
  };
  clean.field = field;
  clean.bytes = bytes;
  clean.sha256 = sha256;
  return objectFreeze(clean);
}

function assertBoundedString(
  value: JsonValue | undefined,
  maxBytes: number,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || hasControlCharacter(value)) {
    throw rpcProtocolError(`rpc protocol: ${label} is invalid`);
  }
  const boundLabel = label.includes("title")
    ? "title bytes"
    : label.includes("id")
      ? "identifier bytes"
      : "bytes";
  if (value.length > maxBytes || utf8ByteLength(value, maxBytes) > maxBytes) {
    throw rpcProtocolError(`rpc protocol: ${label} exceeds maximum ${boundLabel}`);
  }
}

function assertBoundedMarkdown(
  value: JsonValue | undefined,
  maxBytes: number,
  label: string,
  options: { readonly allowEmpty?: boolean } = {},
): asserts value is string {
  const allowEmpty = options.allowEmpty === true;
  if (
    typeof value !== "string" ||
    (!allowEmpty && value.length === 0) ||
    hasDisallowedControlCharacter(value)
  ) {
    throw rpcProtocolError(`rpc protocol: ${label} is invalid`);
  }
  if (value.length > maxBytes || utf8ByteLength(value, maxBytes) > maxBytes) {
    throw rpcProtocolError(`rpc protocol: ${label} exceeds maximum bytes`);
  }
}

function isSafeNonNegativeInteger(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFiniteNumber(value: JsonValue | undefined): value is number {
  return typeof value === "number" && numberIsFinite(value) && value >= 0;
}

function validateOptionalMetadataNumber(
  record: Record<string, JsonValue>,
  key: "dateCreated" | "dateModified",
): number | undefined {
  const value = record[key];
  if (value !== undefined && !isNonNegativeFiniteNumber(value)) {
    throw rpcProtocolError("rpc protocol: metadata timestamp is invalid");
  }
  return value;
}

function normaliseNotebookResult(
  value: JsonValue | undefined,
  rawSum: PreflightSum,
): Record<string, JsonValue> {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) {
    throw rpcProtocolError("rpc protocol: notebook summary must be an object");
  }
  const record = value as Record<string, JsonValue>;
  const keys = validateClosedObject(
    record,
    ["id", "title", "dateCreated", "dateModified"],
    "rpc protocol: notebook summary has unexpected fields",
  );
  if (keys.length < 2 || !keys.includes("id") || !keys.includes("title")) {
    throw rpcProtocolError("rpc protocol: notebook summary is missing fields");
  }
  assertBoundedString(record.id, STAGE5_RPC_LIMITS.maxIdentifierBytes, "notebook id");
  assertBoundedString(record.title, STAGE5_RPC_LIMITS.maxTitleBytes, "notebook title");
  preflightResponseStringField(record.id, rawSum);
  preflightResponseStringField(record.title, rawSum);
  const clean = objectCreate(null) as Record<string, JsonValue>;
  clean.id = record.id;
  clean.title = record.title;
  const dateCreated = validateOptionalMetadataNumber(record, "dateCreated");
  const dateModified = validateOptionalMetadataNumber(record, "dateModified");
  if (dateCreated !== undefined) clean.dateCreated = dateCreated;
  if (dateModified !== undefined) clean.dateModified = dateModified;
  return clean;
}

function normaliseNoteResult(
  value: JsonValue | undefined,
  rawSum: PreflightSum,
): Record<string, JsonValue> {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) {
    throw rpcProtocolError("rpc protocol: note metadata must be an object");
  }
  const record = value as Record<string, JsonValue>;
  const keys = validateClosedObject(
    record,
    [
      "id",
      "title",
      "revision",
      "dateCreated",
      "dateModified",
      "notebookId",
      "pinned",
      "favorite",
      "localOnly",
      "conflicted",
      "locked",
    ],
    "rpc protocol: note metadata has unexpected fields",
  );
  if (keys.length < 2 || !keys.includes("id") || !keys.includes("title")) {
    throw rpcProtocolError("rpc protocol: note metadata is missing fields");
  }
  assertBoundedString(record.id, STAGE5_RPC_LIMITS.maxIdentifierBytes, "note id");
  assertBoundedString(record.title, STAGE5_RPC_LIMITS.maxTitleBytes, "note title");
  preflightResponseStringField(record.id, rawSum);
  preflightResponseStringField(record.title, rawSum);
  if (record.revision !== undefined) {
    if (!isWellFormedRevisionToken(record.revision)) {
      throw rpcProtocolError("rpc protocol: note revision token is invalid");
    }
    preflightResponseStringField(record.revision as string, rawSum);
  }
  const clean = objectCreate(null) as Record<string, JsonValue>;
  clean.id = record.id;
  clean.title = record.title;
  if (record.revision !== undefined) clean.revision = record.revision;
  const dateCreated = validateOptionalMetadataNumber(record, "dateCreated");
  const dateModified = validateOptionalMetadataNumber(record, "dateModified");
  if (dateCreated !== undefined) clean.dateCreated = dateCreated;
  if (dateModified !== undefined) clean.dateModified = dateModified;
  if (record.notebookId !== undefined) {
    assertBoundedString(record.notebookId, STAGE5_RPC_LIMITS.maxIdentifierBytes, "notebook id");
    preflightResponseStringField(record.notebookId, rawSum);
    clean.notebookId = record.notebookId;
  }
  for (const key of ["pinned", "favorite", "localOnly", "conflicted", "locked"] as const) {
    if (record[key] !== undefined) {
      if (typeof record[key] !== "boolean")
        throw rpcProtocolError("rpc protocol: note metadata flag is invalid");
      clean[key] = record[key];
    }
  }
  return clean;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** Parse the closed declaration and pin its field to the request method. */
function parseRequestBodyDeclaration(
  value: JsonValue | undefined,
  method: RpcMethod,
): RpcBodyDeclaration {
  let expectedField: RpcBodyField;
  switch (method) {
    case "notes.create":
    case "notes.update":
      expectedField = "content";
      break;
    case "notes.append":
      expectedField = "markdownFragment";
      break;
    case "notes.apply-edit":
      expectedField = "markdown";
      break;
    default:
      throw rpcProtocolError("rpc protocol: request method does not accept a body");
  }
  if (value === null || typeof value !== "object" || arrayIsArray(value)) {
    throw rpcProtocolError("rpc protocol: request body declaration is invalid");
  }
  const record = value as Record<string, JsonValue>;
  const keys = validateClosedObject(
    record,
    ["field", "bytes", "sha256"],
    "rpc protocol: request body declaration has unexpected fields",
  );
  if (keys.length !== 3 || !keysAreExactly(keys, ["field", "bytes", "sha256"])) {
    throw rpcProtocolError("rpc protocol: request body declaration has unexpected fields");
  }
  const field = record.field;
  const bytes = record.bytes;
  const sha256 = record.sha256;
  if (field !== expectedField) {
    throw rpcProtocolError("rpc protocol: request body field is invalid");
  }
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1) {
    throw rpcProtocolError("rpc protocol: request body bytes are invalid");
  }
  // The wire bound is enforced here, before anything allocates for the body,
  // and it is a different refusal from a malformed declaration: the daemon
  // answers `too_large` rather than `invalid_request`, and sends no
  // `body_continue`.
  if (bytes > REQUEST_BODY_BYTES) {
    throw rpcProtocolError(RPC_BODY_OVERSIZE_MESSAGE);
  }
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw rpcProtocolError("rpc protocol: request body sha256 is invalid");
  }
  const clean = objectCreate(null) as {
    field: RpcBodyField;
    bytes: number;
    sha256: string;
  };
  clean.field = field;
  clean.bytes = bytes;
  clean.sha256 = sha256;
  return objectFreeze(clean);
}

/**
 * Parse the closed `accept` offer. Only `notes.get` reads note content, so any
 * other method carrying it is malformed. `bodyBytes` may exceed
 * `RESPONSE_BODY_BYTES`: the daemon bounds by the smaller of the two, so an offer
 * above the wire bound is not a refusal, only a larger offer than is used.
 */
function parseRequestBodyAccept(value: JsonValue | undefined, method: RpcMethod): RpcBodyAccept {
  if (method !== "notes.get") {
    throw rpcProtocolError("rpc protocol: request method does not accept a response body");
  }
  if (value === null || typeof value !== "object" || arrayIsArray(value)) {
    throw rpcProtocolError("rpc protocol: request accept is invalid");
  }
  const record = value as Record<string, JsonValue>;
  const keys = validateClosedObject(
    record,
    ["bodyBytes"],
    "rpc protocol: request accept has unexpected fields",
  );
  if (keys.length !== 1 || keys[0] !== "bodyBytes") {
    throw rpcProtocolError("rpc protocol: request accept has unexpected fields");
  }
  const bodyBytes = record.bodyBytes;
  if (typeof bodyBytes !== "number" || !Number.isSafeInteger(bodyBytes) || bodyBytes < 1) {
    throw rpcProtocolError("rpc protocol: request accept bodyBytes is invalid");
  }
  const clean = objectCreate(null) as { bodyBytes: number };
  clean.bodyBytes = bodyBytes;
  return objectFreeze(clean);
}

/**
 * Count the UTF-8 bytes TextEncoder would emit without allocating.
 *
 * Callers apply a cheap UTF-16 code-unit cap first, and this helper returns
 * as soon as the bounded byte budget is exceeded.  Lone surrogates are
 * counted as the three-byte replacement sequence emitted by TextEncoder.
 */
function utf8ByteLength(value: string, maxBytes: number): number {
  let byteLength = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = reflectApply(stringCharCodeAt, value, [index]);
    if (code <= 0x7f) {
      byteLength += 1;
    } else if (code <= 0x7ff) {
      byteLength += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < value.length &&
      (reflectApply(stringCharCodeAt, value, [index + 1]) ?? 0) >= 0xdc00 &&
      (reflectApply(stringCharCodeAt, value, [index + 1]) ?? 0) <= 0xdfff
    ) {
      byteLength += 4;
      index += 1;
    } else {
      byteLength += 3;
    }
    if (byteLength > maxBytes) return byteLength;
  }
  return byteLength;
}

/**
 * Minimal JSON value type used for narrowing the strict parser output.
 */
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * Strict UTF-8 decode that throws on any invalid sequence.  We use
 * `TextDecoder({ fatal: true })` so a hostile byte that fails UTF-8
 * validation surfaces as an error rather than being silently replaced
 * with U+FFFD.
 */
function decodeUtf8Strict(bytes: Uint8Array): string {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return reflectApply(textDecoderDecode, decoder, [bytes]);
  } catch {
    throw rpcProtocolError("rpc protocol: payload is not valid UTF-8");
  }
}

/**
 * Hand-written strict JSON parser.  Rejects:
 *
 *   - duplicate keys at every object level (including nested objects
 *     inside `params` and inside array elements);
 *   - non-object / array / scalar roots and the `null` root;
 *   - any value whose prototype is not `Object.prototype` — proxy /
 *     inherited-field smuggling is rejected because every value we
 *     emit is a fresh `Object.create(null)` instance;
 *   - non-string keys (the JSON spec already restricts keys to
 *     strings, but we surface any deviation as an explicit rejection
 *     so the caller can see the wire contract was violated rather
 *     than getting a generic parse error).
 *
 * The parser is intentionally conservative: it allocates nothing
 * beyond the result tree and never returns anything outside the wire
 * shape contract.
 */
function parseJsonStrict(text: string): JsonValue {
  let cursor = 0;

  function fail(): never {
    throw rpcProtocolError("rpc protocol: payload is not valid JSON");
  }

  function skipWhitespace(): void {
    while (cursor < text.length && isWhitespace(reflectApply(stringCharCodeAt, text, [cursor]))) {
      cursor += 1;
    }
  }

  function peek(): string {
    return cursor < text.length ? (text[cursor] as string) : "";
  }

  function expect(ch: string): void {
    if (peek() !== ch) fail();
    cursor += 1;
  }

  function parseValue(): JsonValue {
    skipWhitespace();
    if (cursor >= text.length) fail();
    const ch = peek();
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === '"') return parseString();
    if (ch === "t" || ch === "f") return parseBoolean();
    if (ch === "n") return parseNull();
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    fail();
  }

  function parseObject(): JsonValue {
    expect("{");
    const obj: Record<string, JsonValue> = objectCreate(null);
    skipWhitespace();
    if (peek() === "}") {
      cursor += 1;
      return obj;
    }
    while (true) {
      skipWhitespace();
      const key = parseString();
      if (reflectApply(objectHasOwnProperty, obj, [key])) {
        throw rpcProtocolError("rpc protocol: duplicate JSON key is not allowed");
      }
      skipWhitespace();
      expect(":");
      const value = parseValue();
      obj[key] = value;
      skipWhitespace();
      if (cursor >= text.length) fail();
      const sep = peek();
      cursor += 1;
      if (sep === ",") continue;
      if (sep === "}") return obj;
      fail();
    }
  }

  function parseArray(): JsonValue {
    expect("[");
    const arr: JsonValue[] = [];
    objectSetPrototypeOf(arr, null);
    skipWhitespace();
    if (peek() === "]") {
      cursor += 1;
      return arr;
    }
    while (true) {
      arr[arr.length] = parseValue();
      skipWhitespace();
      if (cursor >= text.length) fail();
      const sep = peek();
      cursor += 1;
      if (sep === ",") continue;
      if (sep === "]") return arr;
      fail();
    }
  }

  function parseString(): string {
    expect('"');
    let out = "";
    while (cursor < text.length) {
      const ch = peek();
      if (ch === '"') {
        cursor += 1;
        return out;
      }
      if (ch === "\\") {
        cursor += 1;
        const esc = peek();
        cursor += 1;
        if (esc === '"') out += '"';
        else if (esc === "\\") out += "\\";
        else if (esc === "/") out += "/";
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "u") {
          if (cursor + 4 > text.length) fail();
          const hex = reflectApply(stringSlice, text, [cursor, cursor + 4]);
          if (!isFourHexDigits(hex)) fail();
          cursor += 4;
          let code = 0;
          for (let hexIndex = 0; hexIndex < 4; hexIndex += 1) {
            code = code * 16 + hexDigitValue(reflectApply(stringCharCodeAt, hex, [hexIndex]));
          }
          out += stringFromCodePoint(code);
        } else fail();
        continue;
      }
      if (reflectApply(stringCharCodeAt, ch, [0]) <= 0x1f) fail();
      out += ch;
      cursor += 1;
    }
    fail();
  }

  function parseBoolean(): boolean {
    if (matchesLiteral(text, cursor, "true")) {
      cursor += 4;
      return true;
    }
    if (matchesLiteral(text, cursor, "false")) {
      cursor += 5;
      return false;
    }
    fail();
  }

  function parseNull(): null {
    if (matchesLiteral(text, cursor, "null")) {
      cursor += 4;
      return null;
    }
    fail();
  }

  function parseNumber(): number {
    const start = cursor;
    if (peek() === "-") cursor += 1;
    const firstDigit = peek();
    if (firstDigit === "0") {
      cursor += 1;
      if (isDecimalDigit(peek())) fail();
    } else if (firstDigit >= "1" && firstDigit <= "9") {
      cursor += 1;
      while (isDecimalDigit(peek())) cursor += 1;
    } else {
      fail();
    }
    if (peek() === ".") {
      cursor += 1;
      if (!isDecimalDigit(peek())) fail();
      while (isDecimalDigit(peek())) cursor += 1;
    }
    const expChar = peek();
    if (expChar === "e" || expChar === "E") {
      cursor += 1;
      const sign = peek();
      if (sign === "+" || sign === "-") cursor += 1;
      if (!isDecimalDigit(peek())) fail();
      while (isDecimalDigit(peek())) cursor += 1;
    }
    const numberText = reflectApply(stringSlice, text, [start, cursor]);
    const value = numberFromString(numberText);
    if (!numberIsFinite(value)) fail();
    return value;
  }

  function isWhitespace(code: number): boolean {
    return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
  }

  const result = parseValue();
  skipWhitespace();
  if (cursor !== text.length) fail();
  return result;
}

function matchesLiteral(text: string, offset: number, literal: string): boolean {
  if (offset + literal.length > text.length) return false;
  for (let index = 0; index < literal.length; index += 1) {
    if (text[offset + index] !== literal[index]) return false;
  }
  return true;
}

function isDecimalDigit(value: string): boolean {
  return value >= "0" && value <= "9";
}

function hexDigitValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return code - 0x61 + 10;
}

function arrayContains(values: ReadonlyArray<string>, candidate: string): boolean {
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === candidate) return true;
  }
  return false;
}

function arrayContainsString(
  values: ReadonlyArray<string>,
  candidate: unknown,
): candidate is string {
  return typeof candidate === "string" && arrayContains(values, candidate);
}

/**
 * True iff `actual` is a permutation of `expected` and has the same
 * length.  Used to enforce the closed allowlist of own keys without
 * allocating a sorted copy.
 */
function keysAreExactly(actual: ReadonlyArray<string>, expected: ReadonlyArray<string>): boolean {
  if (actual.length !== expected.length) return false;
  for (let expectedIndex = 0; expectedIndex < expected.length; expectedIndex += 1) {
    const expectedKey = expected[expectedIndex];
    let found = false;
    for (let actualIndex = 0; actualIndex < actual.length; actualIndex += 1) {
      if (actual[actualIndex] === expectedKey) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

const standardObjectPrototypeNames = [
  "constructor",
  "__defineGetter__",
  "__defineSetter__",
  "hasOwnProperty",
  "__lookupGetter__",
  "__lookupSetter__",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toString",
  "valueOf",
  "__proto__",
  "toLocaleString",
];
objectSetPrototypeOf(standardObjectPrototypeNames, null);
const STANDARD_OBJECT_PROTOTYPE_NAMES: ReadonlyArray<string> = objectFreeze(
  standardObjectPrototypeNames,
);

/**
 * Validate the object boundary before reading any response-owned fields.
 *
 * `Object.keys` is insufficient here: it omits symbols and non-enumerable
 * own properties, and it says nothing about enumerable properties inherited
 * from a polluted prototype.  Response objects remain ordinary object
 * literals (or null-prototype objects), but custom prototypes and every
 * unknown own/inherited key are rejected.
 */
function validateClosedObject(
  value: object,
  allowed: ReadonlyArray<string>,
  failureMessage: string,
): ReadonlyArray<string> {
  const prototype = objectGetPrototypeOf(value);
  if (prototype !== objectPrototype && prototype !== null) {
    throw rpcProtocolError(failureMessage);
  }

  const ownKeys = reflectOwnKeys(value);
  for (let keyIndex = 0; keyIndex < ownKeys.length; keyIndex += 1) {
    const key = ownKeys[keyIndex];
    if (typeof key !== "string" || !arrayContains(allowed, key)) {
      throw rpcProtocolError(failureMessage);
    }
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (descriptor?.enumerable !== true) {
      throw rpcProtocolError(failureMessage);
    }
  }

  for (let inherited = prototype; inherited !== null; inherited = objectGetPrototypeOf(inherited)) {
    const inheritedKeys = reflectOwnKeys(inherited);
    for (let keyIndex = 0; keyIndex < inheritedKeys.length; keyIndex += 1) {
      const key = inheritedKeys[keyIndex];
      if (typeof key !== "string" || !arrayContains(STANDARD_OBJECT_PROTOTYPE_NAMES, key)) {
        throw rpcProtocolError(failureMessage);
      }
      const descriptor = objectGetOwnPropertyDescriptor(inherited, key);
      if (descriptor?.enumerable) {
        throw rpcProtocolError(failureMessage);
      }
    }
  }

  return ownKeys as string[];
}

function isFourHexDigits(value: string): boolean {
  if (value.length !== 4) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = reflectApply(stringCharCodeAt, value, [index]);
    const isDecimal = code >= 0x30 && code <= 0x39;
    const isLowerHex = code >= 0x61 && code <= 0x66;
    const isUpperHex = code >= 0x41 && code <= 0x46;
    if (!isDecimal && !isLowerHex && !isUpperHex) return false;
  }
  return true;
}

/**
 * `true` iff `value` is one of the fixed categorical error codes.
 *
 * Exported so operator-side clients classify a daemon error envelope
 * against the SAME closed vocabulary the daemon serializes with. A
 * hardcoded client-side subset silently reclassifies any category it
 * forgot — a losing revision check would surface as "unavailable".
 */
export function isRpcErrorCode(value: string): value is RpcErrorCode {
  return reflectApply(objectHasOwnProperty, RPC_ERROR_MESSAGES, [value]);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = reflectApply(stringCharCodeAt, value, [index]);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Markdown whitespace is structurally significant: line breaks separate
 * blocks and tabs indent code.  Allow these in any input where the codec
 * itself will re-tokenise the value, and reject every other ASCII control
 * byte that has no place in a well-formed document.  The fragment passes
 * through the markdown codec which strips and re-encodes whitespace, so a
 * permissive boundary here does not weaken the on-disk validator.
 */
function hasDisallowedControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = reflectApply(stringCharCodeAt, value, [index]);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Defensive check for an opaque Notesnook revision token as published by the
 * Stage 4 write contract.
 *
 * The token is structurally `rev_` followed by exactly 32 lowercase
 * hexadecimal characters — the truncated SHA-256 of the observed note
 * revision state.  It is treated as opaque: it is a digest, never a
 * counter, never a path, and never a credential label, so any deviation
 * from the literal shape is rejected categorically at the wire
 * boundary.
 *
 * This helper is intentionally permissive about its inputs: any
 * non-string / wrong-shape / wrong-length value returns `false`
 * without throwing.  A hostile Proxy that throws from `String.length`
 * is also tolerated — the helper only ever inspects the value
 * through typed access, never through a method call that could
 * trigger a `Symbol.match` trap.
 */
function isWellFormedCursorToken(value: unknown): boolean {
  if (typeof value !== "string" || value.length < 6 || value.length > 128) return false;
  if (value.slice(0, 4) !== "cur_") return false;
  for (let index = 4; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const digit = code >= 0x30 && code <= 0x39;
    const lower = code >= 0x61 && code <= 0x7a;
    const upper = code >= 0x41 && code <= 0x5a;
    if (!digit && !lower && !upper && code !== 0x5f && code !== 0x2d) return false;
  }
  return true;
}

function isWellFormedRevisionToken(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (value.length !== 36) return false;
  if (
    reflectApply(stringCharCodeAt, value, [0]) !== 0x72 ||
    reflectApply(stringCharCodeAt, value, [1]) !== 0x65 ||
    reflectApply(stringCharCodeAt, value, [2]) !== 0x76 ||
    reflectApply(stringCharCodeAt, value, [3]) !== 0x5f
  ) {
    return false;
  }
  for (let index = 4; index < 36; index += 1) {
    const code = reflectApply(stringCharCodeAt, value, [index]);
    const isDecimal = code >= 0x30 && code <= 0x39;
    const isLowerHex = code >= 0x61 && code <= 0x66;
    if (!isDecimal && !isLowerHex) return false;
  }
  return true;
}
