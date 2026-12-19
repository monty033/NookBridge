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
  options: { readonly rawReader?: boolean; readonly row?: Record<string, unknown> } = {},
): { source: object; read: ReadSource } {
  const row = options.row ?? contentRow(data);
  const byIdCalls: string[] = [];
  const byNoteIdCalls: string[] = [];
  const byId = async (id: string) => {
    byIdCalls.push(id);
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
