/**
 * S1 of the #337 ceiling plan: the negotiated read bound moves from 1 MiB to
 * 4 MiB.
 *
 * Two properties are gated here against the real code:
 *
 *   1. The snapshot gate judges **P** (the sync collector's serialized row)
 *      against `STAGING_READ_ROW_BYTES` (4,198,400 = 4 MiB + 4 KiB), not
 *      `data` bytes. A plain row at exactly the threshold reads; one byte
 *      more refuses; an escape-dense row whose `data` is under 4 MiB but
 *      whose P is over the threshold refuses too.
 *   2. The read path never triggers core's first-read `preProcess` rewrite
 *      for a note that names its content row: it reads `content.collection.get`
 *      by id, so an id-less 4 MiB row is not rewritten or persisted, and the
 *      wall stays far inside the owner's 2,000 ms budget. The same read
 *      through a source that only exposes `findByNoteId` is the control that
 *      shows the rewrite is real (and over budget) when the raw read is not
 *      available.
 *
 * Fixtures are invented; no live daemon, socket, account or `var/` state is
 * involved.
 */

import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { performance as nodePerformance } from "node:perf_hooks";
import process from "node:process";
import { TextEncoder } from "node:util";

import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, describe, expect, it } from "vitest";
import { Database as CoreDatabase } from "@notesnook/core";

import { flattenLiveDatabaseToReadOnly } from "../src/core/notesnook-readonly-projection.js";
import {
  createNotesnookWriteAdapter,
  type NotesnookWriteDatabase,
} from "../src/core/notesnook-write-adapter.js";
import { DETERMINISTIC_MARKDOWN_CODEC } from "../src/core/notesnook-write-codec.js";
import { createRevisionToken } from "../src/core/notesnook-write-contract.js";
import {
  MAX_NOTE_DOCUMENT_BLOCKS,
  MAX_NOTE_DOCUMENT_INLINES_PER_BLOCK,
  MAX_NOTE_DOCUMENT_LIST_ITEMS_PER_LIST,
  MAX_NOTE_DOCUMENT_TASK_CHILDREN,
} from "../src/core/note-document.js";
import {
  configureOpaquePlaceholderKeyBytes,
  decodeNoteDocumentNativeBySpan,
  NoteDocumentNativeError,
} from "../src/core/note-document-native.js";
import { STAGING_READ_ROW_BYTES, STORED_CONTENT_READ_BYTES } from "../src/core/size-limits.js";
import { syncRowBytes } from "../src/core/sync-row-bytes.js";
import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import { createNotesEditCensus } from "../src/service/notes-edit-census.js";
import {
  createOperatorWriteRuntime,
  type OperatorOperationStore,
} from "../src/service/notes-operator-write-runtime.js";
import type { OperationRecord } from "../src/service/notes-undo-store.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import {
  projectStoredContent,
  type ProjectStoredContentInput,
} from "../src/service/stored-content-projection.js";
import type { ChunkedProjectionOutcome } from "../src/service/projection-worker.js";

const requireCjs = createRequire(import.meta.url);
const betterTrigram = requireCjs("sqlite-better-trigram") as { getLoadablePath: () => string };
const fts5Html = requireCjs("sqlite3-fts5-html") as { getLoadablePath: () => string };

const NOTE_ID = "note-4mib";
const CONTENT_ID = "content-4mib";

/** A plugin-shaped content row: the form core's `collection.get` returns. */
function contentRow(data: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CONTENT_ID,
    noteId: NOTE_ID,
    type: "tiptap",
    data,
    dateCreated: 1_700_000_000_000,
    dateModified: 1_700_000_000_000,
    dateEdited: 1_700_000_000_000,
    synced: 1,
    deleted: false,
    locked: false,
    localOnly: false,
    conflicted: null,
    ...extra,
  };
}

interface ReadSource {
  readonly byId: (id: string) => Promise<unknown>;
  readonly byNoteId: (id: string) => Promise<unknown>;
  readonly byIdCalls: string[];
  readonly byNoteIdCalls: string[];
}

/**
 * A minimal projection source over one note. `row` is served by whichever
 * readers are enabled, so a test can compare the two content routes on the
 * same row.
 */
function makeSource(
  data: string,
  options: {
    readonly rawReader?: boolean;
    readonly row?: Record<string, unknown>;
    readonly absent?: boolean;
  } = {},
): { source: object; read: ReadSource } {
  const row = options.row ?? contentRow(data);
  const byIdCalls: string[] = [];
  const byNoteIdCalls: string[] = [];
  const byId = async (id: string) => {
    byIdCalls.push(id);
    if (options.absent === true) return undefined;
    return id === CONTENT_ID ? row : undefined;
  };
  const byNoteId = async (id: string) => {
    byNoteIdCalls.push(id);
    return id === NOTE_ID ? row : undefined;
  };
  const source = {
    notes: {
      all: { ids: async () => [NOTE_ID] },
      note: async (id: string) =>
        id === NOTE_ID ? { id: NOTE_ID, title: "t", contentId: CONTENT_ID } : null,
    },
    notebooks: {
      all: { ids: async () => [] },
      notebook: async () => null,
    },
    lookup: {
      notes: async () => ({ ids: async () => [] }),
      notebooks: async () => ({ ids: async () => [] }),
    },
    relations: {
      // No Vault links: the lock rule's incoming-link probe answers zero.
      to: () => ({ count: async () => 0 }),
    },
    content: {
      findByNoteId: byNoteId,
      ...(options.rawReader === false ? {} : { collection: { get: byId } }),
    },
    syncer: { start: async () => true },
    lastSynced: async () => 0,
    hasUnsyncedChanges: async () => false,
  };
  return { source, read: { byId, byNoteId, byIdCalls, byNoteIdCalls } };
}

