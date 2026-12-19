/**
 * Production live→read-only projection.
 *
 * Stage 3 first proof wiring (§13.7 of `docs/implementation-plan-v1.5.md`):
 * the production runtime flattens the live `@notesnook/core@8.1.3`
 * `Database` instance behind the closed
 * {@link NotesnookReadOnlyDatabase} structural interface that the
 * read-only adapter consumes.  No raw `Database`, no `user`, no
 * `tokenManager`, no `kv`, no `transport`, no file storage, and no
 * mutator is exposed through the projection.
 *
 * Source of truth
 * ---------------
 *
 * The flatten surface is rooted in the verified pinned d.ts at
 * `node_modules/@notesnook/core/dist/index.d.ts`:
 *
 *   - `Database.syncer: SyncManager` → `syncer.start({type, force?,
 *     offlineMode?}): Promise<boolean>`.  We forward ONLY
 *     `type: "fetch"`.  Any other discriminator (including `"full"`,
 *     which includes a send phase, and `"send"` itself) is
 *     rejected by the projection before it reaches upstream.
 *   - `Database.notebooks: Notebooks` → `notebooks.all.ids()` +
 *     `notebooks.all.items()` (both per the d.ts).  We list notebook
 *     ids and then fetch each one through `notebooks.notebook(id)`
 *     so the projection can coerce each result through the narrow
 *     {@link NotesnookReadOnlyNotebookSummary} shape.
 *   - `Database.notes: Notes` → `notes.all.ids()` for the bounded note
 *     list, followed by `notes.note(id): Promise<Note | undefined>` for
 *     per-id metadata reads.  Note bodies / encrypted content /
 *     attachments are intentionally not part of the seam.
 *   - `Database.lookup: Lookup` → `lookup.notes(query)` /
 *     `lookup.notebooks(query)` returning `SearchResults<Note>` /
 *     `SearchResults<Notebook>`.  We use `.items(cap + 1)` (R5) so the
 *     upstream query is bounded, keep only each record's own `id`, and
 *     project each id back through `notes.note(id)` /
 *     `notebooks.notebook(id)` so the metadata is validated through the
 *     same coerced path.  `.ids()` is the fallback when `items` is absent.
 *   - `Database.lastSynced(): Promise<number>` and
 *     `Database.hasUnsyncedChanges(): Promise<boolean>` are forwarded
 *     verbatim.
 *
 * The projection is structural, not nominal: it accepts any object
 * shaped like `NotesnookLiveDatabase` (see
 * `src/core/notesnook-core-adapter.ts`) so the offline tests can drive
 * the same code path with an injected fake module.  No `instanceof`
 * check; every required slot is read through the same hostile-proxy
 * safe getter pattern that `createNotesnookLiveCoreFactory` uses
 * for its user / token / kv slots.
 *
 * Non-goals
 * ---------
 *
 *   - This module does NOT authenticate.  Authentication is owned by
 *     the Stage 2B-live factory and runner; the projection assumes
 *     the supplied `Database` is already open and synced.
 *   - This module does NOT call `db.syncer.stop()`, `db.syncer.start`
 *     with `"send"`, `db.reset()`, `db.changePassword()`,
 *     `db.disconnectSSE()`, `db.connectSSE()`, or any other write or
 *     transport-tier method.  `db.syncer.start` is the only sync
 *     surface used and only the `"fetch"` discriminator flows through.
 *   - This module does NOT expose a raw `Database`, a raw `SyncManager`,
 *     a raw `Notebooks` / `Notes` / `Lookup`, or any per-slot escape
 *     hatch.  The structural projection is the entire surface.
 *   - This module does NOT cache or pre-read note bodies, encrypted
 *     content, or attachment metadata.  The Stage 3 first proof is
 *     metadata-only.
 *
 * Categorical errors
 * ------------------
 *
 * Every projection failure (missing slot, hostile getter, hostile
 * return value, discriminator mismatch) maps to a categorical,
 * chain-free {@link NotesnookReadOnlyProjectionError}.  The predicate
 * {@link isNotesnookReadOnlyProjectionError} recognises them by
 * identity (a `WeakSet<object>` keyed on object identity), exactly as
 * the live factory and the read-only adapter do.  No `cause`,
 * no `__context__`, no upstream message bytes are forwarded.
 */

import { STAGING_READ_ROW_BYTES } from "./size-limits.js";
import { syncRowBytes } from "./sync-row-bytes.js";

import {
  createReadOnlyRevisionToken,
  isNotesnookReadOnlyAdapterError,
  type NotesnookReadOnlyContentDiagnostic,
  type NotesnookReadOnlyContentMarker,
  type NotesnookReadOnlyContentType,
  type NotesnookReadOnlyDatabase,
  type NotesnookReadOnlyNoteMetadata,
} from "./notesnook-readonly-adapter.js";
import type { NotesnookLiveDatabase } from "./notesnook-core-adapter.js";
import { isExactFetchRequest } from "./readonly-sync-shape.js";

type ReadOnlyRevisionToken = NonNullable<NotesnookReadOnlyNoteMetadata["revision"]>;

// ---------------------------------------------------------------------------
// Allowlisted sync types.
//
// We mirror the structural `SyncOptions` literal set
// `{ type: "full" | "fetch" | "send", force?: boolean, offlineMode?: boolean }`
// from `@notesnook/core@8.1.3` and NARROW it to the truly read-only
// `"fetch"` operation. Upstream `Sync.start({type: "full"})` performs
// a fetch followed by a send, so `"full"` is not safe here.
// ---------------------------------------------------------------------------

export type NotesnookReadOnlyProjectionSyncType = "fetch";

const VALID_PROJECTION_SYNC_TYPES: ReadonlySet<NotesnookReadOnlyProjectionSyncType> = new Set([
  "fetch",
]);

// ---------------------------------------------------------------------------
// Categorical error.
//
// Adapter-style categorical, chain-free error.  Identified by object
// identity through a module-private `WeakSet`.  `cause` and
// `__context__` are explicitly cleared so a hostile getter cannot
// smuggle upstream payloads (which may carry token bytes, paths, or
// note corpus data) out of the projection boundary.
// ---------------------------------------------------------------------------

const PROJECTION_ERRORS = new WeakSet<object>();

/**
 * Categorical, chain-free projection error.
 */
export class NotesnookReadOnlyProjectionError extends Error {
  constructor(message: string) {
    super(message);
    Object.defineProperty(this, "cause", { configurable: true, value: undefined });
    Object.defineProperty(this, "__context__", { configurable: true, value: undefined });
    Object.defineProperty(this, "name", {
      configurable: true,
      value: "NotesnookReadOnlyProjectionError",
    });
    PROJECTION_ERRORS.add(this);
  }
}

/**
 * Public predicate: is `value` a projection-owned error emitted by
 * this module?  Identified by object identity, not by message text.
 */
export function isNotesnookReadOnlyProjectionError(
  value: unknown,
): value is NotesnookReadOnlyProjectionError {
  return typeof value === "object" && value !== null && PROJECTION_ERRORS.has(value as object);
}

function projectionError(message: string): NotesnookReadOnlyProjectionError {
  return new NotesnookReadOnlyProjectionError(message);
}

// ---------------------------------------------------------------------------
// Public projection.
// ---------------------------------------------------------------------------

/**
 * Structural shape the projection accepts.  Same as
 * {@link NotesnookLiveDatabase} (the constructable instance the
 * pinned real-core factory produces) so a future Stage 3 wiring can
 * hand the live handle straight through without a translation step.
 */
export type NotesnookReadOnlyProjectionSource = NotesnookLiveDatabase;

/**
 * Flatten an already-opened live (or fake) Notesnook `Database`
 * instance behind the closed {@link NotesnookReadOnlyDatabase}
 * interface.  Every slot is read through a hostile-getter-safe
 * accessor; every public method normalises its upstream throw /
 * rejection to a categorical
 * {@link NotesnookReadOnlyProjectionError}.
 *
 * The returned object IS the {@link NotesnookReadOnlyDatabase} the
 * read-only adapter consumes.  No raw `Database`, no slot from the
 * upstream `user` / `tokenManager` / `kv` / `attachments` / `vault` /
 * `content` / `backup` / `monographs` / `reminders` / `tags` /
 * `colors` / `shortcuts` / `relations` / `trash` / `sanitizer` /
 * `noteHistory` / `legacyTags` / `legacyColors` / `legacyNotes` /
 * `legacySettings` / `subscriptions` / `offers` / `debug` / `pricing`
 * collections is reachable through the projection. The projection
 * internally reads `content.findByNoteId(id).locked` and
 * `relations.to(note, "vault")` to decide Vault refusal; it never
 * returns the content record or its data.
 */
