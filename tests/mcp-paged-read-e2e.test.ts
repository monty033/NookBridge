/**
 * S1m paged reads end to end: the real daemon, the real projection worker,
 * the real MCP server and the real socket client.
 *
 * Every page turn revalidates with one metadata-only `notes.get`, whose answer
 * is `contentStatus: "metadata"`. The MCP client's decoder must admit that
 * answer (it used to throw `invalid response`, surfacing as
 * `service_unavailable` on every page after a per-page revalidation), while
 * never letting a caller mistake it for content. This file drives the whole
 * path over a real socket with a seeded synthetic note.
 */

import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { startNookdServer } from "../src/service/nookd-server.js";
import type { NookdServerRuntime } from "../src/service/nookd-server.js";
import { DEFAULT_SERVICE_ABUSE_BOUNDS } from "../src/service/service-abuse-bounds.js";
import { createLargeRowGate } from "../src/service/large-row-gate.js";
import { NookdSocketClient } from "../src/mcp/socket-client.js";
import { buildNookMcpServer } from "../src/mcp/nook-mcp-server.js";
import { cutPages } from "../src/mcp/paging.js";
import { MCP_PAGE_BYTES, RESPONSE_BODY_BYTES } from "../src/core/size-limits.js";
import { projectStoredContent } from "../src/service/stored-content-projection.js";
import type * as ProjectionWorkerModule from "../src/service/projection-worker.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Private build so this file never races the other worker-entry builds.
const OUT = resolve(ROOT, "node_modules/.cache/nb-paged-read-e2e-dist");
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

const REVISION_A = `rev_${"a".repeat(32)}`;
const REVISION_B = `rev_${"b".repeat(32)}`;

interface SyntheticNote {
  readonly title: string;
  revision: string;
  content: { type: "tiptap"; data: string };
}

interface SyntheticCore {
  readonly notes: Map<string, SyntheticNote>;
  readonly locked: Set<string>;
}

function makeCore(): SyntheticCore {
  return { notes: new Map(), locked: new Set() };
}

const handles: { shutdown(): Promise<void> }[] = [];
const hosts: { shutdown(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.shutdown()));
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
});

function realWorkerPort() {
  const host = built.createProjectionWorkerHost({
    keyBytes: KEY,
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 8 },
    jobTimeoutMs: 8_000,
    audit: () => {},
  });
  hosts.push(host);
  return Object.freeze({
    project: (input: unknown, opts?: unknown) => host.project(input as never, opts as never),
    projectChunked: (input: unknown, opts?: unknown) =>
      host.projectChunked(input as never, opts as never),
  });
}

async function fixture(core: SyntheticCore): Promise<string> {
  const directory = mkdtempSync(join(tmpdir(), "nb-paged-read-"));
  const socketPath = join(directory, "nookd.sock");
  const slot = createLargeRowGate();
  const runtime: NookdServerRuntime = Object.freeze({
    search: async () => [],
    cleanup: async () => {},
    noteMetadata: async (id: string) => {
      const note = core.notes.get(id);
      if (note === undefined) return undefined;
      return {
        id,
        title: note.title,
        revision: note.revision,
        ...(core.locked.has(id) ? { locked: true } : {}),
      };
    },
    readNoteLockState: async (id: string) => (core.locked.has(id) ? "locked" : "unlocked"),
    readOnly: Object.freeze({
      readNoteSnapshot: async (id: string) => {
        const note = core.notes.get(id);
        if (note === undefined) return undefined;
        return {
          metadata: {
            id,
            title: note.title,
            revision: note.revision,
            ...(core.locked.has(id) ? { locked: true } : {}),
          },
          content: note.content,
        };
      },
    }),
    projectionWorker: realWorkerPort(),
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
    // A paged read issues one revalidation per page; the abuse limiter is not
    // what these tests exercise, so give the fixture its schema maximum.
    abuseBounds: {
      ...DEFAULT_SERVICE_ABUSE_BOUNDS,
      perProcessBurstSize: 100,
      perProcessRequestsPerSecond: 100,
    },
  });
  handles.push(handle);
  return socketPath;
}

