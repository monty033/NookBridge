/**
 * Stage 4 — bounded local Notesnook mutation adapter.
 *
 * Implements `docs/stage-4-write-plan.md` §2/§3/§5:
 *
 *   - create / append / controlled update through an explicit,
 *     separately named `NotesnookWriteDatabase` structural seam;
 *   - revision guards that read the current state immediately before
 *     mutation, fail closed on stale revisions, and never choose a side;
 *   - categorical redaction — every Notesnook throw is rewritten to a
 *     chain-free {@link NotesnookWriteAdapterError} with a closed code
 *     set; note ids, bodies, canaries, causes, contexts, and upstream
 *     messages never cross the boundary;
 *   - hostile-getter / Proxy safety for every injected member;
 *   - explicit rejection of sync / delete / force / Vault escape hatches.
 *
 * Non-goals
 * ---------
 *
 *   - No raw Notesnook `Database`, `Notes`, `Content`, `Notebooks`,
 *     `Tags`, `Relations`, transport, storage, credential, or
 *     collection-mutator passthrough.  This module imports nothing from
 *     `@notesnook/*`; every mutation slot is a narrow function on the
 *     structural seam.
 *   - No delete, force-overwrite, Vault unlock/password, send/full sync,
 *     network call, or arbitrary core-method call.
 *   - No mutation that the contract did not authorise.  Every operation
 *     runs the contract plan first; only then does it touch the seam.
 *   - No widening of `NotesnookReadOnlyDatabase` or
 *     `NotesnookLiveDatabase`.  The write seam is a separate, explicitly
 *     named type so a future reader cannot accidentally widen the
 *     Stage 3 read-only boundary.
 *   - No remote-synchronisation claim.  `localCommitted` flips to `true`
 *     only after a successful local mutation; `remoteSynced` stays
 *     `false` and `pendingSync` stays `true` until a separate
 *     Stage 4 sync coordinator proves otherwise.
 */

import { Buffer } from "node:buffer";

import {
  NotesnookWriteContractError,
  STAGE4_WRITE_LIMITS,
  assertRevisionMatch,
  createRevisionToken,
  isNotesnookWriteContractError,
  planAppendNote,
  planCreateNote,
  planDeleteNote,
  planUpdateNote,
  type AppendNoteCommand,
  type CreateNoteCommand,
  type CreateNotePlan,
  type DeleteNoteCommand,
  type NotesnookRevisionState,
  type NotesnookRevisionToken,
  type NotesnookUpdatePatchField,
  type UpdateNoteCommand,
} from "./notesnook-write-contract.js";
import {
  DEFAULT_NOTESNOOK_LIST_KIND,
  assertSupportedConstructs,
  detectMarkdownConstructs,
  type NotesnookListKind,
} from "./notesnook-write-codec.js";
import {
  decodeNoteDocumentNative,
  hasNonemptyNativeTaskListTitle,
  serializeNoteDocumentNative,
} from "./note-document-native.js";
import {
  NOTE_DOCUMENT_MARKDOWN_HEADER,
  parseNoteDocumentMarkdown,
  serializeNoteDocumentMarkdown,
} from "./note-document-markdown.js";
import type { NoteBlock } from "./note-document.js";
import { classifyMarkdownVersionClaim } from "./note-document-version-claim.js";
import { noteHtmlReadonlyMarkdown } from "./note-html-readonly-markdown.js";
import { fitsResponsePreflight, STAGE5_RPC_LIMITS } from "../service/rpc-protocol.js";
import { ADMISSION_ROW_BYTES, NOTESNOOK_ROW_ADMISSION_BYTES } from "./size-limits.js";
import { syncRowBytes } from "./sync-row-bytes.js";
import {
  createNotesnookRecoveryMarker,
  type NotesnookRecoveryJournal,
  type NotesnookRecoveryStage,
} from "./notesnook-recovery-journal.js";

/**
 * The write-side half of the bridge's size contract.
 *
 * A row the read path will not accept must never reach storage. The codec's own
 * bound is an allocation guard, not an admission rule, and an injected codec is
 * free to ignore it — so every encoded row is measured here, after encoding and
 * before any mutator, against `ADMISSION_ROW_BYTES`. The shape issue #331
 * describes is a row that passes the codec's guard but exceeds the read
 * threshold: written, then refused when someone tries to open it. Measuring
 * against admission, which the registry keeps at or below the read threshold,
 * stops that row being written at all.
 *
 * The check is on the produced row, never on the caller's Markdown: escaping and
 * block tagging make the row larger, and by a ratio that depends on the shape of
 * the content, so an input-side check cannot decide this.
 *
 * Both ends matter, for different reasons. An empty row would be rejected by the
 * reader outright, so it is refused here rather than stored. An oversized row is
 * one this path must not create: admission is the rule for what may still be
 * written, and keeping it at or below the read threshold means a row this guard
 * admits is one the reader can open.
 *
 * The two conditions are different diagnoses, so they carry different codes: an
 * empty row is content we cannot represent, an oversized one is content too
 * large to store.
 */
function assertAdmittedRow(stored: NotesnookStoredContent): NotesnookStoredContent {
  // The codec is an injected seam. A return value that is not a stored content
  // is a codec fault, not a size fault, and it must not surface as a TypeError
  // from inside this guard.
  if (
    typeof stored !== "object" ||
    stored === null ||
    typeof (stored as { readonly data?: unknown }).data !== "string"
  ) {
    throw adapterError(
      "unsupported_content",
      "Notesnook write adapter: content encoding returned no stored content",
    );
  }
  if (stored.data.length === 0) {
    throw adapterError(
      "unsupported_content",
      "Notesnook write adapter: encoded content is empty and the bridge cannot read it back",
    );
  }
  if (Buffer.byteLength(stored.data, "utf8") > ADMISSION_ROW_BYTES) {
    throw adapterError(
      "too_large",
      "Notesnook write adapter: encoded content exceeds what the write path admits",
    );
  }
  return stored;
}

// ---------------------------------------------------------------------------
// P admission (batch-jam guard layers 1-2).
//
// `assertAdmittedRow` above measures `data` bytes. The server bound is on
// P — the serialized row — so every produced row is additionally measured
// here, before any mutator, against `NOTESNOOK_ROW_ADMISSION_BYTES` and
// the coordinator's pending-byte budget. At today's data bound neither
// check can bind (P ≤ ~6 × ADMISSION_ROW_BYTES ≪ the admission bound, and
// at most 64 pending markers × that P ≪ the budget), so no write outcome
// changes until the data bound rises.
//
// The row measured is a replica built from the fields this adapter
// actually knows: the existing row's id/noteId/type (or, for a create,
// core's 24-char generated-id width), the produced `data` in its stored
// form, and the note's `dateEdited`. Fields the seam does not carry take
// their writable-row values (`deleted`/`locked`/`localOnly` false — a
// locked or conflicted note is refused earlier — `conflicted`/`sessionId`/
// `dateResolved` null); timestamps are width-normalised 13-digit epoch
// milliseconds, which is all P depends on. No field is ever `undefined`:
// a present-undefined boolean would measure as `false` (S0 nit-2), so the
// replica measures the stored form by construction. The 4 KiB
// NOTESNOOK_ROW_GUARD_BYTES inside the admission bound covers the drift
// this replica cannot see (a stored `sessionId`/`dateResolved`, a
// `localOnly` tombstone it would overcount — the safe direction).
// ---------------------------------------------------------------------------

/** Context the admission replica needs beyond the produced content. */
export interface AdmissionSyncRowContext {
  readonly id: string;
  readonly noteId: string;
  readonly dateEdited: number;
}

/** Canonical 13-digit epoch-ms width used for replica timestamps. */
const ADMISSION_ROW_TIMESTAMP = 1_700_000_000_000;

/**
 * Core's generated ids are 24 hex chars (`createObjectId`, 8 + 10 + 6).
 * A create replica uses a placeholder of that width for the ids core has
 * not minted yet; only the width affects P.
 */
const CREATE_ADMISSION_ID = "000000000000000000000000";

/** The replica timestamp for a value: itself at 13-digit width, else canonical. */
function admissionTimestamp(value: number): number {
  return Number.isSafeInteger(value) && value >= 1_000_000_000_000 && value < 10_000_000_000_000
    ? value
    : ADMISSION_ROW_TIMESTAMP;
}

/**
 * The stored form of a produced `data` string. Core/SQLite storage turns
 * each lone surrogate into three U+FFFD codepoints (measured against the
 * pinned driver), so admission substitutes that sequence instead of
 * measuring the pre-storage JS string, whose JSON escape would
 * undercount pushed P by 3 bytes per lone surrogate (S0 nit-3). Valid
 * surrogate pairs are untouched.
 */
function storedFormSyncData(data: string): string {
  return data.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\ufffd\ufffd\ufffd",
  );
}

/**
 * Build the plugin-shaped replica row admission measures: the full
 * content-table field set in column order, with the produced content
 * substituted. Exported for tests.
 */
export function buildAdmissionSyncRow(
  stored: NotesnookStoredContent,
  context: AdmissionSyncRowContext,
): Record<string, unknown> {
  return {
    id: context.id,
    type: stored.type,
    dateModified: ADMISSION_ROW_TIMESTAMP,
    dateCreated: ADMISSION_ROW_TIMESTAMP,
    synced: false,
    deleted: false,
    noteId: context.noteId,
    data: storedFormSyncData(stored.data),
    locked: false,
    localOnly: false,
    conflicted: null,
    sessionId: null,
    dateEdited: admissionTimestamp(context.dateEdited),
    dateResolved: null,
  };
}

/** P of the admission replica for a produced row. Exported for tests. */
export function measureAdmissionSyncRow(
  stored: NotesnookStoredContent,
  context: AdmissionSyncRowContext,
): number {
  return syncRowBytes(buildAdmissionSyncRow(stored, context));
}

/**
 * Pending-byte budget seam handed to the adapter by production wiring
 * (the sync coordinator). Absent on legacy constructions, where layer 2
 * is not enforced; the composition/coordinator still record P in markers
 * whenever the adapter returns it.
 */
export interface NotesnookSyncRowBudgetSeam {
  readonly checkSyncRowCapacity: (candidate: {
    readonly syncRowBytes: number;
    readonly noteId?: string;
  }) => unknown;
}

// ---------------------------------------------------------------------------
// Markdown → stored-content codec seam.
//
// The pinned `@notesnook/core@8.1.3` runtime stores note content as a
// `ContentItem` with `type: "tiptap" | "html"`.  This adapter never
// concatenates raw Markdown into that slot; instead, every create /
// append / update path asks the injected codec to translate the
// application-layer Markdown into the stored representation the
// runtime already understands.  Tests inject a deterministic codec so
// the contract is auditable; production wires a Tiptap-safe codec.
//
// The contract is narrow:
//   - `encodeMarkdown(markdown)` → `{type, data}` for a fresh note
//   - `appendMarkdownToStoredContent({storedType, storedData, fragment})`
//     → `{type, data}` that preserves `storedData` and inserts exactly
//     one new fragment
// Any throw is normalised to `unsupported_content` so the categorical
// boundary stays closed.
// ---------------------------------------------------------------------------

export interface NotesnookStoredContent {
  readonly type: "tiptap" | "html";
  readonly data: string;
}

export interface NotesnookWriteMarkdownCodec {
  /**
   * Translate Markdown into the stored representation.  The optional
   * `listKind` selector picks between Notesnook's lightweight
   * `simple-checklist` HTML and the rich interactive `checklist`
   * HTML.  Omitting it preserves the existing default
   * (`simple-checklist`) so every caller that does not opt in still sees
   * the stored HTML shape it saw before the selector was introduced.
   */
  readonly encodeMarkdown: (
    markdown: string,
    listKind?: NotesnookListKind,
  ) => NotesnookStoredContent;
  /**
   * Append a freshly encoded Markdown fragment to an existing stored
   * document.  The optional `listKind` selector carries the same
   * intent as {@link NotesnookWriteMarkdownCodec.encodeMarkdown} and
   * is forwarded verbatim to the codec.
   */
  readonly appendMarkdownToStoredContent: (input: {
    readonly storedType: "tiptap" | "html";
    readonly storedData: string;
    readonly markdownFragment: string;
    readonly listKind?: NotesnookListKind;
  }) => NotesnookStoredContent;
}