export function flattenLiveDatabaseToReadOnly(
  source: NotesnookReadOnlyProjectionSource,
): NotesnookReadOnlyDatabase {
  // Every slot read is hostile-getter-safe: a getter that throws, a
  // proxy that returns a primitive, or a missing slot maps to a
  // categorical projection error before any value leaves this
  // boundary.  We validate ALL required slots up-front so a forged
  // handle is rejected at construction time.
  const syncer = readSyncer(source);
  const notebooks = readManager(
    source,
    "notebooks",
    "Notesnook read-only projection: notebooks slot is unavailable",
  );
  const notes = readManager(
    source,
    "notes",
    "Notesnook read-only projection: notes slot is unavailable",
  );
  const lookup = readManager(
    source,
    "lookup",
    "Notesnook read-only projection: lookup slot is unavailable",
  );
  const lastSyncedFn = readMethod(
    source,
    "lastSynced",
    "Notesnook read-only projection: lastSynced is unavailable",
  );
  const hasUnsyncedFn = readMethod(
    source,
    "hasUnsyncedChanges",
    "Notesnook read-only projection: hasUnsyncedChanges is unavailable",
  );

  // Capture the sync manager's start function once so a hostile proxy
  // cannot flip it out from under us.
  const startFn = readManagerMethod(
    syncer,
    "start",
    "Notesnook read-only projection: syncer.start is unavailable",
  );

  // Capture the notebooks.all getter once so a hostile proxy cannot
  // flip the `all` selector out from under us.  Per the pinned
  // `@notesnook/core@8.1.3` d.ts, `Notebooks.all` is a getter that
  // returns a `FilteredSelector<Notebook>` (with `ids()` and `items()`).
  const notebooksAll = readFilteredSelector(notebooks, "notebooks.all", "Notebooks");
  // Capture the lookup methods once.  Per the d.ts, `Lookup.notes`
  // and `Lookup.notebooks` return `SearchResults<Note>` /
  // `SearchResults<Notebook>` whose `.ids()` yields `string[]`.
  const lookupNotesFn = readManagerMethod(
    lookup,
    "notes",
    "Notesnook read-only projection: lookup.notes is unavailable",
  );
  const lookupNotebooksFn = readManagerMethod(
    lookup,
    "notebooks",
    "Notesnook read-only projection: lookup.notebooks is unavailable",
  );

  // Capture the notebook/notes lookup methods once.
  const notebookFn = readManagerMethod(
    notebooks,
    "notebook",
    "Notesnook read-only projection: notebooks.notebook is unavailable",
  );
  const notebookNotesFn = readOptionalManagerMethod(notebooks, "notes");
  // Notebook records do not carry parentId in the pinned core. The
  // read-only breadcrumbs API is therefore required to prove ancestry.
  const breadcrumbsFn = readOptionalManagerMethod(notebooks, "breadcrumbs");
  const noteFn = readManagerMethod(
    notes,
    "note",
    "Notesnook read-only projection: notes.note is unavailable",
  );
  const contentFindByNoteIdFn = readOptionalContentFindByNoteId(source);
  // Pure by-id content read (`content.collection.get`), used instead of
  // `findByNoteId` whenever the note names its content row. `findByNoteId`
  // runs core's `preProcess`, which on an id-less row rewrites the HTML and
  // persists it (issue #366) on this thread; `collection.get` is a plain
  // select and never rewrites. The metadata-only read never comes here at all
  // (the handler answers it before any snapshot). See readContentRecord below.
  const contentByIdFn = readOptionalContentById(source);
  const relationsFromFn = readOptionalRelationsFrom(source);
  const relationsToFn = readOptionalRelationsTo(source);
  /**
   * Count the vault links on a note.  Metadata only; nothing is decrypted.
   *
   * `count()` does not filter on `relations.deleted`, but `unlink()` rewrites
   * the row as `REPLACE INTO relations (id, dateModified, deleted, synced)`.
   * `fromType`, `fromId`, `toType` and `toId` are nullable with no default, so
   * a removed link ends up with every link column NULL and the lookup in
   * `buildRelationsQuery()` cannot match it.  Removed links are therefore not
   * counted, by the row's shape rather than by a filter.
   *
   * That is core's mechanism, not a documented promise.  If another client
   * ever pushed a removal with its link columns still filled in, this would
   * answer "linked", and the note would be withheld.  Wrong, but it fails
   * closed.
   *
   * Anything other than a non-negative integer (including a missing or
   * throwing probe) is an error, because an unknown count must never read as
   * "no links".
   */
  const readVaultLinkCount = async (noteId: string): Promise<number> => {
    if (relationsToFn === undefined) {
      throw projectionError("Notesnook read-only projection: relations.to is unavailable");
    }
    const relationsArray = await callThrough(
      relationsToFn,
      [{ id: noteId, type: "note" }, "vault"],
      "Notesnook read-only projection: relations.to rejected",
    );
    if (
      relationsArray === undefined ||
      relationsArray === null ||
      typeof relationsArray !== "object"
    ) {
      throw projectionError(
        "Notesnook read-only projection: relations.to returned an invalid RelationsArray",
      );
    }
    let countFn: unknown;
    try {
      countFn = (relationsArray as { count?: unknown }).count;
    } catch {
      throw projectionError(
        "Notesnook read-only projection: relations RelationsArray.count could not be read",
      );
    }
    if (typeof countFn !== "function") {
      throw projectionError(
        "Notesnook read-only projection: relations.to did not return a RelationsArray",
      );
    }
    let raw: unknown;
    try {
      raw = Reflect.apply(countFn, relationsArray, []);
    } catch {
      throw projectionError(
        "Notesnook read-only projection: relations RelationsArray.count threw synchronously",
      );
    }
    const resolved = await callThenable(
      raw as PromiseLike<unknown>,
      "relations.to(...).count",
      (value) => value,
    );
    if (typeof resolved !== "number" || !Number.isInteger(resolved) || resolved < 0) {
      throw projectionError(
        "Notesnook read-only projection: relations RelationsArray.count did not return a non-negative integer",
      );
    }
    return resolved;
  };

  /**
   * The content row id a note record names, or undefined when it names none
   * (or names something that is not a usable id).  A hostile getter is a
   * categorical error, never a silent "no content".
   */
  const noteContentId = (note: unknown): string | undefined => {
    if (note === undefined || note === null || typeof note !== "object") return undefined;
    try {
      const contentId = (note as Record<string, unknown>).contentId;
      return typeof contentId === "string" && contentId.length > 0 ? contentId : undefined;
    } catch {
      throw projectionError("Notesnook read-only projection: note contentId getter threw");
    }
  };

  /**
   * Read one note's content record.  `content.findByNoteId` runs
   * `preProcess`, which on an id-less row inserts block ids and persists the
   * enlarged row on this thread (issue #366) before any size gate sees it.
   * When the note record names its content row (`contentId`), the pure by-id
   * `content.collection.get` is used instead: a plain select with no rewrite.
   * When it names none, the by-note lookup is restored exactly as main had it
   * (see below).  The raw database is never returned: callers get the content
   * record or undefined, exactly as before.
   */
  const readContentRecord = async (id: string, note: unknown): Promise<unknown> => {
    const contentId = noteContentId(note);
    if (contentByIdFn !== undefined && contentId !== undefined) {
      const row = await callThrough(
        contentByIdFn,
        [contentId],
        "Notesnook read-only projection: content.collection.get rejected",
      );
      // Legacy `tiny` rows are converted to tiptap by core's `preProcess`; the
      // bridge does not reimplement that conversion, so they keep the by-note
      // path (the app migrated this format long ago, and reimplementing the
      // conversion would be exactly the simulation drift the block-id strategy
      // rejects). Every tiptap/html row takes the raw path.
      if (
        row !== null &&
        typeof row === "object" &&
        (row as { type?: unknown }).type === "tiny" &&
        contentFindByNoteIdFn !== undefined
      ) {
        // Core's tiny -> tiptap conversion runs inside findByNoteId and
        // persists its result.  A tiny row already over the read threshold
        // can only be refused downstream, so measure its raw P first and
        // return it unconverted: no conversion and no persist.
        let rawBytes: number;
        try {
          rawBytes = syncRowBytes(row as Record<string, unknown>);
        } catch {
          throw projectionError("unsupported_content");
        }
        if (rawBytes > STAGING_READ_ROW_BYTES) return row;
        return callThrough(
          contentFindByNoteIdFn,
          [id],
          "Notesnook read-only projection: content.findByNoteId rejected",
        );
      }
      return row;
    }
    // No content id (or no by-id reader): main's by-note lookup, unchanged.
    // A record that names no content row has no by-id address, so this is the
    // only way to see a row that is nevertheless stored for its noteId, and a
    // lock answer may never fail open by skipping it.
    //
    // Residual, documented: this class still pays core's preProcess rewrite
    // for id-less rows over 1 MiB.  It has not been observed in real core
    // databases (core mints contentId for every content-bearing note), and
    // lock correctness takes precedence over the rewrite-avoidance residual
    // for it.  A pure by-noteId SELECT would need new raw SQL plumbing, which
    // this step deliberately does not add.
    if (contentFindByNoteIdFn === undefined) return undefined;
    return callThrough(
      contentFindByNoteIdFn,
      [id],
      "Notesnook read-only projection: content.findByNoteId rejected",
    );
  };

  /**
   * The lock probe over {@link readContentRecord}.  With neither reader
   * available the record is unprobed, not absent: a missing probe must never
   * read as "no content".
   */
  const readLockedState = async (id: string, note: unknown): Promise<LockedStateRead> => {
    const contentId = noteContentId(note);
    if (contentByIdFn !== undefined && contentId !== undefined) {
      // The by-id reader is keyed by CONTENT id; the note id passed to the
      // probe would miss the row and read as "absent".
      return readLockedStateDetailed(
        () => contentByIdFn(contentId),
        id,
        "Notesnook read-only projection: content.collection.get rejected",
      );
    }
    // No content id (or no by-id reader): main's by-note lookup.  For a note
    // whose contentId is NULL but whose row exists (and may be locked) this is
    // the only address, and answering "unlocked" without it would fail open.
    if (contentFindByNoteIdFn !== undefined) {
      return readLockedStateDetailed(contentFindByNoteIdFn, id);
    }
    return { record: "unprobed" };
  };

  /**
   * The one lock rule every surface uses.  Metadata only; nothing is
   * decrypted, and no title or body is read.
   *
   * `undecidable` is not a guess: callers that must answer either throw it
   * (`readNoteLockState`) or withhold the flag (`noteMetadata`).
   */
  const classifyNoteLockState = async (
    id: string,
    note: unknown,
  ): Promise<"locked" | "unlocked" | "undecidable"> => {
    // A note record that is not an object cannot carry either signal, and
    // reading `contentId` off it would silently look like "no content".  That
    // is "cannot decide", the same verdict `readNoteBodyPresence` gives.
    if (note === undefined || note === null || typeof note !== "object") return "undecidable";
    const read = await readLockedState(id, note);
    // Core marks `Note.locked` deprecated and never stores it (there is no such
    // column), so a marker can only come from a fake or an old record shape.
    // It may only make the answer stricter, never looser: `true` beats even a
    // readable content record, so discovery, metadata and `notes.get` agree.
    const metadataLocked = readOptionalNoteLockedMarker(note);
    if (metadataLocked === true) return "locked";
    // A Vault lock is a `vault → note` link, not a column on the note or its
    // content, so neither record can settle the question alone.  Anything that
    // would otherwise be reported unlocked is checked against that link first,
    // and a probe that cannot answer stays undecidable rather than guessing.
    const vaultLinks = async (): Promise<number | undefined> => {
      try {
        return await readVaultLinkCount(id);
      } catch {
        // No usable Vault probe.  That is "cannot decide", not an error: the
        // lock state refuses and metadata simply claims nothing.  A content
        // probe that failed above still throws for both.
        return undefined;
      }
    };
    if (read.record === "present") {
      if (read.locked === true) return "locked";
      // A readable content record does not settle the lock: a note the vault has
      // locked carries a `vault → note` link, and a record that reads
      // `locked: false` (or carries no flag) can still belong to such a note.
      const links = await vaultLinks();
      if (links === undefined) return "undecidable";
      if (links > 0) return "locked";
      // Legacy fallback: a record that says `locked: false` is unlocked, and a
      // record with no flag of its own falls back to the note's `false` marker.
      // A `true` marker never reaches here (it returned above).
      if (read.locked === false || metadataLocked === false) return "unlocked";
    }
    // No content record, so there is no lock flag to read.  That alone also
    // describes a locked note whose content has not arrived, so the Vault link
    // decides first: a linked note is locked whether or not it names a content
    // row.  Only then does the absence of a `contentId` make it genuinely
    // empty; a named content row that is missing is content still to arrive.
    if (read.record === "absent") {
      const links = await vaultLinks();
      if (links === undefined) return "undecidable";
      if (links > 0) return "locked";
      if (!noteNamesContent(note)) return "unlocked";
    }
    return "undecidable";
  };
  /** Whether the note record names a content row (`contentId` set to anything). */
  const noteNamesContent = (note: unknown): boolean => {
    try {
      const contentId = (note as Record<string, unknown>).contentId;
      return contentId !== undefined && contentId !== null;
    } catch {
      throw projectionError("Notesnook read-only projection: note contentId getter threw");
    }
  };
  const notebookHasNoteViaRelations = async (
    notebookId: string,
    noteId: string,
  ): Promise<boolean> => {
    const relationsArray = await callThrough(
      relationsFromFn as (...args: unknown[]) => unknown,
      [{ id: notebookId, type: "notebook" }, "note"],
      "Notesnook read-only projection: relations.from rejected",
    );
    if (
      relationsArray === undefined ||
      relationsArray === null ||
      typeof relationsArray !== "object"
    ) {
      throw projectionError(
        "Notesnook read-only projection: relations.from returned an invalid RelationsArray",
      );
    }
    let hasFn: unknown;
    try {
      hasFn = (relationsArray as { has?: unknown }).has;
    } catch {
      throw projectionError(
        "Notesnook read-only projection: relations RelationsArray.has could not be read",
      );
    }
    if (typeof hasFn !== "function") {
      throw projectionError(
        "Notesnook read-only projection: relations.from did not return a RelationsArray",
      );
    }
    let raw: unknown;
    try {
      raw = Reflect.apply(hasFn, relationsArray, [noteId]);
    } catch {
      throw projectionError(
        "Notesnook read-only projection: relations RelationsArray.has threw synchronously",
      );
    }
    const resolved = await callThenable(
      raw as PromiseLike<unknown>,
      "relations.from(...).has",
      (value) => value,
    );
    if (typeof resolved !== "boolean") {
      throw projectionError(
        "Notesnook read-only projection: relations RelationsArray.has did not return a boolean",
      );
    }
    return resolved;
  };
  /**
   * Resolve EVERY notebook a note is directly attached to, and separately
   * whether its absence from all of them is CONFIRMED.
   *
   * `complete` reports whether the enumeration can be trusted as the whole
   * membership set: the notebook list was not cut off at the enumeration cap
   * and at least one membership source is available.  Authorization must
   * fail closed when it is false, because a partial set would let a denied
   * notebook go unevaluated.
   *
   * Absence is confirmed only when the relations probe is available, the
   * list was complete, and every notebook positively reported the note as
   * not a member.  Any thrown error propagates (fail closed).
   */
  const resolveNotebookMembership = async (
    noteId: string,
  ): Promise<{
    readonly notebookIds: readonly string[];
    readonly absent: boolean;
    readonly complete: boolean;
  }> => {
    const sourcesAvailable = notebookNotesFn !== undefined || relationsFromFn !== undefined;
    if (!sourcesAvailable) return { notebookIds: [], absent: false, complete: false };
    // Strict: an unavailable or malformed index must never look like an empty
    // vault, or absence would be "confirmed" against nothing.
    const allNotebookIds = await readStrictSelectorIds(notebooksAll, "notebooks.all.ids");
    const notebookIds = truncateIds(allNotebookIds, MAX_LIST_NOTEBOOKS);
    // Reaching the cap means the list may have been truncated, so neither
    // "no notebook contains it" nor "these are all its notebooks" can be
    // proven.
    const listComplete = allNotebookIds.length < MAX_LIST_NOTEBOOKS;
    const found: string[] = [];
    const remember = (notebookId: string): void => {
      if (!found.includes(notebookId)) found.push(notebookId);
    };
    if (relationsFromFn !== undefined) {
      for (const notebookId of notebookIds) {
        if (await notebookHasNoteViaRelations(notebookId, noteId)) remember(notebookId);
      }
    }
    if (found.length === 0 && notebookNotesFn !== undefined) {
      for (const notebookId of notebookIds) {
        const rawNoteIds = await callThrough(
          notebookNotesFn,
          [notebookId],
          "Notesnook read-only projection: notebooks.notes rejected",
        );
        if (!Array.isArray(rawNoteIds)) {
          throw projectionError(
            "Notesnook read-only projection: notebooks.notes returned invalid ids",
          );
        }
        for (const candidateId of rawNoteIds) {
          if (candidateId === noteId) remember(notebookId);
        }
      }
    }
    return {
      notebookIds: found,
      absent: found.length === 0 && listComplete && relationsFromFn !== undefined,
      complete: listComplete && sourcesAvailable,
    };
  };
  // Build the closed seam.  Every method is async; every throw /
  // reject maps to a categorical projection error.  Upstream
  // categorical notesnook-adapter errors propagate unchanged so
  // their chain-free invariants are preserved end-to-end.
  const seam: NotesnookReadOnlyDatabase = Object.freeze({
    lastSynced: async (): Promise<number> => {
      const raw = await callThrough(
        lastSyncedFn,
        [],
        "Notesnook read-only projection: lastSynced rejected",
      );
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
        throw projectionError(
          "Notesnook read-only projection: lastSynced returned an invalid timestamp",
        );
      }
      return raw;
    },

    hasUnsyncedChanges: async (): Promise<boolean> => {
      const raw = await callThrough(
        hasUnsyncedFn,
        [],
        "Notesnook read-only projection: hasUnsyncedChanges rejected",
      );
      if (typeof raw !== "boolean") {
        throw projectionError(
          "Notesnook read-only projection: hasUnsyncedChanges did not return a boolean",
        );
      }
      return raw;
    },

    sync: async (options: {
      type: NotesnookReadOnlyProjectionSyncType;
      force?: boolean;
    }): Promise<boolean> => {
      const syncType = options?.type;
      if (!VALID_PROJECTION_SYNC_TYPES.has(syncType as NotesnookReadOnlyProjectionSyncType)) {
        // Categorical rejection.  No upstream call is made.
        throw projectionError('Notesnook read-only projection: sync type must be "fetch"');
      }
      if (options?.force !== undefined) {
        throw projectionError("Notesnook read-only projection: sync force is out of scope");
      }
      if (!isExactFetchRequest(options)) {
        // The same shape rule the read-only adapter enforces: only `type` may be
        // present, as an own property of a plain object.  Silently dropping an
        // extra field let a caller believe it asked for something this boundary
        // never honoured.
        throw projectionError(
          'Notesnook read-only projection: sync request must carry only "type"',
        );
      }
      const syncArgs: { type: NotesnookReadOnlyProjectionSyncType } = {
        type: syncType,
      };
      const result = await callThrough(
        startFn,
        [syncArgs],
        "Notesnook read-only projection: syncer.start rejected",
      );
      if (typeof result !== "boolean") {
        throw projectionError(
          "Notesnook read-only projection: syncer.start did not return a boolean",
        );
      }
      return result;
    },

    listNotebooks: async (): Promise<
      NotesnookReadOnlyDatabase["listNotebooks"] extends () => Promise<infer R> ? R : never
    > => {
      const ids = await readFilteredSelectorIds(notebooksAll, "notebooks.all.ids");
      // PR-65 P1-5a — read-side corpus bound.  Truncate the source
      // id array at the published cap so a large notebook list cannot
      // drive an unbounded number of follow-up `notebooks.notebook(id)`
      // calls.
      const boundedNotebookIds = truncateIds(ids, MAX_LIST_NOTEBOOKS);
      const summaries: Array<{
        readonly id: string;
        readonly title: string;
        readonly dateCreated?: number;
        readonly dateModified?: number;
      }> = [];
      for (const id of boundedNotebookIds) {
        const notebook = await callThrough(
          notebookFn,
          [id],
          "Notesnook read-only projection: notebooks.notebook rejected",
        );
        if (notebook === undefined || notebook === null) continue;
        const summary = coerceUpstreamNotebookToSummary(notebook);
        if (summary !== undefined) summaries.push(summary);
      }
      return summaries as never;
    },

    // Boot-time settings indexing uses a separate, full enumeration. It
    // proves every parent through the pinned read-only breadcrumbs API and
    // intentionally does not inherit the RPC corpus cap.
    //
    // When the live core does not expose `notebooks.breadcrumbs` (e.g.
    // older DB instances or partial mocks) the projection falls back to
    // root-only summaries.  The resolver's hierarchy-proof then accepts
    // single-segment paths only; nested paths surface as `not_found`
    // rather than a generic `service_unavailable`.  This keeps the
    // destructive-delete seam available on every supported DB shape.
    listNotebooksWithParents: async (): Promise<
      NotesnookReadOnlyDatabase["listNotebooks"] extends () => Promise<infer R> ? R : never
    > => {
      const ids = await readFilteredSelectorIds(notebooksAll, "notebooks.all.ids");
      const summaries: Array<{
        readonly id: string;
        readonly title: string;
        readonly parentId?: string;
        readonly dateCreated?: number;
        readonly dateModified?: number;
      }> = [];
      if (breadcrumbsFn === undefined) {
        // Fallback: enumerate without parent proof.  Every notebook is
        // treated as a root; the resolver still produces a stable id↔title
        // index so single-segment paths resolve correctly.
        for (const id of ids) {
          let notebook: unknown;
          try {
            notebook = await callThrough(
              notebookFn,
              [id],
              "Notesnook read-only projection: notebooks.notebook rejected",
            );
          } catch {
            continue;
          }
          if (notebook === undefined || notebook === null) continue;
          let summary: ReturnType<typeof coerceUpstreamNotebookToSummary>;
          try {
            summary = coerceUpstreamNotebookToSummary(notebook);
          } catch {
            continue;
          }
          if (summary === undefined) continue;
          summaries.push(summary);
        }
        return summaries as never;
      }
      // Breadcrumbs path.  If the live core throws (e.g. an older DB
      // exposes the slot but the call rejects), fall back to root-only
      // enumeration so the destructive-delete seam stays available.
      let breadcrumbsUsable = true;
      for (const id of ids) {
        let notebook: unknown;
        try {
          notebook = await callThrough(
            notebookFn,
            [id],
            "Notesnook read-only projection: notebooks.notebook rejected",
          );
        } catch {
          continue;
        }
        if (notebook === undefined || notebook === null) continue;
        let summary: ReturnType<typeof coerceUpstreamNotebookToSummary>;
        try {
          summary = coerceUpstreamNotebookToSummary(notebook);
        } catch {
          continue;
        }
        if (summary === undefined) continue;
        let parentId: string | undefined;
        if (breadcrumbsUsable) {
          try {
            parentId = await readNotebookParentId(breadcrumbsFn, id, summary);
          } catch {
            // Breadcrumbs rejected mid-enumeration: drop to root-only
            // summaries so a partial failure does not break the seam.
            breadcrumbsUsable = false;
            parentId = undefined;
          }
        }
        summaries.push(parentId === undefined ? summary : { ...summary, parentId });
      }
      return summaries as never;
    },

    // STRICT counterpart of `listNotebooksWithParents` for settings/policy paths
    // and discovery visibility.  Unlike the tolerant method it never falls back
    // to root-only summaries and never skips a record: breadcrumbs are required,
    // and every enumerated id must yield a valid notebook (matching id) with a
    // valid parent result whose parent is itself enumerated.  Any failure is a
    // fixed-message projection error carrying no cause, id, title or path.
    // The enumeration is bounded by `MAX_LIST_NOTEBOOKS`: a larger id array is
    // rejected before any per-id read rather than truncated, so the hierarchy is
    // always complete or absent.
    listNotebooksWithParentsStrict: async (): Promise<
      NotesnookReadOnlyDatabase["listNotebooks"] extends () => Promise<infer R> ? R : never
    > => {
      if (breadcrumbsFn === undefined) {
        throw projectionError("Notesnook read-only projection: notebooks.breadcrumbs unavailable");
      }
      const ids = await readStrictSelectorIds(notebooksAll, "notebooks.all.ids");
      // Availability bound.  Unlike the tolerant `listNotebooks` seam, this
      // hierarchy may never be truncated: a partial strict hierarchy would
      // let a policy/visibility decision resolve against a notebook set the
      // live vault does not actually have (fail-open).  So an enumeration
      // larger than the published cap is rejected categorically BEFORE the
      // per-id `notebook(id)` / `breadcrumbs(id)` enrichment loop runs.
      // Nothing is read, nothing is truncated, no id byte leaks.
      if (ids.length > MAX_LIST_NOTEBOOKS) {
        throw projectionError("Notesnook read-only projection: notebook hierarchy is too large");
      }
      const summaries: Array<{
        readonly id: string;
        readonly title: string;
        readonly parentId?: string;
        readonly dateCreated?: number;
        readonly dateModified?: number;
      }> = [];
      for (const id of ids) {
        const notebook = await callThrough(
          notebookFn,
          [id],
          "Notesnook read-only projection: notebooks.notebook rejected",
        );
        const summary = coerceUpstreamNotebookToSummary(notebook);
        if (summary === undefined || summary.id !== id) {
          throw projectionError("Notesnook read-only projection: notebook record is invalid");
        }
        const parentId = await readNotebookParentId(breadcrumbsFn, id, summary);
        summaries.push(parentId === undefined ? summary : { ...summary, parentId });
      }
      const enumerated = new Set(summaries.map((summary) => summary.id));
      for (const summary of summaries) {
        if (summary.parentId !== undefined && !enumerated.has(summary.parentId)) {
          throw projectionError(
            "Notesnook read-only projection: notebook parent is not enumerated",
          );
        }
      }
      return summaries as never;
    },

    listNotes: async (): Promise<
      NotesnookReadOnlyDatabase["listNotes"] extends () => Promise<infer R> ? R : never
    > => {
      const notesAll = readFilteredSelector(notes, "notes.all", "Notes");
      const ids = await readFilteredSelectorIds(notesAll, "notes.all.ids");
      // PR-65 P1-5a — read-side corpus bound.  The source query did
      // not accept a limit so we stop iterating after the published
      // cap so a large corpus cannot drive an unbounded number of
      // follow-up `notes.note(id)` calls.
      const boundedIds = truncateIds(ids, MAX_LIST_NOTES);
      const metadata: Array<{
        readonly id: string;
        readonly title: string;
        readonly dateCreated?: number;
        readonly dateModified?: number;
        readonly notebookId?: string;
        readonly pinned?: boolean;
        readonly favorite?: boolean;
        readonly localOnly?: boolean;
        readonly conflicted?: boolean;
        readonly locked?: boolean;
      }> = [];
      for (const id of boundedIds) {
        const note = await callThrough(
          noteFn,
          [id],
          "Notesnook read-only projection: notes.note rejected",
        );
        if (note === undefined || note === null) continue;
        const noteMetadata = coerceUpstreamNoteToMetadata(note);
        if (noteMetadata === undefined) continue;
        // The same rule as the single-note path, so a batch caller cannot see a
        // different lock answer than `notes.get` would act on.
        metadata.push(
          (await classifyNoteLockState(id, note)) === "locked"
            ? { ...noteMetadata, locked: true }
            : noteMetadata,
        );
      }
      return metadata as never;
    },

    findNotesByTitle: async (title: string): Promise<NotesnookReadOnlyNoteMetadata[]> => {
      if (typeof title !== "string" || title.length === 0) {
        throw projectionError(
          "Notesnook read-only projection: note title must be a non-empty string",
        );
      }
      const noteResults = await callThrough(
        lookupNotesFn,
        [title],
        "Notesnook read-only projection: lookup.notes rejected",
      );
      // Ask for one hit past the cap: receiving `cap + 1` ids is how the
      // overflow is detected, so the upstream query stays bounded.
      const noteIds = await readSearchResultItemIds(
        noteResults,
        "lookup.notes",
        MAX_SEARCH_HITS + 1,
      );
      if (noteIds.length > MAX_SEARCH_HITS) {
        throw projectionError("Notesnook read-only projection: title candidate set is too large");
      }
      const metadata: NotesnookReadOnlyNoteMetadata[] = [];
      for (const id of truncateIds(noteIds, MAX_SEARCH_HITS)) {
        const note = await callThrough(
          noteFn,
          [id],
          "Notesnook read-only projection: notes.note rejected",
        );
        if (note === undefined || note === null) continue;
        const noteMetadata = coerceUpstreamNoteToMetadata(note, true);
        if (noteMetadata !== undefined) metadata.push(noteMetadata);
      }
      return metadata;
    },

    findNoteIdsByNotebook: async (notebookId: string): Promise<string[]> => {
      if (typeof notebookId !== "string" || notebookId.length === 0) {
        throw projectionError(
          "Notesnook read-only projection: notebook id must be a non-empty string",
        );
      }
      if (notebookNotesFn === undefined) {
        throw projectionError("Notesnook read-only projection: notebooks.notes is unavailable");
      }
      const rawIds = await callThrough(
        notebookNotesFn,
        [notebookId],
        "Notesnook read-only projection: notebooks.notes rejected",
      );
      if (
        !Array.isArray(rawIds) ||
        rawIds.some((id): id is unknown => typeof id !== "string" || id.length === 0)
      ) {
        throw projectionError(
          "Notesnook read-only projection: notebooks.notes returned invalid ids",
        );
      }
      return rawIds;
    },

    /**
     * Direct, bounded notebook membership probe used by the
     * exact-path resolver when `notebooks.notes` refuses an
     * oversized corpus.  Backs onto
     * `db.relations.from({id: notebookId, type: 'notebook'}, 'note').has(noteId)`
     * per the pinned `@notesnook/core@8.1.3` d.ts.  Returns
     * `undefined` when `db.relations` is unavailable so the resolver
     * falls back to corpus enumeration.
     */
    ...(relationsFromFn === undefined
      ? {}
      : {
          hasNoteInNotebook: async (notebookId: string, noteId: string): Promise<boolean> => {
            if (typeof notebookId !== "string" || notebookId.length === 0) {
              throw projectionError(
                "Notesnook read-only projection: notebook id must be a non-empty string",
              );
            }
            if (typeof noteId !== "string" || noteId.length === 0) {
              throw projectionError(
                "Notesnook read-only projection: note id must be a non-empty string",
              );
            }
            return notebookHasNoteViaRelations(notebookId, noteId);
          },
        }),

    noteMetadata: async (
      id: string,
    ): Promise<
      NotesnookReadOnlyDatabase["noteMetadata"] extends (i: string) => Promise<infer R> ? R : never
    > => {
      if (typeof id !== "string" || id.length === 0) {
        throw projectionError("Notesnook read-only projection: note id must be a non-empty string");
      }
      const note = await callThrough(
        noteFn,
        [id],
        "Notesnook read-only projection: notes.note rejected",
      );
      if (note === undefined || note === null) return undefined as never;
      const metadata = coerceUpstreamNoteToMetadata(note, true);
      if (metadata === undefined) return undefined as never;
      // The note record's own `notebookId` is one membership, not the whole
      // set: a note can sit in several notebooks and only the relations probe
      // knows about the others.  Union the scalar with the enumeration rather
      // than letting it short-circuit the lookup, which is what let a denied
      // notebook go unevaluated.
      const membership = await resolveNotebookMembership(id);
      const scalarNotebookId = metadata.notebookId;
      const notebookIds =
        scalarNotebookId !== undefined && !membership.notebookIds.includes(scalarNotebookId)
          ? [scalarNotebookId, ...membership.notebookIds]
          : membership.notebookIds;
      // `notebookId` stays the first notebook for compatibility with callers
      // that only ever saw one.  `notebookIds` appears only when the note is
      // genuinely attached to more than one notebook - the case the
      // first-match rule used to hide.  `notebookMembershipComplete` appears
      // only when the enumeration could NOT be trusted, so authorization
      // fails closed; its absence means the set is trustworthy.  Keeping the
      // single-notebook shape byte-identical is deliberate.
      const incomplete = membership.complete ? {} : { notebookMembershipComplete: false };
      const enrichedMetadata =
        notebookIds.length > 1
          ? { ...metadata, notebookId: notebookIds[0], notebookIds, ...incomplete }
          : notebookIds.length === 1
            ? { ...metadata, notebookId: notebookIds[0], ...incomplete }
            : membership.absent
              ? { ...metadata, notebookAbsenceConfirmed: true }
              : { ...metadata, ...incomplete };
      // The flag must agree with `readNoteLockState`, or a caller that trusts it
      // will read a body for a note the lock state calls locked.  It is advisory
      // and only ever asserts "locked": an unresolvable lock state carries no
      // flag, as before, while `readNoteLockState` throws for the same note.
      return (
        (await classifyNoteLockState(id, note)) === "locked"
          ? { ...enrichedMetadata, locked: true }
          : enrichedMetadata
      ) as never;
    },

    readNoteLockState: async (id: string): Promise<"locked" | "unlocked"> => {
      if (typeof id !== "string" || id.length === 0) {
        throw projectionError("Notesnook read-only projection: note id must be a non-empty string");
      }
      const note = await callThrough(
        noteFn,
        [id],
        "Notesnook read-only projection: notes.note rejected",
      );
      const lockState = await classifyNoteLockState(id, note);
      if (lockState === "undecidable") {
        throw projectionError("Notesnook read-only projection: note lock state is unavailable");
      }
      return lockState;
    },

    /**
     * `"bodyless"` only for a note that provably has no body: no content
     * record, no `contentId`, no vault link, and no `locked` marker on the note
     * record (the same signals the lock-state rule uses, plus the marker).
     * Everything else is `"content"`, so a caller that would serve an empty
     * body never does so for a locked or pending note.  A probe that cannot
     * answer throws, and an unread content record is never proof of emptiness.
     */
    readNoteBodyPresence: async (id: string): Promise<"content" | "bodyless"> => {
      if (typeof id !== "string" || id.length === 0) {
        throw projectionError("Notesnook read-only projection: note id must be a non-empty string");
      }
      // The note record is read first: it names the content row, so the
      // content probe below can use the pure by-id reader.
      const note = await callThrough(
        noteFn,
        [id],
        "Notesnook read-only projection: notes.note rejected",
      );
      const read = await readLockedState(id, note);
      if (read.record !== "absent") return "content";
      if (note === undefined || note === null || typeof note !== "object") return "content";
      // A `locked` marker can only make the answer stricter, never looser.
      if (readOptionalNoteLockedMarker(note) === true) return "content";
      if (noteNamesContent(note)) return "content";
      return (await readVaultLinkCount(id)) > 0 ? "content" : "bodyless";
    },

    noteContentDiagnostic: async (id: string): Promise<NotesnookReadOnlyContentDiagnostic> => {
      if (typeof id !== "string" || id.length === 0) {
        throw projectionError("Notesnook read-only projection: note id must be a non-empty string");
      }
      // This diagnostic describes the body, so the lock decides first.  The
      // content record's own flag cannot: core stores a Vault lock as a
      // `vault -> note` relation, so a record reading `locked: false` can still
      // belong to a locked note, and a probe that cannot answer proves nothing.
      const note = await callThrough(
        noteFn,
        [id],
        "Notesnook read-only projection: notes.note rejected",
      );
      if (note === undefined || note === null) return unavailableContentDiagnostic();
      const lockState = await classifyNoteLockState(id, note);
      if (lockState === "locked") throw projectionError("vault_locked");
      if (lockState === "undecidable") throw projectionError("lock_state_unavailable");
      // Unreachable once the gate above refuses an unprobed lock; kept because
      // the content lookup is optional and the narrowing has to hold here.
      if (contentFindByNoteIdFn === undefined && contentByIdFn === undefined)
        return unavailableContentDiagnostic();
      const content = await readContentRecord(id, note);
      return classifyContentDiagnostic(content);
    },

    readOperatorNoteContent: async (id: string) => {
      if (typeof id !== "string" || id.length === 0)
        throw projectionError("Notesnook read-only projection: note id must be a non-empty string");
      if (contentFindByNoteIdFn === undefined && contentByIdFn === undefined)
        throw projectionError("unsupported_content");
      // The note record names the content row, so reading it first keeps the
      // content read on the pure by-id path (no `preProcess` rewrite).
      const note = await callThrough(
        noteFn,
        [id],
        "Notesnook read-only projection: notes.note rejected",
      );
      const value = await readContentRecord(id, note);
      if (value === undefined || value === null || typeof value !== "object")
        throw projectionError("unsupported_content");
      const record = value as Record<string, unknown>;
      if (record.locked === true || isCipherRecord(record)) throw projectionError("vault_locked");
      if ((record.type !== "html" && record.type !== "tiptap") || typeof record.data !== "string")
        throw projectionError("unsupported_content");
      // The gate is on P, the exact serialized row the sync server would
      // judge, not on `data` bytes: an escape-dense row can sit under 4 MiB of
      // data and still serialize past the read threshold, and it is refused
      // here rather than decoded and refused downstream.
      let rowBytes: number;
      try {
        rowBytes = syncRowBytes(record);
      } catch {
        throw projectionError("unsupported_content");
      }
      if (record.data.length === 0 || rowBytes > STAGING_READ_ROW_BYTES)
        throw projectionError("unsupported_content");
      return Object.freeze({ type: record.type, data: record.data });
    },

    search: async (
      query: string,
    ): Promise<
      NotesnookReadOnlyDatabase["search"] extends (q: string) => Promise<infer R> ? R : never
    > => {
      if (typeof query !== "string" || query.length === 0) {
        throw projectionError(
          "Notesnook read-only projection: search query must be a non-empty string",
        );
      }
      // Search both note titles and notebook titles.  Core's lookup also
      // matches note bodies, so the service policy admits search only
      // together with `notes.get`; later layers reduce hits to titles.
      const hits: Array<{
        readonly id: string;
        readonly title: string;
        readonly source: "note" | "notebook";
      }> = [];

      const noteResults = await callThrough(
        lookupNotesFn,
        [query],
        "Notesnook read-only projection: lookup.notes rejected",
      );
      const noteIds = await readSearchResultItemIds(
        noteResults,
        "lookup.notes",
        MAX_SEARCH_HITS + 1,
      );
      // PR-65 P1-5a / R5 — read-side corpus bound.  The source query
      // is limited to `cap + 1` records, and we stop iterating after
      // the published cap so a large corpus cannot drive an unbounded
      // number of follow-up `notes.note(id)` calls.
      const boundedNoteIds = truncateIds(noteIds, MAX_SEARCH_HITS);
      for (const noteId of boundedNoteIds) {
        const note = await callThrough(
          noteFn,
          [noteId],
          "Notesnook read-only projection: notes.note rejected",
        );
        if (note === undefined || note === null) continue;
        const meta = coerceUpstreamNoteToMetadata(note);
        if (meta !== undefined) {
          hits.push({ id: meta.id, title: meta.title, source: "note" });
        }
      }

      const notebookResults = await callThrough(
        lookupNotebooksFn,
        [query],
        "Notesnook read-only projection: lookup.notebooks rejected",
      );
      const notebookIds = await readSearchResultItemIds(
        notebookResults,
        "lookup.notebooks",
        MAX_SEARCH_HITS + 1,
      );
      const boundedNotebookIds = truncateIds(notebookIds, MAX_SEARCH_HITS);
      for (const notebookId of boundedNotebookIds) {
        const notebook = await callThrough(
          notebookFn,
          [notebookId],
          "Notesnook read-only projection: notebooks.notebook rejected",
        );
        if (notebook === undefined || notebook === null) continue;
        const summary = coerceUpstreamNotebookToSummary(notebook);
        if (summary !== undefined) {
          hits.push({ id: summary.id, title: summary.title, source: "notebook" });
        }
      }

      return hits as never;
    },
  });
  return seam;
}

