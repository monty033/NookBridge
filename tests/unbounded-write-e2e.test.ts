/**
 * Owner ruling (unbounded writes) end to end: nook-mcp → nookd → real core.
 *
 * NookBridge imposes no note-size limit stricter than Notesnook's own. This
 * test drives a note well above every retired write cap (27,000 MCP content,
 * 32,768 fragment, 262,144 admission and stored-content, 1 MiB codec guard and
 * a 256-byte title) through the real MCP tool surface, the real framed socket
 * client, the real daemon and the real vendored `@notesnook/core`, and checks
 * that create, append and update all succeed and that the note is in core.
 *
 * Core runs over in-memory SQLite with its own plugins (the production dialect
 * extensions). Fixtures are invented; no live daemon, socket, account or
 * `var/` state.
 */

import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Database as CoreDatabase } from "@notesnook/core";

import { createLiveLocalWriteComposition } from "../src/core/notesnook-live-write-capability.js";
import { createRevisionToken } from "../src/core/notesnook-write-contract.js";
import { buildNookMcpServer } from "../src/mcp/nook-mcp-server.js";
import { NookdSocketClient } from "../src/mcp/socket-client.js";
import {
  startNookdServer,
  type NookdServerHandle,
  type NookdServerRuntime,
} from "../src/service/nookd-server.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";

const requireCjs = createRequire(import.meta.url);
const betterTrigram = requireCjs("sqlite-better-trigram") as { getLoadablePath: () => string };
const fts5Html = requireCjs("sqlite3-fts5-html") as { getLoadablePath: () => string };

type CoreDb = InstanceType<typeof CoreDatabase>;
type ToolResult = Awaited<ReturnType<ReturnType<typeof buildNookMcpServer>["callTool"]>>;

/**
 * Every retired write cap is far below this. 2 MiB is also small enough to
 * keep the real-core exchange quick.
 */
const LARGE_BYTES = 2 * 1024 * 1024;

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

/** Markdown of plain paragraphs, `bytes` bytes in total. */
function paragraphsOf(bytes: number): string {
  const paragraph = "A plain paragraph of ordinary words that carries no markup.\n\n";
  return paragraph.repeat(Math.ceil(bytes / paragraph.length)).slice(0, bytes);
}

/** Markdown of many small blocks, `bytes` bytes in total. */
function tinyBlocksOf(bytes: number): string {
  const block = "A tiny block, still one block among very many of them.\n\n";
  return block.repeat(Math.ceil(bytes / block.length)).slice(0, bytes);
}

/** The text payload of an MCP tool answer. */
function payload(result: ToolResult): Record<string, unknown> {
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("missing text result");
  return JSON.parse(block.text) as Record<string, unknown>;
}

describe("unbounded writes end to end (nook-mcp → nookd → real core)", () => {
  let core: CoreDb;
  let handle: NookdServerHandle | undefined;
  let socketDir: string | undefined;
  let mcp: ReturnType<typeof buildNookMcpServer>;

  beforeAll(async () => {
    core = await bootCore();
  });

  afterEach(async () => {
    if (handle !== undefined) {
      await handle.close();
      handle = undefined;
    }
    if (socketDir !== undefined) {
      await rm(socketDir, { recursive: true, force: true });
      socketDir = undefined;
    }
  });

  afterAll(async () => {
    try {
      await (core as unknown as { close?: () => Promise<void> }).close?.();
    } catch {
      // best-effort teardown; in-memory databases die with the process
    }
  });

  async function startDaemon(): Promise<void> {
    const composition = createLiveLocalWriteComposition(core as never);
    const runtime = {
      cleanup: async () => undefined,
      search: async () => [],
      noteMetadata: async (id: string) => {
        const note = (await core.notes.note(id)) as unknown as { title?: string } | undefined;
        if (note === undefined) return undefined;
        return {
          id,
          title: typeof note.title === "string" && note.title.length > 0 ? note.title : "untitled",
          notebookAbsenceConfirmed: true,
        };
      },
      createNote: (command: Parameters<typeof composition.createNote>[0]) =>
        composition.createNote(command),
      appendNote: (command: Parameters<typeof composition.appendNote>[0]) =>
        composition.appendNote(command),
      updateNote: (command: Parameters<typeof composition.updateNote>[0]) =>
        composition.updateNote(command),
    } as unknown as NookdServerRuntime;
    socketDir = await mkdtemp(join(tmpdir(), "nb-unbounded-writes-"));
    handle = await startNookdServer({
      socketPath: join(socketDir, "nookd.sock"),
      runtime,
      policy: createReadWriteNoDeleteServicePolicy(() => ({ allowed: true })),
    });
    mcp = buildNookMcpServer({
      client: new NookdSocketClient({ socketPath: join(socketDir, "nookd.sock") }),
    });
  }

  async function revisionOf(noteId: string): Promise<string> {
    const note = (await core.notes.note(noteId)) as unknown as { dateEdited: number };
    return createRevisionToken({ id: noteId, dateEdited: note.dateEdited });
  }

  it.each([
    ["plain paragraphs", paragraphsOf],
    ["many tiny blocks", tinyBlocksOf],
  ] as const)(
    "creates, appends to and updates a %s note above every old cap",
    async (_label, build) => {
      await startDaemon();
      // A title over the retired 256-byte title rule, too.
      const title = `Large note ${"t".repeat(300)}`;
      const content = build(LARGE_BYTES);
      expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(1_048_576);

      const created = payload(await mcp.callTool("notesnook_create_note", { title, content }));
      expect(created.code).toBeUndefined();
      const noteId = created.id;
      expect(typeof noteId).toBe("string");
      if (typeof noteId !== "string") throw new Error("create returned no id");
      expect((await core.notes.note(noteId)) as unknown).toBeDefined();

      const appended = payload(
        await mcp.callTool("notesnook_append_note", {
          id: noteId,
          markdownFragment: build(LARGE_BYTES),
          expectedRevision: await revisionOf(noteId),
        }),
      );
      expect(appended.code).toBeUndefined();

      // A separate note for the update: an update decodes the stored row it is
      // replacing, and the point here is the size, not the append/update
      // interaction on one row.
      const second = payload(
        await mcp.callTool("notesnook_create_note", { title, content: build(LARGE_BYTES) }),
      );
      const secondId = second.id;
      if (typeof secondId !== "string") throw new Error("second create returned no id");
      const updated = payload(
        await mcp.callTool("notesnook_update_note", {
          id: secondId,
          expectedRevision: await revisionOf(secondId),
          patch: { content: build(LARGE_BYTES) },
        }),
      );
      expect(updated.code).toBeUndefined();
    },
    120_000,
  );
});