const readContent = async (source: object) => {
  const projection = flattenLiveDatabaseToReadOnly(source as never);
  return projection.readOperatorNoteContent?.(NOTE_ID);
};

describe("the 4 MiB snapshot gate judges P, not data bytes", () => {
  const overhead = syncRowBytes(contentRow(""));
  const dataAtThreshold = "x".repeat(STAGING_READ_ROW_BYTES - overhead);

  it("reads a plain row at exactly the P threshold", async () => {
    const { source } = makeSource(dataAtThreshold);
    // The P threshold is the gate: a plain row at it carries slightly more
    // `data` than the data-size companion, which is exactly why the snapshot
    // readers must judge P rather than `data`.
    expect(Buffer.byteLength(dataAtThreshold, "utf8")).toBeGreaterThan(STORED_CONTENT_READ_BYTES);
    const content = await readContent(source);
    expect(content?.data).toBe(dataAtThreshold);
  });

  it("reads a plain row carrying exactly 4 MiB of data", async () => {
    // The 4 KiB allowance exists for this row: its P is 4 MiB plus the row
    // overhead, so a threshold of exactly 4 MiB would refuse it.
    const data = "x".repeat(4_194_304);
    const { source } = makeSource(data);
    const content = await readContent(source);
    expect(content?.data).toBe(data);
  });

  it("refuses one P byte over the threshold", async () => {
    const { source } = makeSource(dataAtThreshold + "x");
    await expect(readContent(source)).rejects.toThrow(/unsupported_content/);
  });

  it("refuses an escape-dense row by P where a data-byte gate would pass", async () => {
    // Quote-dense ASCII: `data` stays under 4 MiB, JSON escaping roughly
    // doubles it, so P is over the threshold.
    const data = '"'.repeat(2_200_000);
    expect(Buffer.byteLength(data, "utf8")).toBeLessThan(STORED_CONTENT_READ_BYTES);
    const row = contentRow(data);
    expect(syncRowBytes(row)).toBeGreaterThan(STAGING_READ_ROW_BYTES);
    const { source } = makeSource(data);
    await expect(readContent(source)).rejects.toThrow(/unsupported_content/);
  });

  it("uses the pure by-id reader and never findByNoteId", async () => {
    const { source, read } = makeSource("<p>plain</p>");
    await readContent(source);
    expect(read.byIdCalls).toEqual([CONTENT_ID]);
    expect(read.byNoteIdCalls).toEqual([]);
  });

  it("keeps the by-note reader only as the fallback when no content id reader exists", async () => {
    const { source, read } = makeSource("<p>plain</p>", { rawReader: false });
    await readContent(source);
    expect(read.byIdCalls).toEqual([]);
    expect(read.byNoteIdCalls).toEqual([NOTE_ID]);
  });
});

describe("the lock probe is keyed by CONTENT id", () => {
  it("classifies an unlocked note without touching the by-note lookup", async () => {
    const { source, read } = makeSource("<p>plain</p>");
    const projection = flattenLiveDatabaseToReadOnly(source as never);
    await expect(projection.readNoteLockState!(NOTE_ID)).resolves.toBe("unlocked");
    expect(read.byIdCalls).toEqual([CONTENT_ID]);
    expect(read.byNoteIdCalls).toEqual([]);
  });

  it("classifies a locked note", async () => {
    const { source } = makeSource("", { row: contentRow("<p>x</p>", { locked: true }) });
    const projection = flattenLiveDatabaseToReadOnly(source as never);
    await expect(projection.readNoteLockState!(NOTE_ID)).resolves.toBe("locked");
    const metadata = await projection.noteMetadata(NOTE_ID);
    expect(metadata?.locked).toBe(true);
    const listed = await projection.listNotes();
    expect(listed[0]?.locked).toBe(true);
    await expect(projection.noteContentDiagnostic?.(NOTE_ID)).rejects.toThrow(/vault_locked/);
  });

  it("marks nothing locked for an unlocked note, in metadata and listing", async () => {
    const { source } = makeSource("<p>plain</p>");
    const projection = flattenLiveDatabaseToReadOnly(source as never);
    const metadata = await projection.noteMetadata(NOTE_ID);
    expect(metadata).not.toHaveProperty("locked");
    const listed = await projection.listNotes();
    expect(listed[0]).not.toHaveProperty("locked");
    const diagnostic = await projection.noteContentDiagnostic?.(NOTE_ID);
    expect(diagnostic?.contentType).toBeDefined();
  });

  it("answers undecidable when the named content row is absent", async () => {
    const { source } = makeSource("", { absent: true });
    const projection = flattenLiveDatabaseToReadOnly(source as never);
    await expect(projection.readNoteLockState!(NOTE_ID)).rejects.toThrow(
      /lock state is unavailable/,
    );
    const metadata = await projection.noteMetadata(NOTE_ID);
    expect(metadata).not.toHaveProperty("locked");
  });

  it("falls back to the by-note reader for a note that names no content row", async () => {
    const { source, read } = makeSource("<p>plain</p>");
    // Hide the content id: there is no by-id address, so main's by-note lookup
    // is the only way to see a stored row (and its lock flag). A lock answer
    // must never fail open by skipping it.
    (source as { notes: { note: unknown } }).notes.note = async (id: string) => ({
      id,
      title: "t",
    });
    const projection = flattenLiveDatabaseToReadOnly(source as never);
    await expect(projection.readNoteLockState!(NOTE_ID)).resolves.toBe("unlocked");
    expect(read.byNoteIdCalls).toEqual([NOTE_ID]);
  });
});