function bigNoteHtml(revision: "a" | "b"): string {
  const body = revision === "a" ? "lorem ipsum dolor sit amet " : "revision b dolor sit amet ";
  const blocks: string[] = [];
  for (let section = 0; section < 24; section += 1) {
    blocks.push(`<h2>Section ${section}</h2>`);
    for (let paragraph = 0; paragraph < 8; paragraph += 1) {
      blocks.push(`<p>${body.repeat(24)}</p>`);
    }
  }
  return `<div data-type="document">${blocks.join("")}</div>`;
}

function bigNote(revision: "a" | "b"): SyntheticNote {
  return {
    title: "Paged e2e note",
    revision: revision === "a" ? REVISION_A : REVISION_B,
    content: { type: "tiptap", data: bigNoteHtml(revision) },
  };
}

function smallNote(): SyntheticNote {
  return {
    title: "Small e2e note",
    revision: `rev_${"c".repeat(32)}`,
    content: {
      type: "tiptap",
      data: `<div data-type="document">${`<p>${"small body ".repeat(40)}</p>`.repeat(12)}</div>`,
    },
  };
}

/** The daemon's own Markdown projection of a synthetic note. */
function markdownOf(noteId: string, note: SyntheticNote): string {
  const projection = projectStoredContent({
    envelope: note.content,
    binding: { noteId, revision: note.revision },
    // The bound a negotiated read carries: the proxy offers the whole body.
    bodyMarkdownBytes: RESPONSE_BODY_BYTES,
  });
  if (projection.markdown === undefined) {
    throw new Error(`the synthetic note did not project: ${projection.outcome}`);
  }
  return projection.markdown;
}

type ToolResult = Awaited<ReturnType<ReturnType<typeof buildNookMcpServer>["callTool"]>>;
type Server = ReturnType<typeof buildNookMcpServer>;

function payloadOf(result: ToolResult): Record<string, unknown> {
  const block = result.content[0];
  if (block === undefined || block.type !== "text") throw new Error("expected one text block");
  return JSON.parse(block.text) as Record<string, unknown>;
}

async function call(
  server: Server,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return payloadOf(await server.callTool("notesnook_get_note", args));
}

interface PagePayload extends Record<string, unknown> {
  readonly page: { index: number; pageCount: number; bytes: number; markdown: string };
  readonly outline: {
    entries: Array<{ index: number; level: number; title: string; page: number }>;
  };
  readonly markdownBytes: number;
  readonly integrityToken: string;
}

async function pollUntilReady(
  server: Server,
  first: Record<string, unknown>,
): Promise<PagePayload> {
  let payload = first;
  let handle = payload.handle as string | undefined;
  for (let attempt = 0; attempt < 2_000 && handle !== undefined; attempt += 1) {
    if (payload.page !== undefined) return payload as PagePayload;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    payload = await call(server, { handle });
    handle = payload.handle as string | undefined;
  }
  if (payload.page !== undefined) return payload as PagePayload;
  throw new Error(`the read never became ready: ${JSON.stringify(payload)}`);
}

async function readyRead(server: Server, id: string): Promise<PagePayload> {
  return pollUntilReady(server, await call(server, { id }));
}