// ---------------------------------------------------------------------------
// Mutator-only structural seam.
//
// This seam is SEPARATE from `NotesnookReadOnlyDatabase` and
// `NotesnookLiveDatabase`.  Production wiring opens a real Database,
// flattens it to the read-only shape for the Stage 3 adapter, and only
// then injects a separately-built write seam to this module.  The
// read-only boundary stays read-only.
// ---------------------------------------------------------------------------

/**
 * The narrow note fields a Stage 4 update may address, as observed on
 * the seam.  Locked / conflicted / content-type guards happen at the
 * adapter boundary; the seam returns the closed metadata shape.
 */
export interface NotesnookWriteNoteMetadata {
  readonly id: string;
  readonly title: string;
  readonly contentId?: string;
  readonly notebookId?: string;
  readonly pinned: boolean;
  readonly favorite: boolean;
  readonly conflicted: boolean;
  readonly locked: boolean;
  /**
   * True when the note names a content row this database does not hold yet, so
   * the local copy is incomplete.  Writes refuse rather than act on a note whose
   * body has not synced.
   */
  readonly contentUnavailable?: boolean;
  readonly dateEdited: number;
  readonly tags?: readonly string[];
}

/**
 * The narrow stored-content shape a Stage 4 append / update reads.
 * Body content stays in the seam; the adapter never widens it.
 *
 * `locked` carries the stored content record's own lock evidence and
 * nothing else.  It is one lock signal, not the authority: core stores a Vault
 * lock as a `vault → note` relation, so the decision lives on the note
 * projection (`NotesnookWriteNoteMetadata.locked`), which folds in the
 * note marker, this record's marker and the incoming link.  Gating a
 * write on this field alone would let an unlocked content record sit on
 * a note the vault has linked.
 */
export interface NotesnookWriteStoredContent {
  readonly id: string;
  readonly noteId: string;
  readonly type: "tiptap" | "html";
  readonly data: string;
  readonly locked?: boolean;
}

/**
 * The bounded structural seam consumed by the Stage 4 write adapter.
 *
 * The seam is MUTATOR-ONLY.  There is no `sync`, no `delete`, no
 * `force`, no `vaultUnlock`, no raw `database`, no generic collection
 * accessor, no arbitrary-method passthrough.  Every member below is
 * the smallest surface the contract needs and every other member is
 * rejected during validation.
 *
 * `add`, `update`, `relation*`, `tag*`, and `notebook*` slot names are
 * the closed shapes upstream `@notesnook/core@8.1.3` exposes for the
 * pinned create/append/update workflow; the adapter never exposes them
 * to Hermes as a generic method surface.
 */
export interface NotesnookWriteDatabase {
  readonly note: (id: string) => Promise<NotesnookWriteNoteMetadata | undefined>;
  readonly contentFindByNoteId: (
    noteId: string,
  ) => Promise<NotesnookWriteStoredContent | undefined>;
  /**
   * Pure by-id content read (`content.collection.get`): the raw stored row,
   * without core's `preProcess`.  Optional; without it a write falls back to
   * `contentFindByNoteId`, which rewrites id-less rows on read (issue #366).
   */
  readonly contentGetById?: (
    contentId: string,
    noteId: string,
  ) => Promise<NotesnookWriteStoredContent | undefined>;
  readonly notesAdd: (input: {
    readonly title: string;
    readonly content: NotesnookStoredContent;
  }) => Promise<string>;
  readonly notesUpdate: (ids: readonly string[], partial: Record<string, unknown>) => Promise<void>;
  readonly notesDelete?: (id: string) => Promise<void>;
  readonly notesTouch: (ids: readonly string[], dateEdited: number) => Promise<void>;
  readonly contentAdd: (partial: Record<string, unknown>) => Promise<string>;
  readonly contentUpdateByNoteId: (
    partial: Record<string, unknown>,
    ...ids: string[]
  ) => Promise<void>;
  readonly notebookExists: (id: string) => Promise<boolean>;
  readonly notebookNotes: (id: string) => Promise<readonly string[]>;
  readonly notebookAddNote: (notebookId: string, noteId: string) => Promise<void>;
  readonly notebookRemoveNote: (notebookId: string, noteId: string) => Promise<void>;
  readonly tagExists: (id: string) => Promise<boolean>;
  readonly tagAdd: (input: { readonly title: string }) => Promise<string>;
  readonly relationAdd: (input: {
    readonly fromId: string;
    readonly toId: string;
    readonly type: string;
  }) => Promise<void>;
  readonly relationRemove: (input: {
    readonly fromId: string;
    readonly toId: string;
    readonly type: string;
  }) => Promise<void>;
  readonly relationListForNote: (
    noteId: string,
  ) => Promise<ReadonlyArray<{ readonly toId: string; readonly type: string }>>;
}

export type NotesnookWriteDatabaseSource = NotesnookWriteDatabase | (() => NotesnookWriteDatabase);

export interface NotesnookWriteAdapterOptions {
  readonly source: NotesnookWriteDatabaseSource;
  readonly codec: NotesnookWriteMarkdownCodec;
  /** Optional encrypted metadata journal for compensation failures. */
  readonly recoveryJournal?: NotesnookRecoveryJournal;
  /**
   * Optional pending-byte budget seam (batch-jam guard layer 2). When
   * present, a produced row whose P would push the deduped pending total
   * over budget is refused `sync_required` before any mutator runs.
   * Absent on legacy constructions; production wiring supplies the
   * coordinator's `checkSyncRowCapacity`.
   */
  readonly syncRowBudget?: NotesnookSyncRowBudgetSeam;
}

// ---------------------------------------------------------------------------
// Result shapes — every successful write reports a stable local outcome.
// `remoteSynced` is always `false`; `pendingSync` is always `true` until
// a separate coordinator proves otherwise.
// ---------------------------------------------------------------------------

interface WriteOutcomeFlags {
  readonly localCommitted: true;
  readonly remoteSynced: false;
  readonly pendingSync: true;
}

export interface CreateNoteResult extends WriteOutcomeFlags {
  readonly operation: "create";
  readonly id: string;
  readonly titleBytes: number;
  readonly contentBytes: number;
  /**
   * P of the produced content row, for coordinator pending-byte
   * accounting. Internal metadata: the composition strips it before
   * relaying a result to any caller.
   */
  readonly syncRowBytes?: number;
}

export interface AppendNoteResult extends WriteOutcomeFlags {
  readonly operation: "append";
  readonly id: string;
  readonly contentBytes: number;
  /** See {@link CreateNoteResult.syncRowBytes}. */
  readonly syncRowBytes?: number;
}

export interface UpdateNoteResult extends WriteOutcomeFlags {
  readonly operation: "update";
  readonly id: string;
  readonly appliedFields: readonly NotesnookUpdatePatchField[];
  readonly contentBytes?: number;
  /**
   * See {@link CreateNoteResult.syncRowBytes}. Present only when the
   * update produced (or rewrote verbatim) a content row.
   */
  readonly syncRowBytes?: number;
}

export interface DeleteNoteResult extends WriteOutcomeFlags {
  readonly operation: "delete";
  readonly id: string;
}

// ---------------------------------------------------------------------------
// Adapter.
// ---------------------------------------------------------------------------

export class NotesnookWriteAdapter {
  readonly #database: NotesnookWriteDatabase;
  readonly #codec: NotesnookWriteMarkdownCodec;
  readonly #recoveryJournal: NotesnookRecoveryJournal | undefined;
  readonly #syncRowBudget: NotesnookSyncRowBudgetSeam | undefined;

  constructor(options: NotesnookWriteAdapterOptions) {
    this.#database = resolveWriteDatabase(options.source);
    this.#codec = resolveCodec(options.codec);
    this.#recoveryJournal = resolveRecoveryJournal(options.recoveryJournal);
    this.#syncRowBudget = resolveSyncRowBudget(options.syncRowBudget);
    Object.freeze(this);
  }

  /**
   * Create a note from the published `CreateNoteCommand`.  Title,
   * content, optional notebook membership, and optional tag relations
   * are the only fields the contract accepts.  Tag relations are
   * created through the bounded `relationAdd` slot, never through a
   * generic collection mutator.
   */
  async createNote(command: CreateNoteCommand): Promise<CreateNoteResult> {
    // Step 1 — pure contract plan.  This module imports the existing
    // pure slice so every input field is re-validated against the
    // closed set, including hostile-getter defence.  Nothing the
    // adapter does can bypass that boundary.
    const snapshot = snapshotCreateCommand(command);
    const plan = planCreateNote(snapshot);
    const titleBytes = Buffer.byteLength(plan.title, "utf8");

    // Step 2 — notebook membership is allowlisted and explicit.  We
    // confirm the notebook exists before we set up the create path;
    // this fails closed with `invalid_input` if the id references
    // something the seam does not know about.
    if (plan.notebookId !== undefined) {
      const exists = await this.#safe("notebookExists", () =>
        this.#database.notebookExists(plan.notebookId as string),
      );
      if (exists !== true) {
        throw adapterError(
          "invalid_input",
          "Notesnook write adapter: notebook reference is not recognised",
        );
      }
    }

    // Validate every desired tag before encoding or mutating.  This is
    // the create transaction's preflight boundary: an unknown tag must
    // not leave a note behind after `notesAdd` succeeds.
    if (plan.tags !== undefined) {
      await this.#validateTags(plan.tags);
    }

    // Step 2.5 — versioned-document dispatch.  The exact canonical v1 header
    // goes through the strict parser and the native serializer; every other
    // reserved-version claim (unknown, malformed, noncanonical, or one the
    // classifier cannot prove claim-free) is refused.  Neither ever reaches
    // the legacy codec.  All of this runs before any mutator.
    let encoded: NotesnookStoredContent;
    if (snapshot.content.startsWith(NOTE_DOCUMENT_MARKDOWN_HEADER)) {
      encoded = encodeVersionedCreate(snapshot.content, plan);
    } else if (classifyMarkdownVersionClaim(snapshot.content) !== "claim-free") {
      throw adapterError(
        "unsupported_content",
        "Notesnook write adapter: unsupported content format",
      );
    } else {
      // Step 2.6 — fidelity gate for claim-free (legacy) Markdown.  Refuse
      // constructs the codec cannot round-trip (Astra finding P1-7).  The
      // throw is normalised to `unsupported_content` so the categorical
      // boundary stays closed.  Runs before any mutator so the unsupported
      // construct is never silently downgraded to a paragraph.
      try {
        assertSupportedConstructs(snapshot.content, STAGE4_WRITE_LIMITS.maxContentBytes);
      } catch {
        throw adapterError(
          "unsupported_content",
          "Notesnook write adapter: create content uses an unsupported construct",
        );
      }

      // Step 3 — translate Markdown to the stored representation via the
      // injected codec.  Any throw is normalised to `unsupported_content`.
      // The contract only stores byte counts here; the raw Markdown is
      // never concatenated into the stored content slot.  `listKind` is
      // forwarded verbatim from the plan so the codec picks the requested
      // intent; a malformed value has already been rewritten to
      // `invalid_input` by the contract plan.
      encoded = this.#encodeMarkdown(snapshot.content, plan.listKind);
    }