/**
 * Maximum number of search hits processed per source query
 * (PR-65 P1-5a).  Tests assert the cap is honored and an oversized
 * source result is silently truncated at the boundary.
 */
const MAX_SEARCH_HITS = 256;

/** Maximum number of notes enumerated by `listNotes`. */
const MAX_LIST_NOTES = 256;

/** Maximum number of notebooks enumerated by `listNotebooks`. */
const MAX_LIST_NOTEBOOKS = 256;

/**
 * Slice an oversized source id array to the published cap.
 * Defensive: the source query did not honour a limit so we stop
 * iterating at the boundary.
 */
function truncateIds<T>(ids: readonly T[], cap: number): readonly T[] {
  if (ids.length <= cap) return ids;
  return ids.slice(0, cap);
}

// ---------------------------------------------------------------------------
// Internals.
// ---------------------------------------------------------------------------

/**
 * Read a hostile-getter-safe property off the supplied Database.  The
 * pinned `@notesnook/core@8.1.3` d.ts declares the database as a
 * plain instance with public fields, so a hostile property getter
 * (one that throws or returns a proxy) must NOT escape the
 * projection boundary.
 */
function readSlot(database: unknown, slot: string): unknown {
  let value: unknown;
  try {
    value = (database as Record<string, unknown>)[slot];
  } catch {
    throw projectionError(`Notesnook read-only projection: ${slot} slot threw`);
  }
  if (value === undefined || value === null) {
    throw projectionError(`Notesnook read-only projection: ${slot} slot is missing`);
  }
  if (typeof value !== "object" && typeof value !== "function") {
    throw projectionError(`Notesnook read-only projection: ${slot} slot is not an object`);
  }
  return value;
}