describe("paged MCP read end to end (real daemon, real proxy, real worker)", () => {
  it("pages a ~100 KB note, revalidates each page, and never serves a stale one", async () => {
    const core = makeCore();
    const noteA = bigNote("a");
    core.notes.set("big", noteA);
    const socketPath = await fixture(core);
    const server = buildNookMcpServer({ client: new NookdSocketClient({ socketPath }) });

    const fullA = markdownOf("big", noteA);
    expect(Buffer.byteLength(fullA, "utf8")).toBeGreaterThan(65_536);
    expect(Buffer.byteLength(fullA, "utf8")).toBeLessThan(262_144);

    // (a) The first call answers `preparing` (or page 0), and polling the
    // handle reaches a ready page 0 carrying the outline.
    const first = await call(server, { id: "big" });
    if (first.page === undefined) {
      expect(first.status).toBe("preparing");
      expect(typeof first.handle).toBe("string");
    }
    const ready = await pollUntilReady(server, first);
    expect(ready.contentStatus).toBe("ok");
    expect(ready.page.index).toBe(0);
    expect(ready.markdownBytes).toBe(Buffer.byteLength(fullA, "utf8"));
    expect(ready.outline.entries.length).toBeGreaterThan(0);
    const tokenA = ready.integrityToken;

    // (b) Every page by index: at most 32,768 B each, exact spans, and the
    // concatenation is the note's Markdown byte for byte.
    const spans = cutPages(fullA, MCP_PAGE_BYTES);
    expect(ready.page.pageCount).toBe(spans.length);
    const pieces: string[] = [];
    for (let index = 0; index < spans.length; index += 1) {
      const payload = (await call(server, {
        id: "big",
        page: index,
        integrityToken: tokenA,
      })) as PagePayload;
      expect(payload.page.index).toBe(index);
      expect(payload.page.pageCount).toBe(spans.length);
      expect(payload.page.bytes).toBeLessThanOrEqual(32_768);
      expect(payload.page.bytes).toBe(Buffer.byteLength(payload.page.markdown, "utf8"));
      expect(payload.page.markdown).toBe(fullA.slice(spans[index]!.start, spans[index]!.end));
      expect(payload.markdownBytes).toBe(Buffer.byteLength(fullA, "utf8"));
      pieces.push(payload.page.markdown);
    }
    expect(pieces.join("")).toBe(fullA);

    // (c) A section jump returns the page that holds the heading.
    const entry = ready.outline.entries[1]!;
    const section = (await call(server, {
      id: "big",
      section: entry.index,
      integrityToken: tokenA,
    })) as PagePayload;
    expect(section.page.index).toBe(entry.page);
    expect(section.page.markdown).toContain(entry.title);

    // (d) OD7, locked: the very next page call answers locked, never cached
    // content, and the entry is purged.
    core.locked.add("big");
    const locked = await call(server, { id: "big", page: 1, integrityToken: tokenA });
    expect(locked.contentStatus).toBe("locked");
    expect(locked.markdown).toBeUndefined();
    expect(locked.page).toBeUndefined();
    core.locked.delete("big");

    // (d) OD7, missing: after the note is gone the next page call is a
    // categorical not_found, never cached content.
    await readyRead(server, "big");
    core.notes.delete("big");
    const missing = await call(server, { id: "big", page: 1, integrityToken: tokenA });
    expect(missing.code).toBe("not_found");
    expect(missing.markdown).toBeUndefined();
    expect(missing.page).toBeUndefined();

    // (e) A revision change between pages refetches; pages of two revisions
    // are never mixed.
    core.notes.set("big", noteA);
    const recached = await readyRead(server, "big");
    const tokenBefore = recached.integrityToken;
    const oldPage1 = (await call(server, {
      id: "big",
      page: 1,
      integrityToken: tokenBefore,
    })) as PagePayload;
    expect(oldPage1.page.markdown).toBe(fullA.slice(spans[1]!.start, spans[1]!.end));

    const noteB = bigNote("b");
    core.notes.set("big", noteB);
    const changed = await call(server, { id: "big", page: 1, integrityToken: tokenBefore });
    expect(changed.status).toBe("preparing");
    expect(changed.page).toBeUndefined();
    const fresh = await pollUntilReady(server, changed);
    expect(fresh.page.index).toBe(0);
    expect(fresh.integrityToken).not.toBe(tokenBefore);

    const fullB = markdownOf("big", noteB);
    const spansB = cutPages(fullB, MCP_PAGE_BYTES);
    const newPage1 = (await call(server, {
      id: "big",
      page: 1,
      integrityToken: fresh.integrityToken,
    })) as PagePayload;
    expect(newPage1.page.markdown).toBe(fullB.slice(spansB[1]!.start, spansB[1]!.end));
    expect(newPage1.page.markdown).not.toBe(oldPage1.page.markdown);
  }, 180_000);

  it("pages a note above every old read cap in full, byte-exactly", async () => {
    const core = makeCore();
    // Above the old 4 MiB row gate, the old 8 MiB decode cap and the old 2 MiB
    // span guards: only the unbounded read can answer it.
    const unit = "<p>word</p>";
    const data = `<div data-type="document">${unit.repeat(
      Math.floor(9_000_000 / unit.length),
    )}</div>`;
    const note: SyntheticNote = {
      title: "Huge paged note",
      revision: REVISION_A,
      content: { type: "tiptap", data },
    };
    core.notes.set("huge", note);
    const socketPath = await fixture(core);
    const server = buildNookMcpServer({ client: new NookdSocketClient({ socketPath }) });

    // The stored row is above the old 8 MiB decode cap, and its Markdown is
    // above the old 4 MiB row gate's companion.
    expect(Buffer.byteLength(data, "utf8")).toBeGreaterThan(8_388_608);
    const full = markdownOf("huge", note);
    expect(Buffer.byteLength(full, "utf8")).toBeGreaterThan(4_194_304);
    const ready = await readyRead(server, "huge");
    expect(ready.contentStatus).toBe("ok");
    expect(ready.markdownBytes).toBe(Buffer.byteLength(full, "utf8"));

    const spans = cutPages(full, MCP_PAGE_BYTES);
    expect(ready.page.pageCount).toBe(spans.length);
    const pieces: string[] = [];
    for (let index = 0; index < spans.length; index += 1) {
      const payload = (await call(server, {
        id: "huge",
        page: index,
        integrityToken: ready.integrityToken,
      })) as PagePayload;
      expect(payload.page, `${index}: ${JSON.stringify(payload).slice(0, 300)}`).toBeDefined();
      expect(payload.page.index, String(index)).toBe(index);
      expect(payload.page.bytes, String(index)).toBeLessThanOrEqual(32_768);
      pieces.push(payload.page.markdown);
      // One connection per page, and the daemon's abuse limiter allows 100 a
      // second; pace the loop so it tests paging, not the limiter.
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    }
    // The pages concatenate back to the exact Markdown, byte for byte.
    expect(pieces.join("")).toBe(full);
  }, 600_000);

  it("answers a small read while a large read is in flight", async () => {
    const core = makeCore();
    const unit = "<p>word</p>";
    core.notes.set("huge", {
      title: "Huge",
      revision: REVISION_A,
      content: {
        type: "tiptap",
        data: `<div data-type="document">${unit.repeat(Math.floor(9_000_000 / unit.length))}</div>`,
      },
    });
    core.notes.set("small", smallNote());
    const socketPath = await fixture(core);
    const server = buildNookMcpServer({ client: new NookdSocketClient({ socketPath }) });

    const big = readyRead(server, "huge");
    const started = performance.now();
    const small = await call(server, { id: "small" });
    const smallMs = performance.now() - started;
    const huge = await big;
    expect(small.contentStatus).toBe("ok");
    expect(huge.contentStatus).toBe("ok");
    // The main thread was never held by the large projection.
    expect(smallMs).toBeLessThan(2_000);
  }, 600_000);

  it("returns a note under 64 KiB whole, byte for byte", async () => {
    const core = makeCore();
    const note = smallNote();
    core.notes.set("small", note);
    const socketPath = await fixture(core);
    const server = buildNookMcpServer({ client: new NookdSocketClient({ socketPath }) });

    const full = markdownOf("small", note);
    expect(Buffer.byteLength(full, "utf8")).toBeLessThan(65_536);
    const payload = await call(server, { id: "small" });
    expect(payload.contentStatus).toBe("ok");
    expect(payload.markdown).toBe(full);
    expect(payload.markdownBytes).toBe(Buffer.byteLength(full, "utf8"));
    expect(payload.page).toBeUndefined();
    expect(payload.outline).toBeUndefined();
  }, 120_000);
});