    // Layer-1 P admission and the layer-2 pending-budget check, on the
    // emitted row before `notesAdd`. A create has no candidate note id
    // yet, so the budget check charges it as a new note.
    const syncRowBytesValue = this.#assertAdmittedSyncRow(encoded, {
      id: CREATE_ADMISSION_ID,
      noteId: CREATE_ADMISSION_ID,
      dateEdited: Date.now(),
    });

    // Step 4 — perform the local mutation.  We catch every upstream
    // throw and rewrite it to a categorical failure.  The adapter
    // claims `localCommitted: true` ONLY after `notesAdd` resolves.
    let id: string;
    try {
      id = await this.#safe("notesAdd", () =>
        this.#database.notesAdd({ title: plan.title, content: encoded }),
      );
    } catch {
      throw adapterError("sync_failed", "Notesnook write adapter: create failed");
    }

    let notebookAttached = false;
    if (plan.notebookId !== undefined) {
      try {
        await this.#safe("notebookAddNote", () =>
          this.#database.notebookAddNote(plan.notebookId as string, id),
        );
        notebookAttached = true;
      } catch {
        if (!(await this.#compensateCreatedNote(id, plan.notebookId, notebookAttached, []))) {
          this.#recordRecovery("create", id, "create-notebook-attach");
        }
        throw adapterError("sync_failed", "Notesnook write adapter: create notebook attach failed");
      }
    }

    const addedTags: string[] = [];
    if (plan.tags && plan.tags.length > 0) {
      for (const tagId of plan.tags) {
        try {
          await this.#safe("relationAdd", () =>
            this.#database.relationAdd({ fromId: id, toId: tagId, type: "tag" }),
          );
          addedTags.push(tagId);
        } catch {
          if (
            !(await this.#compensateCreatedNote(id, plan.notebookId, notebookAttached, addedTags))
          ) {
            this.#recordRecovery("create", id, "create-tag-relation");
          }
          throw adapterError("sync_failed", "Notesnook write adapter: create tag relation failed");
        }
      }
    }

    return Object.freeze({
      operation: "create" as const,
      id,
      titleBytes,
      contentBytes: plan.contentBytes,
      syncRowBytes: syncRowBytesValue,
      localCommitted: true as const,
      remoteSynced: false as const,
      pendingSync: true as const,
    });
  }

  /**
   * Append one Markdown fragment to an existing note.
   *
   * Re-reads the current note and content immediately before any
   * mutation, derives the current revision token from the freshly
   * observed state, and compares it to `expectedRevision` through
   * the pure contract guard.  A mismatch fails closed with
   * `stale_revision` BEFORE any mutator fires.
   *
   * Locked notes fail with `vault_locked`.  Conflicted notes fail
   * with `conflict`.  Codec throws are normalised to
   * `unsupported_content`.  The raw Markdown is never concatenated
   * into the stored content slot; only the codec output is written.
   */
  async appendNote(command: AppendNoteCommand): Promise<AppendNoteResult> {
    const snapshot = snapshotAppendCommand(command);
    const plan = planAppendNote(snapshot);

    // Re-read immediately before mutation; a hostile getter on the
    // stored note is normalised to `invalid_input` and never reaches
    // the caller.
    const observed = await this.#readNoteFreshly(plan.id);
    this.#assertCanWrite(observed, plan.expectedRevision);

    // Read the current stored content.  The pinned runtime stores it
    // as either HTML or Tiptap; only HTML has a safe direct append
    // primitive in the injected codec, so we route every other case
    // through the codec seam which may itself refuse.  Raw by id first:
    // an over-bound id-less row is refused without core's rewrite.
    const stored = await this.#readStoredContentForWrite(observed);
    if (stored === undefined) {
      throw adapterError(
        "unsupported_content",
        "Notesnook write adapter: stored content is not available",
      );
    }

    // Fidelity gate.  Refuse Markdown constructs the codec cannot
    // round-trip before any mutator fires (Astra finding P1-7).
    try {
      assertSupportedConstructs(snapshot.markdownFragment, STAGE4_WRITE_LIMITS.maxFragmentBytes);
    } catch {
      throw adapterError(
        "unsupported_content",
        "Notesnook write adapter: append fragment uses an unsupported construct",
      );
    }

    let next: NotesnookStoredContent;
    try {
      next = this.#codec.appendMarkdownToStoredContent({
        storedType: stored.type,
        storedData: stored.data,
        markdownFragment: snapshot.markdownFragment,
        // Forward the resolved listKind from the contract plan so the
        // codec emits the requested intent.  A malformed value has
        // already been rewritten to `invalid_input` by the contract
        // plan; the codec itself refuses `undefined` defaults to
        // `simple-checklist`.
        listKind: plan.listKind,
      });
    } catch {
      throw adapterError(
        "unsupported_content",
        "Notesnook write adapter: stored content cannot accept a Markdown append",
      );
    }
    // The fragment is bounded by the contract; the composed row is what lands in
    // storage, and appending grows it past the admission rule long before any
    // single fragment is refused.
    next = assertAdmittedRow(next);
    // P of the composed row (never the fragment alone), checked against
    // the pending budget as a replacement of this note's current charge.
    const syncRowBytesValue = this.#assertAdmittedSyncRow(next, {
      id: stored.id,
      noteId: stored.noteId,
      dateEdited: observed.dateEdited,
      budgetNoteId: plan.id,
    });

    // Order matters.  The pinned `@notesnook/core@8.1.3` Content
    // collection does not bump the parent note's `dateEdited` when a
    // content row is replaced through `Content.updateByNoteId`, so an
    // append has to advance the note itself; without that a follow-up
    // read returns the pre-append revision token and the concurrency
    // gate cannot fire.
    //
    // The touch goes first because it is the step that changes nothing
    // but a timestamp.  Writing content first means any later failure
    // leaves the appended body committed under the previous revision,
    // and undoing that would rewrite the content row — a second write
    // that marks the row unsynced even though the body is back where it
    // started.  Touching first means a failed content write can restore
    // the timestamp exactly, leaving no trace.
    //
    // The order is not what keeps a reader from seeing the gap between
    // the two writes: a reader that looked in between would still see a new
    // revision over the old body.  That safety comes from the shared lock
    // note snapshot reads take (`withSharedMutex`), which this call runs
    // under whenever the composition was built with a `database`.
    //
    // It lands strictly after the observed value rather than at
    // `Date.now()`: a wall clock that has not advanced past the note's
    // own `dateEdited` would otherwise leave the previous revision token
    // valid, which is the same defect the update path carries a fix for.
    const written = Math.max(Date.now(), observed.dateEdited + 1);
    try {
      await this.#safe("notesTouch", () => this.#database.notesTouch([plan.id], written));
    } catch {
      throw adapterError(
        "sync_failed",
        "Notesnook write adapter: append failed to bump note dateEdited",
      );
    }

    try {
      await this.#safe("contentUpdateByNoteId", () =>
        this.#database.contentUpdateByNoteId({ type: next.type, data: next.data }, plan.id),
      );
    } catch {
      // Nothing was written yet, so the inverse is the timestamp alone.
      // Failing to restore it leaves a note whose revision moved with no
      // content change behind it; that is recorded rather than reported
      // as a clean failure.
      //
      // The restore is conditional.  Without a `database` the composition
      // does not serialise this call, so another writer may have moved the
      // note since the touch; putting the old timestamp back over theirs
      // would silently revert their revision.  Only a note still carrying
      // the value this call wrote is restored.  Anything else, including a
      // note that cannot be re-read, is recorded instead of guessed at.
      try {
        const current = await this.#readNoteFreshly(plan.id);
        if (current.dateEdited !== written) {
          throw adapterError("sync_failed", "Notesnook write adapter: note moved after the touch");
        }
        await this.#safe("notesTouch", () =>
          this.#database.notesTouch([plan.id], observed.dateEdited),
        );
      } catch {
        this.#recordRecovery("append", plan.id, "append-date");
      }
      throw adapterError("sync_failed", "Notesnook write adapter: append failed");
    }

    return Object.freeze({
      operation: "append" as const,
      id: plan.id,
      contentBytes: plan.fragmentBytes,
      syncRowBytes: syncRowBytesValue,
      localCommitted: true as const,
      remoteSynced: false as const,
      pendingSync: true as const,
    });
  }

  /**
   * Apply an allowlisted patch to an existing note.  Re-reads the
   * note immediately before mutation and derives the current revision
   * token from the freshly observed state.  Fields outside the
   * patch are never touched.
   *
   * Compensation slice
   * -------------------
   *
   * The update path is a multi-step saga: a single
   * `updateNote` call may issue `notesUpdate`, `notebookAddNote`,
   * `relationRemove`/`relationAdd`, `contentUpdateByNoteId`, and
   * `notesTouch` mutators in sequence.  When a forward mutator
   * fails after one or more earlier mutators have already applied,
   * the saga MUST leave the note either at its pre-mutation state
   * (compensation succeeded) or marked as a bounded recovery entry
   * (one of the inverse mutators also failed).  A successful
   * `updateNote` must never claim `localCommitted: true` when the
   * note is partially mutated; an unsuccessful `updateNote` must
   * never leave a phantom partial state behind without a recovery
   * marker.
   *
   * The slice is deliberately bounded: it uses ONLY the existing
   * mutator slots on the {@link NotesnookWriteDatabase} seam, so
   * the inverse path is symmetric with the forward path and no new
   * low-level storage adapter or Kysely/SQL is introduced.  The
   * recovery journal continues to record the bounded
   * `{operation, noteId, stage}` shape; the only addition is that
   * the update saga now also records `update-metadata`,
   * `update-tags`, and `update-content` markers when its own
   * inverse mutators fail to complete the rollback.  The journal
   * type already includes those stages.
   */
  async updateNote(command: UpdateNoteCommand): Promise<UpdateNoteResult> {
    const snapshot = snapshotUpdateCommand(command);
    const plan = planUpdateNote(snapshot);
    if (plan.patchFields.length === 1 && plan.patchFields[0] === "listKind") {
      throw adapterError(
        "invalid_input",
        "Notesnook write adapter: listKind requires a content update",
      );
    }

    // Re-read immediately before mutation.
    const observed = await this.#readNoteFreshly(plan.id);
    this.#assertCanWrite(observed, plan.expectedRevision);

    const patch = snapshot.patch;

    // Step A — metadata fields.  Every field is explicitly allowlisted.
    const metadataFields: NotesnookUpdatePatchField[] = [];
    let contentBytes: number | undefined;
    let syncRowBytesValue: number | undefined;

    for (const field of plan.patchFields) {
      // `content` has its own mutator below. `listKind` is a codec intent,
      // not a note attribute: forwarding it would issue a notes update with
      // an empty partial, which the database rejects (surfacing as sync_failed).
      if (field === "content" || field === "listKind") continue;
      metadataFields.push(field);
    }

    // Complete all read-only validation before the first mutator.  In
    // particular, every desired tag is checked before notesUpdate or
    // relationRemove can change the note.
    if (patch.tags !== undefined) {
      await this.#validateTags(patch.tags ?? []);
    }

    // Capture the pre-mutation stored content so the content compensation
    // can restore it after a failed forward write.  This is read-only —
    // the forward content mutator uses the freshly-encoded representation.
    let preStoredContent: NotesnookStoredContent | undefined;
    let preparedContent: NotesnookStoredContent | undefined;
    if (plan.patchFields.includes("content")) {
      // Raw by id first: an over-bound id-less row is refused below without
      // core's rewrite-and-persist.
      const stored = await this.#readStoredContentForWrite(observed);
      if (stored === undefined) {
        throw adapterError(
          "unsupported_content",
          "Notesnook write adapter: stored content is not available",
        );
      }
      // Admission-replica context for every produced-row branch below:
      // the existing row's identity, this note as the budget candidate.
      const admissionContext = {
        id: stored.id,
        noteId: stored.noteId,
        dateEdited: observed.dateEdited,
        budgetNoteId: plan.id,
      };
      const binding = {
        noteId: plan.id,
        revision: createRevisionToken({ id: observed.id, dateEdited: observed.dateEdited }),
      };
      // Write-side size gate, restoring the base (6785bac) behaviour the
      // 1 MiB read-bound raise removed: every decode/render of the stored
      // row below is main-thread work, and at base a row over
      // ADMISSION_ROW_BYTES refused fast at the old decode/token caps
      // before any of it ran. The gate uses this path's own bound —
      // admission, the largest row this path may ever have produced —
      // which today equals the pre-step 262,144 read bound the operator
      // gates use, and rises with admission if that ever moves.
      //
      // Whitespace-only rows are exempt only on the legacy branch, where
      // base skipped the stored decode entirely (its `trim() !== ""`
      // guard) and committed the replacement. On the versioned and
      // headerless branches base trusted-decoded the row and refused
      // `too_large` at the document byte bound, so a whitespace row
      // over the gate with such a claim takes the same refusal here,
      // before any decode. One subclass differs: a claim that matches
      // only the frontmatter regex (not byte-identical to the exact
      // header) never reached that decode at base — the versioned
      // branch throws its pre-decode "unsupported format" first, which
      // is `unsupported_content`. Above the gate the refusal therefore
      // mirrors base branch-for-branch, derived from the same
      // predicates the branches below use so the two cannot drift:
      // `too_large` only for an exact-header or headerless claim on a
      // string row, `unsupported_content` for regex-only frontmatter
      // claims and everywhere else (a non-string row has no byte bound
      // to exceed). A caller-supplied native envelope
      // (`plan.storedContent`) skips the decode block below exactly as
      // it did at base, where that decode's failure was caught and
      // unused by the verbatim branch.
      const gateContent = typeof patch.content === "string" ? patch.content : "";
      const exactHeaderClaim = gateContent.startsWith(NOTE_DOCUMENT_MARKDOWN_HEADER);
      const claimsVersioned =
        exactHeaderClaim ||
        /^---[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*nookbridge-format\b/i.test(gateContent);
      const headerlessVersioned =
        !claimsVersioned &&
        (headerlessVersionedCandidates(gateContent).length > 0 ||
          HEADERLESS_DIRECTIVE.test(gateContent));
      const versionedClaim = claimsVersioned || headerlessVersioned;
      const tooLargeClaim = exactHeaderClaim || headerlessVersioned;
      const overStoredGate =
        typeof stored.data !== "string" ||
        (Buffer.byteLength(stored.data, "utf8") > ADMISSION_ROW_BYTES &&
          (stored.data.trim() !== "" || versionedClaim));
      if (overStoredGate && plan.storedContent === undefined) {
        if (typeof stored.data === "string" && tooLargeClaim) {
          throw adapterError(
            "too_large",
            "Notesnook write adapter: native document exceeds the document byte bound",
          );
        }
        throw adapterError(
          "unsupported_content",
          "Notesnook write adapter: cannot safely inspect stored content",
        );
      }
      // `plan.listKind` is set only when the caller named one explicitly.
      // Otherwise the effective intent is the list kind already stored in
      // the note: a content-only edit must not silently rewrite a
      // `task-list` as `simple-checklist` (or the reverse).  A note with no
      // readable list falls back to the published default; the codec only
      // emits a wrapper when the NEW body actually contains list items.
      let effectiveListKind = plan.listKind;
      let currentListKinds: ReadonlySet<NotesnookListKind> = new Set();
      let soleCurrentListKind: NotesnookListKind | undefined;
      let currentVersionedMarkdown: string | undefined;
      if (!overStoredGate) {
        try {
          const current = decodeNoteDocumentNative(
            { type: stored.type, data: stored.data },
            binding,
          );
          currentListKinds = collectTaskListKinds(current.document.blocks);
          soleCurrentListKind = currentListKinds.size === 1 ? [...currentListKinds][0] : undefined;
          if (effectiveListKind === undefined) {
            effectiveListKind = soleCurrentListKind;
          }
          // The exact body `notes.get` projects for a headerless echo.  Built
          // once so the update can be proven byte-identical instead of being
          // re-encoded through a writer with a different HTML shape.
          currentVersionedMarkdown = serializeNoteDocumentMarkdown(current.document);
        } catch {
          // A malformed or non-native preimage has no readable kind or exact
          // projection.  The strict legacy checks below still run before any
          // mutation.
        }
      }
      // Preserve the pre-existing codec contract for a note that has no
      // list: the published default is the intent for any list the NEW
      // body introduces.  A non-list body never gains a wrapper because
      // the codec only wraps task-list lines.
      if (effectiveListKind === undefined) {
        effectiveListKind = DEFAULT_NOTESNOOK_LIST_KIND;
      }
      if (plan.storedContent !== undefined) {
        // Native path.  The caller already decoded the stored document,
        // applied the editor's Markdown, and re-encoded it so untouched
        // opaque subtrees survive byte-for-byte.  Re-running the Markdown
        // codec here would destroy them, so the envelope is written
        // verbatim and re-pinned to the note's existing slot type.  The
        // production caller encodes through the native serializer, whose
        // fresh runs already carry block ids (issue #366).
        // Verbatim, but not unmeasured: this envelope is supplied by the
        // caller, so it is the one content channel the codec never sees.
        preparedContent = assertAdmittedRow({
          type: stored.type,
          data: plan.storedContent.data,
        });
        syncRowBytesValue = this.#assertAdmittedSyncRow(preparedContent, admissionContext);
        contentBytes = Buffer.byteLength(preparedContent.data, "utf8");
      } else {
        const newContent = patch.content as string;
        contentBytes = Buffer.byteLength(newContent, "utf8");
        // `notes.get` may have to return an unversioned, read-only Markdown
        // approximation when the native document cannot be represented by
        // the versioned editor format. Establish an exact echo before
        // interpreting any format claim, retaining the stored document
        // byte-for-byte for that no-op update.  An explicit listKind is a
        // request to re-encode, so it must not take the byte-preserving echo
        // path.
        let isReadOnlyProjectionEcho = false;
        if (plan.listKind === undefined) {
          try {
            isReadOnlyProjectionEcho = newContent === noteHtmlReadonlyMarkdown(stored.data);
          } catch {
            // The fallback projection can reject oversized or malformed input.
            // Continue through the existing strict content checks in that case.
          }
        }
        const headerlessEcho =
          !isReadOnlyProjectionEcho &&
          plan.listKind === undefined &&
          currentVersionedMarkdown !== undefined
            ? headerlessVersionedEcho(newContent, currentVersionedMarkdown)
            : null;
        if (headerlessEcho === "trimmed") {
          // The exact body is only truncated by its final newline.  Writing
          // the legacy encoding would change the stored shape, and silently
          // adding a newline would not return the body the caller sent.
          //
          // This stays `unsupported_content`: a dedicated code would have to
          // be threaded through the closed RPC/MCP/CLI vocabulary for one
          // narrow refusal, and `invalid_input` would conflate a canonical
          // body rejection with command-shape validation.
          throw adapterError(
            "unsupported_content",
            "Notesnook write adapter: versioned body is not byte-identical",
          );
        }
        const claimsVersionedFormat =
          !isReadOnlyProjectionEcho &&
          headerlessEcho === null &&
          (newContent.startsWith(NOTE_DOCUMENT_MARKDOWN_HEADER) ||
            /^---[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*nookbridge-format\b/i.test(newContent));
        // The versioned reader's body may be handed back with the
        // `---nookbridge-format` header stripped.  That body is still the
        // canonical document grammar (its `:::nookbridge list KIND` wrapper
        // is structural), so route it through the same strict parse instead
        // of letting the legacy codec treat the fence as literal text.
        const headerlessSources =
          claimsVersionedFormat || headerlessEcho !== null
            ? []
            : headerlessVersionedCandidates(newContent);
        const isHeaderlessVersioned =
          !isReadOnlyProjectionEcho &&
          headerlessEcho === null &&
          !claimsVersionedFormat &&
          (headerlessSources.length > 0 || HEADERLESS_DIRECTIVE.test(newContent));
        if (isReadOnlyProjectionEcho || headerlessEcho === "exact") {
          // The caller returned bytes the reader just produced; retain the
          // stored document verbatim.  This also preserves data-block-id and
          // list-item `<p>` wrappers the legacy codec would rewrite.  Echo is
          // a retention path, not a producer: it writes back exactly what was
          // stored, so an id-less row stays in the accepted residual class
          // (core rewrites it once on first read) rather than being rewritten
          // here under a byte-identical no-op contract.
          preparedContent = { type: stored.type, data: stored.data };
          // Retention is still a write of this row (it re-queues the row
          // for push), so its P is measured and budget-checked here too;
          // the stored-row gate above has already refused rows this path
          // cannot safely inspect, and at today's bounds this check
          // cannot bind before that gate.
          syncRowBytesValue = this.#assertAdmittedSyncRow(preparedContent, admissionContext);
        } else if (claimsVersionedFormat || isHeaderlessVersioned) {
          // Versioned input is a distinct, fail-closed representation. Never
          // reinterpret a malformed/unknown version as legacy Markdown.
          let nativePrepared: NotesnookStoredContent;
          try {
            if (claimsVersionedFormat && !newContent.startsWith(NOTE_DOCUMENT_MARKDOWN_HEADER)) {
              throw new Error("unsupported format");
            }
            const trusted = decodeNoteDocumentNative(
              { type: stored.type, data: stored.data },
              binding,
            );
            let document: ReturnType<typeof parseNoteDocumentMarkdown> | undefined;
            for (const source of claimsVersionedFormat ? [newContent] : headerlessSources) {
              try {
                document = parseNoteDocumentMarkdown(source, { preimage: trusted.document });
                break;
              } catch {
                // Try the next headerless spelling; both are checked by the
                // canonical emitter, so only an exact document body is used.
              }
            }
            if (document === undefined) throw new Error("unsupported format");
            // Explicit intent overrides every block.  Otherwise a wrapper
            // that names its kind keeps that kind: a mixed-kind note must
            // never be flattened to one kind by an ordinary save.  Only a
            // directive-free block falls back to the note's stored kind, and
            // only when the note has exactly one kind.  On a mixed note such
            // a block is ambiguous, so refuse before mutating rather than
            // guess.
            let resolved = document;
            if (plan.listKind !== undefined) {
              resolved = {
                ...document,
                blocks: withForcedListKind(document.blocks, plan.listKind),
              };
            } else if (hasUnkindedTaskList(document.blocks)) {
              if (currentListKinds.size > 1) throw new Error("ambiguous list kind");
              if (soleCurrentListKind !== undefined) {
                resolved = {
                  ...document,
                  blocks: withFallbackListKind(document.blocks, soleCurrentListKind),
                };
              }
            }
            const nativeStored = serializeNoteDocumentNative(resolved, {
              context: trusted.context,
              binding,
              ...(effectiveListKind === undefined ? {} : { listKind: effectiveListKind }),
            });
            nativePrepared = { type: stored.type, data: nativeStored.data };
          } catch (error) {
            // A too-large document is a size diagnosis, not a format one, and
            // the caller can act on the difference.
            const reason =
              typeof error === "object" && error !== null
                ? (error as { readonly reason?: unknown }).reason
                : undefined;
            if (reason === "document_too_large") {
              throw adapterError(
                "too_large",
                "Notesnook write adapter: native document exceeds the document byte bound",
              );
            }
            throw adapterError(
              "unsupported_content",
              "Notesnook write adapter: unsupported content format",
            );
          }
          // Measured after the catch, not inside it: the serializer's own bound
          // is an allocation guard, and folding the admission refusal into that
          // catch would re-read a size diagnosis as a format fault. Every other
          // encoded row goes through this guard, and a versioned update must not
          // be the one path that can store a row admission would refuse.
          preparedContent = assertAdmittedRow(nativePrepared);
          syncRowBytesValue = this.#assertAdmittedSyncRow(preparedContent, admissionContext);
        } else {
          // The legacy codec cannot preserve native list-title metadata. Refuse
          // rather than silently flattening a titled or opaque list.
          let hasTitle: boolean;
          try {
            hasTitle = hasNonemptyNativeTaskListTitle(stored.data);
          } catch {
            throw adapterError(
              "unsupported_content",
              "Notesnook write adapter: cannot safely inspect stored content",
            );
          }
          if (hasTitle) {
            throw adapterError(
              "unsupported_content",
              "Notesnook write adapter: legacy content update would discard a task-list title",
            );
          }
          if (stored.data.trim() !== "") {
            let hasPreserved: boolean;
            try {
              const decoded = decodeNoteDocumentNative(
                { type: stored.type, data: stored.data },
                binding,
              );
              hasPreserved = containsOpaqueBlock(decoded.document.blocks);
            } catch {
              throw adapterError(
                "unsupported_content",
                "Notesnook write adapter: cannot safely inspect stored content",
              );
            }
            if (hasPreserved) {
              throw adapterError(
                "unsupported_content",
                "Notesnook write adapter: legacy content update would discard preserved content",
              );
            }
          }
          try {
            assertSupportedConstructs(newContent, STAGE4_WRITE_LIMITS.maxContentBytes);
          } catch {
            throw adapterError(
              "unsupported_content",
              "Notesnook write adapter: update content uses an unsupported construct",
            );
          }
          if (plan.listKind === undefined && currentListKinds.size > 1) {
            // A directive-free body can only carry one codec kind.  On a
            // mixed-kind note that would silently rewrite one of the note's
            // list blocks, so refuse unless the body introduces no list.
            // An explicit `listKind` is an override, so it bypasses this
            // ambiguity check on both the legacy and versioned branches.
            let constructs: ReturnType<typeof detectMarkdownConstructs>;
            try {
              constructs = detectMarkdownConstructs(
                newContent,
                STAGE4_WRITE_LIMITS.maxContentBytes,
              );
            } catch {
              throw adapterError(
                "unsupported_content",
                "Notesnook write adapter: update content uses an unsupported construct",
              );
            }
            if (constructs.has("task-list")) {
              throw adapterError(
                "unsupported_content",
                "Notesnook write adapter: list kind is ambiguous on this note",
              );
            }
          }
          // `#encodeMarkdown` already normalises a codec refusal to
          // `unsupported_content` and reports the post-encode check as its own
          // code, so this must not swallow what it throws: relabelling here
          // would report "too large" as "unsupported" on this path only.
          const encoded = this.#encodeMarkdown(newContent, effectiveListKind);
          preparedContent = { type: stored.type, data: encoded.data };
          syncRowBytesValue = this.#assertAdmittedSyncRow(preparedContent, admissionContext);
        }
      }
      // Only the prepared bytes are written forward; the stored shape
      // must be restored verbatim on compensation.  We snapshot a closed
      // shape (no `id`, no `noteId`, no `locked`) so the inverse writer
      // cannot accidentally rely on stale identity.
      preStoredContent = { type: stored.type, data: stored.data };
    }

    // Compensation progress.  These locals are flipped as each forward
    // mutator completes; the compensation saga walks them in reverse
    // and invokes inverse mutators to undo the partial progress.  None
    // of the values cross the public surface — they are bounded,
    // internal state.
    let notebookAttachSucceeded = false;
    let notebookAttachId: string | undefined;
    const removedTagRelations: string[] = [];
    const addedTagRelations: string[] = [];
    let contentMutated = false;

    if (metadataFields.length > 0) {
      const partialForNotes: Record<string, unknown> = {};
      for (const field of metadataFields) {
        switch (field) {
          case "title":
            partialForNotes.title = patch.title;
            break;
          case "notebookId":
            partialForNotes.notebookId = patch.notebookId;
            break;
          case "tags":
            partialForNotes.tags = patch.tags;
            break;
          case "pinned":
            partialForNotes.pinned = patch.pinned;
            break;
          case "favorite":
            partialForNotes.favorite = patch.favorite;
            break;
        }
      }

      // Confirm notebook membership exists before mutating.
      if (patch.notebookId !== undefined) {
        const exists = await this.#safe("notebookExists", () =>
          this.#database.notebookExists(patch.notebookId as string),
        );
        if (exists !== true) {
          throw adapterError(
            "invalid_input",
            "Notesnook write adapter: notebook reference is not recognised",
          );
        }
      }

      try {
        await this.#safe("notesUpdate", () =>
          this.#database.notesUpdate([plan.id], partialForNotes),
        );
      } catch {
        throw adapterError("sync_failed", "Notesnook write adapter: metadata update failed");
      }

      // Notebook membership: the allowlisted `notebookId` patch moves
      // the note between notebooks.  We use the bounded
      // `notebookAddNote` slot — never a generic collection mutator.
      if (patch.notebookId !== undefined) {
        try {
          await this.#safe("notebookAddNote", () =>
            this.#database.notebookAddNote(patch.notebookId as string, plan.id),
          );
          notebookAttachSucceeded = true;
          notebookAttachId = patch.notebookId;
        } catch {
          await this.#compensateUpdateNote({
            id: plan.id,
            observed,
            notebookAttachSucceeded: false,
            notebookAttachId: patch.notebookId,
            removedTagRelations,
            addedTagRelations,
            contentMutated: false,
            metadataMutated: metadataFields.length > 0,
            preStoredContent,
          });
          throw adapterError("sync_failed", "Notesnook write adapter: notebook attach failed");
        }
      }

      // Tag relation rewrite: an update that sets `tags` replaces the
      // note's tag relations atomically through the bounded relation
      // slots.
      if (patch.tags !== undefined) {
        const desired = patch.tags ?? [];
        let existing: ReadonlyArray<{ readonly toId: string; readonly type: string }>;
        try {
          existing = await this.#safe("relationListForNote", () =>
            this.#database.relationListForNote(plan.id),
          );
        } catch {
          await this.#compensateUpdateNote({
            id: plan.id,
            observed,
            notebookAttachSucceeded,
            notebookAttachId,
            removedTagRelations,
            addedTagRelations,
            contentMutated: false,
            metadataMutated: metadataFields.length > 0,
            preStoredContent,
          });
          throw adapterError(
            "sync_failed",
            "Notesnook write adapter: tag relation inspection failed",
          );
        }
        // Track which existing tag relations we actually removed so the
        // compensation can re-add them in reverse order if a later step
        // fails.  We only count `tag`-typed relations; the schema may
        // carry other relation types that are not part of this update.
        for (const rel of existing) {
          if (rel.type !== "tag") continue;
          if (desired.includes(rel.toId)) continue;
          try {
            await this.#safe("relationRemove", () =>
              this.#database.relationRemove({ fromId: plan.id, toId: rel.toId, type: "tag" }),
            );
            removedTagRelations.push(rel.toId);
          } catch {
            await this.#compensateUpdateNote({
              id: plan.id,
              observed,
              notebookAttachSucceeded,
              notebookAttachId,
              removedTagRelations,
              addedTagRelations,
              contentMutated: false,
              metadataMutated: metadataFields.length > 0,
              preStoredContent,
            });
            throw adapterError(
              "sync_failed",
              "Notesnook write adapter: tag relation removal failed",
            );
          }
        }
        for (const tagId of desired) {
          if (existing.some((rel) => rel.type === "tag" && rel.toId === tagId)) continue;
          try {
            await this.#safe("relationAdd", () =>
              this.#database.relationAdd({ fromId: plan.id, toId: tagId, type: "tag" }),
            );
            addedTagRelations.push(tagId);
          } catch {
            await this.#compensateUpdateNote({
              id: plan.id,
              observed,
              notebookAttachSucceeded,
              notebookAttachId,
              removedTagRelations,
              addedTagRelations,
              contentMutated: false,
              metadataMutated: metadataFields.length > 0,
              preStoredContent,
            });
            throw adapterError("sync_failed", "Notesnook write adapter: tag relation add failed");
          }
        }
      }
    }

    // Step B — content field.  The content was read and encoded during
    // preflight, before any metadata mutator.  Only the write itself
    // remains here.
    if (preparedContent !== undefined) {
      try {
        await this.#safe("contentUpdateByNoteId", () =>
          this.#database.contentUpdateByNoteId(
            { type: preparedContent.type, data: preparedContent.data },
            plan.id,
          ),
        );
        contentMutated = true;
      } catch {
        await this.#compensateUpdateNote({
          id: plan.id,
          observed,
          notebookAttachSucceeded,
          notebookAttachId,
          removedTagRelations,
          addedTagRelations,
          contentMutated: false,
          metadataMutated: metadataFields.length > 0,
          preStoredContent,
        });
        throw adapterError("sync_failed", "Notesnook write adapter: content update failed");
      }

      // The pinned `@notesnook/core@8.1.3` Content collection does not
      // bump the parent note's `dateEdited` when a content row is replaced
      // through `Content.updateByNoteId`.  Advance it explicitly so a
      // follow-up revision token cannot remain valid after this mutation.
      try {
        await this.#safe("notesTouch", () =>
          this.#database.notesTouch([plan.id], Math.max(Date.now(), observed.dateEdited + 1)),
        );
      } catch {
        // Content was written but the follow-up touch rejected.  The
        // bounded saga must undo the content write; the touch never
        // succeeded so the pre-mutation dateEdited is still authoritative
        // and needs no separate inverse.
        await this.#compensateUpdateNote({
          id: plan.id,
          observed,
          notebookAttachSucceeded,
          notebookAttachId,
          removedTagRelations,
          addedTagRelations,
          contentMutated,
          metadataMutated: metadataFields.length > 0,
          preStoredContent,
        });
        throw adapterError(
          "sync_failed",
          "Notesnook write adapter: content update failed to bump note dateEdited",
        );
      }
    }

    const result: {
      operation: "update";
      id: string;
      appliedFields: readonly NotesnookUpdatePatchField[];
      contentBytes?: number;
      syncRowBytes?: number;
      localCommitted: true;
      remoteSynced: false;
      pendingSync: true;
    } = {
      operation: "update" as const,
      id: plan.id,
      appliedFields: Object.freeze(plan.patchFields.filter((field) => field !== "listKind")),
      localCommitted: true as const,
      remoteSynced: false as const,
      pendingSync: true as const,
    };
    if (contentBytes !== undefined) {
      result.contentBytes = contentBytes;
    }
    if (syncRowBytesValue !== undefined) {
      result.syncRowBytes = syncRowBytesValue;
    }
    return Object.freeze(result);
  }

  /**
   * Soft-delete exactly one note through the pinned `notes.moveToTrash`
   * projection.  Metadata is re-read immediately before this sole
   * mutation, and every locked/conflicted/stale state fails closed.
   */
  async deleteNote(command: DeleteNoteCommand): Promise<DeleteNoteResult> {
    const snapshot = snapshotDeleteCommand(command);
    const plan = planDeleteNote(snapshot);
    const observed = await this.#readNoteFreshly(plan.id);
    this.#assertCanWrite(observed, plan.expectedRevision);
    try {
      const notesDelete = this.#database.notesDelete;
      if (notesDelete === undefined) {
        throw adapterError("invalid_input", "Notesnook write adapter: delete unavailable");
      }
      await notesDelete(plan.id);
    } catch (error) {
      if (isWriteAdapterError(error) || isNotesnookWriteContractError(error)) {
        throw error;
      }
      if (isUpstreamVaultLockedRefusal(error)) {
        throw adapterError(
          "vault_locked",
          "Notesnook write adapter: delete refused by locked vault",
        );
      }
      throw adapterError("sync_failed", "Notesnook write adapter: delete failed");
    }
    return Object.freeze({
      operation: "delete" as const,
      id: plan.id,
      localCommitted: true as const,
      remoteSynced: false as const,
      pendingSync: true as const,
    });
  }

  // -------------------------------------------------------------------------
  // Internals.
  // -------------------------------------------------------------------------

  async #compensateCreatedNote(
    id: string,
    notebookId: string | undefined,
    notebookAttached: boolean,
    addedTags: readonly string[],
  ): Promise<boolean> {
    let complete = true;
    for (let index = addedTags.length - 1; index >= 0; index -= 1) {
      try {
        await this.#safe("relationRemove", () =>
          this.#database.relationRemove({ fromId: id, toId: addedTags[index]!, type: "tag" }),
        );
      } catch {
        complete = false;
      }
    }
    if (notebookAttached && notebookId !== undefined) {
      try {
        await this.#safe("notebookRemoveNote", () =>
          this.#database.notebookRemoveNote(notebookId, id),
        );
      } catch {
        complete = false;
      }
    }
    if (this.#database.notesDelete === undefined) return false;
    try {
      await this.#safe("notesDelete", () => this.#database.notesDelete!(id));
    } catch {
      complete = false;
    }
    return complete;
  }

  /**
   * Bounded inverse of every mutator the update saga may have applied.
   *
   * The saga walks the captured pre-mutation state in reverse order
   * (newest applied first) so a partial rollback still leaves the
   * note as close to the pre-mutation state as the seam allows.  Each
   * inverse mutator is invoked exactly as the forward mutator was: a
   * throw is absorbed here and recorded as a bounded recovery marker
   * for the affected stage.  The caller always observes the
   * categorical `sync_failed` from the original forward failure; the
   * compensation saga must never replace that error.
   *
   * Stages recorded:
   *
   *   - `update-content` — the inverse content write failed;
   *   - `update-tags` — at least one inverse relationAdd/relationRemove
   *     failed;
   *   - `update-metadata` — at least one of the inverse metadata
   *     mutators (notebook detach, notesUpdate re-apply) failed.
   *
   * The recovery journal marker shape (`{operation, noteId, stage}`)
   * is unchanged; the journal type already included those three update
   * stages so no new marker variant is introduced.
   */
  async #compensateUpdateNote(progress: {
    readonly id: string;
    readonly observed: NotesnookWriteNoteMetadata;
    readonly notebookAttachSucceeded: boolean;
    readonly notebookAttachId: string | undefined;
    readonly removedTagRelations: readonly string[];
    readonly addedTagRelations: readonly string[];
    readonly contentMutated: boolean;
    readonly metadataMutated: boolean;
    readonly preStoredContent: NotesnookStoredContent | undefined;
  }): Promise<void> {
    // 1. Content compensation.  The forward content phase writes the
    //    freshly-encoded body and then bumps the parent note's
    //    `dateEdited` via `notesTouch`.  The follow-up touch is the
    //    very last mutator of the saga: when it fails the content
    //    write has already applied, so the inverse must rewrite the
    //    pre-mutation stored body.  The touch itself never succeeded
    //    on a failure path, so no separate inverse `notesTouch` is
    //    required (the pre-mutation `dateEdited` is still authoritative
    //    for any future revision token).  Any failure here records an
    //    `update-content` marker.
    if (progress.contentMutated && progress.preStoredContent !== undefined) {
      const revertContent = progress.preStoredContent;
      try {
        await this.#safe("contentUpdateByNoteId", () =>
          this.#database.contentUpdateByNoteId(
            { type: revertContent.type, data: revertContent.data },
            progress.id,
          ),
        );
      } catch {
        this.#recordRecovery("update", progress.id, "update-content");
      }
    }

    // 2. Tag relation compensation.  Reverse order: re-add removed
    //    relations, then remove added relations.  Any failure records
    //    an `update-tags` marker.
    if (progress.addedTagRelations.length > 0 || progress.removedTagRelations.length > 0) {
      let tagCompensationComplete = true;
      for (let index = progress.removedTagRelations.length - 1; index >= 0; index -= 1) {
        const toId = progress.removedTagRelations[index]!;
        try {
          await this.#safe("relationAdd", () =>
            this.#database.relationAdd({ fromId: progress.id, toId, type: "tag" }),
          );
        } catch {
          tagCompensationComplete = false;
        }
      }
      for (let index = progress.addedTagRelations.length - 1; index >= 0; index -= 1) {
        const toId = progress.addedTagRelations[index]!;
        try {
          await this.#safe("relationRemove", () =>
            this.#database.relationRemove({ fromId: progress.id, toId, type: "tag" }),
          );
        } catch {
          tagCompensationComplete = false;
        }
      }
      if (!tagCompensationComplete) {
        this.#recordRecovery("update", progress.id, "update-tags");
      }
    }

    // 3. Metadata compensation.  Inverse notebook detach (only if a
    //    notebook was attached by this call), then re-apply the
    //    pre-mutation metadata.  Any failure records an
    //    `update-metadata` marker.
    if (!progress.metadataMutated) return;
    let metadataCompensationComplete = true;
    if (progress.notebookAttachSucceeded && progress.notebookAttachId !== undefined) {
      const notebookId = progress.notebookAttachId;
      try {
        await this.#safe("notebookRemoveNote", () =>
          this.#database.notebookRemoveNote(notebookId, progress.id),
        );
      } catch {
        metadataCompensationComplete = false;
      }
    }
    // The pre-mutation `observed` shape is the authoritative rollback
    // for the `notesUpdate` partial: every field the saga wrote
    // (title, pinned, favorite, notebookId, tags) is restored verbatim
    // from the freshly-read pre-state.  Tag relations are separately
    // handled by the inverse relationAdd/relationRemove loop above, but
    // the metadata tags field must still be restored here.
    try {
      const revertPartial: Record<string, unknown> = {};
      revertPartial.title = progress.observed.title;
      revertPartial.pinned = progress.observed.pinned;
      revertPartial.favorite = progress.observed.favorite;
      revertPartial.tags = progress.observed.tags ?? [];
      revertPartial.notebookId = progress.observed.notebookId;
      await this.#safe("notesUpdate", () =>
        this.#database.notesUpdate([progress.id], revertPartial),
      );
    } catch {
      metadataCompensationComplete = false;
    }
    if (!metadataCompensationComplete) {
      this.#recordRecovery("update", progress.id, "update-metadata");
    }
  }

  #recordRecovery(
    operation: "create" | "append" | "update" | "delete",
    id: string,
    stage: NotesnookRecoveryStage,
  ): void {
    if (this.#recoveryJournal === undefined) return;
    try {
      this.#recoveryJournal.record(createNotesnookRecoveryMarker(operation, id, stage));
    } catch {
      // The caller already receives sync_failed. Never replace the categorical
      // result with a journal/storage exception or expose its details.
    }
  }

  async #validateTags(tagIds: readonly string[]): Promise<void> {
    for (const tagId of tagIds) {
      const exists = await this.#safe("tagExists", () => this.#database.tagExists(tagId));
      if (exists !== true) {
        throw adapterError(
          "invalid_input",
          "Notesnook write adapter: tag reference is not recognised",
        );
      }
    }
  }

  /**
   * Layer-1 P admission plus the layer-2 pending-budget check for one
   * produced row, before any mutator runs. Returns the row's P for the
   * result/marker accounting. The budget refusal is the brief's
   * composition-level `sync_required` refusal, raised here instead: the
   * adapter is the first actor that knows the emitted row's P while a
   * refusal still mutates nothing, and the composition releases its
   * write-ahead intent for this code exactly as for a capacity refusal.
   */
  #assertAdmittedSyncRow(
    stored: NotesnookStoredContent,
    context: AdmissionSyncRowContext & { readonly budgetNoteId?: string },
  ): number {
    const rowBytes = measureAdmissionSyncRow(stored, context);
    if (rowBytes > NOTESNOOK_ROW_ADMISSION_BYTES) {
      throw adapterError(
        "too_large",
        "Notesnook write adapter: encoded content exceeds the Notesnook sync row bound",
      );
    }
    this.#checkSyncRowBudget(rowBytes, context.budgetNoteId);
    return rowBytes;
  }

  #checkSyncRowBudget(rowBytes: number, noteId?: string): void {
    const seam = this.#syncRowBudget;
    if (seam === undefined) return;
    let kind: unknown;
    try {
      const raw: unknown = seam.checkSyncRowCapacity(
        Object.freeze(
          noteId === undefined ? { syncRowBytes: rowBytes } : { syncRowBytes: rowBytes, noteId },
        ),
      );
      kind =
        typeof raw === "object" && raw !== null
          ? (raw as Record<string, unknown>)["kind"]
          : undefined;
    } catch {
      throw adapterError("sync_failed", "Notesnook write adapter: sync row budget check failed");
    }
    if (kind === "accept") return;
    if (kind === "full") {
      throw adapterError(
        "sync_required",
        "Notesnook write adapter: pending sync rows exceed the push budget; sync and retry",
      );
    }
    throw adapterError("sync_failed", "Notesnook write adapter: sync row budget check failed");
  }

  #encodeMarkdown(markdown: string, listKind?: NotesnookListKind): NotesnookStoredContent {
    let encoded: NotesnookStoredContent;
    try {
      encoded = this.#codec.encodeMarkdown(markdown, listKind);
    } catch {
      throw adapterError(
        "unsupported_content",
        "Notesnook write adapter: content encoding refused the new body",
      );
    }
    // Measured after encoding: the codec's own bound is an allocation guard and
    // an injected codec need not honour it.
    return assertAdmittedRow(encoded);
  }

  async #readNoteFreshly(id: string): Promise<NotesnookWriteNoteMetadata> {
    const observed = await this.#safe("note", () => this.#database.note(id));
    if (observed === undefined) {
      throw adapterError("invalid_input", "Notesnook write adapter: note is not present");
    }
    return observed;
  }

  /**
   * Read the stored content row for a write, raw by id first.
   *
   * `contentFindByNoteId` runs core's `preProcess`, which on an id-less row
   * inserts block ids and PERSISTS the enlarged row on this thread before any
   * size gate sees it (issue #366).  For a row over `ADMISSION_ROW_BYTES` that
   * rewrite is a multi-second stall and a mutation of a row the write is about
   * to refuse, so when the seam offers the pure by-id read and the note names
   * its content row, the raw row is returned and the existing gates refuse it
   * exactly as they refuse the rewritten one.  Within the bound (or with no
   * content id) the lookup falls through to `contentFindByNoteId`, unchanged.
   */
  async #readStoredContentForWrite(
    observed: NotesnookWriteNoteMetadata,
  ): Promise<NotesnookWriteStoredContent | undefined> {
    const contentId =
      typeof observed.contentId === "string" && observed.contentId.length > 0
        ? observed.contentId
        : undefined;
    const raw = this.#database.contentGetById;
    if (raw !== undefined && contentId !== undefined) {
      const row = await this.#safe("contentGetById", () => raw(contentId, observed.id));
      if (row !== undefined) {
        const overBound =
          typeof row.data !== "string" || Buffer.byteLength(row.data, "utf8") > ADMISSION_ROW_BYTES;
        if (overBound) return row;
      }
    }
    return this.#safe("contentFindByNoteId", () => this.#database.contentFindByNoteId(observed.id));
  }

  #assertCanWrite(
    observed: NotesnookWriteNoteMetadata,
    expectedRevision: NotesnookRevisionToken,
  ): void {
    if (observed.conflicted === true) {
      throw adapterError("conflict", "Notesnook write adapter: note is conflicted");
    }
    if (observed.locked === true) {
      throw adapterError("vault_locked", "Notesnook write adapter: note is locked in the vault");
    }
    if (observed.contentUnavailable === true) {
      throw adapterError(
        "sync_required",
        "Notesnook write adapter: note content has not been fetched to this database",
      );
    }
    const state: NotesnookRevisionState = {
      id: observed.id,
      dateEdited: observed.dateEdited,
    };
    const current = createRevisionToken(state);
    try {
      assertRevisionMatch(expectedRevision, current);
    } catch (error) {
      if (isNotesnookWriteContractError(error) && error.code === "stale_revision") {
        throw adapterError("stale_revision", "Notesnook write adapter: revision mismatch");
      }
      throw adapterError("invalid_input", "Notesnook write adapter: revision token is invalid");
    }
  }

  async #safe<T>(name: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (isWriteAdapterError(error) || isNotesnookWriteContractError(error)) {
        throw error;
      }
      throw adapterError("sync_failed", `Notesnook write adapter: ${name} call rejected upstream`);
    }
  }
}

