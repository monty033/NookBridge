/**
 * Issue #382 — a sync must not report success when the server did not accept
 * a batch.
 *
 * The vendored `@notesnook/core` 8.1.3 collector marks a batch synced when its
 * consumer resumes the iterator after a `PushItems` call. A falsy `PushItems`
 * result must therefore reject the send (closing the collector before its
 * `UPDATE ... SET synced: true`) instead of logging and continuing.
 *
 * These tests drive the real vendored core over an in-memory SQLite database
 * with a fake SignalR connection (no account, network, daemon or `var/` state).
 * Fixtures are invented.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it } from "vitest";
import { Database as CoreDatabase } from "@notesnook/core";

import { createLiveLocalWriteComposition } from "../src/core/notesnook-live-write-capability.js";
import { createLiveRemoteSyncExecutor } from "../src/core/notesnook-live-remote-sync.js";
import { SyncCoordinator } from "../src/core/notesnook-sync-coordinator.js";

const requireCjs = createRequire(import.meta.url);
const betterTrigram = requireCjs("sqlite-better-trigram") as { getLoadablePath: () => string };
const fts5Html = requireCjs("sqlite3-fts5-html") as { getLoadablePath: () => string };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PATCH_ERROR = "Sync send failed: server did not accept the batch.";

type CoreDb = InstanceType<typeof CoreDatabase>;
type PushRecord = { type: unknown; ids: string[] };

const sqliteHandles: Array<{ close: () => void }> = [];
const openDatabases: CoreDb[] = [];

afterEach(async () => {
  for (const db of openDatabases.splice(0)) {
    try {
      await (db as unknown as { close?: () => Promise<void> }).close?.();
    } catch {
      // best-effort teardown; in-memory databases die with the process
    }
  }
  for (const sqlite of sqliteHandles.splice(0)) {
    try {
      sqlite.close();
    } catch {
      // already closed
    }
  }
});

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
    encryptMulti: async (_key: unknown, items: readonly string[]) =>
      items.map(() => ({ cipher: "dummy", iv: "iv", salt: "salt" })),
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
    hashBase64: async () => ({ hash: "test-hash", type: "sha256" }),
  };
}

function closedFs(): Record<string, unknown> {
  const cancellable = { execute: async () => undefined, cancel: async () => undefined };
  return {
    downloadFile: async () => cancellable,
    uploadFile: async () => cancellable,
    queueUploads: async () => undefined,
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

async function bootCore(): Promise<CoreDb> {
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
        sqliteHandles.push(database);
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
  openDatabases.push(db);
  return db;
}

type FakeConnection = {
  state: string;
  invoke: (method: string, ...args: unknown[]) => Promise<unknown>;
  send: (method: string, ...args: unknown[]) => Promise<void>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  onclose: (handler: unknown) => void;
};

function makeFakeConnection(respond: (deviceId: unknown, item: unknown) => unknown): {
  connection: FakeConnection;
  invokes: string[];
  pushes: PushRecord[];
  sent: string[];
} {
  const invokes: string[] = [];
  const pushes: PushRecord[] = [];
  const sent: string[] = [];
  const connection: FakeConnection = {
    state: "Connected",
    async invoke(method: string, ...args: unknown[]) {
      invokes.push(method);
      if (method === "PushItems") {
        const item = args[1] as { type?: unknown; items?: Array<{ id?: unknown }> } | undefined;
        pushes.push({
          type: item?.type,
          ids: (item?.items ?? [])
            .map((entry) => entry.id)
            .filter((id): id is string => typeof id === "string"),
        });
        return respond(args[0], item);
      }
      if (method === "RequestFetch") return undefined;
      throw new Error(`unexpected sync invoke: ${method}`);
    },
    async send(method: string) {
      sent.push(method);
    },
    async start() {},
    async stop() {},
    onclose() {},
  };
  return { connection, invokes, pushes, sent };
}

function attachSync(db: CoreDb, connection: FakeConnection): void {
  const syncer = db.syncer as unknown as {
    sync: { connection: unknown; devices: { get: () => Promise<string> } };
  };
  syncer.sync.connection = connection;
  syncer.sync.devices.get = async () => "test-device";
  const user = db.user as unknown as Record<string, unknown>;
  user["getEncryptionKey"] = async () => ({ key: "test-key", salt: "test-salt" });
  user["getUser"] = async () => ({ id: "test-user", isEmailConfirmed: true, salt: "test-salt" });
  (db.monographs as unknown as Record<string, unknown>)["refresh"] = async () => undefined;
  (db.trash as unknown as Record<string, unknown>)["buildCache"] = async () => undefined;
}

function syncObject(db: CoreDb): {
  send: (deviceId: string, force?: boolean) => Promise<boolean>;
  fetch: (deviceId: string, options: unknown) => Promise<void>;
} {
  const syncer = db.syncer as unknown as {
    sync: {
      send: (deviceId: string, force?: boolean) => Promise<boolean>;
      fetch: (deviceId: string, options: unknown) => Promise<void>;
    };
  };
  return syncer.sync;
}

async function createLocalNote(
  db: CoreDb,
  note: { title: string; content: string },
): Promise<string> {
  const composition = createLiveLocalWriteComposition(db as never);
  const result = await composition.createNote(note);
  return result.id;
}

async function contentRow(
  db: CoreDb,
  noteId: string,
): Promise<Record<string, unknown> | undefined> {
  const rows = await db
    .sql()
    .selectFrom("content")
    .selectAll()
    .where("noteId", "==", noteId)
    .execute();
  return rows[0] as unknown as Record<string, unknown> | undefined;
}

async function noteRow(db: CoreDb, noteId: string): Promise<Record<string, unknown> | undefined> {
  const row = await db
    .sql()
    .selectFrom("notes")
    .selectAll()
    .where("id", "==", noteId)
    .executeTakeFirst();
  return row as unknown as Record<string, unknown> | undefined;
}

function synced(row: Record<string, unknown> | undefined): boolean {
  return row?.["synced"] === 1 || row?.["synced"] === true;
}

describe("issue #382 — unaccepted PushItems", () => {
  it("guard: pinned core keeps the patch in both dist builds and in patches/", () => {
    const declared = (
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
        dependencies: Record<string, string>;
      }
    ).dependencies["@notesnook/core"];
    const installed = (
      JSON.parse(readFileSync(join(root, "node_modules/@notesnook/core/package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    expect(declared).toBe("8.1.3");
    expect(installed).toBe(declared);

    for (const file of ["dist/index.js", "dist/index.mjs"]) {
      const source = readFileSync(join(root, "node_modules/@notesnook/core", file), "utf8");
      expect(source, file).toMatch(
        /throw new Error\(\s*"Sync send failed: server did not accept the batch\."\s*\);/,
      );
      expect(source, file).not.toContain("Server returned falsy response.");
    }

    const patch = readFileSync(join(root, "patches/@notesnook+core+8.1.3.patch"), "utf8");
    expect(patch).toContain(PATCH_ERROR);
    expect(patch).toContain("dist/index.js");
    expect(patch).toContain("dist/index.mjs");
  });

  it("fails the send on a falsy PushItems result and leaves the rows unsynced", async () => {
    const db = await bootCore();
    const noteId = await createLocalNote(db, {
      title: "falsy push test",
      content: "A plain paragraph for the unaccepted push test.",
    });
    const fake = makeFakeConnection(() => 0);
    attachSync(db, fake.connection);

    await expect(syncObject(db).send("test-device", false)).rejects.toThrow(PATCH_ERROR);

    expect(fake.pushes.map((push) => push.type)).toEqual(["content"]);
    expect(synced(await contentRow(db, noteId))).toBe(false);
    expect(synced(await noteRow(db, noteId))).toBe(false);
    await expect(db.hasUnsyncedChanges()).resolves.toBe(true);
  });

  it("fails the sync through the coordinator, keeps the marker, and a later accepted retry clears both", async () => {
    const db = await bootCore();
    let accept = false;
    const fake = makeFakeConnection(() => (accept ? 1 : 0));
    attachSync(db, fake.connection);

    const executor = createLiveRemoteSyncExecutor(db, () => undefined, {
      hasUnsyncedChanges: () => db.hasUnsyncedChanges(),
    });
    const coordinator = new SyncCoordinator({
      executor,
      maxAttempts: 2,
      baseDelayMs: 0,
      minIntervalMs: 0,
      jitter: () => 0.5,
      sleep: async () => undefined,
    });
    const composition = createLiveLocalWriteComposition(db as never, {
      coordinator,
      origin: "mcp",
    });
    const created = await composition.createNote({
      title: "coordinator falsy push test",
      content: "A plain paragraph for the coordinator test.",
    });
    expect(coordinator.snapshot().pending.map((marker) => marker.noteId)).toContain(created.id);

    const failed = await coordinator.requestSync();
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "sync_failed",
      localCommitted: true,
      remoteSynced: false,
      pendingSync: true,
      attempts: 2,
    });
    expect(coordinator.snapshot().pending).toHaveLength(1);
    expect(fake.pushes.map((push) => push.type)).toEqual(["content", "content"]);
    expect(synced(await contentRow(db, created.id))).toBe(false);
    expect(synced(await noteRow(db, created.id))).toBe(false);
    await expect(db.hasUnsyncedChanges()).resolves.toBe(true);

    accept = true;
    fake.pushes.length = 0;
    const retried = await coordinator.requestSync();
    expect(retried).toMatchObject({
      status: "synced",
      localCommitted: true,
      remoteSynced: true,
      pendingSync: false,
      attempts: 1,
    });
    expect(coordinator.snapshot().pending).toEqual([]);
    expect(fake.pushes.map((push) => push.type)).toEqual(["content", "note"]);
    expect(synced(await contentRow(db, created.id))).toBe(true);
    expect(synced(await noteRow(db, created.id))).toBe(true);
    await expect(db.hasUnsyncedChanges()).resolves.toBe(false);
  });

  it("keeps a normal push (PushItems returning 1) unchanged", async () => {
    const db = await bootCore();
    const noteId = await createLocalNote(db, {
      title: "normal push test",
      content: "A plain paragraph for the normal push test.",
    });
    const fake = makeFakeConnection(() => 1);
    attachSync(db, fake.connection);

    await expect(syncObject(db).send("test-device", false)).resolves.toBe(true);

    expect(fake.pushes.map((push) => push.type)).toEqual(["content", "note"]);
    expect(fake.sent).toContain("PushCompleted");
    expect(synced(await contentRow(db, noteId))).toBe(true);
    expect(synced(await noteRow(db, noteId))).toBe(true);
    await expect(db.hasUnsyncedChanges()).resolves.toBe(false);
  });

  it("keeps a thrown rejection unchanged (rows stay unsynced)", async () => {
    const db = await bootCore();
    const noteId = await createLocalNote(db, {
      title: "thrown rejection test",
      content: "A plain paragraph for the thrown rejection test.",
    });
    const fake = makeFakeConnection(() => {
      throw new Error("HubException: rejected by test");
    });
    attachSync(db, fake.connection);

    await expect(syncObject(db).send("test-device", false)).rejects.toThrow(
      "HubException: rejected by test",
    );
    expect(fake.pushes.map((push) => push.type)).toEqual(["content"]);
    expect(synced(await contentRow(db, noteId))).toBe(false);
    expect(synced(await noteRow(db, noteId))).toBe(false);
    await expect(db.hasUnsyncedChanges()).resolves.toBe(true);
  });

  it("syncs earlier accepted batches and only retries the unaccepted later batch", async () => {
    const db = await bootCore();
    const noteId = await createLocalNote(db, {
      title: "two batch test",
      content: "A plain paragraph for the two batch test.",
    });
    let firstCall = true;
    const fake = makeFakeConnection(() => {
      if (firstCall) {
        firstCall = false;
        return 1;
      }
      return 0;
    });
    attachSync(db, fake.connection);

    await expect(syncObject(db).send("test-device", false)).rejects.toThrow(PATCH_ERROR);
    expect(fake.pushes.map((push) => push.type)).toEqual(["content", "note"]);
    expect(synced(await contentRow(db, noteId))).toBe(true);
    expect(synced(await noteRow(db, noteId))).toBe(false);
    await expect(db.hasUnsyncedChanges()).resolves.toBe(true);

    const retryFake = makeFakeConnection(() => 1);
    attachSync(db, retryFake.connection);
    await expect(syncObject(db).send("test-device", false)).resolves.toBe(true);
    expect(retryFake.pushes.map((push) => push.type)).toEqual(["note"]);
    expect(synced(await contentRow(db, noteId))).toBe(true);
    expect(synced(await noteRow(db, noteId))).toBe(true);
    await expect(db.hasUnsyncedChanges()).resolves.toBe(false);
  });

  it("leaves a fetch-only sync unaffected", async () => {
    const db = await bootCore();
    const noteId = await createLocalNote(db, {
      title: "fetch only test",
      content: "A plain paragraph for the fetch only test.",
    });
    const fake = makeFakeConnection(() => 0);
    attachSync(db, fake.connection);

    await expect(
      syncObject(db).fetch("test-device", { type: "fetch", offlineMode: false }),
    ).resolves.toBeUndefined();
    expect(fake.invokes).toEqual(["RequestFetch"]);
    expect(fake.pushes).toEqual([]);
    expect(synced(await contentRow(db, noteId))).toBe(false);
    expect(synced(await noteRow(db, noteId))).toBe(false);
    await expect(db.hasUnsyncedChanges()).resolves.toBe(true);
  });
});