/**
 * Read the `syncer` slot and validate it carries `start`.
 */
function readSyncer(database: unknown): unknown {
  const syncer = readSlot(database, "syncer");
  // No further validation — `startFn` capture does the hostile-getter
  // check on the method itself.
  return syncer;
}

/**
 * Read a manager slot (notebooks / notes / lookup).
 */
function readManager(database: unknown, slot: string, message: string): unknown {
  try {
    return readSlot(database, slot);
  } catch (error) {
    if (isNotesnookReadOnlyProjectionError(error)) throw error;
    throw projectionError(message);
  }
}

/**
 * Read a method off the supplied manager slot through a hostile-
 * getter-safe accessor.
 */
function readManagerMethod(
  manager: unknown,
  slot: string,
  message: string,
): (...args: unknown[]) => unknown {
  let fn: unknown;
  try {
    fn = (manager as Record<string, unknown>)[slot];
  } catch {
    throw projectionError(message);
  }
  if (typeof fn !== "function") {
    throw projectionError(message);
  }
  return (...args: unknown[]) => {
    try {
      return (fn as (...args: unknown[]) => unknown).apply(manager, args);
    } catch {
      throw projectionError(`Notesnook read-only projection: ${slot} threw synchronously`);
    }
  };
}

/** Optional capture used by hierarchy proof; listNotebooks() rejects absence. */
function readOptionalManagerMethod(
  manager: unknown,
  slot: string,
): ((...args: unknown[]) => unknown) | undefined {
  let fn: unknown;
  try {
    fn = (manager as Record<string, unknown>)[slot];
  } catch {
    return undefined;
  }
  if (typeof fn !== "function") return undefined;
  return (...args: unknown[]) => {
    try {
      return (fn as (...args: unknown[]) => unknown).apply(manager, args);
    } catch {
      throw projectionError(`Notesnook read-only projection: ${slot} threw synchronously`);
    }
  };
}