export function createNotesnookWriteAdapter(
  options: NotesnookWriteAdapterOptions,
): NotesnookWriteAdapter {
  return new NotesnookWriteAdapter(options);
}

// ---------------------------------------------------------------------------
// Command snapshots.
//
// The pure plan functions validate values, but their compact plan shapes do
// not retain every value needed by the mutation path (for example, create
// content or an update title).  Snapshot the caller boundary first, then
// validate that immutable snapshot.  This makes each caller getter run once
// and ensures no later await can expose a changed command or patch.
// ---------------------------------------------------------------------------

const SNAPSHOT_PATCH_FIELDS: ReadonlyArray<NotesnookUpdatePatchField> = [
  "title",
  "content",
  "notebookId",
  "tags",
  "pinned",
  "favorite",
  "listKind",
  "storedContent",
];

/**
 * Snapshot a nested native stored-content envelope into a frozen,
 * null-prototype copy so a later mutation of the caller's object cannot
 * change what is written.  Non-objects pass through unchanged and are
 * rejected by the contract, keeping the closed-shape check in one place.
 */
function snapshotStoredContent(value: unknown): unknown {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw adapterError("invalid_input", "Notesnook write adapter: update patch rejected");
  }
  if (value === null || typeof value !== "object" || isArray) return value;
  const source = value as Record<string, unknown>;
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  snapshot.type = snapshotProperty(source, "type");
  snapshot.data = snapshotProperty(source, "data");
  return Object.freeze(snapshot);
}