describe("tiny-type rows", () => {
  it("refuses an over-threshold tiny row without converting it", async () => {
    // Core's tiny -> tiptap conversion runs inside findByNoteId and persists
    // its result; an already-over-threshold row can only be refused
    // downstream, so it must not be converted first.
    const row = contentRow("x".repeat(4_198_400), { type: "tiny" });
    expect(syncRowBytes(row)).toBeGreaterThan(STAGING_READ_ROW_BYTES);
    const { source, read } = makeSource("", { row });
    await expect(readContent(source)).rejects.toThrow(/unsupported_content/);
    expect(read.byNoteIdCalls).toEqual([]);
  });

  it("keeps core's conversion path for a tiny row within the threshold", async () => {
    const { source, read } = makeSource("", { row: contentRow("<p>x</p>", { type: "tiny" }) });
    await expect(readContent(source)).rejects.toThrow(/unsupported_content/);
    expect(read.byNoteIdCalls).toEqual([NOTE_ID]);
  });
});

describe("the 4 MiB decoder budgets", () => {
  it("keeps structural counts above any count a 4 MiB row can tokenise into", () => {
    // The smallest tokenisable unit is 8 bytes (`<p>x</p>` for a block,
    // `<b>x</b>` for an inline), so a row at the P threshold holds at most
    // STAGING_READ_ROW_BYTES / 8 of them. A count below that would refuse a
    // legal row on structure alone.
    const smallestUnit = 8;
    const maxUnits = Math.ceil(STAGING_READ_ROW_BYTES / smallestUnit);
    for (const count of [
      MAX_NOTE_DOCUMENT_BLOCKS,
      MAX_NOTE_DOCUMENT_INLINES_PER_BLOCK,
      MAX_NOTE_DOCUMENT_LIST_ITEMS_PER_LIST,
      MAX_NOTE_DOCUMENT_TASK_CHILDREN,
    ]) {
      expect(count).toBeGreaterThanOrEqual(maxUnits);
    }
  });
});

// ---------------------------------------------------------------------------
// Chunked == whole parity at 4 MiB (nn://, preserved block, fallback corpus).
// ---------------------------------------------------------------------------

const PARITY_KEY = Buffer.alloc(32, 11);
configureOpaquePlaceholderKeyBytes(PARITY_KEY);
const encoder = new TextEncoder();

/** In-process stand-in for the chunked host: the same by-span decode. */
async function realisticChunked(
  input: ProjectStoredContentInput,
  options?: { readonly spanTokens?: number; readonly deadlineMs?: number },
): Promise<ChunkedProjectionOutcome> {
  try {
    const run = decodeNoteDocumentNativeBySpan(input.envelope, input.binding, {
      spanTokens: options?.spanTokens ?? 0,
    });
    return {
      ok: true,
      record: run.record,
      pieces: run.pieces.map((markdown) => ({
        markdown: markdown === undefined ? undefined : encoder.encode(markdown),
      })),
    };
  } catch (error) {
    if (error instanceof NoteDocumentNativeError) return { ok: false, reason: error.reason };
    throw error;
  }
}

const NOTE = "note-parity-4mib";
const REV = `rev_${"c".repeat(32)}`;
const GET: Parameters<typeof handleRpcRequest>[0] = {
  id: "rpc-parity",
  method: "notes.get",
  params: { id: NOTE },
};

function parityRuntime(envelope: { type: string; data: string }) {
  const calls = { chunked: 0, whole: 0 };
  const runtime: RpcHandlerRuntimeLike = {
    search: async () => [],
    noteMetadata: async () => ({ id: NOTE, title: "Parity", revision: REV }),
    readOnly: {
      readNoteSnapshot: async () => ({
        metadata: { id: NOTE, title: "Parity", revision: REV },
        content: envelope,
      }),
    },
    projectionWorker: {
      project: async (input: ProjectStoredContentInput) => {
        calls.whole += 1;
        return projectStoredContent(input);
      },
      projectChunked: async (input: ProjectStoredContentInput, options?: unknown) => {
        calls.chunked += 1;
        return realisticChunked(input, options as { spanTokens?: number });
      },
    },
  };
  return { runtime, calls };
}

function documentOf(unit: string, target = 4_050_000): { type: string; data: string } {
  return {
    type: "tiptap",
    data: `<div data-type="document">${unit.repeat(Math.ceil(target / unit.length))}</div>`,
  };
}

describe("chunked == whole parity at 4 MiB", () => {
  const corpus: ReadonlyArray<readonly [string, { type: string; data: string }, boolean]> = [
    [
      "nn:// note links",
      documentOf(`<p>${"see ".repeat(200)}<a href="nn://note/abc123">note</a></p>`),
      true,
    ],
    [
      "preserved blocks",
      documentOf(
        '<p>lead</p><img src="nn://img/1" alt="a" /><iframe src="https://example.invalid/embed"></iframe>',
      ),
      false,
    ],
    [
      "fallback (url_inert tel link)",
      documentOf(`<p><a href="tel:+12125550123">call</a> ${"x".repeat(200)}</p>`),
      false,
    ],
  ];

  for (const [name, envelope, expectStrict] of corpus) {
    it(`${name}: the negotiated answer equals the whole projection`, async () => {
      expect(Buffer.byteLength(envelope.data, "utf8")).toBeGreaterThan(4_000_000);
      const input: ProjectStoredContentInput = {
        envelope,
        binding: { noteId: NOTE, revision: REV },
      };
      const oracle = projectStoredContent({ ...input, bodyMarkdownBytes: 8_000_000 });
      const { runtime, calls } = parityRuntime(envelope);
      const response = await handleRpcRequest(
        GET,
        runtime,
        createReadWriteNoDeleteServicePolicy(),
        { markdownBodyBytes: 8_000_000 },
      );
      if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
      expect(response.result.contentStatus, name).toBe("ok");
      expect(response.result.markdown, name).toBe(oracle.markdown);
      expect(calls.chunked, name).toBeGreaterThanOrEqual(1);
      // A fixture the strict span path handles must not have taken the
      // whole-job fallback: that is what proves the chunked path itself
      // decoded 4 MiB under the raised caps.
      if (expectStrict) expect(calls.whole, name).toBe(0);
      else expect(calls.whole, name).toBeGreaterThanOrEqual(1);
      process.stdout.write(
        `${name}: chunked=${calls.chunked} wholeFallback=${calls.whole} markdownBytes=${Buffer.byteLength(oracle.markdown ?? "", "utf8")} load=${load()}\n`,
      );
    }, 180_000);
  }
});