/**
 * Capture the optional `db.relations.from(reference, type)` method
 * without forcing the relations slot to exist.  Returns
 * `undefined` when `db.relations` is missing or when its `from`
 * method is not callable; the exact-path resolver will then fall
 * back to corpus enumeration.
 */
function readOptionalRelationsFrom(
  source: NotesnookReadOnlyProjectionSource,
): ((...args: unknown[]) => unknown) | undefined {
  let relations: unknown;
  try {
    relations = (source as unknown as Record<string, unknown>).relations;
  } catch {
    return undefined;
  }
  if (relations === undefined || relations === null) return undefined;
  if (typeof relations !== "object") return undefined;
  return readOptionalManagerMethod(relations, "from");
}

/**
 * Capture the optional `db.relations.to(reference, type)` method, the mirror of
 * {@link readOptionalRelationsFrom}.  It backs the vault-link probe that tells
 * a genuinely empty note from a locked note whose content has not arrived.
 * Returns `undefined` when `db.relations` or its `to` method is unavailable;
 * the bodyless rule then cannot be proven and fails closed.
 */
function readOptionalRelationsTo(
  source: NotesnookReadOnlyProjectionSource,
): ((...args: unknown[]) => unknown) | undefined {
  let relations: unknown;
  try {
    relations = (source as unknown as Record<string, unknown>).relations;
  } catch {
    return undefined;
  }
  if (relations === undefined || relations === null) return undefined;
  if (typeof relations !== "object") return undefined;
  return readOptionalManagerMethod(relations, "to");
}