function snapshotCreateCommand(command: CreateNoteCommand): CreateNoteCommand {
  const record = command as unknown as Record<string, unknown>;
  const title = snapshotProperty(record, "title");
  const content = snapshotProperty(record, "content");
  const notebookId = snapshotProperty(record, "notebookId");
  const tags = snapshotArray(snapshotProperty(record, "tags"));
  const listKind = snapshotProperty(record, "listKind");
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  snapshot.title = title;
  snapshot.content = content;
  if (notebookId !== undefined) snapshot.notebookId = notebookId;
  if (tags !== undefined) snapshot.tags = tags;
  if (listKind !== undefined) snapshot.listKind = listKind;
  return Object.freeze(snapshot) as unknown as CreateNoteCommand;
}

function snapshotAppendCommand(command: AppendNoteCommand): AppendNoteCommand {
  const record = command as unknown as Record<string, unknown>;
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  snapshot.id = snapshotProperty(record, "id");
  snapshot.markdownFragment = snapshotProperty(record, "markdownFragment");
  snapshot.expectedRevision = snapshotProperty(record, "expectedRevision");
  const listKind = snapshotProperty(record, "listKind");
  if (listKind !== undefined) snapshot.listKind = listKind;
  return Object.freeze(snapshot) as unknown as AppendNoteCommand;
}