type CoreDb = InstanceType<typeof CoreDatabase>;

function memoryStorage(): Record<string, unknown> {
  const store = new Map<string, unknown>();
  return {
    write: async (key: string, value: unknown) => {
      store.set(key, value);
    },
    writeMulti: async (entries: readonly (readonly [string, unknown])[]) => {
      for (const [key, value] of entries) store.set(key, value);
    },
    readMulti: async (keys: readonly string[]) =>
      keys.filter((key) => store.has(key)).map((key) => [key, store.get(key)]),
    read: async (key: string) => store.get(key),
    remove: async (key: string) => {
      store.delete(key);
    },
    removeMulti: async (keys: readonly string[]) => {
      for (const key of keys) store.delete(key);
    },
    clear: async () => {
      store.clear();
    },
    getAllKeys: async () => [...store.keys()],
    encrypt: async () => {
      throw new Error("encrypt unavailable in test storage");
    },
    encryptMulti: async () => {
      throw new Error("encrypt unavailable in test storage");
    },
    decrypt: async () => {
      throw new Error("decrypt unavailable in test storage");
    },
    decryptMulti: async () => {
      throw new Error("decrypt unavailable in test storage");
    },
    deriveCryptoKey: async () => undefined,
    hash: async () => "test-hash",
    getCryptoKey: async () => undefined,
    generateCryptoKey: async () => {
      throw new Error("generateCryptoKey unavailable in test storage");
    },
  };
}

function closedFs(): Record<string, unknown> {
  const cancellable = { execute: async () => undefined, cancel: async () => undefined };
  return {
    downloadFile: async () => cancellable,
    uploadFile: async () => cancellable,
    readEncrypted: async () => undefined,
    writeEncryptedBase64: async () => undefined,
    deleteFile: async () => false,
    exists: async () => false,
    bulkExists: async () => [],
    getUploadedFileSize: async () => 0,
    clearFileStorage: async () => undefined,
    hashBase64: async () => ({ hash: "test-hash", type: "sha256" }),
  };
}

const openSqlite: InstanceType<typeof Database>[] = [];

async function bootCore(): Promise<{
  readonly db: CoreDb;
  readonly updates: () => number;
  readonly resetUpdates: () => void;
}> {
  const db = new CoreDatabase();
  db.setup({
    sqliteOptions: {
      dialect: (name: string) => {
        if (name !== "notesnook" && name !== "notesnook-logs") {
          throw new Error("unsupported test database");
        }
        const database = new Database(":memory:");
        database.loadExtension(betterTrigram.getLoadablePath());
        database.loadExtension(fts5Html.getLoadablePath());
        openSqlite.push(database);
        return new SqliteDialect({ database });
      },
      journalMode: "WAL",
      synchronous: "normal",
    },
    storage: memoryStorage(),
    fs: closedFs(),
    compressor: {
      compress: async (data: string) => data,
      decompress: async (data: string) => data,
    },
    batchSize: 100,
  } as never);
  await db.init();
  let updateCount = 0;
  const collection = (db.content as unknown as { collection: { update: unknown } }).collection;
  const originalUpdate = collection.update as (...args: unknown[]) => Promise<unknown>;
  collection.update = async (...args: unknown[]) => {
    updateCount += 1;
    return Reflect.apply(originalUpdate, collection, args) as Promise<unknown>;
  };
  return {
    db,
    updates: () => updateCount,
    resetUpdates: () => {
      updateCount = 0;
    },
  };
}

afterAll(() => {
  for (const sqlite of openSqlite.splice(0)) {
    try {
      sqlite.close();
    } catch {
      // already closed
    }
  }
});

const load = () => readFileSync("/proc/loadavg", "utf8").trim().split(" ").slice(0, 3).join(" ");

/**
 * The snapshot chain production runs, composed over the real projection:
 * metadata, then the decided lock, then the bounded content read.
 */
async function composedSnapshot(
  projection: ReturnType<typeof flattenLiveDatabaseToReadOnly>,
  id: string,
): Promise<
  | {
      readonly metadata: Awaited<ReturnType<typeof projection.noteMetadata>>;
      readonly content?: { readonly type: "html" | "tiptap"; readonly data: string };
      readonly contentRefusal?: "locked" | "read_failed";
    }
  | undefined
> {
  const metadata = await projection.noteMetadata(id);
  if (metadata === undefined) return undefined;
  let lock: "locked" | "unlocked";
  try {
    lock = await projection.readNoteLockState!(id);
  } catch {
    return { metadata, contentRefusal: "read_failed" };
  }
  if (lock !== "unlocked") return { metadata, contentRefusal: lock };
  try {
    const content = await projection.readOperatorNoteContent!(id);
    return { metadata, content: { type: content.type, data: content.data } };
  } catch {
    return { metadata, contentRefusal: "read_failed" };
  }
}

