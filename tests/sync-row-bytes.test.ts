/**
 * S0 — P measure foundation: `syncRowBytes` parity with core's collector.
 *
 * P is the UTF-8 byte length of `JSON.stringify(row)` exactly as vendored
 * `@notesnook/core@8.1.3`'s sync collector builds it
 * (`dist/index.js:6739-6756`, `filterSyncableItems`) from the row
 * `SqliteBooleanPlugin.transformResult` hands it (`dist/index.js:1053-1077`:
 * deleted-row truncation, boolean `=== 1` normalisation, tiptap
 * `conflicted`/locked-`data` parsing). {@link NOTESNOOK_ROW_BYTES} is the
 * server ceiling for P; nothing gates on either yet (measurement only).
 *
 * Two layers of proof:
 *
 *   1. Synthetic unit shapes (fast, no database): every shape the helper
 *      must handle, in both raw-database and plugin-shaped input forms,
 *      asserted against an explicitly written expected collector object.
 *   2. Parity against the REAL vendored core: rows inserted into a real
 *      in-memory core `Database` (core's own plugins, the production
 *      dialect extensions), read back plugin-shaped, and driven through
 *      core's real collector (`db.syncer.sync.collector.collect`,
 *      `dist/index.js:6690-6725`) with only the user encryption key and
 *      the storage `encryptMulti` stubbed — the stub captures the exact
 *      strings `filterSyncableItems` produced, before any encryption or
 *      network. One shape cannot reach that collector: `unsynced()`
 *      excludes rows with `conflicted IS NOT NULL` (dist:1401-1404) in
 *      both normal and force sync, so a conflicted row is never pushed.
 *      For that shape the collector string is reproduced from
 *      `filterSyncableItems` (dist:6739-6756) applied to the real
 *      plugin-shaped read-back row, and the exclusion itself is asserted
 *      against the real collector's capture.
 *
 * Lone surrogates: core/SQLite cannot store one faithfully — a lone
 * surrogate inserted into `content.data` reads back as U+FFFD replacement
 * characters (asserted below against the real database). The synthetic
 * lone-surrogate unit test therefore pins the helper's `JSON.stringify`
 * semantics on a JS row object, and the real-database test pins parity
 * for the row core actually returns and actually collects.
 *
 * Fixtures are invented; no live daemon, account, network or `var/` state.
 */

import { Buffer } from "node:buffer";
import { createRequire } from "node:module";

import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database as CoreDatabase } from "@notesnook/core";

import { syncRowBytes, type SyncRow } from "../src/core/sync-row-bytes.js";
import { NOTESNOOK_ROW_BYTES } from "../src/core/size-limits.js";
import { DETERMINISTIC_MARKDOWN_CODEC } from "../src/core/notesnook-write-codec.js";

const DATE = 1_700_000_000_000;

/** A full plugin-shaped content row in database column order. */
function pluginRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "0123456789abcdef0123456789",
    type: "tiptap",
    dateModified: DATE,
    dateCreated: DATE,
    synced: false,
    deleted: false,
    noteId: "note-id-0123456789abcdef",
    data: '<p data-block-id="p1">hi</p>',
    locked: false,
    localOnly: false,
    conflicted: null,
    sessionId: null,
    dateEdited: DATE,
    dateResolved: null,
    ...overrides,
  };
}