function snapshotUpdateCommand(command: UpdateNoteCommand): UpdateNoteCommand {
  const record = command as unknown as Record<string, unknown>;
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  snapshot.id = snapshotProperty(record, "id");
  snapshot.patch = snapshotPatch(snapshotProperty(record, "patch"));
  snapshot.expectedRevision = snapshotProperty(record, "expectedRevision");
  return Object.freeze(snapshot) as unknown as UpdateNoteCommand;
}

function snapshotDeleteCommand(command: DeleteNoteCommand): DeleteNoteCommand {
  const record = command as unknown as Record<string, unknown>;
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let keys: PropertyKey[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw adapterError("invalid_input", "Notesnook write adapter: delete command rejected");
  }
  for (const key of keys) {
    if (typeof key !== "string") continue;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Reflect.getOwnPropertyDescriptor(record, key);
    } catch {
      throw adapterError("invalid_input", "Notesnook write adapter: delete command rejected");
    }
    if (descriptor?.enumerable !== true) continue;
    if (key !== "id" && key !== "expectedRevision") {
      Object.defineProperty(snapshot, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: undefined,
      });
      continue;
    }
    snapshot[key] = snapshotProperty(record, key);
  }
  if (!Object.prototype.hasOwnProperty.call(snapshot, "id")) snapshot.id = undefined;
  if (!Object.prototype.hasOwnProperty.call(snapshot, "expectedRevision")) {
    snapshot.expectedRevision = undefined;
  }
  return Object.freeze(snapshot) as unknown as DeleteNoteCommand;
}