/**
 * The real-core write seam: by-note lookup always, the pure by-id read when
 * asked for, and mutators that throw if a refusal path ever reaches one.
 */
function realWriteSeam(
  db: CoreDb,
  options: { readonly rawReader: boolean },
): NotesnookWriteDatabase {
  const collection = (db.content as unknown as { collection: { get: unknown } }).collection;
  const mapRow = (row: {
    id: string;
    noteId: string;
    type: string;
    data: string;
    locked?: unknown;
  }) => ({
    id: row.id,
    noteId: row.noteId,
    type: (row.type === "tiny" ? "html" : row.type) as "html" | "tiptap",
    data: row.data,
    ...(typeof row.locked === "boolean" ? { locked: row.locked } : {}),
  });
  const never = async (): Promise<never> => {
    throw new Error("a refusal path reached a mutator");
  };
  return {
    note: async (id: string) => {
      const note = (await db.notes.note(id)) as unknown as
        | {
            id: string;
            title: string;
            contentId?: string;
            pinned?: boolean;
            favorite?: boolean;
            conflicted?: boolean;
            locked?: boolean;
            dateEdited: number;
          }
        | undefined;
      if (note === undefined) return undefined;
      return {
        id: note.id,
        title: note.title,
        ...(note.contentId === undefined ? {} : { contentId: note.contentId }),
        pinned: note.pinned === true,
        favorite: note.favorite === true,
        conflicted: note.conflicted === true,
        locked: note.locked === true,
        dateEdited: note.dateEdited,
      };
    },
    contentFindByNoteId: async (noteId: string) => {
      const row = (await db.content.findByNoteId(noteId)) as unknown as
        | { id: string; noteId: string; type: string; data: string; locked?: unknown }
        | undefined;
      return row === undefined ? undefined : mapRow(row);
    },
    ...(options.rawReader
      ? {
          contentGetById: async (contentId: string, _noteId: string) => {
            const row = (await Reflect.apply(collection.get as never, collection, [
              contentId,
            ])) as unknown as
              | { id: string; noteId: string; type: string; data: string; locked?: unknown }
              | undefined;
            return row === undefined ? undefined : mapRow(row);
          },
        }
      : {}),
    notesAdd: never,
    notesUpdate: never,
    notesTouch: never,
    contentAdd: never,
    contentUpdateByNoteId: never,
    notebookExists: async () => true,
    notebookNotes: async () => [],
    notebookAddNote: never,
    notebookRemoveNote: never,
    tagExists: async () => true,
    tagAdd: never,
    relationAdd: never,
    relationRemove: never,
    relationListForNote: async () => [],
  } as unknown as NotesnookWriteDatabase;
}

/** Seed an id-less 4 MiB content row and return its note id. */
async function seedIdlessRow(db: CoreDb, shape: "tiny" | "flat"): Promise<string> {
  const data =
    shape === "tiny"
      ? `<div data-type="document">${"<p>x</p>".repeat(Math.floor(4_194_304 / "<p>x</p>".length))}</div>`
      : `<div data-type="document">${`<p>${"x".repeat(100)}</p>`.repeat(
          Math.floor(4_194_304 / 108),
        )}</div>`;
  const noteId = (await db.notes.add({
    title: `id-less ${shape}`,
    content: { type: "tiptap", data },
  })) as unknown as string;
  await db.content.updateByNoteId({ type: "tiptap", data }, noteId);
  return noteId;
}

function revisionOf(dateEdited: number, noteId: string): ReturnType<typeof createRevisionToken> {
  return createRevisionToken({ id: noteId, dateEdited });
}

describe("write pre-reads refuse an over-bound id-less row without the rewrite", () => {
  for (const shape of ["tiny", "flat"] as const) {
    for (const operation of ["append", "update"] as const) {
      it(`${operation} on a 4 MiB id-less ${shape} row: same code as base, fast, no persist`, async () => {
        const core = await bootCore();
        const baseNote = await seedIdlessRow(core.db, shape);
        const rawNote = await seedIdlessRow(core.db, shape);
        const baseOriginal = (await core.db
          .sql()
          .selectFrom("content")
          .select(["data", "dateModified"])
          .where("noteId", "==", baseNote)
          .executeTakeFirstOrThrow()) as { data: string; dateModified: number };
        const rawOriginal = (await core.db
          .sql()
          .selectFrom("content")
          .select(["data", "dateModified"])
          .where("noteId", "==", rawNote)
          .executeTakeFirstOrThrow()) as { data: string; dateModified: number };
        expect(baseOriginal.data).toBe(rawOriginal.data);

        const run = async (
          noteId: string,
          seam: NotesnookWriteDatabase,
        ): Promise<{ code: string | undefined; wall: number }> => {
          const adapter = createNotesnookWriteAdapter({
            source: seam,
            codec: DETERMINISTIC_MARKDOWN_CODEC,
          });
          // Each note's own dateEdited defines its revision.
          const current = (await core.db.notes.note(noteId)) as unknown as {
            dateEdited: number;
          };
          const expectedRevision = revisionOf(current.dateEdited, noteId);
          const started = nodePerformance.now();
          try {
            if (operation === "append") {
              await adapter.appendNote({
                id: noteId,
                markdownFragment: "appended paragraph\n",
                expectedRevision,
              });
            } else {
              await adapter.updateNote({
                id: noteId,
                expectedRevision,
                patch: { content: "replacement body\n" },
              });
            }
            return { code: undefined, wall: nodePerformance.now() - started };
          } catch (error) {
            const code =
              typeof (error as { code?: unknown }).code === "string"
                ? (error as { code: string }).code
                : undefined;
            return { code, wall: nodePerformance.now() - started };
          }
        };

        const base = await run(baseNote, realWriteSeam(core.db, { rawReader: false }));
        // The base path rewrote and persisted the row (the thing being removed).
        const baseAfter = (await core.db
          .sql()
          .selectFrom("content")
          .select(["data"])
          .where("noteId", "==", baseNote)
          .executeTakeFirstOrThrow()) as { data: string };
        expect(baseAfter.data).not.toBe(baseOriginal.data);

        core.resetUpdates();
        const raw = await run(rawNote, realWriteSeam(core.db, { rawReader: true }));
        const rawAfter = (await core.db
          .sql()
          .selectFrom("content")
          .select(["data", "dateModified"])
          .where("noteId", "==", rawNote)
          .executeTakeFirstOrThrow()) as { data: string; dateModified: number };

        process.stdout.write(
          `${operation}/${shape}: base=${base.code} ${base.wall.toFixed(0)}ms raw=${raw.code} ${raw.wall.toFixed(0)}ms updates=${core.updates()} load=${load()}\n`,
        );
        expect(raw.code).toBe(base.code);
        expect(raw.code).toBe("unsupported_content");
        expect(raw.wall).toBeLessThan(1_000);
        expect(rawAfter).toEqual(rawOriginal);
        expect(core.updates()).toBe(0);
      }, 120_000);
    }
  }
});

