/**
 * The production wiring behind a metadata-only `notes.get`.
 *
 * The daemon's MCP-socket runtime is assembled in `nookd.ts` from the service
 * runtime, and the handler asks it for `readNoteLockState` through an OWN
 * property descriptor. A capability that exists on the service runtime but is
 * never forwarded makes every `metadataOnly: true` answer `service_unavailable`
 * in production while every unit test, which injects the method by hand,
 * passes. So these tests boot the real daemon: `startNookd` with the real
 * `createProductionServiceRuntime` over the vendored `@notesnook/core` on a
 * temp SQLite database, and the real Unix socket server. Nothing in the read
 * path is hand-injected.
 *
 * Fixtures are invented; no live daemon, account, or `var/` state.
 */

import { Buffer } from "node:buffer";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TextEncoder } from "node:util";

import { Database as CoreDatabase } from "@notesnook/core";
import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  decodeNoteDocumentNativeBySpan,
  NoteDocumentNativeError,
} from "../src/core/note-document-native.js";
import { RESPONSE_BODY_BYTES } from "../src/core/size-limits.js";
import type { ServiceConfig } from "../src/config/service-config.js";
import { createSystemdCredentialKeyStore } from "../src/keystore/systemd-credential-keystore.js";
import { buildNookMcpServer } from "../src/mcp/nook-mcp-server.js";
import { NookdSocketClient } from "../src/mcp/socket-client.js";
import { startNookd, type NookdStartupFactories, type NookdStartupRuntime } from "../src/nookd.js";
import {
  startNookdServer,
  type NookdServerHandle,
  type StartNookdServerOptions,
} from "../src/service/nookd-server.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";
import { createProductionServiceRuntime } from "../src/service/service-runtime.js";
import type { ProjectionWorkerHost } from "../src/service/projection-worker.js";

const requireCjs = createRequire(import.meta.url);
const betterTrigram = requireCjs("sqlite-better-trigram") as { getLoadablePath: () => string };
const fts5Html = requireCjs("sqlite3-fts5-html") as { getLoadablePath: () => string };

const DB_KEY = "metadata-only-wiring-test-key";
const CREDENTIALS_DIRECTORY = "/run/credentials/nookbridge.service";
const SETTINGS_TEXT = JSON.stringify({
  version: 1,
  defaults: { read: true, edit: true, create: true, delete: true },
  overrides: [],
});
// The config validator pins these two roots; the test seams below redirect the
// runtime and the socket to temp paths, so nothing here is ever touched.
const CONFIG: ServiceConfig = Object.freeze({
  stateDir: "/var/lib/nookbridge",
  socketPath: "/run/nookbridge/nookbridge.sock",
  socketGroup: "nookbridge-clients",
  backend: "systemd-credential",
  credentialName: "nookbridge-db-key",
  settingsBackend: "nix",
  readPolicy: Object.freeze(["notes.search", "notes.get"] as const),
});

/**
 * Every runtime slot the RPC handler may read, with what the production daemon
 * owes each one. `required` is a slot a reachable MCP method needs; `override`
 * has a registry default and is only a test knob; `fallback` is read only when
 * a newer capability is absent; `host` is supplied per request by the server.
 */
const HANDLER_RUNTIME_SWEEP = [
  { key: "search", need: "required" },
  { key: "status", need: "required" },
  { key: "listNotebooks", need: "required" },
  { key: "noteMetadata", need: "required" },
  { key: "readNoteLockState", need: "required" },
  { key: "createNote", need: "required" },
  { key: "appendNote", need: "required" },
  { key: "updateNote", need: "required" },
  { key: "deleteNote", need: "required" },
  { key: "resolveNotePath", need: "required" },
  { key: "listNotebooksForSettings", need: "required" },
  { key: "lockedNoteProof", need: "required" },
  { key: "pathDiagnostic", need: "required" },
  { key: "requestSync", need: "required" },
  { key: "readOnly", need: "required" },
  { key: "projectionWorker", need: "required" },
  { key: "largeRowSlot", need: "required" },
  { key: "mainThreadRowChars", need: "override" },
  { key: "largeRowWaitMs", need: "override" },
  { key: "workerRoutingChars", need: "override" },
  { key: "requestDeadline", need: "host" },
  { key: "resolveNotebookPath", need: "fallback" },
  { key: "notebookIndex", need: "fallback" },
] as const;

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