function snapshotProperty(record: Record<string, unknown>, key: string): unknown {
  try {
    return Reflect.get(record, key, record);
  } catch {
    throw adapterError("invalid_input", "Notesnook write adapter: command accessor rejected");
  }
}

function snapshotPatch(value: unknown): unknown {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw adapterError("invalid_input", "Notesnook write adapter: update patch rejected");
  }
  if (value === null || typeof value !== "object" || isArray) return value;

  const source = value as Record<string, unknown>;
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let keys: PropertyKey[];
  try {
    keys = Reflect.ownKeys(source);
  } catch {
    throw adapterError("invalid_input", "Notesnook write adapter: update patch rejected");
  }
  for (const key of keys) {
    if (typeof key !== "string") continue;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Reflect.getOwnPropertyDescriptor(source, key);
    } catch {
      throw adapterError("invalid_input", "Notesnook write adapter: update patch rejected");
    }
    if (descriptor?.enumerable !== true) continue;
    // Preserve the plan's unsupported-field rejection without invoking an
    // attacker-controlled getter for a field the contract will reject.
    if (!SNAPSHOT_PATCH_FIELDS.includes(key as NotesnookUpdatePatchField)) {
      Object.defineProperty(snapshot, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: undefined,
      });
      continue;
    }
    const captured = snapshotProperty(source, key);
    snapshot[key] =
      key === "tags"
        ? snapshotArray(captured)
        : key === "storedContent"
          ? snapshotStoredContent(captured)
          : captured;
  }
  return Object.freeze(snapshot);
}

function snapshotArray(value: unknown): unknown {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw adapterError("invalid_input", "Notesnook write adapter: array value rejected");
  }
  if (!isArray) return value;

  let length: number;
  try {
    length = (value as { readonly length: number }).length;
  } catch {
    throw adapterError("invalid_input", "Notesnook write adapter: array value rejected");
  }
  // Let the contract plan produce the categorical bounds error.  Valid
  // arrays are copied by direct indexed reads so no iterator/species hook is
  // invoked, and the copy is immutable before it is passed to the plan.
  if (!Number.isSafeInteger(length) || length < 0 || length > 16) return value;
  const copy: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    try {
      copy.push(Reflect.get(value as object, String(index), value));
    } catch {
      throw adapterError("invalid_input", "Notesnook write adapter: array value rejected");
    }
  }
  return Object.freeze(copy);
}

// ---------------------------------------------------------------------------
// Categorical error normalisation.
//
// Adapter-owned errors are recognised by identity, not by message.  The
// marker is held in a module-private `WeakSet<object>` keyed on object
// identity, mirroring the existing adapter's pattern.  `cause` and
// `__context__` are explicitly cleared so an attacker that controls
// the upstream error cannot smuggle data through the chain.
// ---------------------------------------------------------------------------

function isUpstreamVaultLockedRefusal(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  try {
    const code = Object.getOwnPropertyDescriptor(value, "code");
    if (code?.get === undefined && code?.value === "ERR_VAULT_LOCKED") return true;
    const message = Object.getOwnPropertyDescriptor(value, "message");
    return message?.get === undefined && message?.value === "ERR_VAULT_LOCKED";
  } catch {
    return false;
  }
}

const WRITE_ADAPTER_ERRORS = new WeakSet<object>();

// Placeholder identity for the create preflight: a note that does not exist
// yet has no id or revision, and decoding binds only to what it is handed.
const CREATE_PREFLIGHT_BINDING = Object.freeze({
  noteId: "0".repeat(32),
  revision: `rev_${"0".repeat(32)}`,
});

/** Every distinct explicit list kind in a decoded document. */
function collectTaskListKinds(
  blocks: readonly NoteBlock[],
  into: Set<NotesnookListKind> = new Set(),
): ReadonlySet<NotesnookListKind> {
  for (const block of blocks) {
    if (block.type === "task-list") {
      if (block.kind !== undefined) into.add(block.kind);
      continue;
    }
    if (block.type === "callout" || block.type === "blockquote") {
      collectTaskListKinds(block.blocks, into);
      continue;
    }
    if (block.type === "bullet-list" || block.type === "ordered-list") {
      for (const item of block.items) collectTaskListKinds(item.blocks ?? [], into);
    }
  }
  return into;
}

/** Whether any task list in a decoded body lacks an explicit wrapper kind. */
function hasUnkindedTaskList(blocks: readonly NoteBlock[]): boolean {
  for (const block of blocks) {
    if (block.type === "task-list") {
      if (block.kind === undefined) return true;
      continue;
    }
    if (block.type === "callout" || block.type === "blockquote") {
      if (hasUnkindedTaskList(block.blocks)) return true;
      continue;
    }
    if (block.type === "bullet-list" || block.type === "ordered-list") {
      for (const item of block.items) {
        if (hasUnkindedTaskList(item.blocks ?? [])) return true;
      }
    }
  }
  return false;
}

/** Fill only directive-free task lists; explicit wrapper kinds are kept. */
function withFallbackListKind(
  blocks: readonly NoteBlock[],
  kind: NotesnookListKind,
): readonly NoteBlock[] {
  return blocks.map((block): NoteBlock => {
    if (block.type === "task-list") return block.kind === undefined ? { ...block, kind } : block;
    if (block.type === "callout" || block.type === "blockquote") {
      return { ...block, blocks: withFallbackListKind(block.blocks, kind) } as NoteBlock;
    }
    if (block.type === "bullet-list" || block.type === "ordered-list") {
      return {
        ...block,
        items: block.items.map((item) =>
          item.blocks === undefined
            ? item
            : { ...item, blocks: withFallbackListKind(item.blocks, kind) },
        ),
      } as NoteBlock;
    }
    return block;
  });
}

/**
 * Apply an explicit listKind to every task list in a decoded document.  Unlike
 * {@link withResolvedListKind}, this overrides a kind already present, which
 * is what an explicit `listKind` patch asks for.
 */
function withForcedListKind(
  blocks: readonly NoteBlock[],
  kind: NotesnookListKind,
): readonly NoteBlock[] {
  return blocks.map((block): NoteBlock => {
    if (block.type === "task-list") return { ...block, kind };
    if (block.type === "callout" || block.type === "blockquote") {
      return { ...block, blocks: withForcedListKind(block.blocks, kind) } as NoteBlock;
    }
    if (block.type === "bullet-list" || block.type === "ordered-list") {
      return {
        ...block,
        items: block.items.map((item) =>
          item.blocks === undefined
            ? item
            : { ...item, blocks: withForcedListKind(item.blocks, kind) },
        ),
      } as NoteBlock;
    }
    return block;
  });
}

/**
 * Reconstruct the canonical versioned Markdown for a body whose leading
 * `---nookbridge-format: 1---` header was stripped.  Only bodies that carry a
 * canonical directive are considered, so ordinary legacy prose is never
 * reinterpreted as a versioned document.  Both spellings `get` can produce
 * when its header is removed are offered; the strict parser accepts only one
 * that re-emits byte-for-byte.
 */
const HEADERLESS_DIRECTIVE = /(?:^|\n):::nookbridge (?:list|table|callout|opaque)(?=\s|$)/;

function headerlessVersionedCandidates(content: string): readonly string[] {
  if (!HEADERLESS_DIRECTIVE.test(content)) return [];
  return [NOTE_DOCUMENT_MARKDOWN_HEADER + content, `${NOTE_DOCUMENT_MARKDOWN_HEADER}\n${content}`];
}

/**
 * Classify a body against the exact versioned Markdown the current note
 * projects.  `exact` is a true echo (both header-stripped spellings are
 * accepted); `trimmed` means only the final newline is missing, which cannot
 * be written back byte-identically and is therefore refused.  `null` is any
 * other body.
 */