/** The expected collector object for a non-deleted, non-localOnly row. */
function collectorObject(row: Record<string, unknown>): Record<string, unknown> {
  const projected = { ...row };
  delete projected["synced"];
  return projected;
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

// ---------------------------------------------------------------------------
// Synthetic shapes.
// ---------------------------------------------------------------------------

describe("syncRowBytes — synthetic collector shapes", () => {
  it("plain plugin-shaped row: clone minus synced, exact bytes", () => {
    const row = pluginRow();
    expect(syncRowBytes(row)).toBe(bytesOf(collectorObject(row)));
    // `synced` is excluded in every form it is stored in.
    for (const synced of [true, false, 1, 0, null]) {
      const variant = pluginRow({ synced });
      expect(syncRowBytes(variant), `synced=${String(synced)}`).toBe(
        bytesOf(collectorObject(variant)),
      );
    }
    const withoutSynced = pluginRow();
    delete withoutSynced["synced"];
    expect(syncRowBytes(withoutSynced)).toBe(bytesOf(withoutSynced));
  });

  it("does not mutate its input", () => {
    const row = pluginRow({ synced: 1, locked: null, conflicted: '{"id":"inner"}' });
    const before = JSON.stringify(row);
    syncRowBytes(row);
    expect(JSON.stringify(row)).toBe(before);
  });

  it("raw database booleans normalise plugin-style: null/0 -> false, 1 -> true", () => {
    const raw = pluginRow({ synced: 1, deleted: 0, locked: null, localOnly: null });
    const expected = pluginRow({ synced: false, deleted: false, locked: false, localOnly: false });
    expect(syncRowBytes(raw)).toBe(bytesOf(collectorObject(expected)));
    // The raw and plugin forms of the same row measure identically.
    expect(syncRowBytes(raw)).toBe(syncRowBytes(expected));
    // A normalised `true` is 4 bytes where the raw `1`/`null` would be 1/4:
    // locked:true via raw 1 must parse locked data (covered below) and
    // measure as `true`, never as `1`.
    const lockedRaw = pluginRow({ locked: 1, data: { cipher: "abc", iv: "i", salt: "s" } });
    const lockedPlugin = pluginRow({ locked: true, data: { cipher: "abc", iv: "i", salt: "s" } });
    expect(syncRowBytes(lockedRaw)).toBe(syncRowBytes(lockedPlugin));
    expect(syncRowBytes(lockedRaw)).toBe(bytesOf(collectorObject(lockedPlugin)));
  });

  it("quote/backslash/newline-dense data escapes exactly as JSON.stringify", () => {
    const data = '<p data-block-id="p1">' + '"\\\n\t\r\b\f'.repeat(500) + "</p>";
    const row = pluginRow({ data });
    expect(syncRowBytes(row)).toBe(bytesOf(collectorObject(row)));
  });

  it("control-character-dense data (incl. NUL) escapes exactly as JSON.stringify", () => {
    const data = "\u0001\u001f\u0000\u0007\u000b".repeat(500);
    const row = pluginRow({ data });
    expect(syncRowBytes(row)).toBe(bytesOf(collectorObject(row)));
  });

  it("multibyte data counts UTF-8 bytes, not UTF-16 code units", () => {
    // 2-byte (é), 3-byte (€, CJK), 4-byte astral (😀, U+10FFFF).
    const data = '<p data-block-id="p1">é€漢😀\u{10FFFF}</p>'.repeat(200);
    const row = pluginRow({ data });
    const expected = bytesOf(collectorObject(row));
    expect(syncRowBytes(row)).toBe(expected);
    // The UTF-16 length is strictly smaller, so a length-counting helper
    // cannot pass this shape.
    expect(JSON.stringify(collectorObject(row)).length).toBeLessThan(expected);
  });

  it("lone surrogates in a JS row stringify exactly as core's stringify", () => {
    // Core/SQLite cannot store these faithfully (real-database proof
    // below); on a JS row object the collector's own JSON.stringify
    // escapes each lone surrogate as ASCII, and the helper must match.
    const row = pluginRow({ data: '<p data-block-id="p1">a\ud800b\udc00c</p>' });
    expect(syncRowBytes(row)).toBe(bytesOf(collectorObject(row)));
  });

  it("conflicted as parsed object (plugin form) and as stored JSON text (raw form) measure the same", () => {
    const inner = {
      id: "inner-id",
      type: "tiptap",
      data: '<p>"quoted" \\ dense\ninner</p>'.repeat(120),
      dateModified: DATE,
    };
    const pluginForm = pluginRow({ conflicted: inner });
    const rawForm = pluginRow({ conflicted: JSON.stringify(inner) });
    const expected = collectorObject(pluginRow({ conflicted: inner }));
    expect(syncRowBytes(pluginForm)).toBe(bytesOf(expected));
    expect(syncRowBytes(rawForm)).toBe(bytesOf(expected));
    // The string form is a different, larger collector string for
    // quote-dense inner data — stringifying conflicted as a string (or
    // failing to parse stored text) cannot pass.
    const stringFormBytes = bytesOf(
      collectorObject(pluginRow({ conflicted: JSON.stringify(inner) })),
    );
    expect(syncRowBytes(pluginForm)).not.toBe(stringFormBytes);
    expect(stringFormBytes).toBeGreaterThan(bytesOf(expected));
  });

  it("conflicted stays stored text for a tiny row (no DataMapper for tiny)", () => {
    const inner = { id: "inner-id", data: "<p>x</p>" };
    const row = pluginRow({ type: "tiny", conflicted: JSON.stringify(inner) });
    expect(syncRowBytes(row)).toBe(bytesOf(collectorObject(row)));
  });

  it("locked data: Cipher object (plugin) and stored JSON text (raw) measure the same; unlocked data is never parsed", () => {
    const cipher = { cipher: "aGVsbG8=", iv: "aXY=", salt: "c2FsdA==" };
    const pluginForm = pluginRow({ locked: true, data: cipher });
    const rawForm = pluginRow({ locked: 1, data: JSON.stringify(cipher) });
    expect(syncRowBytes(pluginForm)).toBe(bytesOf(collectorObject(pluginForm)));
    expect(syncRowBytes(rawForm)).toBe(bytesOf(collectorObject(pluginForm)));
    const unlocked = pluginRow({ locked: false, data: JSON.stringify(cipher) });
    expect(syncRowBytes(unlocked)).toBe(bytesOf(collectorObject(unlocked)));
  });

  it("deleted rows truncate to {deleted, dateModified, id} (synced deleted by the collector)", () => {
    const full = pluginRow({ deleted: 1, synced: 0, data: "x".repeat(100_000) });
    const truncated = { deleted: true, dateModified: DATE, id: full["id"] };
    expect(syncRowBytes(full)).toBe(bytesOf(truncated));
    // The plugin-truncated read-back form measures the same.
    const readBack = { deleted: true, synced: 0, dateModified: DATE, id: full["id"] };
    expect(syncRowBytes(readBack)).toBe(bytesOf(truncated));
    // Id-length dependence at a 13-digit dateModified: the same keys and
    // values as the tombstone, so the same lengths — 63/79/89 B.
    for (const [idLength, expectedBytes] of [
      [10, 63],
      [26, 79],
      [36, 89],
    ] as const) {
      const id = "i".repeat(idLength);
      const row = pluginRow({ id, deleted: true, data: "ignored" });
      expect(syncRowBytes(row), `id length ${idLength}`).toBe(expectedBytes);
      expect(syncRowBytes(row)).toBe(bytesOf({ deleted: true, dateModified: DATE, id }));
    }
  });

  it("localOnly rows tombstone to {id, deleted, dateModified} by id length, whatever data holds", () => {
    for (const [idLength, expectedBytes] of [
      [10, 63],
      [26, 79],
      [36, 89],
    ] as const) {
      const id = "i".repeat(idLength);
      const pluginForm = pluginRow({ id, localOnly: true, data: "x".repeat(100_000) });
      const rawForm = pluginRow({ id, localOnly: 1, data: "y".repeat(100_000) });
      const tombstone = { id, deleted: true, dateModified: DATE };
      expect(syncRowBytes(pluginForm), `id length ${idLength}`).toBe(expectedBytes);
      expect(syncRowBytes(rawForm)).toBe(expectedBytes);
      expect(bytesOf(tombstone)).toBe(expectedBytes);
    }
  });

  it("id length moves P by exactly the length difference on plain rows", () => {
    const short = pluginRow({ id: "i".repeat(10) });
    const long = pluginRow({ id: "i".repeat(36) });
    expect(syncRowBytes(long) - syncRowBytes(short)).toBe(26);
  });

  it("field set matters, field order does not", () => {
    const base = pluginRow();
    const scrambled: Record<string, unknown> = {};
    for (const key of Object.keys(base).reverse()) scrambled[key] = base[key];
    expect(syncRowBytes(scrambled)).toBe(syncRowBytes(base));

    // An absent optional field is omitted; a null one is serialized.
    const absent = pluginRow();
    delete absent["sessionId"];
    delete absent["dateResolved"];
    expect(syncRowBytes(absent)).toBe(bytesOf(collectorObject(absent)));
    expect(syncRowBytes(base)).toBeGreaterThan(syncRowBytes(absent));
  });

  it("block-id-carrying data from the current codec measures as stored", () => {
    const encoded = DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown(
      '# Heading\n\nBody with "quotes" and a\nnewline.\n\n- [ ] task\n',
    );
    expect(encoded.data).toContain("data-block-id");
    const row = pluginRow({ data: encoded.data });
    expect(syncRowBytes(row)).toBe(bytesOf(collectorObject(row)));
  });

  it("sessionId/dateResolved when set are counted", () => {
    const row = pluginRow({ sessionId: "sess-1", dateResolved: DATE + 1 });
    expect(syncRowBytes(row)).toBe(bytesOf(collectorObject(row)));
    expect(syncRowBytes(row)).toBeGreaterThan(syncRowBytes(pluginRow()));
  });
});

// ---------------------------------------------------------------------------
// Boundary at NOTESNOOK_ROW_BYTES.
// ---------------------------------------------------------------------------

describe("syncRowBytes — ceiling boundary", () => {
  function rowAtP(target: number): Record<string, unknown> {
    // Plain-ASCII filler: one data byte == one P byte, so the filler
    // length is the target minus the independently computed overhead.
    const empty = pluginRow({ data: "" });
    const overhead = bytesOf(collectorObject(empty));
    return pluginRow({ data: "a".repeat(target - overhead) });
  }

  it("pins the ceiling constant and the P, P+1 measurements", () => {
    expect(NOTESNOOK_ROW_BYTES).toBe(12_533_744);
    for (const target of [12_533_744, 12_533_745]) {
      const row = rowAtP(target);
      // Independent expected value, straight from the collector object.
      expect(bytesOf(collectorObject(row)), `P target ${target}`).toBe(target);
      expect(syncRowBytes(row), `P target ${target}`).toBe(target);
    }
  });

  it("base64url(P+16) arithmetic: exactly at the server cipher bound, then over", () => {
    // 12,533,744 + 16 = 12,533,760 bytes; divisible by 3, so the unpadded
    // base64url length is 12,533,760 * 4 / 3 = 16,711,680.
    expect((12_533_744 + 16) % 3).toBe(0);
    expect(((12_533_744 + 16) * 4) / 3).toBe(16_711_680);
    expect(Buffer.alloc(12_533_744 + 16).toString("base64url").length).toBe(16_711_680);
    // One P byte more: 12,533,761 bytes, remainder 1 mod 3, encodes to
    // 4 * ceil(12,533,761 / 3) - 2 = 16,711,682 characters — over.
    expect((12_533_745 + 16) % 3).toBe(1);
    expect(4 * Math.ceil((12_533_745 + 16) / 3) - 2).toBe(16_711_682);
    expect(Buffer.alloc(12_533_745 + 16).toString("base64url").length).toBe(16_711_682);
  });
});

// ---------------------------------------------------------------------------
// Parity against the real vendored core collector.
// ---------------------------------------------------------------------------

const requireCjs = createRequire(import.meta.url);
const betterTrigram = requireCjs("sqlite-better-trigram") as {
  getLoadablePath: () => string;
};
const fts5Html = requireCjs("sqlite3-fts5-html") as { getLoadablePath: () => string };

type CoreDb = InstanceType<typeof CoreDatabase>;

/**
 * The `filterSyncableItems` transformation (core dist:6739-6756) reproduced
 * on a clone — used only for the conflicted shape, which `unsynced()`
 * never delivers to the real collector (dist:1401-1404). Everything else
 * below is captured from the real collector.
 */
function reproducedCollectorString(row: Record<string, unknown>): string {
  const item = { ...row };
  delete item["synced"];
  return JSON.stringify(
    "localOnly" in item && item["localOnly"]
      ? { id: item["id"], deleted: true, dateModified: item["dateModified"] }
      : item,
  );
}

describe("syncRowBytes — real core collector parity", () => {
  let db: CoreDb;
  let sqlite: InstanceType<typeof Database>[] = [];
  // Exact strings the real collector handed to storage.encryptMulti, in
  // capture order, reset per collect() run.
  let captured: string[] = [];

  // id -> the row object to feed the helper (plugin-shaped read-back, plus
  // a raw-form twin where the shape has one).
  const readBack = new Map<string, Record<string, unknown>>();
  const rawTwin = new Map<string, Record<string, unknown>>();

  const conflictedInner = {
    id: "conflicted-inner-id",
    type: "tiptap",
    data: '<p>"quoted" \\ dense\ninner "again"</p>'.repeat(200),
    dateModified: DATE,
  };
  const cipher = { cipher: "aGVsbG8=", iv: "aXY=", salt: "c2FsdA==" };
  const codecData = DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown(
    'Codec body with "quotes".\n\n- [ ] a task\n',
  ).data;

  const pendingInserts: Record<string, unknown>[] = [];

  // [label, insert values (raw DB shape), raw twin for the helper]. The
  // label names the shape at the call site; the id is in the values.
  function insertCase(
    _label: string,
    values: Record<string, unknown>,
    twin?: Record<string, unknown>,
  ): string {
    const raw: Record<string, unknown> = {
      type: "tiptap",
      dateModified: DATE,
      dateCreated: DATE,
      synced: 0,
      deleted: 0,
      noteId: "parity-note",
      data: '<p data-block-id="p1">hi</p>',
      locked: 0,
      localOnly: 0,
      conflicted: null,
      sessionId: null,
      dateEdited: DATE,
      dateResolved: null,
      ...values,
    };
    rawTwin.set(raw["id"] as string, twin ?? { ...raw });
    pendingInserts.push(raw);
    return raw["id"] as string;
  }

  const IDS = {
    plain: "",
    quotes: "",
    control: "",
    multibyte: "",
    loneSurrogate: "",
    locked: "",
    conflicted: "",
    deleted: "",
    localOnlyShort: "",
    localOnly27: "",
    nullBooleans: "",
    syncedTrue: "",
    idShort: "",
    idLong: "",
    codec: "",
  };

  beforeAll(async () => {
    const memoryStorage = (): Record<string, unknown> => {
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
        // The capture point: the real collector's syncable strings arrive
        // here. Return dummy ciphers so the collector can finish without
        // any real encryption, account or network.
        encryptMulti: async (_key: unknown, items: readonly string[]) => {
          captured.push(...items);
          return items.map(() => ({ cipher: "dummy", iv: "iv", salt: "salt" }));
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
    };
    const closedFs = (): Record<string, unknown> => {
      const cancellable = {
        execute: async () => undefined,
        cancel: async () => undefined,
      };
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
    };

    sqlite = [];
    db = new CoreDatabase();
    db.setup({
      sqliteOptions: {
        dialect: (name: string) => {
          if (name !== "notesnook" && name !== "notesnook-logs") {
            throw new Error("unsupported test database");
          }
          const database = new Database(":memory:");
          database.loadExtension(betterTrigram.getLoadablePath());
          database.loadExtension(fts5Html.getLoadablePath());
          sqlite.push(database);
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
    // The collector's only account-shaped precondition (dist:6692-6696):
    // a truthy key with key+salt. No account exists; the stubbed storage
    // above never uses the key.
    (db.user as unknown as { getEncryptionKey: () => Promise<unknown> }).getEncryptionKey =
      async () => ({ key: "test-key", salt: "test-salt" });

    IDS.plain = insertCase("plain", { id: "parity-plain-00000000000001" });
    IDS.quotes = insertCase("quote/backslash/newline-dense", {
      id: "parity-quotes-0000000000001",
      data: '<p data-block-id="p1">' + '"\\\n\t\r'.repeat(2_000) + "</p>",
    });
    IDS.control = insertCase("control-character-dense", {
      id: "parity-control-00000000001",
      data: "\u0001\u001f\u0000".repeat(2_000),
    });
    IDS.multibyte = insertCase("multibyte", {
      id: "parity-multi-00000000000001",
      data: '<p data-block-id="p1">é€漢😀\u{10FFFF}</p>'.repeat(200),
    });
    IDS.loneSurrogate = insertCase("lone surrogate (stored form)", {
      id: "parity-lone-000000000000011",
      data: '<p data-block-id="p1">a\ud800b\udc00c</p>',
    });
    IDS.locked = insertCase(
      "locked cipher",
      { id: "parity-locked-0000000000001", locked: 1, data: cipher },
      {
        type: "tiptap",
        dateModified: DATE,
        dateCreated: DATE,
        synced: 0,
        deleted: 0,
        noteId: "parity-note",
        data: JSON.stringify(cipher),
        locked: 1,
        localOnly: 0,
        conflicted: null,
        sessionId: null,
        dateEdited: DATE,
        dateResolved: null,
        id: "parity-locked-0000000000001",
      },
    );
    IDS.conflicted = insertCase("conflicted", {
      id: "parity-conflicted-0000001",
      conflicted: conflictedInner,
    });
    IDS.deleted = insertCase("deleted", {
      id: "parity-deleted-00000000001",
      deleted: 1,
      data: "x".repeat(100_000),
    });
    IDS.localOnlyShort = insertCase("localOnly id-length 10", {
      id: "i".repeat(10),
      localOnly: 1,
      data: "x".repeat(100_000),
    });
    IDS.localOnly27 = insertCase("localOnly id-length 27", {
      id: "parity-localonly-0000000001",
      localOnly: 1,
      data: "y".repeat(100_000),
    });
    IDS.nullBooleans = insertCase("null booleans", {
      id: "parity-nulls-0000000000001",
      synced: null,
      deleted: null,
      locked: null,
      localOnly: null,
    });
    IDS.syncedTrue = insertCase("synced true (force collect only)", {
      id: "parity-syncedtrue-000001",
      synced: 1,
    });
    IDS.idShort = insertCase("id length 10", { id: "j".repeat(10) });
    IDS.idLong = insertCase("id length 36", { id: "parity-idlong-0000000000000000000001" });
    IDS.codec = insertCase("codec block-id data", {
      id: "parity-codec-0000000000001",
      data: codecData,
    });

    for (const raw of pendingInserts) {
      await db
        .sql()
        .insertInto("content")
        .values(raw as never)
        .execute();
      const back = await db
        .sql()
        .selectFrom("content")
        .selectAll()
        .where("id", "==", raw["id"] as string)
        .executeTakeFirstOrThrow();
      readBack.set(raw["id"] as string, back as unknown as Record<string, unknown>);
    }
    pendingInserts.length = 0;
  }, 120_000);

  afterAll(async () => {
    try {
      await (db as unknown as { close?: () => Promise<void> }).close?.();
    } catch {
      // best-effort teardown; in-memory databases die with the process
    }
    for (const database of sqlite) {
      try {
        database.close();
      } catch {
        // already closed
      }
    }
  });

  /** Drive the real collector once; return id -> captured collector string. */
  async function collectById(forceSync: boolean): Promise<Map<string, string>> {
    captured = [];
    for await (const _item of db.syncer.sync.collector.collect(100, forceSync)) {
      // Items are yielded after the capture; draining the generator is
      // what drives unsynced/filterSyncableItems/encryptMulti per chunk.
    }
    const byId = new Map<string, string>();
    for (const text of captured) {
      const parsed = JSON.parse(text) as { id?: unknown };
      if (typeof parsed.id === "string") byId.set(parsed.id, text);
    }
    return byId;
  }

  it("real collector (normal sync) agrees with the helper on every unsynced shape", async () => {
    const byId = await collectById(false);
    const expectedIds = [
      IDS.plain,
      IDS.quotes,
      IDS.control,
      IDS.multibyte,
      IDS.loneSurrogate,
      IDS.locked,
      IDS.deleted,
      IDS.localOnlyShort,
      IDS.localOnly27,
      IDS.nullBooleans,
      IDS.idShort,
      IDS.idLong,
      IDS.codec,
    ];
    for (const id of expectedIds) {
      const collectorString = byId.get(id);
      expect(collectorString, `collector captured ${id}`).toBeDefined();
      if (collectorString === undefined) continue;
      const expectedBytes = Buffer.byteLength(collectorString, "utf8");
      expect(syncRowBytes(readBack.get(id) as SyncRow), `read-back ${id}`).toBe(expectedBytes);
      // The raw twin measures identically too — except the lone-surrogate
      // shape, whose pre-storage JS string core/SQLite cannot store
      // faithfully (read-back proof below): there the twin is the
      // un-storable input, so only the read-back row can agree.
      if (id === IDS.loneSurrogate) {
        expect(syncRowBytes(rawTwin.get(id) as SyncRow)).not.toBe(expectedBytes);
      } else {
        expect(syncRowBytes(rawTwin.get(id) as SyncRow), `raw twin ${id}`).toBe(expectedBytes);
      }
    }
    // Shapes unsynced() withholds from a normal collect: the synced row
    // (isFalse(synced) filter) and the conflicted row (conflicted filter).
    expect(byId.has(IDS.syncedTrue)).toBe(false);
    expect(byId.has(IDS.conflicted)).toBe(false);
  }, 120_000);

  it("real collector (force sync) agrees with the helper on the synced shape", async () => {
    const byId = await collectById(true);
    const collectorString = byId.get(IDS.syncedTrue);
    expect(collectorString).toBeDefined();
    if (collectorString !== undefined) {
      expect(syncRowBytes(readBack.get(IDS.syncedTrue) as SyncRow)).toBe(
        Buffer.byteLength(collectorString, "utf8"),
      );
    }
    // Even a force collect never delivers a conflicted row (dist:1403).
    expect(byId.has(IDS.conflicted)).toBe(false);
  }, 120_000);

  it("conflicted shape: helper agrees with the reproduced collector on the real read-back row", () => {
    const row = readBack.get(IDS.conflicted) as Record<string, unknown>;
    // Plugin proof: conflicted came back as the parsed object.
    expect(row["conflicted"]).toEqual(conflictedInner);
    const reproduced = reproducedCollectorString(row);
    expect(syncRowBytes(row)).toBe(Buffer.byteLength(reproduced, "utf8"));
    expect(syncRowBytes(rawTwin.get(IDS.conflicted) as SyncRow)).toBe(
      Buffer.byteLength(reproduced, "utf8"),
    );
    // Stringifying conflicted as stored text would overcount this
    // quote-dense inner row.
    const stringForm = collectorObject({
      ...row,
      conflicted: JSON.stringify(conflictedInner),
    });
    expect(syncRowBytes(row)).not.toBe(bytesOf(stringForm));
  });

  it("lone surrogates are not stored faithfully by core/SQLite (stored form is U+FFFD)", () => {
    const row = readBack.get(IDS.loneSurrogate) as Record<string, unknown>;
    const data = row["data"] as string;
    expect(data).not.toContain("\ud800");
    expect(data).not.toContain("\udc00");
    expect(data).toContain("\ufffd\ufffd\ufffd");
  });

  it("localOnly tombstones in the real capture are id-length sized", async () => {
    const byId = await collectById(true);
    expect(Buffer.byteLength(byId.get(IDS.localOnlyShort) as string, "utf8")).toBe(63);
    // The second parity id is 27 chars, so its tombstone is 80 B.
    const tombstone27 = byId.get(IDS.localOnly27) as string;
    expect(Buffer.byteLength(tombstone27, "utf8")).toBe(80);
    expect(syncRowBytes(readBack.get(IDS.localOnly27) as SyncRow)).toBe(
      Buffer.byteLength(tombstone27, "utf8"),
    );
    expect(JSON.parse(tombstone27)).toEqual({
      id: IDS.localOnly27,
      deleted: true,
      dateModified: DATE,
    });
  }, 120_000);
});