type CoreDb = InstanceType<typeof CoreDatabase>;

type SeededNotes = Readonly<{
  unlocked: string;
  locked: string;
  big: string;
  bigContent: string;
}>;

/**
 * Create the three notes the daemon will serve in one real core database under
 * `stateDir`, then close it: the daemon opens the same SQLCipher files itself.
 */
async function seedCore(stateDir: string): Promise<SeededNotes> {
  const sqlite: InstanceType<typeof Database>[] = [];
  const db: CoreDb = new CoreDatabase();
  db.setup({
    sqliteOptions: {
      dialect: (name: string) => {
        if (name !== "notesnook" && name !== "notesnook-logs") {
          throw new Error("unsupported test database");
        }
        const database = new Database(join(stateDir, `${name}.db`));
        database.pragma("cipher='sqlcipher'");
        database.pragma(`key="${DB_KEY}"`);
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

  const addNote = async (title: string, document: unknown): Promise<string> =>
    (await db.notes.add({
      title,
      content: {
        id: "",
        noteId: "",
        type: "tiptap",
        data: JSON.stringify(document),
      },
    } as never)) as unknown as string;

  const paragraph = (text: string) => ({
    type: "paragraph",
    content: [{ type: "text", text }],
  });
  const bigDocument = {
    type: "doc",
    content: Array.from({ length: 120 }, (_, index) =>
      paragraph(`Section ${index}. ${"lorem ipsum dolor sit amet ".repeat(48)}`),
    ),
  };
  const unlocked = await addNote("Unlocked", {
    type: "doc",
    content: [paragraph("The plain note.")],
  });
  const locked = await addNote("Locked", {
    type: "doc",
    content: [paragraph("The locked note.")],
  });
  const big = await addNote("Big", bigDocument);

  const lockedRecord = (await db.notes.note(locked)) as unknown as { contentId?: string };
  if (typeof lockedRecord.contentId !== "string") throw new Error("core minted no content id");
  // Core's own collection update: the plugin-shaped write path, not raw SQL.
  await db.content.collection.update([lockedRecord.contentId], { locked: true } as never, {
    modify: false,
  });

  await (db as unknown as { close?: () => Promise<void> }).close?.();
  for (const database of sqlite) {
    try {
      database.close();
    } catch {
      // best effort
    }
  }
  return { unlocked, locked, big, bigContent: JSON.stringify(bigDocument) };
}

type Envelope = Readonly<{
  id: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code?: string; message?: string };
}>;

async function frameRequest(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
): Promise<Envelope> {
  const socket = net.createConnection(socketPath);
  await once(socket, "connect");
  try {
    const payload = Buffer.from(JSON.stringify({ id: "q-1", method, params }), "utf8");
    const frame = Buffer.alloc(4 + payload.length);
    frame.writeUInt32BE(payload.length, 0);
    payload.copy(frame, 4);
    socket.write(frame);
    let bytes = Buffer.alloc(0);
    for (;;) {
      const [chunk] = (await once(socket, "data")) as [Buffer];
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 4) continue;
      const size = bytes.readUInt32BE(0);
      if (bytes.length < size + 4) continue;
      return JSON.parse(Buffer.from(bytes.subarray(4, size + 4)).toString("utf8")) as Envelope;
    }
  } finally {
    socket.destroy();
  }
}

/**
 * The daemon's projection worker, in process: the real whole-job projection and
 * the real by-span chunked decode (the same stand-in
 * `projection-worker-route.test.ts` uses), with the pieces encoded to the bytes
 * the worker transfers. No thread, because the daemon's worker entry is a
 * separate module and this test is about the runtime wiring, not the worker.
 */
function inProcessWorkerHost(): ProjectionWorkerHost {
  const encoder = new TextEncoder();
  const host: ProjectionWorkerHost = {
    project: async (input) => projectStoredContent(input),
    projectChunked: async (input, options) => {
      try {
        const run = decodeNoteDocumentNativeBySpan(input.envelope, input.binding, {
          spanTokens: options?.spanTokens ?? 0,
        });
        return {
          ok: true as const,
          record: run.record,
          pieces: run.pieces.map((markdown) => ({
            markdown: markdown === undefined ? undefined : encoder.encode(markdown),
          })),
        };
      } catch (error) {
        if (error instanceof NoteDocumentNativeError)
          return { ok: false as const, reason: error.reason };
        throw error;
      }
    },
    shutdown: async () => undefined,
  };
  return Object.freeze(host);
}

interface Daemon {
  readonly handle: { shutdown(): Promise<void> };
  readonly options: StartNookdServerOptions;
  readonly socketPath: string;
  readonly notes: SeededNotes;
}

const tempRoots: string[] = [];
const handles: { shutdown(): Promise<void> }[] = [];

async function startProductionDaemon(): Promise<Daemon> {
  vi.stubEnv("CREDENTIALS_DIRECTORY", CREDENTIALS_DIRECTORY);
  const root = mkdtempSync(join(tmpdir(), "nb-metadata-wiring-"));
  tempRoots.push(root);
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const credentialsDirectory = join(root, "credentials");
  mkdirSync(credentialsDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(join(credentialsDirectory, "nookbridge-db-key"), DB_KEY, { mode: 0o600 });
  const settingsPath = join(root, "settings.json");
  writeFileSync(settingsPath, SETTINGS_TEXT, { mode: 0o600 });
  const socketPath = join(root, "nookd.sock");

  const notes = await seedCore(stateDir);
  const keys = createSystemdCredentialKeyStore({
    credentialsDirectory,
    credentialName: "nookbridge-db-key",
  });

  let runtime: NookdStartupRuntime | undefined;
  let options: StartNookdServerOptions | undefined;
  const factories: NookdStartupFactories = {
    loadConfig: () => ({ ok: true, config: CONFIG }),
    createKeyStore: () => keys,
    createRuntime: async (input) => {
      // The config is pinned to the production roots; the seam points the real
      // production runtime at a temp state directory instead.
      runtime = (await createProductionServiceRuntime({
        stateDir,
        keys: input.keys,
      })) as unknown as NookdStartupRuntime;
      return runtime;
    },
    readSettingsFile: () => SETTINGS_TEXT,
    createProjectionWorkerHost: () => inProcessWorkerHost(),
    startServer: async (input) => {
      options = input;
      // The operator socket would bind under /run/nookbridge, which this test
      // must not touch; the MCP socket is what is under test.
      const { operator: _operator, socketGroup: _socketGroup, ...serverOptions } = input;
      const server: NookdServerHandle = await startNookdServer({
        ...serverOptions,
        socketPath,
      });
      // startNookd validates the reported path against the configured one.
      return { socketPath: input.socketPath, shutdown: server.shutdown, close: server.close };
    },
  };

  const handle = await startNookd({
    configPath: "/etc/nookbridge/service.json",
    settingsPath,
    factories,
  });
  handles.push(handle);
  if (runtime === undefined || options === undefined) {
    await handle.shutdown();
    throw new Error("the daemon did not compose a runtime and a server");
  }
  return { handle, options, socketPath, notes };
}

let daemon: Daemon;

beforeAll(async () => {
  daemon = await startProductionDaemon();
}, 120_000);

afterAll(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.shutdown()));
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("production runtime wiring", () => {
  it("hands the MCP server every runtime slot a reachable handler method needs", () => {
    const runtime = daemon.options.runtime as unknown as Record<string, unknown>;
    for (const { key, need } of HANDLER_RUNTIME_SWEEP) {
      if (need !== "required") continue;
      const value = runtime[key];
      if (key === "readOnly") {
        expect(value, key).toBeDefined();
        expect(typeof (value as { readNoteSnapshot?: unknown }).readNoteSnapshot, key).toBe(
          "function",
        );
        continue;
      }
      if (key === "projectionWorker" || key === "largeRowSlot") {
        expect(value, key).toBeDefined();
        continue;
      }
      expect(typeof value, key).toBe("function");
    }
  });
});

describe("metadata-only notes.get through the production daemon", () => {
  it("answers an unlocked note with metadata and no content fields", async () => {
    const reply = await frameRequest(daemon.socketPath, "notes.get", {
      id: daemon.notes.unlocked,
      metadataOnly: true,
    });
    expect(reply.ok).toBe(true);
    const result = reply.result!;
    expect(result.kind).toBe("note");
    expect(result.contentStatus).toBe("metadata");
    expect(result.markdown).toBeUndefined();
    expect(result.markdownBytes).toBeUndefined();
    expect(result.contentReason).toBeUndefined();
    expect((result.note as Record<string, unknown>).id).toBe(daemon.notes.unlocked);
  });

  it("answers a locked note as locked, never with content", async () => {
    const reply = await frameRequest(daemon.socketPath, "notes.get", {
      id: daemon.notes.locked,
      metadataOnly: true,
    });
    expect(reply.ok).toBe(true);
    expect(reply.result!.contentStatus).toBe("locked");
    expect(reply.result!.markdown).toBeUndefined();
  });

  it("refuses a missing id exactly as a plain notes.get does", async () => {
    const metadataOnly = await frameRequest(daemon.socketPath, "notes.get", {
      id: "000000000000000000000000",
      metadataOnly: true,
    });
    const plain = await frameRequest(daemon.socketPath, "notes.get", {
      id: "000000000000000000000000",
    });
    expect(metadataOnly).toEqual(plain);
  });

  it("leaves a plain notes.get unchanged: a decided body with its Markdown", async () => {
    const reply = await frameRequest(daemon.socketPath, "notes.get", {
      id: daemon.notes.unlocked,
    });
    expect(reply.ok).toBe(true);
    expect(reply.result!.contentStatus).toBe("ok");
    expect(typeof reply.result!.markdown).toBe("string");
    expect(reply.result!.markdownBytes).toBe(
      Buffer.byteLength(reply.result!.markdown as string, "utf8"),
    );
  });
});

describe("paged MCP read through the production daemon", () => {
  it("pages a >64 KiB note and revalidates each page", async () => {
    const server = buildNookMcpServer({
      client: new NookdSocketClient({ socketPath: daemon.socketPath }),
    });
    const call = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const result = await server.callTool("notesnook_get_note", args);
      const block = result.content[0];
      if (block === undefined || block.type !== "text") throw new Error("expected one text block");
      return JSON.parse(block.text) as Record<string, unknown>;
    };

    // Control: the note really is over the whole-read bound the proxy applies.
    // A single frame cannot carry it (RPC_FRAME_BYTES), and the projection says
    // the Markdown itself is over 64 KiB, which is what makes the read page.
    const plain = await frameRequest(daemon.socketPath, "notes.get", { id: daemon.notes.big });
    expect(plain.ok).toBe(true);
    expect(plain.result!.contentStatus).toBe("oversize");
    const projected = projectStoredContent({
      envelope: { type: "tiptap", data: daemon.notes.bigContent },
      binding: { noteId: daemon.notes.big, revision: "rev_unused" },
      bodyMarkdownBytes: RESPONSE_BODY_BYTES,
    });
    expect(projected.markdown).toBeDefined();
    expect(Buffer.byteLength(projected.markdown!, "utf8")).toBeGreaterThan(65_536);

    let payload = await call({ id: daemon.notes.big });
    for (let attempt = 0; attempt < 400 && payload.page === undefined; attempt += 1) {
      if (payload.code !== undefined)
        throw new Error(`the read was refused: ${JSON.stringify(payload)}`);
      await delay(25);
      payload = await call({ id: daemon.notes.big });
    }
    const page = payload.page as { index: number; pageCount: number; markdown: string } | undefined;
    expect(page, JSON.stringify(payload)).toBeDefined();
    expect(page!.index).toBe(0);
    expect(page!.pageCount).toBeGreaterThan(1);

    // Page 1 is served only after the per-page metadata-only revalidation.
    const second = await call({
      id: daemon.notes.big,
      page: 1,
      integrityToken: payload.integrityToken,
    });
    expect(second.code).toBeUndefined();
    expect((second.page as { index: number }).index).toBe(1);
    expect((second.page as { markdown: string }).markdown.length).toBeGreaterThan(0);
  }, 120_000);
});
