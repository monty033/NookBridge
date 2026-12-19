/**
 * S1m review r1 addition: the metadata-only probe against REAL core.
 *
 * The pure lock read must address the content row by the note record's
 * `contentId`, never by the note id: core's content collection is keyed by
 * content id, so a note-id lookup silently reads "absent", makes the lock
 * undecidable, and never flags a locked note. These tests boot the vendored
 * `@notesnook/core` over in-memory SQLite (core's own plugins, the production
 * dialect extensions) and use notes whose note and content ids are distinct.
 *
 * Fixtures are invented; no live daemon, socket, account or `var/` state.
 */

import { createRequire } from "node:module";

import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database as CoreDatabase } from "@notesnook/core";

import {
  createNotesnookReadOnlyAdapter,
  isNotesnookReadOnlyAdapterError,
} from "../src/core/notesnook-readonly-adapter.js";
import {
  flattenLiveDatabaseToReadOnly,
  isNotesnookReadOnlyProjectionError,
} from "../src/core/notesnook-readonly-projection.js";
import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import { parseRpcFrame } from "../src/service/rpc-protocol.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import { Buffer } from "node:buffer";

const requireCjs = createRequire(import.meta.url);
const betterTrigram = requireCjs("sqlite-better-trigram") as { getLoadablePath: () => string };
const fts5Html = requireCjs("sqlite3-fts5-html") as { getLoadablePath: () => string };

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
    hashBase64: async () => ({ hash: "test-hash", type: "sha256" }),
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
  return db;
}

function frameOf(value: unknown): Uint8Array {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

const allowAll = createReadWriteNoDeleteServicePolicy(() => ({ allowed: true }));
const denyAll = createReadWriteNoDeleteServicePolicy(() => ({ allowed: false }));

describe("metadata-only probe on real core with distinct note/content ids", () => {
  let db: CoreDb;

  beforeAll(async () => {
    db = await bootCore();
  });

  afterAll(async () => {
    try {
      await (db as unknown as { close?: () => Promise<void> }).close?.();
    } catch {
      // best-effort teardown; in-memory databases die with the process
    }
  });

  async function makeNote(title: string): Promise<{ noteId: string; contentId: string }> {
    const noteId = (await db.notes.add({
      title,
      content: {
        id: "",
        noteId: "",
        type: "tiptap",
        data: JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }),
      },
    } as never)) as unknown as string;
    const note = (await db.notes.note(noteId)) as unknown as { contentId?: string };
    const contentId = note.contentId;
    if (typeof contentId !== "string" || contentId.length === 0) {
      throw new Error("core did not mint a content id");
    }
    expect(contentId).not.toBe(noteId);
    return { noteId, contentId };
  }

  function adapter() {
    return createNotesnookReadOnlyAdapter({ source: flattenLiveDatabaseToReadOnly(db as never) });
  }

  async function setContentLocked(contentId: string, locked: boolean): Promise<void> {
    // Core's own collection update: the plugin-shaped write path, not raw SQL.
    await db.content.collection.update([contentId], { locked } as never, { modify: false });
  }

  it("reads the unlocked content row by content id", async () => {
    const { noteId } = await makeNote("Unlocked");
    const read = adapter();
    await expect(read.readNoteLockState(noteId)).resolves.toBe("unlocked");
    const metadata = await read.noteMetadata(noteId);
    expect(metadata?.locked).toBeUndefined();
    expect(metadata?.revision).toMatch(/^rev_[0-9a-f]{32}$/);
  });

  it("flags a locked content row", async () => {
    const { noteId, contentId } = await makeNote("Locked");
    await setContentLocked(contentId, true);
    await expect(adapter().readNoteLockState(noteId)).resolves.toBe("locked");
    expect((await adapter().noteMetadata(noteId))?.locked).toBe(true);
  });

  it("flags a vault-linked note", async () => {
    const { noteId } = await makeNote("Vault linked");
    // A Vault lock is a `vault -> note` link, so the vault is the source.
    await db.relations.add(
      { type: "vault", id: "vault-1" } as never,
      {
        type: "note",
        id: noteId,
      } as never,
    );
    await expect(adapter().readNoteLockState(noteId)).resolves.toBe("locked");
  });

  it("is undecidable for a note whose content row is absent", async () => {
    const { noteId, contentId } = await makeNote("Absent content");
    await db.sql().deleteFrom("content").where("id", "==", contentId).execute();
    const error = await adapter()
      .readNoteLockState(noteId)
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    expect(
      isNotesnookReadOnlyProjectionError(error) || isNotesnookReadOnlyAdapterError(error),
    ).toBe(true);
  });

  it("reports a changed revision when dateEdited moves", async () => {
    const { noteId } = await makeNote("Revision");
    const before = await adapter().noteMetadata(noteId);
    await db
      .sql()
      .updateTable("notes")
      .where("id", "==", noteId)
      .set({ dateEdited: 1_700_000_123_456 })
      .execute();
    const after = await adapter().noteMetadata(noteId);
    expect(before?.revision).toMatch(/^rev_/);
    expect(after?.revision).toMatch(/^rev_/);
    expect(after?.revision).not.toBe(before?.revision);
  });

  function runtimeOf(read: ReturnType<typeof adapter>): RpcHandlerRuntimeLike {
    return {
      search: async () => [],
      noteMetadata: (id: string) => read.noteMetadata(id),
      readNoteLockState: (id: string) => read.readNoteLockState(id),
    } as RpcHandlerRuntimeLike;
  }

  function requestOf(noteId: string) {
    return parseRpcFrame(
      frameOf({ id: "m-1", method: "notes.get", params: { id: noteId, metadataOnly: true } }),
    );
  }

  it("answers metadata for an allowed note and denies a denied one", async () => {
    const { noteId } = await makeNote("Policy");
    const read = adapter();
    const allowed = await handleRpcRequest(requestOf(noteId), runtimeOf(read), allowAll);
    expect(allowed).toMatchObject({
      ok: true,
      result: { kind: "note", contentStatus: "metadata" },
    });
    const denied = await handleRpcRequest(requestOf(noteId), runtimeOf(read), denyAll);
    expect(denied).toMatchObject({ ok: false, error: { code: "permission_denied" } });
  });

  it("answers a locked note as locked through the handler", async () => {
    const { noteId, contentId } = await makeNote("Handler locked");
    await setContentLocked(contentId, true);
    const response = await handleRpcRequest(requestOf(noteId), runtimeOf(adapter()), allowAll);
    expect(response).toMatchObject({
      ok: true,
      result: { kind: "note", contentStatus: "locked" },
    });
  });
});
