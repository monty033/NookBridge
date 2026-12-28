/**
 * Owner ruling (unbounded notes) round trip: nook-mcp → nookd → real core,
 * write then read.
 *
 * A report of a hang on exactly this path (write a note through nook-mcp, read
 * it back through nook-mcp paging) is what this file exists for. Every await
 * on the way is raced against its own hard deadline, so a stalled layer fails
 * with the phase that never settled instead of hanging the suite.
 *
 * The write is a real `notesnook_create_note` tool call, the read the real
 * `notesnook_get_note` paging loop (preparing → poll → every page); the daemon,
 * its framed socket, the MCP server, the projection worker and the vendored
 * `@notesnook/core` are the real ones. Core runs over in-memory SQLite with its
 * own plugins. Fixtures are invented; no live daemon, socket, account or
 * `var/` state.
 */

import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Database as CoreDatabase } from "@notesnook/core";

import { withSharedMutex } from "../src/core/notesnook-database-mutex.js";
import { createLiveLocalWriteComposition } from "../src/core/notesnook-live-write-capability.js";
import { flattenLiveDatabaseToReadOnly } from "../src/core/notesnook-readonly-projection.js";
import { buildNookMcpServer } from "../src/mcp/nook-mcp-server.js";
import { NookdSocketClient } from "../src/mcp/socket-client.js";
import { DEFAULT_SERVICE_ABUSE_BOUNDS } from "../src/service/service-abuse-bounds.js";
import { createLargeRowGate } from "../src/service/large-row-gate.js";
import {
  startNookdServer,
  type NookdServerHandle,
  type NookdServerRuntime,
} from "../src/service/nookd-server.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import type * as ProjectionWorkerModule from "../src/service/projection-worker.js";

const requireCjs = createRequire(import.meta.url);
const betterTrigram = requireCjs("sqlite-better-trigram") as { getLoadablePath: () => string };
const fts5Html = requireCjs("sqlite3-fts5-html") as { getLoadablePath: () => string };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Private build so this file never races the other worker-entry builds.
const OUT = resolve(ROOT, "node_modules/.cache/nb-roundtrip-e2e-dist");
const ENTRY = resolve(OUT, "service/projection-worker-entry.js");
const KEY = Buffer.alloc(32, 11);
const MIB = 1_048_576;

let built: typeof ProjectionWorkerModule;

beforeAll(() => {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  execFileSync(
    process.execPath,
    [
      resolve(ROOT, "node_modules/typescript/bin/tsc"),
      "-p",
      "tsconfig.build.json",
      "--outDir",
      OUT,
    ],
    { cwd: ROOT, stdio: "ignore", timeout: 300_000 },
  );
  if (!existsSync(ENTRY)) throw new Error("the build did not emit the worker entry");
}, 320_000);

beforeAll(async () => {
  built = (await import(
    pathToFileURL(resolve(OUT, "service/projection-worker.js")).href
  )) as typeof ProjectionWorkerModule;
}, 320_000);

afterAll(() => {
  rmSync(OUT, { recursive: true, force: true });
});

type CoreDb = InstanceType<typeof CoreDatabase>;
type ToolResult = Awaited<ReturnType<ReturnType<typeof buildNookMcpServer>["callTool"]>>;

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

/** Plain-paragraph Markdown of exactly `bytes` UTF-8 bytes. */
function paragraphsOf(bytes: number): string {
  const paragraph = "A plain paragraph of ordinary words that carries no markup.\n\n";
  return paragraph.repeat(Math.ceil(bytes / paragraph.length)).slice(0, bytes);
}

function payload(result: ToolResult): Record<string, unknown> {
  const block = result.content[0];
  if (block === undefined || block.type !== "text") throw new Error("missing text result");
  return JSON.parse(block.text) as Record<string, unknown>;
}

/**
 * Race one await against a hard deadline. A stall names its phase, so a hang
 * is a failure that says which layer never settled.
 */