/**
 * Read a database-level method (lastSynced / hasUnsyncedChanges) and
 * wrap it so the call binds to the database instance.
 */
function readMethod(
  database: unknown,
  slot: string,
  message: string,
): (...args: unknown[]) => unknown {
  let fn: unknown;
  try {
    fn = (database as Record<string, unknown>)[slot];
  } catch {
    throw projectionError(message);
  }
  if (typeof fn !== "function") {
    throw projectionError(message);
  }
  return (...args: unknown[]) => {
    try {
      return (fn as (...args: unknown[]) => unknown).apply(database, args);
    } catch {
      throw projectionError(`Notesnook read-only projection: ${slot} threw synchronously`);
    }
  };
}

/**
 * Read the `.all` getter off a `Notebooks` / `Notes` collection.  Per
 * the pinned `@notesnook/core@8.1.3` d.ts, this is a getter (not a
 * plain property); we therefore wrap the property access through a
 * `try` boundary so a hostile getter that throws does not leak.
 */
function readFilteredSelector(manager: unknown, label: string, managerLabel: string): unknown {
  let value: unknown;
  try {
    value = (manager as Record<string, unknown>).all;
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label} getter threw`);
  }
  if (value === undefined || value === null) {
    throw projectionError(`Notesnook read-only projection: ${managerLabel}.all is unavailable`);
  }
  if (typeof value !== "object" && typeof value !== "function") {
    throw projectionError(`Notesnook read-only projection: ${managerLabel}.all is not an object`);
  }
  return value;
}

/**
 * Call `.ids()` on a `FilteredSelector<T>` and return the array of ids.
 */
async function readFilteredSelectorIds(selector: unknown, label: string): Promise<string[]> {
  let fn: unknown;
  try {
    fn = (selector as Record<string, unknown>).ids;
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label} getter threw`);
  }
  if (typeof fn !== "function") {
    throw projectionError(`Notesnook read-only projection: ${label} is unavailable`);
  }
  let raw: unknown;
  try {
    raw = (fn as () => unknown).call(selector);
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label} threw synchronously`);
  }
  if (raw === undefined || raw === null) return [];
  let isThenable = false;
  try {
    isThenable = typeof raw === "object" && typeof (raw as { then?: unknown }).then === "function";
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label} then getter threw`);
  }
  if (!isThenable) {
    throw projectionError(`Notesnook read-only projection: ${label} did not return a thenable`);
  }
  return callThenable(raw as PromiseLike<unknown>, label, (resolved) => {
    if (!Array.isArray(resolved)) {
      throw projectionError(`Notesnook read-only projection: ${label} did not resolve to an array`);
    }
    const ids: string[] = [];
    for (const value of resolved) {
      if (typeof value !== "string" || value.length === 0) continue;
      ids.push(value);
    }
    return ids;
  });
}

/**
 * STRICT counterpart of {@link readFilteredSelectorIds} for the complete
 * notebook hierarchy and root-absence confirmation.  The tolerant reader maps
 * a synchronous `null`/`undefined` to `[]` and silently drops malformed
 * ids, so an unavailable index is indistinguishable from an empty vault.
 * Here the `ids` function must exist, return a real thenable that resolves to
 * an array, and every element must be a non-empty string with no duplicates.
 * A genuinely empty array is valid.  Failures are fixed-message projection
 * errors that carry no cause and no id/value.
 */