const PEER = Object.freeze({ uid: 1000, gid: 1000, groups: [] });

/** The smallest in-memory operation store the operator runtime accepts. */
function memoryOperationStore(): OperatorOperationStore {
  let serial = 0;
  const records = new Map<string, OperationRecord>();
  return {
    insert: async (input) => {
      serial += 1;
      const record: OperationRecord = {
        handle: `op_${serial.toString(16).padStart(64, "0")}`,
        kind: input.kind,
        state: "prepared",
        payload: input.payload,
        createdAt: 0,
        expiresAt: input.ttlMs,
      };
      records.set(record.handle, record);
      return record;
    },
    get: async (handle) => {
      const record = records.get(handle);
      if (record === undefined) throw new Error("missing");
      return record;
    },
    list: async () => [...records.values()],
    transition: async (handle, expected, next, payload) => {
      const record = records.get(handle);
      if (record === undefined || record.state !== expected) throw new Error("bad transition");
      const nextRecord: OperationRecord = {
        ...record,
        state: next,
        ...(payload === undefined ? {} : { payload }),
      };
      records.set(handle, nextRecord);
      return nextRecord;
    },
  };
}

describe("real core: the read chain classifies by content id", () => {
  it("never calls core findByNoteId on the read path once a by-id reader exists", async () => {
    const core = await bootCore();
    const noteId = (await core.db.notes.add({
      title: "raw only",
      content: { type: "tiptap", data: "<p>raw only</p>" },
    })) as unknown as string;
    const content = core.db.content as unknown as {
      findByNoteId: (...args: unknown[]) => unknown;
    };
    const original = content.findByNoteId;
    let calls = 0;
    content.findByNoteId = (...args: unknown[]) => {
      calls += 1;
      return original.apply(content, args);
    };
    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    await projection.readNoteLockState!(noteId);
    await projection.noteMetadata(noteId);
    await projection.listNotes();
    await projection.noteContentDiagnostic?.(noteId);
    await projection.readOperatorNoteContent!(noteId);
    expect(calls).toBe(0);
  }, 120_000);

  it("covers lock state, metadata, listing, diagnostic, content and the snapshot chain", async () => {
    const core = await bootCore();
    const noteId = (await core.db.notes.add({
      title: "chain",
      content: { type: "tiptap", data: "<p>hello chain</p>" },
    })) as unknown as string;
    const note = (await core.db.notes.note(noteId)) as unknown as { contentId: string };
    const contentRow = (await core.db
      .sql()
      .selectFrom("content")
      .select(["id"])
      .where("noteId", "==", noteId)
      .executeTakeFirstOrThrow()) as { id: string };
    // The whole bug class needs the two ids to differ, as they do in production.
    expect(note.contentId).toBe(contentRow.id);
    expect(note.contentId).not.toBe(noteId);

    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    await expect(projection.readNoteLockState!(noteId)).resolves.toBe("unlocked");
    const metadata = await projection.noteMetadata(noteId);
    expect(metadata).not.toHaveProperty("locked");
    const listed = await projection.listNotes();
    expect(listed.find((entry) => entry.id === noteId)).not.toHaveProperty("locked");
    const diagnostic = await projection.noteContentDiagnostic?.(noteId);
    expect(diagnostic?.contentType).toBeDefined();
    const content = await projection.readOperatorNoteContent?.(noteId);
    expect(content?.data).toBe("<p>hello chain</p>");

    // The composed snapshot chain answers a body read end to end.
    const snapshot = await composedSnapshot(projection, noteId);
    expect(snapshot?.contentRefusal).toBeUndefined();
    expect(snapshot?.content?.data).toBe("<p>hello chain</p>");
    const response = await handleRpcRequest(
      { id: "chain-1", method: "notes.get", params: { id: noteId } },
      {
        search: async () => [],
        readOnly: {
          readNoteSnapshot: (id: string) => composedSnapshot(projection, id),
        },
      } as unknown as RpcHandlerRuntimeLike,
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("ok");
    expect(response.result.markdown).toContain("hello chain");

    // The operator edit load reads the same chain.
    const writeRuntime = createOperatorWriteRuntime({
      source: {
        read: async (id: string) => {
          const metadata = await projection.noteMetadata(id);
          if (metadata?.revision === undefined) return undefined;
          const loaded = await projection.readOperatorNoteContent!(id);
          return {
            revision: metadata.revision,
            content: { type: loaded.type, data: loaded.data },
          };
        },
        update: async () => ({ kind: "refused", code: "unsupported_content" }) as const,
      },
      store: memoryOperationStore(),
      resolveHandle: (handle: string) => handle,
    });
    const preimage = await writeRuntime.editPreimage({ id: noteId }, PEER);
    expect(preimage.kind).toBe("preimage");
    expect(preimage.markdown).toContain("hello chain");

    // The census classifies the same note through the same snapshot.
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: noteId }],
      readNoteSnapshot: (id: string) => composedSnapshot(projection, id),
    });
    const counted = await census.note(noteId, "handle");
    expect(counted).toBeDefined();
  }, 120_000);

  it("refuses a locked row categorically, and flags it locked everywhere", async () => {
    const core = await bootCore();
    const noteId = (await core.db.notes.add({
      title: "locked chain",
      content: { type: "tiptap", data: "<p>secret</p>" },
    })) as unknown as string;
    const cipher = JSON.stringify({ cipher: "ciphertext", iv: "iv", salt: "salt" });
    await core.db
      .sql()
      .updateTable("content")
      .set({ locked: true, data: cipher })
      .where("noteId", "==", noteId)
      .execute();

    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    await expect(projection.readNoteLockState!(noteId)).resolves.toBe("locked");
    const metadata = await projection.noteMetadata(noteId);
    expect(metadata?.locked).toBe(true);
    const listed = await projection.listNotes();
    expect(listed.find((entry) => entry.id === noteId)?.locked).toBe(true);
    await expect(projection.noteContentDiagnostic?.(noteId)).rejects.toThrow(/vault_locked/);
    const snapshot = await composedSnapshot(projection, noteId);
    expect(snapshot?.contentRefusal).toBe("locked");
    expect(snapshot?.content).toBeUndefined();
  }, 120_000);

  it("answers undecidable for a note whose named content row is absent", async () => {
    const core = await bootCore();
    const noteId = (await core.db.notes.add({
      title: "empty",
      content: { type: "tiptap", data: "<p>x</p>" },
    })) as unknown as string;
    await core.db.sql().deleteFrom("content").where("noteId", "==", noteId).execute();
    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    await expect(projection.readNoteLockState!(noteId)).rejects.toThrow(
      /lock state is unavailable/,
    );
    const snapshot = await composedSnapshot(projection, noteId);
    expect(snapshot?.contentRefusal).toBe("read_failed");
  }, 120_000);

  it("refuses a dense list over the P row threshold before any span", async () => {
    const core = await bootCore();
    // ~5.1 MB of `<li><p>x</p></li>`: its P is over STAGING_READ_ROW_BYTES, so
    // the row gate refuses it and no projection or worker job is reached.
    const data = `<div data-type="document"><ul>${"<li><p>x</p></li>".repeat(
      Math.floor(5_100_000 / "<li><p>x</p></li>".length),
    )}</ul></div>`;
    const noteId = (await core.db.notes.add({
      title: "dense list",
      content: { type: "tiptap", data },
    })) as unknown as string;
    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    await expect(projection.readOperatorNoteContent!(noteId)).rejects.toThrow(
      /unsupported_content/,
    );
    const calls = { chunked: 0, whole: 0 };
    const response = await handleRpcRequest(
      { id: "dense-1", method: "notes.get", params: { id: noteId } },
      {
        search: async () => [],
        readOnly: { readNoteSnapshot: (id: string) => composedSnapshot(projection, id) },
        projectionWorker: {
          project: async () => {
            calls.whole += 1;
            return undefined;
          },
          projectChunked: async () => {
            calls.chunked += 1;
            return { ok: false, reason: "document_too_large" };
          },
        },
      } as unknown as RpcHandlerRuntimeLike,
      createReadWriteNoDeleteServicePolicy(),
      { markdownBodyBytes: 8_000_000 },
    );
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("unavailable");
    expect(calls).toEqual({ chunked: 0, whole: 0 });
  }, 120_000);
});

