/**
 * #337 read-bound steps (1 MiB and 4 MiB) end-to-end through the real daemon
 * and the real proxy.
 *
 * A stored note is read by `NookdSocketClient.getNote` exactly as nook-mcp
 * reads it: single frame first (`oversize` from the row-size early exit), then
 * one retry with `accept` through the chunked worker path. The worker is the
 * built production entry (private dist build, as in
 * projection-worker-chunked.test.ts); the daemon, server timeout race, body
 * slot and proxy are the real source modules.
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
// ~4.09 MB of the same paragraphs: over the 1 MiB first bound, under the
// 4 MiB P gate (4,198,400 bytes including the row overhead).
const BIG4_DATA = `<div data-type="document">${FLAT_PARA.repeat(35_600)}</div>`;
const BIG4_ENVELOPE = { type: "tiptap" as const, data: BIG4_DATA };
const encoder = new TextEncoder();
const delay = (ms: number) =>
  new Promise<void>((resolveDelay) => {
    globalThis.setTimeout(resolveDelay, ms);
  });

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

  it("answers oversize from the single-frame bound for the same note read without accept", async () => {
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
    // The read is projected now (no size gate), and the single-frame bound is
    // what makes it oversize: that bound is framing, not a content rule.
    expect(counts.project + counts.chunked).toBeGreaterThanOrEqual(1);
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

  // Shared fake worker for the timeout tests: the accept exchange answers a
  // one-piece chunked projection without any real worker latency, so the
  // only delays are the snapshot delays that model slow daemon work.
  const fakeChunkedPort = () =>
    Object.freeze({
      project: async () =>
        ({
          outcome: "strict",
          markdown: "hello\n",
          markdownBytes: 6,
          preservedBlocks: 0,
          preservedTaskLists: 0,
          carriesBody: false,
        }) as never,
      projectChunked: async (): Promise<ChunkedProjectionOutcome> => ({
        ok: true,
        record: createNativeFoldRecord(),
        pieces: [{ markdown: encoder.encode("hello\n") }],
      }),
    });

  it("daemon-level: a slow snapshot dies on the configured bound, a negotiated retry extends it", async () => {
    // Client deadline (8 s) is well above every delay below. The configured
    // bound is 300 ms and both snapshots take 900 ms: a read is now bounded
    // by its own size-scaled deadline, so both answer instead of dying on the
    // configured timeout.
    let bigSnapshotCalls = 0;
    const { socketPath } = await fixture({
      requestTimeoutMs: 300,
      snapshot: async (id: string) => {
        if (id === "small") {
          await delay(900);
          return {
            metadata: metadata(id),
            content: { type: "tiptap" as const, data: "<p>x</p>" },
          };
        }
        bigSnapshotCalls += 1;
        if (bigSnapshotCalls > 1) await delay(900);
        return { metadata: metadata(id), content: BIG_ENVELOPE };
      },
      projectionWorker: fakeChunkedPort(),
    });
    const client = new NookdSocketClient({ socketPath, ioTimeoutMs: 8_000 });
    // The row is known only after the snapshot, so a snapshot slower than the
    // configured bound still dies on it.
    const small = await client.getNote("small");
    expect(small).toEqual({ ok: false, code: "service_unavailable" });

    const big = await client.getNote("big");
    expect(big.ok).toBe(true);
    if (!big.ok || big.envelope.result.kind !== "note") throw new Error("expected a note");
    expect(big.envelope.result.contentStatus).toBe("ok");
  }, 60_000);

  it("proxy-level: the accept exchange extends the call deadline, the first exchange does not", async () => {
    // Daemon bounds are the defaults (10 s / negotiated 42 s), so only the
    // proxy clock decides: a 400 ms per-call deadline, with the accept
    // phase's snapshot delayed 900 ms. Dropping the extension (mutation
    // M2) aborts the accept exchange at 400 ms.
    let bigSnapshotCalls = 0;
    const { socketPath } = await fixture({
      snapshot: async (id: string) => {
        bigSnapshotCalls += 1;
        if (bigSnapshotCalls > 1) await delay(900);
        return { metadata: metadata(id), content: BIG_ENVELOPE };
      },
      projectionWorker: fakeChunkedPort(),
    });
    const client = new NookdSocketClient({ socketPath, ioTimeoutMs: 400 });
    const big = await client.getNote("big");
    expect(big.ok).toBe(true);
    if (!big.ok || big.envelope.result.kind !== "note") throw new Error("expected a note");
    expect(big.envelope.result.contentStatus).toBe("ok");
  }, 60_000);
});

describe("4 MiB read end to end (real daemon, real proxy, real worker)", () => {
  it("returns the full markdown for a ~4 MiB note via the oversize→accept retry", async () => {
    expect(Buffer.byteLength(BIG4_DATA, "utf8")).toBeGreaterThan(1_048_576);
    expect(Buffer.byteLength(BIG4_DATA, "utf8")).toBeLessThanOrEqual(4_194_304);
    const counts = { project: 0, chunked: 0 };
    const { socketPath } = await fixture({
      // The default 10 s request bound is an abuse bound, not this path's budget:
      // the parallel suite must not starve a deliberate 4 MiB projection.
      requestTimeoutMs: 60_000,
      snapshot: async (id: string) => ({ metadata: metadata(id), content: BIG4_ENVELOPE }),
      projectionWorker: realWorkerPort(counts),
    });
    const client = new NookdSocketClient({ socketPath });
    const result = await client.getNote("big4");
    expect(result.ok).toBe(true);
    if (!result.ok || result.envelope.result.kind !== "note") throw new Error("expected a note");
    expect(result.envelope.result.contentStatus).toBe("ok");
    const oracle = projectStoredContent({
      envelope: BIG4_ENVELOPE,
      binding: { noteId: "big4", revision: REVISION },
      bodyMarkdownBytes: RESPONSE_BODY_BYTES,
    });
    expect(result.envelope.result.markdown).toBe(oracle.markdown);
    expect(Buffer.byteLength(result.envelope.result.markdown ?? "", "utf8")).toBeGreaterThan(
      3_500_000,
    );
    // Either the chunked path or the whole-job fallback carried it; the
    // ruling cares that the note reads, not which path did it.
    expect(counts.chunked + counts.project).toBeGreaterThanOrEqual(1);
  }, 180_000);

  it("routes a giant single span without killing the worker", async () => {
    // A 3 MiB single-table block is one span. Past the old 2 MiB guard it now
    // runs: it may complete, or the worker may die once and the read answers a
    // routing refusal. Either way the repeats cost no further death and the
    // breaker stays closed, which the small read below proves.
    const table = `<div data-type="document"><table>${"<tr><td>xxxxxxxxxxxxxxxxxxxx</td></tr>".repeat(
      3_000_000 / "<tr><td>xxxxxxxxxxxxxxxxxxxx</td></tr>".length,
    )}</table></div>`;
    expect(Buffer.byteLength(table, "utf8")).toBeGreaterThan(2_097_152);
    const audits: unknown[] = [];
    const host = built.createProjectionWorkerHost({
      keyBytes: KEY,
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 8 },
      jobTimeoutMs: 8_000,
      audit: (event) => audits.push(event),
    });
    hosts.push(host);
    const binding = { noteId: "giant", revision: REVISION };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await host.projectChunked(
        { envelope: { type: "tiptap", data: table }, binding },
        { spanTokens: 128 },
      );
      if (!outcome.ok) expect(outcome.reason).toBe("document_bounds_exceeded");
    }
    const small = await host.projectChunked(
      { envelope: { type: "tiptap", data: "<p>still here</p>" }, binding },
      { spanTokens: 128 },
    );
    expect(small.ok).toBe(true);
    // At most the first attempt died; the fingerprint contains the repeats.
    expect(audits.length).toBeLessThanOrEqual(1);
  }, 120_000);

  describe("container-span containment", () => {
    const containerOf = (kind: string, target: number): string => {
      const inner = "<p>x</p>".repeat(Math.floor((target - 50) / "<p>x</p>".length));
      if (kind === "blockquote")
        return `<div data-type="document"><blockquote>${inner}</blockquote></div>`;
      if (kind === "callout")
        return `<div data-type="document"><div data-type="callout" data-variant="info">${inner}</div></div>`;
      if (kind === "div") return `<div data-type="document"><div>${inner}</div></div>`;
      const row = "<tr><td>x</td></tr>";
      return `<div data-type="document"><table>${row.repeat(
        Math.floor(target / row.length),
      )}</table></div>`;
    };
    const readThrough = (host: ReturnType<typeof built.createProjectionWorkerHost>, data: string) =>
      host.projectChunked(
        {
          envelope: { type: "tiptap", data },
          binding: { noteId: "contained", revision: REVISION },
        },
        { spanTokens: 128 },
      );
    const containerHost = (jobTimeoutMs = 8_000) => {
      const host = built.createProjectionWorkerHost({
        keyBytes: KEY,
        resourceLimits: {
          maxOldGenerationSizeMb: 256,
          maxYoungGenerationSizeMb: 32,
          stackSizeMb: 8,
        },
        jobTimeoutMs,
      });
      hosts.push(host);
      return host;
    };

    for (const [kind, dying] of [
      ["blockquote", 1_048_576],
      ["callout", 1_048_576],
      ["div", 3_145_728],
      ["table", 4_194_304],
    ] as const) {
      it(`${kind}: repeated giant reads leave the breaker closed`, async () => {
        const audits: unknown[] = [];
        const host = built.createProjectionWorkerHost({
          keyBytes: KEY,
          resourceLimits: {
            maxOldGenerationSizeMb: 256,
            maxYoungGenerationSizeMb: 32,
            stackSizeMb: 8,
          },
          jobTimeoutMs: 8_000,
          audit: (event) => audits.push(event),
        });
        hosts.push(host);
        const giant = containerOf(kind, dying);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const outcome = await readThrough(host, giant);
          // It reads, or it routes to the fallback; it is never refused for
          // being big, and the repeats never kill the worker again.
          if (!outcome.ok) expect(outcome.reason).toBe("document_bounds_exceeded");
        }
        const small = await readThrough(host, "<p>small</p>");
        expect(small.ok).toBe(true);
        // At most the first attempt can have died; the fingerprint contains it.
        expect(audits.length).toBeLessThanOrEqual(1);
      }, 180_000);
    }

    it("completes a base-readable blockquote span", async () => {
      // A 60 s job budget, so host load cannot turn a completing span into a
      // timeout: this pins that nothing refuses the bytes any more.
      const host = containerHost(60_000);
      const blockquote = await readThrough(host, containerOf("blockquote", 393_216));
      expect(blockquote.ok).toBe(true);
    }, 180_000);

    it("completes a base-readable callout span", async () => {
      const host = containerHost(60_000);
      const callout = await readThrough(host, containerOf("callout", 393_216));
      expect(callout.ok).toBe(true);
    }, 180_000);

    it("completes a base-readable plain-div span", async () => {
      const host = containerHost();
      const div = await readThrough(host, containerOf("div", 1_048_576));
      expect(div.ok).toBe(true);
    }, 120_000);

    it("completes a base-readable table span", async () => {
      const host = containerHost();
      const table = await readThrough(host, containerOf("table", 1_048_576));
      expect(table.ok).toBe(true);
    }, 120_000);
  });

  it("answers oversize from the single-frame bound for the same ~4 MiB note read without accept", async () => {
    const counts = { project: 0, chunked: 0 };
    const { runtime } = await fixture({
      snapshot: async (id: string) => ({ metadata: metadata(id), content: BIG4_ENVELOPE }),
      projectionWorker: realWorkerPort(counts),
    });
    const response = await handleRpcRequest(
      { id: "direct-4", method: "notes.get", params: { id: "big4" } },
      runtime,
      createReadWriteNoDeleteServicePolicy(),
    );
    if (!response.ok || response.result.kind !== "note") throw new Error("expected a note");
    expect(response.result.contentStatus).toBe("oversize");
    expect(response.result.markdown).toBeUndefined();
    // The read is projected now (no size gate), and the single-frame bound is
    // what makes it oversize: that bound is framing, not a content rule.
    expect(counts.project + counts.chunked).toBeGreaterThanOrEqual(1);
  });

  it("keeps the unavailable answer when the snapshot refuses a row over the P gate", async () => {
    let snapshotCalls = 0;
    const { socketPath } = await fixture({
      snapshot: async (id: string) => {
        snapshotCalls += 1;
        return { metadata: metadata(id), contentRefusal: "read_failed" as const };
      },
      projectionWorker: realWorkerPort({ project: 0, chunked: 0 }),
    });
    const client = new NookdSocketClient({ socketPath });
    const result = await client.getNote("over4");
    expect(result.ok).toBe(true);
    if (!result.ok || result.envelope.result.kind !== "note") throw new Error("expected a note");
    expect(result.envelope.result.contentStatus).toBe("unavailable");
    expect(result.envelope.result.contentReason).toBe("read_failed");
    expect(snapshotCalls).toBe(1);
  });
});

describe("negotiated timeout derivation", () => {
  it("is max(configured, the size-scaled negotiated budget)", async () => {
    const { negotiatedRequestTimeoutMs } = await import("../src/service/nookd-server.js");
    // A small offer keeps the base budget; a larger offer scales it, and an
    // operator-configured larger timeout is never overridden down.
    expect(negotiatedRequestTimeoutMs(10_000, 1_048_576)).toBe(82_000);
    expect(negotiatedRequestTimeoutMs(42_000, 1_048_576)).toBe(82_000);
    expect(negotiatedRequestTimeoutMs(90_000, 1_048_576)).toBe(90_000);
    expect(negotiatedRequestTimeoutMs(10_000, 16_777_216)).toBeGreaterThan(82_000);
  });

  it("extendTo never shortens a longer custom deadline", async () => {
    const { RequestDeadline } = await import("../src/mcp/socket-client.js");
    const deadline = new RequestDeadline(120);
    deadline.extendTo(30);
    await delay(60);
    expect(deadline.signal.aborted).toBe(false);
    deadline.extendTo(200);
    await delay(90);
    expect(deadline.signal.aborted).toBe(false);
    await delay(80);
    expect(deadline.signal.aborted).toBe(true);
    deadline.clear();
  });
});