async function readStrictSelectorIds(selector: unknown, label: string): Promise<string[]> {
  let fn: unknown;
  try {
    fn = (selector as Record<string, unknown>).ids;
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label} getter threw`);
  }
  if (typeof fn !== "function") {
    throw projectionError(`Notesnook read-only projection: ${label} is unavailable`);
  }
  let raw: unknown;
  try {
    raw = (fn as () => unknown).call(selector);
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label} threw synchronously`);
  }
  let isThenable = false;
  try {
    isThenable =
      raw !== null &&
      raw !== undefined &&
      typeof raw === "object" &&
      typeof (raw as { then?: unknown }).then === "function";
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label} then getter threw`);
  }
  if (!isThenable) {
    throw projectionError(`Notesnook read-only projection: ${label} did not return a thenable`);
  }
  return callThenable(raw as PromiseLike<unknown>, label, (resolved) => {
    if (!Array.isArray(resolved)) {
      throw projectionError(`Notesnook read-only projection: ${label} did not resolve to an array`);
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    try {
      for (const value of resolved) {
        if (typeof value !== "string" || value.length === 0 || seen.has(value)) {
          throw projectionError(`Notesnook read-only projection: ${label} returned invalid ids`);
        }
        seen.add(value);
        ids.push(value);
      }
    } catch (error) {
      if (isNotesnookReadOnlyProjectionError(error)) throw error;
      throw projectionError(`Notesnook read-only projection: ${label} returned invalid ids`);
    }
    return ids;
  });
}

/**
 * Read the `.ids()` of a `SearchResults<T>`.  Per the d.ts,
 * `SearchResults<T>` exposes `sorted(limit?)`, `items(limit?)`, and
 * `ids()`.  We only need ids for the title-only search seam.
 */
async function readSearchResultIds(results: unknown, label: string): Promise<string[]> {
  if (results === undefined || results === null) return [];
  if (typeof results !== "object") {
    throw projectionError(`Notesnook read-only projection: ${label} returned a non-object`);
  }
  let fn: unknown;
  try {
    fn = (results as Record<string, unknown>).ids;
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label}.ids getter threw`);
  }
  if (typeof fn !== "function") {
    throw projectionError(`Notesnook read-only projection: ${label}.ids is unavailable`);
  }
  let raw: unknown;
  try {
    raw = (fn as () => unknown).call(results);
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label}.ids threw synchronously`);
  }
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || typeof (raw as { then?: unknown }).then !== "function") {
    throw projectionError(`Notesnook read-only projection: ${label}.ids did not return a thenable`);
  }
  return callThenable(raw as PromiseLike<unknown>, `${label}.ids`, (resolved) => {
    if (!Array.isArray(resolved)) {
      throw projectionError(
        `Notesnook read-only projection: ${label}.ids did not resolve to an array`,
      );
    }
    const ids: string[] = [];
    for (const value of resolved) {
      if (typeof value !== "string" || value.length === 0) continue;
      ids.push(value);
    }
    return ids;
  });
}

/**
 * Read up to `limit` hit ids from a `SearchResults<T>` through its
 * `items(limit)` method (R5, PR-65 P1-5a).  The upstream query itself is
 * bounded, so the full id array is never materialised.  Only each record's
 * own string `id` is kept; metadata is still read through `notes.note(id)` /
 * `notebooks.notebook(id)`.  When `items` is absent (older fakes) this falls
 * back to {@link readSearchResultIds}, and the caller's truncation applies.
 */
async function readSearchResultItemIds(
  results: unknown,
  label: string,
  limit: number,
): Promise<string[]> {
  if (results === undefined || results === null) return [];
  if (typeof results !== "object") {
    throw projectionError(`Notesnook read-only projection: ${label} returned a non-object`);
  }
  let itemsFn: unknown;
  try {
    itemsFn = (results as Record<string, unknown>).items;
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label}.items getter threw`);
  }
  if (typeof itemsFn !== "function") {
    return readSearchResultIds(results, label);
  }
  let raw: unknown;
  try {
    raw = (itemsFn as (limit: number) => unknown).call(results, limit);
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label}.items threw synchronously`);
  }
  let isThenable = false;
  try {
    isThenable =
      raw !== null &&
      typeof raw === "object" &&
      typeof (raw as { then?: unknown }).then === "function";
  } catch {
    throw projectionError(`Notesnook read-only projection: ${label}.items then getter threw`);
  }
  if (!isThenable) {
    throw projectionError(
      `Notesnook read-only projection: ${label}.items did not return a thenable`,
    );
  }
  return callThenable(raw as PromiseLike<unknown>, `${label}.items`, (resolved) => {
    if (!Array.isArray(resolved)) {
      throw projectionError(
        `Notesnook read-only projection: ${label}.items did not resolve to an array`,
      );
    }
    return resolved.map((record: unknown) => readOwnRecordId(record, `${label}.items`));
  });
}

/**
 * Return a record's own, non-empty string `id`.  Anything else (a non-object,
 * an inherited or missing `id`, a throwing getter, or a non-string id) is a
 * categorical projection error that carries no record content.
 */
function readOwnRecordId(record: unknown, label: string): string {
  const message = `Notesnook read-only projection: ${label} returned a record without an id`;
  let id: unknown;
  try {
    id =
      record !== null &&
      typeof record === "object" &&
      Object.prototype.hasOwnProperty.call(record, "id")
        ? (record as { readonly id: unknown }).id
        : undefined;
  } catch {
    throw projectionError(message);
  }
  if (typeof id !== "string" || id.length === 0) {
    throw projectionError(message);
  }
  return id;
}

/**
 * Await a thenable and dispatch the result to a typed consumer.
 * The consumer is responsible for throwing the categorical projection
 * error when the resolved value is the wrong shape.  This helper
 * exists so the same shape-validate-then-coerce sequence runs for
 * every async slot read on the projection boundary; using `await`
 * directly would scatter the validation logic across the call sites.
 */
async function callThenable<T>(
  thenable: PromiseLike<unknown>,
  label: string,
  consumer: (resolved: unknown) => T,
): Promise<T> {
  let resolved: unknown;
  try {
    resolved = await thenable;
  } catch (error) {
    if (isNotesnookReadOnlyProjectionError(error) || isNotesnookReadOnlyAdapterError(error)) {
      throw error;
    }
    throw projectionError(`Notesnook read-only projection: ${label} rejected`);
  }
  return consumer(resolved);
}

/**
 * Call a function through the hostile-getter-safe wrapper and
 * normalise the resolved value.  Mirrors the live-factory wrapper
 * pattern: upstream throws / rejections map to a categorical
 * projection error; adapter-style errors propagate unchanged.
 */
async function callThrough<T>(
  fn: (...args: unknown[]) => unknown,
  args: readonly unknown[],
  message: string,
): Promise<T> {
  let result: unknown;
  try {
    result = fn(...args);
  } catch {
    throw projectionError(message);
  }
  if (result === undefined || result === null) return result as T;
  let isThenable = false;
  try {
    isThenable =
      typeof result === "object" && typeof (result as { then?: unknown }).then === "function";
  } catch {
    throw projectionError(message);
  }
  if (isThenable) {
    try {
      return (await (result as PromiseLike<T>)) as T;
    } catch (error) {
      if (isNotesnookReadOnlyProjectionError(error) || isNotesnookReadOnlyAdapterError(error)) {
        throw error;
      }
      throw projectionError(message);
    }
  }
  return result as T;
}

/**
 * Coerce an upstream `Notebook` record into the closed
 * {@link NotesnookReadOnlyNotebookSummary} shape.  Per the pinned
 * `@notesnook/core@8.1.3` d.ts, `Notebook extends BaseItem<"notebook">`
 * with `title: string` and `dateEdited: number`.  We surface a
 * structurally-validated narrow summary; an upstream record with
 * non-string id or non-string title is rejected categorically.
 */
function coerceUpstreamNotebookToSummary(value: unknown):
  | {
      readonly id: string;
      readonly title: string;
      readonly parentId?: string;
      readonly dateCreated?: number;
      readonly dateModified?: number;
    }
  | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  let id: unknown;
  let title: unknown;
  let dateCreated: unknown;
  let dateModified: unknown;
  try {
    id = record.id;
    title = record.title;
    // Notebooks expose `dateEdited` per the d.ts; the seam uses the
    // neutral `dateCreated` / `dateModified` aliases.  Treat
    // `dateCreated` as the upstream `dateCreated` when present and
    // fall back to `dateEdited` for the `dateModified` slot.
    dateCreated = record.dateCreated;
    dateModified = record.dateModified ?? record.dateEdited;
  } catch {
    throw projectionError(
      "Notesnook read-only projection: notebook record rejected property access",
    );
  }
  if (typeof id !== "string" || id.length === 0) {
    throw projectionError("Notesnook read-only projection: notebook record is missing id");
  }
  if (typeof title !== "string") {
    throw projectionError("Notesnook read-only projection: notebook record is missing title");
  }
  const out: {
    readonly id: string;
    readonly title: string;
    readonly dateCreated?: number;
    readonly dateModified?: number;
  } = { id, title };
  if (typeof dateCreated === "number" && Number.isFinite(dateCreated) && dateCreated >= 0) {
    (out as { dateCreated?: number }).dateCreated = dateCreated;
  }
  if (typeof dateModified === "number" && Number.isFinite(dateModified) && dateModified >= 0) {
    (out as { dateModified?: number }).dateModified = dateModified;
  }
  return out;
}

/** Convert root-to-leaf pinned-core breadcrumbs into a proven parent id. */
async function readNotebookParentId(
  breadcrumbsFn: (...args: unknown[]) => unknown,
  notebookId: string,
  summary: { readonly id: string; readonly title: string },
): Promise<string | undefined> {
  const raw = await callThrough<unknown>(
    breadcrumbsFn,
    [notebookId],
    "Notesnook read-only projection: notebooks.breadcrumbs rejected",
  );
  if (!Array.isArray(raw) || raw.length === 0) {
    throw projectionError("Notesnook read-only projection: notebook breadcrumbs are invalid");
  }
  const records: Array<{ readonly id: string; readonly title: string }> = [];
  for (const value of raw) {
    if (value === null || typeof value !== "object") {
      throw projectionError("Notesnook read-only projection: notebook breadcrumbs are invalid");
    }
    const record = value as Record<string, unknown>;
    if (
      typeof record.id !== "string" ||
      record.id.length === 0 ||
      typeof record.title !== "string"
    ) {
      throw projectionError("Notesnook read-only projection: notebook breadcrumbs are invalid");
    }
    records.push({ id: record.id, title: record.title });
  }
  const last = records[records.length - 1];
  if (last === undefined || last.id !== summary.id || last.title !== summary.title) {
    throw projectionError("Notesnook read-only projection: notebook breadcrumbs are incomplete");
  }
  return records.length > 1 ? records[records.length - 2]?.id : undefined;
}

/**
 * Coerce an upstream `Note` record into the closed
 * {@link NotesnookReadOnlyNoteMetadata} shape.  Per the pinned
 * `@notesnook/core@8.1.3` d.ts, `Note extends BaseItem<"note">` with
 * `title: string`, `dateEdited: number`, `pinned: boolean`,
 * `favorite: boolean`, `localOnly: boolean`.  Bodies / encrypted
 * content / attachment metadata are intentionally absent from the
 * narrow seam.
 */
function coerceUpstreamNoteToMetadata(
  value: unknown,
  includeRevision = false,
):
  | {
      readonly id: string;
      readonly title: string;
      readonly revision?: ReadOnlyRevisionToken;
      readonly dateCreated?: number;
      readonly dateModified?: number;
      readonly notebookId?: string;
      readonly pinned?: boolean;
      readonly favorite?: boolean;
      readonly localOnly?: boolean;
      readonly conflicted?: boolean;
      readonly locked?: boolean;
    }
  | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  let id: unknown;
  let title: unknown;
  let dateCreated: unknown;
  let dateModified: unknown;
  let dateEdited: unknown;
  let notebookId: unknown;
  let pinned: unknown;
  let favorite: unknown;
  let localOnly: unknown;
  let conflicted: unknown;
  try {
    id = record.id;
    title = record.title;
    dateCreated = record.dateCreated;
    dateModified = record.dateModified ?? record.dateEdited;
    dateEdited = record.dateEdited;
    // `notebooks` is a deprecated `NotebookReference[]` on the
    // upstream `Note`.  We surface the FIRST id as `notebookId`
    // (a single notebook metadata) so the closed shape remains
    // scalar.  Notes with no `notebooks` simply omit the field.
    const notebooks = record.notebooks;
    if (Array.isArray(notebooks) && notebooks.length > 0) {
      const first = notebooks[0] as Record<string, unknown>;
      if (first && typeof first.id === "string") notebookId = first.id;
    } else if (typeof record.notebookId === "string") {
      notebookId = record.notebookId;
    }
    pinned = record.pinned;
    favorite = record.favorite;
    localOnly = record.localOnly;
    conflicted = record.conflicted;
  } catch {
    throw projectionError("Notesnook read-only projection: note metadata rejected property access");
  }
  if (typeof id !== "string" || id.length === 0) {
    throw projectionError("Notesnook read-only projection: note metadata is missing id");
  }
  if (typeof title !== "string") {
    throw projectionError("Notesnook read-only projection: note metadata is missing title");
  }
  if (conflicted !== undefined && typeof conflicted !== "boolean") {
    throw projectionError("Notesnook read-only projection: note conflict marker is invalid");
  }
  const out: {
    readonly id: string;
    readonly title: string;
    readonly revision?: ReadOnlyRevisionToken;
    readonly dateCreated?: number;
    readonly dateModified?: number;
    readonly notebookId?: string;
    readonly pinned?: boolean;
    readonly favorite?: boolean;
    readonly localOnly?: boolean;
    readonly conflicted?: boolean;
    readonly locked?: boolean;
  } = { id, title };
  if (typeof dateCreated === "number" && Number.isFinite(dateCreated) && dateCreated >= 0) {
    (out as { dateCreated?: number }).dateCreated = dateCreated;
  }
  if (typeof dateModified === "number" && Number.isFinite(dateModified) && dateModified >= 0) {
    (out as { dateModified?: number }).dateModified = dateModified;
  }
  if (
    includeRevision &&
    typeof dateEdited === "number" &&
    Number.isFinite(dateEdited) &&
    dateEdited >= 0
  ) {
    try {
      (out as { revision?: ReadOnlyRevisionToken }).revision = createReadOnlyRevisionToken(
        id,
        dateEdited,
      );
    } catch {
      throw projectionError("Notesnook read-only projection: note revision token rejected");
    }
  }
  if (typeof notebookId === "string" && notebookId.length > 0) {
    (out as { notebookId?: string }).notebookId = notebookId;
  }
  if (typeof pinned === "boolean") (out as { pinned?: boolean }).pinned = pinned;
  if (typeof favorite === "boolean") (out as { favorite?: boolean }).favorite = favorite;
  if (typeof localOnly === "boolean") (out as { localOnly?: boolean }).localOnly = localOnly;
  if (typeof conflicted === "boolean") (out as { conflicted?: boolean }).conflicted = conflicted;
  return out;
}

function readOptionalContentFindByNoteId(
  source: NotesnookReadOnlyProjectionSource,
): ((...args: unknown[]) => unknown) | undefined {
  let content: unknown;
  try {
    content = (source as unknown as Record<string, unknown>).content;
  } catch {
    throw projectionError("Notesnook read-only projection: content slot getter threw");
  }
  if (content === undefined || content === null) return undefined;
  if (typeof content !== "object") {
    throw projectionError("Notesnook read-only projection: content slot is not an object");
  }
  return readManagerMethod(
    content as Record<string, unknown>,
    "findByNoteId",
    "Notesnook read-only projection: content.findByNoteId is unavailable",
  );
}

/**
 * `content.collection.get` as a pure by-id reader.  The collection's `get`
 * is a plain select; `content.get` and `content.findByNoteId` are deliberately
 * NOT read here, because they run `preProcess` and persist the rewritten row
 * (issue #366).  Optional: a source without it keeps the old by-note lookup.
 */
function readOptionalContentById(
  source: NotesnookReadOnlyProjectionSource,
): ((...args: unknown[]) => unknown) | undefined {
  let content: unknown;
  try {
    content = (source as unknown as Record<string, unknown>).content;
  } catch {
    throw projectionError("Notesnook read-only projection: content slot getter threw");
  }
  if (content === undefined || content === null) return undefined;
  if (typeof content !== "object") {
    throw projectionError("Notesnook read-only projection: content slot is not an object");
  }
  let collection: unknown;
  try {
    collection = (content as Record<string, unknown>).collection;
  } catch {
    throw projectionError("Notesnook read-only projection: content collection getter threw");
  }
  if (collection === undefined || collection === null) return undefined;
  if (typeof collection !== "object") {
    throw projectionError("Notesnook read-only projection: content collection is not an object");
  }
  return readOptionalManagerMethod(collection as Record<string, unknown>, "get");
}

function unavailableContentDiagnostic(): NotesnookReadOnlyContentDiagnostic {
  return Object.freeze({
    contentType: "unavailable" as NotesnookReadOnlyContentType,
    htmlPrefix: "unavailable" as NotesnookReadOnlyContentMarker,
    simpleChecklist: "unavailable" as NotesnookReadOnlyContentMarker,
    taskList: "unavailable" as NotesnookReadOnlyContentMarker,
    literalMarkdown: "unavailable" as NotesnookReadOnlyContentMarker,
  });
}

function classifyContentDiagnostic(value: unknown): NotesnookReadOnlyContentDiagnostic {
  if (value === undefined || value === null || typeof value !== "object") {
    return unavailableContentDiagnostic();
  }
  try {
    const record = value as Record<string, unknown>;
    if (record.locked === true || isCipherRecord(record)) return unavailableContentDiagnostic();
    const type = record.type;
    const data = record.data;
    if (typeof type !== "string" || typeof data !== "string") {
      return unavailableContentDiagnostic();
    }
    return Object.freeze({
      contentType: (type === "tiptap" ? "tiptap" : "other") as NotesnookReadOnlyContentType,
      htmlPrefix: (/^\s*</.test(data) ? "present" : "absent") as NotesnookReadOnlyContentMarker,
      simpleChecklist: (/class=["']simple-checklist(?:["'\s>])/i.test(data)
        ? "present"
        : "absent") as NotesnookReadOnlyContentMarker,
      taskList: (/class=["'](?:checked\s+)?checklist(?:--item)?(?:["'\s>])/i.test(data)
        ? "present"
        : "absent") as NotesnookReadOnlyContentMarker,
      literalMarkdown: (/(?:^|[^A-Za-z0-9])#{1,6}\s|(?:^|[^A-Za-z0-9])[-*+]\s+\[[ xX]\]/.test(data)
        ? "present"
        : "absent") as NotesnookReadOnlyContentMarker,
    });
  } catch {
    return unavailableContentDiagnostic();
  }
}

function isCipherRecord(value: Record<string, unknown>): boolean {
  return value.cipher !== undefined && value.iv !== undefined && value.salt !== undefined;
}

/**
 * What the content lookup said about one note.  `absent` is the only state
 * that can make a note bodyless: the lookup ran and found no record.  A missing
 * lookup is `unprobed`, which proves nothing.  `present.locked` is `undefined`
 * for a content record that carries no lock flag.
 */
type LockedStateRead =
  | { readonly record: "unprobed" }
  | { readonly record: "absent" }
  | { readonly record: "present"; readonly locked: boolean | undefined };

async function readLockedStateDetailed(
  findByNoteId: ((id: string) => unknown) | undefined,
  id: string,
  failureMessage = "Notesnook read-only projection: content.findByNoteId rejected",
): Promise<LockedStateRead> {
  if (findByNoteId === undefined) return { record: "unprobed" };
  let content: unknown;
  try {
    content = await findByNoteId(id);
  } catch (error) {
    // Notesnook can refuse the content lookup for a locked note before it
    // returns the metadata marker.  That refusal is still useful metadata:
    // preserve the closed lock state without exposing the upstream error.
    if (isVaultLockedRefusal(error)) return { record: "present", locked: true };
    throw projectionError(failureMessage);
  }
  if (content === undefined || content === null) return { record: "absent" };
  if (typeof content !== "object") {
    throw projectionError("Notesnook read-only projection: content record is not an object");
  }
  let locked: unknown;
  try {
    locked = (content as Record<string, unknown>).locked;
  } catch {
    throw projectionError("Notesnook read-only projection: content lock marker getter threw");
  }
  let dataIsCipher = false;
  try {
    const contentValue = content as Record<string, unknown>;
    const data = contentValue.data;
    dataIsCipher =
      (contentValue.cipher !== undefined &&
        contentValue.iv !== undefined &&
        contentValue.salt !== undefined) ||
      (data !== null &&
        typeof data === "object" &&
        "cipher" in data &&
        "iv" in data &&
        "salt" in data);
  } catch {
    throw projectionError("Notesnook read-only projection: content cipher marker getter threw");
  }
  if (dataIsCipher) return { record: "present", locked: true };
  if (locked === undefined) return { record: "present", locked: undefined };
  if (typeof locked !== "boolean") {
    throw projectionError("Notesnook read-only projection: content lock marker is invalid");
  }
  return { record: "present", locked };
}

function readOptionalNoteLockedMarker(value: unknown): boolean | undefined {
  if (value === undefined || value === null || typeof value !== "object") return undefined;
  try {
    const locked = (value as Record<string, unknown>).locked;
    return typeof locked === "boolean" ? locked : undefined;
  } catch {
    return undefined;
  }
}

export function isVaultLockedRefusal(error: unknown): boolean {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) {
    return false;
  }
  // This projection raises a locked note itself, so its own error must be
  // recognised here too: the operator write paths read through this module, and
  // collapsing its refusal into a generic failure hid a working lock.
  if (isNotesnookReadOnlyProjectionError(error)) {
    try {
      return error.message === "vault_locked";
    } catch {
      return false;
    }
  }
  if (isNotesnookReadOnlyAdapterError(error)) {
    try {
      return error.message === "vault_locked";
    } catch {
      return false;
    }
  }
  try {
    // @notesnook/core@8.1.3 throws `new Error("ERR_VAULT_LOCKED")`;
    // the discriminator is the exact message, not an arbitrary error code.
    const message = (error as { message?: unknown }).message;
    if (message === "ERR_VAULT_LOCKED") return true;
    const code = (error as { code?: unknown }).code;
    return code === "ERR_VAULT_LOCKED";
  } catch {
    return false;
  }
}