async function within<T>(ms: number, label: string, run: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = globalThis.setTimeout(
      () => reject(new Error(`STALLED: ${label} did not settle in ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([run, deadline]);
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  }
}

const delay = (ms: number) =>
  new Promise<void>((resolveDelay) => {
    globalThis.setTimeout(resolveDelay, ms);
  });

describe("unbounded round trip end to end (nook-mcp → nookd → real core)", () => {
  let core: CoreDb;
  let handle: NookdServerHandle | undefined;
  let socketDir: string | undefined;
  let host: { shutdown(): Promise<void> } | undefined;
  let mcp: ReturnType<typeof buildNookMcpServer>;

  beforeAll(async () => {
    core = await bootCore();
  });

  afterEach(async () => {
    if (handle !== undefined) {
      await handle.close();
      handle = undefined;
    }
    if (host !== undefined) {
      await host.shutdown();
      host = undefined;
    }
    if (socketDir !== undefined) {
      rmSync(socketDir, { recursive: true, force: true });
      socketDir = undefined;
    }
  });

  afterAll(async () => {
    try {
      await (core as unknown as { close?: () => Promise<void> }).close?.();
    } catch {
      // in-memory; best-effort teardown
    }
  });

  async function startDaemon(): Promise<void> {
    // The production shape: the write composition serialises on the database
    // mutex, and the read snapshot is the guarded projection's shared-lock read.
    const composition = createLiveLocalWriteComposition(core as never, {
      database: core as never,
    });
    const projection = flattenLiveDatabaseToReadOnly(core as never);
    const workerHost = built.createProjectionWorkerHost({
      keyBytes: KEY,
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 8 },
      jobTimeoutMs: 8_000,
      audit: () => {},
    });
    host = workerHost;
    const slot = createLargeRowGate();
    const runtime = {
      cleanup: async () => undefined,
      search: async () => [],
      noteMetadata: async (id: string) => projection.noteMetadata(id),
      readNoteLockState: async (id: string) => projection.readNoteLockState!(id),
      readOnly: {
        readNoteSnapshot: async (id: string) =>
          withSharedMutex(core, "local:read", async () => {
            const metadata = await projection.noteMetadata(id);
            if (metadata === undefined) return undefined;
            const lock = await projection.readNoteLockState!(id);
            if (lock !== "unlocked") {
              return { metadata, notebookPathSnapshot: [], contentRefusal: lock };
            }
            try {
              const content = await projection.readOperatorNoteContent!(id);
              return {
                metadata,
                notebookPathSnapshot: [],
                content: { type: content.type, data: content.data },
              };
            } catch {
              return { metadata, notebookPathSnapshot: [], contentRefusal: "read_failed" };
            }
          }),
      },
      projectionWorker: {
        project: (input: never, options: never) => workerHost.project(input, options),
        projectChunked: (input: never, options: never) => workerHost.projectChunked(input, options),
      },
      largeRowSlot: {
        tryAcquire: () => slot.tryAcquire(),
        wait: (deadline: number) => slot.wait(deadline),
      },
      createNote: (command: Parameters<typeof composition.createNote>[0]) =>
        composition.createNote(command),
      appendNote: (command: Parameters<typeof composition.appendNote>[0]) =>
        composition.appendNote(command),
      updateNote: (command: Parameters<typeof composition.updateNote>[0]) =>
        composition.updateNote(command),
    } as unknown as NookdServerRuntime;
    socketDir = mkdtempSync(join(tmpdir(), "nb-roundtrip-e2e-"));
    handle = await startNookdServer({
      socketPath: join(socketDir, "nookd.sock"),
      runtime,
      policy: createReadWriteNoDeleteServicePolicy(() => ({ allowed: true })),
      installSignalHandlers: false,
      resolvePeer: async () => ({
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        groups: ["test"],
      }),
      // One read revalidates once per page; the limiter is not what this tests.
      abuseBounds: {
        ...DEFAULT_SERVICE_ABUSE_BOUNDS,
        perProcessBurstSize: 100,
        perProcessRequestsPerSecond: 100,
      },
    });
    mcp = buildNookMcpServer({
      client: new NookdSocketClient({ socketPath: join(socketDir, "nookd.sock") }),
    });
  }

  /**
   * `notesnook_get_note` as a client drives it: first call, poll every handle,
   * then every page by index. Every call is under a hard deadline.
   */
  async function readBack(id: string): Promise<string> {
    let answer = payload(
      await within(60_000, "get_note first call", mcp.callTool("notesnook_get_note", { id })),
    );
    for (
      let polls = 0;
      answer.page === undefined && typeof answer.handle === "string";
      polls += 1
    ) {
      expect(polls, "preparing never became ready").toBeLessThan(1_500);
      await delay(25);
      answer = payload(
        await within(
          60_000,
          `get_note poll ${polls}`,
          mcp.callTool("notesnook_get_note", { handle: answer.handle }),
        ),
      );
    }
    if (answer.page === undefined) return String(answer.markdown ?? "");
    const { pageCount } = answer.page as { pageCount: number };
    expect(pageCount).toBeGreaterThan(1);
    const pieces: string[] = [];
    for (let index = 0; index < pageCount; index += 1) {
      const pageAnswer = payload(
        await within(
          60_000,
          `get_note page ${index}`,
          mcp.callTool("notesnook_get_note", {
            id,
            page: index,
            integrityToken: answer.integrityToken,
          }),
        ),
      );
      // A page is one connection, and the abuse limiter allows 100 a second.
      await delay(20);
      expect(
        pageAnswer.page,
        `page ${index}: ${JSON.stringify(pageAnswer).slice(0, 200)}`,
      ).toBeDefined();
      pieces.push((pageAnswer.page as { markdown: string }).markdown);
    }
    return pieces.join("");
  }

  async function writeAndReadBack(bytes: number): Promise<void> {
    await startDaemon();
    const content = paragraphsOf(bytes);
    expect(Buffer.byteLength(content, "utf8")).toBe(bytes);
    const created = payload(
      await within(
        300_000,
        "create_note",
        mcp.callTool("notesnook_create_note", { title: "Round trip", content }),
      ),
    );
    expect(created.code).toBeUndefined();
    // 8 MiB of Markdown stores as a row over Notesnook's item ceiling: the
    // write still succeeds and carries the additive sync warning.
    expect(created.syncWarning).toBe("may_exceed_sync_limit");
    expect(String(created.syncWarningMessage)).toMatch(/may/i);
    const id = created.id;
    expect(typeof id).toBe("string");
    if (typeof id !== "string") throw new Error("create returned no id");
    // The note exists in the real core, at the size the owner ruled on.
    expect((await core.notes.note(id)) as unknown).toBeDefined();
    const read = await readBack(id);
    // Byte-exact: the paged read reassembles the note that was written.
    expect(Buffer.byteLength(read, "utf8")).toBe(bytes);
    expect(read).toBe(content);
  }

  it("writes 8 MiB through nook-mcp and pages it back byte-exactly", async () => {
    await writeAndReadBack(8 * MIB);
  }, 180_000);

  // 32 MiB takes minutes (paging 1,000+ pages at the limiter's pace); it is a
  // measurement, opted into, not a gate.
  it.skipIf(process.env.NOOKBRIDGE_ROUNDTRIP_32MIB !== "1")(
    "writes 32 MiB through nook-mcp and pages it back byte-exactly",
    async () => {
      await writeAndReadBack(32 * MIB);
    },
    900_000,
  );
});