/**
 * An id-less 4 MiB tiny-paragraph row: the shape whose first core read costs
 * seconds (measured 2.4 s at 4 MiB) and rewrites the row to ~16.7 MB.
 */
/**
 * The metadata-only `notes.get` answer over a real projection: the same
 * content-free path the daemon runs (no snapshot, no projection).
 */
async function metadataOnlyAnswer(
  projection: ReturnType<typeof flattenLiveDatabaseToReadOnly>,
  noteId: string,
): Promise<string | undefined> {
  const response = await handleRpcRequest(
    { id: "m-1", method: "notes.get", params: { id: noteId, metadataOnly: true } },
    {
      search: async () => [],
      noteMetadata: (id: string) => projection.noteMetadata(id),
      readNoteLockState: (id: string) => projection.readNoteLockState!(id),
    } as unknown as RpcHandlerRuntimeLike,
    createReadWriteNoDeleteServicePolicy(),
  );
  if (!response.ok || response.result.kind !== "note") return undefined;
  return response.result.contentStatus;
}

/** Null a note's contentId, as a legacy or partial record would carry it. */
async function nullContentId(core: Awaited<ReturnType<typeof bootCore>>, noteId: string) {
  await core.db
    .sql()
    .updateTable("notes")
    .set({ contentId: null } as never)
    .where("id", "==", noteId)
    .execute();
}

