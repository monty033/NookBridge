/**
 * #337 first step — end-to-end through the real daemon and the real proxy.
 *
 * A ~1 MiB stored note is read by `NookdSocketClient.getNote` exactly as
 * nook-mcp reads it: single frame first (`oversize` from the row-size early
 * exit), then one retry with `accept` through the chunked worker path.
 * The worker is the built production entry (private dist build, as in
 * projection-worker-chunked.test.ts); the daemon, server timeout race,
 * body slot and proxy are the real source modules.
 */

import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { TextEncoder } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { startNookdServer } from "../src/service/nookd-server.js";
import type { NookdServerRuntime } from "../src/service/nookd-server.js";
import { DEFAULT_SERVICE_ABUSE_BOUNDS } from "../src/service/service-abuse-bounds.js";
import { createLargeRowGate } from "../src/service/large-row-gate.js";
import { handleRpcRequest } from "../src/service/rpc-handler.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import { NookdSocketClient } from "../src/mcp/socket-client.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";
import { createNativeFoldRecord } from "../src/core/note-document-native.js";
import { RESPONSE_BODY_BYTES } from "../src/core/size-limits.js";
import type { ChunkedProjectionOutcome } from "../src/service/projection-worker.js";
import type * as ProjectionWorkerModule from "../src/service/projection-worker.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Private build so this file never races the other worker-entry builds.
const OUT = resolve(ROOT, "node_modules/.cache/nb-read1mib-test-dist");
const ENTRY = resolve(OUT, "service/projection-worker-entry.js");
const KEY = Buffer.alloc(32, 11);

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

const REVISION = `rev_${"a".repeat(32)}`;
// ~1.01 MB of flat paragraphs: over the non-negotiated bound, under 1 MiB.
const FLAT_PARA = `<p>${"lorem ipsum dolor sit amet ".repeat(4)}</p>`;
const BIG_DATA = `<div data-type="document">${FLAT_PARA.repeat(8_800)}</div>`;
const BIG_ENVELOPE = { type: "tiptap" as const, data: BIG_DATA };
const encoder = new TextEncoder();

const handles: { shutdown(): Promise<void> }[] = [];
const hosts: { shutdown(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.shutdown()));
  await Promise.all(hosts.splice(0).map((h) => h.shutdown()));
});

function metadata(id: string) {
  return { id, title: "E2E note", revision: REVISION };
}

interface FixtureOptions {
  readonly snapshot: (id: string) => Promise<unknown>;
  readonly projectionWorker?: NookdServerRuntime["projectionWorker"];
  readonly requestTimeoutMs?: number;
}

async function fixture(options: FixtureOptions) {
  const directory = mkdtempSync(join(tmpdir(), "nb-read1mib-"));
  const socketPath = join(directory, "nookd.sock");
  const slot = createLargeRowGate();
  const runtime: NookdServerRuntime = Object.freeze({
    search: async () => [],
    cleanup: async () => {},
    readOnly: Object.freeze({ readNoteSnapshot: options.snapshot }),
    ...(options.projectionWorker === undefined
      ? {}
      : { projectionWorker: options.projectionWorker }),
    largeRowSlot: Object.freeze({
      tryAcquire: () => slot.tryAcquire(),
      wait: (deadline: number) => slot.wait(deadline),
    }),
  });
  const handle = await startNookdServer({
    socketPath,
    runtime,
    installSignalHandlers: false,
    resolvePeer: async () => ({
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      groups: ["test"],
    }),
    abuseBounds: {
      ...DEFAULT_SERVICE_ABUSE_BOUNDS,
      perProcessBurstSize: 100,
      ...(options.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: options.requestTimeoutMs }),
    },
  });
  handles.push(handle);
  return { socketPath, runtime, directory };
}

function realWorkerPort(counts: { project: number; chunked: number }) {
  const host = built.createProjectionWorkerHost({
    keyBytes: KEY,
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 8 },
    jobTimeoutMs: 8_000,
    audit: () => {},
  });
  hosts.push(host);
  return Object.freeze({
    project: (
      input: Parameters<typeof host.project>[0],
      opts?: Parameters<typeof host.project>[1],
    ) => {
      counts.project += 1;
      return host.project(input, opts);
    },
    projectChunked: (input: unknown, opts?: unknown) => {
      counts.chunked += 1;
      return host.projectChunked(input as never, opts as never);
    },
  });
}