function headerlessVersionedEcho(
  content: string,
  versionedMarkdown: string,
): "exact" | "trimmed" | null {
  if (!versionedMarkdown.startsWith(NOTE_DOCUMENT_MARKDOWN_HEADER)) return null;
  const rest = versionedMarkdown.slice(NOTE_DOCUMENT_MARKDOWN_HEADER.length);
  if (rest.length === 0) return null;
  const withoutLeading = rest.startsWith("\n") ? rest.slice(1) : rest;
  if (content === rest || content === withoutLeading) return "exact";
  for (const candidate of [rest, withoutLeading]) {
    if (candidate.endsWith("\n") && content === candidate.slice(0, -1)) return "trimmed";
  }
  return null;
}

function withResolvedListKind(
  blocks: readonly NoteBlock[],
  kind: NotesnookListKind,
): readonly NoteBlock[] {
  return blocks.map((block): NoteBlock => {
    if (block.type === "task-list") return block.kind === undefined ? { ...block, kind } : block;
    if (block.type === "callout" || block.type === "blockquote") {
      return { ...block, blocks: withResolvedListKind(block.blocks, kind) } as NoteBlock;
    }
    return block;
  });
}

/**
 * Encode exact canonical v1 Markdown for a NEW note.
 *
 * The input is parsed with the strict canonical grammar (no preimage, so any
 * opaque reference is refused) and serialized natively. Before the caller may
 * touch a mutator, the native output must also survive the same strict decode
 * and Markdown projection the public `notes.get` reader performs, reproduce the
 * requested document byte-for-byte (an unwrapped task list reads back wrapped
 * with its resolved list intent), and fit the reader's response limits, so the
 * note cannot be written in a form the public reader would degrade or withhold.
 */
function encodeVersionedCreate(content: string, plan: CreateNotePlan): NotesnookStoredContent {
  try {
    const document = parseNoteDocumentMarkdown(content);
    const stored = serializeNoteDocumentNative(document, { listKind: plan.listKind });
    const decoded = decodeNoteDocumentNative(stored, CREATE_PREFLIGHT_BINDING);
    const readBack = serializeNoteDocumentMarkdown(decoded.document);
    const expected = serializeNoteDocumentMarkdown({
      version: 1,
      blocks: withResolvedListKind(document.blocks, plan.listKind),
    });
    if (readBack !== expected) throw new Error("parity");
    if (Buffer.byteLength(readBack, "utf8") > STAGE5_RPC_LIMITS.maxResponseBytes) {
      throw new Error("reader limit");
    }
    const charged = [
      CREATE_PREFLIGHT_BINDING.noteId,
      plan.title,
      CREATE_PREFLIGHT_BINDING.revision,
      ...(plan.notebookId === undefined ? [] : [plan.notebookId]),
      readBack,
    ];
    if (!fitsResponsePreflight(charged)) throw new Error("reader limit");
    // The serializer's emit bound already measures the id-carrying form
    // (fresh runs carry block ids, issue #366), at the same bound value
    // `assertAdmittedRow` enforces on the other encoded paths.
    return stored;
  } catch {
    throw adapterError(
      "unsupported_content",
      "Notesnook write adapter: unsupported content format",
    );
  }
}

/**
 * Recursively detects preserved content the legacy codec cannot write back:
 * opaque blocks plus image, attachment and embed reference blocks.  Every `NoteBlock`
 * member is handled explicitly and the `never` default makes a newly added
 * block type a compile error rather than a silent pass.  A container whose
 * shape is wrong throws instead of reading as "no children": callers treat a
 * throw as "cannot safely inspect" and refuse.
 *
 * @internal Exported for tests only.
 */
export function containsOpaqueBlock(blocks: readonly NoteBlock[]): boolean {
  const malformed = (_context?: unknown): never => {
    throw new Error("malformed note block");
  };
  const array = (value: unknown): readonly unknown[] =>
    Array.isArray(value) ? (value as readonly unknown[]) : malformed();
  const walkTaskItems = (items: unknown): boolean => {
    let found = false;
    for (const item of array(items)) {
      if (typeof item !== "object" || item === null) malformed();
      const { blocks: nested, children } = item as { blocks?: unknown; children?: unknown };
      if (nested !== undefined && walk(nested)) found = true;
      if (walkTaskItems(children)) found = true;
    }
    return found;
  };
  const walk = (list: unknown): boolean => {
    let found = false;
    for (const block of array(list) as readonly NoteBlock[]) {
      if (typeof block !== "object" || block === null) malformed();
      switch (block.type) {
        case "opaque":
        case "image":
        case "attachment":
        case "embed":
          found = true;
          break;
        case "callout":
        case "blockquote":
          if (walk(block.blocks)) found = true;
          break;
        case "bullet-list":
        case "ordered-list":
          for (const item of array(block.items)) {
            if (typeof item !== "object" || item === null) malformed();
            const children = (item as { blocks?: unknown }).blocks;
            if (children !== undefined && walk(children)) found = true;
          }
          break;
        case "task-list":
          // Task items are typed without block children, but any present are
          // walked so a preserved block can never hide in one.
          if (walkTaskItems(block.items)) found = true;
          break;
        case "table":
          // Cells are plain strings; a cell holding rich content decodes the
          // whole table to an opaque block instead.
          for (const column of array(block.columns)) {
            if (typeof column !== "string") malformed();
          }
          for (const row of array(block.rows)) {
            for (const cell of array(row)) if (typeof cell !== "string") malformed();
          }
          break;
        case "paragraph":
        case "heading":
        case "code-block":
        case "horizontal-rule":
          break;
        default: {
          const unreachable: never = block;
          return malformed(unreachable);
        }
      }
    }
    return found;
  };
  return walk(blocks);
}

/**
 * Construct a categorical, chain-free write-adapter error.
 */
function adapterError(code: NotesnookWriteContractError["code"], _message: string): Error {
  // Always rebuild the underlying contract error so the code table is
  // closed and the message is fixed by the categorical `code`.  We
  // discard `_message` deliberately so the caller cannot interpolate
  // a canary.
  const error = new NotesnookWriteContractError(code, undefined);
  Object.defineProperty(error, "name", {
    configurable: true,
    value: "NotesnookWriteAdapterError",
  });
  Object.defineProperty(error, "cause", { configurable: true, value: undefined });
  Object.defineProperty(error, "__context__", {
    configurable: true,
    value: undefined,
  });
  WRITE_ADAPTER_ERRORS.add(error);
  return error;
}

/**
 * Public predicate.  Returns true iff `value` is an adapter-owned
 * error emitted by this module.
 */
export function isNotesnookWriteAdapterError(value: unknown): value is Error {
  return typeof value === "object" && value !== null && WRITE_ADAPTER_ERRORS.has(value);
}

function isWriteAdapterError(value: unknown): value is Error {
  return isNotesnookWriteAdapterError(value);
}

// ---------------------------------------------------------------------------
// Seam resolution and validation.
// ---------------------------------------------------------------------------

function resolveWriteDatabase(source: NotesnookWriteDatabaseSource): NotesnookWriteDatabase {
  const candidate = typeof source === "function" ? safeCall(source) : source;
  if (isPromiseLike(candidate)) {
    throw adapterError(
      "invalid_input",
      "Notesnook write adapter: injected source must resolve before construction",
    );
  }
  return validateWriteDatabase(candidate);
}

function safeCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch {
    throw adapterError("invalid_input", "Notesnook write adapter: injected source factory threw");
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

const REQUIRED_WRITE_SLOTS: ReadonlyArray<keyof NotesnookWriteDatabase> = [
  "note",
  "contentFindByNoteId",
  "notesAdd",
  "notesUpdate",
  "notesTouch",
  "contentAdd",
  "contentUpdateByNoteId",
  "notebookExists",
  "notebookNotes",
  "notebookAddNote",
  "notebookRemoveNote",
  "tagExists",
  "tagAdd",
  "relationAdd",
  "relationRemove",
  "relationListForNote",
];

const FORBIDDEN_WRITE_NAMES: ReadonlyArray<string> = [
  // Stage 3 read-only surface — must not leak through the write seam.
  "sync",
  "lastSynced",
  "hasUnsyncedChanges",
  "listNotebooks",
  "noteMetadata",
  "search",
  // Generic / dangerous upstream surface.
  "delete",
  "remove",
  "moveToTrash",
  "duplicate",
  "restore",
  "force",
  "setLastSynced",
  "pin",
  "favorite",
  "readonly",
  "localOnly",
  "addToNotebook",
  "removeFromNotebook",
  "removeFromAllNotebooks",
  "changePassword",
  "disconnectSSE",
  "connectSSE",
  "init",
  "setup",
  "host",
  "writeEncrypted",
  "writeMulti",
  "write",
  "removeMulti",
  "clear",
  "import",
  "export",
  "dropTable",
  "exec",
  "vaultUnlock",
  "vaultLock",
  "vaultAdd",
  "vaultRemove",
  "vaultCreate",
  "vaultClear",
  "publish",
  "unpublish",
  "send",
  "fetch",
];

function validateWriteDatabase(value: unknown): NotesnookWriteDatabase {
  if (!value || typeof value !== "object") {
    throw adapterError(
      "invalid_input",
      "Notesnook write adapter: injected source must be an object",
    );
  }
  const record = value as Record<string, unknown>;
  for (const slot of REQUIRED_WRITE_SLOTS) {
    if (typeof record[slot] !== "function") {
      throw adapterError(
        "invalid_input",
        "Notesnook write adapter: injected source is missing a required slot",
      );
    }
  }
  for (const name of FORBIDDEN_WRITE_NAMES) {
    if (name in record && typeof record[name] !== "undefined") {
      throw adapterError(
        "invalid_input",
        "Notesnook write adapter: injected source exposes a forbidden escape hatch",
      );
    }
  }
  return value as NotesnookWriteDatabase;
}

function resolveRecoveryJournal(value: unknown): NotesnookRecoveryJournal | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) {
    throw adapterError("invalid_input", "Notesnook write adapter: invalid recovery journal");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.record !== "function" || typeof record.snapshot !== "function") {
    throw adapterError("invalid_input", "Notesnook write adapter: invalid recovery journal");
  }
  return Object.freeze({
    record: (marker: Parameters<NotesnookRecoveryJournal["record"]>[0]) =>
      Reflect.apply(record.record as (...args: unknown[]) => unknown, value, [marker]),
    snapshot: () =>
      Reflect.apply(record.snapshot as (...args: unknown[]) => unknown, value, []) as ReturnType<
        NotesnookRecoveryJournal["snapshot"]
      >,
  });
}

function resolveSyncRowBudget(value: unknown): NotesnookSyncRowBudgetSeam | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) {
    throw adapterError("invalid_input", "Notesnook write adapter: invalid sync row budget seam");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.checkSyncRowCapacity !== "function") {
    throw adapterError("invalid_input", "Notesnook write adapter: invalid sync row budget seam");
  }
  return Object.freeze({
    checkSyncRowCapacity: (candidate: {
      readonly syncRowBytes: number;
      readonly noteId?: string;
    }) =>
      Reflect.apply(record.checkSyncRowCapacity as (...args: unknown[]) => unknown, value, [
        candidate,
      ]),
  });
}

function resolveCodec(codec: unknown): NotesnookWriteMarkdownCodec {
  if (!codec || typeof codec !== "object") {
    throw adapterError(
      "invalid_input",
      "Notesnook write adapter: injected codec must be an object",
    );
  }
  const record = codec as Record<string, unknown>;
  if (typeof record.encodeMarkdown !== "function") {
    throw adapterError(
      "invalid_input",
      "Notesnook write adapter: injected codec is missing encodeMarkdown()",
    );
  }
  if (typeof record.appendMarkdownToStoredContent !== "function") {
    throw adapterError(
      "invalid_input",
      "Notesnook write adapter: injected codec is missing appendMarkdownToStoredContent()",
    );
  }
  return codec as NotesnookWriteMarkdownCodec;
}