describe("real core: contentId-less notes keep main's lock and body answers", () => {
  it("a locked content row still answers locked everywhere", async () => {
    const core = await bootCore();
    const noteId = (await core.db.notes.add({
      title: "legacy locked",
      content: { type: "tiptap", data: "<p>secret</p>" },
    })) as unknown as string;
    const note = (await core.db.notes.note(noteId)) as unknown as { contentId: string };
    // A locked row is stored encrypted: the plugin parses its data as the
    // Cipher object, so the fixture must be cipher-shaped JSON.
    const cipher = JSON.stringify({ cipher: "ciphertext", iv: "iv", salt: "salt" });
    await core.db.content.collection.update(
      [note.contentId],
      { locked: true, data: cipher } as never,
      {
        modify: false,
      },
    );
    await nullContentId(core, noteId);

    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    // Main answered locked here (by-note fallback); failing open is not allowed.
    await expect(projection.readNoteLockState!(noteId)).resolves.toBe("locked");
    expect((await projection.noteMetadata(noteId))?.locked).toBe(true);
    const listed = await projection.listNotes();
    expect(listed.find((entry) => entry.id === noteId)?.locked).toBe(true);
    await expect(projection.readOperatorNoteContent!(noteId)).rejects.toThrow(/vault_locked/);
    const snapshot = await composedSnapshot(projection, noteId);
    expect(snapshot?.contentRefusal).toBe("locked");
    expect(snapshot?.content).toBeUndefined();
    await expect(metadataOnlyAnswer(projection, noteId)).resolves.toBe("locked");
  }, 120_000);

  it("an unlocked content row reads as at main (by-note lookup, rewrite included)", async () => {
    const core = await bootCore();
    const noteId = (await core.db.notes.add({
      title: "legacy unlocked",
      content: { type: "tiptap", data: "<p>plain legacy</p>" },
    })) as unknown as string;
    await nullContentId(core, noteId);

    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    await expect(projection.readNoteLockState!(noteId)).resolves.toBe("unlocked");
    expect(await projection.noteMetadata(noteId)).not.toHaveProperty("locked");
    const content = await projection.readOperatorNoteContent!(noteId);
    // Main's answer came from findByNoteId after preProcess; the restored
    // fallback gives the same bytes (the documented residual).
    const mainAnswer = await core.db.content.findByNoteId(noteId);
    expect(content.data).toBe(mainAnswer?.data);
    await expect(metadataOnlyAnswer(projection, noteId)).resolves.toBe("metadata");
  }, 120_000);

  it("no content row reads as at main (unlocked, empty body)", async () => {
    const core = await bootCore();
    const noteId = (await core.db.notes.add({
      title: "legacy empty",
      content: { type: "tiptap", data: "<p>x</p>" },
    })) as unknown as string;
    await core.db.sql().deleteFrom("content").where("noteId", "==", noteId).execute();
    await nullContentId(core, noteId);

    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    await expect(projection.readNoteLockState!(noteId)).resolves.toBe("unlocked");
    expect(await projection.noteMetadata(noteId)).not.toHaveProperty("locked");
    await expect(projection.readOperatorNoteContent!(noteId)).rejects.toThrow(
      /unsupported_content/,
    );
    const snapshot = await composedSnapshot(projection, noteId);
    expect(snapshot?.contentRefusal).toBe("read_failed");
    await expect(metadataOnlyAnswer(projection, noteId)).resolves.toBe("metadata");
  }, 120_000);
});

/**
 * An id-less 4 MiB tiny-paragraph row: the shape whose first core read costs
 * seconds (measured 2.4 s at 4 MiB) and rewrites the row to ~16.7 MB.
 */
const TINY_4MIB = `<div data-type="document">${"<p>x</p>".repeat(
  Math.floor(4_194_304 / "<p>x</p>".length),
)}</div>`;

describe("residual rewrite wall at 4 MiB", () => {
  it("reads an id-less 4 MiB row without rewriting it, inside the 2,000 ms budget", async () => {
    const core = await bootCore();
    const noteId = (await core.db.notes.add({
      title: "id-less 4 MiB",
      content: { type: "tiptap", data: TINY_4MIB },
    })) as unknown as string;
    // Force exactly the id-less fixture: notes.add may run its own postProcess.
    await core.db.content.updateByNoteId({ type: "tiptap", data: TINY_4MIB }, noteId);
    const before = (await core.db
      .sql()
      .selectFrom("content")
      .select(["data", "dateModified"])
      .where("noteId", "==", noteId)
      .executeTakeFirstOrThrow()) as { data: string; dateModified: number };
    expect(before.data).toBe(TINY_4MIB);

    const projection = flattenLiveDatabaseToReadOnly(core.db as never);
    core.resetUpdates();
    const started = nodePerformance.now();
    const content = await projection.readOperatorNoteContent?.(noteId);
    const wall = nodePerformance.now() - started;
    process.stdout.write(
      `id-less 4 MiB tiny through the projection: wall=${wall.toFixed(1)}ms persistedUpdates=${core.updates()} load=${load()}\n`,
    );
    expect(content?.data).toBe(TINY_4MIB);
    const after = (await core.db
      .sql()
      .selectFrom("content")
      .select(["data", "dateModified"])
      .where("noteId", "==", noteId)
      .executeTakeFirstOrThrow()) as { data: string; dateModified: number };
    expect(after).toEqual(before);
    expect(core.updates()).toBe(0);
    expect(wall).toBeLessThanOrEqual(2_000);
  }, 120_000);
});