describe("1 MiB read end to end (real daemon, real proxy, real worker)", () => {
  it("returns the full markdown for a ~1 MiB note via the oversize→accept retry", async () => {
    expect(Buffer.byteLength(BIG_DATA, "utf8")).toBeGreaterThan(262_144);
    expect(Buffer.byteLength(BIG_DATA, "utf8")).toBeLessThanOrEqual(1_048_576);
    const counts = { project: 0, chunked: 0 };
    const { socketPath } = await fixture({
      snapshot: async (id: string) => ({ metadata: metadata(id), content: BIG_ENVELOPE }),
      projectionWorker: realWorkerPort(counts),
    });
    const client = new NookdSocketClient({ socketPath });
    const result = await client.getNote("big");
    expect(result.ok).toBe(true);
    if (!result.ok || result.envelope.result.kind !== "note") throw new Error("expected a note");
    expect(result.envelope.result.contentStatus).toBe("ok");
    const oracle = projectStoredContent({
      envelope: BIG_ENVELOPE,
      binding: { noteId: "big", revision: REVISION },
      bodyMarkdownBytes: RESPONSE_BODY_BYTES,
    });
    expect(result.envelope.result.markdown).toBe(oracle.markdown);
    expect(Buffer.byteLength(result.envelope.result.markdown ?? "", "utf8")).toBeGreaterThan(
      900_000,
    );
    expect(counts.chunked).toBeGreaterThanOrEqual(1);
  }, 180_000);

  it("answers oversize without projecting for the same note read without accept", async () => {
    const counts = { project: 0, chunked: 0 };
    const { runtime } = await fixture({
      snapshot: async (id: string) => ({ metadata: metadata(id), content: BIG_ENVELOPE }),
      projectionWorker: realWorkerPort(counts),
    });
    const response = await handleRpcRequest(
      { id: "direct-1", method: "notes.get", params: { id: "big" } },
      runtime,
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("oversize");
    expect(response.result.markdown).toBeUndefined();
    expect(counts.project).toBe(0);
    expect(counts.chunked).toBe(0);
  });

  it("keeps today's unavailable answer for a note the snapshot refuses (>1 MiB)", async () => {
    let snapshotCalls = 0;
    const { socketPath } = await fixture({
      snapshot: async (id: string) => {
        snapshotCalls += 1;
        return { metadata: metadata(id), contentRefusal: "read_failed" as const };
      },
      projectionWorker: realWorkerPort({ project: 0, chunked: 0 }),
    });
    const client = new NookdSocketClient({ socketPath });
    const result = await client.getNote("huge");
    expect(result.ok).toBe(true);
    if (!result.ok || result.envelope.result.kind !== "note") throw new Error("expected a note");
    expect(result.envelope.result.contentStatus).toBe("unavailable");
    expect(result.envelope.result.contentReason).toBe("read_failed");
    // No accept retry: unavailable is terminal in the proxy, as today.
    expect(snapshotCalls).toBe(1);
  });

  it("times out small requests at the configured bound but gives a negotiated read 42 s", async () => {
    const delay = (ms: number) =>
      new Promise<void>((resolveDelay) => {
        globalThis.setTimeout(resolveDelay, ms);
      });
    let bigSnapshotCalls = 0;
    const chunkedOutcome: ChunkedProjectionOutcome = {
      ok: true,
      record: createNativeFoldRecord(),
      pieces: [{ markdown: encoder.encode("hello\n") }],
    };
    const { socketPath } = await fixture({
      requestTimeoutMs: 300,
      snapshot: async (id: string) => {
        if (id === "small") {
          await delay(800);
          return { metadata: metadata(id), content: { type: "tiptap" as const, data: "<p>x</p>" } };
        }
        bigSnapshotCalls += 1;
        if (bigSnapshotCalls > 1) await delay(800);
        return { metadata: metadata(id), content: BIG_ENVELOPE };
      },
      projectionWorker: Object.freeze({
        project: async () =>
          ({
            outcome: "strict",
            markdown: "hello\n",
            markdownBytes: 6,
            preservedBlocks: 0,
            preservedTaskLists: 0,
            carriesBody: false,
          }) as never,
        projectChunked: async () => chunkedOutcome,
      }),
    });
    // Proxy deadline 400 ms for the call as a whole: the small read dies on
    // the daemon's 300 ms race (and in any case on the proxy deadline),
    // while the negotiated retry — extended to 44 s at the accept
    // exchange — survives an 800 ms accept-phase snapshot on both sides.
    const client = new NookdSocketClient({ socketPath, ioTimeoutMs: 400 });
    const small = await client.getNote("small");
    expect(small).toEqual({ ok: false, code: "service_unavailable" });

    const big = await client.getNote("big");
    expect(big.ok).toBe(true);
    if (!big.ok || big.envelope.result.kind !== "note") throw new Error("expected a note");
    expect(big.envelope.result.contentStatus).toBe("ok");
  }, 60_000);
});
