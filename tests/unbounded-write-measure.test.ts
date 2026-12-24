/**
 * Size measurements for the owner's write ruling (unbounded writes).
 *
 * Skipped by default so the ordinary gate stays fast; run explicitly:
 *
 *   NOOKBRIDGE_MEASURE_WRITES=1 npx vitest run tests/unbounded-write-measure.test.ts
 *
 * For each size (1, 8, 32, 128 MiB), shape (plain paragraphs, many small
 * blocks) and operation (create, append, update) it records the wall time,
 * the maximum event-loop delay (main-thread blocking), the peak RSS and the
 * result code, through the real MCP tool surface, the real framed socket
 * client, the real daemon and the real vendored `@notesnook/core`.
 *
 * Fixtures are invented; core runs over in-memory SQLite. No live daemon,
 * account or `var/` state.
 */

import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { clearInterval, setInterval, setTimeout } from "node:timers";

import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, describe, expect, it } from "vitest";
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

const MEASURE = process.env.NOOKBRIDGE_MEASURE_WRITES === "1";
const MiB = 1024 * 1024;
const SIZES_MIB = [1, 8, 32, 128] as const;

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

function payload(result: ToolResult): Record<string, unknown> {
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("missing text result");
  return JSON.parse(block.text) as Record<string, unknown>;
}

interface Sample {
  readonly sizeMiB: number;
  readonly shape: string;
  readonly operation: string;
  readonly wallMs: number;
  readonly maxLagMs: number;
  readonly peakRssMiB: number;
  /** Round-trip of a small `notesnook_status` issued while the write ran. */
  readonly midWriteReadMs: number;
  readonly midWriteReadCode: string;
  readonly code: string;
  readonly failure: string | undefined;
}

/** Records the maximum event-loop delay and peak RSS while it runs. */
function startMonitor(): { stop: () => { maxLagMs: number; peakRssMiB: number } } {
  const intervalMs = 10;
  let last = performance.now();
  let maxLagMs = 0;
  let peakRss = process.memoryUsage().rss;
  const timer = setInterval(() => {
    const now = performance.now();
    maxLagMs = Math.max(maxLagMs, now - last - intervalMs);
    last = now;
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, intervalMs);
  return {
    stop: () => {
      clearInterval(timer);
      // One last look after the blocking work: the interval cannot run while
      // the main thread is blocked, so its first tick back is the measurement.
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
      return { maxLagMs: Math.round(maxLagMs), peakRssMiB: Math.round(peakRss / MiB) };
    },
  };
}

describe.skipIf(!MEASURE)("unbounded write measurements", () => {
  const samples: Sample[] = [];
  let core: CoreDb | undefined;
  let handle: NookdServerHandle | undefined;
  let socketDir: string | undefined;
  let mcp: ReturnType<typeof buildNookMcpServer>;

  async function teardown(): Promise<void> {
    if (handle !== undefined) {
      await handle.close();
      handle = undefined;
    }
    if (socketDir !== undefined) {
      await rm(socketDir, { recursive: true, force: true });
      socketDir = undefined;
    }
    if (core !== undefined) {
      try {
        await (core as unknown as { close?: () => Promise<void> }).close?.();
      } catch {
        // best-effort; in-memory databases die with the process
      }
      core = undefined;
    }
  }

  async function start(): Promise<void> {
    core = await bootCore();
    const composition = createLiveLocalWriteComposition(core as never);
    const runtime = {
      cleanup: async () => undefined,
      search: async () => [],
      noteMetadata: async (id: string) => {
        const note = (await core!.notes.note(id)) as unknown as { title?: string } | undefined;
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
    socketDir = await mkdtemp(join(tmpdir(), "nb-measure-writes-"));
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
    const note = (await core!.notes.note(noteId)) as unknown as { dateEdited: number };
    return createRevisionToken({ id: noteId, dateEdited: note.dateEdited });
  }

  async function measure(
    sizeMiB: number,
    shape: string,
    operation: string,
    run: () => Promise<ToolResult>,
  ): Promise<{ sample: Sample; answer: Record<string, unknown> }> {
    const startedAt = performance.now();
    const monitor = startMonitor();
    // A small read issued while the write runs: its latency is what another
    // request (Hermes read, status, sync) would experience. The event loop is
    // blocked by the write, so the timer itself fires late; that is measured.
    let probing = true;
    let midWriteReadMs = 0;
    let midWriteReadCode = "not-run";
    const probe = (async () => {
      while (probing) {
        const probeStarted = performance.now();
        try {
          const read = payload(await mcp.callTool("notesnook_status", {}));
          midWriteReadCode = typeof read.code === "string" ? read.code : "ok";
        } catch {
          midWriteReadCode = "threw";
        }
        midWriteReadMs = Math.max(midWriteReadMs, Math.round(performance.now() - probeStarted));
        await new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
      }
    })();
    let code = "ok";
    let failure: string | undefined;
    let answer: Record<string, unknown> = {};
    try {
      answer = payload(await run());
      code = typeof answer.code === "string" ? answer.code : "ok";
    } catch (error) {
      code = "threw";
      failure = `${(error as Error).name}: ${(error as Error).message}`;
    }
    probing = false;
    await probe;
    const wallMs = Math.round(performance.now() - startedAt);
    const { maxLagMs, peakRssMiB } = monitor.stop();
    const sample = {
      sizeMiB,
      shape,
      operation,
      wallMs,
      maxLagMs,
      peakRssMiB,
      midWriteReadMs,
      midWriteReadCode,
      code,
      failure,
    };
    samples.push(sample);
    process.stdout.write(`MEASURE ${JSON.stringify(sample)}\n`);
    return { sample, answer };
  }

  afterAll(async () => {
    await teardown();
    if (MEASURE) process.stdout.write(`MEASURE_TABLE ${JSON.stringify(samples)}\n`);
  });

  for (const sizeMiB of SIZES_MIB) {
    for (const [shape, build] of [
      ["paragraphs", paragraphsOf],
      ["tiny-blocks", tinyBlocksOf],
    ] as const) {
      it(
        `measures create, append and update at ${sizeMiB} MiB of ${shape}`,
        { timeout: 3_600_000 },
        async () => {
          await start();
          const bytes = sizeMiB * MiB;
          const title = `Measure ${sizeMiB} MiB ${shape}`;
          const created = await measure(sizeMiB, shape, "create", () =>
            mcp.callTool("notesnook_create_note", { title, content: build(bytes) }),
          );
          const noteId = created.answer.id;
          if (typeof noteId === "string") {
            await measure(sizeMiB, shape, "append", async () =>
              mcp.callTool("notesnook_append_note", {
                id: noteId,
                markdownFragment: build(bytes),
                expectedRevision: await revisionOf(noteId),
              }),
            );
            // A separate note: an update decodes the row it replaces, and the
            // append already made that row a composition.
            const second = await measure(sizeMiB, shape, "create-for-update", () =>
              mcp.callTool("notesnook_create_note", { title, content: build(bytes) }),
            );
            const secondId = second.answer.id;
            if (typeof secondId === "string") {
              await measure(sizeMiB, shape, "update", async () =>
                mcp.callTool("notesnook_update_note", {
                  id: secondId,
                  expectedRevision: await revisionOf(secondId),
                  patch: { content: build(bytes) },
                }),
              );
            }
          }
          expect(created.sample.code).toBe("ok");
          await teardown();
        },
      );
    }
  }
});
